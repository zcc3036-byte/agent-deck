/**
 * 端到端冒烟测试（针对已启动的本地服务）
 *   node scripts/smoke.mjs            # 全量：演示链路 + 真实 Codex + Claude + 通用 CLI
 *   node scripts/smoke.mjs --demo     # 只跑演示链路（不花任何额度）
 * 需要服务已运行：npm start
 */
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE = process.env.DECK_URL || 'http://127.0.0.1:4317';
const ONLY_DEMO = process.argv.includes('--demo');

let pass = 0, fail = 0;
const results = [];
function ok(cond, label, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${label}`); }
  else { fail++; console.log(`  ✗ ${label} ${detail ? '— ' + detail : ''}`); }
  results.push({ ok: !!cond, label, detail });
}

async function post(p, body = {}) {
  const r = await fetch(BASE + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({ ok: false, error: 'bad json' }));
  if (!r.ok || j.ok === false) throw new Error(`${p} 失败：${j.error || r.status}`);
  return j;
}
async function state(pid) {
  const r = await fetch(`${BASE}/api/state${pid ? `?pid=${pid}` : ''}`);
  return r.json();
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 等到：所有 Agent 空闲，且事件数 1.2s 内不再变化 */
async function settle(pid, timeoutMs = 30000, sinceCount = 0) {
  const t0 = Date.now();
  let lastLen = -1, lastChange = Date.now(), st = null;
  while (Date.now() - t0 < timeoutMs) {
    st = await state(pid);
    const evs = st.project.events;
    const busy = Object.values(st.project.runtime || {}).some((r) => r.status !== 'idle');
    if (evs.length !== lastLen) { lastLen = evs.length; lastChange = Date.now(); }
    if (!busy && evs.length > sinceCount && Date.now() - lastChange > 1200) return st;
    await sleep(280);
  }
  return st || await state(pid);
}

function printNew(events, from, label) {
  console.log(`  ── ${label}（${events.length - from} 条新事件）`);
  for (const e of events.slice(from)) {
    const t = e.type;
    if (t === 'agent_message') console.log(`     💬 ${e.agentId}: ${String(e.text).replace(/\s+/g, ' ').slice(0, 74)}${e.model ? `  [${e.model}]` : ''}${e.notified?.length ? `  → 转交 ${e.notified.join(',')}` : ''}`);
    else if (t === 'agent_error') console.log(`     ⚠ ${e.agentId}: ${String(e.message).slice(0, 100)}`);
    else if (t === 'notify') console.log(`     ✈ ${e.from} → ${e.to} (hop ${e.hop}, ${e.via}): ${String(e.text).replace(/\s+/g, ' ').slice(0, 50)}`);
    else if (t === 'user_message') console.log(`     🗣 你 → ${e.to}: ${String(e.text).replace(/\s+/g, ' ').slice(0, 60)}`);
    else if (t === 'system') console.log(`     · ${String(e.text).slice(0, 100)}`);
  }
}

// ═══════════════════ 1. 演示链路 ═══════════════════
async function testDemo() {
  console.log('\n【1】演示链路：指令 → @转交 → 层数护栏 → 模型切换');
  let st = await state();
  const pid = st.activePid;
  const before = st.project.events.length;
  await post('/api/send', { pid, to: ['architect'], text: '请把「用户反馈自动归类」拆成一个最小可落地的迭代方案。' });
  st = await settle(pid, 30000, before);
  const evs = st.project.events.slice(before);
  printNew(st.project.events, before, '演示链路');

  const msgs = evs.filter((e) => e.type === 'agent_message');
  ok(msgs.some((m) => m.agentId === 'architect'), '架构师（mock）产出了回复');
  ok(evs.some((e) => e.type === 'notify' && e.from === 'architect' && e.to === 'researcher' && e.hop === 1), '@转交：architect → researcher（第1层）');
  ok(evs.some((e) => e.type === 'notify' && e.from === 'researcher' && e.to === 'coder' && e.hop === 2), '@转交：researcher → coder（第2层）');
  ok(msgs.some((m) => m.agentId === 'researcher') && msgs.some((m) => m.agentId === 'coder'), 'researcher / coder 被自动唤醒并回复');
  ok(evs.some((e) => e.type === 'system' && e.tone === 'warn' && /最大转交层数/.test(e.text)), '层数护栏：第 3 层转交被拦截并写入系统提示');
  ok(!evs.some((e) => e.type === 'notify' && e.to === 'reviewer'), 'reviewer 未被越权唤醒');
  const noDup = new Set(msgs.map((m) => m.agentId + '|' + m.runId)).size === msgs.length;
  ok(noDup, '同一回合没有重复消息');

  // 用户 @ 提及：从 architect 列发指令 @researcher，researcher 也会收到
  const b2 = st.project.events.length;
  await post('/api/send', { pid, to: ['architect'], text: '@researcher 请独立核对一下：这个拆分有没有遗漏约束？' });
  st = await settle(pid, 30000, b2);
  const evs2 = st.project.events.slice(b2);
  ok(evs2.some((e) => e.type === 'notify' && e.from === 'user' && e.to === 'researcher' && e.via === 'mention'), '用户指令里的 @researcher 生成 @ 提及投递');
  ok(evs2.some((e) => e.type === 'agent_message' && e.agentId === 'researcher'), 'researcher 收到用户 @ 提及并执行');
  printNew(st.project.events, b2, '用户 @ 提及');

  // 模型切换
  const b3 = st.project.events.length;
  await post('/api/agent/update', { pid, agentId: 'coder', patch: { model: 'deck-deep' } });
  st = await state(pid);
  ok(st.project.events.slice(b3).some((e) => e.type === 'system' && /切换模型/.test(e.text) && /deck-deep/.test(e.text)), '模型切换写入系统事件');
  ok(st.project.agents.find((a) => a.id === 'coder').model === 'deck-deep', '模型选择已持久化到项目状态');
  await post('/api/agent/update', { pid, agentId: 'coder', patch: { model: 'deck-fast' } });

  // 自动转交暂停
  const b4 = st.project.events.length;
  await post('/api/project/update', { pid, patch: { settings: { autoRoute: false } } });
  await post('/api/send', { pid, to: ['architect'], text: '暂停自动转交测试' });
  st = await settle(pid, 20000, b4);
  const evs4 = st.project.events.slice(b4);
  ok(evs4.some((e) => e.type === 'system' && /自动转交已暂停/.test(e.text)), '关闭自动转交后，@转交被拦截并提示');
  ok(!evs4.some((e) => e.type === 'notify' && e.from === 'architect'), '关闭自动转交期间没有产生自动投递');
  await post('/api/project/update', { pid, patch: { settings: { autoRoute: true } } });
}

// ═══════════════════ 2. 真实 Codex ═══════════════════
async function testCodex() {
  console.log('\n【2】真实 Codex CLI：新会话 + 续接 + 模型参数');
  const sandbox = path.join(ROOT, 'data', 'sandbox-smoke');
  fs.mkdirSync(sandbox, { recursive: true });
  const proj = await post('/api/project/create', { name: '冒烟·真实CLI', cwd: sandbox, brief: '冒烟测试项目，只需要极简回复。', template: 'real' });
  const pid = proj.projectId;
  let st = await state(pid);
  ok(st.project.agents.some((a) => a.id === 'coder' && a.adapter === 'codex'), '真实模板包含 Codex Agent');

  const before = st.project.events.length;
  await post('/api/send', { pid, to: ['coder'], text: '只需回复“收到”两个字，不要做任何其他事情，不要使用工具。' });
  st = await settle(pid, 180000, before);
  const evs = st.project.events.slice(before);
  printNew(st.project.events, before, 'Codex 首轮');
  const m1 = evs.find((e) => e.type === 'agent_message' && e.agentId === 'coder');
  const err1 = evs.find((e) => e.type === 'agent_error' && e.agentId === 'coder');
  ok(!!m1, 'Codex 首轮返回了回复', err1 ? err1.message.slice(0, 120) : 'no message');
  ok(!!m1 && m1.text.includes('收到'), '回复内容符合预期（含“收到”）', m1 ? m1.text.slice(0, 60) : '');
  ok(!!m1?.usage?.input_tokens, `返回了 token 用量（in=${m1?.usage?.input_tokens ?? '-'} out=${m1?.usage?.output_tokens ?? '-'}）`);
  const a1 = st.project.agents.find((a) => a.id === 'coder');
  ok(!!a1.sessionId, `记录了会话 thread_id（${String(a1.sessionId).slice(0, 8)}…）`);

  if (m1) {
    const b2 = st.project.events.length;
    await post('/api/send', { pid, to: ['coder'], text: '第二轮：只回复“继续”两个字。' });
    st = await settle(pid, 180000, b2);
    const evs2 = st.project.events.slice(b2);
    printNew(st.project.events, b2, 'Codex 续接');
    const m2 = evs2.find((e) => e.type === 'agent_message' && e.agentId === 'coder');
    ok(!!m2, 'Codex 第二轮（--resume 同一 thread）返回回复', evs2.find((e) => e.type === 'agent_error')?.message?.slice(0, 120) || '');
  }

  // Claude：未登录时应给出可读错误（若已登录则正常回复也算通过）
  const b3 = st.project.events.length;
  await post('/api/send', { pid, to: ['reviewer'], text: '只回复：收到' });
  st = await settle(pid, 90000, b3);
  const evs3 = st.project.events.slice(b3);
  printNew(st.project.events, b3, 'Claude 探测');
  const cm = evs3.find((e) => e.type === 'agent_message' && e.agentId === 'reviewer');
  const ce = evs3.find((e) => e.type === 'agent_error' && e.agentId === 'reviewer');
  ok(!!cm || !!ce, 'Claude 列有明确结果（回复或可见错误）');
  if (ce) ok(/未登录|not logged in/i.test(ce.message), 'Claude 未登录错误被翻译成可读提示');

  // 通用 CLI：添加 echo 测试桩 → 收到提示词 → 切换模型后 {model} 占位符生效
  console.log('\n【3】通用 CLI 适配器：命令模板 + {model} 占位符');
  const echoScript = path.join(ROOT, 'scripts', 'echo-agent.mjs');
  await post('/api/agent/add', { pid, agent: { id: 'echo', name: '回声机', role: 'CLI 适配器测试', emoji: '📡', color: 'lime', adapter: 'cli', model: 'echo-1', cliCommand: `node "${echoScript}" --model {model}` } });
  st = await state(pid);
  const b4 = st.project.events.length;
  await post('/api/send', { pid, to: ['echo'], text: '你好，通用 CLI' });
  st = await settle(pid, 30000, b4);
  const evs4 = st.project.events.slice(b4);
  printNew(st.project.events, b4, '通用 CLI');
  const em = evs4.find((e) => e.type === 'agent_message' && e.agentId === 'echo');
  ok(!!em && /model=echo-1/.test(em.text), '命令模板收到 stdin 提示词，{model} 展开为 echo-1', em ? em.text.slice(0, 80) : '');
  await post('/api/agent/update', { pid, agentId: 'echo', patch: { model: 'echo-2' } });
  const b5 = st.project.events.length;
  await post('/api/send', { pid, to: ['echo'], text: '切换模型后再来一次' });
  st = await settle(pid, 30000, b5);
  const em2 = st.project.events.slice(b5).find((e) => e.type === 'agent_message' && e.agentId === 'echo');
  ok(!!em2 && /model=echo-2/.test(em2.text), '单列切换模型后 {model} 立即生效（echo-2）');

  // 删除 Agent
  await post('/api/agent/remove', { pid, agentId: 'echo' });
  st = await state(pid);
  ok(!st.project.agents.some((a) => a.id === 'echo'), 'Agent 可被移出项目');
  return pid;
}

const t0 = Date.now();
try {
  await testDemo();
  if (!ONLY_DEMO) await testCodex();
} catch (e) {
  fail++;
  console.error('\n冒烟脚本异常：', e.message);
}
console.log(`\n════════ 结果：${pass} 通过 / ${fail} 失败 · 耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s ════════`);
process.exit(fail ? 1 : 0);
