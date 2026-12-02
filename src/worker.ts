import { Env, WatchedEvent } from "./types";
import { searchEvents } from "./sources/ticketmaster";
import { fetchSeatGeekPrice } from "./sources/seatgeek";
import {
  savePrice, getWatches, addWatch, removeWatch, getSettings, saveSettings,
  getLastScrapeTime, setLastScrapeTime, getLastApiPollTime, setLastApiPollTime,
  getMacScraperEnabled, setMacScraperEnabled, setSourceStatus, getScrapeBlocked, setScrapeBlocked, getNtfyLog,
  createAccount, getAccountByToken, getAccountByEmail, getAllAccountTokens,
} from "./storage";
import { checkAndAlert, notifyNewEvents, notifyScrapeIssue, sendRecoveryEmail } from "./alerts";
import { renderDashboard, renderLanding, renderRecovery, handleApiPrices, loadWatchSources } from "./dashboard";
import BG_BASE64 from "./bg";

const COOKIE_NAME = "ett_token";
const COOKIE_MAX_AGE = 60 * 60 * 24 * 365; // 1 year

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function getCookieToken(request: Request): string | null {
  const cookie = request.headers.get("Cookie") || "";
  const match = cookie.match(new RegExp(`${COOKIE_NAME}=([0-9]+)`));
  return match ? match[1] : null;
}

function withCookie(response: Response, token: string): Response {
  const headers = new Headers(response.headers);
  headers.append("Set-Cookie", `${COOKIE_NAME}=${token}; Max-Age=${COOKIE_MAX_AGE}; Path=/; HttpOnly; Secure; SameSite=Lax`);
  return new Response(response.body, { status: response.status, headers });
}

function isValidEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

// Coarse per-IP throttle backed by KV. Not airtight (KV writes are eventually
// consistent, so a burst can slip a few requests over the limit), but it's
// enough to make brute-forcing the 5-digit account token or spamming
// signup/recovery emails impractical rather than trivial.
async function checkRateLimit(env: Env, request: Request, bucket: string, limit: number, windowSeconds: number): Promise<boolean> {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const key = `ratelimit:${bucket}:${ip}`;
  const raw = await env.PRICE_DATA.get(key);
  const count = raw ? parseInt(raw, 10) : 0;
  if (count >= limit) return false;
  await env.PRICE_DATA.put(key, String(count + 1), { expirationTtl: windowSeconds });
  return true;
}

// Requires the caller to have a valid session cookie for a real account.
// Used by every browser-facing /api/* route.
async function requireAccount(request: Request, env: Env): Promise<string | null> {
  const token = getCookieToken(request);
  if (!token) return null;
  const account = await getAccountByToken(env, token);
  return account ? token : null;
}

// Requires the shared scraper secret instead of a cookie. Used by the
// GitHub Actions scraper, which has no browser session.
function requireScraperAuth(request: Request, env: Env): boolean {
  if (!env.SCRAPER_SECRET) return false;
  const auth = request.headers.get("Authorization") || "";
  return auth === `Bearer ${env.SCRAPER_SECRET}`;
}

async function checkNewEvents(env: Env, token: string): Promise<void> {
  const settings = await getSettings(env, token);
  if (!settings.cityWatches?.length) return;

  for (const cw of settings.cityWatches) {
    if (!cw.enabled) continue;

    for (const category of cw.categories) {
      const results = await searchEvents("", env.TICKETMASTER_API_KEY, cw.city, category);
      const seenKey = `u:${token}:seen:${cw.city.toLowerCase()}:${category.toLowerCase()}`;
      const seenVal = await env.PRICE_DATA.get(seenKey);
      const seenIds: string[] = seenVal ? JSON.parse(seenVal) : [];
      const seenSet = new Set(seenIds);

      const newEvents = results.filter((r) => !seenSet.has(r.eventId));
      if (newEvents.length > 0) {
        await notifyNewEvents(env, token, settings, cw.city, category, newEvents);
        const updatedSeen = [...seenIds, ...newEvents.map((e) => e.eventId)].slice(-500);
        await env.PRICE_DATA.put(seenKey, JSON.stringify(updatedSeen), { expirationTtl: 90 * 24 * 60 * 60 });
      }
    }
  }
}

// Polls API-based price sources (SeatGeek) for one account's
// upcoming watches, straight from the Worker — no browser or GitHub runner
// involved. `manual` = the user is actively engaging (button click, new or
// edited watch): skip the interval check and bypass the alert cooldown.
type ApiPollResult = { slug: string; source: string; price: number | null };

