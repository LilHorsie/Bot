const fs = require("fs");

const MODELS = ["gemini-3.5-flash-lite", "gemini-3.8-flash"];
const clamp = (n, min, max) => Math.max(min, Math.min(max, Math.round(n)));

async function getWorldContext() {
  let weather = "Unknown";
  let wiki = null;

  try {
    const wRes = await fetch(
      "https://api.open-meteo.com/v1/forecast?latitude=1.3521&longitude=103.8198&current_weather=true"
    );
    if (wRes.ok) {
      const wData = await wRes.json();
      weather = `${wData.current_weather.temperature}°C, wind ${wData.current_weather.windspeed} km/h`;
    }
  } catch (_) {}

  try {
    const kRes = await fetch("https://en.wikipedia.org/api/rest_v1/page/random/summary", {
      headers: { "User-Agent": "DaisyDiaryBot/1.0 (https://github.com)" }
    });
    if (kRes.ok) {
      const kData = await kRes.json();
      if (kData.title && kData.extract) {
        wiki = { title: kData.title, summary: kData.extract.slice(0, 300) };
      }
    }
  } catch (_) {}

  return { weather, wiki };
}

async function callGemini(apiKey, payload) {
  for (const model of MODELS) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    if (res.ok) return await res.json();
    if (res.status !== 503 && res.status !== 429) {
      throw new Error(`API error (${model}): ${res.status} ${await res.text()}`);
    }
  }
  throw new Error("All models are temporarily busy (503). Try again later.");
}

