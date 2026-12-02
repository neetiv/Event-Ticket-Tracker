import { Env, WatchedEvent, PriceSnapshot, UserSettings } from "./types";
import { getAccountByToken, getLastAlertTime, setLastAlertTime, getLastAlertPrice, setLastAlertPrice, getSettings, logNtfyAttempt, getNtfyQuotaExhausted, setNtfyQuotaExhausted } from "./storage";

function formatLogTime(d: Date): string {
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const yy = String(d.getFullYear()).slice(-2);
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${mm}/${dd}/${yy} ${hh}:${mi}:${ss}`;
}

export async function checkAndAlert(
  env: Env,
  token: string,
  event: WatchedEvent,
  snapshot: PriceSnapshot,
  bypassCooldown = false
): Promise<void> {
  if (!event.alertsEnabled) return;
  if (snapshot.minPrice === null) return;
  if (snapshot.minPrice > event.maxPrice) return;

  const settings = await getSettings(env, token);

  // Only alert when there's actually something new to say — the price
  // changed since the last alert, not just "still qualifies." This is what
  // keeps ntfy call volume proportional to real price movement instead of
  // scaling with scrape frequency × how long a price happens to sit under
  // target. Not affected by bypassCooldown — a manual recheck that finds
  // the exact same price still has nothing new to report.
  const lastPrice = await getLastAlertPrice(env, token, event.slug, snapshot.source);
  if (lastPrice !== null && lastPrice === snapshot.minPrice) return;

  // 0/unset = notify on every price change. Only suppress repeats if
  // the user has explicitly set a cooldown window, and never suppress a
  // manually-triggered scrape — the user is actively checking right now.
  const cooldownMs = (settings.alertCooldownMinutes ?? 0) * 60 * 1000;
  if (cooldownMs > 0 && !bypassCooldown) {
    const lastAlert = await getLastAlertTime(env, token, event.slug, snapshot.source);
    if (lastAlert && Date.now() - lastAlert < cooldownMs) return;
  }

  const eventDate = new Date(event.date).toLocaleDateString("en-US", {
    weekday: "long",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });

  const title = `${event.name} — $${snapshot.minPrice}!`;
  const body = [
    snapshot.priceType === "average" || snapshot.priceType === "median"
      ? `${snapshot.source} ${snapshot.priceType} ticket price is $${snapshot.minPrice} (lowest not available; the cheapest is likely lower)`
      : `${snapshot.source} has tickets at $${snapshot.minPrice}`,
    event.ticketsWanted > 1 ? `(looking for ${event.ticketsWanted} together)` : "",
    `Target: ≤$${event.maxPrice}`,
    "",
    `${eventDate}`,
    `${event.venue}, ${event.city}`,
  ].filter(Boolean).join("\n");

  if (env.DRY_RUN === "true") {
    console.log(`[DRY RUN] Alert: ${title}\n${body}`);
    return;
  }

  const sent = await deliverAlert(env, token, settings, event.slug, title, body, snapshot.url,
    snapshot.minPrice <= event.maxPrice * 0.85 ? "urgent" : "high");

  // Only mark this alert as delivered (and start the cooldown) if a channel
  // actually confirmed success — a silently-dropped ntfy 429 used to still
  // log "Alert sent" and suppress the next real attempt.
  if (!sent) {
    console.error(`Alert FAILED to send: ${event.slug} at $${snapshot.minPrice} — will retry on next scrape`);
    return;
  }

  await setLastAlertTime(env, token, event.slug, snapshot.source);
  await setLastAlertPrice(env, token, event.slug, snapshot.source, snapshot.minPrice);
  console.log(`Alert sent: ${event.slug} at $${snapshot.minPrice}`);
}

export async function notifyNewEvents(
  env: Env,
  token: string,
  settings: UserSettings,
  city: string,
  category: string,
  events: { name: string; venue: string; date: string; url: string }[]
): Promise<void> {
  if (events.length === 0) return;

  const title = `${events.length} new ${category} event${events.length > 1 ? "s" : ""} in ${city}!`;
  const body = events
    .slice(0, 5)
    .map((e) => {
      const d = e.date ? new Date(e.date).toLocaleDateString("en-US", { month: "short", day: "numeric" }) : "";
      return `${e.name}${d ? " — " + d : ""}`;
    })
    .join("\n") + (events.length > 5 ? `\n...and ${events.length - 5} more` : "");

  const clickUrl = events[0].url || `https://www.ticketmaster.com/search?q=${encodeURIComponent(category + " " + city)}`;

  if (env.DRY_RUN === "true") {
    console.log(`[DRY RUN] New events: ${title}\n${body}`);
    return;
  }

  await deliverAlert(env, token, settings, `city-watch:${city}:${category}`, title, body, clickUrl, "default");

  console.log(`New events alert: ${city}/${category} — ${events.length} events`);
}

export async function notifyScrapeIssue(
  env: Env,
  token: string,
  settings: UserSettings,
  event: WatchedEvent,
  recovered: boolean
): Promise<void> {
  const title = recovered
    ? `${event.name} — resale scraping is back`
    : `${event.name} — resale scraping is stuck`;
  const body = recovered
    ? "We're able to fetch resale get-in prices again."
    : "We couldn't get a resale get-in price for this event, likely blocked by the source site's bot check. You won't get another alert about this until it recovers.";

  if (env.DRY_RUN === "true") {
    console.log(`[DRY RUN] Scrape status: ${title}\n${body}`);
    return;
  }

  await deliverAlert(env, token, settings, `scrape-status:${event.slug}`, title, body, event.url, "default");
}

