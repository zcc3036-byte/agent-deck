import { spawn } from 'node:child_process';
import readline from 'node:readline';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { killTree } from './claude.js';
import { WB_CLI_AUTH_FILE } from '../util.js';

/** 给 WorkBuddy 内置 CLI 注入的运行环境：配置目录沿用桌面端 ~/.workbuddy，登录态用面板独立的 CLI 登录文件 */
export function workbuddyEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  for (const k of ['CODEBUDDY_SESSION_ID', 'CODEBUDDY_SESSION_KIND', 'CODEBUDDY_CONVERSATION_REQUEST_ID',
    'CODEBUDDY_TOOL_CALL_ID', 'CODEBUDDY_MCP_CONFIG', 'CODEBUDDY_AUTH_SESSION_FILE_DESCRIPTOR',
    'CODEBUDDY_API_KEY_FILE_DESCRIPTOR', 'CODEBUDDY_AUTH_TOKEN_FILE_DESCRIPTOR', 'CODEBUDDY_AUTH_SNAPSHOT_PATH']) {
    delete env[k];
  }
  delete env.ELECTRON_RUN_AS_NODE;
  const home = (env.WORKBUDDY_CONFIG_DIR || env.CODEBUDDY_CONFIG_DIR || path.join(os.homedir(), '.workbuddy')).trim() || path.join(os.homedir(), '.workbuddy');
  env.CODEBUDDY_CONFIG_DIR = home;
  env.WORKBUDDY_CONFIG_DIR = home;
  // 面板专属的 CLI 登录态文件：不读写桌面端 auth/workbuddy-desktop.info（其字段由桌面端密钥加密，独立进程无法解密）
  env.CODEBUDDY_AUTH_FILE_PATH = WB_CLI_AUTH_FILE;
  // 本机 WorkBuddy 5.13.1 的 cli/dist 只包含 codebuddy-lite-wb.mjs，没有默认 TUI 的 ../dist/codebuddy
  // 也没有 codebuddy-headless。bin/codebuddy 是分发器：只有设置该开关才会加载现存 bundle；
  // 否则报「Cannot find module '../dist/codebuddy'」并 code 1（登录窗口与直连调度同一根因）。
  env.CODEBUDDY_FORCE_LITE_WB_BUNDLE = '1';
  return env;
}

/**
 * WorkBuddy 直连适配器
 * WorkBuddy 桌面安装包内置了 codebuddy CLI（resources/app.asar.unpacked/cli/bin/codebuddy）；
 * 面板直接用 WorkBuddy 自带的 node 运行它（-p --output-format stream-json），
 * 不打开/切换 WorkBuddy 窗口、不复制开场指令：
 *   新会话：node codebuddy -p --output-format stream-json --verbose --include-partial-messages ...
 *   续会话：... --resume <sessionId>
 * 提示词走 stdin；输出为 JSONL 事件流（system/init、stream_event、assistant、result）。
 * 注意：CLI 登录态与 WorkBuddy 桌面端同目录（~/.workbuddy）；若未登录会明确提示先完成一次 /login。
 */
