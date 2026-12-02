import { WatchedEvent } from "../types";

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
  stats?: { lowest_price?: number | null };
}

function norm(s: string): string {
  return (s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

// "Ariana Grande - The Eternal Sunshine Tour" → "Ariana Grande"
function performerQuery(name: string): string {
  return name.split(/\s*[-–:|]\s*/)[0].trim();
}

export async function fetchSeatGeekPrice(
  watch: WatchedEvent,
  clientId: string
): Promise<{ price: number; url: string } | null> {
  const eventTime = new Date(watch.date).getTime();
  if (isNaN(eventTime)) throw new Error("event has no valid date");
  // ±36h window absorbs UTC-vs-local date mismatches in stored event dates.
  const windowMs = 36 * 60 * 60 * 1000;
  const fmt = (t: number) => new Date(t).toISOString().slice(0, 19);

  const params = new URLSearchParams({
    client_id: clientId,
    q: performerQuery(watch.name),
    "datetime_utc.gte": fmt(eventTime - windowMs),
    "datetime_utc.lte": fmt(eventTime + windowMs),
    per_page: "25",
  });

  const res = await fetch(`${BASE_URL}?${params}`, {
    headers: { "User-Agent": "Event-Ticket-Tracker/1.0" },
  });
  if (!res.ok) {
    const body = (await res.text().catch(() => "")).slice(0, 200);
    console.error(`SeatGeek error ${res.status}: ${body}`);
    throw new Error(`SeatGeek error ${res.status}${res.status === 401 || res.status === 403 ? " (check SEATGEEK_CLIENT_ID)" : ""}`);
  }
  const data = (await res.json()) as { events?: SeatGeekEvent[] };
  const events = data.events || [];

  const venue = norm(watch.venue).slice(0, 10);
  const city = norm(watch.city.split(",")[0]);

  // Same idea as the ticketdata matcher: score by venue, city and how close
  // the start time is, and require at least a venue or city hit so a same-day
  // show elsewhere on the tour isn't mistaken for this one.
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

  const price = best?.stats?.lowest_price;
  if (!best || price == null) return null;
  return { price, url: best.url };
}
