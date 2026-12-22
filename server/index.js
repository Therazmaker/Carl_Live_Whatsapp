import 'dotenv/config';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { WebSocketServer } from 'ws';
import { LocalStore, createEmptyUsage } from './store.js';
import { WhatsAppBridge } from './whatsapp.js';
import { GeminiLiveBridge, transcribeVoiceNote } from './geminiLive.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');
const PORT = Number(process.env.PORT || 3000);

const app = express();
app.use(express.json());
app.use(express.static(PUBLIC_DIR));

const store = new LocalStore();
const activeClients = new Set(); // { ws, gemini }
let runtimeApiKey = process.env.GEMINI_API_KEY?.trim() || '';

function getUsageSnapshot() {
  const u = store.getUsage();
  const rate = store.getSettings().usdToPen || 3.75;
  return {
    ...u,
    usdToPen: rate,
    costPen: u.costUsd * rate,
    lastTurn: {
      ...u.lastTurn,
      costPen: (u.lastTurn?.costUsd || 0) * rate,
    },
  };
}

function broadcast(payload) {
  const raw = JSON.stringify(payload);
  for (const client of activeClients) {
    if (client.ws.readyState === 1) {
      client.ws.send(raw);
    }
  }
}

function broadcastUsage() {
  broadcast({ type: 'gemini_usage', usage: getUsageSnapshot() });
}

const whatsapp = new WhatsAppBridge({
  store,
  transcribeAudio: async (buffer, mimeType) => {
    const apiKey = runtimeApiKey || process.env.GEMINI_API_KEY?.trim();
    if (!apiKey) return '';
    const { text, usage } = await transcribeVoiceNote({ apiKey, buffer, mimeType });
    if (usage) {
      const current = store.getUsage();
      current.inputTokens += usage.inputTotal;
      current.outputTokens += usage.outputTotal;
      current.totalTokens += usage.totalTokens;
      current.inputAudioTokens += usage.inAudio;
      current.voiceNoteTokens = (current.voiceNoteTokens || 0) + usage.totalTokens;
      current.costUsd += usage.costUsd;
      store.setUsage(current);
      broadcastUsage();
    }
    return text;
  },
});

whatsapp.on('status', (state) => {
  broadcast({ type: 'wa_status', data: state });
});

whatsapp.on('message', (msg) => {
  broadcast({ type: 'wa_message', data: msg });
});

whatsapp.on('messages_updated', (messages) => {
  broadcast({ type: 'wa_messages_sync', data: messages });
});

whatsapp.on('incoming_message', (msg) => {
  for (const client of activeClients) {
    client.gemini.notifyIncomingWhatsApp(msg);
  }
});

whatsapp.on('error', (error) => {
  broadcast({ type: 'wa_error', error });
});

// REST endpoints
app.get('/api/config', (_req, res) => {
  res.json({
    hasEnvApiKey: Boolean(process.env.GEMINI_API_KEY?.trim()),
    defaultModel: process.env.GEMINI_MODEL || 'gemini-live-1',
    defaultVoice: process.env.GEMINI_VOICE || 'Aoede',
    settings: store.getSettings(),
  });
});

app.post('/api/settings', (req, res) => {
  const updated = store.updateSettings(req.body || {});
  broadcast({ type: 'settings_updated', settings: updated });
  broadcastUsage();
  res.json({ ok: true, settings: updated });
});

app.get('/api/status', (_req, res) => {
  res.json({
    whatsapp: whatsapp.getState(),
    messages: whatsapp.getRecentMessages({ limit: 60 }),
    settings: store.getSettings(),
    usage: getUsageSnapshot(),
  });
});

app.post('/api/whatsapp/reconnect', async (_req, res) => {
  whatsapp.start({ manual: true }).catch(() => {});
  res.json({ ok: true });
});

app.post('/api/whatsapp/logout', async (_req, res) => {
  await whatsapp.logout();
  res.json({ ok: true });
});

app.post('/api/simulate-message', (req, res) => {
  const { senderName, phone, text, isGroup, groupName } = req.body || {};
  const msg = whatsapp.simulateIncomingMessage({
    senderName: senderName || 'Mamá',
    phone: phone || '51999888777',
    text: text || 'Hola, ¿a qué hora llegas hoy?',
    isGroup: Boolean(isGroup),
    groupName: groupName || 'Familia',
  });
  res.json({ ok: true, message: msg });
});

app.post('/api/messages/:id/ignore', (req, res) => {
  const result = whatsapp.ignoreMessage({ messageId: req.params.id });
  res.json(result);
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

wss.on('connection', (ws) => {
  const gemini = new GeminiLiveBridge({
    whatsapp,
    store,
    onUsageChange: () => broadcastUsage(),
    onEvent: (event) => {
      if (ws.readyState === 1) {
        ws.send(JSON.stringify(event));
      }
    },
  });

  const client = { ws, gemini };
  activeClients.add(client);

  ws.send(
    JSON.stringify({
      type: 'init',
      whatsapp: whatsapp.getState(),
      messages: whatsapp.getRecentMessages({ limit: 60 }),
      settings: store.getSettings(),
      usage: getUsageSnapshot(),
    })
  );

  ws.on('message', async (rawData) => {
    let msg;
    try {
      msg = JSON.parse(rawData.toString());
    } catch {
      return;
    }

    try {
      switch (msg.type) {
        case 'gemini_start': {
          const apiKey = msg.apiKey?.trim() || runtimeApiKey || process.env.GEMINI_API_KEY?.trim();
          if (apiKey) runtimeApiKey = apiKey;
          await gemini.connect({
            apiKey,
            model: msg.model || process.env.GEMINI_MODEL || 'gemini-live-1',
            voice: msg.voice || process.env.GEMINI_VOICE || 'Aoede',
            autoAnnounce: msg.autoAnnounce !== false,
            confirmBeforeSend: msg.confirmBeforeSend !== false,
          });
          break;
        }

        case 'gemini_stop': {
          await gemini.close();
          ws.send(JSON.stringify({ type: 'gemini_status', status: 'disconnected' }));
          break;
        }

        case 'gemini_prefs': {
          gemini.updatePreferences({
            autoAnnounce: msg.autoAnnounce,
            confirmBeforeSend: msg.confirmBeforeSend,
          });
          break;
        }

        case 'audio_chunk': {
          if (msg.data) {
            gemini.sendAudioChunk(msg.data);
          }
          break;
        }

        case 'audio_stream_end': {
          gemini.sendAudioStreamEnd();
          break;
        }

        case 'text_input': {
          if (msg.text) {
            gemini.sendTextMessage(msg.text);
          }
          break;
        }

        case 'reset_usage': {
          store.setUsage(createEmptyUsage());
          broadcastUsage();
          break;
        }

        default:
          break;
      }
    } catch (err) {
      if (ws.readyState === 1) {
        ws.send(JSON.stringify({ type: 'gemini_error', error: err.message }));
        ws.send(JSON.stringify({ type: 'gemini_status', status: 'disconnected' }));
      }
    }
  });

  ws.on('close', async () => {
    activeClients.delete(client);
    await gemini.close();
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`\n====================================================`);
  console.log(`  WhatsApp + Gemini Live PC listo!`);
  console.log(`  Abre en tu navegador: http://localhost:${PORT}`);
  console.log(`====================================================\n`);
  if (process.env.SKIP_WHATSAPP_AUTOSTART !== '1') {
    whatsapp.start().catch((err) => {
      console.error('Error iniciando WhatsApp:', err.message);
    });
  }
});
