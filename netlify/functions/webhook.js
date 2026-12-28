const {
  TELEGRAM_BOT_TOKEN,
  TELEGRAM_ALLOWED_USER_ID,
  TELEGRAM_WEBHOOK_SECRET,
  SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY,
  GEMINI_API_KEY,
  GEMINI_MODEL = "gemini-2.5-flash", // sovrascrivibile da variabile d'ambiente su Netlify
} = process.env;

const TELEGRAM_API = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}`;
const SUPABASE_REST = `${SUPABASE_URL}/rest/v1/flashcards`;

const SYSTEM_PROMPT = `You are a Mandarin Chinese flashcard generator for English-speaking learners.
Given a single Chinese word or expression (hanzi), return a JSON object with exactly these 5 fields:
- hanzi: the exact Chinese word or expression received (unchanged).
- pinyin: accurate Mandarin pinyin with tone marks (e.g., "kèbǎn yìnxiàng").
- translation: concise, natural English translation (no definitions or explanations).
- example_cn: one natural, contemporary Mandarin example sentence using the word, strictly in Chinese characters with NO pinyin.
- example_en: accurate, natural English translation of example_cn.
Rules:
- Output ONLY Chinese and English. Never use Italian or any other language.
- Do not include grammar notes, explanations, or extra text.`;

// --- Helper Telegram ---
async function telegramRequest(method, body, isFormData = false) {
  const res = await fetch(`${TELEGRAM_API}/${method}`, {
    method: "POST",
    headers: isFormData ? {} : { "Content-Type": "application/json" },
    body: isFormData ? body : JSON.stringify(body),
  });
  const data = await res.json();
  if (!data.ok) {
    throw new Error(`Telegram ${method} failed: ${JSON.stringify(data)}`);
  }
  return data;
}

async function sendMessage(chatId, text) {
  return telegramRequest("sendMessage", { chat_id: chatId, text });
}

// --- Helper Supabase (REST API) ---
function supabaseHeaders(extra = {}) {
  return {
    apikey: SUPABASE_SERVICE_ROLE_KEY,
    Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
    "Content-Type": "application/json",
    ...extra,
  };
}

async function countPendingCards() {
  const res = await fetch(`${SUPABASE_REST}?exported_at=is.null&select=id`, {
    method: "HEAD",
    headers: supabaseHeaders({ Prefer: "count=exact" }),
  });
  if (!res.ok) {
    throw new Error(`Supabase count failed: ${res.status} ${await res.text()}`);
  }
  const range = res.headers.get("content-range") || "0/0";
  return parseInt(range.split("/")[1] || "0", 10);
}

async function getPendingCards() {
  const res = await fetch(
    `${SUPABASE_REST}?exported_at=is.null&order=created_at.asc`,
    { headers: supabaseHeaders() }
  );
  if (!res.ok) {
    throw new Error(`Supabase select failed: ${res.status} ${await res.text()}`);
  }
  return res.json();
}

async function insertCard(card, updateId) {
  const res = await fetch(SUPABASE_REST, {
    method: "POST",
    headers: supabaseHeaders({ Prefer: "return=minimal" }),
    body: JSON.stringify({
      telegram_update_id: updateId,
      hanzi: card.hanzi,
      pinyin: card.pinyin,
      translation: card.translation,
      example_cn: card.example_cn,
      example_en: card.example_en,
    }),
  });

  // 409 / 23505 = update_id già salvato (retry duplicato di Telegram)
  if (res.status === 409) {
    return { duplicate: true };
  }
  if (!res.ok) {
    const errText = await res.text();
    if (errText.includes("23505")) return { duplicate: true };
    throw new Error(`Supabase insert failed: ${res.status} ${errText}`);
  }
  return { duplicate: false };
}

async function markCardsAsExported(ids) {
  if (!ids.length) return;
  const idList = ids.join(",");
  const res = await fetch(`${SUPABASE_REST}?id=in.(${idList})`, {
    method: "PATCH",
    headers: supabaseHeaders({ Prefer: "return=minimal" }),
    body: JSON.stringify({ exported_at: new Date().toISOString() }),
  });
  if (!res.ok) {
    throw new Error(`Supabase update failed: ${res.status} ${await res.text()}`);
  }
}

// --- Helper Gemini ---
async function generateFlashcard(inputHanzi, image = null) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${GEMINI_API_KEY}`;

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      system_instruction: { parts: [{ text: SYSTEM_PROMPT }] },
      contents: [
     {
       role: "user",
       parts: image
         ? [
             { text: "Read the Chinese word or expression in this cropped image and generate the flashcard." },
             { inlineData: { mimeType: image.mimeType, data: image.data } },
           ]
         : [{ text: inputHanzi }],
     },
   ],
      generationConfig: {
        temperature: 0.2,
        responseMimeType: "application/json",
        responseSchema: {
          type: "OBJECT",
          properties: {
            hanzi: { type: "STRING" },
            pinyin: { type: "STRING" },
            translation: { type: "STRING" },
            example_cn: { type: "STRING" },
            example_en: { type: "STRING" },
          },
          required: ["hanzi", "pinyin", "translation", "example_cn", "example_en"],
        },
      },
    }),
  });

  if (!res.ok) {
    throw new Error(`Gemini API failed: ${res.status} ${await res.text()}`);
  }

  const data = await res.json();
  const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!rawText) {
    throw new Error("Empty response from Gemini API");
  }

  const card = JSON.parse(rawText);
  const requiredFields = ["hanzi", "pinyin", "translation", "example_cn", "example_en"];
  for (const field of requiredFields) {
    if (typeof card[field] !== "string" || !card[field].trim()) {
      throw new Error(`Invalid or missing field from Gemini: ${field}`);
    }
    card[field] = card[field].trim();
  }

  // Garantisce che il fronte resti esattamente il vocabolo inviato (solo per input testuale)
  if (!image) {
    card.hanzi = inputHanzi;
  }
  return card;
}

