const $ = (id) => document.getElementById(id);

const waBadge = $('waBadge');
const geminiBadge = $('geminiBadge');
const tokenBadge = $('tokenBadge');
const tokCostPen = $('tokCostPen');
const tokTotal = $('tokTotal');
const tokInput = $('tokInput');
const tokOutput = $('tokOutput');
const tokLast = $('tokLast');
const btnResetTokens = $('btnResetTokens');
const waQrBox = $('waQrBox');
const waQrImg = $('waQrImg');
const waConnectedBox = $('waConnectedBox');
const waUserName = $('waUserName');
const waUserPhone = $('waUserPhone');
const waInfoBox = $('waInfoBox');
const unreadBadge = $('unreadBadge');
const messageList = $('messageList');

const apiKeyInput = $('apiKeyInput');
const envKeyHint = $('envKeyHint');
const modelSelect = $('modelSelect');
const voiceSelect = $('voiceSelect');
const myNamesInput = $('myNamesInput');
const usdToPenInput = $('usdToPenInput');
const chkAutoAnnounce = $('chkAutoAnnounce');
const chkGroupOnlyMentions = $('chkGroupOnlyMentions');
const chkTranscribeVoice = $('chkTranscribeVoice');
const chkConfirmSend = $('chkConfirmSend');
const configDrawer = $('configDrawer');
const simIsGroup = $('simIsGroup');
const simGroupName = $('simGroupName');

const orb = $('orb');
const orbRing = orb.querySelector('.orb-ring');
const btnLiveToggle = $('btnLiveToggle');
const btnLiveLabel = $('btnLiveLabel');
const btnMute = $('btnMute');
const voiceHint = $('voiceHint');
const errorBanner = $('errorBanner');
const transcriptLog = $('transcriptLog');
const textForm = $('textForm');
const textInput = $('textInput');
const btnSendText = $('btnSendText');

let ws = null;
let messages = [];
let geminiStatus = 'disconnected'; // disconnected | connecting | connected
let isMuted = false;

// Audio capture & playback state
let captureCtx = null;
let micStream = null;
let workletNode = null;
let playbackCtx = null;
let nextPlayTime = 0;
let activeSources = [];

// Transcript streaming aggregation
let lastLogNode = null;
let lastLogRole = null;

function showError(msg) {
  if (!msg) {
    errorBanner.classList.add('hidden');
    errorBanner.textContent = '';
    return;
  }
  errorBanner.textContent = msg;
  errorBanner.classList.remove('hidden');
}

