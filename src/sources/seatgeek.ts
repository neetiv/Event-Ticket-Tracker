import { WatchedEvent } from "../types";
import { resolveGeo } from "../geo";

// SeatGeek Platform API — free client_id from https://seatgeek.com/account/develop.
// Each event carries a `stats` block whose lowest_price is the cheapest
// listing currently on SeatGeek, which is what we track as its get-in price.
const BASE_URL = "https://api.seatgeek.com/2/events";

interface SeatGeekEvent {
  id: number;
  title: string;
  url: string;
  datetime_utc: string;
  type?: string;
  description?: string;
  venue?: { name?: string; city?: string; state?: string };
  performers?: { name?: string; image?: string | null; images?: Record<string, string>; genres?: { name?: string }[] }[];
  taxonomies?: { name?: string }[];
  stats?: {
    lowest_price?: number | null;
    lowest_sg_base_price?: number | null;
    lowest_price_good_deals?: number | null;
    listing_count?: number | null;
    average_price?: number | null;
    median_price?: number | null;
  };
}

// found → a price; otherwise a human-readable reason shown on the card.
// performer: the show's headliner, when SeatGeek found it; used to fill in
// watches that were tracked without one (the scraper builds URLs from it).
export type SeatGeekResult =
  | { price: number; url: string; priceType: "lowest" | "average" | "median"; performer?: string }
  | { price: null; note: string; url?: string; performer?: string };

