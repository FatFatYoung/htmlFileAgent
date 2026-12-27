// htmlFileAgent.js — 通用本地文件打开器
// 双击无参数 => 部署/升级；--serve => 服务；--stop => 停止；--restart => 重启；--uninstall => 卸载
// 支持任意扩展名（默认不限制），按系统默认关联打开

const fs     = require('fs');
const path   = require('path');
const net    = require('net');
const os     = require('os');
const http   = require('http');
const https  = require('https');
const urlLib = require('url');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const { pipeline } = require('stream');
const { promisify } = require('util');

const pipeAsync = promisify(pipeline);
const EMBEDDED_UIHOST_B64 = __EMBEDDED_UIHOST__;

// 防止子进程报错（如杀软拦截）导致整个服务崩溃退出
process.on('uncaughtException', (err) => {
  console.error('[防崩溃] 捕获到全局异常:', err);
});

if (!process.env.UV_THREADPOOL_SIZE) process.env.UV_THREADPOOL_SIZE = '64';

const APP_NAME    = 'htmlFileAgent';
const SERVICE_VER = '1.5.1.0';
const CERT_CN     = 'htmlFileAgent';
const PFX_PASS    = 'htmlfileagent';
const PS_CREATION_FLAGS = 0x08000000;   // Win32 CREATE_NO_WINDOW

const argv = process.argv.slice(2);
{
  const fi = argv.indexOf('--hfa-install-dir');
  if (fi >= 0 && argv[fi + 1]) process.env.HFA_INSTALL_DIR = argv[fi + 1];
  const fl = argv.indexOf('--hfa-lang');
  if (fl >= 0 && argv[fl + 1]) process.env.HFA_UI_LANG = argv[fl + 1];
}

const HOST        = '127.0.0.1';
const INSTALL_DIR = process.env.HFA_INSTALL_DIR || 'C:\\htmlFileAgent';
const EXE_PATH    = path.join(INSTALL_DIR, 'htmlFileAgent.exe');
const CONFIG_PATH = path.join(INSTALL_DIR, 'config.json');
const PFX_PATH    = path.join(INSTALL_DIR, 'agent.pfx');
const CER_PATH    = path.join(INSTALL_DIR, 'agent.cer');
const VBS_PATH    = path.join(INSTALL_DIR, 'start.vbs');
const TASK_NAME   = process.env.HFA_TASK_NAME || 'htmlFileAgent';
const SELF_DIR    = /htmlFileAgent(?:-[^\\/]+)?\.exe$/i.test(process.execPath) ? '' : path.dirname(path.resolve(process.argv[1] || '.'));

// ============ 默认配置 ============
const DEFAULT_CONFIG = {
  ports: { http: 19000, https: 19443 },
  mode: 'whitelist',
  sources: {
    default: { type: 'local', tryAll: true, roots: ['*'] }
  },
  allowedExtensions: [],
  blockExecutables: true,
  blockedExtensions: [
    '.exe', '.bat', '.cmd', '.com', '.scr', '.ps1', '.vbs', '.vbe',
    '.js', '.jse', '.wsf', '.wsh', '.msi', '.cpl', '.hta', '.pif',
    '.reg', '.inf', '.lnk', '.url', '.dll'
  ],
  deniedPaths: [],
  cacheDir: path.join(INSTALL_DIR, 'cache'),
  cacheMaxAgeHours: 24,
  downloadTimeoutMs: 120000,
  allowedHosts: []
};

// ============ 入口 ============
let _cfgCache = null, _cfgMtime = 0;
if (argv.includes('--licenses'))       { console.log('htmlFileAgent - Licensed under MIT (c) 2026 FatFatYoung.'); process.exit(0); }
else if (argv.includes('--serve'))     runServer();
else if (argv.includes('--stop'))      { doStop(); process.exit(0); }
else if (argv.includes('--restart'))   { doRestart(); process.exit(0); }
else if (argv.includes('--uninstall')) { doUninstall(); process.exit(0); }
else                                   doAuto().then(() => process.exit(0)).catch(e => {
  if (process.env.HFA_SILENT) {
    log('deploy failed: ' + String((e && e.message) || e));
    process.exit(1);
  }
  const isEn = resolveUiLang() === 1;
  showMsg(isEn ? (APP_NAME + ' Installation Failed') : (APP_NAME + ' 部署失败'), String((e && e.message) || e), 'Error');
  process.exit(1);
});

// ============ 配置热加载与合并升级 ============
function loadConfig() {
  try {
    const st = fs.statSync(CONFIG_PATH);
    if (_cfgCache && st.mtimeMs === _cfgMtime) return _cfgCache;
    const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    _cfgCache = normalizeConfig(cfg);
    _cfgMtime = st.mtimeMs;
    return _cfgCache;
  } catch (e) {
    if (!_cfgCache) _cfgCache = normalizeConfig(DEFAULT_CONFIG);
    return _cfgCache;
  }
}

function mergeConfigUpgrade(defCfg, oldCfg) {
  const out = JSON.parse(JSON.stringify(defCfg));
  if (!oldCfg || typeof oldCfg !== 'object' || Array.isArray(oldCfg)) return out;
  for (const k of Object.keys(oldCfg)) {
    const ov = oldCfg[k];
    const dv = out[k];
    if (ov && typeof ov === 'object' && !Array.isArray(ov) && dv && typeof dv === 'object' && !Array.isArray(dv)) {
      out[k] = Object.assign({}, dv, ov);
    } else {
      out[k] = ov;
    }
  }
  return out;
}

function normalizeConfig(cfg) {
  const c = JSON.parse(JSON.stringify(cfg));
  c.ports = Object.assign({}, DEFAULT_CONFIG.ports, c.ports || {});
  c.sources = c.sources || DEFAULT_CONFIG.sources;
  c.mode = c.mode || 'whitelist';
  c.allowedExtensions = Array.isArray(c.allowedExtensions) ? c.allowedExtensions : [];
  c.blockExecutables = c.blockExecutables !== false;
  c.blockedExtensions = Array.isArray(c.blockedExtensions)
    ? c.blockedExtensions.slice() : DEFAULT_CONFIG.blockedExtensions.slice();
  c.deniedPaths = Array.isArray(c.deniedPaths) ? c.deniedPaths.slice() : [];
  c.cacheDir = c.cacheDir || path.join(INSTALL_DIR, 'cache');
  c.cacheMaxAgeHours = c.cacheMaxAgeHours != null ? c.cacheMaxAgeHours : 24;
  c.downloadTimeoutMs = c.downloadTimeoutMs || 120000;
  c.allowedHosts = Array.isArray(c.allowedHosts) ? c.allowedHosts.slice() : [];

  const expand = (s) => typeof s === 'string'
    ? s.replace(/\$\{([^}]+)\}/g, (_, k) => process.env[k] || '')
    : s;

  Object.keys(c.sources).forEach(k => {
    const src = c.sources[k];
    if (src.type === 'local' && !src.roots && src.root) {
      src.roots = [src.root]; delete src.root;
    }
    if (src.type === 'local' && (!src.roots || !src.roots.length)) {
      src.roots = ['*'];
    }
    if (src.roots) src.roots = src.roots.map(expand);
    if (src.base) src.base = expand(src.base);
    if (src.tryAll == null) src.tryAll = true;
  });
  c.deniedPaths = c.deniedPaths.map(expand).filter(Boolean);
  c.cacheDir = expand(c.cacheDir);
  return c;
}

// ============ 部署与升级加固 ============
function isNetworkPath(p) {
  if (!p) return false;
  const s = String(p);
  if (s.startsWith('\\\\')) return true;
  const m = /^([A-Za-z]):[\\\/]/.exec(s);
  if (!m) return false;
  const driveLetter = m[1].toUpperCase();
  try {
    const r = spawnSync('reg', ['query', 'HKCU\\Network\\' + driveLetter], { stdio: 'ignore', windowsHide: true, timeout: 3000 });
    return !!(r && r.status === 0);
  } catch { return false; }
}

