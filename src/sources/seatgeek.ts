import { WatchedEvent } from "../types";
import { resolveGeo } from "./ticketmaster";

// SeatGeek Platform API — free client_id from https://seatgeek.com/account/develop.
// Each event carries a `stats` block whose lowest_price is the cheapest
// listing currently on SeatGeek, which is what we track as its get-in price.
const BASE_URL = "https://api.seatgeek.com/2/events";

interface SeatGeekEvent {
  id: number;
  title: string;
  url: string;
  datetime_utc: string;
  venue?: { name?: string; city?: string };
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
export type SeatGeekResult =
  | { price: number; url: string; priceType: "lowest" | "average" | "median" }
  | { price: null; note: string; url?: string };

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

export async function fetchSeatGeekPrice(watch: WatchedEvent, clientId: string): Promise<SeatGeekResult> {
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
  const p = bestPrice(best);
  if (!p) {
    console.log(`SeatGeek matched event ${best.id} but no price; stats=${JSON.stringify(best.stats)}`);
    return {
      price: null,
      note: `Found the show on SeatGeek, but its API isn't sharing a price for it (stats sent: ${filledStats(best)})`,
      url: best.url,
    };
  }
  return { price: Math.round(p.value), url: best.url, priceType: p.type };
}

// ---------- Search filtering ----------
// Marks which Ticketmaster search results SeatGeek also lists, using one or
// two SeatGeek requests for the whole result set (not one per result), so the
// Explore tab can hide events we'd never be able to price.

interface SearchLike { eventId: string; date: string; venue: string; city: string }

function sameEvent(e: SeatGeekEvent, r: SearchLike): boolean {
  const t = new Date(r.date).getTime();
  if (isNaN(t)) return false;
  const hoursOff = Math.abs(new Date(e.datetime_utc + "Z").getTime() - t) / 3_600_000;
  if (hoursOff > 36) return false; // also absorbs date-only / local-vs-UTC dates
  const venue = norm(r.venue).slice(0, 10);
  const city = norm(r.city);
  return (!!venue && norm(e.venue?.name || "").includes(venue)) || (!!city && norm(e.venue?.city || "") === city);
}

export async function annotateSearchWithSeatGeek<T extends SearchLike>(
  results: T[],
  clientId: string,
  query: string,
  city?: string
): Promise<(T & { onSeatGeek?: boolean; seatgeekUrl?: string })[]> {
  const times = results.map((r) => new Date(r.date).getTime()).filter((t) => !isNaN(t));
  if (times.length === 0) return results;
  const day = 24 * 60 * 60 * 1000;
  const fmt = (t: number) => new Date(t).toISOString().slice(0, 19);
  const base: Record<string, string> = {
    "datetime_utc.gte": fmt(Math.min(...times) - 2 * day),
    "datetime_utc.lte": fmt(Math.max(...times) + 2 * day),
    per_page: "200",
  };
  const q = query.trim();
  if (q && q !== "events") base.q = q;
  if (city) {
    const geo = resolveGeo(city);
    if (geo.latlong) {
      const [lat, lon] = geo.latlong.split(",");
      Object.assign(base, { lat, lon, range: "50mi" });
    } else {
      base["venue.city"] = city;
    }
  }
  if (!base.q && !city) return results; // nothing to scope SeatGeek's search by

  let events: SeatGeekEvent[] = [];
  try {
    events = await search(base, clientId);
    if (events.length === 200) events = events.concat(await search({ ...base, page: "2" }, clientId));
  } catch (err) {
    // Don't hide anything if SeatGeek is down; just leave results unmarked.
    console.error(`SeatGeek search annotate failed: ${(err as Error).message}`);
    return results;
  }

  return results.map((r) => {
    const match = events.find((e) => sameEvent(e, r));
    return { ...r, onSeatGeek: !!match, seatgeekUrl: match?.url };
  });
}
