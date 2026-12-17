import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { CONFIG_FILE, readJson, writeJsonAtomic, ensureDir, DATA_DIR, WB_CLI_AUTH_FILE } from './util.js';

export const COLORS = ['violet', 'blue', 'teal', 'amber', 'rose', 'lime', 'indigo', 'cyan', 'orange', 'pink'];

const DEFAULT_CONFIG = {
  port: 4317,
  activeProject: '',
  guides: {
    maxDepth: 2,          // 一次用户指令最多向下转交几层（防无限接力）
    maxAutoPerMin: 18,    // 每分钟自动转交上限，超过自动暂停
    windowSec: 60,
  },
  // 单任务看门狗：连续 idleTimeoutMs 没有任何输出/工具活动就判定卡死 → kill 进程树 → 重试
  // 重试次数用尽才发 agent_error 释放队列。重试会清掉该成员 sessionId（坏会话是常见卡死原因）。
  runner: {
    idleTimeoutMs: 600000,  // 10 分钟无进展判卡死
    maxRetries: 2,          // 最多重试 2 次（共执行 3 次）
  },
  adapters: {
    claude: {
      bin: '',
      runArgs: ['--permission-mode', 'bypassPermissions'],
    },
    codex: {
      bin: '',
      execArgs: ['--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox'],
    },
    dsh: {
      bin: '',
      script: '',
    },
    workbuddy: {
      bin: '',
      script: '',
    },
  },
  modelCatalog: {
    claude: ['sonnet', 'opus', 'haiku'],
    codex: [],
    dsh: [],
    workbuddy: ['auto'],
    mock: ['deck-fast', 'deck-balanced', 'deck-deep'],
    cli: [],
  },
};

export function loadConfig() {
  ensureDir(DATA_DIR);
  const raw = readJson(CONFIG_FILE, {}) || {};
  const cfg = {
    ...DEFAULT_CONFIG,
    ...raw,
    guides: { ...DEFAULT_CONFIG.guides, ...(raw.guides || {}) },
    runner: { ...DEFAULT_CONFIG.runner, ...(raw.runner || {}) },
    adapters: {
      claude: { ...DEFAULT_CONFIG.adapters.claude, ...(raw.adapters?.claude || {}) },
      codex: { ...DEFAULT_CONFIG.adapters.codex, ...(raw.adapters?.codex || {}) },
      dsh: { ...DEFAULT_CONFIG.adapters.dsh, ...(raw.adapters?.dsh || {}) },
      workbuddy: { ...DEFAULT_CONFIG.adapters.workbuddy, ...(raw.adapters?.workbuddy || {}) },
    },
    modelCatalog: { ...DEFAULT_CONFIG.modelCatalog, ...(raw.modelCatalog || {}) },
  };
  if (!fs.existsSync(CONFIG_FILE)) writeJsonAtomic(CONFIG_FILE, cfg);
  return cfg;
}

export function saveConfig(cfg) {
  writeJsonAtomic(CONFIG_FILE, cfg);
}

function probeVersion(bin) {
  try {
    const r = spawnSync(bin, ['--version'], { timeout: 6000, encoding: 'utf8', windowsHide: true });
    const out = `${r.stdout || ''} ${r.stderr || ''}`.trim();
    const m = out.match(/\d+\.\d+[\w.\-]*/);
    return { ok: r.status === 0 || !!m, version: m ? m[0] : out.split(/\r?\n/)[0] || '' };
  } catch (e) {
    return { ok: false, version: '', error: String(e.message || e) };
  }
}

