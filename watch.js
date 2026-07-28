#!/usr/bin/env node
/**
 * Taste Vault watcher — auto-curate a folder as screenshots land.
 *
 * Usage: node watch.js "C:\path\to\folder"
 *
 * Watches the folder; on a new image (debounced) runs `node ingest.js <folder>`,
 * which is idempotent (skips already-ingested sources). Logs to <folder>\.watch.log.
 * Started hidden at logon via watch-hidden.vbs + the TasteVaultWatcher scheduled task.
 */
const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");

const folder = process.argv[2];
if (!folder) {
  console.error('Usage: node watch.js "<folder>"');
  process.exit(1);
}
const ROOT = __dirname;
const INGEST = path.join(ROOT, "ingest.js");
const LOG = path.join(folder, ".watch.log");
const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);

const LOG_CAP = 512 * 1024; // rotate the log once it passes this size

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  try { fs.appendFileSync(LOG, line); } catch { /* log is best-effort */ }
  process.stdout.write(line);
}

function rotateLog() {
  try {
    if (fs.statSync(LOG).size > LOG_CAP) fs.renameSync(LOG, LOG + ".1"); // keep one previous
  } catch { /* no log yet, or rename raced — fine */ }
}

// A hidden, always-on process must never die silently — log then exit so the
// scheduled task / next logon can relaunch it.
process.on("uncaughtException", (e) => { log("FATAL uncaughtException: " + (e && e.stack || e)); process.exit(1); });
process.on("unhandledRejection", (e) => { log("FATAL unhandledRejection: " + e); process.exit(1); });

let busy = false;   // an ingest run is in flight
let pending = false; // events arrived while busy — rescan after
let timer = null;

function runIngest() {
  if (busy) { pending = true; return; }
  busy = true;
  log("ingest: scanning folder");
  const child = spawn(process.execPath, [INGEST, folder], { cwd: ROOT });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  child.on("close", (code) => {
    out.split(/\r?\n/).filter(Boolean).forEach((l) => log("  " + l));
    log(`ingest: done (exit ${code})`);
    busy = false;
    if (pending) { pending = false; schedule(0); }
  });
  child.on("error", (e) => { log("ingest: spawn error " + e.message); busy = false; });
}

function schedule(delay = 4000) {
  clearTimeout(timer);
  timer = setTimeout(runIngest, delay); // debounce: let a file finish copying
}

rotateLog();
log(`watching ${folder}`);
schedule(1000); // catch-up scan on startup (ingests anything added while off)

let watcher;
try {
  watcher = fs.watch(folder, (evt, name) => {
    // .watch.log and copied images live elsewhere / are non-images → no self-trigger loop
    if (name && IMAGE_EXTS.has(path.extname(name).toLowerCase())) {
      log(`event: ${evt} ${name}`);
      schedule();
    }
  });
} catch (e) {
  log("fs.watch failed to start: " + e.message);
  process.exit(1);
}
// Runtime errors (folder deleted/renamed, drive unmounted) fire asynchronously —
// unhandled they'd kill this hidden process silently.
watcher.on("error", (e) => { log("watch error: " + e.message); process.exit(1); });
