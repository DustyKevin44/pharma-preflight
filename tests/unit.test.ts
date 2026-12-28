import JSZip from "jszip";
import { PNG } from "pngjs";
import { describe, expect, it } from "vitest";
import { contrastRatio, diffAndMeasureContrast, relativeLuminance } from "../src/contrast.js";
import {
  computeLongestContinuousVisibleSec,
  detectLerTokens,
  isAllowlistedFassUrl,
} from "../src/rules.js";
import { FrameSample, UnpackError } from "../src/types.js";
import { lookupAsset, MAX_ZIP_BYTES, parseAdSizeMeta, unpackZip } from "../src/unpack.js";

function makeSolidPng(
  width: number,
  height: number,
  bg: [number, number, number],
  fg?: [number, number, number],
): Buffer {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      const useFg = fg && y >= 4 && y <= 14 && x >= 4 && x <= 20;
      const c = useFg ? fg : bg;
      png.data[idx] = c[0];
      png.data[idx + 1] = c[1];
      png.data[idx + 2] = c[2];
      png.data[idx + 3] = 255;
    }
  }
  return PNG.sync.write(png);
}

describe("contrast.ts", () => {
  it("computes WCAG 2.1 relative luminance and contrast ratio accurately", () => {
    expect(relativeLuminance([0, 0, 0])).toBeCloseTo(0, 5);
    expect(relativeLuminance([255, 255, 255])).toBeCloseTo(1, 5);
    expect(contrastRatio([0, 0, 0], [255, 255, 255])).toBeCloseTo(21, 1);
    expect(contrastRatio([168, 168, 168], [255, 255, 255])).toBeLessThan(3);
  });

  it("detects high contrast, low contrast, and occlusion via 2-pass PNG diff", () => {
    const bg = makeSolidPng(40, 20, [255, 255, 255]);
    const highFg = makeSolidPng(40, 20, [255, 255, 255], [17, 17, 17]);
    const lowFg = makeSolidPng(40, 20, [255, 255, 255], [168, 168, 168]);

    const high = diffAndMeasureContrast(highFg, bg);
    expect(high.occluded).toBe(false);
    expect(high.p10Contrast).toBeGreaterThan(15);

    const low = diffAndMeasureContrast(lowFg, bg);
    expect(low.occluded).toBe(false);
    expect(low.p10Contrast).toBeLessThan(3);

    const same = diffAndMeasureContrast(bg, bg);
    expect(same.occluded).toBe(true);
    expect(same.changedRatio).toBe(0);
  });
});

describe("unpack.ts", () => {
  it("rejects payloads over 10 MB before unzipping", async () => {
    const huge = Buffer.alloc(MAX_ZIP_BYTES + 1);
    await expect(unpackZip(huge)).rejects.toMatchObject({ code: "PAYLOAD_TOO_LARGE" });
  });

  it("rejects corrupt, empty, and HTML-less archives", async () => {
    await expect(unpackZip(Buffer.from("not-a-zip"))).rejects.toMatchObject({
      code: "INVALID_ZIP",
    });

    const empty = await new JSZip().generateAsync({ type: "nodebuffer" });
    await expect(unpackZip(empty)).rejects.toMatchObject({ code: "EMPTY_ARCHIVE" });

    const noHtml = new JSZip();
    noHtml.file("notes.txt", "hello");
    const noHtmlBuf = await noHtml.generateAsync({ type: "nodebuffer" });
    await expect(unpackZip(noHtmlBuf)).rejects.toMatchObject({ code: "MISSING_HTML" });
  });

  it("rejects zip-slip paths and symlinks", async () => {
    const slip = new JSZip();
    slip.file("../evil.html", "<h1>bad</h1>");
    const slipBuf = await slip.generateAsync({ type: "nodebuffer" });
    await expect(unpackZip(slipBuf)).rejects.toMatchObject({ code: "ZIP_SLIP" });

    const abs = new JSZip();
    abs.file("/etc/passwd", "x");
    const absBuf = await abs.generateAsync({ type: "nodebuffer" });
    await expect(unpackZip(absBuf)).rejects.toMatchObject({ code: "ZIP_SLIP" });

    const sym = new JSZip();
    sym.file("index.html", "target.html", { unixPermissions: 0o120777 });
    const symBuf = await sym.generateAsync({ type: "nodebuffer", platform: "UNIX" });
    await expect(unpackZip(symBuf)).rejects.toBeInstanceOf(UnpackError);
  });

  it("rejects archives exceeding 100 files", async () => {
    const zip = new JSZip();
    for (let i = 0; i < 101; i++) {
      zip.file(`f${i}.txt`, "x");
    }
    const buf = await zip.generateAsync({ type: "nodebuffer" });
    await expect(unpackZip(buf)).rejects.toMatchObject({ code: "TOO_MANY_FILES" });
  });

  it("ignores __MACOSX/.DS_Store, selects shallowest HTML, and resolves assets case-insensitively", async () => {
    const zip = new JSZip();
    zip.file("__MACOSX/._index.html", "junk");
    zip.file(".DS_Store", "junk");
    zip.file("sub/nested.html", "<html></html>");
    zip.file(
      "index.html",
      '<meta content="height=600,width=300" name="ad.size"><html><body>ok</body></html>',
    );
    zip.file("Assets/Logo.SVG", "<svg/>");

    const buf = await zip.generateAsync({ type: "nodebuffer" });
    const res = await unpackZip(buf);

    expect(res.entryHtml).toBe("index.html");
    expect(res.dimensions).toEqual({ width: 300, height: 600, source: "meta" });
    expect(lookupAsset(res, "assets/logo.svg?v=123")?.mime).toBe("image/svg+xml");
  });

  it("parses ad.size meta tags with fallback", () => {
    expect(parseAdSizeMeta('<meta name="ad.size" content="width=728,height=90">')).toEqual({
      width: 728,
      height: 90,
      source: "meta",
    });
    expect(parseAdSizeMeta("<html></html>")).toEqual({
      width: 300,
      height: 250,
      source: "fallback",
    });
  });
});

