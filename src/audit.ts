import crypto from "node:crypto";
import http from "node:http";
import { chromium, Browser, BrowserContext, Page } from "playwright";
import { diffAndMeasureContrast } from "./contrast.js";
import {
  evaluateRules,
  isAllowlistedFassUrl,
  loadDefaultConfig,
  mergeConfig,
} from "./rules.js";
import {
  AuditObservation,
  AuditReport,
  AuditScreenshot,
  BBox,
  FassLinkInfo,
  FrameSample,
  LiveCheckResult,
  QueueFullError,
  RuleConfig,
  UnpackResult,
  UnpackedFile,
} from "./types.js";
import { lookupAsset, unpackZip } from "./unpack.js";

const MAX_CONCURRENT_AUDITS = 2;
const MAX_QUEUE_SIZE = 5;
const AUDIT_TIMEOUT_MS = 20_000;
const FASS_TIMEOUT_MS = 5_000;

const sessionStore = new Map<string, UnpackResult>();
let externalServerPort: number | null = null;
let ephemeralServer: http.Server | null = null;
let ephemeralServerPort: number | null = null;
let ephemeralServerPromise: Promise<number> | null = null;

let sharedBrowser: Browser | null = null;
let browserLaunchPromise: Promise<Browser> | null = null;

let activeAudits = 0;
const waitQueue: Array<() => void> = [];

export function setExternalServerPort(port: number | null): void {
  externalServerPort = port;
}

export function getSessionFile(uuid: string, rawSubPath: string): UnpackedFile | null {
  const unpacked = sessionStore.get(uuid);
  if (!unpacked) return null;
  return lookupAsset(unpacked, rawSubPath);
}

