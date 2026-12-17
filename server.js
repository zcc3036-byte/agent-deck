import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  ROOT, DATA_DIR, PUBLIC_DIR, RUNTIME_DIR, WB_CLI_AUTH_FILE, uid, tail, clampInt, ensureDir,
} from './src/util.js';
import {
  loadConfig, saveConfig, detectAdapters, buildCatalog, COLORS, adapterAuth,
} from './src/config.js';
import { workbuddyEnv } from './src/adapters/workbuddy.js';
import { Store, AGENT_TEMPLATES, MAX_AGENTS } from './src/store.js';
import { Deck } from './src/runner.js';
import { workspaceInfo, ensureWorkspace } from './src/workspace.js';
import { discoverAgents, findCard } from './src/discover.js';

const config = loadConfig();
const store = new Store();
let adapterStatus = detectAdapters(config);

/** 把探测到的可执行文件路径写回配置，下次启动直接命中（应用升级换目录时会自动重新探测） */
function persistDetectedBins() {
  let dirty = false;
  for (const k of ['claude', 'codex', 'dsh', 'workbuddy']) {
    const bin = adapterStatus[k]?.bin;
    if (bin && config.adapters[k].bin !== bin) { config.adapters[k].bin = bin; dirty = true; }
    const script = adapterStatus[k]?.script;
    if (script && config.adapters[k].script !== script) { config.adapters[k].script = script; dirty = true; }
  }
  if (dirty) saveConfig(config);
}
persistDetectedBins();

const sseClients = new Set();

