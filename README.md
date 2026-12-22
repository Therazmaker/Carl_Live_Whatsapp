# WhatsApp + Gemini Live (App local para PC Windows)

App local para Windows que conecta tu WhatsApp (mediante [Baileys](https://github.com/WhiskeySockets/Baileys), sin API oficial) con **Gemini Live API** para que puedas:

- Escuchar en voz alta cada mensaje nuevo que llega a tu WhatsApp.
- Responder por voz si quieres **responder** (dictando el mensaje) o **ignorarlo**.
- Preguntarle en cualquier momento *"¿qué mensajes sin leer tengo?"* o *"escríbele a Juan que llego en 10 minutos"*.
- Probar Gemini Live al instante con el **simulador de mensajes** integrado antes de vincular tu celular.

## Requisitos en Windows

1. **Node.js 20 o superior** (LTS): [https://nodejs.org](https://nodejs.org)
2. **Gemini API Key** (gratis en Google AI Studio): [https://aistudio.google.com/apikey](https://aistudio.google.com/apikey)
3. Navegador Chrome o Edge (recomendado usar audífonos o altavoces con cancelación de eco).

## Cómo ejecutarlo en Windows

1. Haz doble clic en **`iniciar-windows.bat`** (o ejecuta `npm install` y luego `npm start` en PowerShell/CMD).
2. Se abrirá automáticamente `http://localhost:3000` en tu navegador.
3. En el panel derecho (**Gemini Live**), pega tu `GEMINI_API_KEY` (o guárdala en el archivo `.env`).
4. En el panel izquierdo (**WhatsApp**), escanea el código QR desde tu celular (*WhatsApp → Dispositivos vinculados → Vincular un dispositivo*).
5. Pulsa **Iniciar Voz** y acepta el permiso de micrófono.

## Consejos de uso

- **Modo seguro:** Por defecto está activado *"Pedir mi confirmación antes de enviar un mensaje"*. Gemini repetirá el destinatario y el texto y esperará que digas *"sí, envíalo"* antes de mandar nada.
- **Prueba rápida sin celular:** Abre *"Probar sin celular (simular mensaje entrante)"* en el panel izquierdo, inicia Gemini Live y pulsa **Simular llegada**. Gemini te anunciará el mensaje en voz alta y podrás responderle o decirle que lo ignore.
- **Aviso sobre WhatsApp no oficial:** Baileys emula WhatsApp Web. Úsalo para uso personal y moderado; evita envíos masivos para reducir el riesgo de bloqueo de cuenta.