async function maybeStageFromNetwork() {
  if (process.env.HFA_SILENT || argv.includes('--hfa-local-staged')) return false;
  if (!isNetworkPath(process.execPath)) return false;
  try {
    const tmpDir = process.env.TEMP || process.env.TMP || os.tmpdir();
    const staged = path.join(tmpDir, 'htmlFileAgent-setup-' + process.pid + '.exe');
    fs.copyFileSync(process.execPath, staged);
    const passArgs = ['--hfa-local-staged', '--hfa-install-dir', INSTALL_DIR, '--hfa-lang', resolveUiLang() === 1 ? 'en' : 'zh'];
    const child = spawn(staged, passArgs, { cwd: tmpDir, detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
    return true;
  } catch (e) {
    log('stage from network path failed: ' + (e && e.message || e));
    return false;
  }
}

function clearFileAttrsAndAcl(p, isDir, deep) {
  if (!p || process.platform !== 'win32') return;
  try {
    const st = fs.lstatSync(p);
    try { fs.chmodSync(p, st.mode | 0o200); } catch (e) {}
  } catch (e) {}
  try { spawnSync('attrib', ['-R', '-S', '-H', p], { stdio: 'ignore', windowsHide: true }); } catch (e) {}
  try {
    spawnSync('takeown', ['/F', p, '/A', ...((isDir && deep) ? ['/R', '/D', 'Y'] : [])], { stdio: 'ignore', windowsHide: true });
  } catch (e) {}
  try {
    if (isDir) {
      if (deep) spawnSync('icacls', [p, '/reset', '/T', '/C', '/Q'], { stdio: 'ignore', windowsHide: true });
      spawnSync('icacls', [p, '/remove:d', 'Everyone', '/remove:d', 'Users', '/remove:d', 'Administrators', '/remove:d', 'SYSTEM', '/C', '/Q'], { stdio: 'ignore', windowsHide: true });
      spawnSync('icacls', [p, '/grant:r', 'SYSTEM:(OI)(CI)F', '/grant:r', 'Administrators:(OI)(CI)F', '/grant:r', 'CREATOR OWNER:(OI)(CI)F', '/C', '/Q'], { stdio: 'ignore', windowsHide: true });
    } else {
      spawnSync('icacls', [p, '/reset', '/C', '/Q'], { stdio: 'ignore', windowsHide: true });
      spawnSync('icacls', [p, '/remove:d', 'Everyone', '/remove:d', 'Users', '/remove:d', 'Administrators', '/remove:d', 'SYSTEM', '/C', '/Q'], { stdio: 'ignore', windowsHide: true });
      spawnSync('icacls', [p, '/grant:r', 'SYSTEM:F', '/grant:r', 'Administrators:F', '/grant:r', 'CREATOR OWNER:F', '/grant:r', 'Users:RX', '/C', '/Q'], { stdio: 'ignore', windowsHide: true });
    }
  } catch (e) {}
}

async function removeWithRetry(p, isDir) {
  for (let i = 0; i < 8; i++) {
    try {
      if (!fs.existsSync(p)) return true;
      if (i === 0 || i === 3) clearFileAttrsAndAcl(p, isDir, isDir);
      if (isDir) fs.rmSync(p, { recursive: true, force: true });
      else fs.rmSync(p, { force: true });
      return true;
    } catch (e) {}
    await sleep(350);
  }
  return false;
}

async function deployFileRobust(src, dst) {
  const dstDir = path.dirname(dst);
  const baseName = path.win32.basename(dst);
  if (!fs.existsSync(dstDir)) fs.mkdirSync(dstDir, { recursive: true });
  clearFileAttrsAndAcl(dstDir, true);
  const srcSize = fs.statSync(src).size;

  const tmpNew = dstDir + '\\' + baseName + '.new.' + process.pid + '.' + Date.now();
  let lastErr = null;
  for (let i = 0; i < 6; i++) {
    try {
      if (fs.existsSync(tmpNew)) { clearFileAttrsAndAcl(tmpNew, false); try { fs.unlinkSync(tmpNew); } catch (e) {} }
      fs.copyFileSync(src, tmpNew);
      if (fs.statSync(tmpNew).size !== srcSize) throw new Error('size mismatch');
      break;
    } catch (e) {
      lastErr = e;
      if (i === 5) {
        try { if (fs.existsSync(tmpNew)) fs.unlinkSync(tmpNew); } catch (e2) {}
        throw new Error('unable to stage file ' + dst + ': ' + ((e && e.code) || (e && e.message) || 'EPERM'));
      }
      await sleep(300);
    }
  }

  if (fs.existsSync(dst)) {
    clearFileAttrsAndAcl(dst, false);
    const removed = await removeWithRetry(dst, false);
    if (!removed && fs.existsSync(dst)) {
      const oldName = dst + '.old.' + process.pid + '.' + Date.now();
      for (let k = 0; k < 5; k++) {
        try {
          if (k > 0) { clearFileAttrsAndAcl(dst, false); await sleep(400); }
          fs.renameSync(dst, oldName);
          break;
        } catch (re) { lastErr = re; }
      }
    }
  }

  for (let i = 0; i < 6; i++) {
    try {
      if (fs.existsSync(dst)) { clearFileAttrsAndAcl(dst, false); await sleep(350); }
      try {
        fs.renameSync(tmpNew, dst);
      } catch (e) {
        fs.copyFileSync(tmpNew, dst);
        try { fs.unlinkSync(tmpNew); } catch (e2) {}
      }
      const st = fs.statSync(dst);
      if (st.size !== srcSize) throw new Error('size mismatch: ' + st.size + ' != ' + srcSize);
      return;
    } catch (e) { lastErr = e; }
  }
  try { if (fs.existsSync(tmpNew)) fs.unlinkSync(tmpNew); } catch (e) {}
  throw new Error('unable to replace file ' + dst + ': ' + ((lastErr && (lastErr.code || lastErr.message)) || 'EPERM'));
}

async function stopProductProcesses(name) {
  try { spawnSync('schtasks', ['/end', '/tn', TASK_NAME], { stdio: 'ignore', windowsHide: true }); } catch (e) {}
  try { spawnSync('schtasks', ['/delete', '/tn', TASK_NAME, '/f'], { stdio: 'ignore', windowsHide: true }); } catch (e) {}
  const selfPid = process.pid;
  try {
    spawnSync('taskkill', ['/F', '/IM', name + '.exe', '/FI', 'PID ne ' + selfPid, '/T'], { stdio: 'ignore', windowsHide: true });
  } catch (e) {}
  const psQ = s => "'" + String(s).replace(/'/g, "''") + "'";
  const vbsQ = psQ(VBS_PATH.toLowerCase());
  const dirQ = psQ(INSTALL_DIR.toLowerCase());
  const killQ =
    "$ErrorActionPreference='SilentlyContinue'; Get-CimInstance Win32_Process | " +
    "Where-Object { ($_.Name -ieq '" + name + ".exe' -and $_.ProcessId -ne " + selfPid + ") -or " +
    "($_.Name -ieq 'wscript.exe' -and $_.CommandLine -and ($_.CommandLine.ToLower().Contains(" + vbsQ + ") -or $_.CommandLine.ToLower().Contains(" + dirQ + "))) } | " +
    "ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }";
  const aliveQ =
    "$ErrorActionPreference='SilentlyContinue'; Write-Output (@(Get-CimInstance Win32_Process | " +
    "Where-Object { ($_.Name -ieq '" + name + ".exe' -and $_.ProcessId -ne " + selfPid + ") -or " +
    "($_.Name -ieq 'wscript.exe' -and $_.CommandLine -and ($_.CommandLine.ToLower().Contains(" + vbsQ + ") -or $_.CommandLine.ToLower().Contains(" + dirQ + "))) }).Count)";
  try { runPS(killQ, 20000); } catch (e) {}
  for (let i = 0; i < 15; i++) {
    let aliveTxt = null;
    try {
      const rr = runPS(aliveQ, 10000);
      if (rr && rr.status === 0 && rr.stdout != null) aliveTxt = String(rr.stdout).trim();
    } catch (e) {}
    if (aliveTxt !== null && /^[0\s]+$/.test(aliveTxt)) break;
    try { runPS(killQ, 20000); } catch (e) {}
    await sleep(300);
  }
  await sleep(350);
}

async function uninstallOldProgramFiles() {
  await stopProductProcesses(APP_NAME);
  if (!fs.existsSync(INSTALL_DIR)) return false;
  clearFileAttrsAndAcl(INSTALL_DIR, true);
  const keep = ['config.json', 'config.json.bak', 'agent.pfx', 'agent.cer', 'cache'];
  let hadOld = false;
  for (const f of fs.readdirSync(INSTALL_DIR)) {
    const low = f.toLowerCase();
    if (keep.indexOf(low) >= 0) continue;
    if (/\.(exe|vbs|cer|pfx)$/i.test(f) || low === 'uninstall.exe') hadOld = true;
    const full = path.join(INSTALL_DIR, f);
    let isDir = false;
    try { isDir = fs.statSync(full).isDirectory(); } catch (e) {}
    if (!isDir) clearFileAttrsAndAcl(full, false);
    if (!(await removeWithRetry(full, isDir))) {
      if (!isDir && /\.exe$/i.test(f)) {
        try { fs.renameSync(full, full + '.old.' + process.pid + '.' + Date.now()); } catch (e) {}
      }
    }
  }
  return hadOld;
}

function grantInstallDirDataAcl() {
  if (process.platform !== 'win32') return;
  try {
    const cacheDir = path.join(INSTALL_DIR, 'cache');
    if (!fs.existsSync(cacheDir)) fs.mkdirSync(cacheDir, { recursive: true });
    spawnSync('icacls', [cacheDir, '/grant', 'Users:(OI)(CI)M', '/T', '/C', '/Q'], { stdio: 'ignore', windowsHide: true });
  } catch (e) {}
}

async function doAuto() {
  if (await maybeStageFromNetwork()) return;
  const cfg = loadConfig();
  const isEn = resolveUiLang() === 1;

  if (!process.env.HFA_SILENT && fs.existsSync(EXE_PATH) && taskExists(TASK_NAME) && await portOpen(cfg.ports.http)) {
    showMsg(isEn ? (APP_NAME + ' is running') : (APP_NAME + ' 已在运行'),
      'http://127.0.0.1:' + cfg.ports.http + '/ping',
      'Information');
    return;
  }

  if (!isAdmin()) {
    elevateSelf(['--hfa-install-dir', INSTALL_DIR, '--hfa-lang', isEn ? 'en' : 'zh']);
    return;
  }

  if (!process.env.HFA_SILENT && !isAdmin()) {
    showMsg(isEn ? (APP_NAME + ' Install') : (APP_NAME + ' 安装'),
      isEn
        ? 'Administrator privileges are required. Please right-click and select "Run as administrator".'
        : '需要管理员权限。请右键安装包，选择“以管理员身份运行”。',
      'Error');
    process.exit(1);
  }

  await install();

  if (!process.env.HFA_SILENT) {
    const host = '127.0.0.1';
    const httpsLine = (cfg.ports.https && Number(cfg.ports.https) > 0)
      ? (isEn
        ? '· HTTPS: https://' + host + ':' + cfg.ports.https + '/ping\n'
        : '· HTTPS：https://' + host + ':' + cfg.ports.https + '/ping\n')
      : '';
    if (isEn) {
      showMsg(APP_NAME + ' v' + SERVICE_VER + ' installed',
        '· HTTP: http://' + host + ':' + cfg.ports.http + '/ping\n' +
        httpsLine +
        '· Config: ' + CONFIG_PATH + '\n\n' +
        'All non-executable extensions are allowed by default. To restrict file types or callers, edit config.json.\n\n' +
        'Uninstall: htmlFileAgent.exe --uninstall',
        'Information');
    } else {
      showMsg(APP_NAME + ' v' + SERVICE_VER + ' 部署成功',
        '· HTTP： http://' + host + ':' + cfg.ports.http + '/ping\n' +
        httpsLine +
        '· 配置：' + CONFIG_PATH + '\n\n' +
        '默认允许所有扩展名（除可执行文件），如需限制请编辑 config.json。\n\n' +
        '请完全关闭浏览器后再打开。\n' +
        '卸载：htmlFileAgent.exe --uninstall',
        'Information');
    }
  }
}

async function install() {
  if (!fs.existsSync(INSTALL_DIR)) fs.mkdirSync(INSTALL_DIR, { recursive: true });
  clearFileAttrsAndAcl(INSTALL_DIR, true);

  await uninstallOldProgramFiles();

  if (process.execPath.toLowerCase() !== EXE_PATH.toLowerCase()) {
    await deployFileRobust(process.execPath, EXE_PATH);
  }

  // config.json：缺失写默认；已有则先备份 .bak 并深度合并补齐新增默认键
  let cfgUpgraded = false;
  clearFileAttrsAndAcl(CONFIG_PATH, false);
  if (!fs.existsSync(CONFIG_PATH)) {
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(DEFAULT_CONFIG, null, 2), 'utf8');
  } else {
    let oldRaw = null;
    try { oldRaw = fs.readFileSync(CONFIG_PATH, 'utf8'); } catch (e) {}
    try {
      const oldCfg = oldRaw != null ? JSON.parse(oldRaw) : {};
      const merged = mergeConfigUpgrade(DEFAULT_CONFIG, (oldCfg && typeof oldCfg === 'object' && !Array.isArray(oldCfg)) ? oldCfg : {});
      if (oldRaw != null) { try { fs.writeFileSync(CONFIG_PATH + '.bak', oldRaw, 'utf8'); } catch (e) {} }
      fs.writeFileSync(CONFIG_PATH, JSON.stringify(merged, null, 2), 'utf8');
      cfgUpgraded = true;
    } catch (e) {
      try { if (oldRaw != null) fs.writeFileSync(CONFIG_PATH + '.bak', oldRaw, 'utf8'); } catch (e2) {}
    }
  }
  if (cfgUpgraded) { _cfgCache = null; _cfgMtime = 0; }

  const isCustomDir = INSTALL_DIR.toLowerCase() !== 'c:\\htmlfileagent';
  const envPrefix = 'set UV_THREADPOOL_SIZE=64' +
    (isCustomDir ? ' && set HFA_INSTALL_DIR=' + INSTALL_DIR + ' && set HFA_TASK_NAME=' + TASK_NAME : '');
  const vbsBody = 'CreateObject("WScript.Shell").Run "cmd /c ' + envPrefix + ' && ""' + EXE_PATH + '"" --serve", 0, False\r\n';
  const vbsTmp = VBS_PATH + '.new.' + process.pid;
  fs.writeFileSync(vbsTmp, vbsBody, 'ascii');
  await deployFileRobust(vbsTmp, VBS_PATH);
  try { if (fs.existsSync(vbsTmp)) fs.unlinkSync(vbsTmp); } catch (e) {}

  const effCfg = loadConfig();
  if (effCfg.ports && effCfg.ports.https && Number(effCfg.ports.https) > 0 && !fs.existsSync(PFX_PATH)) {
    makeCert();
  }

  grantInstallDirDataAcl();

  spawnSync('schtasks', ['/create', '/tn', TASK_NAME,
    '/tr', 'wscript.exe "' + VBS_PATH + '"',
    '/sc', 'onlogon', '/rl', 'limited', '/f'],
    { stdio: 'ignore', windowsHide: true });

  const started = startServiceDeElevated();
  if (!started || isCustomDir) {
    if (isCustomDir) {
      spawn(EXE_PATH, ['--serve'], { env: Object.assign({}, process.env, { HFA_INSTALL_DIR: INSTALL_DIR, HFA_TASK_NAME: TASK_NAME }), detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } else {
      spawn('wscript.exe', [VBS_PATH], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    }
  }

  for (let i = 0; i < 50; i++) {
    if (await portOpen(effCfg.ports.http)) return;
    await sleep(300);
  }
  throw new Error('service startup timed out');
}

// ============ 服务控制（--stop / --restart / /api/service-restart） ============
function serviceControlVbs(exePath, alsoRelaunch) {
  const rawExe = String(exePath || '');
  let longExe = rawExe;
  try { longExe = fs.realpathSync.native(rawExe); } catch (e) {}
  const exe = longExe.replace(/"/g, '""');
  const isCustomDir = INSTALL_DIR.toLowerCase() !== 'c:\\htmlfileagent';
  const envPrefix = 'set UV_THREADPOOL_SIZE=64' +
    (isCustomDir ? ' && set HFA_INSTALL_DIR=' + INSTALL_DIR + ' && set HFA_TASK_NAME=' + TASK_NAME : '');
  const cmdStr = 'cmd /c ' + envPrefix + ' && ""' + exe + '"" --serve';
  const longWql = longExe.replace(/\\/g, '\\\\').replace(/'/g, "''");
  const rawWql = rawExe.replace(/\\/g, '\\\\').replace(/'/g, "''");
  const pathCond = (longWql.toLowerCase() === rawWql.toLowerCase())
    ? "ExecutablePath='" + longWql + "'"
    : "(ExecutablePath='" + longWql + "' OR ExecutablePath='" + rawWql + "')";
  const lines = [
    'On Error Resume Next',
    'Set wmi = GetObject("winmgmts:\\\\.\\root\\cimv2")',
    'Set procs = wmi.ExecQuery("SELECT ProcessId FROM Win32_Process WHERE Name=\'htmlFileAgent.exe\' AND CommandLine LIKE \'%--serve%\' AND ' + pathCond + '")',
    'For Each p In procs',
    '  p.Terminate()',
    'Next',
    'WScript.Sleep 800'
  ];
  if (alsoRelaunch) {
    lines.push('CreateObject("WScript.Shell").Run "' + cmdStr.replace(/"/g, '""') + '", 0, False');
  }
  return lines.join('\r\n') + '\r\n';
}

function runServiceControl(alsoRelaunch) {
  try {
    const vbs = path.join(process.env.TEMP || process.env.TMP || '.', 'hfa-ctrl-' + (alsoRelaunch ? 'restart' : 'stop') + '-' + process.pid + '.vbs');
    fs.writeFileSync(vbs, Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(serviceControlVbs(EXE_PATH, alsoRelaunch), 'utf16le')]));
    spawnSync('wscript.exe', [vbs], { stdio: 'ignore', windowsHide: true, timeout: 15000 });
    try { fs.unlinkSync(vbs); } catch (e) {}
  } catch (e) {}
}

function startServiceDeElevated() {
  if (!fs.existsSync(VBS_PATH)) return false;
  try {
    const isCustomDir = INSTALL_DIR.toLowerCase() !== 'c:\\htmlfileagent';
    const tmpVbs = path.join(os.tmpdir(), 'hfa-svc-' + process.pid + '_' + Date.now() + '.vbs');
    const envSetup = isCustomDir
      ? 'Set sh = CreateObject("WScript.Shell")\r\nsh.Environment("Process")("HFA_INSTALL_DIR") = "' + INSTALL_DIR + '"\r\nsh.Environment("Process")("HFA_TASK_NAME") = "' + TASK_NAME + '"\r\n'
      : '';
    const vbs = 'On Error Resume Next\r\n' + envSetup +
      'CreateObject("WScript.Shell").Run "wscript.exe ""' + VBS_PATH.replace(/"/g, '""') + '""", 0, False\r\n' +
      'CreateObject("Scripting.FileSystemObject").DeleteFile WScript.ScriptFullName\r\n';
    fs.writeFileSync(tmpVbs, vbs, 'ascii');
    const child = spawn('explorer.exe', [tmpVbs], { detached: true, stdio: 'ignore', windowsHide: false });
    child.unref();
    return true;
  } catch (e) { return false; }
}

function doStop() { runServiceControl(false); }
function doRestart() { runServiceControl(true); }

// ============ 卸载 ============
async function doUninstall() {
  const isEn = resolveUiLang() === 1;
  if (!isAdmin()) {
    elevateSelf(['--uninstall', '--hfa-install-dir', INSTALL_DIR, '--hfa-lang', isEn ? 'en' : 'zh']);
    return;
  }
  if (!process.env.HFA_SILENT && !isAdmin()) {
    showMsg(isEn ? (APP_NAME + ' Uninstall') : (APP_NAME + ' 卸载'),
      isEn
        ? 'Administrator privileges are required to uninstall. Please run as administrator.'
        : '需要管理员权限才能卸载。请右键选择“以管理员身份运行”。',
      'Error');
    return;
  }

  await stopProductProcesses(APP_NAME);
  try {
    const cfg = loadConfig();
    const ports = [cfg.ports && cfg.ports.http, cfg.ports && cfg.ports.https]
      .filter(x => x && Number(x) > 0).join(',');
    if (ports) {
      runPS("Get-NetTCPConnection -LocalPort " + ports +
        " -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique | " +
        "ForEach-Object { Stop-Process -Id $_ -Force -ErrorAction SilentlyContinue }", 15000);
    }
  } catch (e) {}

  const uh = getUiHost();
  let certRemoved = false;
  if (uh) {
    try {
      const r = spawnSync(uh, ['--remove-root-cert', CERT_CN],
        { encoding: 'utf8', windowsHide: true, creationFlags: PS_CREATION_FLAGS, stdio: 'ignore', timeout: 30000 });
      certRemoved = !!(r && r.status === 0);
    } catch (e) {}
  }
  if (!certRemoved) {
    try {
      runPS("Get-ChildItem Cert:\\LocalMachine\\Root | Where-Object {$_.Subject -like '*" + CERT_CN + "*'} | " +
        "Remove-Item -Force -ErrorAction SilentlyContinue", 20000);
    } catch (e) {}
  }

  if (fs.existsSync(INSTALL_DIR)) clearFileAttrsAndAcl(INSTALL_DIR, true);
  [VBS_PATH, PFX_PATH, CER_PATH].forEach(f => {
    try { if (fs.existsSync(f)) { clearFileAttrsAndAcl(f, false); fs.unlinkSync(f); } } catch (e) {}
  });
  const cfgDir = loadConfig().cacheDir;
  if (cfgDir && cfgDir.toLowerCase() === path.join(INSTALL_DIR, 'cache').toLowerCase()) {
    await removeWithRetry(cfgDir, true);
  }

  if (!process.env.HFA_SILENT) {
    showMsg(isEn ? 'htmlFileAgent uninstalled' : '卸载完成',
      isEn ? 'htmlFileAgent.exe remains in ' + INSTALL_DIR : 'htmlFileAgent.exe 本体仍在 ' + INSTALL_DIR,
      'Information');
  }
}

// ============ 服务 ============
function runServer() {
  const cfg = loadConfig();
  http.createServer(handleRequest)
    .on('error', e => log('HTTP ' + cfg.ports.http + ' error: ' + (e.code || e.message)))
    .listen(cfg.ports.http, HOST, () => log('HTTP  http://' + HOST + ':' + cfg.ports.http));

  if (cfg.ports.https && Number(cfg.ports.https) > 0 && fs.existsSync(PFX_PATH)) {
    try {
      const pfx = fs.readFileSync(PFX_PATH);
      https.createServer({ pfx, passphrase: PFX_PASS }, handleRequest)
        .on('error', e => log('HTTPS ' + cfg.ports.https + ' error: ' + (e.code || e.message)))
        .listen(cfg.ports.https, HOST, () => log('HTTPS https://' + HOST + ':' + cfg.ports.https));
    } catch (e) {
      log('HTTPS disabled: ' + e.message);
    }
  }
  setTimeout(() => cleanupCache(false).catch(() => {}), 5000);
}

function handleRequest(req, res) {
  const cfg = loadConfig();

  // —— 调用方白名单门禁：兼容既有 allowedHosts 裸主机名/IP 与完整 Origin（含端口）——
  const origin = String(req.headers.origin || '');
  const hostHeader = String(req.headers.host || '').toLowerCase();
  const hostOnly = hostHeader.replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
  let caller = '';
  if (origin) {
    if (origin === 'null') return sendJson(res, 403, { ok: false, error: 'caller not allowed' });
    try { caller = new URL(origin).hostname.toLowerCase(); }
    catch (e) { return sendJson(res, 403, { ok: false, error: 'caller not allowed' }); }
  } else {
    caller = hostOnly;
  }
  const selfHosts = ['127.0.0.1', 'localhost', '::1'];
  const callerList = (cfg.allowedHosts || []).map(x => String(x).trim().toLowerCase()).filter(Boolean);
  const originLow = origin.toLowerCase().replace(/\/+$/, '');
  const isSelf = selfHosts.indexOf(caller) >= 0 && (
    !origin ||
    selfHosts.indexOf(hostOnly) >= 0 ||
    hostOnly === ''
  );
  const isAllowedCaller = isSelf ||
    callerList.indexOf(caller) >= 0 ||
    (originLow && callerList.indexOf(originLow) >= 0);
  if (!isAllowedCaller) {
    return sendJson(res, 403, { ok: false, error: 'caller not allowed' });
  }

  res.setHeader('Access-Control-Allow-Origin', origin || '*');
  if (origin) res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Requested-With, Access-Control-Request-Private-Network, Authorization');
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
  res.setHeader('Access-Control-Max-Age', '600');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

  let parsed;
  try { parsed = urlLib.parse(req.url, true); }
  catch (e) { return sendJson(res, 400, { ok: false, error: 'bad url' }); }

  const p = parsed.pathname, q = parsed.query || {};

  if (p === '/ping') {
    return sendJson(res, 200, {
      ok: true, service: 'html-file-agent', version: SERVICE_VER, pid: process.pid,
      isLocal: isLocalRequest(req),
      ports: cfg.ports,
      sources: Object.keys(cfg.sources),
      mode: cfg.mode,
      allowAllExtensions: cfg.allowedExtensions.length === 0,
      allowedExtensions: cfg.allowedExtensions
    });
  }

  if (p === '/api/service-restart' && req.method === 'POST') {
    if (!isLocalRequest(req)) return sendJson(res, 403, { ok: false, error: 'local only' });
    sendJson(res, 200, { ok: true, restarting: true });
    setTimeout(() => doRestart(), 200);
    return;
  }

  if (p === '/open' || p === '/exists' || p === '/reveal' || p === '/open-folder') {
    return handleFileOp(p, q, res, cfg).catch(err => {
      sendJson(res, 500, { ok: false, error: String(err && err.message || err) });
    });
  }

  if (p === '/cache/clear') {
    cleanupCache(true).then(() => sendJson(res, 200, { ok: true }))
      .catch(e => sendJson(res, 500, { ok: false, error: String(e) }));
    return;
  }

  if (p === '/api/share-copy') {
    return shareCopyOp(req, res, cfg).catch(err => {
      sendJson(res, 500, { ok: false, error: String(err && err.message || err) });
    });
  }

  sendJson(res, 404, { ok: false, error: 'not found' });
}

// ============ 文件操作 ============
async function handleFileOp(op, q, res, cfg) {
  let target;
  try { target = await resolveTarget(q, cfg); }
  catch (e) { return sendJson(res, 403, { ok: false, error: e.message }); }
  if (!target) return sendJson(res, 403, { ok: false, error: 'path not allowed' });

  const checkPath = target.displayPath || target.localPath || '';
  const deniedReason = checkDeniedPath(checkPath, cfg);
  if (deniedReason) return sendJson(res, 403, { ok: false, error: deniedReason });

  const extCheck = checkExtension(checkPath, cfg);
  if (!extCheck.ok) {
    return sendJson(res, 403, { ok: false, error: extCheck.reason });
  }

  let localPath;
  try { localPath = await obtainLocal(target, cfg); }
  catch (e) { return sendJson(res, 404, { ok: false, error: e.message }); }

  if (op === '/exists') return sendJson(res, 200, { ok: true, exists: true, path: target.displayPath });

  if (op === '/open') {
    let replied = false;
    const reply = (data) => {
      if (replied) return;
      replied = true;
      sendJson(res, data.ok ? 200 : 500, data);
    };

    try {
      const child = spawn('explorer.exe', [localPath], {
        windowsHide: true, detached: true, stdio: 'ignore'
      });

      child.on('error', (err) => {
        log('explorer 失败，降级 rundll32: ' + err.message);
        try {
          const child2 = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', localPath], {
            windowsHide: true, detached: true, stdio: 'ignore'
          });
          child2.on('error', () => {
            reply({ ok: false, error: '系统拒绝执行打开命令' });
          });
          child2.unref();
          reply({ ok: true, path: target.displayPath, local: localPath, method: 'rundll32-fallback' });
        } catch (e2) {
          reply({ ok: false, error: '系统拒绝执行' });
        }
      });

      child.unref();

      setTimeout(() => {
        reply({ ok: true, path: target.displayPath, local: localPath, method: 'explorer' });
      }, 100);
    } catch (e) {
      reply({ ok: false, error: 'open failed: ' + e.message });
    }
    return;
  }

  if (op === '/reveal') {
    try {
      if (/,/.test(localPath)) {
        const folderPath = path.win32.dirname(localPath);
        const ch = spawn('explorer.exe', [folderPath], { windowsHide: false, detached: true, stdio: 'ignore' });
        let revErr = false;
        ch.on('error', (err) => {
          revErr = true;
          sendJson(res, 500, { ok: false, error: 'reveal failed: ' + err.message });
        });
        ch.unref();
        if (!revErr) return sendJson(res, 200, { ok: true, degradedToFolder: true, folder: folderPath });
        return;
      }
      // /select, 与路径合并为单参数，确保 UNC 与中文路径正确选中
      const child = spawn('explorer.exe', ['/select,' + localPath],
        { windowsHide: false, detached: true, stdio: 'ignore' });
      let revErr = false;
      child.on('error', (err) => {
        revErr = true;
        sendJson(res, 500, { ok: false, error: 'reveal failed: ' + err.message });
      });
      child.unref();
      if (!revErr) return sendJson(res, 200, { ok: true });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: 'reveal failed: ' + e.message });
    }
    return;
  }

  if (op === '/open-folder') {
    try {
      const folderPath = path.win32.dirname(localPath);
      const child = spawn('explorer.exe', [folderPath],
        { windowsHide: false, detached: true, stdio: 'ignore' });
      let errFlag = false;
      child.on('error', (err) => {
        errFlag = true;
        sendJson(res, 500, { ok: false, error: 'open folder failed: ' + err.message });
      });
      child.unref();
      if (!errFlag) return sendJson(res, 200, { ok: true, folder: folderPath });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: 'open folder failed: ' + e.message });
    }
  }
}

function normalizeExtPath(p) {
  const s = String(p || '').trim();
  return s.replace(/[ .]+$/, '');
}

function checkExtension(filePath, cfg) {
  const cleaned = normalizeExtPath(filePath);
  const ext = path.win32.extname(cleaned).toLowerCase();

  if (cfg.blockExecutables && ext && cfg.blockedExtensions.indexOf(ext) >= 0) {
    return { ok: false, reason: 'executable blocked: ' + ext };
  }

  if (cfg.allowedExtensions.length > 0) {
    if (!ext) return { ok: false, reason: 'file has no extension' };
    if (cfg.allowedExtensions.indexOf(ext) < 0) {
      return { ok: false, reason: 'extension not in whitelist: ' + ext };
    }
  }

  return { ok: true };
}

// ============ 分享（1.5.0，本机专属剪贴板文件分享接口） ============
function hasUnsafeName(p) {
  return /["<>|*?\u0000-\u001f]/.test(String(p || ''));
}

function isLocalRequest(req) {
  const hdrs = (req && req.headers) || {};
  // 经反向代理转发的外部请求一律不视为本机直连
  if (hdrs['x-forwarded-for'] || hdrs['forwarded'] || hdrs['x-real-ip'] || hdrs['cf-connecting-ip'] || hdrs['true-client-ip']) {
    return false;
  }
  let a = String((req.socket && req.socket.remoteAddress) || '').toLowerCase();
  if (a.startsWith('::ffff:')) a = a.slice(7);
  if (a === '127.0.0.1' || a === '::1' || a === 'localhost') return true;
  try {
    const ifs = os.networkInterfaces();
    for (const name of Object.keys(ifs)) {
      for (const it of ifs[name] || []) {
        if (String(it.address).toLowerCase() === a) return true;
      }
    }
  } catch (e) {}
  return false;
}

function readBody(req, limit = 10 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > limit) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sharePsQuote(s) { return String(s).replace(/'/g, "''"); }

function sharePsRun(script, timeoutMs) {
  return new Promise((resolve) => {
    let out = '', settled = false;
    const fin = (code, o) => { if (!settled) { settled = true; resolve({ code, out: String(o || '').trim() }); } };
    let proc;
    try {
      proc = spawn('powershell', ['-NoProfile', '-NonInteractive', '-STA', '-WindowStyle', 'Hidden', '-EncodedCommand',
        Buffer.from(script, 'utf16le').toString('base64')],
        { windowsHide: true, creationFlags: PS_CREATION_FLAGS, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch (e) { return fin(-1, 'ERR:' + String(e && e.message || e)); }
    const killTimer = setTimeout(() => { try { proc.kill(); } catch (e) {} }, timeoutMs || 15000);
    proc.stdout.on('data', d => { out += d; });
    proc.on('error', e => { clearTimeout(killTimer); fin(-1, 'ERR:' + String(e && e.message || e)); });
    proc.on('close', code => { clearTimeout(killTimer); fin(code, out); });
  });
}

function shareClipboardPs(files) {
  const list = files.map(f => '  [void]$l.Add(\'' + sharePsQuote(f) + '\')').join('\n');
  return [
    '$ErrorActionPreference = "Stop"',
    'Add-Type -AssemblyName System.Windows.Forms',
    '$l = New-Object System.Collections.Specialized.StringCollection',
    list,
    '[System.Windows.Forms.Clipboard]::SetFileDropList($l)',
    '[Console]::Out.Write("OK")'
  ].join('\n');
}

async function shareCopyOp(req, res, cfg) {
  if (!isLocalRequest(req)) return sendJson(res, 403, { ok: false, error: 'local only' });
  let data = {};
  try { data = JSON.parse((await readBody(req)) || '{}') || {}; } catch (e) { data = {}; }
  const raw = Array.isArray(data.paths) ? data.paths : [];
  if (!raw.length || raw.length > 50) return sendJson(res, 400, { ok: false, error: 'bad paths' });

  const files = [];
  for (const p0 of raw) {
    const p = String(p0 || '');
    if (!p || p.indexOf('::') >= 0) return sendJson(res, 400, { ok: false, error: 'archive entries not shareable' });
    try { assertCleanForm(p); }
    catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
    const extCheck = checkExtension(p, cfg);
    if (!extCheck.ok) return sendJson(res, 403, { ok: false, error: extCheck.reason });
    if (hasUnsafeName(p)) return sendJson(res, 400, { ok: false, error: 'invalid characters in path' });
    let target;
    try { target = await resolveTarget({ path: p }, cfg); }
    catch (e) { return sendJson(res, 403, { ok: false, error: e.message }); }
    if (!target || target.type !== 'local') return sendJson(res, 403, { ok: false, error: 'path not allowed' });
    const deniedReason = checkDeniedPath(target.localPath, cfg);
    if (deniedReason) return sendJson(res, 403, { ok: false, error: deniedReason });
    let st;
    try { st = await fs.promises.stat(target.localPath); }
    catch (e) { return sendJson(res, 404, { ok: false, error: 'file not found' }); }
    if (!st.isFile()) return sendJson(res, 400, { ok: false, error: 'only files can be shared' });
    files.push(target.localPath);
  }
  const r = await sharePsRun(shareClipboardPs(files), 15000);
  if (r.out === 'OK') return sendJson(res, 200, { ok: true });
  return sendJson(res, 500, { ok: false, error: 'clipboard failed: ' + r.out.slice(0, 200) });
}

// ============ 路径安全与 Resolver ============
const DOS_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

function wildcardToRegex(pattern) {
  const esc = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  return new RegExp('^' + esc.replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i');
}

function matchAnyRoot(absPath, roots) {
  const norm = path.win32.normalize(absPath);
  for (const r of roots) {
    if (!r) continue;
    if (r.indexOf('*') < 0 && r.indexOf('?') < 0) {
      const rl = r.toLowerCase(), nl = norm.toLowerCase();
      const prefix = rl.endsWith('\\') ? rl : rl + '\\';
      if (nl === rl || nl.startsWith(prefix)) return true;
      continue;
    }
    if (r === '*') return true;
    if (r.endsWith('\\*')) {
      const rootDir = r.slice(0, -2);
      const nl2 = norm.toLowerCase(), rd = rootDir.toLowerCase();
      if (nl2 === rd || nl2.startsWith(rd + '\\')) return true;
      continue;
    }
    const pat = r.endsWith('*') ? r : r + '*';
    if (wildcardToRegex(pat).test(norm)) return true;
  }
  return false;
}

function assertCleanForm(p) {
  const raw = String(p || '').trim();
  if (!raw) throw new Error('path required');
  // 1) 拦截 Windows 设备命名空间路径（\\.\ 与 \\?\）
  if (/^[\\\/]{2}[.?][\\\/]/.test(raw)) throw new Error('device namespace path rejected');
  const base = path.win32.basename(raw);
  // 2) 拦截尾部点/空格与 NTFS ADS 冒号
  if (/[ .]$/.test(base) || base.indexOf(':') >= 0)
    throw new Error('invalid path form: ' + base);
  // 3) 拦截 DOS 保留设备名（CON / PRN / AUX / NUL / COM1-9 / LPT1-9 含带扩展名）
  if (DOS_RESERVED_RE.test(base))
    throw new Error('reserved device name rejected: ' + base);
}

function pathMatchesDirPrefix(targetPath, dirPrefix) {
  if (!targetPath || !dirPrefix) return false;
  const norm = String(targetPath).toLowerCase().replace(/\//g, '\\').replace(/[\\]+$/, '');
  const pref = String(dirPrefix).toLowerCase().replace(/\//g, '\\').replace(/[\\]+$/, '');
  if (!pref) return false;
  return norm === pref || norm.startsWith(pref + '\\');
}

function checkDeniedPath(absPath, cfg) {
  if (!absPath) return null;
  const norm = path.win32.normalize(String(absPath));
  // 始终拒绝自身安装目录与默认安装目录（防止打开 config.json / agent.pfx 等敏感配置与私钥）
  if ((INSTALL_DIR && pathMatchesDirPrefix(norm, INSTALL_DIR)) || pathMatchesDirPrefix(norm, 'C:\\htmlFileAgent')) {
    return 'access denied: protected install directory';
  }
  const deniedList = (cfg && Array.isArray(cfg.deniedPaths)) ? cfg.deniedPaths : [];
  let realNorm = null;
  try { if (fs.existsSync(norm)) realNorm = fs.realpathSync.native(norm); } catch (e) {}
  for (const d of deniedList) {
    if (!d) continue;
    const dc = String(d).trim();
    if (!dc) continue;
    if (dc.indexOf('*') >= 0 || dc.indexOf('?') >= 0) {
      if (matchAnyRoot(norm, [dc]) || (realNorm && matchAnyRoot(realNorm, [dc]))) {
        return 'access denied: path in deniedPaths';
      }
    } else {
      let dNorm;
      try { dNorm = path.win32.normalize(dc); } catch (e) { dNorm = dc; }
      if (pathMatchesDirPrefix(norm, dNorm) || (realNorm && pathMatchesDirPrefix(realNorm, dNorm))) {
        return 'access denied: path in deniedPaths';
      }
    }
  }
  return null;
}

async function resolveTarget(q, cfg) {
  assertCleanForm(q.path);
  if (q.source) {
    const src = cfg.sources[q.source];
    if (!src) throw new Error('unknown source: ' + q.source);
    const rel = String(q.path || '').replace(/^[\\\/]+/, '');
    if (!rel) throw new Error('path required');
    if (/[\x00-\x1f]/.test(rel)) throw new Error('invalid characters');

    if (src.type === 'local') {
      const candidates = [];
      for (const root of src.roots) {
        if (root === '*' || root === '**') {
          let abs;
          try { abs = path.win32.normalize(rel); } catch (e) { continue; }
          if (!abs.startsWith('\\\\') && !/^[A-Za-z]:\\/.test(abs)) continue;
          assertCleanForm(abs);
          candidates.push(abs);
        } else {
          const base = root.replace(/[*?]/g, '');
          const abs = path.win32.join(base, rel);
          if (!matchAnyRoot(abs, [root])) continue;
          assertCleanForm(abs);
          candidates.push(abs);
        }
      }
      if (!candidates.length) throw new Error('path escapes all roots');
      const chosen = src.tryAll === false
        ? candidates[0]
        : candidates.find(p => { try { return fs.existsSync(p); } catch (e) { return false; } }) || candidates[0];
      const deniedChosen = checkDeniedPath(chosen, cfg);
      if (deniedChosen) throw new Error(deniedChosen);
      return { type: 'local', displayPath: chosen, localPath: chosen, source: q.source };
    }
    if (src.type === 'http') {
      const base = src.base.endsWith('/') ? src.base : src.base + '/';
      const safeRel = rel.split(/[\\\/]/).map(encodeURIComponent).join('/');
      const url = base + safeRel;
      checkHost(url, cfg);
      return { type: 'http', displayPath: url, url, source: q.source, auth: src.auth };
    }
    throw new Error('unsupported source type');
  }

  const abs = String(q.path || '');
  if (!abs) throw new Error('path required');
  if (/[\x00-\x1f]/.test(abs)) throw new Error('invalid characters');
  let norm;
  try { norm = path.win32.normalize(abs); } catch (e) { throw new Error('invalid path'); }
  if (!norm.startsWith('\\\\') && !/^[A-Za-z]:\\/.test(norm)) {
    throw new Error('must be absolute path');
  }
  assertCleanForm(norm);

  for (const name of Object.keys(cfg.sources)) {
    const src = cfg.sources[name];
    if (src.type !== 'local') continue;
    if (matchAnyRoot(norm, src.roots)) {
      const deniedNorm = checkDeniedPath(norm, cfg);
      if (deniedNorm) throw new Error(deniedNorm);
      return { type: 'local', displayPath: norm, localPath: norm, source: name };
    }
  }
  throw new Error('path not in any configured source');
}

function checkHost(urlStr, cfg) {
  if (!cfg.allowedHosts || !cfg.allowedHosts.length) return;
  const u = new URL(urlStr);
  const host = u.hostname.toLowerCase();
  const originLow = u.origin.toLowerCase().replace(/\/+$/, '');
  const allowed = cfg.allowedHosts.map(x => String(x).trim().toLowerCase()).filter(Boolean);
  if (allowed.indexOf(host) < 0 && allowed.indexOf(originLow) < 0) {
    throw new Error('host not allowed: ' + u.hostname);
  }
}

// ============ Fetcher ============
async function obtainLocal(target, cfg) {
  if (target.type === 'local') {
    if (!fs.existsSync(target.localPath)) {
      throw new Error('file not found or no access: ' + target.displayPath);
    }
    return target.localPath;
  }
  if (target.type === 'http') return await downloadToCache(target, cfg);
  throw new Error('unsupported target type');
}

async function downloadToCache(target, cfg) {
  const cacheDir = cfg.cacheDir;
  if (!fs.existsSync(cacheDir)) fs.mkdirSync(cacheDir, { recursive: true });

  const urlPath = new URL(target.url).pathname;
  const ext = path.win32.extname(urlPath) || '.dat';
  const hash = crypto.createHash('sha1')
    .update(target.url + (target.auth ? target.auth.user : ''))
    .digest('hex').slice(0, 16);
  const fpath = path.join(cacheDir, hash + ext);

  if (fs.existsSync(fpath)) {
    const st = fs.statSync(fpath);
    if ((Date.now() - st.mtimeMs) / 3600000 < cfg.cacheMaxAgeHours) {
      try { fs.utimesSync(fpath, new Date(), new Date()); } catch (e) {}
      return fpath;
    }
  }

  const tmp = fpath + '.part.' + process.pid;
  try {
    await httpDownload(target.url, tmp, {
      timeoutMs: cfg.downloadTimeoutMs,
      auth: target.auth,
      cfg
    }, 0);
    if (fs.existsSync(fpath)) fs.unlinkSync(fpath);
    fs.renameSync(tmp, fpath);
    return fpath;
  } catch (e) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) {}
    throw new Error('download failed: ' + e.message);
  }
}

function httpDownload(urlStr, destPath, opts, redirectCount) {
  const hops = Number(redirectCount) || 0;
  if (hops > 5) return Promise.reject(new Error('too many redirects'));
  // 每次请求（含重定向跳转后）均执行主机白名单校验，防 302 绕过 SSRF
  if (opts && opts.cfg) {
    try { checkHost(urlStr, opts.cfg); }
    catch (e) { return Promise.reject(e); }
  }
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const lib = u.protocol === 'https:' ? https : http;
    const headers = {};
    if (opts.auth && opts.auth.user) {
      headers['Authorization'] = 'Basic ' +
        Buffer.from(opts.auth.user + ':' + (opts.auth.pass || '')).toString('base64');
    }
    const req = lib.get(u, { headers, timeout: opts.timeoutMs }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        const next = new URL(res.headers.location, u).toString();
        res.resume();
        return httpDownload(next, destPath, opts, hops + 1).then(resolve, reject);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error('HTTP ' + res.statusCode));
      }
      pipeAsync(res, fs.createWriteStream(destPath)).then(resolve, reject);
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

async function cleanupCache(force) {
  const cfg = loadConfig();
  if (!cfg.cacheDir || !fs.existsSync(cfg.cacheDir)) return;
  const maxMs = (cfg.cacheMaxAgeHours || 24) * 3600000;
  const now = Date.now();
  const walk = (dir, depth) => {
    if (depth > 6 || !fs.existsSync(dir)) return;
    let entries;
    try { entries = fs.readdirSync(dir); } catch (e) { return; }
    for (const f of entries) {
      const full = path.join(dir, f);
      try {
        const st = fs.lstatSync(full);
        if (st.isDirectory()) {
          walk(full, depth + 1);
          try { if (fs.readdirSync(full).length === 0) fs.rmdirSync(full); } catch (e) {}
        } else if (st.isFile()) {
          const isStalePart = /\.part\.\d+$/i.test(f) && (now - st.mtimeMs > 3600000);
          if (force || isStalePart || now - st.mtimeMs > maxMs) fs.unlinkSync(full);
        }
      } catch (e) {}
    }
  };
  walk(cfg.cacheDir, 0);
}

// ============ 原生 UI 辅助（按内容 SHA-256 前 10 位哈希独立命名） ============
let _uiHostPath;
function getUiHost() {
  if (_uiHostPath !== undefined) return _uiHostPath;
  _uiHostPath = '';
  if (!EMBEDDED_UIHOST_B64) return _uiHostPath;
  try {
    const buf = Buffer.from(EMBEDDED_UIHOST_B64, 'base64');
    const hash10 = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 10);
    const dest = path.join(process.env.TEMP || process.env.TMP || '.', 'fn_uh_' + hash10 + '.exe');
    if (!fs.existsSync(dest) || fs.statSync(dest).size !== buf.length) {
      fs.writeFileSync(dest, buf);
    }
    _uiHostPath = dest;
  } catch (e) { _uiHostPath = ''; }
  return _uiHostPath;
}

function resolveUiLang() {
  const v = (process.env.HFA_UI_LANG || '').trim().toLowerCase();
  if (v === 'en') return 1;
  if (v === 'zh') return 0;
  try {
    const loc = String((Intl.DateTimeFormat().resolvedOptions().locale || '')).toLowerCase();
    if (loc) return loc.indexOf('zh') === 0 ? 0 : 1;
  } catch (e) {}
  try {
    const r = runPS('[System.Globalization.CultureInfo]::CurrentUICulture.TwoLetterISOLanguageName', 8000);
    return ((r.stdout || '').trim().toLowerCase() === 'zh') ? 0 : 1;
  } catch (e) { return 0; }
}

// ============ 工具 ============
function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

function isAdmin() {
  if (process.platform !== 'win32') return false;
  try {
    const ps = "$p = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent()); " +
      "if ($p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { 'True' } else { 'False' }";
    const r = runPS(ps, 10000);
    if (r && r.status === 0 && typeof r.stdout === 'string') {
      const out = r.stdout.trim();
      if (out === 'True') return true;
      if (out === 'False') return false;
    }
  } catch (e) {}
  try {
    const sysRoot = process.env.SystemRoot || 'C:\\Windows';
    const probe = path.join(sysRoot, 'System32', '.hfa_adm_' + process.pid + '_' + Date.now() + '.tmp');
    fs.writeFileSync(probe, '1');
    try { fs.unlinkSync(probe); } catch (e) {}
    return true;
  } catch (e) {}
  return false;
}

function elevateSelf(args) {
  const exe = process.execPath.replace(/'/g, "''");
  let ps = "Start-Process -FilePath '" + exe + "'";
  if (args && args.length) {
    ps += ' -ArgumentList ' + args.map(a => "'" + a.replace(/'/g, "''") + "'").join(',');
  }
  ps += ' -Verb RunAs; Write-Output \'OK\'';
  ps = 'try { ' + ps + ' } catch { Write-Output \'FAIL\' }';
  let ok = false;
  try {
    const r = runPS(ps, 30000);
    ok = ((r && r.stdout) || '').includes('OK');
  } catch (e) {}
  if (!ok) {
    const isEn = resolveUiLang() === 1;
    try {
      showMsg(isEn ? (APP_NAME + ' Install') : (APP_NAME + ' 安装'),
        isEn
          ? 'Administrator privileges are required. Please right-click the installer and select "Run as administrator".'
          : '需要管理员权限。请右键安装包，选择“以管理员身份运行”。',
        'Warning');
    } catch (e) {}
  }
  process.exit(0);
}

function makeCert() {
  const uh = getUiHost();
  if (uh) {
    try {
      const r = spawnSync(uh, ['--make-cert', CERT_CN, PFX_PATH, CER_PATH, PFX_PASS],
        { encoding: 'utf8', windowsHide: true, creationFlags: PS_CREATION_FLAGS, stdio: 'ignore', timeout: 60000 });
      if (r && r.status === 0 && fs.existsSync(PFX_PATH) && fs.existsSync(CER_PATH)) return;
      log('native cert failed (status=' + (r && r.status) + '), fallback to powershell');
    } catch (e) {
      log('native cert error, fallback to powershell: ' + (e && e.message || e));
    }
  }
  const ps = `
$ErrorActionPreference = 'Stop'
try {
  $c = New-SelfSignedCertificate -Subject 'CN=${CERT_CN} Local' -DnsName 'localhost','127.0.0.1','::1' ` +
    `-CertStoreLocation Cert:\\LocalMachine\\My -NotAfter (Get-Date).AddYears(10) ` +
    `-KeyExportPolicy Exportable -KeyLength 2048
  $p = ConvertTo-SecureString -String '${PFX_PASS}' -Force -AsPlainText
  Export-PfxCertificate -Cert $c -FilePath '${PFX_PATH}' -Password $p | Out-Null
  $c | Export-Certificate -FilePath '${CER_PATH}' -Type CERT | Out-Null
  Import-Certificate -FilePath '${CER_PATH}' -CertStoreLocation Cert:\\LocalMachine\\Root | Out-Null
  Write-Output 'OK'
} catch { Write-Output ('ERR:' + $_.Exception.Message) }
`;
  const r = runPS(ps, 60000);
  if (!/OK/.test((r && r.stdout) || '')) log('cert warning: ' + (((r && r.stdout) || (r && r.stderr)) || ''));
}

function runPS(script, timeoutMs) {
  return spawnSync('powershell',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-EncodedCommand',
     Buffer.from(script, 'utf16le').toString('base64')],
    { encoding: 'utf8', windowsHide: true, creationFlags: PS_CREATION_FLAGS, timeout: timeoutMs || 60000 });
}

function showMsg(title, msg, icon) {
  const uh = getUiHost();
  if (uh) {
    try {
      const r = spawnSync(uh, ['--msg', String(title) + (msg ? '\n\n' + String(msg) : ''), String(title), String(icon || 'Information')],
        { stdio: 'ignore' });
      if (r && r.status === 0) return;
    } catch (e) {}
  }
  const ps = `
Add-Type -AssemblyName PresentationFramework
[System.Windows.MessageBox]::Show(
  '${String(msg).replace(/'/g, "''")}',
  '${String(title).replace(/'/g, "''")}',
  'OK',
  '${icon || 'Information'}'
) | Out-Null
`;
  try { runPS(ps, 60000); } catch (e) {}
}

function taskExists(name) {
  return spawnSync('schtasks', ['/query', '/tn', name],
    { stdio: 'ignore', windowsHide: true }).status === 0;
}

function portOpen(port) {
  return new Promise(resolve => {
    const s = net.connect({ host: HOST, port });
    let done = false;
    const fin = ok => { if (!done) { done = true; s.destroy(); resolve(ok); } };
    s.once('connect', () => fin(true));
    s.once('error', () => fin(false));
    s.setTimeout(800, () => fin(false));
  });
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function log(s) { try { console.log('[html-file-agent] ' + s); } catch (e) {} }
