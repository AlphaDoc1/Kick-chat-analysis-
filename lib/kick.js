import crypto from "crypto";

let cached = { token: null, exp: 0 };
let cachedPublicKey = { key: null, exp: 0 };
const processedWebhookIds = new Map();

export function isValidSlug(slug) {
  return typeof slug === "string" && /^[a-z0-9_-]{1,50}$/i.test(slug);
}

export async function getAppToken() {
  if (cached.token && Date.now() < cached.exp) return cached.token;
  const clientId = process.env.KICK_CLIENT_ID;
  const clientSecret = process.env.KICK_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    throw new Error("Missing Kick client credentials");
  }
  const res = await fetch("https://id.kick.com/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: clientId,
      client_secret: clientSecret,
    }),
  });
  const data = await res.json();
  if (!data.access_token) throw new Error("Kick token failed");
  cached = { token: data.access_token, exp: Date.now() + (data.expires_in - 60) * 1000 };
  return cached.token;
}

async function getKickPublicKey(forceRefresh = false) {
  if (!forceRefresh && cachedPublicKey.key && Date.now() < cachedPublicKey.exp) {
    return cachedPublicKey.key;
  }
  const res = await fetch("https://api.kick.com/public/v1/public-key", {
    cache: "no-store",
  });
  if (!res.ok) throw new Error("Failed to fetch Kick public key");
  const json = await res.json();
  const key = json?.data?.public_key;
  if (!key) throw new Error("Missing Kick public key");
  cachedPublicKey = { key, exp: Date.now() + 60 * 60 * 1000 };
  return key;
}

export async function verifyKickWebhook(headers, rawBody) {
  const messageId = headers.get("kick-event-message-id");
  const timestamp = headers.get("kick-event-message-timestamp");
  const signature = headers.get("kick-event-signature");

  if (!messageId || !timestamp || !signature || !rawBody) {
    return { valid: false, reason: "Missing signature headers" };
  }

  const eventMs = Date.parse(timestamp);
  if (Number.isNaN(eventMs) || Math.abs(Date.now() - eventMs) > 5 * 60 * 1000) {
    return { valid: false, reason: "Expired or invalid timestamp" };
  }

  const payload = Buffer.from(`${messageId}.${timestamp}.${rawBody}`, "utf8");
  const sigBuf = Buffer.from(signature, "base64");

  let key = await getKickPublicKey(false);
  let valid = crypto.verify("RSA-SHA256", payload, key, sigBuf);
  if (!valid) {
    key = await getKickPublicKey(true);
    valid = crypto.verify("RSA-SHA256", payload, key, sigBuf);
  }
  if (!valid) {
    return { valid: false, reason: "Invalid signature" };
  }

  if (processedWebhookIds.has(messageId)) {
    return { valid: true, duplicate: true };
  }
  processedWebhookIds.set(messageId, Date.now());
  if (processedWebhookIds.size > 5000) {
    const oldestKey = processedWebhookIds.keys().next().value;
    processedWebhookIds.delete(oldestKey);
  }

  return { valid: true, duplicate: false };
}

export async function getChannel(slug) {
  const token = await getAppToken();
  const res = await fetch(
    `https://api.kick.com/public/v1/channels?slug=${encodeURIComponent(slug)}`,
    { headers: { Authorization: `Bearer ${token}` }, cache: "no-store" }
  );
  const json = await res.json();
  return json.data?.[0] || null;
}

export async function subscribeChat(broadcasterId) {
  const token = await getAppToken();
  const res = await fetch("https://api.kick.com/public/v1/events/subscriptions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      broadcaster_user_id: Number(broadcasterId),
      method: "webhook",
      events: [{ name: "chat.message.sent", version: 1 }],
    }),
  });
  return { ok: res.ok, body: await res.json().catch(() => ({})) };
}

export async function unsubscribeBroadcaster(broadcasterId) {
  const token = await getAppToken();
  const listRes = await fetch("https://api.kick.com/public/v1/events/subscriptions", {
    headers: { Authorization: `Bearer ${token}` },
    cache: "no-store",
  });
  if (!listRes.ok) return { removed: 0 };
  const json = await listRes.json().catch(() => ({}));
  const subs = Array.isArray(json.data) ? json.data : [];
  const targets = broadcasterId
    ? subs.filter((s) => String(s.broadcaster_user_id) === String(broadcasterId))
    : subs;

  let removed = 0;
  for (const s of targets) {
    const delRes = await fetch(
      `https://api.kick.com/public/v1/events/subscriptions?id=${encodeURIComponent(s.id)}`,
      {
        method: "DELETE",
        headers: { Authorization: `Bearer ${token}` },
        cache: "no-store",
      }
    );
    if (delRes.ok) removed += 1;
  }
  return { removed };
}

function parseKickUtc(str) {
  if (!str) return Date.now();
  const iso = str.includes("T") ? str : str.replace(" ", "T") + "Z";
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? Date.now() : ms;
}

export async function getChannelVods(slug) {
  const res = await fetch(
    `https://kick.com/api/v2/channels/${encodeURIComponent(slug)}/videos`,
    {
      headers: { "User-Agent": "Mozilla/5.0", Accept: "application/json" },
      cache: "no-store",
    }
  );
  if (!res.ok) return [];
  const list = await res.json().catch(() => []);
  if (!Array.isArray(list)) return [];

  return list.map((v) => {
    const startMs = parseKickUtc(v.start_time || v.created_at);
    const isLive = Boolean(v.is_live);
    const rawDuration = Number(v.duration) || 0;
    const durationMs =
      rawDuration > 0 ? rawDuration : isLive ? Math.max(0, Date.now() - startMs) : 0;

    return {
      id: v.id,
      channel_id: v.channel_id,
      title: v.session_title || v.slug || "Untitled Stream",
      start_time: v.start_time || v.created_at,
      start_ms: startMs,
      duration_ms: durationMs,
      is_live: isLive,
      views: v.views || 0,
      thumbnail: v.thumbnail?.src || v.thumbnail?.url || null,
    };
  });
}

