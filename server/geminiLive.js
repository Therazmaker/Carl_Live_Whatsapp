import { GoogleGenAI, Modality, Type } from '@google/genai';

function buildSystemInstruction({ confirmBeforeSend = true } = {}) {
  const confirmationRule = confirmBeforeSend
    ? `REGLA DE CONFIRMACIÓN (ACTIVA): Antes de llamar a send_whatsapp_message, SIEMPRE repite al usuario en voz alta el destinatario y el texto exacto que vas a enviar, y pregúntale "¿Lo envío así?". Solo llama a send_whatsapp_message cuando el usuario confirme (por ejemplo: "sí", "envíalo", "dale", "mándalo").`
    : `ENVÍO DIRECTO (ACTIVO): Cuando el usuario te pida responder o enviar un mensaje y quede claro el destinatario y el contenido, llama directamente a send_whatsapp_message y confírmale brevemente que ya se envió.`;

  return `Eres un asistente personal de voz en tiempo real conectado al WhatsApp del usuario en su PC.
Habla siempre en español natural, cercano y conciso (respuestas cortas pensadas para escucharse por voz, sin formato markdown ni listas largas).

Cómo debes comportarte:
1. MENSAJES ENTRANTES: Cuando recibas una notificación del sistema con el prefijo "[NUEVO MENSAJE DE WHATSAPP]", interrumpe brevemente el silencio y dile al usuario en voz alta quién escribió y qué dice el mensaje de forma clara y rápida. Termina preguntando brevemente si quiere responder o ignorarlo.
   - Ejemplo: "Te escribió Mamá: ¿a qué hora llegas a cenar hoy? ¿Quieres responder o lo ignoramos?"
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
          'Obtiene los mensajes recientes de WhatsApp recibidos o enviados durante esta sesión.',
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
        name: 'list_contacts',
        description: 'Lista los contactos y grupos recientes conocidos en WhatsApp.',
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
  constructor({ whatsapp, onEvent }) {
    this.whatsapp = whatsapp;
    this.onEvent = onEvent;
    this.session = null;
    this.isOpen = false;
    this.autoAnnounce = true;
    this.confirmBeforeSend = true;
    this.usage = this._createEmptyUsage();
  }

  _createEmptyUsage() {
    return {
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      inputAudioTokens: 0,
      inputTextTokens: 0,
      outputAudioTokens: 0,
      outputTextTokens: 0,
      thoughtsTokens: 0,
      turns: 0,
      lastTurn: {
        totalTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
      },
    };
  }

  resetUsage() {
    this.usage = this._createEmptyUsage();
    this.onEvent({ type: 'gemini_usage', usage: this.usage });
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
      ? `${msg.senderName} en el grupo "${msg.chatName}"`
      : msg.chatName || msg.senderName;

    const prompt = `[NUEVO MENSAJE DE WHATSAPP]
ID: ${msg.id}
De: ${fromLabel} (JID: ${msg.jid})
Mensaje: "${msg.text}"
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
    const input = Number(meta.promptTokenCount || 0) + Number(meta.toolUsePromptTokenCount || 0);
    const output = Number(meta.responseTokenCount || 0);
    const thoughts = Number(meta.thoughtsTokenCount || 0);
    const total = Number(meta.totalTokenCount || input + output + thoughts);

    let inAudio = 0;
    let inText = 0;
    for (const d of meta.promptTokensDetails || []) {
      const count = Number(d.tokenCount || 0);
      if (d.modality === 'AUDIO') inAudio += count;
      else if (d.modality === 'TEXT') inText += count;
    }

    let outAudio = 0;
    let outText = 0;
    for (const d of meta.responseTokensDetails || []) {
      const count = Number(d.tokenCount || 0);
      if (d.modality === 'AUDIO') outAudio += count;
      else if (d.modality === 'TEXT') outText += count;
    }

    this.usage.inputTokens += input;
    this.usage.outputTokens += output;
    this.usage.thoughtsTokens += thoughts;
    this.usage.totalTokens += total;
    this.usage.inputAudioTokens += inAudio;
    this.usage.inputTextTokens += inText;
    this.usage.outputAudioTokens += outAudio;
    this.usage.outputTextTokens += outText;
    this.usage.turns += 1;
    this.usage.lastTurn = {
      totalTokens: total,
      inputTokens: input,
      outputTokens: output,
    };

    this.onEvent({ type: 'gemini_usage', usage: this.usage });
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
          const history = this.whatsapp.getChatHistory(
            args.contact_name_or_phone,
            args.limit || 10
          );
          return history;
        }

        case 'list_contacts': {
          return {
            ok: true,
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
