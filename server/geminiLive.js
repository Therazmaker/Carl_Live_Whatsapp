import { GoogleGenAI, Modality, Type } from '@google/genai';
import { createEmptyUsage } from './store.js';

// Tarifas oficiales de pago en USD por 1 millón de tokens (Google AI Studio)
const MODEL_RATES_USD_PER_M = {
  'gemini-live-1': {
    inAudio: 3.0,
    inText: 0.75,
    cachedAudio: 0.15,
    cachedText: 0.0375,
    outAudio: 12.0,
    outText: 4.5,
  },
  'gemini-2.5-flash-native-audio-preview-12-2025': {
    inAudio: 3.0,
    inText: 0.5,
    cachedAudio: 0.15,
    cachedText: 0.05,
    outAudio: 12.0,
    outText: 2.0,
  },
  'gemini-3.5-flash-lite': {
    inAudio: 0.3,
    inText: 0.3,
    cachedAudio: 0.03,
    cachedText: 0.03,
    outAudio: 2.5,
    outText: 2.5,
  },
};

export function getRatesForModel(model) {
  return MODEL_RATES_USD_PER_M[model] || MODEL_RATES_USD_PER_M['gemini-live-1'];
}

export function calculateTurnCostUsd(meta, model = 'gemini-live-1') {
  const rates = getRatesForModel(model);
  const inputTotal = Number(meta.promptTokenCount || 0) + Number(meta.toolUsePromptTokenCount || 0);
  const cachedTotal = Number(meta.cachedContentTokenCount || 0);
  const outputTotal = Number(meta.responseTokenCount || meta.candidatesTokenCount || 0);
  const thoughtsTotal = Number(meta.thoughtsTokenCount || 0);

  let inAudio = 0;
  let inText = 0;
  for (const d of meta.promptTokensDetails || []) {
    const c = Number(d.tokenCount || 0);
    if (d.modality === 'AUDIO') inAudio += c;
    else inText += c;
  }

  let outAudio = 0;
  let outText = 0;
  for (const d of meta.responseTokensDetails || []) {
    const c = Number(d.tokenCount || 0);
    if (d.modality === 'AUDIO') outAudio += c;
    else outText += c;
  }

  // Subtract cached tokens proportionally if present
  const nonCachedInAudio =
    inAudio + inText > 0
      ? Math.max(0, inAudio - (cachedTotal * inAudio) / (inAudio + inText))
      : 0;
  const nonCachedInText =
    inAudio + inText > 0
      ? Math.max(0, inText - (cachedTotal * inText) / (inAudio + inText))
      : Math.max(0, inputTotal - cachedTotal);

  let inputCostUsd = 0;
  if (inAudio + inText > 0) {
    inputCostUsd =
      (nonCachedInAudio * rates.inAudio +
        nonCachedInText * rates.inText +
        cachedTotal * rates.cachedAudio) /
      1_000_000;
  } else {
    // Fallback when modality breakdown is omitted
    inputCostUsd =
      (Math.max(0, inputTotal - cachedTotal) * rates.inAudio + cachedTotal * rates.cachedAudio) /
      1_000_000;
  }

  let outputCostUsd = 0;
  if (outAudio + outText > 0) {
    outputCostUsd =
      (outAudio * rates.outAudio + (outText + thoughtsTotal) * rates.outText) / 1_000_000;
  } else {
    outputCostUsd = ((outputTotal + thoughtsTotal) * rates.outAudio) / 1_000_000;
  }

  return {
    costUsd: inputCostUsd + outputCostUsd,
    inAudio,
    inText,
    outAudio,
    outText,
    inputTotal,
    outputTotal,
    thoughtsTotal,
    cachedTotal,
    totalTokens: Number(meta.totalTokenCount || inputTotal + outputTotal + thoughtsTotal),
  };
}

