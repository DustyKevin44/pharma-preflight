import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import JSZip from "jszip";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.resolve(__dirname, "..", "fixtures");

const MINIMITEXT_HTML = `FictivaMed (fictivumab) 10 mg injektionsvätska. Indikation: vuxna patienter med kroniskt tillstånd. <strong>Rx, F</strong>. Produktresumé 2025-11. Kontakt: Fiktiv Pharma AB. För mer information se <a href="https://www.fass.se/" target="_blank">fass.se</a>.`;

function baseDoc(extraStyles: string, bodyContent: string): string {
  return `<!doctype html>
<html lang="sv">
<head>
  <meta charset="utf-8">
  <meta name="ad.size" content="width=300,height=250">
  <title>FictivaMed 10 mg</title>
  <style>
    * { box-sizing: border-box; }
    html, body { margin: 0; padding: 0; width: 300px; height: 250px; overflow: hidden; font-family: Arial, Helvetica, sans-serif; }
    #banner { position: relative; width: 300px; height: 250px; background: #0f3d56; color: #fff; overflow: hidden; }
    .hero { padding: 18px 16px; animation: heroPulse 6s linear infinite; }
    .hero h2 { margin: 0 0 6px; font-size: 22px; letter-spacing: -0.02em; }
    .hero p { margin: 0; font-size: 13px; color: #d6e9f5; }
    .cta { display: inline-block; margin-top: 12px; padding: 6px 12px; background: #ffffff; color: #0f3d56; font-size: 12px; font-weight: 700; border-radius: 3px; }
    @keyframes heroPulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.9; } }
    ${extraStyles}
  </style>
</head>
<body>
  <div id="banner">
    ${bodyContent}
  </div>
</body>
</html>`;
}

async function writeZip(name: string, html: string): Promise<void> {
  const zip = new JSZip();
  zip.file("index.html", html);
  const buf = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  fs.writeFileSync(path.join(FIXTURES_DIR, name), buf);
  console.log(`Built ${name} (${buf.byteLength} bytes)`);
}

