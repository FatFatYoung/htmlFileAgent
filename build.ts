import { readFileSync, writeFileSync, unlinkSync, mkdirSync, existsSync } from 'fs';

const JS_SRC = readFileSync('./src/htmlFileAgent.js', 'utf8');

function compileUiHost(): string {
  const srcPath = process.cwd() + '\\vendor\\uihost.cs';
  if (!existsSync(srcPath)) {
    console.log('UI host: vendor/uihost.cs missing, UI falls back to PowerShell');
    return '';
  }
  const csc = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';
  if (!existsSync(csc)) {
    console.log('UI host: csc.exe missing, UI falls back to PowerShell');
    return '';
  }
  if (!existsSync('./dist')) mkdirSync('./dist', { recursive: true });
  const tmpSrc = process.cwd() + '\\vendor\\_cs_tmp_uihost.cs';
  const outExe = process.cwd() + '\\dist\\_cs_uihost.exe';
  try {
    writeFileSync(tmpSrc, readFileSync(srcPath, 'utf8'), 'utf8');
    const rr = Bun.spawnSync([csc, '/nologo', '/target:winexe', '/out:' + outExe,
      '/r:System.Windows.Forms.dll', '/r:System.Drawing.dll', tmpSrc]);
    if (rr.exitCode !== 0) throw new Error(String(rr.stdout || '') + String(rr.stderr || ''));
    const b64 = readFileSync(outExe).toString('base64');
    console.log('UI host: ' + b64.length + 'B(base64)');
    return b64;
  } finally {
    try { if (existsSync(tmpSrc)) unlinkSync(tmpSrc); } catch {}
    try { if (existsSync(outExe)) unlinkSync(outExe); } catch {}
  }
}

let uhB64 = '';
try {
  uhB64 = compileUiHost();
} catch (e) {
  console.log('UI host compile failed (fallback to PowerShell):', String(e));
}

const JS_BUNDLED = JS_SRC.replace('__EMBEDDED_UIHOST__', JSON.stringify(uhB64));
const TMP = './src/_build_tmp.js';
writeFileSync(TMP, JS_BUNDLED, 'utf8');

await Bun.build({
  entrypoints: [TMP],
  compile: {
    outfile: "./dist/htmlFileAgent.exe",
    windows: {
      title: "htmlFileAgent",
      description: "htmlFileAgent - Local File Opener",
      productName: "htmlFileAgent",
      publisher: "https://github.com/FatFatYoung",
      version: "1.5.1.0",
      copyright: "© 2026 FatFatYoung. All rights reserved.",
    },
  },
});

unlinkSync(TMP);

// Build-time leak gate: reject compiled executable if local build or user profile paths are baked in
{
  const exeBuf = readFileSync('./dist/htmlFileAgent.exe');
  const badPaths = [process.cwd(), process.env.USERPROFILE || ''].filter(Boolean);
  for (const bp of badPaths) {
    if (exeBuf.includes(Buffer.from(bp, 'utf8')) || exeBuf.includes(Buffer.from(bp, 'utf16le'))) {
      throw new Error('Build aborted: local build path leaked into dist/htmlFileAgent.exe: ' + bp);
    }
  }
}

console.log("OK -> dist/htmlFileAgent.exe");