function escapeHtml(str = '') {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToInt16Array(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Int16Array(bytes.buffer);
}

// --- WhatsApp UI ---
function renderWhatsAppState(state) {
  waQrBox.classList.add('hidden');
  waConnectedBox.classList.add('hidden');
  waInfoBox.classList.add('hidden');

  if (state.status === 'connected') {
    waBadge.textContent = 'WhatsApp: Conectado';
    waBadge.className = 'pill pill-ok';
    waConnectedBox.classList.remove('hidden');
    waUserName.textContent = state.user?.name || 'WhatsApp conectado';
    const phonePart = state.user?.phone ? `+${state.user.phone}` : '';
    const contactsPart = `${state.contactCount || 0} contactos sincronizados`;
    waUserPhone.textContent = phonePart ? `${phonePart} · ${contactsPart}` : contactsPart;
  } else if (state.status === 'qr' && state.qrDataUrl) {
    waBadge.textContent = 'WhatsApp: Escanea QR';
    waBadge.className = 'pill pill-warn';
    waQrImg.src = state.qrDataUrl;
    waQrBox.classList.remove('hidden');
  } else if (state.status === 'connecting') {
    waBadge.textContent = 'WhatsApp: Conectando...';
    waBadge.className = 'pill pill-warn';
    waInfoBox.textContent = state.reason || 'Conectando con WhatsApp Web...';
    waInfoBox.classList.remove('hidden');
  } else {
    waBadge.textContent = 'WhatsApp: Desconectado';
    waBadge.className = 'pill pill-muted';
    waInfoBox.textContent = state.reason || 'Desconectado. Pulsa "Reconectar" para generar un QR.';
    waInfoBox.classList.remove('hidden');
  }
}

function renderMessages() {
  const unreadCount = messages.filter((m) => !m.fromMe && m.state === 'unread').length;
  unreadBadge.textContent = `${unreadCount} sin leer`;

  if (!messages.length) {
    messageList.innerHTML =
      '<div class="empty-state">Cuando lleguen mensajes a tu WhatsApp aparecerán aquí y Gemini Live te los leerá en voz alta.</div>';
    return;
  }

  messageList.innerHTML = messages
    .slice()
    .reverse()
    .map((m) => {
      const time = new Date(m.timestamp).toLocaleTimeString('es-PE', {
        hour: '2-digit',
        minute: '2-digit',
      });
      const senderLabel = m.fromMe
        ? `Tú → ${m.chatName}`
        : m.isGroup
          ? `${m.senderName} (${m.chatName})`
          : m.chatName || m.senderName;

      const stateLabels = {
        unread: ['Sin leer', 'tag-unread'],
        replied: ['Respondido', 'tag-replied'],
        ignored: ['Ignorado', 'tag-ignored'],
        sent: ['Enviado', 'tag-sent'],
      };
      const [label, cls] = stateLabels[m.state] || ['Recibido', 'tag-ignored'];
      const simTag = m.simulated ? '<span class="state-tag tag-sim">Simulado</span>' : '';
      const mentionTag = m.mentionedMe ? '<span class="state-tag tag-mention">@Te mencionaron</span>' : '';
      const voiceTag = m.isVoiceNote ? '<span class="state-tag tag-voice">Nota de voz</span>' : '';

      return `
        <div class="msg-card ${m.fromMe ? 'from-me' : ''} state-${m.state}">
          <div class="msg-top">
            <span class="msg-sender">${escapeHtml(senderLabel)}</span>
            <div class="msg-meta">
              ${simTag}
              ${mentionTag}
              ${voiceTag}
              <span class="state-tag ${cls}">${label}</span>
              <span>${time}</span>
            </div>
          </div>
          <div class="msg-text">${escapeHtml(m.text)}</div>
        </div>
      `;
    })
    .join('');
}

// --- Transcript & Tool Log ---
function clearEmptyLog() {
  const empty = transcriptLog.querySelector('.empty-state');
  if (empty) empty.remove();
}

function appendTranscript(role, text) {
  clearEmptyLog();
  if (lastLogNode && lastLogRole === role) {
    const body = lastLogNode.querySelector('.log-body');
    body.textContent += text;
  } else {
    const div = document.createElement('div');
    div.className = `log-item ${role === 'user' ? 'log-user' : 'log-assistant'}`;
    div.innerHTML = `<span class="log-role">${role === 'user' ? 'Tú' : 'Gemini Live'}</span><span class="log-body"></span>`;
    div.querySelector('.log-body').textContent = text;
    transcriptLog.appendChild(div);
    lastLogNode = div;
    lastLogRole = role;
  }
  transcriptLog.scrollTop = transcriptLog.scrollHeight;
}

function appendToolEvent(name, args, result) {
  clearEmptyLog();
  lastLogNode = null;
  lastLogRole = null;

  let summary = `${name}`;
  if (name === 'send_whatsapp_message') {
    summary = result?.ok
      ? `Mensaje enviado a ${result.recipient}: "${result.text}"${result.simulated ? ' (simulado)' : ''}`
      : `Error al enviar mensaje: ${result?.error || 'desconocido'}`;
  } else if (name === 'ignore_message') {
    summary = `Mensaje marcado como ignorado${args?.sender ? ` (${args.sender})` : ''}.`;
  } else if (name === 'get_recent_messages') {
    summary = `Consultó mensajes recientes (${result?.count ?? 0}).`;
  } else if (name === 'get_chat_history') {
    summary = `Leyó historial de "${args?.contact_name_or_phone || ''}".`;
  } else if (name === 'list_contacts') {
    summary = `Consultó lista de contactos.`;
  }

  const div = document.createElement('div');
  div.className = 'log-item log-tool';
  div.textContent = `⚡ ${summary}`;
  transcriptLog.appendChild(div);
  transcriptLog.scrollTop = transcriptLog.scrollHeight;
}

// --- Gemini Live Status & Audio ---
function setGeminiUiState(status, reason) {
  geminiStatus = status;
  if (status === 'connected') {
    geminiBadge.textContent = 'Gemini Live: Escuchando';
    geminiBadge.className = 'pill pill-live';
    orb.classList.add('active');
    btnLiveLabel.textContent = 'Detener';
    voiceHint.innerHTML = 'Habla con naturalidad. Si llega un WhatsApp, Gemini te avisará en voz alta.';
    btnMute.disabled = false;
    textInput.disabled = false;
    btnSendText.disabled = false;
    configDrawer.classList.add('hidden');
  } else if (status === 'connecting') {
    geminiBadge.textContent = 'Gemini Live: Conectando...';
    geminiBadge.className = 'pill pill-warn';
    btnLiveLabel.textContent = 'Conectando...';
    voiceHint.textContent = 'Conectando con Gemini Live API...';
  } else {
    geminiBadge.textContent = 'Gemini Live: Inactivo';
    geminiBadge.className = 'pill pill-muted';
    orb.classList.remove('active', 'speaking');
    orbRing.style.transform = 'scale(1)';
    btnLiveLabel.textContent = 'Iniciar Voz';
    voiceHint.innerHTML = reason
      ? `Desconectado: ${escapeHtml(reason)}`
      : 'Pulsa <strong>Iniciar Voz</strong> para activar el micrófono y hablar con Gemini Live.';
    btnMute.disabled = true;
    btnMute.textContent = 'Silenciar micrófono';
    isMuted = false;
    textInput.disabled = true;
    btnSendText.disabled = true;
    stopAudioCapture();
    stopAllPlayback();
  }
}

async function startAudioCapture() {
  micStream = await navigator.mediaDevices.getUserMedia({
    audio: {
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
  });

  captureCtx = new AudioContext();
  await captureCtx.audioWorklet.addModule('pcm-processor.js');

  const source = captureCtx.createMediaStreamSource(micStream);
  workletNode = new AudioWorkletNode(captureCtx, 'pcm16-processor');

  workletNode.port.onmessage = (event) => {
    if (isMuted || geminiStatus !== 'connected' || !ws || ws.readyState !== 1) return;
    const { pcm, rms } = event.data;
    const scale = 1 + Math.min(rms * 4.5, 0.38);
    orbRing.style.transform = `scale(${scale.toFixed(3)})`;
    ws.send(JSON.stringify({ type: 'audio_chunk', data: arrayBufferToBase64(pcm) }));
  };

  source.connect(workletNode);
}

function stopAudioCapture() {
  if (workletNode) {
    workletNode.disconnect();
    workletNode = null;
  }
  if (micStream) {
    micStream.getTracks().forEach((t) => t.stop());
    micStream = null;
  }
  if (captureCtx) {
    captureCtx.close().catch(() => {});
    captureCtx = null;
  }
}

function ensurePlaybackContext() {
  if (!playbackCtx || playbackCtx.state === 'closed') {
    playbackCtx = new AudioContext({ sampleRate: 24000 });
    nextPlayTime = 0;
  }
  if (playbackCtx.state === 'suspended') {
    playbackCtx.resume().catch(() => {});
  }
}

function playGeminiPcm24k(base64) {
  ensurePlaybackContext();
  const pcm16 = base64ToInt16Array(base64);
  if (!pcm16.length) return;

  const float32 = new Float32Array(pcm16.length);
  for (let i = 0; i < pcm16.length; i++) {
    float32[i] = pcm16[i] / 32768;
  }

  const audioBuffer = playbackCtx.createBuffer(1, float32.length, 24000);
  audioBuffer.copyToChannel(float32, 0);

  const src = playbackCtx.createBufferSource();
  src.buffer = audioBuffer;
  src.connect(playbackCtx.destination);

  const now = playbackCtx.currentTime;
  if (nextPlayTime < now + 0.02) {
    nextPlayTime = now + 0.04;
  }
  src.start(nextPlayTime);
  nextPlayTime += audioBuffer.duration;

  orb.classList.add('speaking');
  activeSources.push(src);
  src.onended = () => {
    activeSources = activeSources.filter((s) => s !== src);
    if (!activeSources.length) {
      orb.classList.remove('speaking');
    }
  };
}

function stopAllPlayback() {
  for (const src of activeSources) {
    try {
      src.stop();
    } catch {
      // ignore
    }
  }
  activeSources = [];
  nextPlayTime = 0;
  orb.classList.remove('speaking');
}

// --- WebSocket Connection to Local Node Server ---
function connectSocket() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}/ws`);

  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);

    switch (msg.type) {
      case 'init':
        renderWhatsAppState(msg.whatsapp);
        messages = msg.messages || [];
        renderMessages();
        if (msg.settings) applySettingsToUi(msg.settings);
        if (msg.usage) renderUsage(msg.usage);
        break;

      case 'settings_updated':
        if (msg.settings) applySettingsToUi(msg.settings);
        break;

      case 'wa_status':
        renderWhatsAppState(msg.data);
        break;

      case 'wa_message':
        messages.push(msg.data);
        if (messages.length > 250) messages.shift();
        renderMessages();
        break;

      case 'wa_messages_sync':
        messages = msg.data || [];
        renderMessages();
        break;

      case 'wa_error':
        showError(msg.error);
        break;

      case 'gemini_status':
        setGeminiUiState(msg.status, msg.reason);
        break;

      case 'gemini_error':
        showError(msg.error);
        break;

      case 'gemini_audio':
        playGeminiPcm24k(msg.data);
        break;

      case 'gemini_interrupted':
        stopAllPlayback();
        lastLogNode = null;
        lastLogRole = null;
        break;

      case 'gemini_turn_complete':
        lastLogNode = null;
        lastLogRole = null;
        break;

      case 'transcript':
        appendTranscript(msg.role, msg.text);
        break;

      case 'tool_event':
        appendToolEvent(msg.name, msg.args, msg.result);
        break;

      case 'gemini_usage':
        renderUsage(msg.usage);
        break;
    }
  };

  ws.onclose = () => {
    setGeminiUiState('disconnected', 'Se perdió la conexión con el servidor local');
    setTimeout(connectSocket, 2000);
  };
}

// --- Event Listeners ---
btnLiveToggle.addEventListener('click', async () => {
  showError('');

  if (geminiStatus === 'connected' || geminiStatus === 'connecting') {
    ws?.send(JSON.stringify({ type: 'gemini_stop' }));
    setGeminiUiState('disconnected');
    return;
  }

  try {
    ensurePlaybackContext();
    await startAudioCapture();

    const apiKey = apiKeyInput.value.trim();
    if (apiKey) {
      localStorage.setItem('gemini_api_key', apiKey);
    }

    ws.send(
      JSON.stringify({
        type: 'gemini_start',
        apiKey,
        model: modelSelect.value,
        voice: voiceSelect.value,
        autoAnnounce: chkAutoAnnounce.checked,
        confirmBeforeSend: chkConfirmSend.checked,
      })
    );
  } catch (err) {
    stopAudioCapture();
    showError(`No se pudo iniciar el micrófono o Gemini Live: ${err.message}`);
  }
});

btnMute.addEventListener('click', () => {
  isMuted = !isMuted;
  btnMute.textContent = isMuted ? 'Activar micrófono' : 'Silenciar micrófono';
  if (isMuted) {
    orbRing.style.transform = 'scale(1)';
    ws?.send(JSON.stringify({ type: 'audio_stream_end' }));
  }
});

$('btnToggleConfig').addEventListener('click', () => {
  configDrawer.classList.toggle('hidden');
});

$('btnClearLog').addEventListener('click', () => {
  transcriptLog.innerHTML =
    '<div class="empty-state">Aquí verás en tiempo real lo que hablas, lo que responde Gemini y los mensajes que envíe o ignore.</div>';
  lastLogNode = null;
  lastLogRole = null;
});

function syncPreferences() {
  if (ws && ws.readyState === 1) {
    ws.send(
      JSON.stringify({
        type: 'gemini_prefs',
        autoAnnounce: chkAutoAnnounce.checked,
        confirmBeforeSend: chkConfirmSend.checked,
      })
    );
  }
}

chkAutoAnnounce.addEventListener('change', syncPreferences);
chkConfirmSend.addEventListener('change', syncPreferences);

textForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const text = textInput.value.trim();
  if (!text || geminiStatus !== 'connected') return;
  appendTranscript('user', text);
  lastLogNode = null;
  lastLogRole = null;
  ws.send(JSON.stringify({ type: 'text_input', text }));
  textInput.value = '';
});

$('btnWaReconnect').addEventListener('click', () => {
  fetch('/api/whatsapp/reconnect', { method: 'POST' });
});

$('btnWaLogout').addEventListener('click', () => {
  if (confirm('¿Cerrar la sesión actual de WhatsApp en esta PC? Tendrás que volver a escanear el QR.')) {
    fetch('/api/whatsapp/logout', { method: 'POST' });
  }
});

simIsGroup.addEventListener('change', () => {
  simGroupName.classList.toggle('hidden', !simIsGroup.checked);
});

$('simForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const senderName = $('simSender').value.trim();
  const text = $('simText').value.trim();
  const isGroup = simIsGroup.checked;
  const groupName = simGroupName.value.trim() || 'Familia';
  if (!text) return;
  await fetch('/api/simulate-message', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ senderName, text, isGroup, groupName }),
  });
});

function applySettingsToUi(s) {
  if (!s) return;
  if (typeof s.groupOnlyMentions === 'boolean') {
    chkGroupOnlyMentions.checked = s.groupOnlyMentions;
  }
  if (typeof s.transcribeVoiceNotes === 'boolean') {
    chkTranscribeVoice.checked = s.transcribeVoiceNotes;
  }
  if (Array.isArray(s.myNames)) {
    myNamesInput.value = s.myNames.join(', ');
  }
  if (s.usdToPen) {
    usdToPenInput.value = s.usdToPen;
  }
}

async function saveServerSettings() {
  const payload = {
    groupOnlyMentions: chkGroupOnlyMentions.checked,
    transcribeVoiceNotes: chkTranscribeVoice.checked,
    myNames: myNamesInput.value,
    usdToPen: Number(usdToPenInput.value) || 3.75,
  };
  try {
    await fetch('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch {
    // ignore
  }
}

chkGroupOnlyMentions.addEventListener('change', saveServerSettings);
chkTranscribeVoice.addEventListener('change', saveServerSettings);
myNamesInput.addEventListener('change', saveServerSettings);
usdToPenInput.addEventListener('change', saveServerSettings);

const numFmt = new Intl.NumberFormat('es-PE');

function formatPen(amount, decimals = 4) {
  const val = Number(amount || 0);
  return `S/ ${val.toFixed(decimals)}`;
}

function renderUsage(u) {
  if (!u) return;
  const total = u.totalTokens || 0;
  const input = u.inputTokens || 0;
  const output = u.outputTokens || 0;
  const last = u.lastTurn?.totalTokens || 0;
  const costPen = Number(u.costPen || 0);
  const costUsd = Number(u.costUsd || 0);

  tokenBadge.textContent = `Tokens: ${numFmt.format(total)} · ${formatPen(costPen, 3)}`;
  tokCostPen.textContent = formatPen(costPen, 4);
  tokTotal.textContent = numFmt.format(total);
  tokInput.textContent = numFmt.format(input);
  tokOutput.textContent = numFmt.format(output);
  tokLast.textContent = numFmt.format(last);

  const details = [`≈ $${costUsd.toFixed(4)} USD (TC ${u.usdToPen || 3.75})`];
  if (u.inputAudioTokens) details.push(`Audio in: ${numFmt.format(u.inputAudioTokens)}`);
  if (u.outputAudioTokens) details.push(`Audio out: ${numFmt.format(u.outputAudioTokens)}`);
  if (u.voiceNoteTokens) details.push(`Notas de voz: ${numFmt.format(u.voiceNoteTokens)}`);
  if (u.thoughtsTokens) details.push(`Pensamiento: ${numFmt.format(u.thoughtsTokens)}`);
  tokenBadge.title = details.join(' · ');
}

btnResetTokens.addEventListener('click', () => {
  renderUsage({
    totalTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    costPen: 0,
    costUsd: 0,
    lastTurn: { totalTokens: 0 },
  });
  if (ws && ws.readyState === 1) {
    ws.send(JSON.stringify({ type: 'reset_usage' }));
  }
});

// Load saved settings & server defaults
async function init() {
  const savedKey = localStorage.getItem('gemini_api_key');
  if (savedKey) apiKeyInput.value = savedKey;

  try {
    const res = await fetch('/api/config');
    const cfg = await res.json();
    if (cfg.hasEnvApiKey) {
      envKeyHint.classList.remove('hidden');
    }
    if (cfg.defaultModel) modelSelect.value = cfg.defaultModel;
    if (cfg.defaultVoice) voiceSelect.value = cfg.defaultVoice;
  } catch {
    // ignore
  }

  connectSocket();
}

init();