// --- Helper CSV (2 colonne separate da ';', formato Anki HTML) ---
function sanitizeSemicolon(value) {
  return String(value ?? "").replace(/\r?\n/g, " ").replace(/;/g, ",").trim();
}

function buildCsv(rows) {
  const lines = rows.map((r) => {
    const front = sanitizeSemicolon(r.hanzi);
    const back = `${sanitizeSemicolon(r.pinyin)} - ${sanitizeSemicolon(r.translation)}<br><br>${sanitizeSemicolon(r.example_cn)} - ${sanitizeSemicolon(r.example_en)}`;
    return `${front};${back}`;
  });
  return lines.join("\n");
}

async function downloadTelegramPhotoBase64(fileId) {
  const token = process.env.TELEGRAM_BOT_TOKEN;

  // 1. Chiede a Telegram il percorso del file
  const infoRes = await fetch(
    `https://api.telegram.org/bot${token}/getFile?file_id=${encodeURIComponent(fileId)}`
  );
  const info = await infoRes.json();
  if (!info.ok || !info.result?.file_path) {
    throw new Error(`Telegram getFile failed: ${JSON.stringify(info)}`);
  }

  // 2. Scarica l'immagine e la converte in Base64
  const fileUrl = `https://api.telegram.org/file/bot${token}/${info.result.file_path}`;
  const imgRes = await fetch(fileUrl);
  if (!imgRes.ok) {
    throw new Error(`Telegram file download failed: ${imgRes.status}`);
  }

  const buffer = Buffer.from(await imgRes.arrayBuffer());
  const mimeType = info.result.file_path.endsWith(".png") ? "image/png" : "image/jpeg";
  return { data: buffer.toString("base64"), mimeType };
}