async function pollApiSources(env: Env, token: string, manual: boolean): Promise<ApiPollResult[]> {
  const results: ApiPollResult[] = [];
  // Each source is skipped unless its credentials are configured.
  const sources: { name: string; fetch: (w: WatchedEvent) => Promise<{ price: number; url: string } | null> }[] = [];
  if (env.SEATGEEK_CLIENT_ID) sources.push({ name: "seatgeek", fetch: (w) => fetchSeatGeekPrice(w, env.SEATGEEK_CLIENT_ID!) });
  // StubHub (src/sources/stubhub.ts) is shelved for now — was unreliable.
  // To re-enable, import fetchStubHubPrice and push { name: "stubhub", ... } here.
  if (sources.length === 0) return results;
  if (!manual) {
    const [settings, last] = await Promise.all([getSettings(env, token), getLastApiPollTime(env, token)]);
    const intervalMs = (settings.scrapeIntervalMinutes ?? 60) * 60 * 1000;
    if (last && Date.now() - last < intervalMs) return results;
  }
  const now = Date.now();
  const watches = (await getWatches(env, token)).filter((w) => new Date(w.date).getTime() > now);
  for (const w of watches) for (const src of sources) {
    try {
      const found = await src.fetch(w);
      results.push({ slug: w.slug, source: src.name, price: found?.price ?? null });
      await setSourceStatus(env, token, w.slug, src.name, found
        ? { time: new Date().toISOString(), ok: true }
        : { time: new Date().toISOString(), ok: false, note: "No matching show with listings" });
      if (!found) continue;
      const snap = {
        timestamp: Date.now(),
        source: src.name,
        matchSlug: w.slug,
        minPrice: found.price,
        maxPrice: found.price,
        currency: "USD",
        url: found.url,
      };
      await savePrice(env, token, snap);
      await checkAndAlert(env, token, w, snap, manual);
    } catch (err) {
      results.push({ slug: w.slug, source: src.name, price: null });
      await setSourceStatus(env, token, w.slug, src.name, { time: new Date().toISOString(), ok: false, note: (err as Error).message.slice(0, 120) });
      console.error(`${src.name} poll failed for ${w.slug}: ${(err as Error).message}`);
    }
  }
  await setLastApiPollTime(env, token);
  return results;
}

