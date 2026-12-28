import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import JSZip from "jszip";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.resolve(__dirname, "..", "fixtures");

const MINIMITEXT_HTML = `FictivaMed (fictivumab) 10 mg injektionsvätska. Indikation: vuxna patienter med kroniskt tillstånd. <strong>Rx, F</strong>. Produktresumé 2025-11. Kontakt: Nordiska Pharma AB. För mer information se <a href="https://www.fass.se/" target="_blank">fass.se</a>.`;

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

  // 1. Passing standard 300x250 banner
  await writeZip(
    "pass-standard-300x250.zip",
    baseDoc(
      `.mini { position: absolute; left: 0; right: 0; bottom: 0; background: #ffffff; color: #111111; font-size: 10px; line-height: 1.25; padding: 6px 8px; }
       .mini a { color: #0b4a6f; text-decoration: underline; }`,
      `<div class="hero"><h2>FictivaMed 10 mg</h2><p>Behandling vid kroniska besvär</p><span class="cta">Läs mer</span></div>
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

  // 3. Fail: Low contrast (#a8a8a8 on light gradient)
  await writeZip(
    "fail-low-contrast.zip",
    baseDoc(
      `.mini { position: absolute; left: 0; right: 0; bottom: 0; background: linear-gradient(135deg, #ffffff 0%, #dbeafe 100%); color: #a8a8a8; font-size: 10px; line-height: 1.25; padding: 6px 8px; }
       .mini a { color: #a8a8a8; text-decoration: underline; }`,
      `<div class="hero"><h2>FictivaMed 10 mg</h2><p>Låg kontrast mot ljus gradient</p></div>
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
