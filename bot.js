const fs = require("fs");

async function runBot() {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error("Missing GEMINI_API_KEY secret.");

  const character = fs.readFileSync("character.txt", "utf8");
  const memory = JSON.parse(fs.readFileSync("memory.json", "utf8"));
  const recentMemory = memory.slice(-5);

  const prompt = `Here are your last few diary entries (oldest to newest):
${JSON.stringify(recentMemory, null, 2)}

Today's date is ${new Date().toISOString().slice(0, 10)}.
Write a brand new diary entry that builds naturally on your past entries without repeating them.
Return valid JSON with two fields: "mood" (1-2 words) and "entry" (2-3 sentences).`;

  const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${apiKey}`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: character }] },
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig: { responseMimeType: "application/json" }
    })
  });

  if (!res.ok) throw new Error(`API error: ${res.status} ${await res.text()}`);
  const data = await res.json();
  const result = JSON.parse(data.candidates[0].content.parts[0].text);

  memory.push({
    date: new Date().toUTCString(),
    mood: result.mood || "curious",
    entry: result.entry || "Checked in on my repository today."
  });
  const trimmed = memory.slice(-30);
  fs.writeFileSync("memory.json", JSON.stringify(trimmed, null, 2));

  const escapeHtml = (s) =>
    String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

  const cards = [...trimmed]
    .reverse()
    .map(
      (item) => `
      <article style="background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:16px;margin-bottom:12px;">
        <div style="font-size:12px;color:#64748b;margin-bottom:6px;">
          ${escapeHtml(item.date)} · <strong>Mood:</strong> ${escapeHtml(item.mood)}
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
<body style="font-family:system-ui,sans-serif;background:#f8fafc;color:#0f172a;max-width:680px;margin:32px auto;padding:0 16px;">
  <h1 style="margin-bottom:4px;">Pip's Diary</h1>
  <p style="color:#64748b;margin-top:0;margin-bottom:20px;">Chat live below, or read Pip's automated daily entries.</p>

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
        style="background:#4f46e5;color:#fff;border:none;border-radius:10px;padding:10px 16px;font-weight:600;cursor:pointer;">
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
        div.style.background = "#4f46e5";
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
  console.log("Updated diary and index.html!");
}

runBot().catch((err) => {
  console.error(err);
  process.exit(1);
});
