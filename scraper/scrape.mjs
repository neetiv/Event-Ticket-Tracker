import { chromium } from "playwright";

const WORKER_URL = process.env.WORKER_URL;
if (!WORKER_URL) {
  console.error("WORKER_URL env var required");
  process.exit(1);
}

const SCRAPER_SECRET = process.env.SCRAPER_SECRET;
if (!SCRAPER_SECRET) {
  console.error("SCRAPER_SECRET env var required");
  process.exit(1);
}
const AUTH_HEADERS = { Authorization: `Bearer ${SCRAPER_SECRET}` };

// Cron runs are the only ones that should respect the alert cooldown —
// anything else (button click, auto-triggered by tracking/editing a watch)
// is the user actively engaging right now and should always notify.
const IS_MANUAL = process.env.TRIGGER_EVENT !== "schedule";

// LOOP=1: keep running and poll the Worker every few seconds for accounts
// that requested a scrape (Scrape Prices / new watch) or are due by their
// interval. Used by `npm run demo` against the local Worker.
const LOOP = process.env.LOOP === "1";
const POLL_SECONDS = Number(process.env.POLL_SECONDS || 5);

// "Ariana Grande - The Eternal Sunshine Tour" → "ariana-grande"
function slugify(s) {
  return s.toLowerCase().replace(/[^a-z0-9\s]/g, "").trim().replace(/\s+/g, "-");
}

function toPerformerSlug(name) {
  return slugify(name.split(/\s*[-–:]\s*/)[0]);
}

// Event titles often carry openers or tour names ("Olivia Rodrigo with
// Devon Again", "X (18+)", "X featuring Y"); ticketdata's performer page is
// just the headliner.
function headlinerSlug(name) {
  const base = name
    .replace(/\(.*?\)/g, " ")
    .split(/\s+(?:with|w\/|feat\.?|featuring|ft\.?|special guests?|presents)\s+/i)[0]
    .split(/\s*[-–:|]\s*/)[0];
  return slugify(base);
}

async function scrapeFromPerformerPage(page, watch) {
  const slugVariants = [
    ...(watch.performer ? [slugify(watch.performer)] : []),
    headlinerSlug(watch.name),
    toPerformerSlug(watch.name),
    watch.name.toLowerCase().replace(/[^a-z0-9\s]/g, "").replace(/\s+/g, "-").slice(0, 60),
  ];

  for (const slug of [...new Set(slugVariants.filter(Boolean))]) {
    const url = `https://www.ticketdata.com/performer/${slug}`;
    console.log(`  Trying: ${url}`);
    try {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 25000 });
      // Move on as soon as event rows render (usually ~1s) instead of a
      // fixed 4s sleep; give up after 8s (challenge page / no events).
      await page.waitForSelector('a[href*="/events/"]', { timeout: 8000 }).catch(() => {});
      await page.waitForTimeout(500); // let prices fill in

      // Extract all event rows with href, date text, and price
      const rows = await page.evaluate(() => {
        return Array.from(document.querySelectorAll('a[href*="/events/"]'))
          .map((a) => {
            const row = a.closest("tr") || a.closest("[class*='row']") || a.parentElement;
            const text = row ? row.innerText : a.innerText;
            const priceMatch = text.match(/\$([\d,]+)/);
            return {
              href: a.href,
              text: text.trim(),
              price: priceMatch ? parseFloat(priceMatch[1].replace(/,/g, "")) : null,
            };
          })
          .filter((r) => /\/events\/\d+/.test(r.href) && r.price !== null);
      });

      if (rows.length === 0) {
        console.log("  No priced events on performer page");
        continue;
      }

      console.log(`  Found ${rows.length} priced event rows`);

      // Match by date and/or venue
      const watchDate = new Date(watch.date);
      const mm = watchDate.getMonth() + 1;
      // Try both UTC day and local day since stored dates can be either
      const ddUTC = watchDate.getUTCDate();
      const ddLocal = watchDate.getDate();
      const yyyy = watchDate.getFullYear();
      const venuePart = watch.venue.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 10);
      const cityPart = watch.city.split(",")[0].toLowerCase().replace(/[^a-z]/g, "");

      let best = null;
      let bestScore = 0;
      for (const row of rows) {
        const t = row.text.toLowerCase();
        const tClean = t.replace(/[^a-z0-9/\s]/g, "");
        let score = 0;
        if (tClean.includes(`${mm}/${ddUTC}`) || tClean.includes(`${mm}/${ddLocal}`)) score += 3;
        if (t.includes(String(yyyy))) score += 1;
        if (venuePart && tClean.replace(/\s/g, "").includes(venuePart)) score += 3;
        if (cityPart && tClean.includes(cityPart)) score += 2;
        if (score > bestScore) { bestScore = score; best = row; }
      }

      // Needs at least the date or the venue to line up; otherwise this
      // page's prices are for some other show, not this one.
      if (bestScore < 3) {
        console.log(`  No row matches this show's date or venue (best score ${bestScore})`);
        continue;
      }
      const chosen = best;
      console.log(`  Best match (score ${bestScore}): ${chosen.href}`);
      console.log(`  Row text: ${chosen.text.slice(0, 120)}`);
      console.log(`  Price: $${chosen.price}`);
      return { price: chosen.price, url: chosen.href };
    } catch (err) {
      console.log(`  Error for "${slug}": ${err.message}`);
    }
  }
  return null;
}

