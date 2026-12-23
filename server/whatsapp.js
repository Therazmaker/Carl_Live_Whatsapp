import EventEmitter from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
  jidNormalizedUser,
} from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import pino from 'pino';
import QRCode from 'qrcode';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AUTH_DIR = path.resolve(__dirname, '..', 'auth_info');

function unwrapMessage(message) {
  if (!message) return null;
  return (
    message.ephemeralMessage?.message ||
    message.viewOnceMessage?.message ||
    message.viewOnceMessageV2?.message ||
    message
  );
}

function extractContextInfo(message) {
  const inner = unwrapMessage(message);
  if (!inner) return null;
  return (
    inner.extendedTextMessage?.contextInfo ||
    inner.imageMessage?.contextInfo ||
    inner.videoMessage?.contextInfo ||
    inner.audioMessage?.contextInfo ||
    inner.documentMessage?.contextInfo ||
    null
  );
}

function extractMessageText(message) {
  const inner = unwrapMessage(message);
  if (!inner) return '';

  if (inner.conversation) return inner.conversation;
  if (inner.extendedTextMessage?.text) return inner.extendedTextMessage.text;
  if (inner.imageMessage) {
    return inner.imageMessage.caption
      ? `[Imagen] ${inner.imageMessage.caption}`
      : '[Imagen sin texto]';
  }
  if (inner.videoMessage) {
    return inner.videoMessage.caption
      ? `[Video] ${inner.videoMessage.caption}`
      : '[Video sin texto]';
  }
  if (inner.audioMessage) {
    return inner.audioMessage.ptt ? '[Nota de voz]' : '[Audio]';
  }
  if (inner.documentMessage) {
    const name = inner.documentMessage.fileName || 'documento';
    const caption = inner.documentMessage.caption ? `: ${inner.documentMessage.caption}` : '';
    return `[Documento: ${name}${caption}]`;
  }
  if (inner.stickerMessage) return '[Sticker]';
  if (inner.locationMessage) return '[Ubicación compartida]';
  if (inner.contactMessage) {
    return `[Contacto: ${inner.contactMessage.displayName || 'Sin nombre'}]`;
  }
  return '';
}

