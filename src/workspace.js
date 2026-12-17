import fs from 'node:fs';
import path from 'node:path';

/**
 * 项目工作区记录（v2 直连改版）：
 * 共享工作区（项目 cwd）只是工作目录 + 活动流水，用来记录「谁做了什么」：
 *   cwd/.agentdeck/WORKLOG.md —— 由调度台自动追加：时间 / 主体 / 动作 / 摘要
 * 不再承担消息总线：没有 inbox/outbox 轮询，也不改项目根的 AGENTS.md / CLAUDE.md。
 * 所有调度都走适配器直连（Codex / Claude / DSH headless / WorkBuddy CLI / 通用 CLI）。
 */
export const KIT_DIR = '.agentdeck';
export const WORKLOG_NAME = 'WORKLOG.md';

function kitPaths(cwd) {
  const kit = path.join(cwd, KIT_DIR);
  return { cwd, kit, worklog: path.join(kit, WORKLOG_NAME) };
}

const exists = (f) => { try { return fs.existsSync(f); } catch { return false; } };

function worklogHeader(project) {
  return [
    `# 项目工作记录 · ${project?.name || project?.id || '未命名项目'}`,
    '',
    '> 由 Agent Deck 调度台自动维护：记录谁在什么时候做了什么（用户指令 / Agent 回复 / 转交 / 错误）。',
    '> 共享工作区只是工作目录与活动流水，不承担消息通信；调度由面板通过直连适配器下发。',
    '',
  ].join('\n');
}

export function ensureWorkspace(project) {
  if (!project?.cwd) return null;
  const p = kitPaths(project.cwd);
  try {
    fs.mkdirSync(p.kit, { recursive: true });
    if (!exists(p.worklog)) fs.writeFileSync(p.worklog, worklogHeader(project), 'utf8');
  } catch { /* ignore */ }
  return p;
}

function tailLines(file, maxLines = 30, maxBytes = 64 * 1024) {
  try {
    const st = fs.statSync(file);
    const start = Math.max(0, st.size - maxBytes);
    const fd = fs.openSync(file, 'r');
    const len = st.size - start;
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, start);
    fs.closeSync(fd);
    const lines = buf.toString('utf8').split(/\r?\n/).filter((l) => l.trim());
    return lines.slice(-maxLines);
  } catch {
    return [];
  }
}

export function worklogTail(project, n = 30) {
  if (!project?.cwd) return [];
  return tailLines(kitPaths(project.cwd).worklog, n);
}

export function appendWorklog(project, { actor = '', action = '', text = '', ts = Date.now(), extra = '' } = {}) {
  if (!project?.cwd) return false;
  try {
    const p = ensureWorkspace(project);
    if (!p) return false;
    const d = new Date(ts);
    const pad = (x) => String(x).padStart(2, '0');
    const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    const summary = clean.length > 420 ? clean.slice(0, 420) + '…' : clean;
    const line = `- ${stamp} | ${actor || '系统'} | ${action || '记录'}${extra ? ' · ' + extra : ''} | ${summary || '（空）'}`;
    fs.appendFileSync(p.worklog, line + '\n', 'utf8');
    return true;
  } catch {
    return false;
  }
}

export function workspaceInfo(project) {
  if (!project?.cwd) return null;
  const p = kitPaths(project.cwd);
  let bytes = 0;
  try { bytes = fs.statSync(p.worklog).size; } catch { /* no file */ }
  const tail = tailLines(p.worklog, 30);
  return {
    cwd: project.cwd,
    kit: p.kit,
    worklog: p.worklog,
    worklogReady: exists(p.worklog),
    worklogBytes: bytes,
    worklogTail: tail,
    // 兼容旧前端字段（只读状态，不再有 inbox/outbox）
    kitReady: exists(p.worklog),
    rootAgents: exists(path.join(project.cwd, 'AGENTS.md')),
    rootClaude: exists(path.join(project.cwd, 'CLAUDE.md')),
  };
}