export default {
  async scheduled(_event: ScheduledEvent, env: Env, _ctx: ExecutionContext): Promise<void> {
    const tokens = await getAllAccountTokens(env);
    for (const token of tokens) {
      await checkNewEvents(env, token);
      await pollApiSources(env, token, false);
    }
  },

  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/bg.png") {
      const bytes = Uint8Array.from(atob(BG_BASE64), c => c.charCodeAt(0));
      return new Response(bytes, {
        headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=86400" },
      });
    }

    if (path === "/api/status") return json({ ok: true, timestamp: new Date().toISOString() });

    // ============== ACCOUNT / AUTH ==============

    if (path === "/" || path === "") {
      const cookieToken = getCookieToken(request);
      if (cookieToken && (await getAccountByToken(env, cookieToken))) {
        return Response.redirect(`${url.origin}/u/${cookieToken}`, 302);
      }
      return new Response(renderLanding(), { headers: { "Content-Type": "text/html; charset=utf-8" } });
    }

    if (path === "/recover") {
      return new Response(renderRecovery(), { headers: { "Content-Type": "text/html; charset=utf-8" } });
    }

    if (path === "/api/signup" && request.method === "POST") {
      if (!(await checkRateLimit(env, request, "signup", 10, 60 * 60))) {
        return json({ error: "Too many attempts. Try again later." }, 429);
      }
      const body = await request.json() as any;
      const email = (body.email || "").trim();
      if (!isValidEmail(email)) return json({ error: "Valid email required" }, 400);

      const existing = await getAccountByEmail(env, email);
      const account = existing || await createAccount(env, email);
      const resp = json({ ok: true, token: account.token, url: `${url.origin}/u/${account.token}` });
      return withCookie(resp, account.token);
    }

    if (path === "/api/recover" && request.method === "POST") {
      if (!(await checkRateLimit(env, request, "recover", 10, 60 * 60))) {
        return json({ error: "Too many attempts. Try again later." }, 429);
      }
      const body = await request.json() as any;
      const email = (body.email || "").trim();
      // Always return the same generic response whether or not the email is
      // on file — don't let this endpoint be used to check who has an account.
      if (isValidEmail(email)) {
        const account = await getAccountByEmail(env, email);
        if (account) {
          ctx.waitUntil(sendRecoveryEmail(env, email, account.token, `${url.origin}/u/${account.token}`));
        }
      }
      return json({ ok: true, message: "If that email has an account, a link is on its way." });
    }

    const userMatch = path.match(/^\/u\/([0-9]+)$/);
    if (userMatch) {
      if (!(await checkRateLimit(env, request, "u-lookup", 30, 10 * 60))) {
        return new Response("Too many attempts. Try again later.", { status: 429 });
      }
      const token = userMatch[1];
      const account = await getAccountByToken(env, token);
      if (!account) return new Response("Account not found. Check your link, or use /recover.", { status: 404 });
      const resp = await renderDashboard(env, token, account);
      return withCookie(resp, token);
    }

    // ============== SCRAPER-FACING (shared secret, not cookie) ==============

    if (path === "/api/scraper/watches" && request.method === "GET") {
      if (!requireScraperAuth(request, env)) return json({ error: "Unauthorized" }, 401);
      const tokens = await getAllAccountTokens(env);
      const all: (WatchedEvent & { token: string; dueForScrape: boolean })[] = [];
      for (const t of tokens) {
        const [watches, settings, lastScrape] = await Promise.all([
          getWatches(env, t),
          getSettings(env, t),
          getLastScrapeTime(env, t),
        ]);
        const intervalMs = (settings.scrapeIntervalMinutes ?? 60) * 60 * 1000;
        const dueForScrape = !lastScrape || (Date.now() - lastScrape) >= intervalMs;
        for (const w of watches) all.push({ ...w, token: t, dueForScrape });
      }
      return json({ watches: all });
    }

    if (path === "/api/ingest" && request.method === "POST") {
      if (!requireScraperAuth(request, env)) return json({ error: "Unauthorized" }, 401);
      const body = await request.json() as any;
      const token = body.token as string;
      if (!token) return json({ error: "token required" }, 400);
      const account = await getAccountByToken(env, token);
      if (!account) return json({ error: "Unknown account token" }, 400);

      const watches = await getWatches(env, token);
      const settings = await getSettings(env, token);
      const bypassCooldown = !!body.manual;
      let saved = 0;
      for (const snap of body.prices || []) {
        await savePrice(env, token, snap);
        await setSourceStatus(env, token, snap.matchSlug, snap.source, { time: new Date().toISOString(), ok: true });
        const w = watches.find((e) => e.slug === snap.matchSlug);
        if (w) {
          await checkAndAlert(env, token, w, snap, bypassCooldown);
          if (await getScrapeBlocked(env, token, w.slug)) {
            await setScrapeBlocked(env, token, w.slug, false);
            await notifyScrapeIssue(env, token, settings, w, true);
          }
        }
        saved++;
      }
      for (const fail of body.failures || []) {
        await setSourceStatus(env, token, fail.matchSlug, "get-in", {
          time: new Date().toISOString(), ok: false,
          note: fail.reason === "no-price" ? "No matching show with a price" : "Blocked or errored",
        });
        const w = watches.find((e) => e.slug === fail.matchSlug);
        if (w && !(await getScrapeBlocked(env, token, w.slug))) {
          await setScrapeBlocked(env, token, w.slug, true);
          await notifyScrapeIssue(env, token, settings, w, false);
        }
      }
      await setLastScrapeTime(env, token);
      return json({ ok: true, saved });
    }

    // Polled every minute by the keep-awake helper on the owner's Mac, and by
    // the workflow's check job. Not sensitive, so no auth.
    if (path === "/api/mac-scraper/status" && request.method === "GET") {
      return json({ enabled: await getMacScraperEnabled(env) });
    }

    if (path === "/api/should-scrape" && request.method === "GET") {
      if (!(await getMacScraperEnabled(env))) return json({ shouldRun: false, enabled: false });
      const tokens = await getAllAccountTokens(env);
      let shouldRun = false;
      for (const t of tokens) {
        const [settings, lastScrape] = await Promise.all([getSettings(env, t), getLastScrapeTime(env, t)]);
        const intervalMs = (settings.scrapeIntervalMinutes ?? 60) * 60 * 1000;
        if (!lastScrape || (Date.now() - lastScrape) >= intervalMs) { shouldRun = true; break; }
      }
      return json({ shouldRun, enabled: true });
    }

    // ============== USER-FACING (cookie required) ==============

    const token = await requireAccount(request, env);
    if (!token) return json({ error: "Not logged in" }, 401);

    if (path === "/api/search" && request.method === "GET") {
      const q = url.searchParams.get("q") || "";
      const city = url.searchParams.get("city") || undefined;
      const category = url.searchParams.get("category") || undefined;
      if (!env.TICKETMASTER_API_KEY) return json({ error: "API key not set" }, 500);
      return json({ results: await searchEvents(q, env.TICKETMASTER_API_KEY, city, category) });
    }

    if (path === "/api/watches" && request.method === "GET") return json({ watches: await getWatches(env, token) });
    if (path === "/api/watches" && request.method === "POST") {
      const body = (await request.json()) as WatchedEvent;
      if (!body.slug || !body.name) return json({ error: "slug and name required" }, 400);
      const watches = await getWatches(env, token);
      const existing = watches.find((w) => w.slug === body.slug);
      const isNew = !existing;
      const priceOrQtyChanged = !!existing && (existing.maxPrice !== body.maxPrice || existing.ticketsWanted !== body.ticketsWanted);
      await addWatch(env, token, body);
      if (isNew || priceOrQtyChanged) ctx.waitUntil(pollApiSources(env, token, true));
      if ((isNew || priceOrQtyChanged) && env.GITHUB_PAT && (await getMacScraperEnabled(env))) {
        // Not awaited — but must be handed to waitUntil, or Cloudflare can
        // cancel it the instant the response below is sent, before GitHub
        // ever receives the dispatch.
        ctx.waitUntil(
          fetch(
            "https://api.github.com/repos/neetiv/Event-Ticket-Tracker/actions/workflows/scrape-prices.yml/dispatches",
            {
              method: "POST",
              headers: {
                Authorization: `Bearer ${env.GITHUB_PAT}`,
                Accept: "application/vnd.github+json",
                "User-Agent": "Event-Ticket-Tracker/1.0",
              },
              body: JSON.stringify({ ref: "main" }),
            }
          ).then((res) => {
            if (!res.ok) console.error(`Scrape dispatch failed: ${res.status}`);
          }).catch((err) => {
            console.error(`Scrape dispatch error: ${err.message}`);
          })
        );
      }
      return json({ ok: true });
    }
    const del = path.match(/^\/api\/watches\/([a-z0-9-]+)$/);
    if (del && request.method === "DELETE") { await removeWatch(env, token, del[1]); return json({ ok: true }); }

    if (path === "/api/mac-scraper" && request.method === "POST") {
      if (!env.OWNER_TOKEN || token !== env.OWNER_TOKEN) return json({ error: "Owner only" }, 403);
      const body = await request.json() as any;
      await setMacScraperEnabled(env, !!body.enabled);
      return json({ ok: true, enabled: !!body.enabled });
    }

    // The dashboard polls this after kicking off a Mac scrape to know when
    // fresh results have landed, instead of waiting a fixed countdown.
    if (path === "/api/scrape-status" && request.method === "GET") {
      return json({ lastScrape: await getLastScrapeTime(env, token) });
    }

    if (path === "/api/settings" && request.method === "GET") return json(await getSettings(env, token));
    if (path === "/api/settings" && request.method === "POST") {
      const body = await request.json() as any;
      // ntfyTopic is generated at account creation and isn't user-editable —
      // it's tied to the account's identity, not a preference.
      const account = await getAccountByToken(env, token);
      body.ntfyTopic = account!.ntfyTopic;
      if (body.alertMethod !== "ntfy") body.alertMethod = "email";
      delete body.smsGatewayEmail;
      await saveSettings(env, token, body);
      return json({ ok: true });
    }

    // Fresh per-source data for one watch: the dashboard polls this in the
    // background after tracking/scraping so cards and chart fill in place.
    const sm = path.match(/^\/api\/sources\/([a-z0-9-]+)$/);
    if (sm && request.method === "GET") {
      const w = (await getWatches(env, token)).find((e) => e.slug === sm[1]);
      if (!w) return json({ error: "Not tracked" }, 404);
      return json(await loadWatchSources(env, token, w));
    }

    const pm = path.match(/^\/api\/prices\/([a-z0-9-]+)$/);
    if (pm) return handleApiPrices(env, token, pm[1]);

    if (path === "/api/ntfy-log" && request.method === "GET") {
      const log = await getNtfyLog(env, token);
      return json({ log: log.slice().reverse() });
    }

    if (path === "/api/scrape" && request.method === "POST") {
      // API sources answer in a few seconds, so await them and hand the
      // results straight back; only the Mac scraper runs in the background.
      const lastScrape = await getLastScrapeTime(env, token);
      const api = await pollApiSources(env, token, true);
      // Mac scraper switched off: don't queue a job for a runner that's
      // deliberately offline.
      if (!(await getMacScraperEnabled(env))) return json({ ok: true, api, mac: "off" });
      if (!env.GITHUB_PAT) return json({ ok: true, api, mac: "error" });
      const res = await fetch(
        "https://api.github.com/repos/neetiv/Event-Ticket-Tracker/actions/workflows/scrape-prices.yml/dispatches",
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${env.GITHUB_PAT}`,
            Accept: "application/vnd.github+json",
            "User-Agent": "Event-Ticket-Tracker/1.0",
          },
          body: JSON.stringify({ ref: "main" }),
        }
      );
      return json({ ok: true, api, mac: res.status === 204 ? "running" : "error", lastScrape });
    }

    return new Response("Not found", { status: 404 });
  },
};
