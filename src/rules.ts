import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  AuditObservation,
  AuditStatus,
  FrameSample,
  RuleConfig,
  RuleResult,
} from "./types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_CONFIG_PATH = path.resolve(__dirname, "..", "rules.config.json");

let cachedDefaultConfig: RuleConfig | null = null;

export function loadDefaultConfig(): RuleConfig {
  if (!cachedDefaultConfig) {
    const raw = fs.readFileSync(DEFAULT_CONFIG_PATH, "utf8");
    cachedDefaultConfig = JSON.parse(raw) as RuleConfig;
  }
  return {
    ...cachedDefaultConfig,
    minimitextKeywords: [...cachedDefaultConfig.minimitextKeywords],
  };
}

function clampNumber(val: unknown, fallback: number, min: number, max: number): number {
  if (typeof val !== "number" || !Number.isFinite(val)) return fallback;
  return Math.min(max, Math.max(min, val));
}

export function mergeConfig(
  base: RuleConfig,
  overrides?: Partial<RuleConfig> | null,
): RuleConfig {
  if (!overrides || typeof overrides !== "object") return { ...base };
  return {
    minFontSizePx: clampNumber(overrides.minFontSizePx, base.minFontSizePx, 4, 48),
    minContrastRatio: clampNumber(overrides.minContrastRatio, base.minContrastRatio, 1, 21),
    minVisibleDurationSec: clampNumber(
      overrides.minVisibleDurationSec,
      base.minVisibleDurationSec,
      0.5,
      30,
    ),
    sampleIntervalMs: clampNumber(overrides.sampleIntervalMs, base.sampleIntervalMs, 100, 2000),
    maxDurationSec: clampNumber(overrides.maxDurationSec, base.maxDurationSec, 1, 30),
    viewportClipTolerancePx: clampNumber(
      overrides.viewportClipTolerancePx,
      base.viewportClipTolerancePx,
      0,
      20,
    ),
    minimitextKeywords: Array.isArray(overrides.minimitextKeywords)
      ? overrides.minimitextKeywords.filter((k): k is string => typeof k === "string" && k.trim().length > 0)
      : [...base.minimitextKeywords],
    checkLiveFassUrl:
      typeof overrides.checkLiveFassUrl === "boolean"
        ? overrides.checkLiveFassUrl
        : base.checkLiveFassUrl,
  };
}

export interface LerTokenMatch {
  hasRx: boolean;
  rxLabel: string | null;
  reimbursement: "F" | "EF" | "(F)" | null;
  hasParentheticalFWithoutLimitation: boolean;
  hasBlackTriangle: boolean;
  hasMonitoringStatement: boolean;
  spcDate: string | null;
  hasFass: boolean;
}

const SWEDISH_MONTHS =
  "(?:januari|februari|mars|april|maj|juni|juli|augusti|september|oktober|november|december|jan|feb|mar|apr|jun|jul|aug|sept|sep|okt|nov|dec)\\.?";

// Negative lookbehind rejects '-' so Veeva job codes like SE-FCT-2025-01 or SE-11-2025 don't match.
const SPC_YEAR_MONTH_RE =
  /(?<![\p{L}\p{N}-])((?:19|20)\d{2})[-/.](0[1-9]|1[0-2])(?:[-/.](?:0[1-9]|[12]\d|3[01]))?(?![\p{L}\p{N}-])/u;
const SPC_MONTH_SLASH_YEAR_RE =
  /(?<![\p{L}\p{N}-])(0?[1-9]|1[0-2])[-/.]((?:19|20)\d{2})(?![\p{L}\p{N}-])/u;
const SPC_SWEDISH_MONTH_YEAR_RE = new RegExp(
  `(?<![\\p{L}\\p{N}])(${SWEDISH_MONTHS})\\s+((?:19|20)\\d{2})(?!\\d)`,
  "iu",
);
const SPC_YEAR_SWEDISH_MONTH_RE = new RegExp(
  `(?<!\\d)((?:19|20)\\d{2})\\s+(${SWEDISH_MONTHS})(?![\\p{L}\\p{N}])`,
  "iu",
);

