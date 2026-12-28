# pharma-preflight

Deterministic, zero-retention HTML5 pharma-banner compliance linter for **Swedish LER** (Läkemedelsbranschens etiska regelverk). Built with TypeScript, Node.js, Hono, Playwright, `jszip`, `pngjs`, and a single vanilla `public/index.html`.

> **Disclaimer:** Technical pre-flight aid — does not replace IMA-certified regulatory review.

## Quickstart

```bash
npm install
npx playwright install chromium
npm run build-fixtures
npm start
```

Open `http://localhost:3000`, drop an HTML5 banner `.zip`, or click one of the three built-in Swedish sample banners.

## CLI Usage

Local direct run (no server required):

```bash
npm run audit -- fixtures/fail-too-brief.zip --offline
```

Upload to a running server:

```bash
npm run audit -- fixtures/pass-standard-300x250.zip --url http://localhost:3000 --offline
```

Flags: `--offline`, `--url <baseUrl>`, `--config <path>`, `--json`.  
Exit codes: `0` on `PASS`/`WARN`, `1` on `FAIL`, `2` on invalid input or CLI/server error.

## Architecture

- **Zero-retention sandbox:** Uploaded `.zip` archives are validated and unpacked sequentially in memory (`src/unpack.ts`: 10 MB upload cap, 25 MB uncompressed cap, 100-file cap, zip-slip and symlink rejection). Each audit is mounted under an unguessable `/s/<uuid>/` path and wiped in `finally`. Playwright intercepts all requests and allows only `http://127.0.0.1:<port>/s/<uuid>/`, blocking external internet and all other localhost routes.
- **Frozen 2-Pass Pixel-Diff Oracle (`src/contrast.ts` + `src/audit.ts`):** Samples DOM visibility every 400 ms and runs a heavier 2-pass pixel diff at visual checkpoints:
  1. Pause running animations and capture **Crop A** (rendered minimitext).
  2. Temporarily hide minimitext text (`color: transparent`) and capture **Crop B** (background).
  3. Diff `A` vs `B`: changed ratio `< 0.5%` marks the frame occluded/invisible; otherwise compute **P10 WCAG 2.1 contrast** on glyph core pixels against the exact same background coordinates.
- **Resilient Chromium lifecycle:** Shared Chromium instance auto-relaunches if disconnected; FIFO semaphore caps concurrency (`maxConcurrentAudits = 2`, `maxQueueSize = 5`, returns HTTP `429` when full).
- **SSRF-safe live FASS check:** Performed in Node (never inside Chromium) only when `checkLiveFassUrl: true` and `--offline` is not set. Strictly allowlists `https://fass.se/...` and `https://www.fass.se/...` with `HEAD` (fallback `GET`) and a 5 s timeout.

## Rule Configuration (`rules.config.json`)

| Key | Default | Description |
| --- | --- | --- |
| `minFontSizePx` | `9` | Fail `< 9 px`, warn `< 10 px` (accounts for ancestor CSS `transform: scale`) |
| `minContrastRatio` | `4.5` | Minimum P10 WCAG 2.1 contrast ratio |
| `minVisibleDurationSec` | `3.0` | Minimum longest continuous visible run (s) |
| `sampleIntervalMs` | `400` | DOM sampling interval (ms) |
| `maxDurationSec` | `30` | Scan duration (s, configurable up to `30`) |
| `viewportClipTolerancePx` | `2` | Viewport and overflow truncation tolerance (px) |
| `checkLiveFassUrl` | `true` | HEAD/GET check for linked `fass.se` URLs in online mode |

## Docker Deploy (Fly.io / Railway)

```bash
docker build -t pharma-preflight .
docker run -p 3000:3000 pharma-preflight
```

## Test Matrix (6 Synthetic Fixtures)

| Fixture | Expected | Triggered Rule |
| --- | --- | --- |
| `pass-standard-300x250.zip` | `PASS` | All rules pass (`10px`, high contrast, `Rx, F`, `Produktresumé 2025-11`, clickable `fass.se`) |
| `fail-css-scaled-font.zip` | `FAIL` | `min_font_size` (`14px × scale(0.5) = 7px`) |
| `fail-low-contrast.zip` | `FAIL` | `min_contrast` (`#a8a8a8` on light gradient) |
| `fail-too-brief.zip` | `FAIL` | `min_visible_duration` (`1.2s` in 6 s loop) |
| `fail-occluded-overlay.zip` | `FAIL` | `min_visible_duration` / `min_contrast` (opaque CTA overlay caught by 2-pass diff) |
| `warn-canvas-only.zip` | `WARN` | `non_dom_text_detected` (text drawn on `<canvas>`) |

## Verification

```bash
npm run typecheck
npm test
```
