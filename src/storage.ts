import { Env, PriceSnapshot, WatchedEvent, UserSettings, NtfyLogEntry, Account } from "./types";

const TTL_SECONDS = 90 * 24 * 60 * 60;
const NTFY_LOG_MAX = 300;
const TOKEN_DIGITS = 5;
const ALL_ACCOUNTS_KEY = "accounts:all";

function randomDigits(n: number): string {
  const bytes = crypto.getRandomValues(new Uint32Array(1))[0];
  return String(bytes % 10 ** n).padStart(n, "0");
}

function randomHex(n: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(n));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

// ============== ACCOUNTS ==============

export async function createAccount(env: Env, email: string): Promise<Account> {
  let token = "";
  for (let attempt = 0; attempt < 10; attempt++) {
    const candidate = randomDigits(TOKEN_DIGITS);
    const existing = await env.PRICE_DATA.get(`account:${candidate}`);
    if (!existing) { token = candidate; break; }
  }
  if (!token) throw new Error("Could not allocate a unique account token");

  const account: Account = {
    token,
    email,
    // Random and independent of the short account token — ntfy topics act
    // as bearer credentials (anyone who knows the name can subscribe), so
    // this needs its own, much larger, unguessable namespace.
    ntfyTopic: `ticket-${randomHex(16)}`,
    createdAt: new Date().toISOString(),
  };

  await Promise.all([
    env.PRICE_DATA.put(`account:${token}`, JSON.stringify(account)),
    env.PRICE_DATA.put(`email:${email.toLowerCase()}`, token),
    saveSettings(env, token, { alertMethod: "email", ntfyTopic: account.ntfyTopic }),
    appendAccountIndex(env, token),
  ]);

  return account;
}

async function appendAccountIndex(env: Env, token: string): Promise<void> {
  const existing = await env.PRICE_DATA.get(ALL_ACCOUNTS_KEY);
  const tokens: string[] = existing ? JSON.parse(existing) : [];
  if (!tokens.includes(token)) tokens.push(token);
  await env.PRICE_DATA.put(ALL_ACCOUNTS_KEY, JSON.stringify(tokens));
}

export async function getAccountByToken(env: Env, token: string): Promise<Account | null> {
  const val = await env.PRICE_DATA.get(`account:${token}`);
  return val ? JSON.parse(val) : null;
}

export async function getAccountByEmail(env: Env, email: string): Promise<Account | null> {
  const token = await env.PRICE_DATA.get(`email:${email.toLowerCase()}`);
  if (!token) return null;
  return getAccountByToken(env, token);
}

export async function getAllAccountTokens(env: Env): Promise<string[]> {
  const existing = await env.PRICE_DATA.get(ALL_ACCOUNTS_KEY);
  return existing ? JSON.parse(existing) : [];
}

// ============== PER-ACCOUNT DATA (all keys scoped under u:{token}:...) ==============

export async function logNtfyAttempt(env: Env, token: string, entry: NtfyLogEntry): Promise<void> {
  const key = `u:${token}:log:ntfy`;
  const existing = await env.PRICE_DATA.get(key);
  const log: NtfyLogEntry[] = existing ? JSON.parse(existing) : [];
  log.push(entry);
  const trimmed = log.length > NTFY_LOG_MAX ? log.slice(-NTFY_LOG_MAX) : log;
  await env.PRICE_DATA.put(key, JSON.stringify(trimmed), { expirationTtl: TTL_SECONDS });
}

export async function getNtfyLog(env: Env, token: string): Promise<NtfyLogEntry[]> {
  const val = await env.PRICE_DATA.get(`u:${token}:log:ntfy`);
  return val ? JSON.parse(val) : [];
}

export async function getLastAlertPrice(env: Env, token: string, slug: string, source: string): Promise<number | null> {
  const val = await env.PRICE_DATA.get(`u:${token}:meta:lastAlertPrice:${slug}:${source}`);
  return val ? parseFloat(val) : null;
}

export async function setLastAlertPrice(env: Env, token: string, slug: string, source: string, price: number): Promise<void> {
  await env.PRICE_DATA.put(`u:${token}:meta:lastAlertPrice:${slug}:${source}`, String(price), { expirationTtl: TTL_SECONDS });
}

export async function getNtfyQuotaExhausted(env: Env, token: string): Promise<boolean> {
  const val = await env.PRICE_DATA.get(`u:${token}:meta:ntfyQuotaExhausted`);
  return val === "true";
}

