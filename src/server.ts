import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import {
  auditZipBuffer,
  closeAuditEngine,
  getSessionFile,
  setExternalServerPort,
} from "./audit.js";
import { loadDefaultConfig } from "./rules.js";
import { QueueFullError, RuleConfig, UnpackError } from "./types.js";
import { MAX_ZIP_BYTES } from "./unpack.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const PUBLIC_INDEX_PATH = path.join(ROOT_DIR, "public", "index.html");
const FIXTURES_DIR = path.join(ROOT_DIR, "fixtures");

const SAMPLE_ALLOWLIST: Record<string, string> = {
  "pass-standard-300x250": "pass-standard-300x250.zip",
  "fail-too-brief": "fail-too-brief.zip",
  "fail-low-contrast": "fail-low-contrast.zip",
  "fail-css-scaled-font": "fail-css-scaled-font.zip",
  "fail-occluded-overlay": "fail-occluded-overlay.zip",
  "warn-canvas-only": "warn-canvas-only.zip",
};

const app = new Hono();

app.get("/", (c) => {
  const html = fs.readFileSync(PUBLIC_INDEX_PATH, "utf8");
  return c.html(html);
});

app.get("/api/config", (c) => {
  return c.json(loadDefaultConfig());
});

app.get("/api/samples/:name", (c) => {
  const name = c.req.param("name");
  const filename = SAMPLE_ALLOWLIST[name];
  if (!filename) {
    return c.json({ error: "Sample not found" }, 404);
  }
  const fullPath = path.join(FIXTURES_DIR, filename);
  if (!fs.existsSync(fullPath)) {
    return c.json({ error: "Sample file missing — run npm run build-fixtures" }, 404);
  }
  const buf = fs.readFileSync(fullPath);
  return new Response(buf, {
    status: 200,
    headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Cache-Control": "no-store",
    },
  });
});

app.post("/api/audit", async (c) => {
  const clHeader = c.req.header("content-length");
  if (clHeader) {
    const cl = Number.parseInt(clHeader, 10);
    if (Number.isFinite(cl) && cl > MAX_ZIP_BYTES + 256 * 1024) {
      return c.json(
        { error: `Payload too large. Maximum archive size is ${Math.round(MAX_ZIP_BYTES / (1024 * 1024))} MB.` },
        400,
      );
    }
  }

  let formData: FormData;
  try {
    formData = await c.req.formData();
  } catch {
    return c.json({ error: "Expected multipart/form-data with a 'file' field." }, 400);
  }

  const file = formData.get("file");
  if (!file || !(file instanceof File)) {
    return c.json({ error: "Missing .zip file in 'file' form field." }, 400);
  }

  if (file.size > MAX_ZIP_BYTES) {
    return c.json(
      { error: `Archive exceeds maximum upload size of ${Math.round(MAX_ZIP_BYTES / (1024 * 1024))} MB.` },
      400,
    );
  }

  const offlineQuery = c.req.query("offline");
  const offlineField = formData.get("offline");
  const offline =
    offlineQuery === "true" ||
    offlineQuery === "1" ||
    offlineField === "true" ||
    offlineField === "1";

  let configOverrides: Partial<RuleConfig> | null = null;
  const configField = formData.get("config");
  if (typeof configField === "string" && configField.trim().length > 0) {
    try {
      configOverrides = JSON.parse(configField) as Partial<RuleConfig>;
    } catch {
      return c.json({ error: "Invalid JSON in 'config' field." }, 400);
    }
  }

  const zipBuffer = Buffer.from(await file.arrayBuffer());

  try {
    const report = await auditZipBuffer(zipBuffer, { offline, configOverrides });
    return c.json(report, 200);
  } catch (err) {
    if (err instanceof UnpackError) {
      return c.json({ error: err.message, code: err.code }, 400);
    }
    if (err instanceof QueueFullError) {
      return c.json({ error: err.message, code: err.code }, 429);
    }
    const message = err instanceof Error ? err.message : "Internal audit error";
    return c.json({ error: message }, 500);
  }
});

app.get("/s/:uuid/*", (c) => {
  const uuid = c.req.param("uuid");
  const url = new URL(c.req.url);
  const prefix = `/s/${uuid}/`;
  const subPath = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : "";
  const file = getSessionFile(uuid, subPath);
  if (!file) {
    return c.text("Not found", 404);
  }
  return new Response(new Uint8Array(file.data), {
    status: 200,
    headers: {
      "Content-Type": file.mime,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
});

const port = Number.parseInt(process.env.PORT ?? "3000", 10);
setExternalServerPort(port);

const server = serve(
  {
    fetch: app.fetch,
    port,
    hostname: "0.0.0.0",
  },
  (info) => {
    console.log(`pharma-preflight listening on http://localhost:${info.port}`);
  },
);

async function shutdown(): Promise<void> {
  server.close();
  await closeAuditEngine();
  process.exit(0);
}

process.on("SIGINT", () => {
  void shutdown();
});
process.on("SIGTERM", () => {
  void shutdown();
});