/** 找到 Claude Code 的原生可执行文件（不走 .cmd，避免 Windows 引号转义问题） */
export function detectClaude(cfg) {
  const appdata = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const candidates = [
    cfg?.adapters?.claude?.bin,
    path.join(appdata, 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'),
    path.join(local, 'Programs', 'claude', 'claude.exe'),
    path.join(os.homedir(), '.local', 'bin', 'claude.exe'),
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return '';
}

/** 商店版 Codex 装在受 ACL 保护的 WindowsApps 里，Node 无法直接 readdir；
 *  用 PowerShell 的 Get-AppxPackage 拿安装位置（失败则静默跳过） */
function codexFromAppx() {
  try {
    const ps = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', "(Get-AppxPackage -Name 'OpenAI.Codex' | Sort-Object Version -Descending | Select-Object -First 1).InstallLocation"],
      { timeout: 15000, encoding: 'utf8', windowsHide: true },
    );
    const lines = String(ps.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    const loc = lines[lines.length - 1];
    if (loc && fs.existsSync(loc)) {
      const exe = path.join(loc, 'app', 'resources', 'codex.exe');
      if (fs.existsSync(exe)) return exe;
    }
  } catch { /* ignore */ }
  return '';
}

/** 在 Microsoft Store 安装目录里找最新的 Codex CLI */
export function detectCodex(cfg) {
  const candidates = [cfg?.adapters?.codex?.bin].filter(Boolean);
  // 1) 优先问 PowerShell（能绕过 WindowsApps 的目录枚举限制）
  const appx = codexFromAppx();
  if (appx) candidates.push(appx);
  const roots = [
    'C:\\Program Files\\WindowsApps',
    path.join(os.homedir(), 'AppData', 'Local', 'Microsoft', 'WindowsApps'),
  ];
  for (const root of roots) {
    let dirs = [];
    try {
      dirs = fs.readdirSync(root, { withFileTypes: true }).map((d) => d.name);
    } catch {
      continue;
    }
    const pkgs = dirs
      .filter((n) => /^OpenAI\.Codex_/i.test(n) && !/PrimaryRuntime/i.test(n))
      .map((n) => ({ n, ver: (n.match(/OpenAI\.Codex_([\d.]+)/) || [])[1] || '0' }))
      .sort((a, b) => compareVer(b.ver, a.ver));
    for (const p of pkgs) {
      const exe = path.join(root, p.n, 'app', 'resources', 'codex.exe');
      if (fs.existsSync(exe)) candidates.push(exe);
    }
  }
  // 兜底：看 ~/.codex/bin 或 PATH 里的 codex.exe
  const extra = [path.join(os.homedir(), '.codex', 'bin', 'codex.exe'), path.join(os.homedir(), '.codex', 'bin', 'codex')];
  for (const p of extra) if (fs.existsSync(p)) candidates.push(p);
  return candidates.find((p) => fs.existsSync(p)) || '';
}

function findDshDesktop() {
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const cands = [
    path.join(local, 'Programs', 'DeepSeek Harness', 'DeepSeek Harness.exe'),
    'C:\\Users\\Public\\DeepSeek Harness\\DeepSeek Harness.exe',
  ];
  for (const exe of cands) {
    if (!fs.existsSync(exe)) continue;
    const asar = path.join(path.dirname(exe), 'resources', 'app.asar');
    const script = path.join(asar, 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
    if (!fs.existsSync(asar)) continue;
    let version = '';
    try {
      const rt = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'runtime.json'), 'utf8'));
      version = String(rt.desktopVersion || '');
    } catch { /* ignore */ }
    return { exe, script, version };
  }
  return null;
}

/** 探测 DSH 桌面版内置的 headless 运行器（Electron Node 模式 + app.asar 里的 dsh CLI） */
export function detectDsh(cfg) {
  const custom = cfg?.adapters?.dsh || {};
  const found = findDshDesktop();
  const exe = [custom.bin, found?.exe].filter(Boolean).find((p) => fs.existsSync(p)) || '';
  if (!exe) return { bin: '', script: '', ok: false, version: '', error: 'not found' };
  const script = custom.script || found?.script || '';
  const hasAsar = !!script && (() => {
    try {
      if (fs.existsSync(script)) return true;
      return fs.existsSync(path.join(path.dirname(exe), 'resources', 'app.asar'));
    } catch { return false; }
  })();
  if (!script || !hasAsar) return { bin: exe, script: '', ok: false, version: found?.version || '', error: 'headless runner missing' };
  let version = found?.version || '';
  try {
    const r = spawnSync(exe, [script, '--version'], {
      timeout: 10000, encoding: 'utf8', windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    });
    const m = `${r.stdout || ''} ${r.stderr || ''}`.match(/\d+\.\d+[\w.\-]*/);
    if (m) version = m[0];
  } catch { /* ignore */ }
  return { bin: exe, script, ok: true, version: version || 'headless' };
}