async function ensureSandboxPort(): Promise<number> {
  if (externalServerPort !== null) return externalServerPort;
  if (ephemeralServer && ephemeralServerPort !== null) return ephemeralServerPort;
  if (ephemeralServerPromise) return ephemeralServerPromise;

  ephemeralServerPromise = (async () => {
    const server = http.createServer((req, res) => {
      const reqUrl = req.url ?? "/";
      const match = reqUrl.match(/^\/s\/([0-9a-f-]{36})\/(.*)$/i);
      if (!match) {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("Not found");
        return;
      }
      const [, uuid, subPath] = match;
      const file = getSessionFile(uuid, subPath);
      if (!file) {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("Not found");
        return;
      }
      res.writeHead(200, {
        "Content-Type": file.mime,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(file.data);
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });

    const addr = server.address();
    if (!addr || typeof addr === "string") {
      server.close();
      throw new Error("Failed to bind ephemeral sandbox server.");
    }
    ephemeralServer = server;
    ephemeralServerPort = addr.port;
    return addr.port;
  })().finally(() => {
    ephemeralServerPromise = null;
  });

  return ephemeralServerPromise;
}

async function getBrowser(): Promise<Browser> {
  if (sharedBrowser && sharedBrowser.isConnected()) return sharedBrowser;
  if (browserLaunchPromise) return browserLaunchPromise;

  browserLaunchPromise = chromium
    .launch({
      headless: true,
      args: ["--no-sandbox", "--disable-dev-shm-usage"],
    })
    .then((b) => {
      sharedBrowser = b;
      b.on("disconnected", () => {
        if (sharedBrowser === b) sharedBrowser = null;
      });
      return b;
    })
    .finally(() => {
      browserLaunchPromise = null;
    });

  return browserLaunchPromise;
}

export async function closeAuditEngine(): Promise<void> {
  if (sharedBrowser) {
    const b = sharedBrowser;
    sharedBrowser = null;
    await b.close().catch(() => {});
  }
  if (ephemeralServer) {
    const s = ephemeralServer;
    ephemeralServer = null;
    ephemeralServerPort = null;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
}

async function acquireSlot(): Promise<void> {
  if (activeAudits < MAX_CONCURRENT_AUDITS) {
    activeAudits += 1;
    return;
  }
  if (waitQueue.length >= MAX_QUEUE_SIZE) {
    throw new QueueFullError();
  }
  await new Promise<void>((resolve) => {
    waitQueue.push(() => {
      activeAudits += 1;
      resolve();
    });
  });
}

function releaseSlot(): void {
  activeAudits = Math.max(0, activeAudits - 1);
  const next = waitQueue.shift();
  if (next) next();
}

export async function checkLiveFassUrl(
  href: string,
  fetchImpl: typeof fetch = fetch,
): Promise<LiveCheckResult> {
  if (!isAllowlistedFassUrl(href)) {
    return {
      checked: true,
      ok: false,
      skippedReason: "URL is not an allowlisted https://(www.)fass.se address",
    };
  }

  try {
    let res = await fetchImpl(href, {
      method: "HEAD",
      redirect: "manual",
      signal: AbortSignal.timeout(FASS_TIMEOUT_MS),
    });

    if (res.status === 405) {
      res = await fetchImpl(href, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(FASS_TIMEOUT_MS),
      });
      await res.body?.cancel().catch(() => {});
    }

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (location) {
        try {
          const resolved = new URL(location, href).toString();
          if (!isAllowlistedFassUrl(resolved)) {
            return {
              checked: true,
              ok: false,
              status: res.status,
              error: `Redirect left fass.se allowlist (${resolved})`,
            };
          }
        } catch {
          return { checked: true, ok: false, status: res.status, error: "Invalid redirect URL" };
        }
      }
      return { checked: true, ok: true, status: res.status };
    }

    return {
      checked: true,
      ok: res.status >= 200 && res.status < 300,
      status: res.status,
    };
  } catch (err) {
    return {
      checked: true,
      ok: false,
      error: err instanceof Error ? err.message : "Network error",
    };
  }
}

interface DomTickResult {
  minimitextFound: boolean;
  minimitextText: string;
  hasNonDomVisuals: boolean;
  domVisible: boolean;
  effectiveOpacity: number;
  bbox: BBox | null;
  minFontSizePx: number | null;
  clippedViewport: boolean;
  clippedOverflow: boolean;
  clipNotes: string[];
  topProbeSig: string;
  fassLink: FassLinkInfo;
}

function clampClip(bbox: BBox, vw: number, vh: number): BBox | null {
  const x = Math.max(0, Math.floor(bbox.x));
  const y = Math.max(0, Math.floor(bbox.y));
  const right = Math.min(vw, Math.ceil(bbox.x + bbox.width));
  const bottom = Math.min(vh, Math.ceil(bbox.y + bbox.height));
  const width = right - x;
  const height = bottom - y;
  if (width < 1 || height < 1) return null;
  return { x, y, width, height };
}

function bboxChanged(a: BBox | null, b: BBox | null): boolean {
  if (!a || !b) return a !== b;
  return (
    Math.abs(a.x - b.x) >= 2 ||
    Math.abs(a.y - b.y) >= 2 ||
    Math.abs(a.width - b.width) >= 2 ||
    Math.abs(a.height - b.height) >= 2
  );
}

async function sampleDom(
  page: Page,
  keywords: string[],
  tol: number,
): Promise<DomTickResult> {
  return page.evaluate(
    ({ kwList, tolerance }) => {
      const lowerKeywords = kwList.map((k) => k.toLowerCase().normalize("NFC"));

      function countKeywordHits(raw: string): number {
        const norm = raw.normalize("NFC").toLowerCase();
        let hits = 0;
        for (const kw of lowerKeywords) {
          if (kw.length <= 2) {
            const re = new RegExp(`(?<![\\p{L}\\p{N}])${kw}(?![\\p{L}\\p{N}])`, "iu");
            if (re.test(norm)) hits += 1;
          } else if (norm.includes(kw)) {
            hits += 1;
          }
        }
        return hits;
      }

      function getEffectiveOpacity(el: Element): number {
        let opacity = 1;
        let cur: Element | null = el;
        while (cur && cur !== document.documentElement) {
          const cs = getComputedStyle(cur);
          if (cs.display === "none" || cs.visibility === "hidden") return 0;
          const op = Number.parseFloat(cs.opacity);
          if (Number.isFinite(op)) opacity *= Math.min(1, Math.max(0, op));
          if (opacity <= 0.001) return 0;
          cur = cur.parentElement;
        }
        return opacity;
      }

      function isVisibleElement(el: Element): boolean {
        return getEffectiveOpacity(el) >= 0.5;
      }

      function getMandatoryScore(raw: string): number {
        const norm = raw.normalize("NFC");
        let score = 0;
        if (/(?<![\p{L}\p{N}])(?:Rx|receptbelag(?:t|da))(?![\p{L}\p{N}])/iu.test(norm)) score += 1;
        if (
          /(?<![\p{L}\p{N}])(?:\(F\)|EF)(?![\p{L}\p{N}])/u.test(norm) ||
          /(?<![\p{L}\p{N}(])F(?![\p{L}\p{N})])/u.test(norm) ||
          /läkemedelsförmånerna|högkostnadsskyddet|subvention|förmån/iu.test(norm)
        ) {
          score += 1;
        }
        if (
          /(?<![\p{L}\p{N}-])(?:19|20)\d{2}[-/.](?:0[1-9]|1[0-2])(?![\p{L}\p{N}-])/u.test(norm) ||
          /(?<![\p{L}\p{N}-])(?:0?[1-9]|1[0-2])[-/.](?:19|20)\d{2}(?![\p{L}\p{N}-])/u.test(norm) ||
          /(?:januari|februari|mars|april|maj|juni|juli|augusti|september|oktober|november|december|jan|feb|mar|apr|jun|jul|aug|sept|sep|okt|nov|dec)\.?\s+(?:19|20)\d{2}/iu.test(norm)
        ) {
          score += 1;
        }
        if (/(?<![\p{L}\p{N}])(?:https?:\/\/)?(?:www\.)?fass\.se/iu.test(norm)) score += 1;
        if (/[▼▾]/u.test(norm)) score += 0.5;
        return score;
      }

      function getDomDepth(el: Element): number {
        let depth = 0;
        let cur: Element | null = el;
        while (cur) {
          depth += 1;
          cur = cur.parentElement;
        }
        return depth;
      }

      function getCumulativeScale(el: Element): number {
        let scale = 1;
        let cur: Element | null = el;
        while (cur && cur !== document.documentElement) {
          const cs = getComputedStyle(cur);
          if (cs.transform && cs.transform !== "none") {
            try {
              const m = new DOMMatrix(cs.transform);
              const sx = Math.hypot(m.a, m.b);
              const sy = Math.hypot(m.c, m.d);
              const minS = Math.min(sx, sy);
              if (Number.isFinite(minS) && minS > 0) scale *= minS;
            } catch {
              // ignore unparseable transform
            }
          }
          cur = cur.parentElement;
        }
        return scale;
      }

      function describeEl(el: Element | null): string {
        if (!el) return "none";
        const tag = el.tagName.toLowerCase();
        const id = el.id ? `#${el.id}` : "";
        const cls =
          typeof el.className === "string" && el.className.trim()
            ? `.${el.className.trim().split(/\s+/)[0]}`
            : "";
        return `${tag}${id}${cls}`;
      }

      // Clear previous tag
      document.querySelectorAll("[data-preflight-minimitext]").forEach((el) => {
        el.removeAttribute("data-preflight-minimitext");
      });

      const hasNonDomVisuals =
        document.querySelector("canvas, img, svg") !== null;

      const SKIP_TAGS = new Set([
        "SCRIPT",
        "STYLE",
        "NOSCRIPT",
        "TEMPLATE",
        "META",
        "LINK",
        "TITLE",
      ]);

      function getReadableText(root: Element): string {
        const parts: string[] = [];
        const tw = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        let n: Node | null;
        while ((n = tw.nextNode())) {
          let cur: Element | null = n.parentElement;
          let skip = false;
          while (cur && cur !== root.parentElement) {
            if (SKIP_TAGS.has(cur.tagName)) {
              skip = true;
              break;
            }
            cur = cur.parentElement;
          }
          if (!skip && n.textContent) parts.push(n.textContent);
        }
        return parts.join(" ").normalize("NFC").replace(/\s+/g, " ").trim();
      }

      // Find tightest DOM container holding the most mandatory LER disclosures
      const allEls = Array.from(document.body.querySelectorAll("*"));
      const candidates: Array<{ el: Element; text: string; score: number; depth: number }> = [];
      for (const el of allEls) {
        if (SKIP_TAGS.has(el.tagName)) {
          continue;
        }
        const text = getReadableText(el);
        if (text.length < 30) continue;
        if (countKeywordHits(text) >= 2) {
          candidates.push({
            el,
            text,
            score: getMandatoryScore(text),
            depth: getDomDepth(el),
          });
        }
      }

      // Fallback to body if no child qualifies
      if (candidates.length === 0) {
        const bodyText = getReadableText(document.body);
        if (bodyText.length >= 30 && countKeywordHits(bodyText) >= 2) {
          candidates.push({
            el: document.body,
            text: bodyText,
            score: getMandatoryScore(bodyText),
            depth: getDomDepth(document.body),
          });
        }
      }

      candidates.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        if (a.text.length !== b.text.length) return a.text.length - b.text.length;
        return b.depth - a.depth;
      });
      const minimitextEl: Element | null = candidates[0]?.el ?? null;

      // Inspect FASS link
      const links = Array.from(document.querySelectorAll("a[href]")) as HTMLAnchorElement[];
      const fassAnchor =
        links.find((a) => /fass\.se/i.test(a.getAttribute("href") ?? "")) ?? null;
      const fassLink: {
        found: boolean;
        href: string | null;
        clickable: boolean;
        occludedBy?: string;
      } = {
        found: fassAnchor !== null,
        href: fassAnchor ? fassAnchor.href : null,
        clickable: false,
      };

      if (fassAnchor) {
        const clientRects = fassAnchor.getClientRects();
        const r = (clientRects.length > 0 ? clientRects[0] : null) ?? fassAnchor.getBoundingClientRect();
        if (r.width > 0 && r.height > 0 && isVisibleElement(fassAnchor)) {
          const cx = Math.min(window.innerWidth - 1, Math.max(0, r.left + r.width / 2));
          const cy = Math.min(window.innerHeight - 1, Math.max(0, r.top + r.height / 2));
          const stack = document.elementsFromPoint(cx, cy);
          const top = stack[0] ?? null;
          if (top && (top === fassAnchor || fassAnchor.contains(top) || top.contains(fassAnchor))) {
            fassLink.clickable = true;
          } else {
            fassLink.clickable = false;
            fassLink.occludedBy = describeEl(top);
          }
        }
      }

      if (!minimitextEl) {
        return {
          minimitextFound: false,
          minimitextText: "",
          hasNonDomVisuals,
          domVisible: false,
          effectiveOpacity: 0,
          bbox: null,
          minFontSizePx: null,
          clippedViewport: false,
          clippedOverflow: false,
          clipNotes: [],
          topProbeSig: "none",
          fassLink,
        };
      }

      minimitextEl.setAttribute("data-preflight-minimitext", "1");
      const minimitextText = getReadableText(minimitextEl);

      const rect = minimitextEl.getBoundingClientRect();
      const effectiveOpacity = getEffectiveOpacity(minimitextEl);
      const domVisible = rect.width > 1 && rect.height > 1 && effectiveOpacity >= 0.5;

      // Minimum effective font size across visible text nodes inside minimitext
      let minFontSizePx: number | null = null;
      const walker = document.createTreeWalker(minimitextEl, NodeFilter.SHOW_TEXT);
      let node: Node | null;
      while ((node = walker.nextNode())) {
        if (!node.textContent || node.textContent.trim().length === 0) continue;
        const parent = node.parentElement;
        if (!parent || !isVisibleElement(parent)) continue;
        const cs = getComputedStyle(parent);
        const fs = Number.parseFloat(cs.fontSize);
        if (!Number.isFinite(fs) || fs <= 0) continue;
        const effective = fs * getCumulativeScale(parent);
        if (minFontSizePx === null || effective < minFontSizePx) {
          minFontSizePx = effective;
        }
      }

      // Clipping checks
      const clipNotes: string[] = [];
      let clippedViewport = false;
      if (domVisible) {
        if (
          rect.left < -tolerance ||
          rect.top < -tolerance ||
          rect.right > window.innerWidth + tolerance ||
          rect.bottom > window.innerHeight + tolerance
        ) {
          clippedViewport = true;
          clipNotes.push(
            `Viewport overflow (bbox ${Math.round(rect.left)},${Math.round(rect.top)}..${Math.round(rect.right)},${Math.round(rect.bottom)} vs ${window.innerWidth}×${window.innerHeight})`,
          );
        }
      }

      let clippedOverflow = false;
      const overflowEls = [minimitextEl, ...Array.from(minimitextEl.querySelectorAll("*"))];
      for (const el of overflowEls) {
        const cs = getComputedStyle(el);
        const clipsX = cs.overflowX === "hidden" || cs.overflowX === "clip";
        const clipsY = cs.overflowY === "hidden" || cs.overflowY === "clip";
        if (clipsX && el.scrollWidth > el.clientWidth + tolerance) {
          clippedOverflow = true;
          clipNotes.push(`Horizontal truncation in ${describeEl(el)}`);
          break;
        }
        if (clipsY && el.scrollHeight > el.clientHeight + tolerance) {
          clippedOverflow = true;
          clipNotes.push(`Vertical truncation in ${describeEl(el)}`);
          break;
        }
      }

      // 3-point top-element probe over minimitext bbox to catch sliding overlays
      const pts: Array<[number, number]> = [
        [rect.left + rect.width * 0.25, rect.top + rect.height * 0.5],
        [rect.left + rect.width * 0.5, rect.top + rect.height * 0.5],
        [rect.left + rect.width * 0.75, rect.top + rect.height * 0.5],
      ];
      const topProbeSig = domVisible
        ? pts
            .map(([px, py]) => {
              const cx = Math.min(window.innerWidth - 1, Math.max(0, px));
              const cy = Math.min(window.innerHeight - 1, Math.max(0, py));
              return describeEl(document.elementsFromPoint(cx, cy)[0] ?? null);
            })
            .join("|")
        : "hidden";

      return {
        minimitextFound: true,
        minimitextText,
        hasNonDomVisuals,
        domVisible,
        effectiveOpacity,
        bbox: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
        minFontSizePx,
        clippedViewport,
        clippedOverflow,
        clipNotes,
        topProbeSig,
        fassLink,
      };
    },
    { kwList: keywords, tolerance: tol },
  );
}

