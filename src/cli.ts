import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { auditZipBuffer, closeAuditEngine } from "./audit.js";
import { AuditReport, RuleConfig } from "./types.js";

function printTable(report: AuditReport): void {
  console.log(
    `\npharma-preflight | ${report.status} | ${report.dimensions.width}x${report.dimensions.height} | ${report.durationMs} ms${report.offline ? " | offline" : ""}`,
  );
  console.log("-".repeat(78));
  for (const r of report.rules) {
    const status = r.status.padEnd(4);
    console.log(`${status}  ${r.name.padEnd(36)}  ${r.measured}  (${r.threshold})`);
    if (r.status !== "PASS" && r.fixHint && r.fixHint !== "—") {
      console.log(`      Fix: ${r.fixHint}`);
    }
    if (r.info) {
      console.log(`      Info: ${r.info}`);
    }
  }
  console.log("");
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      offline: { type: "boolean", default: false },
      url: { type: "string" },
      config: { type: "string" },
      json: { type: "boolean", default: false },
    },
  });

  const zipPath = positionals[0];
  if (!zipPath || !fs.existsSync(zipPath)) {
    console.error("Usage: npm run audit -- <banner.zip> [--offline] [--url <baseUrl>] [--config <path>] [--json]");
    process.exit(2);
  }

  let configOverrides: Partial<RuleConfig> | null = null;
  if (values.config) {
    try {
      configOverrides = JSON.parse(fs.readFileSync(values.config, "utf8")) as Partial<RuleConfig>;
    } catch (err) {
      console.error(`Invalid --config file: ${err instanceof Error ? err.message : err}`);
      process.exit(2);
    }
  }

  const zipBuffer = fs.readFileSync(zipPath);
  let report: AuditReport;

  if (values.url) {
    const endpoint = `${values.url.replace(/\/+$/, "")}/api/audit${values.offline ? "?offline=true" : ""}`;
    const form = new FormData();
    form.append("file", new Blob([zipBuffer], { type: "application/zip" }), path.basename(zipPath));
    if (values.offline) form.append("offline", "true");
    if (configOverrides) form.append("config", JSON.stringify(configOverrides));
    const res = await fetch(endpoint, { method: "POST", body: form });
    if (!res.ok) {
      const body = await res.text();
      console.error(`Server returned HTTP ${res.status}: ${body}`);
      process.exit(2);
    }
    report = (await res.json()) as AuditReport;
  } else {
    try {
      report = await auditZipBuffer(zipBuffer, { offline: values.offline, configOverrides });
    } finally {
      await closeAuditEngine();
    }
  }

  if (values.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printTable(report);
  }

  process.exit(report.status === "FAIL" ? 1 : 0);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(2);
});
