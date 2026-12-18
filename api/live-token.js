// Vercel Serverless Function: /api/live-token
// Environment Variables in Vercel (Settings -> Environment Variables):
//   GEMINI_API_KEY       (required) - Your Google AI Studio Gemini API key
//   RESEND_API_KEY       (recommended) - Free Resend API key to email leads instantly
//   LEAD_TO_EMAIL        (optional, defaults to bobby@alaya-consulting.com)
//   LEAD_FROM_EMAIL      (optional, defaults to "Alaya AI Roleplay <onboarding@resend.dev>")
//   LEAD_WEBHOOK_URL     (optional) - Extra webhook (Google Sheets / Zapier / CRM)
//   DEMO_ACCESS_CODE     (optional) - Leave unset for open work-email lead gate
//   MAX_SESSIONS_PER_DAY (optional, defaults to 2)
//   SESSION_MINUTES      (optional, defaults to 5)

const DAILY_COUNTS = new Map();
const EMAILED_LEADS = new Map();
let cachedLiveModels = null;
let cachedModelsAt = 0;

const FREE_DOMAINS = new Set([
  "gmail.com", "yahoo.com", "hotmail.com", "outlook.com", "icloud.com", "rediffmail.com"
]);

const SCENARIO_LABELS = {
  vikram: "Vikram Deshmukh — Accountability",
  ananya: "Ananya Krishnan — Difficult Conversation"
};

const FALLBACK_LIVE_MODELS = [
  "models/gemini-2.5-flash-native-audio-preview-12-2025",
  "models/gemini-2.5-flash-native-audio-preview-09-2025",
  "models/gemini-2.0-flash-live-001"
];

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// Rank models with LOWER-DEMAND / reliable Flash native-audio models FIRST,
// keeping flagship/newest preview models as automatic fallbacks.
function rankLowDemandFirst(name) {
  const n = name.toLowerCase();
  if (n.includes("translate")) return -100;
  if (n.includes("2.5-flash-native-audio") && !n.includes("exp")) return 100;
  if (n.includes("2.5-flash-live")) return 95;
  if (n.includes("2.0-flash-live")) return 90;
  if (n.includes("flash-native-audio")) return 85;
  if (n.includes("native-audio")) return 80;
  if (n.includes("flash") && n.includes("live")) return 75;
  if (n.includes("gemini-3") && n.includes("live")) return 65;
  if (n.includes("gemini-4") && n.includes("live")) return 60;
  if (n.includes("live")) return 50;
  return 20;
}