function broadcast(payload) {
  const line = `data: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    try { res.write(line); } catch { /* client gone */ }
  }
}

const deck = new Deck({ config, store, broadcast });
deck.setAdapters(adapterStatus);

// 首次启动：给一个开箱即用的演示项目，界面不空白
if (!store.list().length) {
  const p = store.createProject({
    name: '演示小队 · 产品迭代',
    brief: '一个虚构的产品迭代：目标是把「用户反馈 → 排期 → 实现 → 评审 → 交付」走成最小闭环。\n当前为演示 Adapter（不消耗任何额度），用来熟悉面板：在任意一列下指令，Agent 会流式回复并按 @ 规则自动转交给下一位。要接真实 Agent，新建项目时选「研发小队（Codex + Claude）」，或在列头把适配器改成 Codex / Claude / 通用 CLI。',
    template: 'demo',
  });
  config.activeProject = p.id;
  saveConfig(config);
}
if (!config.activeProject || !store.get(config.activeProject)) {
  config.activeProject = store.list()[0].id;
  saveConfig(config);
}

/** 为项目准备工作区记录文件（cwd/.agentdeck/WORKLOG.md）：只记录谁做了什么，不做消息总线 */
function syncWorkspace(pid) {
  try {
    const p = store.get(pid);
    if (p?.state?.cwd) ensureWorkspace(p.state);
  } catch (e) { console.log('[workspace] 初始化失败：', e.message); }
}
for (const p of store.list()) {
  try { ensureWorkspace(p); } catch (e) { console.log('[workspace] 初始化失败：', e.message); }
}

function publicAdapters() {
  const out = {};
  for (const [k, v] of Object.entries(adapterStatus)) {
    out[k] = { id: v.id, label: v.label, ok: !!v.ok, version: v.version || '', needsBin: !!v.needsBin, direct: v.direct !== false, bin: v.bin || '',
      auth: adapterAuth(k, adapterStatus) };
  }
  return out;
}

/** 每个成员的连通性状态：适配器是否就绪 + 凭据是否可用 + 最近一次调用是否失败 */
function healthPayload(projState, runtime) {
  const out = {};
  if (!projState) return out;
  for (const a of projState.agents) {
    const auth = adapterAuth(a.adapter, adapterStatus, { cwd: projState.cwd, agent: a });
    const r = (runtime && runtime[a.id]) || {};
    let state = auth.state;
    let label = auth.label;
    let detail = auth.detail || '';
    if (state === 'ok' && r.lastErrorAt && (!r.lastOkAt || r.lastErrorAt > r.lastOkAt) && Date.now() - r.lastErrorAt < 30 * 60 * 1000) {
      // 登录态类报错在凭据已恢复后不再算「调用失败」（比如刚完成 CLI 登录，旧的未登录错误自然过期）
      const authErr = /Authentication required|\/login|尚未登录|未登录|MISSING_CREDENTIAL|ACCOUNT_SIGN_IN_REQUIRED|Sign in to DeepSeek|未配置模型凭据/i.test(String(r.lastError || ''));
      if (!authErr) {
        state = 'error';
        label = '调用失败';
        detail = r.lastError || '上次调用失败，点成员查看错误详情';
      }
    }
    out[a.id] = {
      state, label, detail, adapter: a.adapter, kind: auth.kind || '',
      lastOkAt: r.lastOkAt || 0, lastErrorAt: r.lastErrorAt || 0, lastError: r.lastError || '',
    };
  }
  return out;
}

/** 扫描本机可连接的 Agent（CLI + 桌面应用），connected 按当前项目花名册计算 */
function discoverFor(pid) {
  const p = pid ? store.get(pid) : null;
  return discoverAgents({ config, adapters: adapterStatus, catalog: buildCatalog(config), project: p?.state || null });
}

function statePayload(pid) {
  let active = pid && store.get(pid) ? pid : config.activeProject;
  if (!store.get(active)) active = store.list()[0]?.id || '';
  const proj = store.get(active);
  return {
    activePid: active,
    projects: store.list().map((p) => ({
      id: p.id, name: p.name, cwd: p.cwd, agentCount: p.agents.length,
      emoji: p.agents[0]?.emoji || '📁',
    })),
    project: proj ? {
      id: proj.state.id, name: proj.state.name, cwd: proj.state.cwd, brief: proj.state.brief,
      template: proj.state.template, settings: proj.state.settings, agents: proj.state.agents,
      events: tail(proj.events, 600), runtime: deck.snapshot(active),
    } : null,
    guides: config.guides,
    maxAgents: MAX_AGENTS,
    workspace: proj ? workspaceInfo(proj.state) : null,
    health: proj ? healthPayload(proj.state, deck.snapshot(active)) : {},
    adapters: publicAdapters(),
    catalog: buildCatalog(config),
    colors: COLORS,
    templates: Object.keys(AGENT_TEMPLATES).map((k) => ({ id: k, count: AGENT_TEMPLATES[k].length })),
    paths: { root: ROOT, data: DATA_DIR },
    now: Date.now(),
  };
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
      if (raw.length > 2 * 1024 * 1024) { reject(new Error('请求体过大')); req.destroy(); }
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(new Error('请求体不是合法 JSON')); }
    });
    req.on('error', reject);
  });
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
};

function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(403); res.end('forbidden'); return; }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('not found'); return; }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(buf);
  });
}

/** 统一记录“配置类”系统事件，让面板动态看得见 */
function systemNote(pid, text, scope = null, tone = 'info') {
  return deck.emit(pid, { type: 'system', text, scope, tone });
}

async function handleApi(req, res, pathname, query) {
  const method = req.method || 'GET';

  if (method === 'GET' && pathname === '/api/state') {
    return sendJson(res, 200, statePayload(query.get('pid') || ''));
  }

  if (method === 'GET' && pathname === '/api/stream') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(`retry: 1500\n\n`);
    res.write(`data: ${JSON.stringify({ type: 'hello', ts: Date.now() })}\n\n`);
    sseClients.add(res);
    req.on('close', () => { sseClients.delete(res); });
    return;
  }

  if (method === 'GET' && pathname === '/api/discover') {
    let pid = query.get('pid') || '';
    if (!store.get(pid)) pid = config.activeProject;
    const proj = store.get(pid);
    return sendJson(res, 200, {
      ok: true, pid, cards: discoverFor(pid),
      adapters: publicAdapters(),
      health: proj ? healthPayload(proj.state, deck.snapshot(pid)) : {},
    });
  }

  if (method === 'GET' && pathname === '/api/health') {
    let pid = query.get('pid') || '';
    if (!store.get(pid)) pid = config.activeProject;
    const proj = store.get(pid);
    return sendJson(res, 200, {
      ok: true, ts: Date.now(), pid,
      health: proj ? healthPayload(proj.state, deck.snapshot(pid)) : {},
      adapters: publicAdapters(),
    });
  }

  if (method !== 'POST') return sendJson(res, 405, { ok: false, error: 'Method Not Allowed' });

  const body = await readBody(req);
  const pid = body.pid;

  switch (pathname) {
    case '/api/send': {
      const out = deck.dispatch(pid, { to: body.to, text: body.text });
      return sendJson(res, 200, { ok: true, ...out });
    }
    case '/api/agent/update': {
      const { before, after } = store.updateAgent(pid, body.agentId, body.patch || {});
      if (before.model !== after.model) {
        systemNote(pid, `@${after.id} 切换模型：${before.model || '默认'} → ${after.model || '默认'}（下一条指令生效）`, after.id);
      }
      if (before.adapter !== after.adapter) {
        systemNote(pid, `@${after.id} 适配器切换：${before.adapter} → ${after.adapter}，原会话已重置`, after.id);
      }
      if (before.name !== after.name) {
        systemNote(pid, `@${after.id} 改名为「${after.name}」`, after.id);
      }
      if (before.role !== after.role || before.duty !== after.duty) {
        const raw = String(after.duty || '').replace(/\s+/g, ' ');
        const dutyClip = raw ? ` · ${raw.slice(0, 46)}${raw.length > 46 ? '…' : ''}` : '';
        systemNote(pid, `@${after.id} 调整了分工：${after.role || '成员'}${dutyClip}（对新会话生效；Codex 已开会话请点 ↺ 重置）`, after.id, 'good');
      }
      syncWorkspace(pid);
      return sendJson(res, 200, { ok: true, agent: after });
    }
    case '/api/agent/stop': {
      deck.stop(pid, body.agentId);
      return sendJson(res, 200, { ok: true });
    }
    case '/api/agent/reset': {
      deck.reset(pid, body.agentId);
      return sendJson(res, 200, { ok: true });
    }
    case '/api/agent/add': {
      const a = store.addAgent(pid, body.agent || {});
      systemNote(pid, `＋ 新成员 @${a.id}（${a.name}）加入${a.role ? `，负责「${a.role}」` : ''}${a.duty ? `：${String(a.duty).replace(/\s+/g, ' ').slice(0, 40)}${a.duty.length > 40 ? '…' : ''}` : ''}`, a.id, 'good');
      syncWorkspace(pid);
      broadcast({ type: 'runtime', pid, runtime: deck.snapshot(pid) });
      return sendJson(res, 200, { ok: true, agent: a });
    }
    case '/api/agent/remove': {
      const aid = body.agentId;
      const target = store.getAgent(pid, aid);
      deck.stop(pid, aid);
      store.removeAgent(pid, aid);
      systemNote(pid, `－ 成员 @${aid}${target ? `（${target.name}）` : ''} 已移出项目`);
      syncWorkspace(pid);
      return sendJson(res, 200, { ok: true });
    }
    case '/api/project/create': {
      const tpl = ['demo', 'real', 'blank'].includes(body.template) ? body.template : 'blank';
      const p = store.createProject({ name: body.name, cwd: body.cwd, brief: body.brief, template: tpl });
      config.activeProject = p.id;
      saveConfig(config);
      try { ensureWorkspace(p); } catch (e) { console.log('[workspace] 创建失败：', e.message); }
      broadcast({ type: 'projects_changed' });
      return sendJson(res, 200, { ok: true, projectId: p.id });
    }
    case '/api/workspace/init': {
      const p = store.require(pid);
      const out = ensureWorkspace(p.state);
      systemNote(pid, '🛠 已初始化工作区记录文件：.agentdeck/WORKLOG.md（共享工作区只记录谁做了什么；任务调度走直连，不写收件箱、不改根 AGENTS.md / CLAUDE.md）', null, 'good');
      return sendJson(res, 200, { ok: true, ...out, info: workspaceInfo(p.state) });
    }
    case '/api/workspace/refresh': {
      const p = store.require(pid);
      ensureWorkspace(p.state);
      return sendJson(res, 200, { ok: true, info: workspaceInfo(p.state) });
    }
    case '/api/connect': {
      const p = store.require(pid);
      const card = findCard(discoverFor(pid), body.key);
      if (!card) throw new Error(`未知的连接目标：${body.key}`);
      if (!card.available) throw new Error(`${card.label} 未检测到，无法连接${card.note ? '：' + card.note : ''}`);
      if (p.state.agents.length >= MAX_AGENTS) throw new Error(`一个项目最多 ${MAX_AGENTS} 个 Agent`);
      ensureWorkspace(p.state);
      const used = new Set(p.state.agents.map((a) => a.id));
      let id = card.suggest.id;
      let n = 2;
      while (used.has(id)) id = `${card.suggest.id}-${n++}`;
      let name = card.suggest.name;
      if (id !== card.suggest.id) name = `${name} ${id.slice(card.suggest.id.length + 1)}`;
      const color = card.suggest.color || COLORS[p.state.agents.length % COLORS.length];
      const agent = store.addAgent(pid, {
        id, name: name.slice(0, 24), role: card.suggest.role, duty: card.suggest.duty, emoji: card.suggest.emoji, color,
        adapter: card.adapter, model: card.suggest.model || '', cliCommand: card.suggest.cliCommand || '', via: card.key,
      });
      systemNote(pid, `⚡ 直连 @${agent.id}（${agent.name}）：${card.label}（适配器 ${card.adapter} · 模型 ${agent.model || '默认'}）—— 之后直接在面板里下指令，自动拉起/续接会话，无需切换窗口`, agent.id, 'good');
      syncWorkspace(pid);
      broadcast({ type: 'runtime', pid, runtime: deck.snapshot(pid) });
      return sendJson(res, 200, { ok: true, agent, kind: card.mode || 'direct', workspace: workspaceInfo(p.state) });
    }
    case '/api/workbuddy/login': {
      const wb = adapterStatus.workbuddy || {};
      if (!wb.ok || !wb.bin || !wb.script) throw new Error('未检测到 WorkBuddy 内置 CLI：请确认已安装 WorkBuddy 桌面版，或在 data/config.json 的 adapters.workbuddy 配置 bin 与 script');
      ensureDir(path.dirname(WB_CLI_AUTH_FILE));
      const env = workbuddyEnv(process.env);
      const bat = path.join(RUNTIME_DIR, 'workbuddy-cli-login.cmd');
      const lines = [
        '@echo off',
        'chcp 65001 >nul',
        'title WorkBuddy CLI login - type /login',
        'echo ============================================================',
        'echo  WorkBuddy CLI login (saved to panel runtime file; desktop login untouched)',
        'echo  1) Type  /login  and press Enter',
        'echo  2) Finish sign-in in the browser as prompted',
        'echo  3) Close this window and click the re-check button in the panel',
        'echo ============================================================',
        'echo.',
        `set "CODEBUDDY_CONFIG_DIR=${env.CODEBUDDY_CONFIG_DIR}"`,
        `set "WORKBUDDY_CONFIG_DIR=${env.WORKBUDDY_CONFIG_DIR}"`,
        `set "CODEBUDDY_AUTH_FILE_PATH=${env.CODEBUDDY_AUTH_FILE_PATH}"`,
        // 本机 cli/dist 只有 lite-wb bundle：必须显式指定，否则分发器找 ../dist/codebuddy 报 MODULE_NOT_FOUND
        `set "CODEBUDDY_FORCE_LITE_WB_BUNDLE=${env.CODEBUDDY_FORCE_LITE_WB_BUNDLE || '1'}"`,
        `call "${wb.bin}" "${wb.script}"`,
        'echo.',
        'echo [CLI exited with code %ERRORLEVEL%] Keep this window open; go back to the panel and click re-check.',
        'pause',
      ];
      fs.writeFileSync(bat, lines.join('\r\n') + '\r\n', 'utf8');
      try {
        // 注意：Node 在 Windows 下会自动给含空格/特殊字符的参数加引号，
        // 这里绝不能再手工给 bat 路径包引号（否则会变成 "\"D:\...cmd\"" 被 cmd 判为未知命令，窗口一闪即逝）。
        // 用空标题占位 + /k：即使 CLI 立即退出，窗口也保持打开，用户能看到完整错误。
        const child = spawn('cmd.exe', ['/c', 'start', '', 'cmd.exe', '/k', bat], { cwd: ROOT, detached: true, stdio: 'ignore' });
        child.unref();
      } catch (e) {
        throw new Error('无法打开登录终端窗口：' + e.message);
      }
      return sendJson(res, 200, {
        ok: true, opened: true, script: bat, authFile: WB_CLI_AUTH_FILE,
        command: `"${wb.bin}" "${wb.script}"`,
        envHint: `set CODEBUDDY_AUTH_FILE_PATH=${env.CODEBUDDY_AUTH_FILE_PATH}`,
      });
    }
    case '/api/connect/open-folder': {
      const p = store.require(pid);
      const child = spawn('explorer.exe', [p.state.cwd], { detached: true, stdio: 'ignore' });
      child.unref();
      return sendJson(res, 200, { ok: true, cwd: p.state.cwd });
    }
    case '/api/project/update': {
      const state = store.updateProject(pid, body.patch || {});
      broadcast({ type: 'project_updated', pid, project: { id: state.id, name: state.name, cwd: state.cwd, brief: state.brief, settings: state.settings } });
      if (body.patch?.settings && body.patch.settings.autoRoute !== undefined) {
        systemNote(pid, body.patch.settings.autoRoute ? '▶ 自动转交已开启' : '⏸ 自动转交已暂停（Agent 输出 @ 不再自动投递，手动指令与用户 @ 不受影响）', null, 'info');
      }
      if (body.patch && (body.patch.cwd !== undefined || body.patch.name !== undefined)) syncWorkspace(pid);
      return sendJson(res, 200, { ok: true, project: { id: state.id, name: state.name, cwd: state.cwd, brief: state.brief, settings: state.settings } });
    }
    case '/api/settings': {
      if (body.guides) {
        const g = config.guides;
        if (body.guides.maxDepth !== undefined) g.maxDepth = clampInt(body.guides.maxDepth, 0, 6, g.maxDepth);
        if (body.guides.maxAutoPerMin !== undefined) g.maxAutoPerMin = clampInt(body.guides.maxAutoPerMin, 1, 200, g.maxAutoPerMin);
        saveConfig(config);
      }
      if (body.activeProject && store.get(body.activeProject)) {
        config.activeProject = body.activeProject;
        saveConfig(config);
      }
      return sendJson(res, 200, { ok: true, guides: config.guides });
    }
    case '/api/adapters/redetect': {
      adapterStatus = detectAdapters(config);
      persistDetectedBins();
      deck.setAdapters(adapterStatus);
      return sendJson(res, 200, { ok: true, adapters: publicAdapters(), catalog: buildCatalog(config) });
    }
    case '/api/project/reset-all': {
      // 仅清空每个 Agent 的会话（不删历史消息）
      for (const a of store.get(pid)?.state.agents || []) deck.reset(pid, a.id);
      return sendJson(res, 200, { ok: true });
    }
    default:
      return sendJson(res, 404, { ok: false, error: `未知接口：${pathname}` });
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname.startsWith('/api/')) return await handleApi(req, res, u.pathname, u.searchParams);
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); res.end(); return; }
    return serveStatic(req, res, u.pathname);
  } catch (e) {
    if (!res.headersSent) sendJson(res, 400, { ok: false, error: String(e?.message || e) });
    else { try { res.end(); } catch { /* ignore */ } }
  }
});

// SSE 心跳
setInterval(() => {
  for (const res of sseClients) {
    try { res.write(`: ping ${Date.now()}\n\n`); } catch { /* ignore */ }
  }
}, 20000).unref();

function listen(port, attempt = 0) {
  server.once('error', (e) => {
    if (e.code === 'EADDRINUSE' && attempt < 12) {
      console.log(`端口 ${port} 被占用，尝试 ${port + 1} …`);
      listen(port + 1, attempt + 1);
    } else {
      console.error('启动失败：', e.message);
      process.exit(1);
    }
  });
  server.listen(port, '127.0.0.1', () => {
    const url = `http://127.0.0.1:${port}`;
    console.log('┌──────────────────────────────────────────────');
    console.log('│  Agent Deck · 多 Agent 调度台已启动');
    console.log(`│  面板地址   ${url}`);
    console.log(`│  数据目录   ${DATA_DIR}`);
    console.log('│  适配器     ' + Object.values(adapterStatus).map((a) => `${a.id}:${a.ok ? '✓' : '✗'}`).join('  '));
    console.log('└──────────────────────────────────────────────');
  });
}

listen(Number(config.port) || 4317);

process.on('uncaughtException', (e) => console.error('[uncaught]', e));
process.on('unhandledRejection', (e) => console.error('[unhandled]', e));

export { server, deck, store, config };
