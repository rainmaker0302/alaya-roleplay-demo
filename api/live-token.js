// Vercel Serverless Function: /api/live-token
// Set GEMINI_API_KEY (and optional DEMO_ACCESS_CODE) in Vercel Project Settings -> Environment Variables.

const DAILY_COUNTS = new Map();
let cachedLiveModel = null;

const FREE_DOMAINS = new Set([
  "gmail.com", "yahoo.com", "hotmail.com", "outlook.com", "icloud.com", "rediffmail.com"
]);

async function discoverLiveModel(apiKey) {
  if (cachedLiveModel) return cachedLiveModel;
  try {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`);
    if (res.ok) {
      const data = await res.json();
      const models = (data.models || [])
        .filter((m) => (m.supportedGenerationMethods || []).includes("bidiGenerateContent"))
        .map((m) => m.name);
      const score = (name) => {
        const n = name.toLowerCase();
        if (n.includes("gemini-4-live") && !n.includes("translate")) return 100;
        if (n.includes("gemini-3.8-live")) return 95;
        if (n.includes("native-audio")) return 90;
        if (n.includes("live")) return 80;
        return 50;
      };
      models.sort((a, b) => score(b) - score(a));
      if (models.length) {
        cachedLiveModel = models[0];
        return cachedLiveModel;
      }
    }
  } catch (_) {}
  cachedLiveModel = "models/gemini-2.5-flash-native-audio-preview-12-2025";
  return cachedLiveModel;
}

async function mintEphemeralToken(apiKey, minutes) {
  const now = Date.now();
  const expireTime = new Date(now + minutes * 60 * 1000).toISOString();
  const newSessionExpireTime = new Date(now + 2 * 60 * 1000).toISOString();

  let lastErr = "";
  for (const apiVer of ["v1beta", "v1alpha"]) {
    const res = await fetch(`https://generativelanguage.googleapis.com/${apiVer}/auth_tokens`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
      body: JSON.stringify({ uses: 1, expireTime, newSessionExpireTime })
    });
    const body = await res.json().catch(() => ({}));
    if (res.ok && body.name) {
      const wsUrl =
        `wss://generativelanguage.googleapis.com/ws/` +
        `google.ai.generativelanguage.${apiVer}.GenerativeService.BidiGenerateContentConstrained` +
        `?access_token=${encodeURIComponent(body.name)}`;
      return { token: body.name, wsUrl };
    }
    lastErr = `${apiVer}/auth_tokens (${res.status}): ${JSON.stringify(body).slice(0, 160)}`;
  }
  throw new Error(lastErr || "Could not mint ephemeral token");
}

module.exports = async function handler(req, res) {
  const apiKey = (process.env.GEMINI_API_KEY || "").trim();
  const demoCode = (process.env.DEMO_ACCESS_CODE || "").trim();
  const maxSessions = Number(process.env.MAX_SESSIONS_PER_DAY || 2);
  const sessionMinutes = Number(process.env.SESSION_MINUTES || 5);
  const blockFree = String(process.env.BLOCK_FREE_EMAILS || "false").toLowerCase() === "true";

  res.setHeader("Cache-Control", "no-store");

  if (req.method === "GET") {
    return res.status(200).json({
      codeRequired: Boolean(demoCode),
      maxMinutes: sessionMinutes,
      maxSessionsPerDay: maxSessions,
      serverKeyConfigured: Boolean(apiKey)
    });
  }

  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
  if (!apiKey) return res.status(503).json({ error: "Server GEMINI_API_KEY is not configured in Vercel environment variables." });

  const body = req.body || {};
  const name = (body.name || "").trim();
  const email = (body.email || "").trim().toLowerCase();
  const accessCode = (body.accessCode || "").trim();
  const scenario = (body.scenario || "vikram").trim();
  const purpose = (body.purpose || "roleplay").trim();
  const ip = ((req.headers["x-forwarded-for"] || "").split(",")[0] || "unknown").trim();

  if (name.length < 2 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ code: "INVALID_EMAIL", error: "Please enter your name and a valid work email." });
  }
  if (blockFree && FREE_DOMAINS.has(email.split("@")[1])) {
    return res.status(400).json({ code: "INVALID_EMAIL", error: "Please use a corporate work email address." });
  }
  if (demoCode && accessCode.toUpperCase() !== demoCode.toUpperCase()) {
    return res.status(403).json({ code: "INVALID_CODE", error: "Invalid demo access code. Contact Alaya Consulting for access." });
  }

  const day = new Date().toISOString().slice(0, 10);
  const emailKey = `${day}:email:${email}`;
  const ipKey = `${day}:ip:${ip}`;
  const used = Math.max(DAILY_COUNTS.get(emailKey) || 0, DAILY_COUNTS.get(ipKey) || 0);

  const countsAgainstQuota = purpose === "roleplay";
  if (countsAgainstQuota && used >= maxSessions) {
    return res.status(429).json({
      code: "QUOTA_EXCEEDED",
      error: `You've reached today's limit of ${maxSessions} live demo sessions. Contact Alaya Consulting for team access.`
    });
  }

  try {
    const model = await discoverLiveModel(apiKey);
    const { token, wsUrl } = await mintEphemeralToken(apiKey, sessionMinutes + 1);
    if (countsAgainstQuota) {
      DAILY_COUNTS.set(emailKey, (DAILY_COUNTS.get(emailKey) || 0) + 1);
      DAILY_COUNTS.set(ipKey, (DAILY_COUNTS.get(ipKey) || 0) + 1);
      console.log(JSON.stringify({ event: "alaya_demo_lead", ts: new Date().toISOString(), name, email, scenario }));
    }
    const usedNow = Math.max(DAILY_COUNTS.get(emailKey) || 0, DAILY_COUNTS.get(ipKey) || 0);
    return res.status(200).json({
      token,
      wsUrl,
      model,
      maxMinutes: sessionMinutes,
      remainingToday: Math.max(0, maxSessions - usedNow)
    });
  } catch (err) {
    return res.status(502).json({ error: err.message });
  }
}
