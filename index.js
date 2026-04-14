// ============================================================
//  AGENTE DE OBRA — Servidor principal
//  Conecta WhatsApp Business API + Telegram con Claude AI
// ============================================================

import express from "express";
import fetch from "node-fetch";

const app = express();
app.use(express.json());

// ─── CONFIGURACIÓN (usá variables de entorno en Railway) ────
const {
  ANTHROPIC_API_KEY,
  WHATSAPP_TOKEN,        // Token de acceso de Meta
  WHATSAPP_VERIFY_TOKEN, // Token de verificación del webhook (inventalo vos)
  WHATSAPP_PHONE_ID,     // ID del número de WhatsApp Business
  TELEGRAM_BOT_TOKEN,    // Token del bot de Telegram (@BotFather)
  PORT = 3000,
} = process.env;

// ─── MEMORIA POR USUARIO ─────────────────────────────────────
// En producción podés reemplazar esto por una base de datos real
const userSessions = new Map();

function getSession(userId) {
  if (!userSessions.has(userId)) {
    userSessions.set(userId, {
      history: [],
      reuniones: [],
      notas: [],
      minutas: [],
    });
  }
  return userSessions.get(userId);
}

// ─── PROMPT DEL AGENTE ───────────────────────────────────────
const SYSTEM_PROMPT = `Sos un agente de gestión de obra de construcción. Ayudás al jefe de obra a organizar reuniones, notas, minutas y tareas.

Respondé siempre en español rioplatense, de forma breve y directa (máximo 3-4 líneas por respuesta, estamos en WhatsApp/Telegram).

Cuando el usuario pida algo, detectá la intención:
- "agendá reunión / reunion con X el lunes" → confirmá la reunión con fecha/hora
- "anotá / anotar que..." → confirmá que tomaste nota, clasificá como material/tarea/incidencia
- "registrá minuta / minuta de..." → pedí los puntos principales si faltan, luego confirmá
- "¿qué tengo?" / "pendientes" / "agenda" → mostrá resumen de reuniones y tareas pendientes
- "buscar / filtrar..." → devolvé la info relevante del contexto

Siempre terminá con una pregunta corta o sugerencia cuando sea útil.`;

// ─── LLAMADA A CLAUDE API ────────────────────────────────────
async function callClaude(session, userMessage) {
  session.history.push({ role: "user", content: userMessage });
  if (session.history.length > 30) {
    session.history = session.history.slice(-30);
  }

  const contextNote = `\n\n[Contexto actual: ${session.reuniones.length} reuniones, ${session.notas.length} notas, ${session.minutas.length} minutas registradas]`;

  const messages = [
    ...session.history.slice(0, -1),
    {
      role: "user",
      content: userMessage + contextNote,
    },
  ];

  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: "claude-sonnet-4-20250514",
      max_tokens: 500,
      system: SYSTEM_PROMPT,
      messages,
    }),
  });

  const data = await res.json();
  const reply = data.content?.[0]?.text || "No pude procesar eso, intentá de nuevo.";

  session.history.push({ role: "assistant", content: reply });

  // Guardar datos simples en la sesión según palabras clave
  const lowerMsg = userMessage.toLowerCase();
  if (lowerMsg.includes("anotá") || lowerMsg.includes("anotar")) {
    session.notas.push({ texto: userMessage, fecha: new Date().toLocaleDateString("es") });
  } else if (lowerMsg.includes("reunión") || lowerMsg.includes("reunion") || lowerMsg.includes("agendá")) {
    session.reuniones.push({ descripcion: userMessage, fecha: new Date().toLocaleDateString("es"), estado: "pendiente" });
  } else if (lowerMsg.includes("minuta")) {
    session.minutas.push({ descripcion: userMessage, fecha: new Date().toLocaleDateString("es") });
  }

  return reply;
}

// ═══════════════════════════════════════════════════════════════
//  WHATSAPP
// ═══════════════════════════════════════════════════════════════

