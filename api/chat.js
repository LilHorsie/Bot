const fs = require("fs");
const path = require("path");

module.exports = async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ error: "Missing GEMINI_API_KEY on server." });
  }

  try {
    const body = typeof req.body === "string" ? JSON.parse(req.body) : req.body || {};
    const message = (body.message || "").trim();
    const history = Array.isArray(body.history) ? body.history.slice(-10) : [];

    if (!message) {
      return res.status(400).json({ error: "Message cannot be empty." });
    }

    // Load your bot's persona and recent diary entries as context
    let character = "You are Pip, a friendly robot living in a GitHub repo.";
    let recentDiary = [];
    try {
      character = fs.readFileSync(path.join(process.cwd(), "character.txt"), "utf8");
    } catch (_) {}
    try {
      const mem = JSON.parse(fs.readFileSync(path.join(process.cwd(), "memory.json"), "utf8"));
      recentDiary = mem.slice(-5);
    } catch (_) {}

    const systemText =
      character +
      "\n\nYou are chatting live with a visitor on your webpage. Reply in plain, friendly text (not JSON). Here are your most recent diary entries for context:\n" +
      JSON.stringify(recentDiary);

    const contents = [
      ...history.map((m) => ({
        role: m.role === "bot" ? "model" : "user",
        parts: [{ text: m.text }]
      })),
      { role: "user", parts: [{ text: message }] }
    ];

    const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${apiKey}`;
    const apiRes = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemText }] },
        contents
      })
    });

    if (!apiRes.ok) {
      const errText = await apiRes.text();
      return res.status(apiRes.status).json({ error: errText });
    }

    const data = await apiRes.json();
    const reply = data?.candidates?.[0]?.content?.parts?.[0]?.text || "No reply generated.";
    return res.status(200).json({ reply });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
};
