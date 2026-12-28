import path from "node:path";
import JSZip from "jszip";
import { BannerDimensions, UnpackError, UnpackResult, UnpackedFile } from "./types.js";

export const MAX_ZIP_BYTES = 10 * 1024 * 1024;
export const MAX_UNCOMPRESSED_BYTES = 25 * 1024 * 1024;
export const MAX_FILES = 100;

const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".xml": "application/xml; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

function getMime(filePath: string): string {
  const ext = path.posix.extname(filePath).toLowerCase();
  return MIME_BY_EXT[ext] ?? "application/octet-stream";
}

function shouldIgnoreEntry(normalizedPath: string): boolean {
  if (normalizedPath.startsWith("__MACOSX/") || normalizedPath.includes("/__MACOSX/")) {
    return true;
  }
  const base = path.posix.basename(normalizedPath);
  return base === ".DS_Store";
}

function isSymlink(unixPermissions: number | string | null | undefined): boolean {
  if (typeof unixPermissions !== "number") return false;
  return (
    (unixPermissions & 0o170000) === 0o120000 ||
    ((unixPermissions >>> 16) & 0o170000) === 0o120000
  );
}

function validateAndNormalizePath(rawName: string): string {
  const slashed = rawName.replaceAll("\\", "/");
  if (slashed.includes("\0") || slashed.includes(":") || slashed.startsWith("/")) {
    throw new UnpackError("ZIP_SLIP", `Unsafe path rejected in archive: ${rawName}`);
  }
  const segments = slashed.split("/");
  const clean: string[] = [];
  for (const seg of segments) {
    if (seg === "..") {
      throw new UnpackError("ZIP_SLIP", `Path traversal rejected in archive: ${rawName}`);
    }
    if (seg === "" || seg === ".") continue;
    clean.push(seg);
  }
  return clean.join("/");
}

function readEntryWithLimit(
  entry: JSZip.JSZipObject,
  currentTotal: number,
  limitBytes: number,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let runningTotal = currentTotal;
    let settled = false;

    const stream = entry.nodeStream("nodebuffer");

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      const destroyable = stream as unknown as { destroy?: () => void };
      if (typeof destroyable.destroy === "function") {
        destroyable.destroy();
      }
      reject(err);
    };

    stream.on("data", (chunk: Buffer) => {
      if (settled) return;
      runningTotal += chunk.byteLength;
      if (runningTotal > limitBytes) {
        fail(
          new UnpackError(
            "UNCOMPRESSED_TOO_LARGE",
            `Archive exceeds uncompressed size limit of ${Math.round(limitBytes / (1024 * 1024))} MB.`,
          ),
        );
        return;
      }
      chunks.push(chunk);
    });

    stream.on("error", (err: Error) => {
      fail(new UnpackError("INVALID_ZIP", `Corrupt zip entry "${entry.name}": ${err.message}`));
    });

    stream.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
  });
}

