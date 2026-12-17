import fs from 'node:fs';
import path from 'node:path';
import {
  PROJECTS_DIR, DATA_DIR, ensureDir, writeJsonAtomic, readJson, uid, tail,
} from './util.js';
import { COLORS } from './config.js';

const MAX_MEM_EVENTS = 4000;
export const MAX_AGENTS = 12;
const VALID_ID = /^[a-z][a-z0-9_-]{1,15}$/;
const VALID_ADAPTERS = ['claude', 'codex', 'dsh', 'workbuddy', 'mock', 'cli'];
const LEGACY_EXTERNAL_MAP = { dsh: 'dsh', workbuddy: 'workbuddy', 'codex-desktop': 'codex', 'codex-desk': 'codex', claude: 'claude' };
function normalizeAdapter(input) {
  let a = String(input?.adapter || '').trim().toLowerCase();
  if (a === 'external') a = LEGACY_EXTERNAL_MAP[String(input?.via || '').trim().toLowerCase()] || 'cli';
  return VALID_ADAPTERS.includes(a) ? a : 'mock';
}

export const AGENT_TEMPLATES = {
  demo: [
    { id: 'architect', name: '架构师', role: '方案设计 · 任务拆解', emoji: '🧭', color: 'violet', adapter: 'mock', model: 'deck-deep',
      duty: '负责整体方案设计、任务拆解与验收标准；把大目标拆成可独立验证的步骤，并决定该由哪位队友接力。不直接改业务代码。' },
    { id: 'researcher', name: '调研员', role: '资料检索 · 事实核对', emoji: '🔍', color: 'teal', adapter: 'mock', model: 'deck-balanced',
      duty: '负责资料检索、事实核对与约束梳理；给出有依据的结论和风险清单，不替工程师做实现。' },
    { id: 'coder', name: '工程师', role: '编码实现 · 自测', emoji: '⚡', color: 'blue', adapter: 'mock', model: 'deck-fast',
      duty: '负责编码实现、自测与缺陷修复；改动集中在约定范围内，完成后交给评审官复核。' },
    { id: 'reviewer', name: '评审官', role: '代码评审 · 风险把关', emoji: '🛡️', color: 'amber', adapter: 'mock', model: 'deck-deep',
      duty: '负责代码评审、风险把关与回归建议；只提可执行的评审意见，不直接改代码，有阻塞项就 @coder 返工。' },
    { id: 'ops', name: '运维', role: '环境 · 部署 · 交付', emoji: '🚀', color: 'rose', adapter: 'mock', model: 'deck-fast',
      duty: '负责环境、部署、回滚与交付检查；确认上线前检查清单，不擅自改变需求范围。' },
  ],
  real: [
    { id: 'architect', name: '架构师', role: '方案设计 · 任务拆解', emoji: '🧭', color: 'violet', adapter: 'codex', model: 'gpt-6.3-astra',
      duty: '负责方案设计、任务拆解与接口约定；输出可执行的步骤，并把实现任务交给 coder。' },
    { id: 'coder', name: '工程师', role: '编码实现 · 自测', emoji: '⚡', color: 'blue', adapter: 'codex', model: 'gpt-6.3-astra',
      duty: '负责在项目工作目录里写代码与自测；完成后把改动摘要交给 reviewer 复核。' },
    { id: 'reviewer', name: '评审官', role: '代码评审 · 风险把关', emoji: '🛡️', color: 'amber', adapter: 'claude', model: 'sonnet',
      duty: '负责评审代码与风险；逐条给出结论，必要时 @coder 返工。' },
  ],
  blank: [],
};

function normalizeAgent(input, index = 0) {
  const id = String(input.id || '').trim().toLowerCase();
  if (!VALID_ID.test(id)) throw new Error(`Agent 标识不合法：「${input.id}」（需小写字母开头，2-16 位，仅 a-z 0-9 _ -）`);
  const adapter = normalizeAdapter(input);
  const a = {
    id,
    name: String(input.name || id).trim().slice(0, 24),
    role: String(input.role || '').trim().slice(0, 40),
    duty: String(input.duty || '').trim().slice(0, 800),
    emoji: String(input.emoji || '🤖').slice(0, 8),
    color: COLORS.includes(input.color) ? input.color : COLORS[index % COLORS.length],
    adapter,
    model: String(input.model || '').trim().slice(0, 80),
    cliCommand: String(input.cliCommand || '').trim().slice(0, 500),
    via: String(input.via || '').trim().slice(0, 40),
    sessionId: '',
    createdAt: Date.now(),
  };
  return a;
}

export class Store {
  constructor() {
    ensureDir(PROJECTS_DIR);
    this.projects = new Map();
    this._loadAll();
  }

