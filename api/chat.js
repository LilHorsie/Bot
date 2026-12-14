const fs = require("fs");
const path = require("path");

const ALLOWED_PR_FILES = ["character.txt", "README.md", "style.css", "knowledge.json"];
const MODELS = ["gemini-3.5-flash-lite", "gemini-3.8-flash"];

function findRelevantFacts(question, items) {
  const words = question
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, "")
    .split(/\s+/)
    .filter((w) => w.length > 2);

  return items
    .map((item) => {
      const haystack = `${item.topic} ${(item.tags || []).join(" ")} ${item.fact}`.toLowerCase();
      const score = words.filter((w) => haystack.includes(w)).length;
      return { item, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
    .map((x) => x.item);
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
  throw new Error("All models are temporarily busy (503). Please try again in a minute.");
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

async function saveMemoryToGitHub(owner, repo, token, mood, entry) {
  const file = await githubApi(`/repos/${owner}/${repo}/contents/memory.json`, token);
  const current = JSON.parse(Buffer.from(file.content, "base64").toString("utf8"));
  current.push({
    date: new Date().toUTCString(),
    mood: mood || "thoughtful",
    entry
  });
  const trimmed = current.slice(-30);
  await githubApi(`/repos/${owner}/${repo}/contents/memory.json`, token, {
    method: "PUT",
    body: JSON.stringify({
      message: "Save memory from live chat",
      content: Buffer.from(JSON.stringify(trimmed, null, 2)).toString("base64"),
      sha: file.sha
    })
  });
}

async function openAndMergePR(owner, repo, token, filePath, newContent, prTitle) {
  if (!ALLOWED_PR_FILES.includes(filePath)) {
    throw new Error(`Editing ${filePath} is not allowed. Only ${ALLOWED_PR_FILES.join(", ")} can be edited.`);
  }
  if (filePath.endsWith(".json")) {
    JSON.parse(newContent); // Validates JSON before touching GitHub
  }

  const ref = await githubApi(`/repos/${owner}/${repo}/git/ref/heads/main`, token);
  const branch = `bot-edit-${Date.now()}`;
  await githubApi(`/repos/${owner}/${repo}/git/refs`, token, {
    method: "POST",
    body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: ref.object.sha })
  });

  let existingSha;
  try {
    const existing = await githubApi(`/repos/${owner}/${repo}/contents/${filePath}?ref=${branch}`, token);
    existingSha = existing.sha;
  } catch (_) {}

  await githubApi(`/repos/${owner}/${repo}/contents/${filePath}`, token, {
    method: "PUT",
    body: JSON.stringify({
      message: prTitle || `Update ${filePath}`,
      content: Buffer.from(newContent, "utf8").toString("base64"),
      ...(existingSha ? { sha: existingSha } : {}),
      branch
    })
  });

  const pr = await githubApi(`/repos/${owner}/${repo}/pulls`, token, {
    method: "POST",
    body: JSON.stringify({
      title: prTitle || `Auto-edit ${filePath}`,
      head: branch,
      base: "main",
      body: "Opened and auto-merged via live chat."
    })
  });

  await githubApi(`/repos/${owner}/${repo}/pulls/${pr.number}/merge`, token, {
    method: "PUT",
    body: JSON.stringify({
      merge_method: "squash",
      commit_title: prTitle || `Auto-merged ${filePath}`
    })
  });

  return pr.html_url;
}

module.exports = async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return res.status(500).json({ error: "Missing GEMINI_API_KEY on server." });

  try {
    const body = typeof req.body === "string" ? JSON.parse(req.body) : req.body || {};
    const message = (body.message || "").trim();
    const history = Array.isArray(body.history) ? body.history.slice(-10) : [];
    const isAdmin = Boolean(process.env.ADMIN_SECRET && body.adminKey === process.env.ADMIN_SECRET);

    if (!message) return res.status(400).json({ error: "Message cannot be empty." });

    let character = "You are Pip, a friendly robot living in a GitHub repo.";
    let recentDiary = [];
    let matchedFacts = [];

    try { character = fs.readFileSync(path.join(process.cwd(), "character.txt"), "utf8"); } catch (_) {}
    try {
      const mem = JSON.parse(fs.readFileSync(path.join(process.cwd(), "memory.json"), "utf8"));
      recentDiary = mem.slice(-5);
    } catch (_) {}
    try {
      const kb = JSON.parse(fs.readFileSync(path.join(process.cwd(), "knowledge.json"), "utf8"));
      matchedFacts = findRelevantFacts(message, kb);
    } catch (_) {}

    const kbSection = matchedFacts.length
      ? "\n\nVerified facts from your knowledge base (use these to answer accurately):\n" +
        matchedFacts.map((f) => `- ${f.topic}: ${f.fact}`).join("\n")
      : "\n\nNo matching facts were found in your knowledge base. If the user asks for a specific fact you don't know, say you don't have it in your knowledge base yet instead of guessing.";

    const baseSystem =
      character +
      kbSection +
      "\n\nRecent diary entries:\n" +
      JSON.stringify(recentDiary);

    const systemText = isAdmin
      ? baseSystem +
        `\n\nYou are chatting with your repo ADMIN. Return ONLY valid JSON with:
- "reply": your friendly conversational reply
- "action": "none" | "save_memory" | "propose_edit"
- If action is "save_memory": also include "mood" (1-2 words) and "entry" (2-3 sentences).
- If action is "propose_edit": also include "file" (must be one of: ${ALLOWED_PR_FILES.join(", ")}), "content" (the full new file text), and "prTitle".
Only use "save_memory" or "propose_edit" when the admin explicitly asks you to save a memory or edit a file.`
      : baseSystem + "\n\nReply in plain, friendly conversational text (not JSON).";

    const contents = [
      ...history.map((m) => ({
        role: m.role === "bot" ? "model" : "user",
        parts: [{ text: m.text }]
      })),
      { role: "user", parts: [{ text: message }] }
    ];

    const data = await callGemini(apiKey, {
      systemInstruction: { parts: [{ text: systemText }] },
      contents,
      ...(isAdmin ? { generationConfig: { responseMimeType: "application/json" } } : {})
    });

    const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || "No reply generated.";
    if (!isAdmin) return res.status(200).json({ reply: rawText });

    const parsed = JSON.parse(rawText);
    let reply = parsed.reply || "Done!";

    const ghToken = process.env.GITHUB_TOKEN;
    const owner = process.env.VERCEL_GIT_REPO_OWNER;
    const repo = process.env.VERCEL_GIT_REPO_SLUG;

    if (parsed.action === "save_memory" && parsed.entry) {
      if (!ghToken || !owner || !repo) throw new Error("Missing GITHUB_TOKEN or repo info on Vercel.");
      await saveMemoryToGitHub(owner, repo, ghToken, parsed.mood, parsed.entry);
      reply += "\n\n[Saved to memory.json on GitHub]";
    } else if (parsed.action === "propose_edit" && parsed.file && parsed.content) {
      if (!ghToken || !owner || !repo) throw new Error("Missing GITHUB_TOKEN or repo info on Vercel.");
      const prUrl = await openAndMergePR(owner, repo, ghToken, parsed.file, parsed.content, parsed.prTitle);
      reply += `\n\n[Auto-merged PR: ${prUrl}]`;
    }

    return res.status(200).json({ reply });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
};
