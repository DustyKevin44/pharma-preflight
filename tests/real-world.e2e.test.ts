import JSZip from "jszip";
import { afterAll, describe, expect, it } from "vitest";
import { auditZipBuffer, closeAuditEngine } from "../src/audit.js";

async function zipHtml(html: string): Promise<Buffer> {
  const zip = new JSZip();
  zip.file("index.html", html);
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

afterAll(async () => {
  await closeAuditEngine();
});

const OPTS = { offline: true, configOverrides: { maxDurationSec: 8 } };

describe("Real-world Swedish LER banners (offline)", () => {
  it("PASS: 300x250 multi-frame fading banner (4.0s steady minimitext)", async () => {
    const buf = await zipHtml(`<!doctype html>
<html lang="sv"><head><meta charset="utf-8"><meta name="ad.size" content="width=300,height=250">
<style>
  html, body { margin: 0; width: 300px; height: 250px; overflow: hidden; font-family: Arial, sans-serif; }
  #ad { position: relative; width: 300px; height: 250px; background: #0f3d56; color: #fff; }
  .mini { position: absolute; left: 0; right: 0; bottom: 0; background: #fff; color: #111; font-size: 10px; line-height: 1.25; padding: 6px 8px; animation: fadeInOut 6s linear infinite; }
  .mini a { color: #0b4a6f; }
  @keyframes fadeInOut {
    0%, 5% { opacity: 0; }
    10%, 78% { opacity: 1; }
    83%, 100% { opacity: 0; }
  }
</style></head>
<body><div id="ad">
  <div style="padding:18px;font-size:20px;font-weight:700;">FiktivaMed 10 mg</div>
  <div class="mini">FiktivaMed (fiktivumab) 10 mg. Indikation: vuxna. <strong>Rx, F</strong>. Produktresumé november 2025. Kontakt: Fiktiv Pharma AB. Se <a href="https://www.fass.se/">fass.se</a>.</div>
</div></body></html>`);

    const report = await auditZipBuffer(buf, OPTS);
    expect(report.status).toBe("PASS");
    expect(report.rules.find((r) => r.id === "min_contrast")?.status).toBe("PASS");
    expect(report.rules.find((r) => r.id === "min_visible_duration")?.status).toBe("PASS");
    expect(report.rules.find((r) => r.id === "fass_link_clickable")?.status).toBe("PASS");
    expect(report.rules.find((r) => r.id === "ler_spc_date")?.measured).toMatch(/november 2025/i);
  }, 30_000);

  it("PASS: 300x600 Halfpage multi-paragraph #595959 with (F)+limitation, ▼, and wrapped link", async () => {
    const buf = await zipHtml(`<!doctype html>
<html lang="sv"><head><meta charset="utf-8"><meta name="ad.size" content="width=300,height=600">
<style>
  html, body { margin: 0; width: 300px; height: 600px; overflow: hidden; font-family: Arial, sans-serif; }
  #ad { position: relative; width: 300px; height: 600px; background: #143642; color: #fff; }
  .minimitext { position: absolute; left: 0; right: 0; bottom: 0; background: #ffffff; color: #595959; font-size: 10px; line-height: 1.3; padding: 10px 12px; }
  .minimitext p { margin: 0 0 5px; }
  .minimitext p:last-child { margin-bottom: 0; }
  .minimitext a { color: #1d4ed8; }
</style></head>
<body><div id="ad">
  <div style="padding:28px 18px;font-size:26px;font-weight:700;">FictivaMed 20 mg</div>
  <div class="minimitext">
    <p>▼ Detta läkemedel är föremål för utökad övervakning. FictivaMed (fictivumab) 20 mg injektionsvätska. Indikation: vuxna patienter med kronisk sjukdom.</p>
    <p><strong>Rx, (F)*</strong>. *Subventioneras endast för patienter som inte svarat på standardbehandling. Produktresumé: 11/2025. SE-FCT-2025-01. För mer information och fullständig produktinformation besök <a href="https://www.fass.se/LIF/product">fass.se – fullständig produktresumé</a>.</p>
  </div>
</div></body></html>`);

    const report = await auditZipBuffer(buf, OPTS);
    expect(report.status).toBe("PASS");
    expect(report.dimensions).toEqual({ width: 300, height: 600 });
    expect(report.rules.find((r) => r.id === "min_contrast")?.status).toBe("PASS");
    expect(report.rules.find((r) => r.id === "ler_reimbursement")?.measured).toBe("Found: (F)");
    expect(report.rules.find((r) => r.id === "ler_spc_date")?.measured).toBe("Found: 11/2025");
    expect(report.rules.find((r) => r.id === "fass_link_clickable")?.status).toBe("PASS");
    expect(report.infoNotes.some((n) => n.includes("▼") && n.includes("utökad övervakning"))).toBe(true);
    expect(report.infoNotes.some((n) => n.includes("without explicit limitation"))).toBe(false);
  }, 30_000);

  it("PASS: 320x320 Mobile Panorama dark-mode with spelled-out Swedish LER text", async () => {
    const buf = await zipHtml(`<!doctype html>
<html lang="sv"><head><meta charset="utf-8"><meta name="ad.size" content="width=320,height=320">
<style>
  html, body { margin: 0; width: 320px; height: 320px; overflow: hidden; font-family: Arial, sans-serif; }
  #ad { position: relative; width: 320px; height: 320px; background: #0f3d56; color: #ffffff; }
  .mini { position: absolute; left: 0; right: 0; bottom: 0; background: #0b293b; color: #ffffff; font-size: 10px; line-height: 1.3; padding: 8px 10px; }
  .mini a { color: #93c5fd; }
</style></head>
<body><div id="ad">
  <div style="padding:24px 16px;font-size:24px;font-weight:700;">ExempelMed 5 mg</div>
  <div class="mini">ExempelMed (demumab) 5 mg. Receptbelagt läkemedel. Ingår inte i läkemedelsförmånerna. Indikation: vuxna. SmPC: okt. 2025. Kontakt: Fiktiv Pharma AB. Mer info på <a href="https://www.fass.se/">fass.se</a>.</div>
</div></body></html>`);

    const report = await auditZipBuffer(buf, OPTS);
    expect(report.status).toBe("PASS");
    expect(report.rules.find((r) => r.id === "ler_rx")?.measured).toBe("Found: Receptbelagt");
    expect(report.rules.find((r) => r.id === "ler_reimbursement")?.measured).toBe("Found: EF");
    expect(report.rules.find((r) => r.id === "ler_spc_date")?.measured).toMatch(/okt\.?\s+2025/i);
    expect(report.rules.find((r) => r.id === "min_contrast")?.status).toBe("PASS");
  }, 30_000);

  it("PASS: 300x250 EF banner with full-banner clickTag underneath minimitext", async () => {
    const buf = await zipHtml(`<!doctype html>
<html lang="sv"><head><meta charset="utf-8"><meta name="ad.size" content="width=300,height=250">
<style>
  html, body { margin: 0; width: 300px; height: 250px; overflow: hidden; font-family: Arial, sans-serif; }
  #ad { position: relative; width: 300px; height: 250px; background: #1e293b; color: #fff; }
  #clickTag { position: absolute; inset: 0; z-index: 1; display: block; }
  .mini { position: absolute; left: 0; right: 0; bottom: 0; z-index: 5; background: #f8fafc; color: #444444; font-size: 10px; line-height: 1.25; padding: 6px 8px; }
  .mini a { color: #1e40af; }
</style></head>
<body><div id="ad">
  <a id="clickTag" href="https://example.com/" aria-label="Learn more"></a>
  <div style="padding:18px;font-size:20px;font-weight:700;">ExempelMed 50 mg</div>
  <div class="mini">ExempelMed (exempelmab) 50 mg. Indikation: vuxna. Rx, EF. Produktresumé 2025.09. Kontakt: Fiktiv Pharma AB. Se <a href="https://www.fass.se/">fass.se</a>.</div>
</div></body></html>`);

    const report = await auditZipBuffer(buf, OPTS);
    expect(report.status).toBe("PASS");
    expect(report.rules.find((r) => r.id === "fass_link_clickable")?.status).toBe("PASS");
    expect(report.rules.find((r) => r.id === "ler_reimbursement")?.measured).toBe("Found: EF");
    expect(report.rules.find((r) => r.id === "ler_spc_date")?.measured).toBe("Found: 2025.09");
  }, 30_000);

  it("FAIL: Veeva job code without SPC date + clickTag hijacking fass.se", async () => {
    const buf = await zipHtml(`<!doctype html>
<html lang="sv"><head><meta charset="utf-8"><meta name="ad.size" content="width=300,height=250">
<style>
  html, body { margin: 0; width: 300px; height: 250px; overflow: hidden; font-family: Arial, sans-serif; }
  #ad { position: relative; width: 300px; height: 250px; background: #0f3d56; color: #fff; }
  .mini { position: absolute; left: 0; right: 0; bottom: 0; z-index: 1; background: #fff; color: #111; font-size: 10px; line-height: 1.25; padding: 6px 8px; }
  #clickTag { position: absolute; inset: 0; z-index: 99; display: block; }
</style></head>
<body><div id="ad">
  <div style="padding:18px;font-size:20px;font-weight:700;">TrapMed 10 mg</div>
  <div class="mini">TrapMed 10 mg. Indikation: vuxna. Rx, F. Godkänd SE-FCT-2025-01. Se <a href="https://www.fass.se/">fass.se</a>.</div>
  <a id="clickTag" href="https://example.com/" aria-label="Hijack"></a>
</div></body></html>`);

    const report = await auditZipBuffer(buf, OPTS);
    expect(report.status).toBe("FAIL");
    expect(report.rules.find((r) => r.id === "ler_spc_date")?.status).toBe("FAIL");
    expect(report.rules.find((r) => r.id === "fass_link_clickable")?.status).toBe("FAIL");
    expect(report.rules.find((r) => r.id === "fass_link_clickable")?.measured).toMatch(/#clickTag/);
  }, 30_000);

  it("FAIL: gradient contrast trap + overflow:hidden truncation", async () => {
    const buf = await zipHtml(`<!doctype html>
<html lang="sv"><head><meta charset="utf-8"><meta name="ad.size" content="width=300,height=250">
<style>
  html, body { margin: 0; width: 300px; height: 250px; overflow: hidden; font-family: Arial, sans-serif; }
  #ad { position: relative; width: 300px; height: 250px; background: #0f3d56; color: #fff; }
  .mini { position: absolute; left: 0; right: 0; bottom: 0; max-height: 22px; overflow: hidden; background: linear-gradient(90deg, #ffffff 0%, #333333 100%); color: #111111; font-size: 10px; line-height: 1.3; padding: 4px 6px; }
</style></head>
<body><div id="ad">
  <div style="padding:18px;font-size:20px;font-weight:700;">GradMed 10 mg</div>
  <div class="mini">GradMed (gradumab) 10 mg injektionsvätska. Indikation: vuxna patienter med kroniska besvär. Rx, F. Produktresumé 2025-11. Kontakt: Fiktiv Pharma AB. Se <a href="https://www.fass.se/">fass.se</a>.</div>
</div></body></html>`);

    const report = await auditZipBuffer(buf, OPTS);
    expect(report.status).toBe("FAIL");
    expect(report.rules.find((r) => r.id === "min_contrast")?.status).toBe("FAIL");
    expect(report.rules.find((r) => r.id === "no_clipping")?.status).toBe("FAIL");
  }, 30_000);

  it("FAIL: middle-frame-only font shrink reports exact failing time window", async () => {
    const buf = await zipHtml(`<!doctype html>
<html lang="sv"><head><meta charset="utf-8"><meta name="ad.size" content="width=300,height=250">
<style>
  html, body { margin: 0; width: 300px; height: 250px; overflow: hidden; font-family: Arial, sans-serif; }
  #ad { position: relative; width: 300px; height: 250px; background: #0f3d56; color: #fff; }
  .mini { position: absolute; left: 0; right: 0; bottom: 0; background: #fff; color: #111; font-size: 10px; line-height: 1.25; padding: 6px 8px; transform-origin: left bottom; animation: shrinkMid 6s step-end infinite; }
  @keyframes shrinkMid {
    0% { transform: scale(1); }
    40% { transform: scale(0.7); }
    74% { transform: scale(1); }
    100% { transform: scale(1); }
  }
</style></head>
<body><div id="ad">
  <div style="padding:18px;font-size:20px;font-weight:700;">MidMed 10 mg</div>
  <div class="mini">MidMed 10 mg. Indikation: vuxna. Rx, F. Produktresumé 2025-11. Kontakt: Fiktiv Pharma AB. Se <a href="https://www.fass.se/">fass.se</a>.</div>
</div></body></html>`);

    const report = await auditZipBuffer(buf, OPTS);
    expect(report.status).toBe("FAIL");
    const fontRule = report.rules.find((r) => r.id === "min_font_size");
    expect(fontRule?.status).toBe("FAIL");
    expect(fontRule?.measured).toMatch(/^7\.0 px @ \d+\.\ds–\d+\.\ds/);
    expect(fontRule?.measured).not.toMatch(/@ 0\.0s/);
    expect(report.timeline.some((f) => f.issues?.some((i) => i.startsWith("font ")))).toBe(true);
    expect(report.timeline.some((f) => !f.issues)).toBe(true);
  }, 30_000);
});
