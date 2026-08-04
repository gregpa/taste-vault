#!/usr/bin/env node
/**
 * Taste Vault ingest — screenshot(s) or a folder in, vocabulary out.
 *
 * Usage:
 *   node ingest.js "C:\path\to\screenshot.png" [more paths...]
 *   node ingest.js "C:\path\to\folder"            # ingest every NEW image in the folder
 *   node ingest.js "C:\path\to\folder" --dry-run  # list what would be ingested; no claude, no writes
 *
 * For each new image:
 *   1. Copies it into ./images/<slug>.<ext>   (real extension preserved)
 *   2. Spawns `claude -p` (vision) to extract title/family/vocabulary/note
 *      and assign an existing collection OR propose a new one
 *   3. Merges the result into data/gallery.json (written atomically after each file)
 *
 * Safe for an unattended watcher:
 *   - Idempotent: each entry records its `source` filename; an already-ingested source
 *     is skipped BEFORE any claude call (no duplicate entries, no wasted vision spend).
 *   - Failures are capped: a source that fails extraction/copy is recorded in
 *     data/.ingest-failed.json and retried at most MAX_ATTEMPTS times, then skipped —
 *     so a poison file can't re-spend a vision call forever.
 *   - A single-writer lock (data/.ingest.lock) prevents a concurrent run from
 *     clobbering entries (last-writer-wins) while the watcher is mid-batch.
 */
const { execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const ROOT = __dirname;
const DATA_PATH = path.join(ROOT, "data", "gallery.json");
const FAILED_PATH = path.join(ROOT, "data", ".ingest-failed.json");
const DELETED_PATH = path.join(ROOT, "data", ".deleted-sources.json"); // sources deleted in the UI — never re-ingest
const LOCK = path.join(ROOT, "data", ".ingest.lock");
const IMAGES_DIR = path.join(ROOT, "images");
const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const MAX_ATTEMPTS = 2;         // give up on a source after this many failed extractions
const LOCK_STALE_MS = 10 * 60 * 1000;

const rawArgs = process.argv.slice(2);
const DRY = rawArgs.includes("--dry-run");
const inputs = rawArgs.filter((a) => !a.startsWith("--"));
if (inputs.length === 0) {
  console.error('Usage: node ingest.js "<screenshot|folder>" [more...] [--dry-run]');
  process.exit(1);
}

// Expand any folder argument into its image files; keep explicit files as-is.
function expand(p) {
  let st;
  try { st = fs.statSync(p); } catch { console.error(`✗ Not found: ${p}`); return []; }
  if (st.isDirectory()) {
    return fs.readdirSync(p)
      .filter((f) => IMAGE_EXTS.has(path.extname(f).toLowerCase()))
      .sort()
      .map((f) => path.join(p, f));
  }
  return [p];
}
const files = inputs.flatMap(expand);

function loadJSON(p, fallback) {
  try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return fallback; }
}
function slugify(s) {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "entry";
}

// --- single-writer lock (dir mkdir is atomic; reclaim if a crashed run left it stale) ---
function acquireLock() {
  try { fs.mkdirSync(LOCK); return true; }
  catch {
    try {
      if (Date.now() - fs.statSync(LOCK).mtimeMs > LOCK_STALE_MS) {
        fs.rmSync(LOCK, { recursive: true, force: true });
        fs.mkdirSync(LOCK);
        return true;
      }
    } catch { /* lost the race or vanished — treat as held */ }
    return false;
  }
}
function releaseLock() { try { fs.rmSync(LOCK, { recursive: true, force: true }); } catch {} }

function saveFailed(failed) {
  try { fs.writeFileSync(FAILED_PATH, JSON.stringify(failed, null, 2)); } catch {}
}
// Atomic gallery write: tmp file then rename, so an interrupted write can't corrupt the DB.
function saveGallery(gallery) {
  const tmp = DATA_PATH + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(gallery, null, 2));
  fs.renameSync(tmp, DATA_PATH);
}

function extract(imagePath, collectionsSummary) {
  const prompt = `Read the image at this exact path: ${imagePath}

You are an expert UI designer cataloging a personal taste gallery. Analyze this website screenshot and return ONLY a JSON object (no markdown fences, no commentary) with this shape:
{
  "title": "short site/brand name visible or descriptive name",
  "family": "aesthetic family, e.g. 'warm editorial x print DNA'",
  "vocabulary": ["5-8 objective design-vocabulary terms an expert would use: texture treatments, type moves, color logic, layout devices, marginalia"],
  "note": "one sentence: the single most stealable idea in this design",
  "imageRecipe": "an image-generation prompt that would recreate this design's hero/background image STYLE with the subject swapped out: describe treatment, texture, palette, lighting, composition and negative space precisely, and write the subject as a bracketed slot like [SUBJECT: original subject here]. If the design has no meaningful hero image, use null.",
  "heroUsage": "one sentence describing exactly how the hero image sits in THIS layout - full-bleed vs isolated-on-white vs split-panel vs dimmed-behind-UI, which zones stay empty for text, where nav/CTAs overlap. Null if no hero image.",
  "collection": "<one of: ${collectionsSummary} | or 'NEW'>",
  "newCollection": { "id": "kebab-id", "name": "Name", "description": "...", "deployFor": "...", "vocabulary": ["..."], "risk": "one bold move suggestion", "accent": "#hex", "imageStyle": "generalized [SUBJECT] image-style template for this collection" }
}
Rules: vocabulary must be objective and promptable (usable in a design brief), not opinions. The imageRecipe must be usable directly in an image generator (Higgsfield gpt_image_2) - style locked, subject swappable. Write it as a full-bleed hero-background composition (camera inside the scene, edges bleeding off-frame, explicit negative space for a headline) - never an isolated 3D asset, sticker, or turntable product render. If color IS the style, use a "STRICT palette:" clause listing allowed colors and explicit exclusions. Only use "NEW" + newCollection if the screenshot genuinely fits none of the existing collections. Return raw JSON only.`;

  const out = execFileSync("claude", ["-p", prompt, "--output-format", "text"], {
    encoding: "utf8",
    timeout: 180000,
    windowsHide: true,
  });
  const jsonMatch = out.match(/\{[\s\S]*\}/);
  if (!jsonMatch) throw new Error("No JSON in claude output:\n" + out.slice(0, 500));
  return JSON.parse(jsonMatch[0]);
}