function norm(s: string): string {
  return (s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

// "Olivia Rodrigo: The Unraveled Tour" → "Olivia Rodrigo"
function performerQuery(name: string): string {
  return name.split(/\s*[-–:|]\s*/)[0].trim();
}

function slugify(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

// SeatGeek doesn't always fill lowest_price for regular API keys. Try the
// other "cheapest" fields, then fall back to average / median, labeled as
// such. (An average under target still means the cheapest is under target,
// so alerts stay correct; they just fire later.)
function bestPrice(e: SeatGeekEvent): { value: number; type: "lowest" | "average" | "median" } | null {
  const st = e.stats || {};
  const ok = (v: unknown): v is number => typeof v === "number" && v > 0;
  for (const v of [st.lowest_price, st.lowest_sg_base_price, st.lowest_price_good_deals]) {
    if (ok(v)) return { value: v, type: "lowest" };
  }
  if (ok(st.average_price)) return { value: st.average_price, type: "average" };
  if (ok(st.median_price)) return { value: st.median_price, type: "median" };
  return null;
}

// Which stats fields SeatGeek actually filled in, for the "no price" note.
function filledStats(e: SeatGeekEvent): string {
  const st = (e.stats || {}) as Record<string, unknown>;
  const filled = Object.keys(st).filter((k) => st[k] !== null && st[k] !== undefined && st[k] !== 0);
  return filled.length ? filled.join(", ") : "none";
}

async function search(params: Record<string, string>, clientId: string): Promise<SeatGeekEvent[]> {
  const qs = new URLSearchParams({ client_id: clientId, per_page: "50", ...params });
  const res = await fetch(`${BASE_URL}?${qs}`, { headers: { "User-Agent": "Event-Ticket-Tracker/1.0" } });
  if (!res.ok) {
    const body = (await res.text().catch(() => "")).slice(0, 200);
    console.error(`SeatGeek error ${res.status}: ${body}`);
    throw new Error(`SeatGeek error ${res.status}${res.status === 401 || res.status === 403 ? " (check SEATGEEK_CLIENT_ID)" : ""}`);
  }
  const data = (await res.json()) as { events?: SeatGeekEvent[] };
  return data.events || [];
}

async function priceResult(e: SeatGeekEvent): Promise<SeatGeekResult> {
  const p = bestPrice(e);
  const performer = e.performers?.[0]?.name || undefined;
  if (!p) {
    console.log(`SeatGeek event ${e.id} has no price; stats=${JSON.stringify(e.stats)}`);
    return {
      price: null,
      note: `Found the show on SeatGeek, but its API isn't sharing a price for it (stats sent: ${filledStats(e)})`,
      url: e.url,
      performer,
    };
  }
  return { price: Math.round(p.value), url: e.url, priceType: p.type, performer };
}

export async function fetchSeatGeekPrice(watch: WatchedEvent, clientId: string): Promise<SeatGeekResult> {
  // Tracked from SeatGeek search: we know the exact event, no matching needed.
  if (watch.seatgeekId) {
    const res = await fetch(`${BASE_URL}/${watch.seatgeekId}?client_id=${encodeURIComponent(clientId)}`, {
      headers: { "User-Agent": "Event-Ticket-Tracker/1.0" },
    });
    if (res.status === 404) return { price: null, note: "This event is no longer listed on SeatGeek" };
    if (!res.ok) {
      console.error(`SeatGeek error ${res.status}: ${(await res.text().catch(() => "")).slice(0, 200)}`);
      throw new Error(`SeatGeek error ${res.status}${res.status === 401 || res.status === 403 ? " (check SEATGEEK_CLIENT_ID)" : ""}`);
    }
    return priceResult((await res.json()) as SeatGeekEvent);
  }

  // Older watches (tracked from Ticketmaster search): find it by performer,
  // date and venue.
  const eventTime = new Date(watch.date).getTime();
  if (isNaN(eventTime)) throw new Error("event has no valid date");
  // ±36h window absorbs UTC-vs-local date mismatches in stored event dates.
  const windowMs = 36 * 60 * 60 * 1000;
  const fmt = (t: number) => new Date(t).toISOString().slice(0, 19);
  const when = { "datetime_utc.gte": fmt(eventTime - windowMs), "datetime_utc.lte": fmt(eventTime + windowMs) };
  const performer = performerQuery(watch.name);

  // Ask for priced events first (lowest_price.gt=0) so a priced listing of
  // the show wins over a duplicate with empty stats; exact performer slug
  // before free-text q. Then the same without the price filter, so we can
  // still tell "show not found" from "found but no price".
  const slug = slugify(performer);
  let events = await search({ "performers.slug": slug, "lowest_price.gt": "0", ...when }, clientId);
  if (events.length === 0) events = await search({ q: performer, "lowest_price.gt": "0", ...when }, clientId);
  if (events.length === 0) events = await search({ "performers.slug": slug, ...when }, clientId);
  if (events.length === 0) events = await search({ q: performer, ...when }, clientId);
  if (events.length === 0) {
    return { price: null, note: `SeatGeek has no "${performer}" events near this date` };
  }

  const venue = norm(watch.venue).slice(0, 10);
  const city = norm(watch.city.split(",")[0]);

  // Score by venue, city and how close the start time is; require a venue or
  // city hit so a same-week show elsewhere on the tour isn't mistaken for it.
  let best: SeatGeekEvent | null = null;
  let bestScore = 0;
  for (const e of events) {
    let score = 0;
    if (venue && norm(e.venue?.name || "").includes(venue)) score += 3;
    if (city && norm(e.venue?.city || "") === city) score += 2;
    if (score === 0) continue;
    const hoursOff = Math.abs(new Date(e.datetime_utc + "Z").getTime() - eventTime) / 3_600_000;
    if (hoursOff <= 12) score += 2;
    if (score > bestScore) { bestScore = score; best = e; }
  }

  if (!best) {
    const seen = events.slice(0, 2).map((e) => `${e.venue?.name || "?"}, ${e.venue?.city || "?"}`).join("; ");
    return { price: null, note: `SeatGeek has ${events.length} show(s) near this date, none at this venue (saw: ${seen})` };
  }
  return priceResult(best);
}

// ---------- Event search (Explore tab, city alerts) ----------

export interface SearchResult {
  name: string;
  eventId: string; // SeatGeek event id, as a string
  seatgeekId: number;
  performer: string | null; // headliner, without openers ("with Devon Again")
  date: string;
  venue: string;
  city: string;
  state: string;
  url: string;
  minPrice: number | null;
  maxPrice: number | null;
  imageUrl: string | null;
  genre: string | null;
  segment: string | null;
  info: string | null;
}

// Dashboard category → SeatGeek taxonomy.
const CATEGORY_TAXONOMY: Record<string, string> = {
  Music: "concert",
  Sports: "sports",
  "Arts & Theatre": "theater",
  Comedy: "comedy",
};
const TAXONOMY_LABEL: Record<string, string> = {
  concert: "Music", sports: "Sports", theater: "Arts & Theatre", comedy: "Comedy",
};

export async function searchSeatGeekEvents(
  query: string,
  clientId: string,
  city?: string,
  category?: string
): Promise<SearchResult[]> {
  const params: Record<string, string> = {
    per_page: "40",
    sort: "datetime_utc.asc",
    "datetime_utc.gte": new Date().toISOString().slice(0, 19),
  };
  const q = query.trim();
  if (q && q !== "events") params.q = q;
  if (city) {
    const geo = resolveGeo(city);
    if (geo.latlong) {
      const [lat, lon] = geo.latlong.split(",");
      Object.assign(params, { lat, lon, range: "50mi" });
    } else {
      params["venue.city"] = city;
    }
  }
  if (category && category !== "all" && CATEGORY_TAXONOMY[category]) {
    params["taxonomies.name"] = CATEGORY_TAXONOMY[category];
  }

  const events = await search(params, clientId);
  return events
    .filter((e) => !/\bparking\b/i.test(e.title || ""))
    .map((e) => {
      const perf = e.performers?.[0];
      const st = e.stats || {};
      const tax = e.taxonomies?.[0]?.name || "";
      const low = [st.lowest_price, st.lowest_sg_base_price].find((v) => typeof v === "number" && v > 0) ?? null;
      return {
        name: e.title,
        eventId: String(e.id),
        seatgeekId: e.id,
        performer: perf?.name || null,
        date: e.datetime_utc ? e.datetime_utc + "Z" : "",
        venue: e.venue?.name || "Unknown",
        city: e.venue?.city || "",
        state: e.venue?.state || "",
        url: e.url,
        minPrice: low,
        maxPrice: null,
        imageUrl: perf?.images?.huge || perf?.image || null,
        genre: perf?.genres?.[0]?.name || null,
        segment: TAXONOMY_LABEL[tax] || (tax ? tax.charAt(0).toUpperCase() + tax.slice(1) : null),
        info: e.description || null,
      };
    });
}
