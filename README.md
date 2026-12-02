# Event Ticket Tracker

**Live dashboard:** https://event-ticket-tracker.neeti-tickets.workers.dev

Cloudflare Worker that tracks resale ticket prices (via the SeatGeek API), stores price history, and sends email or push alerts when prices drop below your target. Uses the SeatGeek API to search for and track events. Supports multiple independent users, each with their own isolated account.

## Features

- Multi-user: each account gets a short numeric token, its own tracked events/settings, and an auto-generated ntfy topic — no passwords
- Search and track any event listed on SeatGeek
- Monitors lowest resale prices via the SeatGeek API
- Price history charts per event
- Alerts by email (default) or ntfy.sh push notifications
- City-level watch for newly announced events
- Cron-triggered price checks, interval configurable from the dashboard

## Setup

### 1. Prerequisites
- [Node.js](https://nodejs.org/) (v18+)
- Free [Cloudflare account](https://dash.cloudflare.com/sign-up)
- Free [SeatGeek Client ID](https://seatgeek.com/account/develop)
- Free [Resend API key](https://resend.com/) (for account-recovery emails)
- [ntfy app](https://ntfy.sh/) on your phone(s)

### 2. Install dependencies
```bash
npm install
```

### 3. Create a KV namespace
```bash
npx wrangler kv namespace create PRICE_DATA
```
Copy the `id` from the output into `wrangler.toml`.

### 4. Set secrets
```bash
npx wrangler secret put RESEND_API_KEY    # sends account-recovery emails
npx wrangler secret put NTFY_TOKEN        # optional, for protected ntfy topics
npx wrangler secret put SEATGEEK_CLIENT_ID     # required: event search + prices (Client ID only)
```
Each price source is skipped if its credentials aren't set.
Pushes to `main` deploy automatically via GitHub Actions; add a `CLOUDFLARE_API_TOKEN` repository secret (Cloudflare "Edit Cloudflare Workers" token template) for that to work.

### 5. Deploy
```bash
npm run deploy
```

## Usage

Visit the live URL and enter your email to create an account — no password, just a short numeric account number and a link (`/u/{token}`). Bookmark the link, or return to the bare domain and a cookie will remember you on that browser. Lost your link? Use **Recover Access** to get it re-emailed.

Once in, use the **Explore Events** tab to search for events on SeatGeek. Click **Track** to start monitoring a specific event — set your max price and the number of tickets you need. Each account gets its own auto-generated ntfy topic (shown under Settings → Your Account) — subscribe to it in the ntfy app to get alerts.

You'll get an alert when any tracked source drops to or below your target price.

### Prices

Prices come from the SeatGeek API, checked by the Worker's cron at each account's interval (Alerts & Settings → Price Check Interval). Tracking an event or clicking **Scrape Prices** checks right away. Each price card shows when it was last checked, or why there's no price (e.g. no matching show, API key not set).

## API

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/` | — | Landing page, or redirect to your account if cookied |
| `POST` | `/api/signup` | — | Create (or look up) an account by email |
| `POST` | `/api/recover` | — | Email the account link to an existing account |
| `GET` | `/u/:token` | — | Dashboard for a specific account |
| `GET` | `/api/watches` | cookie | List tracked events |
| `POST` | `/api/watches` | cookie | Add or update a tracked event |
| `DELETE` | `/api/watches/:slug` | cookie | Remove a tracked event |
| `GET` | `/api/prices/:slug` | cookie | Price history for an event |
| `GET` | `/api/settings` | cookie | Get alert settings |
| `POST` | `/api/settings` | cookie | Save alert settings |
| `POST` | `/api/scrape` | cookie | Check SeatGeek now for all tracked events; returns results |
| `GET` | `/api/sources/:slug` | cookie | Latest prices, history and last-check status for one event |
| `GET` | `/api/status` | — | Health check |

## Local development
```bash
npm run dev
```
Opens `http://localhost:8787`.

## Architecture
- **Runtime:** Cloudflare Workers (TypeScript)
- **Storage:** Cloudflare KV — every key is scoped under a `u:{token}:` prefix per account (price history, watched events, settings); a small set of `account:*`/`email:*` keys map tokens to accounts
- **Accounts:** short numeric token issued at signup, session kept via an HTTP-only cookie; email-based recovery via Resend; per-IP rate limiting on signup/recovery/account-lookup
- **Search & prices:** SeatGeek API. Search, city new-event alerts, and prices (polled from the Worker cron at each account's interval). Watches store the SeatGeek event id, so price checks hit that exact event. The previous Ticketmaster Discovery search lives on the `ticketmaster-search` branch. (A per-user local scraper for ticketdata.com is in development on the `scraper-app` branch.)
- **Alerts:** email via Resend (default, to the account's address) or ntfy.sh push notifications (one auto-generated topic per account)
- **Dashboard:** Server-rendered HTML + Chart.js, no separate static hosting needed