export async function setNtfyQuotaExhausted(env: Env, token: string): Promise<void> {
  // Expire right at UTC midnight, when ntfy's daily counter resets, rather
  // than a fixed duration that could over- or under-shoot the actual reset.
  const now = new Date();
  const midnightUTC = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0);
  const ttlSeconds = Math.max(60, Math.ceil((midnightUTC - now.getTime()) / 1000));
  await env.PRICE_DATA.put(`u:${token}:meta:ntfyQuotaExhausted`, "true", { expirationTtl: ttlSeconds });
}

export async function getWatches(env: Env, token: string): Promise<WatchedEvent[]> {
  const val = await env.PRICE_DATA.get(`u:${token}:watches`);
  return val ? JSON.parse(val) : [];
}

export async function saveWatches(env: Env, token: string, watches: WatchedEvent[]): Promise<void> {
  await env.PRICE_DATA.put(`u:${token}:watches`, JSON.stringify(watches));
}

export async function addWatch(env: Env, token: string, event: WatchedEvent): Promise<void> {
  const watches = await getWatches(env, token);
  const idx = watches.findIndex((w) => w.slug === event.slug);
  if (idx >= 0) watches[idx] = event;
  else watches.push(event);
  await saveWatches(env, token, watches);
}

export async function removeWatch(env: Env, token: string, slug: string): Promise<void> {
  const watches = await getWatches(env, token);
  await saveWatches(env, token, watches.filter((w) => w.slug !== slug));
}

export async function getSettings(env: Env, token: string): Promise<UserSettings> {
  const val = await env.PRICE_DATA.get(`u:${token}:settings`);
  if (val) {
    const parsed = JSON.parse(val);
    // SMS was dropped in favor of email. Migrate legacy values on read:
    // "sms" → email (closest equivalent), "both" → ntfy (keeps the push
    // channel they already rely on). Missing → email, the new default.
    if (parsed.alertMethod === "sms") parsed.alertMethod = "email";
    else if (parsed.alertMethod === "both") parsed.alertMethod = "ntfy";
    else if (parsed.alertMethod !== "ntfy") parsed.alertMethod = "email";
    delete parsed.smsGatewayEmail;
    return parsed;
  }
  return { alertMethod: "email", ntfyTopic: "" };
}

export async function saveSettings(env: Env, token: string, settings: UserSettings): Promise<void> {
  await env.PRICE_DATA.put(`u:${token}:settings`, JSON.stringify(settings));
}

export async function savePrice(env: Env, token: string, snapshot: PriceSnapshot): Promise<void> {
  if (snapshot.minPrice === null) return;
  const kv = env.PRICE_DATA;
  const { matchSlug, source, timestamp } = snapshot;
  const json = JSON.stringify(snapshot);
  const prefix = `u:${token}`;

  await Promise.all([
    kv.put(`${prefix}:prices:${matchSlug}:${source}:${timestamp}`, json, { expirationTtl: TTL_SECONDS }),
    kv.put(`${prefix}:latest:${matchSlug}:${source}`, json, { expirationTtl: TTL_SECONDS }),
    kv.put(`${prefix}:meta:lastCheck:${matchSlug}:${source}`, new Date(timestamp).toISOString(), { expirationTtl: TTL_SECONDS }),
    appendTimestamp(kv, token, matchSlug, source, timestamp),
  ]);
}

async function appendTimestamp(kv: KVNamespace, token: string, slug: string, source: string, ts: number): Promise<void> {
  const key = `u:${token}:index:timestamps:${slug}:${source}`;
  const existing = await kv.get(key);
  const arr: number[] = existing ? JSON.parse(existing) : [];
  arr.push(ts);
  const trimmed = arr.length > 2000 ? arr.slice(-2000) : arr;
  await kv.put(key, JSON.stringify(trimmed), { expirationTtl: TTL_SECONDS });
}

export async function getLatestPrice(env: Env, token: string, slug: string, source: string): Promise<PriceSnapshot | null> {
  const val = await env.PRICE_DATA.get(`u:${token}:latest:${slug}:${source}`);
  return val ? JSON.parse(val) : null;
}

export async function getLastCheck(env: Env, token: string, slug: string, source: string): Promise<string | null> {
  return env.PRICE_DATA.get(`u:${token}:meta:lastCheck:${slug}:${source}`);
}