async function postToWorker(token, price, failure, manual) {
  const body = { token, prices: price ? [price] : [], failures: failure ? [failure] : [], manual };
  try {
    const res = await fetch(`${WORKER_URL}/api/ingest`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...AUTH_HEADERS },
      body: JSON.stringify(body),
    });
    console.log("  Worker response:", JSON.stringify(await res.json()));
  } catch (err) {
    // Posting is best-effort per event — a network blip here shouldn't
    // abandon the rest of the run or lose results already scraped.
    console.error("  Failed to post to worker:", err.message);
  }
}

// Connectivity check: load one performer page and report whether it
// rendered or got stuck on Cloudflare's bot check. Doesn't touch the Worker,
// so it works even when no account has tracked events.
async function probe(performer) {
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    viewport: { width: 1280, height: 800 },
  });
  const page = await context.newPage();
  const url = `https://www.ticketdata.com/performer/${performer}`;
  const resp = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForTimeout(10000);
  const title = await page.title();
  const links = await page.evaluate(() => document.querySelectorAll('a[href*="/events/"]').length);
  console.log(`PROBE ${url}\n  initial status: ${resp?.status()}\n  title: ${title}\n  event links: ${links}`);
  await page.screenshot({ path: "debug-probe.png" }).catch(() => {});
  await browser.close();
  if (links === 0) {
    console.error("PROBE RESULT: BLOCKED (no event rows rendered — likely Cloudflare challenge)");
    process.exit(1);
  }
  console.log("PROBE RESULT: OK");
}

async function main() {
  if (process.env.PROBE_PERFORMER) return probe(process.env.PROBE_PERFORMER);
  console.log("Fetching watches from", WORKER_URL);
  const watchesRes = await fetch(`${WORKER_URL}/api/scraper/watches`, { headers: AUTH_HEADERS });
  if (!watchesRes.ok) {
    console.error(`Failed to fetch watches: ${watchesRes.status}`);
    process.exit(1);
  }
  const { watches } = await watchesRes.json();

  if (!watches || watches.length === 0) {
    console.log("No watches configured across any account — nothing to scrape");
    return;
  }
  console.log(`Found ${watches.length} watched event(s) across all accounts`);

  const now = new Date();
  const upcomingWatches = watches.filter((w) => {
    if (new Date(w.date) < now) {
      console.log(`Skipping ${w.slug} (account ${w.token}) — already passed`);
      return false;
    }
    // On the cron schedule, only scrape accounts that are actually due —
    // each account has its own configured interval. Manual triggers
    // (button click, or auto-triggered by tracking/editing a watch)
    // bypass this and always scrape everything, same as before.
    if (!IS_MANUAL && !w.dueForScrape) {
      console.log(`Skipping ${w.slug} (account ${w.token}) — not due yet`);
      return false;
    }
    return true;
  });

  await scrapeWatches(upcomingWatches, IS_MANUAL);
}