  _loadAll() {
    let dirs = [];
    try {
      dirs = fs.readdirSync(PROJECTS_DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
    } catch { /* ignore */ }
    for (const dir of dirs) {
      const state = readJson(path.join(PROJECTS_DIR, dir, 'state.json'));
      if (!state || !state.id) continue;
      state.agents = Array.isArray(state.agents) ? state.agents : [];
      // 兼容旧数据：早期成员对象没有 duty 字段
      let changed = false;
      for (const a of state.agents) {
        if (typeof a.duty !== 'string') a.duty = '';
        // v1 的「共享工作区 external 文件收发成员」→ v2 直连适配器（按 via / id 映射），旧会话作废
        if (a.adapter === 'external') {
          const mapped = normalizeAdapter(a);
          a.adapter = mapped;
          if (!a.model || a.model === '桌面端') a.model = mapped === 'workbuddy' ? 'auto' : '';
          a.sessionId = '';
          changed = true;
        }
      }
      state.settings = { autoRoute: true, ...(state.settings || {}) };
      this.projects.set(state.id, { state, dir: path.join(PROJECTS_DIR, dir), events: this._loadEvents(dir) });
      if (changed) {
        try { writeJsonAtomic(path.join(PROJECTS_DIR, dir, 'state.json'), state); } catch { /* ignore */ }
      }
    }
  }

  _loadEvents(dir) {
    const file = path.join(PROJECTS_DIR, dir, 'events.jsonl');
    const events = [];
    try {
      const raw = fs.readFileSync(file, 'utf8');
      for (const line of raw.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try { events.push(JSON.parse(line)); } catch { /* skip broken line */ }
      }
    } catch { /* no events yet */ }
    return tail(events, MAX_MEM_EVENTS);
  }

  list() {
    return [...this.projects.values()].map((p) => p.state);
  }

  get(pid) {
    return this.projects.get(pid) || null;
  }

  require(pid) {
    const p = this.projects.get(pid);
    if (!p) throw new Error(`项目不存在：${pid}`);
    return p;
  }

  getAgent(pid, aid) {
    const p = this.get(pid);
    return p?.state.agents.find((a) => a.id === aid) || null;
  }

  createProject({ name, cwd, brief, template = 'demo' }) {
    const id = uid('p', 4);
    const cleanName = String(name || '未命名项目').trim().slice(0, 40);
    const dir = path.join(PROJECTS_DIR, id);
    let workdir = String(cwd || '').trim() || path.join(dir, 'workspace');
    if (!path.isAbsolute(workdir)) workdir = path.resolve(DATA_DIR, workdir);
    ensureDir(workdir);
    ensureDir(dir);
    const agents = (AGENT_TEMPLATES[template] || AGENT_TEMPLATES.blank).map((a, i) => normalizeAgent(a, i));
    const state = {
      id, name: cleanName, cwd: workdir, brief: String(brief || '').trim().slice(0, 1200),
      template, createdAt: Date.now(), settings: { autoRoute: true }, agents,
    };
    this.projects.set(id, { state, dir, events: [] });
    this.saveState(id);
    return state;
  }

  saveState(pid) {
    const p = this.require(pid);
    writeJsonAtomic(path.join(p.dir, 'state.json'), p.state);
  }

  /** 追加事件：写盘 + 进内存（由调用方负责广播） */
  append(pid, ev) {
    const p = this.require(pid);
    const full = { id: uid('e'), ts: Date.now(), pid, ...ev };
    p.events.push(full);
    if (p.events.length > MAX_MEM_EVENTS) p.events.splice(0, p.events.length - MAX_MEM_EVENTS);
    try {
      fs.appendFileSync(path.join(p.dir, 'events.jsonl'), JSON.stringify(full) + '\n', 'utf8');
    } catch { /* 写盘失败不影响内存态 */ }
    return full;
  }

  updateAgent(pid, aid, patch) {
    const p = this.require(pid);
    const idx = p.state.agents.findIndex((a) => a.id === aid);
    if (idx < 0) throw new Error(`Agent 不存在：${aid}`);
    const cur = p.state.agents[idx];
    const next = { ...cur };
    for (const k of ['name', 'role', 'duty', 'emoji', 'color', 'adapter', 'model', 'cliCommand']) {
      if (patch[k] !== undefined) next[k] = String(patch[k]).trim();
    }
    next.duty = next.duty.slice(0, 800);
    next.role = next.role.slice(0, 40);
    next.name = next.name.slice(0, 24);
    if (!COLORS.includes(next.color)) next.color = cur.color;
    if (next.adapter === 'external') next.adapter = normalizeAdapter({ ...next, adapter: 'external' });
    if (!VALID_ADAPTERS.includes(next.adapter)) throw new Error('不支持的适配器');
    // 适配器或模型的可执行入口变了，旧会话不能再续
    if (next.adapter !== cur.adapter || next.cliCommand !== cur.cliCommand) {
      next.sessionId = '';
    }
    p.state.agents[idx] = next;
    this.saveState(pid);
    return { before: cur, after: next };
  }

  addAgent(pid, input) {
    const p = this.require(pid);
    const a = normalizeAgent(input, p.state.agents.length);
    if (p.state.agents.some((x) => x.id === a.id)) throw new Error(`标识 @${a.id} 已被占用`);
    if (p.state.agents.length >= MAX_AGENTS) throw new Error(`一个项目最多 ${MAX_AGENTS} 个 Agent`);
    p.state.agents.push(a);
    this.saveState(pid);
    return a;
  }

  removeAgent(pid, aid) {
    const p = this.require(pid);
    const before = p.state.agents.length;
    p.state.agents = p.state.agents.filter((a) => a.id !== aid);
    if (p.state.agents.length === before) throw new Error(`Agent 不存在：${aid}`);
    this.saveState(pid);
  }

  updateProject(pid, patch) {
    const p = this.require(pid);
    for (const k of ['name', 'cwd', 'brief']) {
      if (patch[k] !== undefined) p.state[k] = String(patch[k]).trim();
    }
    if (patch.settings && typeof patch.settings === 'object') {
      p.state.settings = { ...p.state.settings, ...patch.settings };
    }
    this.saveState(pid);
    return p.state;
  }
}
