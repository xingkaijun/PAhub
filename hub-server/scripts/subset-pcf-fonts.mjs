// Subsets Inter (latin, variable wght) and JetBrains Mono (ASCII, variable wght) and embeds them as base64
// @font-face rules inside <style id="pcf-nbins"> of pcf/template/PG-PCF-hub.html.
// Needs: python with fonttools + brotli (pip install fonttools brotli). The "PCF Serif" faces are not touched.
// Usage: node hub-server/scripts/subset-pcf-fonts.mjs        (rewrites the template block between the markers)
//        node hub-server/scripts/subset-pcf-fonts.mjs --dry  (prints sizes only)
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));

const START = '/* pcf-nbins-fonts:start */';
const END = '/* pcf-nbins-fonts:end */';
const template = path.join(root, 'pcf/template/PG-PCF-hub.html');
const faces = [
  { family: 'Inter Variable', file: 'node_modules/@fontsource-variable/inter/files/inter-latin-wght-normal.woff2',
    unicodes: 'U+0020-007E,U+00A0-00FF,U+2013-2026,U+2190-2193,U+2212' },
  { family: 'JetBrains Mono Variable', file: 'node_modules/@fontsource-variable/jetbrains-mono/files/jetbrains-mono-latin-wght-normal.woff2',
    unicodes: 'U+0020-007E' },
];

const tmp = mkdtempSync(path.join(tmpdir(), 'pcf-fonts-'));
try {
  let css = START + '\r\n', total = 0;
  for (const [index, face] of faces.entries()) {
    const out = path.join(tmp, `face${index}.woff2`);
    execFileSync(process.env.PYTHON || 'python', ['-m', 'fontTools.subset', path.join(root, face.file), `--unicodes=${face.unicodes}`,
      '--flavor=woff2', '--layout-features=kern,liga,tnum,lnum', `--output-file=${out}`], { stdio: 'inherit' });
    const bytes = readFileSync(out);
    total += bytes.length;
    console.log(face.family, bytes.length, 'bytes');
    css += `@font-face{font-family:"${face.family}";font-style:normal;font-weight:100 900;font-display:swap;src:url(data:font/woff2;base64,${bytes.toString('base64')}) format("woff2")}\r\n`;
  }
  css += END;
  console.log('raw', total, 'bytes; base64 about', Math.ceil(total * 4 / 3));
  if (!process.argv.includes('--dry')) {
    let html = readFileSync(template, 'utf8');
    const start = html.indexOf(START), end = html.indexOf(END);
    if (start >= 0 && end > start) html = html.slice(0, start) + css + html.slice(end + END.length);
    else {
      const open = '<style id="pcf-nbins">';
      const at = html.indexOf(open);
      if (at < 0) throw new Error('pcf-nbins style block not found');
      html = html.slice(0, at + open.length) + '\r\n' + css + html.slice(at + open.length);
    }
    writeFileSync(template, html, 'utf8');
    console.log('template bytes', Buffer.byteLength(html));
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