// Scrapes ticketdata.com for each watch and posts results to the Worker.
async function scrapeWatches(upcomingWatches, manual) {
  const browser = await chromium.launch({ headless: true });

  let succeeded = 0;
  let failed = 0;
  const MAX_ATTEMPTS = 3;
  const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

  for (let i = 0; i < upcomingWatches.length; i++) {
    const watch = upcomingWatches[i];
    console.log(`\nProcessing: ${watch.name}`);

    let found = null;
    let lastErr = null;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      if (attempt > 1) {
        const backoffMs = 5000 * (attempt - 1);
        console.log(`  Retry ${attempt}/${MAX_ATTEMPTS} in ${backoffMs / 1000}s (likely a Cloudflare bot check)...`);
        await new Promise((r) => setTimeout(r, backoffMs));
      }
      // Fresh, isolated browser context per attempt (not just a fresh page).
      // ticketdata.com's Cloudflare protection lets the first page visited in
      // a session through cleanly but challenges follow-up pages hit
      // back-to-back in the same session — a new context resets that state.
      const context = await browser.newContext({ userAgent: UA, viewport: { width: 1280, height: 800 } });
      const page = await context.newPage();
      try {
        found = await scrapeFromPerformerPage(page, watch);
        lastErr = null;
        if (found) {
          await context.close();
          break;
        }
        if (attempt === MAX_ATTEMPTS) {
          console.log("  No price found after retries — saving debug screenshot");
          await page.screenshot({ path: `debug-${watch.slug}.png` }).catch(() => {});
        }
      } catch (err) {
        lastErr = err;
        console.error(`  Error (attempt ${attempt}/${MAX_ATTEMPTS}): ${err.message}`);
        if (attempt === MAX_ATTEMPTS) {
          await page.screenshot({ path: `debug-${watch.slug}-error.png` }).catch(() => {});
        }
      }
      await context.close();
    }

    if (found) {
      succeeded++;
      await postToWorker(watch.token, {
        timestamp: Date.now(),
        source: "get-in",
        matchSlug: watch.slug,
        minPrice: found.price,
        maxPrice: found.price,
        currency: "USD",
        url: found.url,
      }, null, manual);
    } else {
      failed++;
      if (lastErr) console.error(`  Giving up on ${watch.slug}: ${lastErr.message}`);
      await postToWorker(watch.token, null, { matchSlug: watch.slug, reason: lastErr ? "error" : "no-price" }, manual);
    }

    // A real gap before the next performer page, on top of the fresh
    // context — back-to-back visits with no pause still read as automated.
    if (i < upcomingWatches.length - 1) {
      console.log("  Waiting 10s before next event...");
      await new Promise((r) => setTimeout(r, 10000));
    }
  }

  await browser.close();
  console.log(`\nDone: ${succeeded} succeeded, ${failed} failed, out of ${upcomingWatches.length} event(s).`);
}

async function loop() {
  console.log(`Local scraper polling ${WORKER_URL} every ${POLL_SECONDS}s (Ctrl+C to stop)`);
  for (;;) {
    try {
      const res = await fetch(`${WORKER_URL}/api/scraper/watches`, { headers: AUTH_HEADERS });
      if (!res.ok) {
        console.error(`Worker said ${res.status} (is SCRAPER_SECRET the same in .dev.vars?)`);
      } else {
        const { watches = [] } = await res.json();
        const now = new Date();
        const upcoming = watches.filter((w) => new Date(w.date) >= now);
        const requested = upcoming.filter((w) => w.requested);
        const due = upcoming.filter((w) => !w.requested && w.dueForScrape);
        if (requested.length) {
          console.log(`\n▶ Scrape requested for ${requested.length} event(s)`);
          // Clear the request before scraping, not after: if the user changes
          // a max price mid-run, that sets a fresh request we pick up next.
          const tokens = [...new Set(requested.map((w) => w.token))];
          await fetch(`${WORKER_URL}/api/scraper/ack`, {
            method: "POST",
            headers: { "Content-Type": "application/json", ...AUTH_HEADERS },
            body: JSON.stringify({ tokens }),
          });
          await scrapeWatches(requested, true);
        } else if (due.length) {
          console.log(`\n▶ ${due.length} event(s) due by schedule`);
          await scrapeWatches(due, false);
        }
      }
    } catch (err) {
      console.error(`Poll failed (is the local site running?): ${err.message}`);
    }
    await new Promise((r) => setTimeout(r, POLL_SECONDS * 1000));
  }
}

(LOOP ? loop() : main()).catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