export async function transcribeVoiceNote({ apiKey, buffer, mimeType = 'audio/ogg' }) {
  if (!apiKey || !apiKey.trim()) {
    throw new Error('Falta GEMINI_API_KEY para transcribir notas de voz');
  }
  const cleanMime = mimeType.split(';')[0].trim() || 'audio/ogg';
  const model = 'gemini-3.5-flash-lite';
  const ai = new GoogleGenAI({ apiKey: apiKey.trim() });

  const response = await ai.models.generateContent({
    model,
    contents: [
      {
        role: 'user',
        parts: [
          {
            inlineData: {
              mimeType: cleanMime,
              data: buffer.toString('base64'),
            },
          },
          {
            text: 'Transcribe esta nota de voz de WhatsApp en el idioma en que fue hablada (normalmente español). Devuelve únicamente la transcripción limpia, sin comillas ni explicaciones.',
          },
        ],
      },
    ],
  });

  const text = (response.text || '').trim();
  const meta = response.usageMetadata || {};
  const cost = calculateTurnCostUsd(meta, model);
  return { text, usage: cost };
}

function buildSystemInstruction({ confirmBeforeSend = true } = {}) {
  const confirmationRule = confirmBeforeSend
    ? `REGLA DE CONFIRMACIÓN (ACTIVA): Antes de llamar a send_whatsapp_message, SIEMPRE repite al usuario en voz alta el destinatario y el texto exacto que vas a enviar, y pregúntale "¿Lo envío así?". Solo llama a send_whatsapp_message cuando el usuario confirme (por ejemplo: "sí", "envíalo", "dale", "mándalo").`
    : `ENVÍO DIRECTO (ACTIVO): Cuando el usuario te pida responder o enviar un mensaje y quede claro el destinatario y el contenido, llama directamente a send_whatsapp_message y confírmale brevemente que ya se envió.`;

  return `Eres un asistente personal de voz en tiempo real conectado al WhatsApp del usuario en su PC.
Habla siempre en español natural, cercano y conciso (respuestas cortas pensadas para escucharse por voz, sin formato markdown ni listas largas).

Cómo debes comportarte:
1. MENSAJES ENTRANTES: Cuando recibas una notificación del sistema con el prefijo "[NUEVO MENSAJE DE WHATSAPP]", interrumpe brevemente el silencio y dile al usuario en voz alta quién escribió (o en qué grupo lo mencionaron) y qué dice el mensaje de forma clara y rápida. Si es una nota de voz transcrita, menciona que fue una nota de voz. Termina preguntando brevemente si quiere responder o ignorarlo.
   - Ejemplo privado: "Te escribió Mamá: ¿a qué hora llegas a cenar hoy? ¿Quieres responder o lo ignoramos?"
   - Ejemplo grupo: "En el grupo Familia, Carlos te mencionó: Josú, ¿traes el pan? ¿Quieres responder o lo ignoramos?"
2. IGNORAR MENSAJES: Si el usuario dice "ignóralo", "déjalo", "no respondas" o similar, llama a la herramienta ignore_message y responde algo muy breve como "Listo, ignorado".
3. RESPONDER O ENVIAR MENSAJES: Si el usuario dicta una respuesta o pide enviar un mensaje a alguien, usa la herramienta send_whatsapp_message.
   ${confirmationRule}
4. CONSULTAR CHATS: Si el usuario pregunta "¿qué me llegó?", "¿tengo mensajes sin leer?" o "¿qué me dijo Juan?", usa get_recent_messages, get_chat_history o list_contacts para darle información real y actualizada. Nunca inventes mensajes.
5. Si el usuario habla contigo normalmente sobre cualquier tema, conversa con naturalidad.`;
}