// Resolve an entry's collection id, seeding a NEW collection when the model proposes one.
function resolveCollection(gallery, result) {
  let collectionId = result.collection;
  if (collectionId === "NEW" && result.newCollection) {
    const nc = result.newCollection;
    nc.id = slugify(nc.id || nc.name); // model-sourced id → safe kebab, like entry ids
    if (!gallery.collections.some((c) => c.id === nc.id)) {
      gallery.collections.push(nc);
      console.log(`  + New collection seeded: ${nc.name}`);
    }
    return nc.id;
  }
  if (!gallery.collections.some((c) => c.id === collectionId)) {
    if (gallery.collections.length === 0) {
      gallery.collections.push({
        id: "unsorted", name: "Unsorted",
        description: "Entries awaiting a real collection.",
        deployFor: "", vocabulary: [], risk: "", accent: "#C15F3C", imageStyle: "",
      });
      console.warn(`  ! Empty vault — seeded an "unsorted" collection`);
      return "unsorted";
    }
    console.warn(`  ! Unknown collection "${collectionId}" — filing under first collection`);
    return gallery.collections[0].id;
  }
  return collectionId;
}

// --- plan: what's left to ingest (skip already-done and give-up files) ---
const planGallery = loadJSON(DATA_PATH, null);
if (!planGallery) { console.error(`✗ Cannot read ${DATA_PATH}`); process.exit(1); }
let failed = loadJSON(FAILED_PATH, {});
const deletedSet = new Set(loadJSON(DELETED_PATH, []));
const done = new Set(planGallery.entries.map((e) => e.source).filter(Boolean));
const isGivenUp = (base) => (failed[base] || 0) >= MAX_ATTEMPTS;
const todo = files.filter((src) => { const b = path.basename(src); return !done.has(b) && !isGivenUp(b) && !deletedSet.has(b); });
const skipped = files.length - todo.length;

if (DRY) {
  console.log(`DRY RUN — ${files.length} image(s) found, ${skipped} already ingested/skipped, ${todo.length} to ingest:`);
  todo.forEach((f) => console.log(`  + ${path.basename(f)}`));
  process.exit(0);
}

if (files.length && !todo.length) { console.log("Nothing new to ingest."); process.exit(0); }

// --- real run: hold the single-writer lock for the whole batch ---
if (!acquireLock()) { console.log("Another ingest run holds the lock — skipping this run."); process.exit(0); }

let added = 0;
try {
  const gallery = loadJSON(DATA_PATH, null); // authoritative read under the lock
  if (!gallery) throw new Error(`Cannot read ${DATA_PATH}`);
  failed = loadJSON(FAILED_PATH, {});
  const deleted = new Set(loadJSON(DELETED_PATH, [])); // re-read: UI may have deleted since planning
  const ingested = new Set(gallery.entries.map((e) => e.source).filter(Boolean));
  const collectionsSummary = gallery.collections.map((c) => c.id).join(" | ");
  const today = new Date().toISOString().slice(0, 10);

  for (const src of todo) {
    const base = path.basename(src);
    if (ingested.has(base) || isGivenUp(base) || deleted.has(base)) continue; // re-check under lock
    console.log(`→ Extracting: ${base}`);
    try {
      const result = extract(src, collectionsSummary);

      let id = slugify(result.title);
      let n = 2;
      while (gallery.entries.some((e) => e.id === id)) id = `${slugify(result.title)}-${n++}`;
      const ext = (path.extname(src).slice(1) || "png").toLowerCase();
      const file = `${id}.${ext}`;
      fs.copyFileSync(src, path.join(IMAGES_DIR, file));

      const collectionId = resolveCollection(gallery, result);
      gallery.entries.push({
        id, file, source: base,
        title: result.title, collection: collectionId, family: result.family,
        vocabulary: result.vocabulary, note: result.note, added: today,
        ...(result.imageRecipe ? { imageRecipe: result.imageRecipe } : {}),
        ...(result.heroUsage ? { heroUsage: result.heroUsage } : {}),
      });
      ingested.add(base);
      if (failed[base]) { delete failed[base]; saveFailed(failed); } // clear prior failures
      saveGallery(gallery); // write after each file so a crash mid-batch keeps progress
      added++;
      console.log(`  ✓ ${result.title} → ${collectionId} [${result.vocabulary.length} terms]`);
    } catch (err) {
      failed[base] = (failed[base] || 0) + 1;
      saveFailed(failed);
      const giveUp = failed[base] >= MAX_ATTEMPTS;
      console.error(`✗ ${base}: ${err.message}` + (giveUp
        ? ` — giving up after ${failed[base]} attempts (won't retry)`
        : ` (attempt ${failed[base]}/${MAX_ATTEMPTS}, will retry)`));
      continue;
    }
  }
  console.log(`\nSaved ${DATA_PATH} — +${added} this run, ${gallery.entries.length} entries, ${gallery.collections.length} collections.`);
} finally {
  releaseLock();
}