function normalizeText(value = '') {
  return value
    .toString()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function phoneFromJid(jid = '') {
  return jid.split('@')[0].split(':')[0];
}

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function textMentionsAnyName(text, names = []) {
  if (!text || !names.length) return false;
  const normText = normalizeText(text);
  for (const name of names) {
    const normName = normalizeText(name);
    if (!normName || normName.length < 2) continue;
    const re = new RegExp(`(^|[^a-z0-9])${escapeRegex(normName)}([^a-z0-9]|$)`, 'i');
    if (re.test(normText)) return true;
  }
  return false;
}

export class WhatsAppBridge extends EventEmitter {
  constructor({ store, transcribeAudio } = {}) {
    super();
    this.store = store || null;
    this.transcribeAudio = transcribeAudio || null;
    this.sock = null;
    this.status = 'disconnected'; // disconnected | connecting | qr | connected
    this.qrDataUrl = null;
    this.user = null;
    this.messages = [];
    this.contacts = new Map();
    this.reconnectTimer = null;
    this.isStarting = false;
    this.connId = 0;
    this.reconnectAttempts = 0;
    this.connectedAt = 0;
    this.logger = pino({ level: 'silent' });

    if (this.store) {
      for (const c of this.store.data.contacts || []) {
        if (c?.jid) this.contacts.set(c.jid, c);
      }
      this.messages = Array.isArray(this.store.data.messages)
        ? [...this.store.data.messages]
        : [];
    }
  }

  getState() {
    return {
      status: this.status,
      qrDataUrl: this.qrDataUrl,
      user: this.user,
      messageCount: this.messages.length,
      contactCount: this.contacts.size,
      unreadCount: this.messages.filter((m) => !m.fromMe && m.state === 'unread').length,
    };
  }

  _setStatus(status, extra = {}) {
    this.status = status;
    if (status !== 'qr') {
      this.qrDataUrl = null;
    }
    this.emit('status', { ...this.getState(), ...extra });
  }

  _isMeJid(jid) {
    if (!jid || !this.user) return false;
    const norm = jidNormalizedUser(jid);
    const phone = phoneFromJid(norm);
    if (this.user.id && norm === this.user.id) return true;
    if (this.user.lid && norm === this.user.lid) return true;
    if (this.user.phone && phone && phone === this.user.phone) return true;
    return false;
  }

  _checkMentionedMe({ isGroup, text, contextInfo }) {
    if (!isGroup) return false;

    // 1. Explicit @mention in WhatsApp group
    const mentionedJids = contextInfo?.mentionedJid || [];
    if (mentionedJids.some((jid) => this._isMeJid(jid))) {
      return true;
    }

    // 2. Direct reply to one of my messages in the group
    if (contextInfo?.participant && this._isMeJid(contextInfo.participant)) {
      return true;
    }

    // 3. Name / nickname match in text or voice note transcript
    const settings = this.store?.getSettings() || {};
    const names = [...(settings.myNames || [])];
    if (this.user?.name) names.push(this.user.name);
    return textMentionsAnyName(text, names);
  }

  _shouldAnnounceMessage(record) {
    if (record.fromMe) return false;
    const settings = this.store?.getSettings() || { groupOnlyMentions: true };
    if (record.isGroup && settings.groupOnlyMentions) {
      return Boolean(record.mentionedMe);
    }
    return true;
  }

  _cleanupSocket(sock) {
    if (!sock) return;
    try {
      sock.ev.removeAllListeners();
    } catch {
      // ignore
    }
    try {
      sock.ws?.close?.();
    } catch {
      // ignore
    }
    try {
      sock.end?.(undefined);
    } catch {
      // ignore
    }
  }

  async start({ manual = false } = {}) {
    if (manual) {
      this.reconnectAttempts = 0;
    }
    if (this.isStarting) return;
    this.isStarting = true;
    clearTimeout(this.reconnectTimer);

    const myConnId = ++this.connId;
    if (this.sock) {
      this._cleanupSocket(this.sock);
      this.sock = null;
    }

    this._setStatus('connecting');

    try {
      const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
      let version;
      try {
        const latest = await fetchLatestBaileysVersion();
        version = latest.version;
      } catch {
        // Fallback to Baileys bundled version
      }

      const sock = makeWASocket({
        auth: state,
        version,
        logger: this.logger,
        browser: Browsers.windows('Chrome'),
        syncFullHistory: false,
        markOnlineOnConnect: false,
        keepAliveIntervalMs: 25000,
        connectTimeoutMs: 60000,
        retryRequestDelayMs: 2000,
      });

      this.sock = sock;

      sock.ev.on('creds.update', saveCreds);

      sock.ev.on('messaging-history.set', ({ chats = [], contacts = [], messages = [] }) => {
        if (myConnId !== this.connId) return;
        let addedContacts = 0;

        for (const c of contacts) {
          const jid = c.id || c.jid;
          const name = c.name || c.notify || c.verifiedName;
          if (jid && name) {
            this._upsertContact(jid, name, jid.endsWith('@g.us'), false);
            addedContacts++;
          }
        }

        for (const ch of chats) {
          const jid = ch.id;
          const name = ch.name || ch.subject || ch.conversationName;
          if (jid && name) {
            this._upsertContact(jid, name, jid.endsWith('@g.us'), false);
            addedContacts++;
          }
        }

        // Import up to 80 most recent historical messages silently (without announcing aloud)
        const recentHistory = messages.slice(-80);
        for (const msg of recentHistory) {
          if (!msg?.message) continue;
          const remoteJid = msg.key?.remoteJid;
          if (!remoteJid || remoteJid === 'status@broadcast' || remoteJid.endsWith('@newsletter')) {
            continue;
          }
          const text = extractMessageText(msg.message);
          if (!text) continue;
          const fromMe = Boolean(msg.key?.fromMe);
          const isGroup = remoteJid.endsWith('@g.us');
          const participantJid = msg.key?.participant || remoteJid;
          const senderPhone = phoneFromJid(participantJid);
          const chatName =
            this.contacts.get(remoteJid)?.name || (!isGroup ? msg.pushName : null) || phoneFromJid(remoteJid);
          const senderName = fromMe
            ? 'Tú'
            : msg.pushName || this.contacts.get(participantJid)?.name || senderPhone;
          const timestamp = msg.messageTimestamp
            ? Number(msg.messageTimestamp) * 1000
            : Date.now();

          if (!isGroup && !fromMe && msg.pushName) {
            this._upsertContact(remoteJid, msg.pushName, false, false);
          }

          const record = {
            id: msg.key?.id || `hist_${timestamp}_${Math.random().toString(36).slice(2, 6)}`,
            jid: remoteJid,
            chatName,
            senderName,
            senderPhone,
            isGroup,
            isVoiceNote: Boolean(unwrapMessage(msg.message)?.audioMessage),
            transcribed: false,
            mentionedMe: false,
            fromMe,
            text,
            timestamp,
            state: fromMe ? 'sent' : 'read',
            simulated: false,
          };
          this._recordMessage(record, false, false);
        }

        this.messages.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
        if (this.messages.length > 300) {
          this.messages = this.messages.slice(-300);
        }
        this._persist();
        console.log(
          `[WhatsApp] Historial sincronizado: ${this.contacts.size} contactos, ${this.messages.length} mensajes.`
        );
        this.emit('status', this.getState());
        this.emit('messages_updated', this.messages.slice(-60));
      });

      sock.ev.on('chats.upsert', (chats) => {
        if (myConnId !== this.connId) return;
        for (const ch of chats) {
          if (ch.id && (ch.name || ch.subject)) {
            this._upsertContact(ch.id, ch.name || ch.subject, ch.id.endsWith('@g.us'));
          }
        }
      });

      sock.ev.on('chats.update', (updates) => {
        if (myConnId !== this.connId) return;
        for (const ch of updates) {
          if (ch.id && (ch.name || ch.subject)) {
            this._upsertContact(ch.id, ch.name || ch.subject, ch.id.endsWith('@g.us'));
          }
        }
      });

      sock.ev.on('contacts.upsert', (contacts) => {
        if (myConnId !== this.connId) return;
        for (const c of contacts) {
          this._upsertContact(c.id, c.name || c.notify || c.verifiedName);
        }
        this.emit('status', this.getState());
      });

      sock.ev.on('contacts.update', (updates) => {
        if (myConnId !== this.connId) return;
        for (const c of updates) {
          if (c.id) {
            this._upsertContact(c.id, c.name || c.notify || c.verifiedName);
          }
        }
      });

      sock.ev.on('connection.update', async (update) => {
        if (myConnId !== this.connId) return;
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
          try {
            this.qrDataUrl = await QRCode.toDataURL(qr, {
              width: 280,
              margin: 2,
              color: { dark: '#0f172a', light: '#ffffff' },
            });
            this._setStatus('qr');
          } catch (err) {
            this.emit('error', `Error generando QR: ${err.message}`);
          }
        }

        if (connection === 'open') {
          this.connectedAt = Date.now();
          this.reconnectAttempts = 0;
          this.user = {
            id: sock.user?.id ? jidNormalizedUser(sock.user.id) : null,
            lid: sock.user?.lid ? jidNormalizedUser(sock.user.lid) : null,
            name: sock.user?.name || 'Mi WhatsApp',
            phone: sock.user?.id ? phoneFromJid(sock.user.id) : '',
          };
          console.log(`[WhatsApp] Conectado como ${this.user.name} (+${this.user.phone})`);
          this._setStatus('connected');

          // Fetch all participating groups so group names are immediately searchable
          sock
            .groupFetchAllParticipating()
            .then((groups) => {
              if (myConnId !== this.connId || !groups) return;
              for (const [jid, meta] of Object.entries(groups)) {
                if (meta?.subject) {
                  this._upsertContact(jid, meta.subject, true, false);
                }
              }
              this._persist();
              this.emit('status', this.getState());
            })
            .catch(() => {});
        }

        if (connection === 'close') {
          const boomErr = lastDisconnect?.error ? new Boom(lastDisconnect.error) : null;
          const statusCode = boomErr?.output?.statusCode;
          const errMsg = lastDisconnect?.error?.message || boomErr?.message || 'desconocido';
          console.log(`[WhatsApp] Conexión cerrada (código=${statusCode ?? 'N/A'}): ${errMsg}`);

          this._cleanupSocket(sock);
          if (this.sock === sock) {
            this.sock = null;
          }
          this.user = null;

          // 1. Logged out or forbidden -> stop and ask for fresh QR
          if (
            statusCode === DisconnectReason.loggedOut ||
            statusCode === DisconnectReason.forbidden
          ) {
            this._setStatus('disconnected', {
              reason: `Sesión cerrada por WhatsApp (código ${statusCode}). Pulsa "Cerrar sesión" y escanea un nuevo QR.`,
            });
            return;
          }

          // 2. Replaced by another open instance -> DO NOT loop!
          if (statusCode === DisconnectReason.connectionReplaced) {
            this._setStatus('disconnected', {
              reason:
                'Sesión reemplazada (código 440): hay otra ventana de esta app abierta con la misma sesión. Ciérrala y pulsa "Reconectar".',
            });
            return;
          }

          // 3. Corrupted local auth_info -> stop and advise reset
          if (
            statusCode === DisconnectReason.badSession ||
            statusCode === DisconnectReason.multideviceMismatch
          ) {
            this._setStatus('disconnected', {
              reason: `Sesión dañada o desincronizada (código ${statusCode}). Pulsa "Cerrar sesión" para generar un QR limpio.`,
            });
            return;
          }

          // 4. Normal post-QR restartRequired (515) -> reconnect once quickly
          if (statusCode === DisconnectReason.restartRequired) {
            this._setStatus('connecting', {
              reason: 'Reiniciando conexión tras vincular (515)...',
            });
            this.reconnectTimer = setTimeout(() => {
              this.start().catch(() => {});
            }, 1500);
            return;
          }

          // 5. Transient disconnect -> exponential backoff, stop after 5 rapid retries
          if (this.connectedAt && Date.now() - this.connectedAt > 20000) {
            this.reconnectAttempts = 0;
          }
          this.reconnectAttempts += 1;

          if (this.reconnectAttempts > 5) {
            this._setStatus('disconnected', {
              reason: `Se desconectó varias veces seguidas (último código: ${statusCode ?? 'N/A'} - ${errMsg}). Pulsa "Reconectar" o "Cerrar sesión" para volver a vincular.`,
            });
            return;
          }

          const delayMs = Math.min(3000 * Math.pow(2, this.reconnectAttempts - 1), 20000);
          this._setStatus('connecting', {
            reason: `Reconectando en ${Math.round(delayMs / 1000)}s (intento ${this.reconnectAttempts}/5, código ${statusCode ?? 'N/A'})...`,
          });
          this.reconnectTimer = setTimeout(() => {
            this.start().catch(() => {});
          }, delayMs);
        }
      });

      sock.ev.on('messages.upsert', async ({ messages, type }) => {
        if (myConnId !== this.connId) return;
        if (type !== 'notify' && type !== 'append') return;

        for (const msg of messages) {
          if (!msg.message) continue;
          const remoteJid = msg.key?.remoteJid;
          if (!remoteJid || remoteJid === 'status@broadcast' || remoteJid.endsWith('@newsletter')) {
            continue;
          }

          const inner = unwrapMessage(msg.message);
          let text = extractMessageText(msg.message);
          if (!text) continue;

          const fromMe = Boolean(msg.key?.fromMe);
          const isGroup = remoteJid.endsWith('@g.us');
          const isVoiceNote = Boolean(inner?.audioMessage);
          const contextInfo = extractContextInfo(msg.message);

          const participantJid = msg.key?.participant || remoteJid;
          const senderPhone = phoneFromJid(participantJid);
          const chatPhone = phoneFromJid(remoteJid);

          let chatName = this.contacts.get(remoteJid)?.name;
          if (isGroup && !chatName) {
            try {
              const meta = await sock.groupMetadata(remoteJid);
              chatName = meta?.subject || chatPhone;
              this._upsertContact(remoteJid, chatName, true);
            } catch {
              chatName = chatPhone;
            }
          }

          const pushName = msg.pushName || '';
          if (!isGroup && !fromMe && pushName) {
            this._upsertContact(remoteJid, pushName, false);
            chatName = pushName;
          } else if (!isGroup) {
            this._upsertContact(remoteJid, chatName || chatPhone, false);
          }

          const senderName = fromMe
            ? 'Tú'
            : pushName || this.contacts.get(participantJid)?.name || senderPhone;

          // Transcribe incoming voice notes when enabled
          const settings = this.store?.getSettings() || { transcribeVoiceNotes: true };
          let transcribed = false;
          if (isVoiceNote && !fromMe && type === 'notify' && settings.transcribeVoiceNotes && this.transcribeAudio) {
            try {
              const audioBuffer = await downloadMediaMessage(
                msg,
                'buffer',
                {},
                {
                  logger: this.logger,
                  reuploadRequest: sock.updateMediaMessage,
                }
              );
              const mimeType = inner.audioMessage?.mimetype || 'audio/ogg; codecs=opus';
              const transcript = await this.transcribeAudio(audioBuffer, mimeType);
              if (transcript) {
                text = `[Nota de voz]: ${transcript}`;
                transcribed = true;
              }
            } catch (err) {
              text = `[Nota de voz - no se pudo transcribir: ${err.message}]`;
            }
          }

          const mentionedMe = this._checkMentionedMe({ isGroup, text, contextInfo });
          const timestamp = msg.messageTimestamp
            ? Number(msg.messageTimestamp) * 1000
            : Date.now();

          const record = {
            id: msg.key?.id || `msg_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
            jid: remoteJid,
            chatName: chatName || senderName || chatPhone,
            senderName,
            senderPhone,
            isGroup,
            isVoiceNote,
            transcribed,
            mentionedMe,
            fromMe,
            text,
            timestamp,
            state: fromMe ? 'sent' : 'unread', // unread | replied | ignored | sent
            simulated: false,
          };

          this._recordMessage(record, type === 'notify');
        }
      });
    } catch (err) {
      this._setStatus('disconnected', { reason: err.message });
      this.emit('error', `Error iniciando WhatsApp: ${err.message}`);
    } finally {
      this.isStarting = false;
    }
  }

  _upsertContact(jid, name, isGroup = jid?.endsWith('@g.us'), shouldPersist = true) {
    if (!jid || jid === 'status@broadcast') return;
    const prev = this.contacts.get(jid) || {
      jid,
      name: phoneFromJid(jid),
      phone: phoneFromJid(jid),
      isGroup: Boolean(isGroup),
      lastTimestamp: 0,
    };
    this.contacts.set(jid, {
      ...prev,
      name: name || prev.name,
      isGroup: Boolean(isGroup),
      lastTimestamp: Date.now(),
    });
    if (shouldPersist) this._persist();
  }

  _persist() {
    if (!this.store) return;
    this.store.setContacts(Array.from(this.contacts.values()));
    this.store.setMessages(this.messages);
  }

  _recordMessage(record, shouldNotifyIncoming = true, shouldPersist = true) {
    if (this.messages.some((m) => m.id === record.id)) return;
    this.messages.push(record);
    if (this.messages.length > 300) {
      this.messages.shift();
    }
    if (shouldPersist) {
      this._persist();
      this.emit('message', record);
    }

    if (shouldNotifyIncoming && this._shouldAnnounceMessage(record)) {
      this.emit('incoming_message', record);
    }
  }

  simulateIncomingMessage({
    senderName = 'Mamá',
    phone = '51999888777',
    text,
    isGroup = false,
    groupName = 'Familia',
  }) {
    const cleanPhone = phone.replace(/[^\d]/g, '') || '51999888777';
    const jid = isGroup
      ? `sim_group_${normalizeText(groupName).replace(/[^a-z0-9]/g, '') || 'grupo'}@g.us`
      : `${cleanPhone}@s.whatsapp.net`;
    const chatName = isGroup ? groupName || 'Grupo de prueba' : senderName;
    this._upsertContact(jid, chatName, Boolean(isGroup));

    const finalText = text || 'Hola, ¿a qué hora llegas a cenar hoy?';
    const mentionedMe = this._checkMentionedMe({
      isGroup: Boolean(isGroup),
      text: finalText,
      contextInfo: null,
    });

    const record = {
      id: `sim_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      jid,
      chatName,
      senderName,
      senderPhone: cleanPhone,
      isGroup: Boolean(isGroup),
      isVoiceNote: false,
      transcribed: false,
      mentionedMe,
      fromMe: false,
      text: finalText,
      timestamp: Date.now(),
      state: 'unread',
      simulated: true,
    };

    this._recordMessage(record, true);
    return record;
  }

  getRecentMessages({ limit = 10, onlyUnread = false } = {}) {
    const filtered = onlyUnread
      ? this.messages.filter((m) => !m.fromMe && m.state === 'unread')
      : this.messages;
    return filtered.slice(-Math.max(1, Math.min(limit, 50)));
  }

  getChatHistory(query, limit = 12) {
    const jid = this.resolveRecipient(query)?.jid;
    if (!jid) {
      return {
        found: false,
        messages: [],
        error: `No encontré ningún chat que coincida con "${query}".`,
      };
    }
    const contact = this.contacts.get(jid);
    const msgs = this.messages
      .filter((m) => m.jid === jid)
      .slice(-Math.max(1, Math.min(limit, 30)));
    return {
      found: true,
      contact: contact || { jid, name: phoneFromJid(jid), phone: phoneFromJid(jid) },
      messages: msgs,
    };
  }

  listContacts() {
    return Array.from(this.contacts.values())
      .sort((a, b) => (b.lastTimestamp || 0) - (a.lastTimestamp || 0))
      .slice(0, 80);
  }

  searchContacts(query, limit = 15) {
    const q = normalizeText(query || '');
    const digits = (query || '').replace(/[^\d]/g, '');
    const tokens = q.split(/\s+/).filter(Boolean);
    if (!q && !digits) return this.listContacts().slice(0, limit);

    const scored = [];
    for (const c of this.contacts.values()) {
      const nameNorm = normalizeText(c.name || '');
      let score = 0;
      if (nameNorm === q) score = 100;
      else if (digits && c.phone && c.phone.includes(digits)) score = 95;
      else if (nameNorm.includes(q)) score = 80;
      else if (tokens.length && tokens.every((t) => nameNorm.includes(t))) score = 70;
      else if (tokens.length > 1) {
        const matched = tokens.filter((t) => nameNorm.includes(t)).length;
        if (matched > 0) score = Math.round((matched / tokens.length) * 55);
      }

      if (score > 0) {
        scored.push({ contact: c, score });
      }
    }

    scored.sort((a, b) => b.score - a.score || (b.contact.lastTimestamp || 0) - (a.contact.lastTimestamp || 0));
    return scored.slice(0, limit).map((s) => s.contact);
  }

  resolveRecipient(target) {
    if (!target) return null;
    const raw = target.toString().trim();

    if (raw.includes('@s.whatsapp.net') || raw.includes('@g.us') || raw.includes('@lid')) {
      return (
        this.contacts.get(raw) || { jid: raw, name: phoneFromJid(raw), phone: phoneFromJid(raw) }
      );
    }

    const matches = this.searchContacts(raw, 1);
    if (matches.length) {
      return matches[0];
    }

    const q = normalizeText(raw);
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i];
      if (normalizeText(m.chatName).includes(q) || normalizeText(m.senderName).includes(q)) {
        return { jid: m.jid, name: m.chatName, phone: m.senderPhone };
      }
    }

    const digits = raw.replace(/[^\d]/g, '');
    if (digits.length >= 7) {
      return { jid: `${digits}@s.whatsapp.net`, name: digits, phone: digits };
    }

    return null;
  }

  async sendMessage(target, text) {
    if (!text || !text.trim()) {
      throw new Error('El mensaje está vacío.');
    }

    const resolved = this.resolveRecipient(target);
    if (!resolved) {
      throw new Error(
        `No encontré el contacto "${target}". Pide el número con código de país o usa el nombre exacto de un chat reciente.`
      );
    }

    const hasSimulatedChat = this.messages.some((m) => m.jid === resolved.jid && m.simulated);

    if (this.status !== 'connected' || !this.sock) {
      if (hasSimulatedChat) {
        const record = {
          id: `sim_out_${Date.now()}`,
          jid: resolved.jid,
          chatName: resolved.name,
          senderName: 'Tú',
          senderPhone: resolved.phone,
          isGroup: resolved.jid.endsWith('@g.us'),
          isVoiceNote: false,
          transcribed: false,
          mentionedMe: false,
          fromMe: true,
          text: text.trim(),
          timestamp: Date.now(),
          state: 'sent',
          simulated: true,
        };
        this._markChatReplied(resolved.jid);
        this._recordMessage(record, false);
        return {
          ok: true,
          simulated: true,
          recipient: resolved.name,
          jid: resolved.jid,
          text: record.text,
          note: 'Enviado en modo simulación (WhatsApp aún no está vinculado).',
        };
      }
      throw new Error('WhatsApp no está conectado. Escanea el código QR primero.');
    }

    const sent = await this.sock.sendMessage(resolved.jid, { text: text.trim() });

    this._markChatReplied(resolved.jid);

    const record = {
      id: sent?.key?.id || `out_${Date.now()}`,
      jid: resolved.jid,
      chatName: resolved.name,
      senderName: 'Tú',
      senderPhone: this.user?.phone || '',
      isGroup: resolved.jid.endsWith('@g.us'),
      isVoiceNote: false,
      transcribed: false,
      mentionedMe: false,
      fromMe: true,
      text: text.trim(),
      timestamp: Date.now(),
      state: 'sent',
      simulated: false,
    };
    this._recordMessage(record, false);

    return {
      ok: true,
      simulated: false,
      recipient: resolved.name,
      jid: resolved.jid,
      text: record.text,
    };
  }

  _markChatReplied(jid) {
    let changed = false;
    for (const m of this.messages) {
      if (m.jid === jid && !m.fromMe && m.state === 'unread') {
        m.state = 'replied';
        changed = true;
      }
    }
    if (changed) {
      this._persist();
      this.emit('messages_updated', this.messages.slice(-60));
    }
  }

  ignoreMessage({ messageId, sender }) {
    let updated = 0;
    const senderNorm = sender ? normalizeText(sender) : '';

    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i];
      if (m.fromMe) continue;
      if (messageId && m.id === messageId) {
        m.state = 'ignored';
        updated++;
        break;
      }
      if (!messageId && senderNorm && m.state === 'unread') {
        if (
          normalizeText(m.chatName).includes(senderNorm) ||
          normalizeText(m.senderName).includes(senderNorm)
        ) {
          m.state = 'ignored';
          updated++;
        }
      }
    }

    if (updated === 0) {
      for (let i = this.messages.length - 1; i >= 0; i--) {
        const m = this.messages[i];
        if (!m.fromMe && m.state === 'unread') {
          m.state = 'ignored';
          updated++;
          break;
        }
      }
    }

    if (updated > 0) {
      this._persist();
      this.emit('messages_updated', this.messages.slice(-60));
    }
    return { ok: true, ignoredCount: updated };
  }

  async logout() {
    clearTimeout(this.reconnectTimer);
    try {
      if (this.sock) {
        await this.sock.logout();
      }
    } catch {
      // Ignore logout errors
    }
    this.sock = null;
    this.user = null;
    await fs.rm(AUTH_DIR, { recursive: true, force: true });
    this._setStatus('disconnected', {
      reason: 'Sesión cerrada. Genera un nuevo QR para volver a vincular.',
    });
  }
}