const WHATSAPP_TOOLS = [
  {
    functionDeclarations: [
      {
        name: 'get_recent_messages',
        description:
          'Obtiene los mensajes recientes de WhatsApp recibidos o enviados (incluye historial guardado).',
        parameters: {
          type: Type.OBJECT,
          properties: {
            limit: {
              type: Type.INTEGER,
              description: 'Cantidad máxima de mensajes a devolver (por defecto 10).',
            },
            only_unread: {
              type: Type.BOOLEAN,
              description: 'Si es true, devuelve únicamente los mensajes sin leer / pendientes.',
            },
          },
        },
      },
      {
        name: 'get_chat_history',
        description: 'Busca los mensajes recientes de un contacto o grupo específico.',
        parameters: {
          type: Type.OBJECT,
          properties: {
            contact_name_or_phone: {
              type: Type.STRING,
              description: 'Nombre del contacto, grupo o número de teléfono.',
            },
            limit: {
              type: Type.INTEGER,
              description: 'Cantidad máxima de mensajes a leer (por defecto 10).',
            },
          },
          required: ['contact_name_or_phone'],
        },
      },
      {
        name: 'search_contacts',
        description:
          'Busca contactos o grupos de WhatsApp por nombre, apodo o número en toda la agenda sincronizada.',
        parameters: {
          type: Type.OBJECT,
          properties: {
            query: {
              type: Type.STRING,
              description: 'Nombre parcial o número a buscar (ej: "Carlos Entel", "Mamá").',
            },
          },
          required: ['query'],
        },
      },
      {
        name: 'list_contacts',
        description: 'Lista los contactos y grupos recientes guardados en WhatsApp.',
        parameters: {
          type: Type.OBJECT,
          properties: {},
        },
      },
      {
        name: 'send_whatsapp_message',
        description: 'Envía un mensaje de texto por WhatsApp a un contacto, grupo o número.',
        parameters: {
          type: Type.OBJECT,
          properties: {
            recipient: {
              type: Type.STRING,
              description:
                'Nombre del contacto/grupo, JID de WhatsApp o número con código de país (ej: 51999888777).',
            },
            message: {
              type: Type.STRING,
              description: 'Texto exacto del mensaje a enviar.',
            },
          },
          required: ['recipient', 'message'],
        },
      },
      {
        name: 'ignore_message',
        description:
          'Marca un mensaje entrante de WhatsApp como ignorado cuando el usuario decide no responder.',
        parameters: {
          type: Type.OBJECT,
          properties: {
            message_id: {
              type: Type.STRING,
              description: 'ID del mensaje a ignorar si se conoce.',
            },
            sender: {
              type: Type.STRING,
              description: 'Nombre del remitente o chat a ignorar.',
            },
          },
        },
      },
    ],
  },
];

export class GeminiLiveBridge {
  constructor({ whatsapp, store, onEvent, onUsageChange }) {
    this.whatsapp = whatsapp;
    this.store = store || null;
    this.onEvent = onEvent;
    this.onUsageChange = onUsageChange || null;
    this.session = null;
    this.isOpen = false;
    this.model = 'gemini-live-1';
    this.autoAnnounce = true;
    this.confirmBeforeSend = true;
  }