// Sends via the account's chosen channel: email (default) to the address
// the account signed up with, or ntfy push to its auto-generated topic.
async function deliverAlert(env: Env, token: string, settings: UserSettings, logSlug: string, title: string, body: string, url: string, priority: string): Promise<boolean> {
  if (settings.alertMethod === "ntfy") {
    if (!settings.ntfyTopic) return false;
    return sendNtfy(env, token, logSlug, settings.ntfyTopic, env.NTFY_TOKEN, title, body, url, priority);
  }
  const account = await getAccountByToken(env, token);
  if (!account?.email) return false;
  return sendAlertEmail(env, account.email, title, body, url);
}

export async function sendRecoveryEmail(env: Env, email: string, accountToken: string, dashboardUrl: string): Promise<boolean> {
  if (!env.RESEND_API_KEY) {
    console.error("Cannot send recovery email: RESEND_API_KEY not configured");
    return false;
  }
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: "Event Ticket Tracker <onboarding@resend.dev>",
        to: [email],
        subject: "Your Event Ticket Tracker access link",
        html: `<p>Here's your account link:</p><p><a href="${dashboardUrl}">${dashboardUrl}</a></p><p>Your account number is <strong>${accountToken}</strong>. Bookmark the link above to get back in any time.</p>`,
      }),
    });
    if (!res.ok) {
      console.error(`Resend error: ${res.status} ${await res.text().catch(() => "")}`);
      return false;
    }
    return true;
  } catch (err) {
    console.error(`Resend request failed: ${(err as Error).message}`);
    return false;
  }
}

async function sendNtfy(env: Env, accountToken: string, logSlug: string, topic: string, ntfyAuthToken: string | undefined, title: string, body: string, url: string, priority: string): Promise<boolean> {
  // Circuit breaker: once ntfy tells us the daily quota is exhausted, that's
  // a hard cap for the rest of the day — every subsequent attempt would
  // just fail the same way. Skip the network call entirely instead of
  // burning more of tomorrow's goodwill (and today's already-spent quota)
  // on calls we know will be rejected.
  if (await getNtfyQuotaExhausted(env, accountToken)) {
    await logNtfyAttempt(env, accountToken, { time: formatLogTime(new Date()), slug: logSlug, attempt: 0, maxAttempts: 0, httpStatus: 429, success: false, reason: "Skipped — daily quota already known exhausted" });
    return false;
  }

  const headers: Record<string, string> = {
    Title: title,
    Priority: priority,
    Tags: "ticket",
    Click: url,
  };
  if (ntfyAuthToken) headers["Authorization"] = `Bearer ${ntfyAuthToken}`;

  // ntfy.sh's public server rate-limits anonymous publishers, and that
  // limit is IP-based — Cloudflare Workers share egress IPs across every
  // other app on the platform, so we can get 429s from traffic that isn't
  // even ours. Retry with backoff for transient bursts, but a token
  // (NTFY_TOKEN) that ties requests to an authenticated account is the
  // real fix if this keeps happening.
  const MAX_ATTEMPTS = 3;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const res = await fetch(`https://ntfy.sh/${topic}`, { method: "POST", headers, body });
    if (res.ok) {
      await logNtfyAttempt(env, accountToken, { time: formatLogTime(new Date()), slug: logSlug, attempt, maxAttempts: MAX_ATTEMPTS, httpStatus: res.status, success: true });
      return true;
    }
    const respBody = await res.text().catch(() => "");
    let errCode: number | undefined;
    try { errCode = JSON.parse(respBody).code; } catch {}
    console.error(`ntfy error: ${res.status} (attempt ${attempt}/${MAX_ATTEMPTS}) hasToken=${!!ntfyAuthToken} body=${respBody}`);
    await logNtfyAttempt(env, accountToken, { time: formatLogTime(new Date()), slug: logSlug, attempt, maxAttempts: MAX_ATTEMPTS, httpStatus: res.status, success: false, reason: respBody.slice(0, 200) });

    // code 42908 = daily quota reached — a hard cap, not a short burst
    // window, so retrying seconds later can't succeed. Trip the breaker
    // and stop immediately instead of spending 2 more attempts on it.
    if (errCode === 42908) {
      await setNtfyQuotaExhausted(env, accountToken);
      return false;
    }
    if (res.status !== 429 || attempt === MAX_ATTEMPTS) return false;
    await new Promise((r) => setTimeout(r, 2000 * attempt));
  }
  return false;
}

function escapeHtml(str: string): string {
  return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

async function sendAlertEmail(env: Env, to: string, subject: string, body: string, url: string): Promise<boolean> {
  if (!env.RESEND_API_KEY) {
    console.error("Cannot send alert email: RESEND_API_KEY not configured");
    return false;
  }
  const html =
    `<p>${escapeHtml(body).replace(/\n/g, "<br>")}</p>` +
    (url ? `<p><a href="${escapeHtml(url)}">View tickets &rarr;</a></p>` : "");
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: "Event Ticket Tracker <onboarding@resend.dev>",
        to: [to],
        subject,
        text: url ? `${body}\n\n${url}` : body,
        html,
      }),
    });
    if (!res.ok) {
      console.error(`Resend alert error: ${res.status} ${await res.text().catch(() => "")}`);
      return false;
    }
    return true;
  } catch (err) {
    console.error(`Resend alert request failed: ${(err as Error).message}`);
    return false;
  }
}