async function runTwoPassPixelDiff(
  page: Page,
  bbox: BBox,
  vw: number,
  vh: number,
  shouldCaptureFull: (sample: ReturnType<typeof diffAndMeasureContrast>) => boolean,
): Promise<{
  sample: ReturnType<typeof diffAndMeasureContrast>;
  fullPng: Buffer | null;
} | null> {
  const clip = clampClip(bbox, vw, vh);
  if (!clip) return null;

  // Pause animations
  await page.evaluate(() => {
    const winAny = window as unknown as { __preflightPaused?: Animation[] };
    const paused: Animation[] = [];
    for (const anim of document.getAnimations()) {
      if (anim.playState === "running") {
        anim.pause();
        paused.push(anim);
      }
    }
    winAny.__preflightPaused = paused;
  });

  try {
    const cropA = await page.screenshot({ clip, animations: "allow" });

    // Hide minimitext text strictly for background pass
    await page.addStyleTag({
      content: `
        [data-preflight-minimitext="1"],
        [data-preflight-minimitext="1"] * {
          color: transparent !important;
          -webkit-text-fill-color: transparent !important;
          text-shadow: none !important;
          -webkit-text-stroke: 0 !important;
        }
      `,
    });

    // Tag injected style for clean removal
    await page.evaluate(() => {
      const styles = document.head.querySelectorAll("style");
      const last = styles[styles.length - 1];
      if (last) last.setAttribute("id", "__preflight_hide_text");
    });

    const cropB = await page.screenshot({ clip, animations: "allow" });
    await page.evaluate(() => {
      document.getElementById("__preflight_hide_text")?.remove();
    });

    const sample = diffAndMeasureContrast(cropA, cropB);
    const fullPng = shouldCaptureFull(sample)
      ? await page.screenshot({ animations: "allow" })
      : null;
    return { sample, fullPng };
  } finally {
    await page.evaluate(() => {
      document.getElementById("__preflight_hide_text")?.remove();
      const winAny = window as unknown as { __preflightPaused?: Animation[] };
      if (Array.isArray(winAny.__preflightPaused)) {
        for (const anim of winAny.__preflightPaused) {
          anim.play();
        }
        winAny.__preflightPaused = [];
      }
    });
  }
}

