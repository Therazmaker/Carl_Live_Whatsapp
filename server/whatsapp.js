import EventEmitter from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
  jidNormalizedUser,
} from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import pino from 'pino';
import QRCode from 'qrcode';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AUTH_DIR = path.resolve(__dirname, '..', 'auth_info');

function extractMessageText(message) {
  if (!message) return '';

  // Unwrap ephemeral or viewOnce containers if present
  const inner =
    message.ephemeralMessage?.message ||
    message.viewOnceMessage?.message ||
    message.viewOnceMessageV2?.message ||
    message;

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

export class WhatsAppBridge extends EventEmitter {
  constructor() {
    super();
    this.sock = null;
    this.status = 'disconnected'; // disconnected | connecting | qr | connected
    this.qrDataUrl = null;
    this.user = null;
    this.messages = []; // newest last, capped at 250
    this.contacts = new Map(); // jid -> { jid, name, phone, isGroup, lastTimestamp }
    this.reconnectTimer = null;
    this.isStarting = false;
    this.logger = pino({ level: 'silent' });
  }

  getState() {
    return {
      status: this.status,
      qrDataUrl: this.qrDataUrl,
      user: this.user,
      messageCount: this.messages.length,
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

  async start() {
    if (this.isStarting) return;
    this.isStarting = true;
    clearTimeout(this.reconnectTimer);
    this._setStatus('connecting');

    try {
      const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
      let version;
      try {
        const latest = await fetchLatestBaileysVersion();
        version = latest.version;
      } catch {
        // Fallback to Baileys bundled version if offline or version fetch fails
      }

      const sock = makeWASocket({
        auth: state,
        version,
        logger: this.logger,
        browser: ['WhatsApp Gemini Live PC', 'Chrome', '1.0.0'],
        syncFullHistory: false,
        markOnlineOnConnect: false,
      });

      this.sock = sock;

      sock.ev.on('creds.update', saveCreds);

      sock.ev.on('contacts.upsert', (contacts) => {
        for (const c of contacts) {
          this._upsertContact(c.id, c.name || c.notify || c.verifiedName);
        }
      });

      sock.ev.on('contacts.update', (updates) => {
        for (const c of updates) {
          if (c.id) {
            this._upsertContact(c.id, c.name || c.notify || c.verifiedName);
          }
        }
      });

      sock.ev.on('connection.update', async (update) => {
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
          this.user = {
            id: sock.user?.id ? jidNormalizedUser(sock.user.id) : null,
            name: sock.user?.name || 'Mi WhatsApp',
            phone: sock.user?.id ? phoneFromJid(sock.user.id) : '',
          };
          this._setStatus('connected');
        }

        if (connection === 'close') {
          const statusCode = new Boom(lastDisconnect?.error)?.output?.statusCode;
          const loggedOut = statusCode === DisconnectReason.loggedOut;
          this.user = null;
          this.sock = null;

          if (loggedOut) {
            this._setStatus('disconnected', { reason: 'Sesión cerrada en WhatsApp' });
          } else {
            this._setStatus('connecting', { reason: 'Reconectando con WhatsApp...' });
            this.reconnectTimer = setTimeout(() => {
              this.start().catch(() => {});
            }, 3000);
          }
        }
      });

      sock.ev.on('messages.upsert', async ({ messages, type }) => {
        if (type !== 'notify' && type !== 'append') return;

        for (const msg of messages) {
          if (!msg.message) continue;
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

  _upsertContact(jid, name, isGroup = jid?.endsWith('@g.us')) {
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
  }

  _recordMessage(record, shouldNotifyIncoming = true) {
    if (this.messages.some((m) => m.id === record.id)) return;
    this.messages.push(record);
    if (this.messages.length > 250) {
      this.messages.shift();
    }

    this.emit('message', record);

    if (!record.fromMe && shouldNotifyIncoming) {
      this.emit('incoming_message', record);
    }
  }

  simulateIncomingMessage({ senderName = 'Mamá', phone = '51999888777', text }) {
    const cleanPhone = phone.replace(/[^\d]/g, '') || '51999888777';
    const jid = `${cleanPhone}@s.whatsapp.net`;
    this._upsertContact(jid, senderName, false);

    const record = {
      id: `sim_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      jid,
      chatName: senderName,
      senderName,
      senderPhone: cleanPhone,
      isGroup: false,
      fromMe: false,
      text: text || 'Hola, ¿a qué hora llegas a cenar hoy?',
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
      return { found: false, messages: [], error: `No encontré ningún chat que coincida con "${query}".` };
    }
    const contact = this.contacts.get(jid);
    const msgs = this.messages.filter((m) => m.jid === jid).slice(-Math.max(1, Math.min(limit, 30)));
    return {
      found: true,
      contact: contact || { jid, name: phoneFromJid(jid), phone: phoneFromJid(jid) },
      messages: msgs,
    };
  }

  listContacts() {
    return Array.from(this.contacts.values())
      .sort((a, b) => (b.lastTimestamp || 0) - (a.lastTimestamp || 0))
      .slice(0, 50);
  }

  resolveRecipient(target) {
    if (!target) return null;
    const raw = target.toString().trim();

    if (raw.includes('@s.whatsapp.net') || raw.includes('@g.us') || raw.includes('@lid')) {
      return this.contacts.get(raw) || { jid: raw, name: phoneFromJid(raw), phone: phoneFromJid(raw) };
    }

    const q = normalizeText(raw);

    // 1. Exact or partial match on known contacts
    let best = null;
    for (const contact of this.contacts.values()) {
      const nameNorm = normalizeText(contact.name);
      if (nameNorm === q || contact.phone === raw.replace(/[^\d]/g, '')) {
        return contact;
      }
      if (!best && nameNorm && (nameNorm.includes(q) || q.includes(nameNorm))) {
        best = contact;
      }
    }
    if (best) return best;

    // 2. Match against recent message senders
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i];
      if (
        normalizeText(m.chatName).includes(q) ||
        normalizeText(m.senderName).includes(q)
      ) {
        return { jid: m.jid, name: m.chatName, phone: m.senderPhone };
      }
    }

    // 3. Fallback: if user provided a phone number with >= 7 digits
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

    // Check if the target is a simulated chat while WhatsApp is disconnected
    const hasSimulatedChat = this.messages.some((m) => m.jid === resolved.jid && m.simulated);

    if (this.status !== 'connected' || !this.sock) {
      if (hasSimulatedChat) {
        const record = {
          id: `sim_out_${Date.now()}`,
          jid: resolved.jid,
          chatName: resolved.name,
          senderName: 'Tú',
          senderPhone: resolved.phone,
          isGroup: false,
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
      this.emit('messages_updated', this.messages.slice(-50));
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

    // If neither matched, ignore the most recent unread message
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
      this.emit('messages_updated', this.messages.slice(-50));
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
      // Ignore logout errors if already closed
    }
    this.sock = null;
    this.user = null;
    await fs.rm(AUTH_DIR, { recursive: true, force: true });
    this._setStatus('disconnected', { reason: 'Sesión cerrada. Genera un nuevo QR para volver a vincular.' });
  }
}
