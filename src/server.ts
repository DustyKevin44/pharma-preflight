import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import {
  auditZipBuffer,
  closeAuditEngine,
  getSessionFile,
  setExternalServerPort,
} from "./audit.js";
import { loadDefaultConfig } from "./rules.js";
import { QueueFullError, RuleConfig, UnpackError } from "./types.js";
import { MAX_ZIP_BYTES, unpackZip } from "./unpack.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const PUBLIC_INDEX_PATH = path.join(ROOT_DIR, "public", "index.html");
const FIXTURES_DIR = path.join(ROOT_DIR, "fixtures");
const INDEX_HTML = fs.readFileSync(PUBLIC_INDEX_PATH, "utf8");

const SAMPLE_ALLOWLIST: Record<string, string> = {
  "pass-standard-300x250": "pass-standard-300x250.zip",
  "fail-too-brief": "fail-too-brief.zip",
  "fail-low-contrast": "fail-low-contrast.zip",
  "fail-css-scaled-font": "fail-css-scaled-font.zip",
  "fail-occluded-overlay": "fail-occluded-overlay.zip",
  "warn-canvas-only": "warn-canvas-only.zip",
};

export const app = new Hono();

app.get("/", (c) => {
  return c.html(INDEX_HTML);
});

app.get("/api/config", (c) => {
  return c.json(loadDefaultConfig());
});

app.get("/api/samples/:name", async (c) => {
  const name = c.req.param("name");
  const filename = SAMPLE_ALLOWLIST[name];
  if (!filename) {
    return c.json({ error: "Sample not found" }, 404);
  }
  const fullPath = path.join(FIXTURES_DIR, filename);
  try {
    const buf = await fs.promises.readFile(fullPath);
    return new Response(new Uint8Array(buf), {
      status: 200,
      headers: {
        "Content-Type": "application/zip",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Cache-Control": "no-store",
      },
    });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return c.json({ error: "Sample file missing — run npm run build-fixtures" }, 404);
    }
    throw err;
  }
});

app.get("/api/samples/:name/preview", async (c) => {
  const name = c.req.param("name");
  const filename = SAMPLE_ALLOWLIST[name];
  if (!filename) {
    return c.text("Sample not found", 404);
  }
  const fullPath = path.join(FIXTURES_DIR, filename);
  try {
    const buf = await fs.promises.readFile(fullPath);
    const unpacked = await unpackZip(buf);
    const entry = unpacked.files.get(unpacked.entryHtml.toLowerCase());
    if (!entry) return c.text("Sample HTML missing", 404);
    return new Response(new Uint8Array(entry.data), {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy":
          "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:;",
      },
    });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return c.text("Sample file missing — run npm run build-fixtures", 404);
    }
    throw err;
  }
});

app.post(
  "/api/audit",
  bodyLimit({
    maxSize: MAX_ZIP_BYTES + 256 * 1024,
    onError: (c) =>
      c.json(
        {
          error: `Payload too large. Maximum archive size is ${Math.round(MAX_ZIP_BYTES / (1024 * 1024))} MB.`,
          code: "PAYLOAD_TOO_LARGE",
        },
        400,
      ),
  }),
  async (c) => {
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
        {
          error: `Archive exceeds maximum upload size of ${Math.round(MAX_ZIP_BYTES / (1024 * 1024))} MB.`,
          code: "PAYLOAD_TOO_LARGE",
        },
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

    if (c.req.header("accept")?.includes("application/x-ndjson")) {
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          const send = (payload: unknown) => {
            controller.enqueue(encoder.encode(`${JSON.stringify(payload)}\n`));
          };
          try {
            const report = await auditZipBuffer(zipBuffer, {
              offline,
              configOverrides,
              onProgress: (step, pct) => send({ type: "progress", step, pct }),
            });
            send({ type: "result", report });
          } catch (err) {
            if (err instanceof UnpackError || err instanceof QueueFullError) {
              send({ type: "error", error: err.message, code: err.code });
            } else {
              send({
                type: "error",
                error: err instanceof Error ? err.message : "Internal audit error",
              });
            }
          } finally {
            controller.close();
          }
        },
      });
      return new Response(stream, {
        status: 200,
        headers: {
          "Content-Type": "application/x-ndjson; charset=utf-8",
          "Cache-Control": "no-store",
        },
      });
    }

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
  },
);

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

const isMainModule =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  const port = Number.parseInt(process.env.PORT ?? "3000", 10);
  const server = serve(
    {
      fetch: app.fetch,
      port,
      hostname: "0.0.0.0",
    },
    (info) => {
      setExternalServerPort(info.port);
      console.log(`pharma-preflight listening on http://localhost:${info.port}`);
    },
  );

  const shutdown = async (): Promise<void> => {
    server.close();
    await closeAuditEngine();
    process.exit(0);
  };

  process.on("SIGINT", () => {
    void shutdown();
  });
  process.on("SIGTERM", () => {
    void shutdown();
  });
}
