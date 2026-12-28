export type AuditStatus = "PASS" | "WARN" | "FAIL";

export interface RuleConfig {
  minFontSizePx: number;
  minContrastRatio: number;
  minVisibleDurationSec: number;
  sampleIntervalMs: number;
  maxDurationSec: number;
  viewportClipTolerancePx: number;
  minimitextKeywords: string[];
  checkLiveFassUrl: boolean;
}

export interface RuleResult {
  id: string;
  name: string;
  status: AuditStatus;
  measured: string;
  threshold: string;
  fixHint: string;
  info?: string;
}

export interface UnpackedFile {
  path: string;
  data: Buffer;
  mime: string;
}

export interface BannerDimensions {
  width: number;
  height: number;
  source: "meta" | "fallback";
}

export interface UnpackResult {
  entryHtml: string;
  entryDir: string;
  files: Map<string, UnpackedFile>;
  totalBytes: number;
  fileCount: number;
  dimensions: BannerDimensions;
}

export type UnpackErrorCode =
  | "PAYLOAD_TOO_LARGE"
  | "INVALID_ZIP"
  | "EMPTY_ARCHIVE"
  | "TOO_MANY_FILES"
  | "UNCOMPRESSED_TOO_LARGE"
  | "ZIP_SLIP"
  | "SYMLINK_REJECTED"
  | "MISSING_HTML";

export class UnpackError extends Error {
  readonly statusCode = 400;
  readonly code: UnpackErrorCode;

  constructor(code: UnpackErrorCode, message: string) {
    super(message);
    this.name = "UnpackError";
    this.code = code;
  }
}

export class QueueFullError extends Error {
  readonly statusCode = 429;
  readonly code = "QUEUE_FULL";

  constructor(message = "Audit queue is full. Please retry shortly.") {
    super(message);
    this.name = "QueueFullError";
  }
}

export interface ContrastSample {
  changedRatio: number;
  occluded: boolean;
  p10Contrast: number;
  medianContrast: number;
  glyphPixelCount: number;
}

export interface BBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface FrameSample {
  timeSec: number;
  domVisible: boolean;
  pixelVisible: boolean;
  visible: boolean;
  bbox: BBox | null;
  contrastP10?: number;
  changedRatio?: number;
  minFontSizePx?: number;
  clippedViewport?: boolean;
  clippedOverflow?: boolean;
}

export interface LiveCheckResult {
  checked: boolean;
  ok: boolean;
  status?: number;
  error?: string;
  skippedReason?: string;
}

export interface FassLinkInfo {
  found: boolean;
  href: string | null;
  clickable: boolean;
  occludedBy?: string;
  hasClickTag: boolean;
  liveCheck?: LiveCheckResult;
}

export interface AuditObservation {
  dimensions: { width: number; height: number };
  minimitextFound: boolean;
  minimitextText: string;
  hasNonDomVisuals: boolean;
  frames: FrameSample[];
  minFontSizePx: number | null;
  worstContrastP10: number | null;
  clippedDesktop: boolean;
  clippedOverflow: boolean;
  clippedMobile320: boolean;
  clipDetails: string[];
  fassLink: FassLinkInfo;
  blockedExternalUrls: string[];
  pageErrors: string[];
}

export interface AuditScreenshot {
  label: "best" | "worst";
  timeSec: number;
  contrastP10?: number;
  dataUrl: string;
  bbox?: BBox | null;
}

export interface AuditReport {
  status: AuditStatus;
  dimensions: { width: number; height: number };
  durationMs: number;
  offline: boolean;
  config: RuleConfig;
  rules: RuleResult[];
  timeline: Array<{ timeSec: number; visible: boolean; contrastP10?: number }>;
  screenshots: AuditScreenshot[];
  minimitextExcerpt: string;
  blockedExternalUrls: string[];
  infoNotes: string[];
}
