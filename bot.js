const fs = require("fs");

async function runBot() {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error("Missing GEMINI_API_KEY secret.");

  // 1. Read the bot's persona and past memory
  const character = fs.readFileSync("character.txt", "utf8");
  const memory = JSON.parse(fs.readFileSync("memory.json", "utf8"));
  const recentMemory = memory.slice(-5); // Send the last 5 entries as context

  const prompt = `Here are your last few diary entries (oldest to newest):
${JSON.stringify(recentMemory, null, 2)}

Today's date is ${new Date().toISOString().slice(0, 10)}.
Write a brand new diary entry that builds naturally on your past entries without repeating them.`;

  // 2. Ask the language model what to write next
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

  // 3. Save the new entry to memory.json (keep latest 30 entries)
  memory.push({
    date: new Date().toUTCString(),
    mood: result.mood || "curious",
    entry: result.entry || "Checked in on my repository today."
  });
  const trimmed = memory.slice(-30);
  fs.writeFileSync("memory.json", JSON.stringify(trimmed, null, 2));

  // 4. Rebuild index.html so GitHub Pages updates automatically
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
  <title>Pip's Automated Diary</title>
</head>
<body style="font-family:system-ui,sans-serif;background:#f8fafc;color:#0f172a;max-width:640px;margin:40px auto;padding:0 16px;">
  <h1 style="margin-bottom:4px;">Pip's Diary</h1>
  <p style="color:#64748b;margin-top:0;margin-bottom:24px;">Updated automatically via GitHub Actions + Gemini.</p>
  ${cards}
</body>
</html>`;

  fs.writeFileSync("index.html", html);
  console.log("Saved new diary entry and updated index.html!");
}

runBot().catch((err) => {
  console.error(err);
  process.exit(1);
});
