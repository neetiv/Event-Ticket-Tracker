import { Env, PriceSnapshot, WatchedEvent, UserSettings, NtfyLogEntry } from "./types";

const TTL_SECONDS = 90 * 24 * 60 * 60;
const NTFY_LOG_KEY = "log:ntfy";
const NTFY_LOG_MAX = 300;

export async function logNtfyAttempt(env: Env, entry: NtfyLogEntry): Promise<void> {
  const existing = await env.PRICE_DATA.get(NTFY_LOG_KEY);
  const log: NtfyLogEntry[] = existing ? JSON.parse(existing) : [];
  log.push(entry);
  const trimmed = log.length > NTFY_LOG_MAX ? log.slice(-NTFY_LOG_MAX) : log;
  await env.PRICE_DATA.put(NTFY_LOG_KEY, JSON.stringify(trimmed), { expirationTtl: TTL_SECONDS });
}

export async function getNtfyLog(env: Env): Promise<NtfyLogEntry[]> {
  const val = await env.PRICE_DATA.get(NTFY_LOG_KEY);
  return val ? JSON.parse(val) : [];
}

export async function getLastAlertPrice(env: Env, slug: string, source: string): Promise<number | null> {
  const val = await env.PRICE_DATA.get(`meta:lastAlertPrice:${slug}:${source}`);
  return val ? parseFloat(val) : null;
}

export async function setLastAlertPrice(env: Env, slug: string, source: string, price: number): Promise<void> {
  await env.PRICE_DATA.put(`meta:lastAlertPrice:${slug}:${source}`, String(price), { expirationTtl: TTL_SECONDS });
}

export async function getNtfyQuotaExhausted(env: Env): Promise<boolean> {
  const val = await env.PRICE_DATA.get("meta:ntfyQuotaExhausted");
  return val === "true";
}

export async function setNtfyQuotaExhausted(env: Env): Promise<void> {
  // Expire right at UTC midnight, when ntfy's daily counter resets, rather
  // than a fixed duration that could over- or under-shoot the actual reset.
  const now = new Date();
  const midnightUTC = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0);
  const ttlSeconds = Math.max(60, Math.ceil((midnightUTC - now.getTime()) / 1000));
  await env.PRICE_DATA.put("meta:ntfyQuotaExhausted", "true", { expirationTtl: ttlSeconds });
}

export async function getWatches(env: Env): Promise<WatchedEvent[]> {
  const val = await env.PRICE_DATA.get("watches");
  return val ? JSON.parse(val) : [];
}

export async function saveWatches(env: Env, watches: WatchedEvent[]): Promise<void> {
  await env.PRICE_DATA.put("watches", JSON.stringify(watches));
}

export async function addWatch(env: Env, event: WatchedEvent): Promise<void> {
  const watches = await getWatches(env);
  const idx = watches.findIndex((w) => w.slug === event.slug);
  if (idx >= 0) watches[idx] = event;
  else watches.push(event);
  await saveWatches(env, watches);
}

export async function removeWatch(env: Env, slug: string): Promise<void> {
  const watches = await getWatches(env);
  await saveWatches(env, watches.filter((w) => w.slug !== slug));
}

export async function getSettings(env: Env): Promise<UserSettings> {
  const val = await env.PRICE_DATA.get("settings");
  if (val) {
    const parsed = JSON.parse(val);
    if (!parsed.alertMethod) parsed.alertMethod = "ntfy";
    return parsed;
  }
  return { alertMethod: "ntfy", ntfyTopic: env.NTFY_TOPIC || "ticket-tracker" };
}

export async function saveSettings(env: Env, settings: UserSettings): Promise<void> {
  await env.PRICE_DATA.put("settings", JSON.stringify(settings));
}

export async function savePrice(env: Env, snapshot: PriceSnapshot): Promise<void> {
  if (snapshot.minPrice === null) return;
  const kv = env.PRICE_DATA;
  const { matchSlug, source, timestamp } = snapshot;
  const json = JSON.stringify(snapshot);

  await Promise.all([
    kv.put(`prices:${matchSlug}:${source}:${timestamp}`, json, { expirationTtl: TTL_SECONDS }),
    kv.put(`latest:${matchSlug}:${source}`, json, { expirationTtl: TTL_SECONDS }),
    kv.put(`meta:lastCheck:${matchSlug}:${source}`, new Date(timestamp).toISOString(), { expirationTtl: TTL_SECONDS }),
    appendTimestamp(kv, matchSlug, source, timestamp),
  ]);
}

async function appendTimestamp(kv: KVNamespace, slug: string, source: string, ts: number): Promise<void> {
  const key = `index:timestamps:${slug}:${source}`;
  const existing = await kv.get(key);
  const arr: number[] = existing ? JSON.parse(existing) : [];
  arr.push(ts);
  const trimmed = arr.length > 2000 ? arr.slice(-2000) : arr;
  await kv.put(key, JSON.stringify(trimmed), { expirationTtl: TTL_SECONDS });
}

export async function getLatestPrice(env: Env, slug: string, source: string): Promise<PriceSnapshot | null> {
  const val = await env.PRICE_DATA.get(`latest:${slug}:${source}`);
  return val ? JSON.parse(val) : null;
}

export async function getLastCheck(env: Env, slug: string, source: string): Promise<string | null> {
  return env.PRICE_DATA.get(`meta:lastCheck:${slug}:${source}`);
}

export async function getLastAlertTime(env: Env, slug: string, key: string): Promise<number | null> {
  const val = await env.PRICE_DATA.get(`meta:lastAlert:${slug}:${key}`);
  return val ? new Date(val).getTime() : null;
}

export async function setLastAlertTime(env: Env, slug: string, key: string): Promise<void> {
  await env.PRICE_DATA.put(`meta:lastAlert:${slug}:${key}`, new Date().toISOString(), { expirationTtl: TTL_SECONDS });
}

export async function getScrapeBlocked(env: Env, slug: string): Promise<boolean> {
  const val = await env.PRICE_DATA.get(`meta:scrapeBlocked:${slug}`);
  return val === "true";
}

export async function setScrapeBlocked(env: Env, slug: string, blocked: boolean): Promise<void> {
  if (blocked) {
    await env.PRICE_DATA.put(`meta:scrapeBlocked:${slug}`, "true", { expirationTtl: TTL_SECONDS });
  } else {
    await env.PRICE_DATA.delete(`meta:scrapeBlocked:${slug}`);
  }
}

export async function getLastScrapeTime(env: Env): Promise<number | null> {
  const val = await env.PRICE_DATA.get("meta:lastScrape");
  return val ? parseInt(val) : null;
}

export async function setLastScrapeTime(env: Env): Promise<void> {
  await env.PRICE_DATA.put("meta:lastScrape", String(Date.now()), { expirationTtl: TTL_SECONDS });
}

export async function getPriceHistory(env: Env, slug: string, source: string): Promise<PriceSnapshot[]> {
  const kv = env.PRICE_DATA;
  const indexVal = await kv.get(`index:timestamps:${slug}:${source}`);
  if (!indexVal) return [];
  const timestamps: number[] = JSON.parse(indexVal);
  const snapshots: PriceSnapshot[] = [];
  const keys = timestamps.map((ts) => `prices:${slug}:${source}:${ts}`);
  for (let i = 0; i < keys.length; i += 50) {
    const batch = keys.slice(i, i + 50);
    const results = await Promise.all(batch.map((k) => kv.get(k)));
    for (const val of results) {
      if (val) snapshots.push(JSON.parse(val));
    }
  }
  return snapshots;
}