export function run(ctx) {
  const { agent, project, prompt, bin, adapterInfo, cb } = ctx;
  const script = adapterInfo?.script || '';
  if (!bin || !script) {
    return {
      promise: Promise.resolve({ text: '', error: '未检测到 WorkBuddy 内置 CLI。请确认已安装 WorkBuddy 桌面版，或在 data/config.json 的 adapters.workbuddy 配置 bin（node.exe）与 script（codebuddy）。' }),
      kill() {},
    };
  }
  const args = [
    script, '-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
    '--permission-mode', 'bypassPermissions',
  ];
  if (agent.model && agent.model !== 'default') args.push('--model', agent.model);
  if (agent.sessionId) args.push('--resume', agent.sessionId);

  const env = workbuddyEnv(process.env);

  let child;
  try {
    child = spawn(bin, args, { cwd: project.cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (e) {
    return { promise: Promise.resolve({ text: '', error: `启动 WorkBuddy CLI 失败：${e.message}` }), kill() {} };
  }

  let acc = '';
  let gotDelta = false;
  let finalText = null;
  let errorText = '';
  let plainOut = '';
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

    child.on('error', (e) => finish({ text: '', error: `启动 WorkBuddy CLI 失败：${e.message}` }));
    child.stdin.on('error', () => { /* EPIPE */ });
    child.stderr.on('data', (d) => {
      const t = d.toString();
      stderr += t;
      if (stderr.length > 8000) stderr = stderr.slice(-8000);
    });

    const rl = readline.createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      const s = line.trim();
      if (!s) return;
      let e;
      try { e = JSON.parse(s); } catch { plainOut += s + '\n'; return; }
      handle(e);
    });

    const handle = (e) => {
      if (e.session_id) cb.onSession?.(e.session_id);
      switch (e.type) {
        case 'system': {
          if (e.subtype === 'init' && e.model) cb.onMeta?.({ model: e.model });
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
          }
          break;
        }
        case 'error': {
          // CLI 的 error 事件有两种形态：{message:"..."} 或 {error:"字符串"}（不是对象）。
          // 旧代码只取 e.error?.message，遇到字符串形态就落到默认文案，把真实原因吞掉了。
          const em = e.message || (typeof e.error === 'string' ? e.error : e.error?.message);
          errorText = String(em || 'WorkBuddy CLI 报错');
          break;
        }
        default:
          break;
      }
    };

    child.on('close', (code) => {
      const allErr = `${errorText}\n${stderr}\n${plainOut}`.trim();
      if (/Authentication required|Please use \/login|not logged in/i.test(allErr)) {
        finish({ text: '', error: humanize(errorText || stderr || plainOut, code, script) });
        return;
      }
      if (finalText !== null && finalText !== undefined) {
        finish({ text: finalText || acc, usage, durationMs, error: '' });
        return;
      }
      if (errorText) {
        finish({ text: '', usage, durationMs, error: humanize(errorText, code, script) });
        return;
      }
      if (acc.trim()) {
        finish({ text: acc, usage, durationMs, error: '' });
        return;
      }
      const tailErr = (stderr || plainOut || '').trim().split(/\r?\n/).filter((l) => !/fetch config failed|setProxy|at /.test(l)).slice(-4).join(' ');
      finish({ text: '', usage, durationMs, error: humanize(tailErr || `WorkBuddy CLI 进程退出（code ${code}），没有返回内容`, code, script) });
    });
  });

  try {
    child.stdin.write(prompt);
    child.stdin.end();
  } catch { /* ignore */ }

  return {
    promise,
    kill() { killTree(child); return true; },
  };
}

function humanize(msg, code, script) {
  const m = String(msg || '').trim();
  if (/Authentication required|Please use \/login|not logged in/i.test(m)) {
    return `WorkBuddy 内置 CLI 尚未登录：在面板「直连本机 Agent」或成员页点「去登录 WorkBuddy CLI」，在弹出的终端里输入 /login 按提示完成一次登录即可（登录态保存在面板的独立文件里，不覆盖桌面端登录，之后面板直接调度）。原始信息：${m.slice(0, 120)}`;
  }
  if (/fetch config failed|setProxy/i.test(m)) {
    return `WorkBuddy CLI 初始化配置失败（fetch config failed）：${m.slice(0, 200)}`;
  }
  if (/No conversation found with session ID|session.*not found/i.test(m)) {
    return `WorkBuddy CLI 会话已失效（旧会话在换账号/换环境后无法续接）：请在该成员聊天头部点 ↺ 重置会话，下一条指令会开启全新会话。原始信息：${m.slice(0, 120)}`;
  }
  return m || `WorkBuddy CLI 进程退出（code ${code}），没有返回内容`;
}
