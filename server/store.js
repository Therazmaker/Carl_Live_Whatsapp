import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, '..', 'data');
const STORE_PATH = path.join(DATA_DIR, 'store.json');

const DEFAULT_SETTINGS = {
  groupOnlyMentions: true,
  myNames: ['Josú', 'Josu', 'Carl'],
  transcribeVoiceNotes: true,
  usdToPen: 3.75,
};

export function createEmptyUsage() {
  return {
    totalTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    inputAudioTokens: 0,
    inputTextTokens: 0,
    cachedInputTokens: 0,
    outputAudioTokens: 0,
    outputTextTokens: 0,
    thoughtsTokens: 0,
    voiceNoteTokens: 0,
    costUsd: 0,
    turns: 0,
    lastTurn: {
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
    },
  };
}

export class LocalStore {
  constructor() {
    this.data = {
      contacts: [],
      messages: [],
      settings: { ...DEFAULT_SETTINGS },
      usage: createEmptyUsage(),
    };
    this._saveTimer = null;
    this._loadSync();
  }

  _loadSync() {
    try {
      if (!fs.existsSync(STORE_PATH)) return;
      const raw = fs.readFileSync(STORE_PATH, 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed.contacts)) this.data.contacts = parsed.contacts;
      if (Array.isArray(parsed.messages)) this.data.messages = parsed.messages.slice(-300);
      if (parsed.settings && typeof parsed.settings === 'object') {
        this.data.settings = { ...DEFAULT_SETTINGS, ...parsed.settings };
      }
      if (parsed.usage && typeof parsed.usage === 'object') {
        this.data.usage = {
          ...createEmptyUsage(),
          ...parsed.usage,
          lastTurn: { ...createEmptyUsage().lastTurn, ...(parsed.usage.lastTurn || {}) },
        };
      }
    } catch (err) {
      console.error('No se pudo leer data/store.json, iniciando limpio:', err.message);
    }
  }

  scheduleSave() {
    clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => {
      this.flush().catch((err) => {
        console.error('Error guardando data/store.json:', err.message);
      });
    }, 400);
  }

  async flush() {
    await fsp.mkdir(DATA_DIR, { recursive: true });
    const tmpPath = `${STORE_PATH}.tmp`;
    await fsp.writeFile(tmpPath, JSON.stringify(this.data, null, 2), 'utf8');
    await fsp.rename(tmpPath, STORE_PATH);
  }

  getSettings() {
    return { ...this.data.settings };
  }

  updateSettings(patch = {}) {
    const next = { ...this.data.settings };
    if (typeof patch.groupOnlyMentions === 'boolean') {
      next.groupOnlyMentions = patch.groupOnlyMentions;
    }
    if (typeof patch.transcribeVoiceNotes === 'boolean') {
      next.transcribeVoiceNotes = patch.transcribeVoiceNotes;
    }
    if (Array.isArray(patch.myNames)) {
      next.myNames = patch.myNames.map((s) => String(s).trim()).filter(Boolean);
    } else if (typeof patch.myNames === 'string') {
      next.myNames = patch.myNames
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    }
    if (patch.usdToPen !== undefined) {
      const rate = Number(patch.usdToPen);
      if (Number.isFinite(rate) && rate > 0 && rate < 20) {
        next.usdToPen = rate;
      }
    }
    this.data.settings = next;
    this.scheduleSave();
    return this.getSettings();
  }

  getUsage() {
    return this.data.usage;
  }

  setUsage(usage) {
    this.data.usage = usage;
    this.scheduleSave();
  }

  setContacts(contactsArray) {
    this.data.contacts = contactsArray.slice(0, 5000);
    this.scheduleSave();
  }

  setMessages(messagesArray) {
    this.data.messages = messagesArray.slice(-300);
    this.scheduleSave();
  }
}
