import { PNG } from "pngjs";
import { ContrastSample } from "./types.js";

export function srgbToLinear(channel: number): number {
  const v = channel / 255;
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

export function relativeLuminance(rgb: [number, number, number]): number {
  const r = srgbToLinear(rgb[0]);
  const g = srgbToLinear(rgb[1]);
  const b = srgbToLinear(rgb[2]);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrastRatio(
  fg: [number, number, number],
  bg: [number, number, number],
): number {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

export function diffAndMeasureContrast(pngA: Buffer, pngB: Buffer): ContrastSample {
  const a = PNG.sync.read(pngA);
  const b = PNG.sync.read(pngB);
  const width = Math.min(a.width, b.width);
  const height = Math.min(a.height, b.height);
  const totalPixels = width * height;

  if (totalPixels === 0) {
    return { changedRatio: 0, occluded: true, p10Contrast: 0 };
  }

  const scores = new Float32Array(totalPixels);
  const changedIndices: number[] = [];

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idxA = (y * a.width + x) * 4;
      const idxB = (y * b.width + x) * 4;
      const d = Math.max(
        Math.abs(a.data[idxA] - b.data[idxB]),
        Math.abs(a.data[idxA + 1] - b.data[idxB + 1]),
        Math.abs(a.data[idxA + 2] - b.data[idxB + 2]),
      );
      if (d >= 4) {
        const pIdx = y * width + x;
        changedIndices.push(pIdx);
        scores[pIdx] =
          contrastRatio(
            [a.data[idxA], a.data[idxA + 1], a.data[idxA + 2]],
            [b.data[idxB], b.data[idxB + 1], b.data[idxB + 2]],
          ) - 1;
      }
    }
  }

  const changedRatio = changedIndices.length / totalPixels;
  if (changedRatio < 0.005) {
    return {
      changedRatio,
      occluded: true,
      p10Contrast: 0,
    };
  }

  // Score glyph spines by WCAG contrast excess (contrastRatio - 1) over a separable
  // 13x13 local max window so ClearType single-subpixel fringes are excluded accurately.
  const radius = 6;
  const horizMax = new Float32Array(totalPixels);
  for (let y = 0; y < height; y++) {
    const rowOff = y * width;
    for (let x = 0; x < width; x++) {
      let m = 0;
      const xStart = Math.max(0, x - radius);
      const xEnd = Math.min(width - 1, x + radius);
      for (let nx = xStart; nx <= xEnd; nx++) {
        const s = scores[rowOff + nx];
        if (s > m) m = s;
      }
      horizMax[rowOff + x] = m;
    }
  }

  const coreRatios: number[] = [];
  for (const pIdx of changedIndices) {
    const x = pIdx % width;
    const y = (pIdx - x) / width;
    let maxLocal = 0;
    const yStart = Math.max(0, y - radius);
    const yEnd = Math.min(height - 1, y + radius);
    for (let ny = yStart; ny <= yEnd; ny++) {
      const s = horizMax[ny * width + x];
      if (s > maxLocal) maxLocal = s;
    }
    if (maxLocal > 0 && scores[pIdx] >= 0.9 * maxLocal) {
      coreRatios.push(scores[pIdx] + 1);
    }
  }

  const ratios =
    coreRatios.length >= 10
      ? coreRatios
      : changedIndices.map((pIdx) => scores[pIdx] + 1);

  ratios.sort((r1, r2) => r1 - r2);
  const n = ratios.length;
  const p10Contrast = n > 0 ? ratios[Math.floor(0.1 * (n - 1))] : 0;

  return {
    changedRatio,
    occluded: false,
    p10Contrast,
  };
}