function findWorkBuddyCli() {
  const roots = ['D:\\workbuddy\\versions', 'C:\\workbuddy\\versions'];
  for (const base of roots) {
    let vers = [];
    try { vers = fs.readdirSync(base, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch { continue; }
    const sorted = vers.sort((a, b) => compareVer(b, a));
    for (const v of sorted) {
      const dir = path.join(base, v, 'resources', 'app.asar.unpacked', 'cli');
      const script = path.join(dir, 'bin', 'codebuddy');
      if (fs.existsSync(script)) {
        let pkgVer = '';
        try { pkgVer = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version || ''; } catch { /* ignore */ }
        return { script, version: pkgVer };
      }
    }
  }
  return null;
}

function findBundledNode() {
  const base = path.join(os.homedir(), '.workbuddy', 'binaries', 'node', 'versions');
  try {
    const vers = fs.readdirSync(base, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith('.')).map((d) => d.name).sort((a, b) => compareVer(b, a));
    for (const v of vers) {
      const exe = path.join(base, v, 'node.exe');
      if (fs.existsSync(exe)) return exe;
    }
  } catch { /* ignore */ }
  return process.execPath || 'node';
}

/** 探测 WorkBuddy 内置 CLI（codebuddy，-p stream-json 直连；登录状态沿用 ~/.workbuddy） */
export function detectWorkBuddy(cfg) {
  const custom = cfg?.adapters?.workbuddy || {};
  const found = findWorkBuddyCli();
  const script = custom.script || found?.script || '';
  if (!script || !fs.existsSync(script)) return { bin: '', script: '', ok: false, version: '', error: 'not found' };
  const bin = custom.bin || findBundledNode();
  let version = found?.version || '';
  if (!version) {
    try { version = JSON.parse(fs.readFileSync(path.join(path.dirname(script), '..', 'package.json'), 'utf8')).version || ''; } catch { /* ignore */ }
  }
  return { bin, script, ok: true, version: version || '' };
}

/* ───────────────────── 连通性 / 凭据状态（每个 Agent 的连通标识） ───────────────────── */

function fmtStamp(ms) {
  try {
    const d = new Date(Number(ms));
    if (!Number.isFinite(d.getTime())) return '';
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getMonth() + 1}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  } catch { return ''; }
}

/** WorkBuddy 内置 CLI 的登录态：面板独立保存的 CLI 登录文件（不读桌面端加密文件） */
export function detectWorkBuddyAuth() {
  try {
    if (!fs.existsSync(WB_CLI_AUTH_FILE)) {
      return { state: 'warn', label: '需登录', kind: 'none', detail: 'WorkBuddy 内置 CLI 还没登录：点「去登录 WorkBuddy CLI」在弹出的终端里输入 /login 完成一次登录（面板独立保存登录态，不影响桌面端）' };
    }
    const j = JSON.parse(fs.readFileSync(WB_CLI_AUTH_FILE, 'utf8'));
    const a = j.auth || {};
    const tok = a.accessToken;
    const valid = typeof tok === 'string' ? tok.trim().length > 0 : !!tok;
    const exp = Number(a.expiresAt || j.expiresAt || 0);
    const rexp = Number(a.refreshExpiresAt || j.refreshExpiresAt || 0);
    const now = Date.now();
    if (valid && (!exp || exp > now || rexp > now)) {
      return { state: 'ok', label: '已连通', kind: 'cli-session', expiresAt: exp || null,
        detail: exp ? `WorkBuddy CLI 已登录（访问令牌有效至 ${fmtStamp(exp)}）` : 'WorkBuddy CLI 已登录' };
    }
    return { state: 'warn', label: '需登录', kind: 'expired', detail: 'WorkBuddy CLI 登录态已过期：重新点「去登录 WorkBuddy CLI」完成一次 /login' };
  } catch (e) {
    return { state: 'warn', label: '需登录', kind: 'error', detail: '读取 WorkBuddy CLI 登录态失败：' + (e?.message || e) };
  }
}

/** DSH 可用凭据：桌面端 DeepSeek 账号登录态（自动注入 headless 补丁）> 环境变量 > 项目 .env */
export function detectDshAuth(cwd = '') {
  try {
    const p = path.join(os.homedir(), '.dsh', '.credentials.yaml');
    if (fs.existsSync(p)) {
      const s = fs.readFileSync(p, 'utf8');
      if (/deepseek-account/.test(s) && /(^|\n)\s*token:\s*\S+/.test(s)) {
        return { state: 'ok', label: '已连通', kind: 'desktop-login', detail: '复用 DSH 桌面端 DeepSeek 账号登录态（自动注入 headless 补丁，无需 API Key）' };
      }
    }
  } catch { /* ignore */ }
  if (process.env.DEEPSEEK_API_KEY) return { state: 'ok', label: '已连通', kind: 'api-key', detail: '使用系统环境变量 DEEPSEEK_API_KEY' };
  if (cwd) {
    try {
      const envFile = path.join(cwd, '.env');
      if (fs.existsSync(envFile) && /^\s*DEEPSEEK_API_KEY\s*=\s*\S+/m.test(fs.readFileSync(envFile, 'utf8'))) {
        return { state: 'ok', label: '已连通', kind: 'project-env', detail: '使用项目 .env 里的 DEEPSEEK_API_KEY' };
      }
    } catch { /* ignore */ }
  }
  return { state: 'warn', label: '需登录', kind: 'none', detail: '未找到 DSH 登录态：打开 DSH 桌面端登录 DeepSeek 账号即可自动复用（或在项目 .env / 环境变量设置 DEEPSEEK_API_KEY）' };
}

/** 单个适配器/成员的连通状态：state = ok(已连通) / warn(需登录/需配置) / bad(未安装) / error(上次调用失败，由调用方判定) */
export function adapterAuth(adapterId, status, { cwd = '', agent = null } = {}) {
  const s = (status || {})[adapterId];
  if (adapterId === 'mock') return { state: 'ok', label: '已连通', kind: 'built-in', detail: '内置演示模拟，不调用外部服务' };
  if (adapterId === 'cli') {
    if (agent && !String(agent.cliCommand || '').trim()) return { state: 'warn', label: '需配置', kind: 'none', detail: '通用 CLI 成员还没填写命令模板：点「编辑」补上' };
    return { state: 'ok', label: '已连通', kind: 'template', detail: '通用 CLI 命令模板' };
  }
  if (!s || !s.ok) return { state: 'bad', label: '未安装', kind: 'missing', detail: `未检测到 ${s?.label || adapterId} 可执行文件` };
  if (adapterId === 'workbuddy') return detectWorkBuddyAuth();
  if (adapterId === 'dsh') return detectDshAuth(cwd);
  if (adapterId === 'claude') return { state: 'ok', label: '已连通', kind: 'cli', detail: `已检测 Claude Code CLI${s.version ? ' ' + s.version : ''}（登录态由 CLI 自身管理）` };
  if (adapterId === 'codex') return { state: 'ok', label: '已连通', kind: 'cli', detail: `已检测 Codex CLI${s.version ? ' ' + s.version : ''}（登录态由 CLI 自身管理）` };
  return { state: 'ok', label: '已连通', kind: 'cli', detail: '' };
}

function compareVer(a, b) {
  const pa = String(a).split('.').map((x) => parseInt(x, 10) || 0);
  const pb = String(b).split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
}

/** 探测结果缓存（启动时跑一次，约 1 秒） */
export function detectAdapters(cfg) {
  const claudeBin = detectClaude(cfg);
  const codexBin = detectCodex(cfg);
  const claude = claudeBin ? { bin: claudeBin, ...probeVersion(claudeBin) } : { bin: '', ok: false, version: '' };
  const codex = codexBin ? { bin: codexBin, ...probeVersion(codexBin) } : { bin: '', ok: false, version: '' };
  const dsh = detectDsh(cfg);
  const workbuddy = detectWorkBuddy(cfg);
  return {
    claude: { id: 'claude', label: 'Claude Code', needsBin: true, direct: true, ...claude },
    codex: { id: 'codex', label: 'Codex CLI', needsBin: true, direct: true, ...codex },
    dsh: { id: 'dsh', label: 'DSH', needsBin: true, direct: true, ...dsh },
    workbuddy: { id: 'workbuddy', label: 'WorkBuddy', needsBin: true, direct: true, ...workbuddy },
    mock: { id: 'mock', label: '演示模拟', needsBin: false, ok: true, version: 'built-in', direct: false },
    cli: { id: 'cli', label: '通用 CLI', needsBin: false, ok: true, version: 'stdin 模板', direct: true },
  };
}

/** 模型候选列表：合并静态目录 + 本机 Codex 模型清单 */
export function buildCatalog(cfg) {
  const cat = {
    claude: [...new Set([...(cfg.modelCatalog.claude || []), 'sonnet', 'opus', 'haiku'])],
    codex: [...new Set([...(cfg.modelCatalog.codex || [])])],
    dsh: [...new Set([...(cfg.modelCatalog.dsh || [])])],
    workbuddy: [...new Set([...(cfg.modelCatalog.workbuddy || []), 'auto'])],
    mock: [...new Set([...(cfg.modelCatalog.mock || []), 'deck-fast', 'deck-balanced', 'deck-deep'])],
    cli: [...new Set([...(cfg.modelCatalog.cli || [])])],
  };
  try {
    const codexCfg = fs.readFileSync(path.join(os.homedir(), '.codex', 'config.toml'), 'utf8');
    const m = codexCfg.match(/^\s*model\s*=\s*"([^"]+)"/m);
    if (m && !cat.codex.includes(m[1])) cat.codex.unshift(m[1]);
  } catch { /* ignore */ }
  try {
    const raw = fs.readFileSync(path.join(os.homedir(), '.codex', 'cc-switch-model-catalog.json'), 'utf8');
    const d = JSON.parse(raw);
    for (const it of d.models || []) {
      const slug = it.slug || it.display_name;
      if (slug && !cat.codex.includes(slug)) cat.codex.push(slug);
    }
  } catch { /* ignore */ }
  return cat;
}