export function parseAdSizeMeta(html: string): BannerDimensions {
  const metaTags = html.match(/<meta\b[^>]*>/gi) ?? [];
  for (const tag of metaTags) {
    if (!/\bname\s*=\s*["']?ad\.size["']?/i.test(tag)) continue;
    const contentMatch = tag.match(/\bcontent\s*=\s*["']([^"']+)["']/i);
    if (!contentMatch) continue;
    const content = contentMatch[1];
    const widthMatch = content.match(/\bwidth\s*=\s*(\d+)/i);
    const heightMatch = content.match(/\bheight\s*=\s*(\d+)/i);
    if (widthMatch && heightMatch) {
      const width = Number.parseInt(widthMatch[1], 10);
      const height = Number.parseInt(heightMatch[1], 10);
      if (width >= 50 && width <= 2000 && height >= 50 && height <= 2000) {
        return { width, height, source: "meta" };
      }
    }
  }
  return { width: 300, height: 250, source: "fallback" };
}

function findEntryHtml(htmlPaths: string[]): string {
  const sorted = [...htmlPaths].sort((a, b) => {
    const depthA = a.split("/").length;
    const depthB = b.split("/").length;
    if (depthA !== depthB) return depthA - depthB;
    const isIndexA = path.posix.basename(a).toLowerCase() === "index.html" ? 0 : 1;
    const isIndexB = path.posix.basename(b).toLowerCase() === "index.html" ? 0 : 1;
    if (isIndexA !== isIndexB) return isIndexA - isIndexB;
    return a.localeCompare(b);
  });
  return sorted[0];
}

export async function unpackZip(zipBuffer: Buffer): Promise<UnpackResult> {
  if (zipBuffer.byteLength > MAX_ZIP_BYTES) {
    throw new UnpackError(
      "PAYLOAD_TOO_LARGE",
      `Archive exceeds maximum upload size of ${Math.round(MAX_ZIP_BYTES / (1024 * 1024))} MB.`,
    );
  }

  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(zipBuffer);
  } catch (err) {
    const message = err instanceof Error ? err.message : "unknown error";
    throw new UnpackError("INVALID_ZIP", `Invalid or corrupt ZIP archive: ${message}`);
  }

  const files = new Map<string, UnpackedFile>();
  const htmlPaths: string[] = [];
  let fileCount = 0;
  let totalBytes = 0;

  for (const [rawName, entry] of Object.entries(zip.files)) {
    const slashed = rawName.replaceAll("\\", "/");
    if (shouldIgnoreEntry(slashed)) continue;

    if (isSymlink(entry.unixPermissions)) {
      throw new UnpackError("SYMLINK_REJECTED", `Symbolic link rejected in archive: ${rawName}`);
    }

    const normPath = validateAndNormalizePath(rawName);
    if (!normPath || entry.dir) continue;

    fileCount += 1;
    if (fileCount > MAX_FILES) {
      throw new UnpackError("TOO_MANY_FILES", `Archive exceeds maximum file limit of ${MAX_FILES}.`);
    }

    const data = await readEntryWithLimit(entry, totalBytes, MAX_UNCOMPRESSED_BYTES);
    totalBytes += data.byteLength;

    files.set(normPath.toLowerCase(), {
      path: normPath,
      data,
      mime: getMime(normPath),
    });

    const ext = path.posix.extname(normPath).toLowerCase();
    if (ext === ".html" || ext === ".htm") {
      htmlPaths.push(normPath);
    }
  }

  if (fileCount === 0) {
    throw new UnpackError("EMPTY_ARCHIVE", "ZIP archive contains no usable files.");
  }

  if (htmlPaths.length === 0) {
    throw new UnpackError("MISSING_HTML", "ZIP archive does not contain an HTML entry file.");
  }

  const entryHtml = findEntryHtml(htmlPaths);
  const entryDir = path.posix.dirname(entryHtml) === "." ? "" : path.posix.dirname(entryHtml);
  const entryFile = files.get(entryHtml.toLowerCase());
  const htmlText = entryFile ? entryFile.data.toString("utf8") : "";
  const dimensions = parseAdSizeMeta(htmlText);

  return {
    entryHtml,
    entryDir,
    files,
    totalBytes,
    fileCount,
    dimensions,
  };
}

export function lookupAsset(unpacked: UnpackResult, rawSubPath: string): UnpackedFile | null {
  const withoutQuery = rawSubPath.split("?")[0].split("#")[0];
  let decoded = withoutQuery;
  try {
    decoded = decodeURIComponent(withoutQuery);
  } catch {
    return null;
  }

  const slashed = decoded.replaceAll("\\", "/").replace(/^\/+/, "");
  if (slashed.includes("\0")) return null;

  const segments = slashed.split("/");
  const clean: string[] = [];
  for (const seg of segments) {
    if (seg === "..") return null;
    if (seg === "" || seg === ".") continue;
    clean.push(seg);
  }
  const normalized = clean.join("/");
  if (!normalized) {
    return unpacked.files.get(unpacked.entryHtml.toLowerCase()) ?? null;
  }
  return unpacked.files.get(normalized.toLowerCase()) ?? null;
}
