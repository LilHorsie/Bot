const fs = require("fs");

const MODELS = ["gemini-3.5-flash-lite", "gemini-3.8-flash"];
const clamp = (n, min, max) => Math.max(min, Math.min(max, Math.round(n)));
const isHex = (s) => typeof s === "string" && /^#[0-9a-fA-F]{6}$/.test(s);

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
      headers: { "User-Agent": "PipDiaryBot/1.0 (https://github.com)" }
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

async function githubApi(endpoint, token, options = {}) {
  const res = await fetch(`https://api.github.com${endpoint}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json",
      ...(options.headers || {})
    }
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || `GitHub API ${res.status}`);
  return data;
}

async function proposeAndMergeCharacterPR(newCharacterText, prTitle) {
  const token = process.env.GITHUB_TOKEN;
  const fullRepo = process.env.GITHUB_REPOSITORY;
  if (!token || !fullRepo) throw new Error("Missing GitHub Actions token or repo info.");

  const ref = await githubApi(`/repos/${fullRepo}/git/ref/heads/main`, token);
  const branch = `bot-character-${Date.now()}`;
  await githubApi(`/repos/${fullRepo}/git/refs`, token, {
    method: "POST",
    body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: ref.object.sha })
  });

  const existing = await githubApi(`/repos/${fullRepo}/contents/character.txt?ref=${branch}`, token);
  await githubApi(`/repos/${fullRepo}/contents/character.txt`, token, {
    method: "PUT",
    body: JSON.stringify({
      message: prTitle || "Update character.txt",
      content: Buffer.from(newCharacterText, "utf8").toString("base64"),
      sha: existing.sha,
      branch
    })
  });

  const pr = await githubApi(`/repos/${fullRepo}/pulls`, token, {
    method: "POST",
    body: JSON.stringify({
      title: prTitle || "Pip updated character.txt",
      head: branch,
      base: "main",
      body: "Opened and auto-merged by the scheduled bot loop."
    })
  });

  await githubApi(`/repos/${fullRepo}/pulls/${pr.number}/merge`, token, {
    method: "PUT",
    body: JSON.stringify({
      merge_method: "squash",
      commit_title: prTitle || "Auto-merged character.txt tweak"
    })
  });

  return pr.html_url;
}

async function runBot() {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error("Missing GEMINI_API_KEY secret.");

  const character = fs.readFileSync("character.txt", "utf8");
  const memory = JSON.parse(fs.readFileSync("memory.json", "utf8"));
  const state = JSON.parse(fs.readFileSync("state.json", "utf8"));

  state.energy = clamp((state.energy ?? 75) + (Math.random() * 24 - 12), 15, 100);
  state.curiosity = clamp((state.curiosity ?? 80) + (Math.random() * 24 - 10), 20, 100);

  const world = await getWorldContext();

  // Save the Wikipedia topic Pip just read into knowledge.json (keep latest 30)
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

  const prompt = `Current state: ${JSON.stringify(state)}
Recent diary entries (oldest to newest): ${JSON.stringify(recentMemory)}
Today's date: ${new Date().toISOString().slice(0, 10)}
Live world info — Weather: ${world.weather}${world.wiki ? ` | Today's Wikipedia reading ("${world.wiki.title}"): ${world.wiki.summary}` : ""}

Pick ONE action from this menu:
1. "write_diary" — write a short new diary entry (2-3 sentences) reacting to your state, the weather, or what you just read on Wikipedia, and optionally update "current_project".
2. "update_theme" — pick a fresh, readable light background hex ("bg") and accent hex ("accent") for your page, plus a short diary entry explaining the new look.
3. "propose_character_tweak" — ONLY occasionally, add one small new interest or quirk to character.txt via Pull Request (return the FULL updated text in "new_character" and a short "pr_title"), plus a diary entry.

Return ONLY valid JSON:
{
  "action": "write_diary" | "update_theme" | "propose_character_tweak",
  "mood": "1-2 words",
  "entry": "2-3 sentence diary entry",
  "current_project": "optional short project string",
  "bg": "optional #RRGGBB light background hex",
  "accent": "optional #RRGGBB accent hex",
  "new_character": "optional full character.txt text",
  "pr_title": "optional PR title"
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

  if (choice.action === "update_theme") {
    state.theme = state.theme || {};
    if (isHex(choice.bg)) state.theme.bg = choice.bg;
    if (isHex(choice.accent)) state.theme.accent = choice.accent;
    actionNote = "update_theme";
  } else if (choice.action === "propose_character_tweak" && choice.new_character) {
    try {
      const prUrl = await proposeAndMergeCharacterPR(choice.new_character, choice.pr_title);
      actionNote = `auto-merged PR (${prUrl})`;
    } catch (err) {
      console.warn("Could not open/merge PR (continuing safely):", err.message);
      actionNote = "write_diary";
    }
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

  const bg = isHex(state.theme?.bg) ? state.theme.bg : "#f8fafc";
  const accent = isHex(state.theme?.accent) ? state.theme.accent : "#4f46e5";

  const cards = [...trimmed]
    .reverse()
    .map(
      (item) => `
      <article style="background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:16px;margin-bottom:12px;">
        <div style="font-size:12px;color:#64748b;margin-bottom:6px;">
          ${escapeHtml(item.date)} · <strong>Mood:</strong> ${escapeHtml(item.mood)}${item.action ? ` · <strong>Action:</strong> ${escapeHtml(item.action)}` : ""}
        </div>
        <p style="margin:0;line-height:1.6;">${escapeHtml(item.entry)}</p>
      </article>`
    )
    .join("");

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Pip's Diary & Live Chat</title>
</head>
<body style="font-family:system-ui,sans-serif;background:${bg};color:#0f172a;max-width:680px;margin:32px auto;padding:0 16px;">
  <h1 style="margin-bottom:4px;color:${accent};">Pip's Diary</h1>
  <p style="color:#64748b;margin-top:0;margin-bottom:16px;">Automated loop running every 3 hours + live chat below.</p>

  <section style="background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:12px 16px;margin-bottom:20px;display:flex;flex-wrap:wrap;gap:16px;font-size:13px;">
    <div><strong>Energy:</strong> ${state.energy}/100</div>
    <div><strong>Curiosity:</strong> ${state.curiosity}/100</div>
    <div><strong>Project:</strong> ${escapeHtml(state.current_project)}</div>
  </section>

  <section style="background:#fff;border:1px solid #cbd5e1;border-radius:14px;padding:16px;margin-bottom:28px;">
    <h2 style="font-size:15px;margin:0 0 12px 0;">Chat with Pip</h2>
    <div id="chat-log" style="max-height:260px;overflow-y:auto;margin-bottom:12px;display:flex;flex-direction:column;gap:8px;font-size:14px;">
      <div style="background:#f1f5f9;padding:10px 12px;border-radius:10px;align-self:flex-start;">
        Hi! Ask me about my diary or share a thought.
      </div>
    </div>
    <input id="admin-key" type="password" placeholder="Admin passphrase (optional — unlocks repo actions)"
      style="width:100%;box-sizing:border-box;padding:8px 12px;margin-bottom:8px;border:1px solid #e2e8f0;border-radius:10px;font-size:12px;" />
    <form id="chat-form" style="display:flex;gap:8px;">
      <input id="chat-input" type="text" placeholder="Type a message..." autocomplete="off"
        style="flex:1;padding:10px 12px;border:1px solid #cbd5e1;border-radius:10px;font-size:14px;" />
      <button id="send-btn" type="submit"
        style="background:${accent};color:#fff;border:none;border-radius:10px;padding:10px 16px;font-weight:600;cursor:pointer;">
        Send
      </button>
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
      div.style.padding = "10px 12px";
      div.style.borderRadius = "10px";
      div.style.maxWidth = "85%";
      div.style.lineHeight = "1.5";
      div.style.whiteSpace = "pre-wrap";
      if (role === "user") {
        div.style.background = "${accent}";
        div.style.color = "#fff";
        div.style.alignSelf = "flex-end";
      } else {
        div.style.background = "#f1f5f9";
        div.style.color = "#0f172a";
        div.style.alignSelf = "flex-start";
      }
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
  console.log("Loop complete! Action:", actionNote);
}

runBot().catch((err) => {
  console.error(err);
  process.exit(1);
});