async function discoverLiveModels(apiKey) {
  const override = (process.env.LIVE_MODEL_OVERRIDE || "").trim();
  const now = Date.now();
  if (cachedLiveModels && now - cachedModelsAt < 10 * 60 * 1000) {
    return override ? [override, ...cachedLiveModels.filter((m) => m !== override)] : cachedLiveModels;
  }

  let discovered = [];
  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`
    );
    if (res.ok) {
      const data = await res.json();
      discovered = (data.models || [])
        .filter((m) => (m.supportedGenerationMethods || []).includes("bidiGenerateContent"))
        .map((m) => m.name)
        .filter((name) => !name.toLowerCase().includes("translate"));
    }
  } catch (_) {}

  const unique = Array.from(new Set(discovered.length ? discovered : FALLBACK_LIVE_MODELS));
  unique.sort((a, b) => rankLowDemandFirst(b) - rankLowDemandFirst(a));

  cachedLiveModels = unique;
  cachedModelsAt = now;
  return override ? [override, ...unique.filter((m) => m !== override)] : unique;
}

function pickModel(allModels, excludeModels) {
  const excluded = new Set(Array.isArray(excludeModels) ? excludeModels.map(String) : []);
  const candidate = allModels.find((m) => !excluded.has(m));
  return candidate || allModels[0];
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

async function sendLeadNotifications({ name, email, scenario, purpose, ip }) {
  const resendKey = (process.env.RESEND_API_KEY || "").trim();
  const leadTo = (process.env.LEAD_TO_EMAIL || "bobby@alaya-consulting.com").trim();
  const leadFrom = (process.env.LEAD_FROM_EMAIL || "Alaya AI Roleplay <onboarding@resend.dev>").trim();
  const webhookUrl = (process.env.LEAD_WEBHOOK_URL || "").trim();

  const scenarioLabel = SCENARIO_LABELS[scenario] || scenario;
  const now = new Date();
  let timestampIST = now.toISOString();
  try {
    timestampIST = new Intl.DateTimeFormat("en-IN", {
      timeZone: "Asia/Kolkata",
      dateStyle: "medium",
      timeStyle: "short"
    }).format(now) + " IST";
  } catch (_) {}

  const tasks = [];

  if (resendKey && leadTo) {
    const html = `
      <div style="font-family:system-ui,-apple-system,Segoe UI,sans-serif;max-width:560px;color:#2a1635;line-height:1.55;">
        <div style="background:#31183f;color:#fff8f1;padding:18px 22px;border-radius:8px 8px 0 0;">
          <div style="font-size:11px;letter-spacing:0.12em;text-transform:uppercase;color:#ebc595;font-weight:700;">Alaya Consulting · AI Roleplay Lead</div>
          <h2 style="margin:6px 0 0;font-size:20px;font-weight:600;">New prospect started a live roleplay</h2>
        </div>
        <div style="border:1px solid #e5d9e5;border-top:0;border-radius:0 0 8px 8px;padding:20px 22px;background:#faf6f0;">
          <table style="width:100%;border-collapse:collapse;font-size:15px;">
            <tr><td style="padding:7px 0;color:#614e63;width:120px;"><strong>Name</strong></td><td style="padding:7px 0;">${escapeHtml(name)}</td></tr>
            <tr><td style="padding:7px 0;color:#614e63;"><strong>Work Email</strong></td><td style="padding:7px 0;"><a href="mailto:${escapeHtml(email)}" style="color:#3c1b50;font-weight:600;">${escapeHtml(email)}</a></td></tr>
            <tr><td style="padding:7px 0;color:#614e63;"><strong>Scenario</strong></td><td style="padding:7px 0;">${escapeHtml(scenarioLabel)}</td></tr>
            <tr><td style="padding:7px 0;color:#614e63;"><strong>Action</strong></td><td style="padding:7px 0;">${escapeHtml(purpose === "sample" ? "Played voice sample" : "Started live roleplay")}</td></tr>
            <tr><td style="padding:7px 0;color:#614e63;"><strong>Time</strong></td><td style="padding:7px 0;">${escapeHtml(timestampIST)}</td></tr>
          </table>
          <p style="margin:18px 0 0;font-size:13px;color:#614e63;">Tip: Simply hit <strong>Reply</strong> on this email to write directly to ${escapeHtml(name)}.</p>
        </div>
      </div>
    `;
    const text = [
      "New Alaya AI Roleplay Lead",
      `Name: ${name}`,
      `Work Email: ${email}`,
      `Scenario: ${scenarioLabel}`,
      `Action: ${purpose === "sample" ? "Played voice sample" : "Started live roleplay"}`,
      `Time: ${timestampIST}`
    ].join("\n");

    tasks.push(
      fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${resendKey}`
        },
        body: JSON.stringify({
          from: leadFrom,
          to: [leadTo],
          reply_to: email,
          subject: `New AI Roleplay Lead: ${name} (${scenarioLabel})`,
          html,
          text
        })
      })
        .then(async (r) => {
          if (!r.ok) {
            const errTxt = await r.text().catch(() => "");
            console.error("Resend lead email failed:", r.status, errTxt.slice(0, 200));
            return false;
          }
          return true;
        })
        .catch((err) => {
          console.error("Resend lead email error:", err && err.message);
          return false;
        })
    );
  }

  if (webhookUrl) {
    tasks.push(
      fetch(webhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          event: "alaya_demo_lead",
          name,
          email,
          scenario,
          scenarioLabel,
          purpose,
          timestamp: now.toISOString(),
          timestampIST,
          ip
        })
      }).catch((err) => {
        console.error("Lead webhook error:", err && err.message);
        return false;
      })
    );
  }

  if (!tasks.length) return false;

  // Never delay the live voice call by more than 2.5 seconds waiting on email delivery
  const results = await Promise.race([
    Promise.allSettled(tasks),
    new Promise((resolve) => setTimeout(() => resolve([]), 2500))
  ]);
  return Array.isArray(results) && results.some((r) => r.status === "fulfilled" && r.value === true);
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
      serverKeyConfigured: Boolean(apiKey),
      leadEmailConfigured: Boolean((process.env.RESEND_API_KEY || "").trim() || (process.env.LEAD_WEBHOOK_URL || "").trim()),
      leadToEmail: (process.env.LEAD_TO_EMAIL || "bobby@alaya-consulting.com").trim()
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
  const excludeModels = Array.isArray(body.excludeModels) ? body.excludeModels : [];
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

  const leadKey = `${day}:${email}:${scenario}`;
  const shouldNotifyLead =
    (purpose === "roleplay" || purpose === "sample") && !EMAILED_LEADS.has(leadKey);

  try {
    const allModels = await discoverLiveModels(apiKey);
    const model = pickModel(allModels, excludeModels);

    if (shouldNotifyLead) {
      EMAILED_LEADS.set(leadKey, Date.now());
      console.log(JSON.stringify({ event: "alaya_demo_lead", ts: new Date().toISOString(), name, email, scenario, purpose, model }));
    }

    // Mint ephemeral token and send lead email in parallel so email never slows voice startup
    const [tokenResult, leadEmailed] = await Promise.all([
      mintEphemeralToken(apiKey, sessionMinutes + 1),
      shouldNotifyLead
        ? sendLeadNotifications({ name, email, scenario, purpose, ip })
        : Promise.resolve(false)
    ]);

    if (countsAgainstQuota) {
      DAILY_COUNTS.set(emailKey, (DAILY_COUNTS.get(emailKey) || 0) + 1);
      DAILY_COUNTS.set(ipKey, (DAILY_COUNTS.get(ipKey) || 0) + 1);
    }

    const usedNow = Math.max(DAILY_COUNTS.get(emailKey) || 0, DAILY_COUNTS.get(ipKey) || 0);
    return res.status(200).json({
      token: tokenResult.token,
      wsUrl: tokenResult.wsUrl,
      model,
      availableModels: allModels,
      maxMinutes: sessionMinutes,
      remainingToday: Math.max(0, maxSessions - usedNow),
      leadEmailed: Boolean(leadEmailed)
    });
  } catch (err) {
    return res.status(502).json({ error: err.message });
  }
};