// Verificación del webhook (Meta lo llama una vez al configurarlo)
app.get("/webhook/whatsapp", (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  if (mode === "subscribe" && token === WHATSAPP_VERIFY_TOKEN) {
    console.log("✅ WhatsApp webhook verificado");
    return res.status(200).send(challenge);
  }
  res.sendStatus(403);
});

// Mensajes entrantes de WhatsApp
app.post("/webhook/whatsapp", async (req, res) => {
  const entry = req.body.entry?.[0];
  const changes = entry?.changes?.[0];
  const message = changes?.value?.messages?.[0];

  if (!message || message.type !== "text") return res.sendStatus(200);

  const from = message.from; // número del usuario
  const text = message.text.body;

  console.log(`📱 WhatsApp [${from}]: ${text}`);

  try {
    const session = getSession("wa_" + from);
    const reply = await callClaude(session, text);
    await sendWhatsApp(from, reply);
  } catch (err) {
    console.error("Error WhatsApp:", err);
    await sendWhatsApp(from, "Tuve un problema técnico, probá en un momento.");
  }

  res.sendStatus(200);
});

async function sendWhatsApp(to, text) {
  await fetch(`https://graph.facebook.com/v18.0/${WHATSAPP_PHONE_ID}/messages`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${WHATSAPP_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      to,
      type: "text",
      text: { body: text },
    }),
  });
}

// ═══════════════════════════════════════════════════════════════
//  TELEGRAM
// ═══════════════════════════════════════════════════════════════

app.post("/webhook/telegram", async (req, res) => {
  const message = req.body.message;
  if (!message?.text) return res.sendStatus(200);

  const chatId = message.chat.id;
  const text = message.text;

  console.log(`💬 Telegram [${chatId}]: ${text}`);

  try {
    const session = getSession("tg_" + chatId);
    const reply = await callClaude(session, text);
    await sendTelegram(chatId, reply);
  } catch (err) {
    console.error("Error Telegram:", err);
    await sendTelegram(chatId, "Tuve un problema técnico, probá en un momento.");
  }

  res.sendStatus(200);
});

async function sendTelegram(chatId, text) {
  await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text }),
  });
}

// ─── Registrar el webhook de Telegram automáticamente ────────
async function registerTelegramWebhook(serverUrl) {
  if (!TELEGRAM_BOT_TOKEN) return;
  const url = `${serverUrl}/webhook/telegram`;
  const res = await fetch(
    `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/setWebhook`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url }),
    }
  );
  const data = await res.json();
  console.log("📡 Telegram webhook:", data.ok ? `✅ ${url}` : `❌ ${data.description}`);
}

// ═══════════════════════════════════════════════════════════════
//  HEALTH CHECK
// ═══════════════════════════════════════════════════════════════
app.get("/", (req, res) => {
  res.json({
    status: "ok",
    agente: "obra-v1",
    servicios: {
      whatsapp: !!WHATSAPP_TOKEN,
      telegram: !!TELEGRAM_BOT_TOKEN,
      claude: !!ANTHROPIC_API_KEY,
    },
  });
});

// ─── ARRANCAR ────────────────────────────────────────────────
app.listen(PORT, async () => {
  console.log(`\n🏗️  Agente de Obra corriendo en puerto ${PORT}`);
  console.log(`   WhatsApp: ${WHATSAPP_TOKEN ? "✅" : "❌ Falta WHATSAPP_TOKEN"}`);
  console.log(`   Telegram: ${TELEGRAM_BOT_TOKEN ? "✅" : "❌ Falta TELEGRAM_BOT_TOKEN"}`);
  console.log(`   Claude:   ${ANTHROPIC_API_KEY ? "✅" : "❌ Falta ANTHROPIC_API_KEY"}`);

  // En Railway la URL pública está en RAILWAY_PUBLIC_DOMAIN
  const railwayUrl = process.env.RAILWAY_PUBLIC_DOMAIN
    ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`
    : null;

  if (railwayUrl) {
    await registerTelegramWebhook(railwayUrl);
  } else {
    console.log("\n⚠️  Para registrar el webhook de Telegram, deployá en Railway primero.");
  }
});
