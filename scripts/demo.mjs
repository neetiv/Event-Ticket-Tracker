// Local demo: runs the site on http://localhost:8787 plus the ticketdata.com
// scraper on this computer, kept awake while it runs. Nothing is deployed;
// data lives in a local copy of KV (.wrangler/), not the live site's.
//
//   npm run demo        (Ctrl+C stops both)
import { spawn } from "node:child_process";
import { existsSync, readFileSync, copyFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PORT = 8787;
const URL_ = `http://localhost:${PORT}`;

function fail(msg) {
  console.error(`\n✖ ${msg}\n`);
  process.exit(1);
}

// ---- preflight ----
const varsPath = join(ROOT, ".dev.vars");
if (!existsSync(varsPath)) {
  copyFileSync(join(ROOT, ".dev.vars.example"), varsPath);
  fail("Created .dev.vars from the example. Paste your SeatGeek Client ID into it, then run npm run demo again.");
}
const vars = Object.fromEntries(
  readFileSync(varsPath, "utf8").split("\n")
    .map((l) => l.trim()).filter((l) => l && !l.startsWith("#") && l.includes("="))
    .map((l) => { const i = l.indexOf("="); return [l.slice(0, i).trim(), l.slice(i + 1).trim().replace(/^"|"$/g, "")]; }),
);
if (!vars.SCRAPER_SECRET) fail("SCRAPER_SECRET is missing from .dev.vars.");
if (vars.LOCAL_SCRAPER !== "true") fail("Set LOCAL_SCRAPER=true in .dev.vars.");
if (!vars.SEATGEEK_CLIENT_ID || vars.SEATGEEK_CLIENT_ID.startsWith("PASTE")) {
  console.warn("⚠ SEATGEEK_CLIENT_ID isn't set in .dev.vars, so SeatGeek search and prices won't work locally.");
}
if (!existsSync(join(ROOT, "node_modules", "wrangler"))) fail("Run npm install first.");
if (!existsSync(join(ROOT, "scraper", "node_modules", "playwright"))) {
  fail("Run: cd scraper && npm install && npx playwright install chromium");
}

// ---- run ----
const children = [];
function run(name, cmd, args, opts = {}) {
  const child = spawn(cmd, args, { cwd: ROOT, ...opts, stdio: ["ignore", "pipe", "pipe"] });
  const tag = `[${name}] `;
  for (const stream of [child.stdout, child.stderr]) {
    let buf = "";
    stream.on("data", (d) => {
      buf += d;
      const lines = buf.split("\n");
      buf = lines.pop();
      for (const l of lines) console.log(tag + l);
    });
  }
  child.on("exit", (code) => {
    if (!stopping) { console.log(`${tag}exited (${code}); stopping demo.`); stop(); }
  });
  children.push(child);
  return child;
}

let stopping = false;
function stop() {
  if (stopping) return;
  stopping = true;
  for (const c of children) if (c.exitCode === null) c.kill("SIGINT");
  setTimeout(() => process.exit(0), 1500);
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

// Keep the Mac awake for as long as this script runs (macOS only).
if (process.platform === "darwin") {
  spawn("caffeinate", ["-i", "-w", String(process.pid)], { stdio: "ignore", detached: true }).unref();
}

console.log("Starting local site...");
run("site", "npx", ["wrangler", "dev", "--port", String(PORT)]);

async function waitForSite() {
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(`${URL_}/api/status`)).ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 1000));
  }
  fail("Local site didn't start within 60s.");
}

await waitForSite();
run("scraper", "node", ["scrape.mjs"], {
  cwd: join(ROOT, "scraper"),
  env: { ...process.env, LOOP: "1", WORKER_URL: URL_, SCRAPER_SECRET: vars.SCRAPER_SECRET },
});
console.log(`\n✔ Demo running: open ${URL_}`);
console.log("  Turn on the scraper in Alerts & Settings, then track an event. Ctrl+C to stop.\n");
