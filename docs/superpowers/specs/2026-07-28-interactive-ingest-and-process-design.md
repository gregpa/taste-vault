# Interactive Taste Vault — In-app Ingest + Process Tab

**Date:** 2026-07-28
**Scope:** Enhance `index.html` only. Zero new dependencies, zero build. Vanilla JS.

## Goal
Make the static gallery interactive in two ways the README only describes as manual/prose:
1. **Ingest new screenshots from inside the app** (today: CLI-only `node ingest.js`).
2. **Surface Steps 2 & 3** of the 3-step process (today: README prose only), pre-filled from the live vault.

## Key decisions (locked with user)
- **Ingest engine:** File System Access API — app writes `images/<slug>.<ext>` and `data/gallery.json` directly via a granted directory handle. No terminal.
- **Vision step:** GUI-only. App builds the extraction prompt (same shape as `ingest.js`); user attaches the screenshot + pastes the prompt into Claude Code / claude.ai, pastes the JSON reply back into the app.
- **Steps 2 & 3:** New interactive `⚙ PROCESS` tab. Step 2 = tool cards + links; Step 3 = cast-wide → narrow → tinker prompt blocks pre-filled from the user's collection names.
- **One file:** Step-2/3 content hardcoded as a `PROCESS` constant, matching the existing `SPECIMENS` pattern.

## Feature 1 — Ingest dialog
Linear flow: **Connect vault** (`showDirectoryPicker`, handle persisted in IndexedDB, permission re-verified silently) → **Drop screenshot** (any image type, real extension preserved) → **COPY VISION PROMPT** (injected with live collection ids) → **Paste JSON** (tolerant first-`{…}` parse + shape validation) → **Preview + reassign collection** (dropdown; NEW-collection banner) → **Save** (write image + `gallery.json` via handle; merge mirrors `ingest.js` exactly — id dedupe, NEW-collection seed, empty-vault `unsorted` seed, `added=today`; in-memory `DATA` updated + grid re-rendered).

**Fallback:** no `showDirectoryPicker` (Firefox/Safari) → Save shows final entry JSON + `node ingest.js` command instead.

## Feature 2 — PROCESS tab
- **Step 2 — Equip Claude:** cards for Impeccable (github.com/pbakaus/impeccable), an anti-slop/taste skill, Higgsfield MCP (image gen), 21st.dev — accurate one-liners, real links where they exist, COPY-URL buttons. No fabricated install commands.
- **Step 3 — Build funnel:** three COPY-ready prompt blocks pre-filled with the first ~5 live collection names.

## Merge parity
Browser `mergeEntry()` reproduces `ingest.js` lines 77–118 so CLI and in-app ingestion yield the same `gallery.json` shape and merge behavior. One deliberate divergence: the in-app path preserves the source file's real extension (`slug.jpg`), whereas `ingest.js` hardcodes `slug.png` — so the `file` field is byte-identical only for PNG sources. Model-proposed collection `id`s are slugified (like entry ids) before storage; display fields are escaped at render. `runSelfTest()` (console) asserts id-dedupe + NEW-collection behavior.

## Out of scope
`ingest.js` changes, README rewrite (offer a short update after), API-key/auto-vision path.

## Risks
FS-API permission persistence (IndexedDB re-verify + fallback button) · fenced/prose JSON from Claude (tolerant extraction) · NEW-collection injection into tabs (re-render on save) · localhost required for Clipboard/FS APIs (already served at :4610).
