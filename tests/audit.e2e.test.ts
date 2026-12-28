import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { auditZipBuffer, closeAuditEngine } from "../src/audit.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const FIXTURES_DIR = path.join(ROOT_DIR, "fixtures");

function readFixture(name: string): Buffer {
  return fs.readFileSync(path.join(FIXTURES_DIR, name));
}

function runCli(args: string[]) {
  const tsxBin = path.join(ROOT_DIR, "node_modules", "tsx", "dist", "cli.mjs");
  return spawnSync(process.execPath, [tsxBin, "src/cli.ts", ...args], {
    cwd: ROOT_DIR,
    encoding: "utf8",
  });
}

afterAll(async () => {
  await closeAuditEngine();
});

const OPTS = { offline: true, configOverrides: { maxDurationSec: 8 } };

describe("Playwright E2E fixtures (offline)", () => {
  it("pass-standard-300x250.zip passes all rules and auto-caps scan under 15s", async () => {
    const report = await auditZipBuffer(readFixture("pass-standard-300x250.zip"), {
      offline: true,
    });
    expect(report.status).toBe("PASS");
    expect(report.durationMs).toBeLessThan(15_000);
    expect(report.dimensions).toEqual({ width: 300, height: 250 });
    expect(report.rules.find((r) => r.id === "min_font_size")?.measured).toBe("10.0 px");
    expect(report.rules.find((r) => r.id === "min_contrast")?.status).toBe("PASS");
    expect(report.rules.find((r) => r.id === "min_visible_duration")?.status).toBe("PASS");
    expect(report.rules.find((r) => r.id === "fass_link_clickable")?.status).toBe("PASS");
  }, 30_000);

  it("fail-css-scaled-font.zip fails min_font_size (7.0 px) only", async () => {
    const report = await auditZipBuffer(readFixture("fail-css-scaled-font.zip"), OPTS);
    expect(report.status).toBe("FAIL");
    expect(report.rules.find((r) => r.id === "min_font_size")?.status).toBe("FAIL");
    expect(report.rules.find((r) => r.id === "min_font_size")?.measured).toMatch(/^7\.0 px @ /);
    expect(report.rules.find((r) => r.id === "min_visible_duration")?.status).toBe("PASS");
    expect(report.rules.find((r) => r.id === "no_clipping")?.status).toBe("PASS");
    expect(report.rules.find((r) => r.id === "fass_link_clickable")?.status).toBe("PASS");
  }, 30_000);

  it("fail-low-contrast.zip fails min_contrast while passing other rules", async () => {
    const report = await auditZipBuffer(readFixture("fail-low-contrast.zip"), OPTS);
    expect(report.status).toBe("FAIL");
    expect(report.rules.find((r) => r.id === "min_contrast")?.status).toBe("FAIL");
    expect(report.rules.find((r) => r.id === "min_font_size")?.status).toBe("PASS");
    expect(report.rules.find((r) => r.id === "min_visible_duration")?.status).toBe("PASS");
    expect(report.rules.find((r) => r.id === "no_clipping")?.status).toBe("PASS");
    expect(report.rules.find((r) => r.id === "fass_link_clickable")?.status).toBe("PASS");
  }, 30_000);

  it("fail-too-brief.zip fails min_visible_duration while passing contrast & clickability", async () => {
    const report = await auditZipBuffer(readFixture("fail-too-brief.zip"), OPTS);
    expect(report.status).toBe("FAIL");
    expect(report.rules.find((r) => r.id === "min_visible_duration")?.status).toBe("FAIL");
    expect(report.rules.find((r) => r.id === "min_contrast")?.status).toBe("PASS");
    expect(report.rules.find((r) => r.id === "fass_link_clickable")?.status).toBe("PASS");
  }, 30_000);

  it("fail-occluded-overlay.zip fails visibility and FASS link clickability", async () => {
    const report = await auditZipBuffer(readFixture("fail-occluded-overlay.zip"), OPTS);
    expect(report.status).toBe("FAIL");
    expect(report.rules.find((r) => r.id === "min_visible_duration")?.status).toBe("FAIL");
    expect(report.rules.find((r) => r.id === "fass_link_clickable")?.status).toBe("FAIL");
    expect(report.rules.find((r) => r.id === "fass_link_clickable")?.measured).toMatch(/div\.cover/);
  }, 30_000);

  it("warn-canvas-only.zip warns with non_dom_text_detected", async () => {
    const report = await auditZipBuffer(readFixture("warn-canvas-only.zip"), OPTS);
    expect(report.status).toBe("WARN");
    expect(report.rules.find((r) => r.id === "non_dom_text_detected")?.status).toBe("WARN");
  }, 30_000);
});

describe("CLI exit codes", () => {
  it("exits 0 on pass, 1 on fail, 2 on missing input", () => {
    const cfgPath = path.join(os.tmpdir(), `pharma-preflight-test-${Date.now()}.json`);
    fs.writeFileSync(cfgPath, JSON.stringify({ maxDurationSec: 8 }));
    try {
      const passRes = runCli(["fixtures/pass-standard-300x250.zip", "--offline", "--config", cfgPath, "--json"]);
      expect(passRes.status).toBe(0);
      expect(JSON.parse(passRes.stdout).status).toBe("PASS");

      const failRes = runCli(["fixtures/fail-too-brief.zip", "--offline", "--config", cfgPath]);
      expect(failRes.status).toBe(1);

      const missingRes = runCli(["fixtures/does-not-exist.zip", "--offline"]);
      expect(missingRes.status).toBe(2);
    } finally {
      fs.rmSync(cfgPath, { force: true });
    }
  }, 60_000);
});
