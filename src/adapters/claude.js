import { spawn } from 'node:child_process';
import readline from 'node:readline';

/**
 * Claude Code 适配器
 * 命令：claude.exe -p --output-format stream-json --verbose --include-partial-messages
 *        [--model M] [--resume SESSION] [--append-system-prompt CTX] ...runArgs
 * 提示词走 stdin，避免 Windows 命令行引号/换行/中文转义问题。
 */
export function run(ctx) {
  const { agent, project, prompt, system, config, bin, cb } = ctx;
  if (!bin) {
    return {
      promise: Promise.resolve({ text: '', error: '未检测到 Claude Code 可执行文件。请安装 claude，或在 data/config.json 的 adapters.claude.bin 填入 claude.exe 的完整路径。' }),
      kill() {},
    };
  }

  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages'];
  if (agent.model && agent.model !== 'default') args.push('--model', agent.model);
  if (agent.sessionId) args.push('--resume', agent.sessionId);
  if (system) args.push('--append-system-prompt', system);
  args.push(...(config.adapters?.claude?.runArgs || []));

  const env = { ...process.env };
  // 清掉从宿主（WorkBuddy 等）继承来的嵌套会话变量，避免子进程以为自己在别的会话里
  delete env.CLAUDE_SESSION_ID;
  delete env.CLAUDE_PROJECT_DIR;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  delete env.CODEBUDDY_MCP_CONFIG;

  let child;
  try {
    child = spawn(bin, args, { cwd: project.cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (e) {
    return { promise: Promise.resolve({ text: '', error: `启动 Claude 失败：${e.message}` }), kill() {} };
  }

  let acc = '';
  let gotDelta = false;
  let finalText = null;
  let errorText = '';
  let usage = null;
  let settled = false;
  let stderr = '';
  let durationMs = 0;

  const promise = new Promise((resolve) => {
    const finish = (payload) => {
      if (settled) return;
      settled = true;
      resolve(payload);
    };

    child.on('error', (e) => finish({ text: '', error: `启动 Claude 失败：${e.message}` }));
    child.stdin.on('error', () => { /* 进程提前退出时忽略 EPIPE */ });
    child.stderr.on('data', (d) => { stderr += d.toString(); if (stderr.length > 8000) stderr = stderr.slice(-8000); });

    const rl = readline.createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      const s = line.trim();
      if (!s) return;
      let e;
      try { e = JSON.parse(s); } catch { return; }
      handleEvent(e);
    });

    const handleEvent = (e) => {
      if (e.session_id) cb.onSession?.(e.session_id);
      switch (e.type) {
        case 'system': {
          if (e.subtype === 'init') {
            if (e.model) cb.onMeta?.({ model: e.model });
          }
          break;
        }
        case 'stream_event': {
          const ev = e.event || {};
          if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && ev.delta.text) {
            gotDelta = true;
            acc += ev.delta.text;
            cb.onDelta?.(ev.delta.text);
          } else if (ev.type === 'content_block_start' && ev.content_block?.type === 'tool_use') {
            cb.onTool?.(`工具 · ${ev.content_block.name || 'tool'}`);
          } else if (ev.type === 'content_block_start' && ev.content_block?.type === 'thinking') {
            cb.onActivity?.('思考中');
          }
          break;
        }
        case 'assistant': {
          const blocks = e.message?.content || [];
          for (const b of blocks) {
            if (b.type === 'tool_use') cb.onTool?.(`工具 · ${b.name || 'tool'}`);
            if (b.type === 'text' && !gotDelta && b.text) {
              acc += b.text;
              cb.onDelta?.(b.text);
            }
          }
          break;
        }
        case 'result': {
          if (e.usage) usage = e.usage;
          if (e.duration_ms) durationMs = e.duration_ms;
          if (e.is_error) {
            errorText = String(e.result || (Array.isArray(e.errors) ? e.errors.join('; ') : '') || `执行失败（${e.subtype || 'error'}）`);
          } else {
            finalText = typeof e.result === 'string' ? e.result : null;
            if (e.total_cost_usd != null) cb.onMeta?.({ costUsd: e.total_cost_usd });
          }
          break;
        }
        default:
          break;
      }
    };

    rl.on('close', () => {
      // 等 close 事件拿退出码
    });

    child.on('close', (code) => {
      if (finalText !== null && finalText !== undefined) {
        finish({ text: finalText || acc, usage, durationMs, error: '' });
        return;
      }
      if (errorText) {
        finish({ text: '', usage, durationMs, error: humanize(errorText) });
        return;
      }
      if (code === 0 && acc.trim()) {
        finish({ text: acc, usage, durationMs, error: '' });
        return;
      }
      const tailErr = stderr.trim().split(/\r?\n/).slice(-4).join(' ');
      finish({ text: '', usage, durationMs, error: humanize(tailErr || `Claude 进程退出（code ${code}），没有返回内容`) });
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

function humanize(msg) {
  const m = String(msg || '').trim();
  if (/not logged in|please run \/login|login/i.test(m)) {
    return `Claude Code 当前未登录：${m}。请先在终端执行 claude 完成 /login，或配置 ANTHROPIC_API_KEY 后重启面板。`;
  }
  return m;
}

export function killTree(child) {
  if (!child || child.exitCode !== null) return;
  try {
    if (process.platform === 'win32' && child.pid) {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } else {
      child.kill('SIGTERM');
    }
  } catch { /* ignore */ }
}