let cooldownUntil = 0;
let adaptiveGapMs = 100;

async function waitForPace() {
  const now = Date.now();
  if (cooldownUntil > now) {
    await new Promise((r) => setTimeout(r, cooldownUntil - now));
  }
}

async function fetchJsonWithRetry(url, retries = 6) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    await waitForPace();
    const res = await fetch(url, {
      headers: { "User-Agent": "Mozilla/5.0", Accept: "application/json" },
      cache: "no-store",
    });
    if (res.ok) {
      adaptiveGapMs = Math.max(80, adaptiveGapMs - 5);
      return res.json();
    }

    if ((res.status === 429 || res.status >= 500) && attempt < retries) {
      const retryAfter = Number(res.headers.get("retry-after"));
      const delayMs =
        Number.isFinite(retryAfter) && retryAfter > 0
          ? retryAfter * 1000
          : 1200 * (attempt + 1);
      cooldownUntil = Math.max(cooldownUntil, Date.now() + delayMs);
      adaptiveGapMs = Math.min(800, adaptiveGapMs + 80);
      await waitForPace();
      continue;
    }

    throw new Error(`Kick messages API failed with HTTP ${res.status}`);
  }
}

function mapKickMessage(m) {
  return {
    id: m.id,
    u: String(m.sender?.id ?? m.user_id ?? ""),
    n: m.sender?.username || "unknown",
    c: m.content || "",
    t: m.created_at,
  };
}

export async function scanVodCursorPages(
  channelId,
  startMs,
  endMs,
  cursor = null,
  maxPages = 6
) {
  let cur = cursor ? String(cursor) : String((endMs + 1000) * 1000);
  const deduped = new Map();
  let oldestMs = endMs;
  let pagesScanned = 0;
  let done = false;

  while (pagesScanned < maxPages) {
    pagesScanned += 1;
    const url = `https://kick.com/api/v2/channels/${encodeURIComponent(
      channelId
    )}/messages?cursor=${encodeURIComponent(cur)}`;
    const json = await fetchJsonWithRetry(url);
    const msgs = json?.data?.messages;

    if (!Array.isArray(msgs) || msgs.length === 0) {
      done = true;
      break;
    }

    for (const m of msgs) {
      const t = Date.parse(m.created_at);
      if (Number.isNaN(t)) continue;
      if (t < oldestMs) oldestMs = t;
      if (t >= startMs && t < endMs) {
        const mapped = mapKickMessage(m);
        const key = mapped.id || `${mapped.u}-${mapped.t}-${mapped.c}`;
        deduped.set(key, mapped);
      }
    }

    const nextCur = json?.data?.cursor ? String(json.data.cursor) : null;
    if (oldestMs < startMs || !nextCur || nextCur === cur) {
      done = true;
      cur = nextCur || cur;
      break;
    }

    cur = nextCur;
    if (pagesScanned < maxPages) {
      await new Promise((r) => setTimeout(r, adaptiveGapMs));
    }
  }

  return {
    messages: Array.from(deduped.values()),
    nextCursor: cur,
    oldestMs: Math.max(startMs, oldestMs),
    done,
    pagesScanned,
  };
}

async function fetchVodWindowComplete(channelId, wStart, wEnd) {
  const collected = [];
  let cur = wStart;
  let steps = 0;

  while (cur < wEnd && steps < 40) {
    steps += 1;
    const iso = new Date(cur).toISOString();
    const url = `https://kick.com/api/v2/channels/${encodeURIComponent(
      channelId
    )}/messages?start_time=${encodeURIComponent(iso)}`;
    const json = await fetchJsonWithRetry(url);
    const msgs = json?.data?.messages;
    if (!Array.isArray(msgs) || msgs.length === 0) break;

    for (const m of msgs) {
      const t = Date.parse(m.created_at);
      if (!Number.isNaN(t) && t >= wStart && t < wEnd) {
        collected.push({
          id: m.id,
          u: String(m.sender?.id ?? m.user_id ?? ""),
          n: m.sender?.username || "unknown",
          c: m.content || "",
          t: m.created_at,
        });
      }
    }

    // Kick caps each response at 25 messages; drill down if capped
    if (msgs.length < 25) break;
    const lastCreatedMs = Date.parse(msgs[msgs.length - 1].created_at);
    const next = !Number.isNaN(lastCreatedMs) && lastCreatedMs > cur ? lastCreatedMs : cur + 250;
    if (next <= cur) break;
    cur = next;
  }

  return collected;
}

export async function scanVodMessageRange(channelId, startMs, endMs, stepMs = 5000) {
  const windows = [];
  for (let t = startMs; t < endMs; t += stepMs) {
    windows.push([t, Math.min(endMs, t + stepMs)]);
  }

  const deduped = new Map();
  const CONCURRENCY = 2;

  for (let i = 0; i < windows.length; i += CONCURRENCY) {
    const batch = windows.slice(i, i + CONCURRENCY);
    const results = await Promise.all(
      batch.map(([s, e]) => fetchVodWindowComplete(channelId, s, e))
    );
    for (const list of results) {
      for (const m of list) {
        const key = m.id || `${m.u}-${m.t}-${m.c}`;
        deduped.set(key, m);
      }
    }
    if (i + CONCURRENCY < windows.length) {
      await new Promise((r) => setTimeout(r, adaptiveGapMs));
    }
  }

  return Array.from(deduped.values());
}

