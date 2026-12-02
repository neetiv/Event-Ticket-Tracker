import { Env, WatchedEvent } from "../types";

// NOT CURRENTLY USED — shelved because it was unreliable; SeatGeek only for now.
// Re-enable by wiring fetchStubHubPrice back into pollApiSources in worker.ts.
//
// StubHub Catalog API (developer.stubhub.com). App-only OAuth2
// (client_credentials, scope read:events); each catalog event carries a
// min_ticket_price, which we track as StubHub's get-in price.
const API_BASE = "https://api.stubhub.net";
const TOKEN_URL = "https://account.stubhub.com/oauth2/token";
const TOKEN_KV_KEY = "global:stubhub:token";

interface StubHubEvent {
  id: number;
  name: string;
  start_date: string;
  type?: string;
  min_ticket_price?: { amount?: number | null; currency_code?: string };
  _links?: { "event:webpage"?: { href?: string } };
  _embedded?: { venue?: { name?: string; city?: string } };
}

async function getAccessToken(env: Env): Promise<string | null> {
  const cached = await env.PRICE_DATA.get(TOKEN_KV_KEY);
  if (cached) return cached;

  const basic = btoa(`${encodeURIComponent(env.STUBHUB_CLIENT_ID!)}:${encodeURIComponent(env.STUBHUB_CLIENT_SECRET!)}`);
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { Authorization: `Basic ${basic}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: "grant_type=client_credentials&scope=read:events",
  });
  if (!res.ok) {
    console.error(`StubHub token error ${res.status}: ${(await res.text().catch(() => "")).slice(0, 200)}`);
    return null;
  }
  const data = (await res.json()) as { access_token: string; expires_in?: number };
  // Refresh an hour before it expires (tokens last ~24h).
  const ttl = Math.max(60, (data.expires_in ?? 86400) - 3600);
  await env.PRICE_DATA.put(TOKEN_KV_KEY, data.access_token, { expirationTtl: ttl });
  return data.access_token;
}

function norm(s: string): string {
  return (s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

export async function fetchStubHubPrice(
  env: Env,
  watch: WatchedEvent
): Promise<{ price: number; url: string } | null> {
  if (!env.STUBHUB_CLIENT_ID || !env.STUBHUB_CLIENT_SECRET) return null;
  const eventTime = new Date(watch.date).getTime();
  if (isNaN(eventTime)) return null;

  const token = await getAccessToken(env);
  if (!token) return null;

  const params = new URLSearchParams({
    q: watch.name.split(/\s*[-–:|]\s*/)[0].trim(),
    page_size: "50",
    exclude_parking_passes: "true",
  });
  const res = await fetch(`${API_BASE}/catalog/events/search?${params}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/hal+json" },
  });
  if (res.status === 401) await env.PRICE_DATA.delete(TOKEN_KV_KEY); // force a fresh token next time
  if (!res.ok) {
    console.error(`StubHub search error ${res.status}: ${(await res.text().catch(() => "")).slice(0, 200)}`);
    return null;
  }
  const data = (await res.json()) as { _embedded?: { items?: StubHubEvent[] } };
  const events = data._embedded?.items || [];

  const venue = norm(watch.venue).slice(0, 10);
  const city = norm(watch.city.split(",")[0]);
  const windowMs = 36 * 60 * 60 * 1000;

  // Search is free-text only (no date/venue filters), so filter here: must be
  // within ±36h of the tracked date and match venue or city.
  let best: StubHubEvent | null = null;
  let bestScore = 0;
  for (const e of events) {
    if (e.type && e.type !== "Main") continue;
    const t = new Date(e.start_date).getTime();
    if (isNaN(t) || Math.abs(t - eventTime) > windowMs) continue;
    let score = 0;
    if (venue && norm(e._embedded?.venue?.name || "").includes(venue)) score += 3;
    if (city && norm(e._embedded?.venue?.city || "") === city) score += 2;
    if (score === 0) continue;
    if (Math.abs(t - eventTime) <= 12 * 3_600_000) score += 2;
    if (score > bestScore) { bestScore = score; best = e; }
  }

  const price = best?.min_ticket_price?.amount;
  if (!best || price == null) return null;
  const url = best._links?.["event:webpage"]?.href || `https://www.stubhub.com/event/${best.id}`;
  return { price, url };
}