async function main(): Promise<void> {
  fs.mkdirSync(FIXTURES_DIR, { recursive: true });

  // 1. Passing standard 300x250 2-slide banner (both slides pass)
  await writeZip(
    "pass-standard-300x250.zip",
    baseDoc(
      `.slide { position: absolute; inset: 0 0 68px 0; padding: 16px; display: flex; align-items: center; justify-content: space-between; gap: 10px; }
       .s1 { background: #0f3d56; animation: showS1 6s step-end infinite; }
       .s2 { background: #1e3a5f; animation: showS2 6s step-end infinite; }
       @keyframes showS1 { 0% { opacity: 1; } 50% { opacity: 0; } 100% { opacity: 1; } }
       @keyframes showS2 { 0% { opacity: 0; } 50% { opacity: 1; } 100% { opacity: 0; } }
       .slide h2 { margin: 0 0 6px; font-size: 19px; letter-spacing: -0.02em; }
       .slide p { margin: 0; font-size: 12px; color: #d6e9f5; }
       .mini { position: absolute; left: 0; right: 0; bottom: 0; background: #ffffff; color: #111111; font-size: 10px; line-height: 1.25; padding: 6px 8px; }
       .mini a { color: #0b4a6f; text-decoration: underline; }`,
      `<div class="slide s1">
         <div><h2>FictivaMed 10 mg</h2><p>En gång dagligen</p><span class="cta">Läs mer</span></div>
         <svg width="64" height="64" viewBox="0 0 64 64" aria-hidden="true"><circle cx="32" cy="32" r="28" fill="#1d5b7a"/><rect x="14" y="24" width="36" height="16" rx="8" fill="#fff"/><rect x="32" y="24" width="18" height="16" rx="8" fill="#7dd3fc"/></svg>
       </div>
       <div class="slide s2">
         <div><h2>Dokumenterad effekt</h2><p>För vuxna patienter</p><span class="cta">Se studie</span></div>
         <svg width="64" height="64" viewBox="0 0 64 64" aria-hidden="true"><rect x="8" y="34" width="12" height="22" rx="2" fill="#93c5fd"/><rect x="26" y="22" width="12" height="34" rx="2" fill="#38bdf8"/><rect x="44" y="10" width="12" height="46" rx="2" fill="#ffffff"/></svg>
       </div>
       <div class="mini">${MINIMITEXT_HTML}</div>`,
    ),
  );

  // 2. Fail: CSS-scaled font (14px * scale(0.5) = 7px effective)
  await writeZip(
    "fail-css-scaled-font.zip",
    baseDoc(
      `.mini { position: absolute; left: 0; bottom: 0; width: 580px; background: #ffffff; color: #111111; font-size: 14px; line-height: 1.25; padding: 8px 10px; transform: scale(0.5); transform-origin: left bottom; }
       .mini a { color: #0b4a6f; }`,
      `<div class="hero"><h2>FictivaMed 10 mg</h2><p>Skalad minimitext (7px effektivt)</p></div>
       <div class="mini">${MINIMITEXT_HTML}</div>`,
    ),
  );

  // 3. Fail: 2-slide banner (slide 1 passes, slide 2 fails contrast)
  await writeZip(
    "fail-low-contrast.zip",
    baseDoc(
      `.slide { position: absolute; inset: 0 0 68px 0; padding: 16px; display: flex; align-items: center; justify-content: space-between; gap: 10px; }
       .s1 { background: #0f3d56; color: #ffffff; animation: showS1 6s step-end infinite; }
       .s2 { background: #e0f2fe; color: #0f3d56; animation: showS2 6s step-end infinite; }
       @keyframes showS1 { 0% { opacity: 1; } 50% { opacity: 0; } 100% { opacity: 1; } }
       @keyframes showS2 { 0% { opacity: 0; } 50% { opacity: 1; } 100% { opacity: 0; } }
       .slide h2 { margin: 0 0 6px; font-size: 19px; letter-spacing: -0.02em; }
       .slide p { margin: 0; font-size: 12px; opacity: 0.9; }
       .mini { position: absolute; left: 0; right: 0; bottom: 0; font-size: 10px; line-height: 1.25; padding: 6px 8px; animation: miniContrast 6s step-end infinite; }
       .mini a { animation: linkContrast 6s step-end infinite; text-decoration: underline; }
       @keyframes miniContrast {
         0% { background: #ffffff; color: #111111; }
         50% { background: linear-gradient(135deg, #ffffff 0%, #dbeafe 100%); color: #a8a8a8; }
         100% { background: #ffffff; color: #111111; }
       }
       @keyframes linkContrast {
         0% { color: #0b4a6f; }
         50% { color: #a8a8a8; }
         100% { color: #0b4a6f; }
       }`,
      `<div class="slide s1">
         <div><h2>FictivaMed 10 mg</h2><p>Slide 1: tydlig kontrast</p></div>
         <svg width="64" height="64" viewBox="0 0 64 64" aria-hidden="true"><circle cx="32" cy="32" r="28" fill="#1d5b7a"/><path d="M22 33l7 7 14-16" stroke="#fff" stroke-width="4" fill="none" stroke-linecap="round"/></svg>
       </div>
       <div class="slide s2">
         <div><h2>Låg kontrast</h2><p>Slide 2: för ljus minimitext</p></div>
         <svg width="64" height="64" viewBox="0 0 64 64" aria-hidden="true"><circle cx="32" cy="32" r="28" fill="#bae6fd"/><path d="M32 18v18M32 45v2" stroke="#0f3d56" stroke-width="4" stroke-linecap="round"/></svg>
       </div>
       <div class="mini">${MINIMITEXT_HTML}</div>`,
    ),
  );

  // 4. Fail: Too brief (visible only 1.2s in a 6s loop)
  await writeZip(
    "fail-too-brief.zip",
    baseDoc(
      `.mini { position: absolute; left: 0; right: 0; bottom: 0; background: #ffffff; color: #111111; font-size: 10px; line-height: 1.25; padding: 6px 8px; animation: brief 6s linear infinite; }
       .mini a { color: #0b4a6f; }
       @keyframes brief {
         0%, 9% { opacity: 0; }
         10%, 30% { opacity: 1; }
         31%, 100% { opacity: 0; }
       }`,
      `<div class="hero"><h2>FictivaMed 10 mg</h2><p>Kort visningstid i 6s-loop</p></div>
       <div class="mini">${MINIMITEXT_HTML}</div>`,
    ),
  );

  // 5. Fail: Occluded by sliding opaque CTA overlay (DOM opacity stays 1)
  await writeZip(
    "fail-occluded-overlay.zip",
    baseDoc(
      `.mini { position: absolute; left: 0; right: 0; bottom: 0; background: #ffffff; color: #111111; font-size: 10px; line-height: 1.25; padding: 6px 8px; z-index: 1; opacity: 1; }
       .mini a { color: #0b4a6f; }
       .cover { position: absolute; left: 0; right: 0; bottom: 0; height: 90px; background: #0f3d56; color: #fff; z-index: 10; display: flex; align-items: center; justify-content: center; font-weight: 700; font-size: 14px; animation: slideCover 6s linear infinite; }
       @keyframes slideCover {
         0%, 5% { transform: translateY(100%); }
         8%, 92% { transform: translateY(0%); }
         95%, 100% { transform: translateY(100%); }
       }`,
      `<div class="hero"><h2>FictivaMed 10 mg</h2><p>Övertäckt av CTA-overlay</p></div>
       <div class="mini">${MINIMITEXT_HTML}</div>
       <div class="cover">Klicka här — FictivaMed</div>`,
    ),
  );

  // 6. Warn: Canvas-only (no readable DOM minimitext)
  await writeZip(
    "warn-canvas-only.zip",
    `<!doctype html>
<html lang="sv">
<head>
  <meta charset="utf-8">
  <meta name="ad.size" content="width=300,height=250">
  <title>FictivaMed Canvas</title>
  <style>html, body { margin: 0; padding: 0; width: 300px; height: 250px; overflow: hidden; }</style>
</head>
<body>
  <canvas id="c" width="300" height="250"></canvas>
  <script>
    const ctx = document.getElementById('c').getContext('2d');
    ctx.fillStyle = '#0f3d56'; ctx.fillRect(0, 0, 300, 250);
    ctx.fillStyle = '#ffffff'; ctx.font = 'bold 20px Arial'; ctx.fillText('FictivaMed 10 mg', 16, 48);
    ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 190, 300, 60);
    ctx.fillStyle = '#111111'; ctx.font = '10px Arial';
    ctx.fillText('Rx, F. Produktresumé 2025-11. fass.se', 8, 224);
  </script>
</body>
</html>`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