describe("rules.ts", () => {
  it("matches strict Swedish LER tokens including NFC normalization", () => {
    const nfdText = "Produktresume\u0301 november 2025. Rx, (F). Se fass.se ▼".normalize("NFD");
    const tokens = detectLerTokens(nfdText);
    expect(tokens.hasRx).toBe(true);
    expect(tokens.reimbursement).toBe("(F)");
    expect(tokens.hasParentheticalFWithoutLimitation).toBe(true);
    expect(tokens.hasBlackTriangle).toBe(true);
    expect(tokens.spcDate).toMatch(/november\s+2025/i);
    expect(tokens.hasFass).toBe(true);
  });

  it("rejects partial word matches and invalid SPC dates", () => {
    const bad = detectLerTokens("Profix EFRA Fakta 2025-13 bare 2025");
    expect(bad.hasRx).toBe(false);
    expect(bad.reimbursement).toBeNull();
    expect(bad.spcDate).toBeNull();
    expect(bad.hasFass).toBe(false);
  });

  it("accepts EF, F, YYYY-MM, MM/YYYY, and abbreviated Swedish months", () => {
    expect(detectLerTokens("EF 04/2025").reimbursement).toBe("EF");
    expect(detectLerTokens("EF 04/2025").spcDate).toBe("04/2025");
    expect(detectLerTokens("F okt. 2024").spcDate).toMatch(/okt\.?\s+2024/i);
  });

  it("computes longest continuous visible run (not fragmented flicker)", () => {
    const frames: FrameSample[] = [
      { timeSec: 0.0, domVisible: true, pixelVisible: true, visible: true, bbox: null },
      { timeSec: 0.5, domVisible: true, pixelVisible: true, visible: true, bbox: null },
      { timeSec: 1.0, domVisible: false, pixelVisible: false, visible: false, bbox: null },
      { timeSec: 1.5, domVisible: true, pixelVisible: true, visible: true, bbox: null },
      { timeSec: 2.0, domVisible: true, pixelVisible: true, visible: true, bbox: null },
      { timeSec: 2.5, domVisible: true, pixelVisible: true, visible: true, bbox: null },
      { timeSec: 3.0, domVisible: false, pixelVisible: false, visible: false, bbox: null },
    ];
    expect(computeLongestContinuousVisibleSec(frames)).toBeCloseTo(1.5, 1);
  });

  it("strictly allowlists https fass.se URLs", () => {
    expect(isAllowlistedFassUrl("https://fass.se/LIF/product")).toBe(true);
    expect(isAllowlistedFassUrl("https://www.fass.se/")).toBe(true);
    expect(isAllowlistedFassUrl("http://www.fass.se/")).toBe(false);
    expect(isAllowlistedFassUrl("https://evil-fass.se/")).toBe(false);
    expect(isAllowlistedFassUrl("http://127.0.0.1:3000/api/config")).toBe(false);
  });
});