export interface AuditOptions {
  offline?: boolean;
  configOverrides?: Partial<RuleConfig> | null;
  onProgress?: (step: string, pct: number) => void;
}

export async function auditZipBuffer(
  zipBuffer: Buffer,
  options: AuditOptions = {},
): Promise<AuditReport> {
  const startedAt = Date.now();
  const offline = Boolean(options.offline);
  const config = mergeConfig(loadDefaultConfig(), options.configOverrides);
  const emit = (step: string, pct: number) => options.onProgress?.(step, pct);

  // Validate and unpack BEFORE taking a semaphore slot
  emit("Unpacking & validating ZIP archive...", 10);
  const unpacked = await unpackZip(zipBuffer);

  const auditTimeoutMs = Math.max(AUDIT_TIMEOUT_MS, config.maxDurationSec * 1000 + 10_000);
  if (activeAudits >= MAX_CONCURRENT_AUDITS) {
    emit("Waiting for audit slot...", 15);
  }
  await acquireSlot();
  const uuid = crypto.randomUUID();
  sessionStore.set(uuid, unpacked);

  let context: BrowserContext | null = null;
  let timeoutHandle: NodeJS.Timeout | undefined;
  let timedOut = false;

  let browserResult: {
    obs: AuditObservation;
    screenshots: AuditScreenshot[];
    frames: FrameSample[];
  };

  try {
    const port = await ensureSandboxPort();
    const browser = await getBrowser();

    const auditPromise = (async () => {
      const vw = unpacked.dimensions.width;
      const vh = unpacked.dimensions.height;

      context = await browser.newContext({
        viewport: { width: vw, height: vh },
        deviceScaleFactor: 1,
      });
      const page = await context.newPage();
      await page.addInitScript("window.__name = (fn) => fn;");

      page.on("dialog", (d) => {
        d.dismiss().catch(() => {});
      });

      const blockedExternalUrls = new Set<string>();
      const pageErrors: string[] = [];
      const allowedPrefix = `http://127.0.0.1:${port}/s/${uuid}/`;

      await page.route("**/*", (route) => {
        const url = route.request().url();
        if (url.startsWith(allowedPrefix)) {
          return route.continue();
        }
        if (/^https?:\/\//i.test(url)) {
          blockedExternalUrls.add(url);
        }
        return route.abort("blockedbyclient");
      });

      page.on("requestfailed", (req) => {
        const url = req.url();
        if (/^https?:\/\//i.test(url) && !url.startsWith(allowedPrefix)) {
          blockedExternalUrls.add(url);
        }
      });

      page.on("pageerror", (err) => {
        pageErrors.push(err.message);
      });

      emit("Loading banner in isolated sandbox...", 22);
      const entryUrl = `${allowedPrefix}${unpacked.entryHtml}`;
      await page.goto(entryUrl, { waitUntil: "domcontentloaded", timeout: 10_000 });

      // Wait for fonts (capped at 2s)
      await Promise.race([
        page.evaluate(() => document.fonts.ready),
        new Promise((r) => setTimeout(r, 2_000)),
      ]);

      // Probe root dimensions if meta ad.size was absent
      let finalVw = vw;
      let finalVh = vh;
      if (unpacked.dimensions.source === "fallback") {
        const probed = await page.evaluate(() => {
          const el =
            document.querySelector("#banner, .banner, #ad, .ad") ??
            document.body.firstElementChild ??
            document.body;
          if (!el) return null;
          const r = el.getBoundingClientRect();
          if (r.width >= 50 && r.width <= 2000 && r.height >= 50 && r.height <= 2000) {
            return { width: Math.round(r.width), height: Math.round(r.height) };
          }
          return null;
        });
        if (probed) {
          finalVw = probed.width;
          finalVh = probed.height;
          await page.setViewportSize({ width: finalVw, height: finalVh });
        }
      }

      const frames: FrameSample[] = [];
      let minimitextFound = false;
      let minimitextText = "";
      let hasNonDomVisuals = false;
      let minFontSizePx: number | null = null;
      let worstSteadyContrastP10: number | null = null;
      let worstAnyContrastP10: number | null = null;
      let bestContrastP10: number | null = null;
      let seenSteadyOpacity = false;
      let clippedDesktop = false;
      let clippedOverflow = false;
      const clipDetailsSet = new Set<string>();
      let fassFound = false;
      let fassHref: string | null = null;
      let fassClickableCount = 0;
      let fassBlockedCount = 0;
      let fassOccludedBy: string | undefined;
      const fontFailTimes: number[] = [];
      const contrastFailTimes: number[] = [];
      const clipFailTimes: number[] = [];
      const fassBlockedTimes: number[] = [];

      let bestShot: AuditScreenshot | null = null;
      let worstShot: AuditScreenshot | null = null;
      let worstShotIsSteady = false;

      let lastPixelVisible = false;
      let lastDiffTimeSec = -999;
      let lastBbox: BBox | null = null;
      let lastTopProbeSig = "";
      let totalPausedMs = 0;

      // shortcut: assumes CSS/Web Animations capture the full loop when present; JS-only banners scan full maxDurationSec.
      const timingInfo = await page.evaluate(() => {
        let maxSpanMs = 0;
        for (const anim of document.getAnimations()) {
          const t = anim.effect?.getComputedTiming() ?? anim.effect?.getTiming();
          if (!t) continue;
          const delay = typeof t.delay === "number" && Number.isFinite(t.delay) ? Math.max(0, t.delay) : 0;
          const dur = typeof t.duration === "number" && Number.isFinite(t.duration) ? Math.max(0, t.duration) : 0;
          const endDelay = typeof t.endDelay === "number" && Number.isFinite(t.endDelay) ? Math.max(0, t.endDelay) : 0;
          const iters = typeof t.iterations === "number" && Number.isFinite(t.iterations) ? Math.max(1, t.iterations) : 1;
          const spanMs = delay + dur * iters + endDelay;
          if (spanMs > maxSpanMs) maxSpanMs = spanMs;
        }
        return { maxSpanMs, hasScripts: document.querySelector("script") !== null };
      });
      const minScanSec = Math.ceil(config.minVisibleDurationSec) + 2;
      const effectiveMaxSec =
        timingInfo.maxSpanMs > 0
          ? Math.min(config.maxDurationSec, Math.max(minScanSec, Math.ceil(timingInfo.maxSpanMs / 1000) + 1))
          : !timingInfo.hasScripts
            ? Math.min(config.maxDurationSec, minScanSec)
            : config.maxDurationSec;

      const loopStartMs = Date.now();
      const maxMs = effectiveMaxSec * 1000;
      const stepMs = config.sampleIntervalMs;

      while (!timedOut) {
        const elapsedBannerMs = Date.now() - loopStartMs - totalPausedMs;
        const timeSec = Number((Math.max(0, elapsedBannerMs) / 1000).toFixed(2));
        const pct = 25 + Math.round((Math.min(elapsedBannerMs, maxMs) / maxMs) * 60);
        emit(`Sampling frames & contrast (${timeSec.toFixed(1)}s / ${effectiveMaxSec}s)...`, pct);

        const tick = await sampleDom(page, config.minimitextKeywords, config.viewportClipTolerancePx);
        const frameIssues: string[] = [];
        if (tick.minimitextFound) {
          minimitextFound = true;
          minimitextText = tick.minimitextText;
        }
        if (tick.hasNonDomVisuals) hasNonDomVisuals = true;
        if (tick.minFontSizePx !== null && (minFontSizePx === null || tick.minFontSizePx < minFontSizePx)) {
          minFontSizePx = tick.minFontSizePx;
        }
        if (tick.domVisible && tick.minFontSizePx !== null && tick.minFontSizePx < config.minFontSizePx) {
          fontFailTimes.push(timeSec);
          frameIssues.push(`font ${tick.minFontSizePx.toFixed(1)}px`);
        }
        if (tick.clippedViewport) clippedDesktop = true;
        if (tick.clippedOverflow) clippedOverflow = true;
        if (tick.clippedViewport || tick.clippedOverflow) {
          clipFailTimes.push(timeSec);
          frameIssues.push("clipped");
        }
        for (const n of tick.clipNotes) clipDetailsSet.add(n);
        if (tick.fassLink.found) {
          fassFound = true;
          fassHref = tick.fassLink.href;
          if (tick.domVisible) {
            if (tick.fassLink.clickable) {
              fassClickableCount += 1;
            } else {
              fassBlockedCount += 1;
              fassBlockedTimes.push(timeSec);
              frameIssues.push("fass link blocked");
              if (tick.fassLink.occludedBy) fassOccludedBy = tick.fassLink.occludedBy;
            }
          }
        }

        const isSteady = tick.effectiveOpacity >= 0.95;
        const isFirstSteady = isSteady && !seenSteadyOpacity;
        const isFinal = elapsedBannerMs >= maxMs;
        const shouldRunDiff =
          tick.domVisible &&
          tick.bbox !== null &&
          (lastDiffTimeSec < 0 ||
            isFirstSteady ||
            bboxChanged(lastBbox, tick.bbox) ||
            (tick.topProbeSig !== lastTopProbeSig && timeSec - lastDiffTimeSec >= 0.4) ||
            timeSec - lastDiffTimeSec >= 1.0 ||
            isFinal);

        if (isFirstSteady) seenSteadyOpacity = true;

        let frameContrastP10: number | undefined;
        let pixelVisible: boolean = tick.domVisible ? lastPixelVisible : false;

        if (shouldRunDiff && tick.bbox) {
          const pauseStart = Date.now();
          const diffResult = await runTwoPassPixelDiff(
            page,
            tick.bbox,
            finalVw,
            finalVh,
            (s) => {
              if (s.occluded) return !worstShot || (worstShot.contrastP10 ?? 0) > 0;
              const isNewBest = bestContrastP10 === null || s.p10Contrast > bestContrastP10;
              const isNewWorst = isSteady
                ? !worstShotIsSteady ||
                  worstSteadyContrastP10 === null ||
                  s.p10Contrast < worstSteadyContrastP10
                : !worstShotIsSteady &&
                  (worstAnyContrastP10 === null || s.p10Contrast < worstAnyContrastP10);
              return isNewBest || isNewWorst;
            },
          );
          totalPausedMs += Date.now() - pauseStart;

          lastDiffTimeSec = timeSec;
          lastBbox = tick.bbox;
          lastTopProbeSig = tick.topProbeSig;

          if (diffResult) {
            const { sample, fullPng } = diffResult;
            pixelVisible = !sample.occluded;
            lastPixelVisible = pixelVisible;

            if (!sample.occluded) {
              frameContrastP10 = sample.p10Contrast;
              if (worstAnyContrastP10 === null || sample.p10Contrast < worstAnyContrastP10) {
                worstAnyContrastP10 = sample.p10Contrast;
              }
              if (isSteady) {
                if (sample.p10Contrast < config.minContrastRatio) {
                  contrastFailTimes.push(timeSec);
                  frameIssues.push(`contrast ${sample.p10Contrast.toFixed(2)}:1`);
                }
                if (
                  !worstShotIsSteady ||
                  worstSteadyContrastP10 === null ||
                  sample.p10Contrast < worstSteadyContrastP10
                ) {
                  worstSteadyContrastP10 = sample.p10Contrast;
                  if (fullPng) {
                    worstShotIsSteady = true;
                    worstShot = {
                      label: "worst",
                      timeSec,
                      contrastP10: sample.p10Contrast,
                      dataUrl: `data:image/png;base64,${fullPng.toString("base64")}`,
                      bbox: tick.bbox,
                    };
                  }
                }
              } else if (!worstShotIsSteady && fullPng) {
                worstShot = {
                  label: "worst",
                  timeSec,
                  contrastP10: sample.p10Contrast,
                  dataUrl: `data:image/png;base64,${fullPng.toString("base64")}`,
                  bbox: tick.bbox,
                };
              }
              if (bestContrastP10 === null || sample.p10Contrast > bestContrastP10) {
                bestContrastP10 = sample.p10Contrast;
                if (fullPng) {
                  bestShot = {
                    label: "best",
                    timeSec,
                    contrastP10: sample.p10Contrast,
                    dataUrl: `data:image/png;base64,${fullPng.toString("base64")}`,
                    bbox: tick.bbox,
                  };
                }
              }
            } else {
              frameIssues.push("occluded");
              if ((!worstShot || (worstShot.contrastP10 ?? 0) > 0) && fullPng) {
                worstShot = {
                  label: "worst",
                  timeSec,
                  contrastP10: 0,
                  dataUrl: `data:image/png;base64,${fullPng.toString("base64")}`,
                  bbox: tick.bbox,
                };
              }
            }
          }
        }

        frames.push({
          timeSec,
          domVisible: tick.domVisible,
          pixelVisible,
          visible: tick.domVisible && pixelVisible,
          bbox: tick.bbox,
          contrastP10: frameContrastP10,
          issues: frameIssues.length > 0 ? frameIssues : undefined,
        });

        if (isFinal) break;
        await page.waitForTimeout(stepMs);
      }

      // Mobile 320px width clipping check
      let clippedMobile320 = false;
      if (minimitextFound) {
        emit("Checking 320px mobile clipping...", 88);
        await page.setViewportSize({ width: 320, height: Math.max(finalVh, 250) });
        const mobileTick = await sampleDom(
          page,
          config.minimitextKeywords,
          config.viewportClipTolerancePx,
        );
        if (mobileTick.clippedViewport || mobileTick.clippedOverflow) {
          clippedMobile320 = true;
          clipDetailsSet.add("Clips or overflows at 320px mobile width");
        }
      }

      const screenshots: AuditScreenshot[] = [];
      if (bestShot) screenshots.push(bestShot);
      if (worstShot && (!bestShot || worstShot.timeSec !== bestShot.timeSec)) {
        screenshots.push(worstShot);
      }

      const fassLink: FassLinkInfo = {
        found: fassFound,
        href: fassHref,
        clickable: fassClickableCount > 0 && fassBlockedCount === 0,
        occludedBy: fassBlockedCount > 0 ? fassOccludedBy : undefined,
      };
      const worstContrastP10 = worstSteadyContrastP10 ?? worstAnyContrastP10;

      const obs: AuditObservation = {
        dimensions: { width: finalVw, height: finalVh },
        minimitextFound,
        minimitextText,
        hasNonDomVisuals,
        frames,
        minFontSizePx,
        worstContrastP10,
        clippedDesktop,
        clippedOverflow,
        clippedMobile320,
        clipDetails: Array.from(clipDetailsSet),
        fassLink,
        blockedExternalUrls: Array.from(blockedExternalUrls),
        pageErrors,
        failureTimes: {
          font: fontFailTimes,
          contrast: contrastFailTimes,
          clip: clipFailTimes,
          fassBlocked: fassBlockedTimes,
        },
        sampleIntervalSec: config.sampleIntervalMs / 1000,
      };

      return { obs, screenshots, frames };
    })();

    // Prevent unhandled rejections if timeout wins the race while context is closing
    auditPromise.catch(() => {});

    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutHandle = setTimeout(() => {
        timedOut = true;
        reject(new Error(`Audit timed out after ${auditTimeoutMs / 1000}s.`));
      }, auditTimeoutMs);
    });

    browserResult = await Promise.race([auditPromise, timeoutPromise]);
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle);
    if (context) {
      await (context as BrowserContext).close().catch(() => {});
    }
    sessionStore.delete(uuid);
    releaseSlot();
  }

  // SSRF-safe live FASS check in Node AFTER releasing Playwright slot and session memory
  const { obs, screenshots, frames } = browserResult;
  if (!offline && config.checkLiveFassUrl && obs.fassLink.href) {
    emit("Checking live fass.se URL...", 93);
    obs.fassLink.liveCheck = await checkLiveFassUrl(obs.fassLink.href);
  }

  emit("Evaluating Sweden LER rules...", 97);
  const evaluated = evaluateRules(obs, config, offline);

  return {
    status: evaluated.status,
    dimensions: obs.dimensions,
    durationMs: Date.now() - startedAt,
    offline,
    config,
    rules: evaluated.rules,
    timeline: frames.map((f) => ({
      timeSec: f.timeSec,
      visible: f.visible,
      contrastP10: f.contrastP10,
      issues: f.issues,
    })),
    screenshots,
    minimitextExcerpt: obs.minimitextText.slice(0, 260),
    blockedExternalUrls: obs.blockedExternalUrls,
    infoNotes: evaluated.infoNotes,
  };
}