// --- Handler principale Netlify ---
exports.handler = async (event) => {
  if (event.httpMethod !== "POST") {
    return { statusCode: 405, body: "Method Not Allowed" };
  }

  // 1. Verifica segreto del webhook Telegram
  const headers = Object.fromEntries(
    Object.entries(event.headers || {}).map(([k, v]) => [k.toLowerCase(), v])
  );
  if (
    TELEGRAM_WEBHOOK_SECRET &&
    headers["x-telegram-bot-api-secret-token"] !== TELEGRAM_WEBHOOK_SECRET
  ) {
    return { statusCode: 403, body: "Forbidden" };
  }

  let update;
  try {
    update = JSON.parse(event.body || "{}");
  } catch {
    return { statusCode: 400, body: "Invalid JSON" };
  }

  const message = update.message;
  if (!message || (!message.text && !message.photo)) {
    return { statusCode: 200, body: "Ignored" };
  }

  // 2. Limita l'accesso al tuo Telegram User ID
  const userId = String(message.from?.id ?? "");
  if (userId !== String(TELEGRAM_ALLOWED_USER_ID)) {
    return { statusCode: 200, body: "Unauthorized user ignored" };
  }

  const chatId = message.chat.id;
  const text = (message.text || "").trim();
  const photos = message.photo || [];

  try {
    // Comando /start
    if (text === "/start") {
      await sendMessage(
        chatId,
        "Bot attivo!\n\nInviami un singolo vocabolo o un'espressione in cinese per generare la flashcard e salvarla.\n\nComandi disponibili:\n/count - numero di card in attesa\n/export - scarica il CSV per Anki"
      );
      return { statusCode: 200, body: "OK" };
    }

    // Comando /count
    if (text === "/count") {
      const count = await countPendingCards();
      await sendMessage(chatId, `Flashcard in attesa di esportazione: ${count}`);
      return { statusCode: 200, body: "OK" };
    }

    // Comando /export
    if (text === "/export") {
      const rows = await getPendingCards();
      if (rows.length === 0) {
        await sendMessage(chatId, "Non ci sono nuove flashcard da esportare.");
        return { statusCode: 200, body: "OK" };
      }

      const csvContent = buildCsv(rows);
      const dateStr = new Date().toISOString().slice(0, 10);
      const filename = `anki_chinese_${dateStr}.csv`;

      const form = new FormData();
      form.append("chat_id", String(chatId));
      form.append("caption", `Esportazione completata: ${rows.length} flashcard.`);
      form.append(
        "document",
        new Blob([csvContent], { type: "text/csv;charset=utf-8" }),
        filename
      );

      // Prima invia il file su Telegram
      await telegramRequest("sendDocument", form, true);

      // Solo se l'invio riesce, segna le card come esportate
      await markCardsAsExported(rows.map((r) => r.id));

      return { statusCode: 200, body: "OK" };
    }

    // Ignora altri comandi non previsti
    if (text.startsWith("/")) {
      await sendMessage(chatId, "Comando non riconosciuto. Usa /start, /count o /export.");
      return { statusCode: 200, body: "OK" };
    }

    // 3. Elaborazione vocabolo cinese
    let card;
if (photos.length > 0) {
  const bestPhoto = photos[photos.length - 1];
  const image = await downloadTelegramPhotoBase64(bestPhoto.file_id);
  card = await generateFlashcard("", image);
} else {
  card = await generateFlashcard(text);
}
    const { duplicate } = await insertCard(card, update.update_id);

    if (duplicate) {
      return { statusCode: 200, body: "Duplicate update ignored" };
    }

    const pendingCount = await countPendingCards();
    const reply = [
      "FRONT:",
      card.hanzi,
      "",
      "BACK:",
      card.pinyin,
      card.translation,
      card.example_cn,
      card.example_en,
      "",
      `Salvata! (${pendingCount} in attesa di esportazione)`,
    ].join("\n");

    await sendMessage(chatId, reply);
    return { statusCode: 200, body: "OK" };
  } catch (err) {
    console.error("Webhook error:", err);
    try {
      await sendMessage(
        chatId,
        "Si è verificato un errore durante l'elaborazione. Riprova tra poco."
      );
    } catch {
      // evita crash se anche la notifica fallisce
    }
    // Risponde 200 per evitare retry infiniti di Telegram su errori applicativi
    return { statusCode: 200, body: "Handled error" };
  }
};
