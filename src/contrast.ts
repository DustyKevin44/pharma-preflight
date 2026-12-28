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
    return { changedRatio: 0, occluded: true, p10Contrast: 0, medianContrast: 0, glyphPixelCount: 0 };
  }

  const deltas = new Uint8Array(totalPixels);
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
      const pIdx = y * width + x;
      deltas[pIdx] = d;
      if (d >= 4) {
        changedIndices.push(pIdx);
      }
    }
  }

  const changedRatio = changedIndices.length / totalPixels;
  if (changedRatio < 0.005) {
    return {
      changedRatio,
      occluded: true,
      p10Contrast: 0,
      medianContrast: 0,
      glyphPixelCount: 0,
    };
  }

  // Isolate strongest glyph core pixels using a separable 9x9 local max delta filter
  // so anti-aliased fringes and thin tips at 10px are excluded without discarding gradient regions.
  const radius = 4;
  const horizMax = new Uint8Array(totalPixels);
  for (let y = 0; y < height; y++) {
    const rowOff = y * width;
    for (let x = 0; x < width; x++) {
      let m = 0;
      const xStart = Math.max(0, x - radius);
      const xEnd = Math.min(width - 1, x + radius);
      for (let nx = xStart; nx <= xEnd; nx++) {
        const nd = deltas[rowOff + nx];
        if (nd > m) m = nd;
      }
      horizMax[rowOff + x] = m;
    }
  }

  const coreIndices: number[] = [];
  for (const pIdx of changedIndices) {
    const x = pIdx % width;
    const y = (pIdx - x) / width;
    let maxLocal = 0;
    const yStart = Math.max(0, y - radius);
    const yEnd = Math.min(height - 1, y + radius);
    for (let ny = yStart; ny <= yEnd; ny++) {
      const nd = horizMax[ny * width + x];
      if (nd > maxLocal) maxLocal = nd;
    }
    if (deltas[pIdx] >= 0.85 * maxLocal) {
      coreIndices.push(pIdx);
    }
  }

  const sampleIndices = coreIndices.length >= 10 ? coreIndices : changedIndices;
  const ratios: number[] = [];

  for (const pIdx of sampleIndices) {
    const x = pIdx % width;
    const y = (pIdx - x) / width;
    const idxA = (y * a.width + x) * 4;
    const idxB = (y * b.width + x) * 4;
    const ratio = contrastRatio(
      [a.data[idxA], a.data[idxA + 1], a.data[idxA + 2]],
      [b.data[idxB], b.data[idxB + 1], b.data[idxB + 2]],
    );
    ratios.push(ratio);
  }

  ratios.sort((r1, r2) => r1 - r2);
  const n = ratios.length;
  const p10Contrast = ratios[Math.floor(0.1 * (n - 1))];
  const medianContrast = ratios[Math.floor(0.5 * (n - 1))];

  return {
    changedRatio,
    occluded: false,
    p10Contrast,
    medianContrast,
    glyphPixelCount: n,
  };
}