export async function getLastAlertTime(env: Env, token: string, slug: string, key: string): Promise<number | null> {
  const val = await env.PRICE_DATA.get(`u:${token}:meta:lastAlert:${slug}:${key}`);
  return val ? new Date(val).getTime() : null;
}

export async function setLastAlertTime(env: Env, token: string, slug: string, key: string): Promise<void> {
  await env.PRICE_DATA.put(`u:${token}:meta:lastAlert:${slug}:${key}`, new Date().toISOString(), { expirationTtl: TTL_SECONDS });
}

export async function getScrapeBlocked(env: Env, token: string, slug: string): Promise<boolean> {
  const val = await env.PRICE_DATA.get(`u:${token}:meta:scrapeBlocked:${slug}`);
  return val === "true";
}

export async function setScrapeBlocked(env: Env, token: string, slug: string, blocked: boolean): Promise<void> {
  if (blocked) {
    await env.PRICE_DATA.put(`u:${token}:meta:scrapeBlocked:${slug}`, "true", { expirationTtl: TTL_SECONDS });
  } else {
    await env.PRICE_DATA.delete(`u:${token}:meta:scrapeBlocked:${slug}`);
  }
}

// Outcome of the most recent check of one source for one event, success or
// not, so the dashboard can say "no matching show" / "error 403" instead of
// an unexplained "No data yet".
export interface SourceStatus { time: string; ok: boolean; note?: string; url?: string }

export async function setSourceStatus(env: Env, token: string, slug: string, source: string, status: SourceStatus): Promise<void> {
  await env.PRICE_DATA.put(`u:${token}:meta:srcStatus:${slug}:${source}`, JSON.stringify(status), { expirationTtl: TTL_SECONDS });
}

export async function getSourceStatus(env: Env, token: string, slug: string, source: string): Promise<SourceStatus | null> {
  const val = await env.PRICE_DATA.get(`u:${token}:meta:srcStatus:${slug}:${source}`);
  return val ? JSON.parse(val) : null;
}

// Set when the user clicks Scrape Prices or tracks/edits an event; the
// scraper picks these accounts up on its next poll and clears the flag.
export async function setScrapeRequested(env: Env, token: string): Promise<void> {
  await env.PRICE_DATA.put(`u:${token}:meta:scrapeRequested`, String(Date.now()), { expirationTtl: 60 * 60 });
}

export async function getScrapeRequested(env: Env, token: string): Promise<boolean> {
  return (await env.PRICE_DATA.get(`u:${token}:meta:scrapeRequested`)) !== null;
}

export async function clearScrapeRequested(env: Env, token: string): Promise<void> {
  await env.PRICE_DATA.delete(`u:${token}:meta:scrapeRequested`);
}

export async function getLastScrapeTime(env: Env, token: string): Promise<number | null> {
  const val = await env.PRICE_DATA.get(`u:${token}:meta:lastScrape`);
  return val ? parseInt(val) : null;
}

export async function setLastScrapeTime(env: Env, token: string): Promise<void> {
  await env.PRICE_DATA.put(`u:${token}:meta:lastScrape`, String(Date.now()), { expirationTtl: TTL_SECONDS });
}

// API-based sources (SeatGeek) poll from the Worker itself, on their own
// clock, independent of the Playwright scraper's lastScrape.
export async function getLastApiPollTime(env: Env, token: string): Promise<number | null> {
  const val = await env.PRICE_DATA.get(`u:${token}:meta:lastApiPoll`);
  return val ? parseInt(val) : null;
}

export async function setLastApiPollTime(env: Env, token: string): Promise<void> {
  await env.PRICE_DATA.put(`u:${token}:meta:lastApiPoll`, String(Date.now()), { expirationTtl: TTL_SECONDS });
}

export async function getPriceHistory(env: Env, token: string, slug: string, source: string): Promise<PriceSnapshot[]> {
  const kv = env.PRICE_DATA;
  const indexVal = await kv.get(`u:${token}:index:timestamps:${slug}:${source}`);
  if (!indexVal) return [];
  const timestamps: number[] = JSON.parse(indexVal);
  const snapshots: PriceSnapshot[] = [];
  const keys = timestamps.map((ts) => `u:${token}:prices:${slug}:${source}:${ts}`);
  for (let i = 0; i < keys.length; i += 50) {
    const batch = keys.slice(i, i + 50);
    const results = await Promise.all(batch.map((k) => kv.get(k)));
    for (const val of results) {
      if (val) snapshots.push(JSON.parse(val));
    }
  }
  return snapshots;
}