const RX_RE = /(?<![\p{L}\p{N}])(?:Rx|receptbelag(?:t|da))(?![\p{L}\p{N}])/iu;
const PAREN_F_RE = /(?<![\p{L}\p{N}])\(F\)(?![\p{L}\p{N}])/u;
const EF_RE = /(?<![\p{L}\p{N}])EF(?![\p{L}\p{N}])/u;
const STANDALONE_F_RE = /(?<![\p{L}\p{N}(])F(?![\p{L}\p{N})])/u;
const SPELLED_EF_RE =
  /(?:ingår\s+(?:ej|inte)\s+i\s+(?:läkemedelsförmånerna|högkostnadsskyddet)|utan\s+förmån)/iu;
const SPELLED_PAREN_F_RE =
  /(?:begränsad\s+(?:förmån|subvention)|subventioneras\s+endast)/iu;
const SPELLED_F_RE =
  /ingår\s+i\s+(?:läkemedelsförmånerna|högkostnadsskyddet)/iu;
const LIMITATION_CUE_RE = /begräns|subventioner|endast\s+(?:för|vid)|förmån(?:en|er)?\s+gäller/iu;
const FASS_RE = /(?<![\p{L}\p{N}])(?:https?:\/\/)?(?:www\.)?fass\.se(?:\/[^\s,;)"]*)?/iu;
const TRIANGLE_RE = /[▼▾]/u;
const MONITORING_RE = /utökad\s+övervakning/iu;

export function detectLerTokens(rawText: string): LerTokenMatch {
  const text = rawText.normalize("NFC");
  const rxMatch = text.match(RX_RE);
  const hasRx = rxMatch !== null;
  const rxLabel = rxMatch
    ? /^rx$/i.test(rxMatch[0])
      ? "Rx"
      : "Receptbelagt"
    : null;

  let reimbursement: "F" | "EF" | "(F)" | null = null;
  if (PAREN_F_RE.test(text) || SPELLED_PAREN_F_RE.test(text)) {
    reimbursement = "(F)";
  } else if (EF_RE.test(text) || SPELLED_EF_RE.test(text)) {
    reimbursement = "EF";
  } else if (STANDALONE_F_RE.test(text) || SPELLED_F_RE.test(text)) {
    reimbursement = "F";
  }

  const hasParentheticalFWithoutLimitation =
    reimbursement === "(F)" && !LIMITATION_CUE_RE.test(text);
  const hasBlackTriangle = TRIANGLE_RE.test(text);
  const hasMonitoringStatement = MONITORING_RE.test(text);

  let spcDate: string | null = null;
  const ym = text.match(SPC_YEAR_MONTH_RE);
  if (ym) {
    spcDate = ym[0];
  } else {
    const my = text.match(SPC_MONTH_SLASH_YEAR_RE);
    if (my) {
      spcDate = my[0];
    } else {
      const smy = text.match(SPC_SWEDISH_MONTH_YEAR_RE);
      if (smy) {
        spcDate = smy[0];
      } else {
        const ysm = text.match(SPC_YEAR_SWEDISH_MONTH_RE);
        if (ysm) {
          spcDate = ysm[0];
        }
      }
    }
  }

  const hasFass = FASS_RE.test(text);

  return {
    hasRx,
    rxLabel,
    reimbursement,
    hasParentheticalFWithoutLimitation,
    hasBlackTriangle,
    hasMonitoringStatement,
    spcDate,
    hasFass,
  };
}

export function computeLongestContinuousVisibleSec(frames: FrameSample[]): number {
  if (frames.length === 0) return 0;
  let longest = 0;
  let currentRun = 0;

  for (let i = 0; i < frames.length; i++) {
    if (!frames[i].visible) {
      if (currentRun > longest) longest = currentRun;
      currentRun = 0;
      continue;
    }

    const prevTime = i > 0 ? frames[i - 1].timeSec : frames[i].timeSec;
    const nextTime = i < frames.length - 1 ? frames[i + 1].timeSec : frames[i].timeSec;
    const halfBefore = i > 0 ? (frames[i].timeSec - prevTime) / 2 : 0;
    const halfAfter = i < frames.length - 1 ? (nextTime - frames[i].timeSec) / 2 : 0;
    const slotDuration = halfBefore + halfAfter;

    currentRun += frames.length === 1 ? 0 : slotDuration;
  }

  if (currentRun > longest) longest = currentRun;
  return Number(longest.toFixed(2));
}

export function isAllowlistedFassUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    return host === "fass.se" || host === "www.fass.se";
  } catch {
    return false;
  }
}