  getUsageSnapshot() {
    const u = this.store ? this.store.getUsage() : createEmptyUsage();
    const rate = this.store?.getSettings()?.usdToPen || 3.75;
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

  async connect({
    apiKey,
    model = 'gemini-live-1',
    voice = 'Aoede',
    autoAnnounce = true,
    confirmBeforeSend = true,
  }) {
    if (!apiKey || !apiKey.trim()) {
      throw new Error('Falta la GEMINI_API_KEY. Pégala en la configuración o en el archivo .env.');
    }

    await this.close();

    this.model = model;
    this.autoAnnounce = Boolean(autoAnnounce);
    this.confirmBeforeSend = Boolean(confirmBeforeSend);

    const ai = new GoogleGenAI({
      apiKey: apiKey.trim(),
      httpOptions: { apiVersion: 'v1beta' },
    });

    this.onEvent({ type: 'gemini_status', status: 'connecting', model, voice });

    this.session = await ai.live.connect({
      model,
      config: {
        responseModalities: [Modality.AUDIO],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: {
              voiceName: voice,
            },
          },
        },
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        systemInstruction: buildSystemInstruction({ confirmBeforeSend: this.confirmBeforeSend }),
        tools: WHATSAPP_TOOLS,
      },
      callbacks: {
        onopen: () => {
          this.isOpen = true;
          this.onEvent({ type: 'gemini_status', status: 'connected', model, voice });
        },
        onmessage: (message) => {
          this._handleServerMessage(message).catch((err) => {
            this.onEvent({ type: 'gemini_error', error: err.message });
          });
        },
        onerror: (err) => {
          const msg = err?.message || err?.error?.message || 'Error en la conexión con Gemini Live';
          this.onEvent({ type: 'gemini_error', error: msg });
        },
        onclose: (event) => {
          this.isOpen = false;
          this.session = null;
          this.onEvent({
            type: 'gemini_status',
            status: 'disconnected',
            reason: event?.reason || 'Sesión finalizada',
          });
        },
      },
    });
  }

  updatePreferences({ autoAnnounce, confirmBeforeSend }) {
    if (typeof autoAnnounce === 'boolean') {
      this.autoAnnounce = autoAnnounce;
    }
    if (typeof confirmBeforeSend === 'boolean') {
      this.confirmBeforeSend = confirmBeforeSend;
    }
  }

  sendAudioChunk(base64Pcm16) {
    if (!this.session || !this.isOpen) return;
    this.session.sendRealtimeInput({
      audio: {
        data: base64Pcm16,
        mimeType: 'audio/pcm;rate=16000',
      },
    });
  }

  sendAudioStreamEnd() {
    if (!this.session || !this.isOpen) return;
    this.session.sendRealtimeInput({ audioStreamEnd: true });
  }

  sendTextMessage(text) {
    if (!this.session || !this.isOpen || !text?.trim()) return;
    this.session.sendClientContent({
      turns: [
        {
          role: 'user',
          parts: [{ text: text.trim() }],
        },
      ],
      turnComplete: true,
    });
  }

  notifyIncomingWhatsApp(msg) {
    if (!this.session || !this.isOpen || !this.autoAnnounce) return;

    const fromLabel = msg.isGroup
      ? `${msg.senderName} en el grupo "${msg.chatName}"${msg.mentionedMe ? ' (TE MENCIONÓ)' : ''}`
      : msg.chatName || msg.senderName;

    const typeHint = msg.isVoiceNote ? 'Tipo: Nota de voz transcrita\n' : '';

    const prompt = `[NUEVO MENSAJE DE WHATSAPP]
ID: ${msg.id}
De: ${fromLabel} (JID: ${msg.jid})
${typeHint}Mensaje: "${msg.text}"
Avisa al usuario brevemente en voz alta quién escribió y qué dice, y pregúntale si quiere responder o ignorarlo.`;

    this.session.sendClientContent({
      turns: [
        {
          role: 'user',
          parts: [{ text: prompt }],
        },
      ],
      turnComplete: true,
    });
  }

  async _handleServerMessage(message) {
    const serverContent = message.serverContent;
    if (serverContent) {
      if (serverContent.interrupted) {
        this.onEvent({ type: 'gemini_interrupted' });
      }

      if (serverContent.inputTranscription?.text) {
        this.onEvent({
          type: 'transcript',
          role: 'user',
          text: serverContent.inputTranscription.text,
        });
      }

      if (serverContent.outputTranscription?.text) {
        this.onEvent({
          type: 'transcript',
          role: 'assistant',
          text: serverContent.outputTranscription.text,
        });
      }

      const parts = serverContent.modelTurn?.parts || [];
      for (const part of parts) {
        if (part.inlineData?.data && part.inlineData?.mimeType?.startsWith('audio/')) {
          this.onEvent({
            type: 'gemini_audio',
            data: part.inlineData.data,
            mimeType: part.inlineData.mimeType,
          });
        }
      }

      if (serverContent.turnComplete) {
        this.onEvent({ type: 'gemini_turn_complete' });
      }
    }

    if (message.usageMetadata) {
      this._recordUsage(message.usageMetadata);
    }

    if (message.toolCall?.functionCalls?.length) {
      const functionResponses = [];

      for (const fc of message.toolCall.functionCalls) {
        const result = await this._executeTool(fc.name, fc.args || {});
        this.onEvent({
          type: 'tool_event',
          name: fc.name,
          args: fc.args || {},
          result,
        });
        functionResponses.push({
          id: fc.id,
          name: fc.name,
          response: result,
        });
      }

      if (this.session && this.isOpen) {
        this.session.sendToolResponse({ functionResponses });
      }
    }
  }

  _recordUsage(meta) {
    const turn = calculateTurnCostUsd(meta, this.model);
    const usage = this.store ? this.store.getUsage() : createEmptyUsage();

    usage.inputTokens += turn.inputTotal;
    usage.outputTokens += turn.outputTotal;
    usage.thoughtsTokens += turn.thoughtsTotal;
    usage.cachedInputTokens += turn.cachedTotal;
    usage.totalTokens += turn.totalTokens;
    usage.inputAudioTokens += turn.inAudio;
    usage.inputTextTokens += turn.inText;
    usage.outputAudioTokens += turn.outAudio;
    usage.outputTextTokens += turn.outText;
    usage.costUsd += turn.costUsd;
    usage.turns += 1;
    usage.lastTurn = {
      totalTokens: turn.totalTokens,
      inputTokens: turn.inputTotal,
      outputTokens: turn.outputTotal,
      costUsd: turn.costUsd,
    };

    if (this.store) {
      this.store.setUsage(usage);
    }
    if (this.onUsageChange) {
      this.onUsageChange();
    } else {
      this.onEvent({ type: 'gemini_usage', usage: this.getUsageSnapshot() });
    }
  }

  async _executeTool(name, args) {
    try {
      switch (name) {
        case 'get_recent_messages': {
          const messages = this.whatsapp.getRecentMessages({
            limit: args.limit || 10,
            onlyUnread: Boolean(args.only_unread),
          });
          return {
            ok: true,
            count: messages.length,
            messages: messages.map((m) => ({
              id: m.id,
              chat: m.chatName,
              sender: m.senderName,
              isGroup: m.isGroup,
              mentionedMe: m.mentionedMe,
              isVoiceNote: m.isVoiceNote,
              fromMe: m.fromMe,
              text: m.text,
              state: m.state,
              time: new Date(m.timestamp).toLocaleTimeString('es-PE', {
                hour: '2-digit',
                minute: '2-digit',
              }),
            })),
          };
        }

        case 'get_chat_history': {
          return this.whatsapp.getChatHistory(args.contact_name_or_phone, args.limit || 10);
        }

        case 'search_contacts': {
          const matches = this.whatsapp.searchContacts(args.query || '', 15);
          return {
            ok: true,
            totalSyncedContacts: this.whatsapp.contacts.size,
            matches: matches.map((c) => ({
              name: c.name,
              phone: c.phone,
              jid: c.jid,
              isGroup: c.isGroup,
            })),
          };
        }

        case 'list_contacts': {
          return {
            ok: true,
            totalSyncedContacts: this.whatsapp.contacts.size,
            contacts: this.whatsapp.listContacts().map((c) => ({
              name: c.name,
              phone: c.phone,
              isGroup: c.isGroup,
            })),
          };
        }

        case 'send_whatsapp_message': {
          return await this.whatsapp.sendMessage(args.recipient, args.message);
        }

        case 'ignore_message': {
          return this.whatsapp.ignoreMessage({
            messageId: args.message_id,
            sender: args.sender,
          });
        }

        default:
          return { ok: false, error: `Herramienta desconocida: ${name}` };
      }
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  async close() {
    this.isOpen = false;
    if (this.session) {
      try {
        this.session.close();
      } catch {
        // Ignore close errors
      }
      this.session = null;
    }
  }
}