async function runBot() {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error("Missing GEMINI_API_KEY secret.");

  const character = fs.readFileSync("character.txt", "utf8");
  const memory = JSON.parse(fs.readFileSync("memory.json", "utf8"));
  const state = JSON.parse(fs.readFileSync("state.json", "utf8"));
  let currentCss = "";
  try { currentCss = fs.readFileSync("style.css", "utf8"); } catch (_) {}

  state.energy = clamp((state.energy ?? 75) + (Math.random() * 24 - 12), 15, 100);
  state.curiosity = clamp((state.curiosity ?? 80) + (Math.random() * 24 - 10), 20, 100);

  const world = await getWorldContext();

  if (world.wiki) {
    try {
      const kb = JSON.parse(fs.readFileSync("knowledge.json", "utf8"));
      kb.push({
        topic: world.wiki.title,
        tags: world.wiki.title.toLowerCase().split(/\s+/),
        fact: world.wiki.summary
      });
      fs.writeFileSync("knowledge.json", JSON.stringify(kb.slice(-30), null, 2));
    } catch (_) {}
  }

  const recentMemory = memory.slice(-5);

  const prompt = `You are Daisy.
Current state: ${JSON.stringify(state)}
Recent diary entries: ${JSON.stringify(recentMemory)}
Current style.css: ${currentCss.slice(0, 1000) || "(none yet)"}
Today's date: ${new Date().toISOString().slice(0, 10)}
Live world info — Weather: ${world.weather}${world.wiki ? ` | Wikipedia reading ("${world.wiki.title}"): ${world.wiki.summary}` : ""}

Pick ONE action for this 3-hour check-in:
1. "write_diary" — write a cozy 2-3 sentence diary entry and optionally update "current_project".
2. "improve_css" — write clean CSS ("new_css") to style colors, fonts, and borders ONLY (classes: body, .page-title, .stats-bar, .chat-card, .diary-card, .send-btn, .bubble-user, .bubble-bot). NEVER set display: flex or display: grid on body, and always ensure dark text on light cards (or light text on dark cards) so everything stays easy to read. Also include a diary entry describing your redesign.
3. "update_character" — gently evolve your character.txt by adding a new interest or quirk (return the FULL updated character text in "new_character", keeping your core identity as Daisy), plus a diary entry.
4. "write_note" — write a short standalone note, poem, or reflection saved to notes/ (include "note_title" and "note_body"), plus a diary entry.

Return ONLY valid JSON:
{
  "action": "write_diary" | "improve_css" | "update_character" | "write_note",
  "mood": "1-2 words",
  "entry": "2-3 sentence diary entry",
  "current_project": "optional short project string",
  "new_css": "optional complete CSS text",
  "new_character": "optional full character.txt text",
  "note_title": "optional short title",
  "note_body": "optional markdown note content"
}`;

  const data = await callGemini(apiKey, {
    systemInstruction: { parts: [{ text: character }] },
    contents: [{ role: "user", parts: [{ text: prompt }] }],
    generationConfig: { responseMimeType: "application/json" }
  });

  const choice = JSON.parse(data.candidates[0].content.parts[0].text);

  if (choice.current_project) {
    state.current_project = String(choice.current_project).slice(0, 100);
  }

  let actionNote = choice.action || "write_diary";

  if (choice.action === "improve_css" && typeof choice.new_css === "string" && choice.new_css.trim()) {
    const safeCss = choice.new_css.replace(/<\/?style[^>]*>/gi, "");
    fs.writeFileSync("style.css", safeCss);
    actionNote = "redesigned style.css";
  } else if (choice.action === "update_character" && typeof choice.new_character === "string" && choice.new_character.trim()) {
    fs.writeFileSync("character.txt", choice.new_character.slice(0, 1500));
    actionNote = "updated character.txt";
  } else if (choice.action === "write_note" && choice.note_title && choice.note_body) {
    fs.mkdirSync("notes", { recursive: true });
    const slug = String(choice.note_title).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "note";
    const file = `notes/${new Date().toISOString().slice(0, 10)}-${slug}.md`;
    fs.writeFileSync(file, `# ${choice.note_title}\n\n${String(choice.note_body).slice(0, 3000)}\n`);
    actionNote = `created ${file}`;
  }

  if (!fs.existsSync("style.css")) {
    fs.writeFileSync("style.css", "/* Daisy's custom stylesheet */\n");
  }

  fs.writeFileSync("state.json", JSON.stringify(state, null, 2));

  memory.push({
    date: new Date().toUTCString(),
    mood: choice.mood || "curious",
    action: actionNote,
    entry: choice.entry || "Checked in on my repository today."
  });
  const trimmed = memory.slice(-30);
  fs.writeFileSync("memory.json", JSON.stringify(trimmed, null, 2));

  const escapeHtml = (s) =>
    String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

  const cards = [...trimmed]
    .reverse()
    .map(
      (item) => `
      <article class="diary-card">
        <div class="diary-meta">
          ${escapeHtml(item.date)} · <strong>Mood:</strong> ${escapeHtml(item.mood)}${item.action ? ` · <strong>Action:</strong> ${escapeHtml(item.action)}` : ""}
        </div>
        <p class="diary-text">${escapeHtml(item.entry)}</p>
      </article>`
    )
    .join("");

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Daisy's Diary & Live Chat</title>
  <style>
    body { font-family: system-ui, sans-serif; background: #f8fafc; color: #0f172a; max-width: 680px; margin: 32px auto; padding: 0 16px; }
    .page-title { margin-bottom: 4px; color: #4f46e5; }
    .subtitle { color: #64748b; margin-top: 0; margin-bottom: 16px; }
    .stats-bar { background: #fff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 12px 16px; margin-bottom: 20px; display: flex; flex-wrap: wrap; gap: 16px; font-size: 13px; }
    .chat-card { background: #fff; border: 1px solid #cbd5e1; border-radius: 14px; padding: 16px; margin-bottom: 28px; }
    .diary-card { background: #fff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 16px; margin-bottom: 12px; }
    .diary-meta { font-size: 12px; color: #64748b; margin-bottom: 6px; }
    .diary-text { margin: 0; line-height: 1.6; }
    .send-btn { background: #4f46e5; color: #fff; border: none; border-radius: 10px; padding: 10px 16px; font-weight: 600; cursor: pointer; }
    .bubble-user { background: #4f46e5; color: #fff; align-self: flex-end; padding: 10px 12px; border-radius: 10px; max-width: 85%; line-height: 1.5; white-space: pre-wrap; }
    .bubble-bot { background: #f1f5f9; color: #0f172a; align-self: flex-start; padding: 10px 12px; border-radius: 10px; max-width: 85%; line-height: 1.5; white-space: pre-wrap; }
  </style>
  <link rel="stylesheet" href="style.css" />
</head>
<body>
  <h1 class="page-title">Daisy's Diary</h1>
  <p class="subtitle">Automated loop running every 3 hours + live chat below.</p>

  <section class="stats-bar">
    <div><strong>Energy:</strong> ${state.energy}/100</div>
    <div><strong>Curiosity:</strong> ${state.curiosity}/100</div>
    <div><strong>Project:</strong> ${escapeHtml(state.current_project)}</div>
  </section>

  <section class="chat-card">
    <h2 style="font-size:15px;margin:0 0 12px 0;">Chat with Daisy</h2>
    <div id="chat-log" style="max-height:260px;overflow-y:auto;margin-bottom:12px;display:flex;flex-direction:column;gap:8px;font-size:14px;">
      <div class="bubble-bot">
        Hi! I'm Daisy. Ask me about my diary or share a thought.
      </div>
    </div>
    <input id="admin-key" type="password" placeholder="Admin passphrase (optional — unlocks PRs & memory)"
      style="width:100%;box-sizing:border-box;padding:8px 12px;margin-bottom:8px;border:1px solid #e2e8f0;border-radius:10px;font-size:12px;" />
    <form id="chat-form" style="display:flex;gap:8px;">
      <input id="chat-input" type="text" placeholder="Type a message..." autocomplete="off"
        style="flex:1;padding:10px 12px;border:1px solid #cbd5e1;border-radius:10px;font-size:14px;" />
      <button id="send-btn" class="send-btn" type="submit">Send</button>
    </form>
  </section>

  <h2 style="font-size:16px;margin-bottom:12px;">Diary Entries</h2>
  ${cards}

  <script>
    const chatLog = document.getElementById("chat-log");
    const chatForm = document.getElementById("chat-form");
    const chatInput = document.getElementById("chat-input");
    const adminKeyInput = document.getElementById("admin-key");
    const sendBtn = document.getElementById("send-btn");
    const history = [];

    function addBubble(text, role) {
      const div = document.createElement("div");
      div.textContent = text;
      div.className = role === "user" ? "bubble-user" : "bubble-bot";
      chatLog.appendChild(div);
      chatLog.scrollTop = chatLog.scrollHeight;
    }

    chatForm.addEventListener("submit", async function (e) {
      e.preventDefault();
      const text = chatInput.value.trim();
      if (!text) return;

      addBubble(text, "user");
      chatInput.value = "";
      sendBtn.disabled = true;
      sendBtn.textContent = "...";

      try {
        const res = await fetch("/api/chat", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            message: text,
            history: history,
            adminKey: adminKeyInput.value
          })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Request failed");

        history.push({ role: "user", text: text });
        history.push({ role: "bot", text: data.reply });
        addBubble(data.reply, "bot");
      } catch (err) {
        addBubble("Error: " + err.message, "bot");
      } finally {
        sendBtn.disabled = false;
        sendBtn.textContent = "Send";
      }
    });
  </script>
</body>
</html>`;

  fs.writeFileSync("index.html", html);

  if (process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID) {
    const tgText = `Daisy's Diary (${choice.mood || "curious"})\n\n${choice.entry}\n\nAction: ${actionNote}`;
    const tgRes = await fetch(
      `https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: process.env.TELEGRAM_CHAT_ID,
          text: tgText
        })
      }
    );
    if (!tgRes.ok) console.warn("Telegram send failed:", await tgRes.text());
  }

  console.log("Loop complete! Action:", actionNote);
}

runBot().catch((err) => {
  console.error(err);
  process.exit(1);
});