export function formatTimeWindows(times: number[], maxGapSec: number): string {
  if (times.length === 0) return "";
  const sorted = [...times].sort((a, b) => a - b);
  const spans: Array<[number, number]> = [[sorted[0], sorted[0]]];
  for (let i = 1; i < sorted.length; i++) {
    const last = spans[spans.length - 1];
    if (sorted[i] - last[1] <= maxGapSec) {
      last[1] = sorted[i];
    } else {
      spans.push([sorted[i], sorted[i]]);
    }
  }
  const formatted = spans.slice(0, 4).map(([start, end]) =>
    end - start < 0.05 ? `${start.toFixed(1)}s` : `${start.toFixed(1)}s–${end.toFixed(1)}s`,
  );
  return spans.length > 4 ? `${formatted.join(", ")}, …` : formatted.join(", ");
}

export function evaluateRules(
  obs: AuditObservation,
  config: RuleConfig,
  offline: boolean,
): { status: AuditStatus; rules: RuleResult[]; infoNotes: string[] } {
  const rules: RuleResult[] = [];
  const infoNotes: string[] = [];
  const gap = Math.max(1.2, (obs.sampleIntervalSec ?? config.sampleIntervalMs / 1000) * 2.5);
  const withWhen = (base: string, times?: number[]) => {
    const w = times && times.length > 0 ? formatTimeWindows(times, gap) : "";
    return w ? `${base} @ ${w}` : base;
  };

  if (obs.pageErrors.length > 0) {
    infoNotes.push(
      `Banner runtime error(s): ${obs.pageErrors.slice(0, 3).join("; ")}`,
    );
  }

  if (!obs.minimitextFound) {
    if (obs.hasNonDomVisuals) {
      rules.push({
        id: "non_dom_text_detected",
        name: "Minimitext DOM Detection",
        status: "WARN",
        measured: "No DOM minimitext (<canvas>/<img>/<svg> present)",
        threshold: "Readable DOM text (≥2 LER keywords, ≥30 chars)",
        fixHint:
          "No readable DOM minimitext detected — text may be rasterized in canvas/image/SVG and requires manual IMA review.",
      });
    } else {
      rules.push({
        id: "minimitext_missing",
        name: "Minimitext DOM Detection",
        status: "FAIL",
        measured: "No minimitext container found",
        threshold: "≥2 Swedish LER keywords, ≥30 chars",
        fixHint:
          "Add readable HTML/CSS minimitext containing mandatory LER disclosures (e.g., Rx, F/EF, Produktresumé date, fass.se).",
      });
    }

    if (obs.blockedExternalUrls.length > 0) {
      rules.push({
        id: "external_dependency_blocked",
        name: "External Dependencies",
        status: "WARN",
        measured: `${obs.blockedExternalUrls.length} blocked request(s)`,
        threshold: "Self-contained archive",
        fixHint: `Blocked external URL(s) in isolated sandbox: ${obs.blockedExternalUrls.slice(0, 3).join(", ")}. Bundle scripts/fonts locally.`,
      });
    }

    return { status: computeOverallStatus(rules), rules, infoNotes };
  }

  // 1. Min effective rendered font size
  const fontPx = obs.minFontSizePx;
  let fontStatus: AuditStatus = "PASS";
  if (fontPx === null || fontPx < config.minFontSizePx) {
    fontStatus = "FAIL";
  } else if (fontPx < config.minFontSizePx + 1) {
    fontStatus = "WARN";
  }
  rules.push({
    id: "min_font_size",
    name: "Minimum Effective Font Size",
    status: fontStatus,
    measured:
      fontPx === null
        ? "Unknown"
        : fontStatus === "FAIL"
          ? withWhen(`${fontPx.toFixed(1)} px`, obs.failureTimes?.font)
          : `${fontPx.toFixed(1)} px`,
    threshold: `≥ ${config.minFontSizePx} px (warn < ${config.minFontSizePx + 1} px)`,
    fixHint:
      fontStatus === "PASS"
        ? "—"
        : "Increase minimitext font-size or remove parent CSS transform: scale(...) reductions so effective rendered height is at least 10 px.",
  });

  // 2. Contrast P10 (2-pass pixel diff)
  const p10 = obs.worstContrastP10;
  const contrastPass = p10 !== null && p10 >= config.minContrastRatio;
  rules.push({
    id: "min_contrast",
    name: "Minimitext Contrast (P10 WCAG 2.1)",
    status: contrastPass ? "PASS" : "FAIL",
    measured:
      p10 === null
        ? "Not visible / occluded"
        : contrastPass
          ? `${p10.toFixed(2)}:1`
          : withWhen(`${p10.toFixed(2)}:1`, obs.failureTimes?.contrast),
    threshold: `≥ ${config.minContrastRatio.toFixed(1)}:1`,
    fixHint: contrastPass
      ? "—"
      : "Darken text color or place minimitext on a solid high-contrast strip (e.g., #111111 on #ffffff).",
  });

  // 3. Longest continuous visible duration
  const longestSec = computeLongestContinuousVisibleSec(obs.frames);
  const durationPass = longestSec >= config.minVisibleDurationSec;
  rules.push({
    id: "min_visible_duration",
    name: "Continuous Visible Duration",
    status: durationPass ? "PASS" : "FAIL",
    measured: `${longestSec.toFixed(1)} s continuous`,
    threshold: `≥ ${config.minVisibleDurationSec.toFixed(1)} s`,
    fixHint: durationPass
      ? "—"
      : `Keep minimitext unoccluded and visible continuously for at least ${config.minVisibleDurationSec.toFixed(1)} s in the loop.`,
  });

  // 4. Clipping & truncation (desktop + overflow + 320px mobile)
  let clipStatus: AuditStatus = "PASS";
  if (obs.clippedDesktop || obs.clippedOverflow) {
    clipStatus = "FAIL";
  } else if (obs.clippedMobile320 && obs.dimensions.width <= 320) {
    clipStatus = "FAIL";
  } else if (obs.clippedMobile320) {
    clipStatus = "WARN";
  }
  rules.push({
    id: "no_clipping",
    name: "Viewport & Overflow Clipping",
    status: clipStatus,
    measured:
      obs.clipDetails.length > 0
        ? clipStatus === "FAIL"
          ? withWhen(obs.clipDetails.join("; "), obs.failureTimes?.clip)
          : obs.clipDetails.join("; ")
        : "No clipping detected",
    threshold: `≤ ${config.viewportClipTolerancePx} px overflow`,
    fixHint:
      clipStatus === "PASS"
        ? "—"
        : obs.clippedMobile320 && !obs.clippedDesktop && !obs.clippedOverflow && obs.dimensions.width > 320
          ? `Desktop format (${obs.dimensions.width}×${obs.dimensions.height}) exceeds 320 px mobile width — serve a ≤320 px creative for mobile placements.`
          : "Remove overflow:hidden/ellipsis truncation or reduce copy so all minimitext stays fully inside the banner bounds (and fits 320 px mobile width).",
  });

  // 5. Mandatory Swedish LER tokens
  const tokens = detectLerTokens(obs.minimitextText);

  rules.push({
    id: "ler_rx",
    name: "Prescription Status (Rx)",
    status: tokens.hasRx ? "PASS" : "FAIL",
    measured: tokens.hasRx ? `Found: ${tokens.rxLabel}` : "Missing",
    threshold: "Standalone 'Rx' or 'Receptbelagt'",
    fixHint: tokens.hasRx
      ? "—"
      : "Add the standalone prescription status marker 'Rx' (or 'Receptbelagt') in the minimitext.",
  });

  const reimbInfo = tokens.hasParentheticalFWithoutLimitation
    ? "Conditional reimbursement '(F)' detected without explicit limitation text — verify Swedish restriction wording."
    : undefined;
  if (reimbInfo) infoNotes.push(reimbInfo);
  if (tokens.hasBlackTriangle) {
    infoNotes.push(
      tokens.hasMonitoringStatement
        ? "Black inverted triangle (▼) detected with EU additional monitoring statement ('utökad övervakning')."
        : "Black inverted triangle (▼) detected — confirm additional monitoring statement ('utökad övervakning') is included per EMA/LER.",
    );
  }
  rules.push({
    id: "ler_reimbursement",
    name: "Reimbursement Status (F / EF / (F))",
    status: tokens.reimbursement ? "PASS" : "FAIL",
    measured: tokens.reimbursement ? `Found: ${tokens.reimbursement}` : "Missing",
    threshold: "Standalone F, EF, or (F)",
    fixHint: tokens.reimbursement
      ? "—"
      : "Add standalone Swedish reimbursement code: F (förmån), EF (ej förmån), or (F) (begränsad förmån).",
    info: reimbInfo,
  });

  rules.push({
    id: "ler_spc_date",
    name: "SPC / Produktresumé Revision Date",
    status: tokens.spcDate ? "PASS" : "FAIL",
    measured: tokens.spcDate ? `Found: ${tokens.spcDate}` : "Missing",
    threshold: "YYYY-MM, MM/YYYY, or Swedish month + year",
    fixHint: tokens.spcDate
      ? "—"
      : "Add the latest Produktresumé/SPC revision date (e.g., 'Produktresumé 2025-11').",
  });

  rules.push({
    id: "ler_fass_reference",
    name: "FASS Reference Text",
    status: tokens.hasFass ? "PASS" : "FAIL",
    measured: tokens.hasFass ? "Found: fass.se" : "Missing",
    threshold: "Text reference to fass.se",
    fixHint: tokens.hasFass
      ? "—"
      : "Include a clear reference to 'fass.se' in the minimitext.",
  });

  // 6. FASS link clickability
  const fassClickable = obs.fassLink.found && obs.fassLink.clickable;
  rules.push({
    id: "fass_link_clickable",
    name: "FASS Link Clickability",
    status: fassClickable ? "PASS" : "FAIL",
    measured: !obs.fassLink.found
      ? "No <a href> to fass.se"
      : obs.fassLink.clickable
        ? `Clickable (${obs.fassLink.href ?? "fass.se"})`
        : obs.fassLink.occludedBy
          ? withWhen(`Blocked by ${obs.fassLink.occludedBy}`, obs.failureTimes?.fassBlocked)
          : "FASS link was not visible during sampling",
    threshold: "Unobstructed <a href> to fass.se",
    fixHint: fassClickable
      ? "—"
      : !obs.fassLink.found
        ? "Wrap 'fass.se' in an <a href=\"https://www.fass.se/\" target=\"_blank\"> link."
        : "Ensure no transparent or full-banner clickTag overlay intercepts pointer events on the FASS link (raise z-index).",
  });

  // 7. Live FASS URL check (if run)
  if (!offline && config.checkLiveFassUrl && obs.fassLink.liveCheck?.checked) {
    const live = obs.fassLink.liveCheck;
    let liveStatus: AuditStatus = "WARN";
    if (live.ok) {
      liveStatus = "PASS";
    } else if (live.status === 404 || live.status === 410) {
      liveStatus = "FAIL";
    }
    rules.push({
      id: "fass_url_live",
      name: "Live FASS URL Check",
      status: liveStatus,
      measured: live.status
        ? `HTTP ${live.status}`
        : live.error ?? live.skippedReason ?? "Unreachable",
      threshold: "HTTP 2xx/3xx on fass.se",
      fixHint:
        liveStatus === "PASS"
          ? "—"
          : "Verify the linked fass.se URL resolves cleanly in a browser (use --offline in air-gapped CI).",
    });
  }

  // 8. Blocked external dependencies
  if (obs.blockedExternalUrls.length > 0) {
    rules.push({
      id: "external_dependency_blocked",
      name: "External Dependencies",
      status: "WARN",
      measured: `${obs.blockedExternalUrls.length} blocked request(s)`,
      threshold: "Self-contained archive",
      fixHint: `Blocked external URL(s) in isolated sandbox: ${obs.blockedExternalUrls.slice(0, 3).join(", ")}. Bundle scripts/fonts locally.`,
    });
  }

  return { status: computeOverallStatus(rules), rules, infoNotes };
}

function computeOverallStatus(rules: RuleResult[]): AuditStatus {
  if (rules.some((r) => r.status === "FAIL")) return "FAIL";
  if (rules.some((r) => r.status === "WARN")) return "WARN";
  return "PASS";
}
