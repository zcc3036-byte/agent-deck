import { spawn } from 'node:child_process';
import { killTree } from './claude.js';

/**
 * 通用 CLI 适配器：把任意命令行 Agent 接进来（WorkBuddy、Gemini CLI、Aider……）
 * 在 Agent 设置里填命令模板，占位符：
 *   {model} 当前模型（会做 shell 转义）   {cwd} 项目目录   {name} 显示名   {id} 标识
 * 提示词通过 stdin 传入；stdout 的全部文本作为回复。无会话续接（每次独立）。
 */
function shellQuote(s) {
  const v = String(s ?? '');
  if (process.platform === 'win32') return `"${v.replace(/"/g, '""')}"`;
  return `'${v.replace(/'/g, `'\\''`)}'`;
}

export function run(ctx) {
  const { agent, project, prompt, bin, cb } = ctx;
  const tpl = (agent.cliCommand || '').trim();
  if (!tpl) {
    return {
      promise: Promise.resolve({ text: '', error: '该 Agent 使用通用 CLI 适配器，但还没配置命令模板。点击列头设置或重新编辑 Agent，填入如：workbuddy run --model {model} （提示词从 stdin 读取）。' }),
      kill() {},
    };
  }
  const cmd = tpl
    .replaceAll('{model}', shellQuote(agent.model || ''))
    .replaceAll('{cwd}', shellQuote(project.cwd))
    .replaceAll('{name}', shellQuote(agent.name))
    .replaceAll('{id}', shellQuote(agent.id));

  let child;
  try {
    child = spawn(cmd, { cwd: project.cwd, shell: true, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (e) {
    return { promise: Promise.resolve({ text: '', error: `启动命令失败：${e.message}` }), kill() {} };
  }

  let acc = '';
  let settled = false;
  let stderr = '';
  const promise = new Promise((resolve) => {
    const finish = (p) => { if (!settled) { settled = true; resolve(p); } };
    child.on('error', (e) => finish({ text: '', error: `启动命令失败：${e.message}` }));
    child.stdin.on('error', () => {});
    child.stdout.on('data', (d) => {
      const t = d.toString();
      acc += t;
      cb.onDelta?.(t);
    });
    child.stderr.on('data', (d) => { stderr += d.toString(); if (stderr.length > 8000) stderr = stderr.slice(-8000); });
    child.on('close', (code) => {
      if (code === 0 || acc.trim()) finish({ text: acc.trim(), error: code === 0 ? '' : '' });
      else finish({ text: '', error: stderr.trim().split(/\r?\n/).slice(-4).join(' ') || `命令退出（code ${code}），没有输出` });
    });
  });

  try {
    child.stdin.write(prompt);
    child.stdin.end();
  } catch { /* ignore */ }

  return { promise, kill() { killTree(child); return true; } };
}
