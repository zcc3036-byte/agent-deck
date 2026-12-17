import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { killTree } from './claude.js';

/**
 * Codex CLI 适配器（实测 0.178.0-alpha.5）
 * 新会话：codex exec --json -m MODEL [execArgs] -C <cwd> -
 * 续会话：codex exec resume --json -m MODEL [execArgs] <thread_id> -
 * 提示词走 stdin（末尾的 "-"），输出为 JSONL 事件流。
 */
export function run(ctx) {
  const { agent, project, prompt, config, bin, cb } = ctx;
  if (!bin) {
    return {
      promise: Promise.resolve({ text: '', error: '未检测到 Codex CLI。请安装 Codex，或在 data/config.json 的 adapters.codex.bin 填入 codex.exe 的完整路径。' }),
      kill() {},
    };
  }
  const execArgs = config.adapters?.codex?.execArgs || [];
  const modelArgs = agent.model && agent.model !== 'default' ? ['-m', agent.model] : [];
  const args = agent.sessionId
    ? ['exec', 'resume', '--json', ...modelArgs, ...execArgs, agent.sessionId, '-']
    : ['exec', '--json', ...modelArgs, ...execArgs, '-C', project.cwd, '-'];

  let child;
  try {
    child = spawn(bin, args, { cwd: project.cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (e) {
    return { promise: Promise.resolve({ text: '', error: `启动 Codex 失败：${e.message}` }), kill() {} };
  }

  let acc = '';
  let finalText = null;
  let errorText = '';
  let usage = null;
  let settled = false;
  let stderr = '';
  let lastTool = '';

  const promise = new Promise((resolve) => {
    const finish = (payload) => {
      if (settled) return;
      settled = true;
      resolve(payload);
    };

    child.on('error', (e) => finish({ text: '', error: `启动 Codex 失败：${e.message}` }));
    child.stdin.on('error', () => { /* ignore EPIPE */ });
    child.stderr.on('data', (d) => { stderr += d.toString(); if (stderr.length > 8000) stderr = stderr.slice(-8000); });

    const rl = readline.createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      const s = line.trim();
      if (!s) return;
      let e;
      try { e = JSON.parse(s); } catch { return; }
      handle(e);
    });

    const handle = (e) => {
      switch (e.type) {
        case 'thread.started': {
          if (e.thread_id) cb.onSession?.(e.thread_id);
          break;
        }
        case 'turn.started': {
          cb.onActivity?.('思考中');
          break;
        }
        case 'item.started':
        case 'item.updated': {
          const it = e.item || {};
          if (it.type === 'agent_message' && typeof it.text === 'string' && it.text) {
            if (it.text.startsWith(acc) && it.text.length > acc.length) {
              const delta = it.text.slice(acc.length);
              acc = it.text;
              cb.onDelta?.(delta);
            }
          } else if (e.type === 'item.started') {
            noteItem(it);
          }
          break;
        }
        case 'item.completed': {
          const it = e.item || {};
          if (it.type === 'agent_message') {
            const t = String(it.text || '');
            if (t && t.startsWith(acc) && t.length > acc.length) {
              cb.onDelta?.(t.slice(acc.length));
              acc = t;
            }
            finalText = t || acc;
          } else {
            noteItem(it);
          }
          break;
        }
        case 'turn.completed': {
          if (e.usage) {
            usage = {
              input_tokens: e.usage.input_tokens,
              output_tokens: e.usage.output_tokens,
              cached_input_tokens: e.usage.cached_input_tokens,
            };
          }
          break;
        }
        case 'turn.failed': {
          errorText = String(e.error?.message || e.message || 'Codex 回合失败');
          break;
        }
        case 'error': {
          errorText = String(e.message || e.error?.message || 'Codex 报错');
          break;
        }
        default:
          break;
      }
    };

    const noteItem = (it) => {
      if (it.type === 'error') return; // 多数是 "Model metadata ... not found" 之类的警告，不算失败
      if (it.type === 'command_execution') {
        const cmd = String(it.command || '').replace(/\s+/g, ' ').slice(0, 46);
        const label = `$ ${cmd}`;
        if (label !== lastTool) { lastTool = label; cb.onTool?.(label); }
      } else if (it.type === 'mcp_tool_call') {
        cb.onTool?.(`MCP · ${it.server || ''}${it.tool ? '.' + it.tool : ''}`.slice(0, 50));
      } else if (it.type === 'file_change' || it.type === 'patch') {
        cb.onTool?.('修改文件');
      } else if (it.type === 'reasoning') {
        cb.onActivity?.('思考中');
      } else if (it.type === 'web_search') {
        cb.onTool?.('联网检索');
      }
    };

    child.on('close', (code) => {
      if (errorText) {
        finish({ text: '', usage, error: errorText });
        return;
      }
      const text = (finalText !== null ? finalText : acc).trim();
      if (text) {
        finish({ text, usage, error: '' });
        return;
      }
      const tailErr = stderr.trim().split(/\r?\n/).slice(-4).join(' ');
      finish({ text: '', usage, error: tailErr || `Codex 进程退出（code ${code}），没有返回内容` });
    });
  });

  try {
    child.stdin.write(prompt);
    child.stdin.end();
  } catch { /* ignore */ }

  return {
    promise,
    kill() {
      killTree(child);
      return true;
    },
  };
}
