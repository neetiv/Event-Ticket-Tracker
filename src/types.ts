export interface WatchedEvent {
  slug: string;
  name: string;
  date: string;
  venue: string;
  city: string;
  ticketmasterEventId?: string; // older watches, tracked from Ticketmaster search
  seatgeekId?: number;          // exact SeatGeek event; price lookups use it directly
  performer?: string;           // headliner (e.g. "Olivia Rodrigo"); the scraper builds ticketdata URLs from it
  ticketsWanted: number; // 0 = any quantity
  maxPrice: number;
  alertsEnabled: boolean;
  url: string;
}

export interface PriceSnapshot {
  timestamp: number;
  source: string;
  matchSlug: string;
  minPrice: number | null;
  maxPrice: number | null;
  currency: string;
  url: string;
  // What minPrice represents. Missing = the cheapest listing. "average" /
  // "median" = the source only shared that stat, shown and labeled as such.
  priceType?: "lowest" | "average" | "median";
}

export interface CityWatch {
  city: string;
  categories: string[];
  enabled: boolean;
}

export interface UserSettings {
  alertMethod: "email" | "ntfy";
  ntfyTopic: string;
  cityWatches?: CityWatch[];
  scrapeIntervalMinutes?: number;
  alertCooldownMinutes?: number;
  // Per-account opt-in for the ticketdata.com scraper (Resale Get-In).
  // Off by default: scraping runs a browser on the scraper's computer.
  scraperEnabled?: boolean;
}

export interface NtfyLogEntry {
  time: string; // MM/DD/YY HH:MM:SS
  slug: string;
  attempt: number;
  maxAttempts: number;
  httpStatus: number;
  success: boolean;
  reason?: string;
}

export interface Account {
  token: string; // 5-digit numeric, e.g. "48291"
  email: string;
  ntfyTopic: string;
  createdAt: string;
}

export interface Env {
  PRICE_DATA: KVNamespace;
  TICKETMASTER_API_KEY?: string; // unused on main (search is SeatGeek); see ticketmaster-search branch
  NTFY_TOPIC: string;
  NTFY_TOKEN?: string;
  GITHUB_PAT?: string;
  RESEND_API_KEY?: string;
  SCRAPER_SECRET?: string;
  SEATGEEK_CLIENT_ID?: string;
  // "true" when a ticketdata.com scraper is running against this Worker
  // (local demo: `npm run demo`). Turns on the Resale Get-In source.
  LOCAL_SCRAPER?: string;
  STUBHUB_CLIENT_ID?: string;     // shelved source, see src/sources/stubhub.ts
  STUBHUB_CLIENT_SECRET?: string;
  DRY_RUN: string;
}
