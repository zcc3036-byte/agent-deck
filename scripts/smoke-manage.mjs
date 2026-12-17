/**
 * 成员与分工管理 · 专项冒烟
 *   node scripts/smoke-manage.mjs
 * 覆盖：职责/角色编辑并持久化、新增（带职责）、改名、移除、项目间隔离、上限 12、
 *       移除成员后 @转交 仍可正常工作、buildContext 是否把「职责 + 团队分工」注入提示词。
 * 说明：会在 data/projects/ 下新建一个临时项目并切为 active；跑完停服清理该目录并把 config.activeProject 改回演示项目。
 */
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Deck } from '../src/runner.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE = process.env.DECK_URL || 'http://127.0.0.1:4317';
const DEMO_PID = 'p_61cbf3f5';

let pass = 0, fail = 0;
const ok = (cond, label, detail = '') => {
  if (cond) { pass++; console.log(`  ✓ ${label}`); }
  else { fail++; console.log(`  ✗ ${label}${detail ? ' — ' + detail : ''}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function post(p, body = {}) {
  const r = await fetch(BASE + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({ ok: false, error: 'bad json' }));
  return { status: r.status, ...j };
}
const state = async (pid) => (await fetch(`${BASE}/api/state${pid ? `?pid=${pid}` : ''}`)).json();

async function settle(pid, timeoutMs = 20000) {
  const t0 = Date.now();
  let lastLen = -1, lastChange = Date.now(), st = null;
  while (Date.now() - t0 < timeoutMs) {
    st = await state(pid);
    const len = st.project.events.length;
    const busy = Object.values(st.project.runtime || {}).some((r) => r.status !== 'idle');
    if (len !== lastLen) { lastLen = len; lastChange = Date.now(); }
    if (!busy && Date.now() - lastChange > 1100) return st;
    await sleep(250);
  }
  return st;
}

console.log('\n【1】准备临时项目');
const created = await post('/api/project/create', {
  name: '分工回归-临时', cwd: path.join(ROOT, 'data', 'sandbox-manage'), brief: '管理功能冒烟专用', template: 'demo',
});
ok(created.ok && created.projectId, '创建临时项目（demo 模板）', created.error || '');
const pid = created.projectId;
let st = await state(pid);
ok(st.maxAgents === 12, 'state 暴露 maxAgents = 12');
ok(st.project.agents.length === 5, '初始 5 位成员');
ok(st.project.agents.every((a) => typeof a.duty === 'string' && a.duty.length > 10), '模板成员自带职责范围 duty');
ok(st.project.agents.find((a) => a.id === 'coder').duty.includes('编码实现'), 'coder 的职责文本符合模板');

console.log('\n【2】编辑成员分工（角色 + 职责范围 + 形象 + 模型）');
let r = await post('/api/agent/update', {
  pid, agentId: 'coder',
  patch: { name: '后端工程师', role: '接口实现 · 数据模型', duty: '负责 /api 接口与数据模型实现；不写前端样式，涉及表结构先 @architect 确认。', emoji: '🛠️', color: 'cyan', model: 'deck-balanced' },
});
ok(r.ok && r.agent.role === '接口实现 · 数据模型', 'update 返回新的 role');
st = await state(pid);
let coder = st.project.agents.find((a) => a.id === 'coder');
ok(coder.name === '后端工程师' && coder.emoji === '🛠️' && coder.color === 'cyan' && coder.model === 'deck-balanced', '名称/形象/模型已持久化');
ok(coder.duty.includes('/api 接口与数据模型实现'), '职责范围已持久化');
ok(st.project.events.some((e) => e.type === 'system' && e.scope === 'coder' && e.text.includes('调整了分工：接口实现 · 数据模型')), '产生「调整了分工」系统事件');
ok(st.project.events.some((e) => e.type === 'system' && e.scope === 'coder' && e.text.includes('改名为「后端工程师」')), '产生「改名为」系统事件');
ok(st.project.events.some((e) => e.type === 'system' && e.scope === 'coder' && e.text.includes('切换模型：deck-fast → deck-balanced')), '模型变更仍产生系统事件');

console.log('\n【3】新增成员（带职责）');
r = await post('/api/agent/add', {
  pid,
  agent: { id: 'qa', name: '测试员', role: '自动化测试 · 回归验证', duty: '负责编写自动化测试与回归验证；不直接改业务代码，发现缺陷交给对应负责人修复。', emoji: '🧪', color: 'lime', adapter: 'mock', model: 'deck-fast' },
});
ok(r.ok && r.agent.id === 'qa', '新增 qa 成功');
st = await state(pid);
ok(st.project.agents.length === 6, '成员数 5 → 6');
const qa = st.project.agents.find((a) => a.id === 'qa');
ok(qa.duty.includes('自动化测试与回归验证'), '新成员职责已保存');
ok(st.project.events.some((e) => e.type === 'system' && e.scope === 'qa' && e.text.includes('新成员 @qa（测试员）加入') && e.text.includes('自动化测试')), '产生「新成员加入」系统事件并带上职责摘要');
const dup = await post('/api/agent/add', { pid, agent: { id: 'qa', name: '重复', adapter: 'mock' } });
ok(!dup.ok && /已被占用/.test(dup.error || ''), '重复标识被拒绝');
const bad = await post('/api/agent/add', { pid, agent: { id: 'Bad ID', name: 'x', adapter: 'mock' } });
ok(!bad.ok, '非法标识被拒绝');

console.log('\n【4】移除成员与移除后的转交');
const beforeRemove = st.project.events.length;
r = await post('/api/agent/remove', { pid, agentId: 'researcher' });
ok(r.ok, '移除 researcher 成功');
st = await state(pid);
ok(st.project.agents.length === 5 && !st.project.agents.some((a) => a.id === 'researcher'), '成员数 6 → 5 且 researcher 不在花名册');
ok(st.project.agents.some((a) => a.id === 'qa'), '新增的 qa 仍在花名册');
const bSend = st.project.events.length;
await post('/api/send', { pid, to: ['architect'], text: '移除成员后，请重新拆解一次「回滚检查项」的分工。' });
st = await settle(pid);
const evs = st.project.events.slice(bSend);
ok(evs.some((e) => e.type === 'agent_message' && e.agentId === 'architect'), '移除后 architect 仍能正常执行');
ok(evs.some((e) => e.type === 'notify' && e.from === 'architect' && e.to === 'coder'), '花名册顺序顺延：architect 的下一位转交对象变为 coder');
ok(!evs.some((e) => e.type === 'notify' && e.to === 'researcher'), '已移除的 researcher 不会再收到转交');

console.log('\n【5】不同项目互不影响');
const demo = await state(DEMO_PID);
ok(demo.project.agents.length === 5, '演示项目成员数仍为 5（不受临时项目影响）');
const demoCoder = demo.project.agents.find((a) => a.id === 'coder');
ok(demoCoder && demoCoder.name === '工程师' && demoCoder.role === '编码实现 · 自测' && !demoCoder.duty.includes('/api 接口与数据模型实现'), '演示项目的 coder 未被临时项目的编辑改动');
ok(!demo.project.agents.some((a) => a.id === 'qa'), '演示项目没有混入临时项目的 qa');

console.log('\n【6】上限 12');
let added = 0;
for (let i = 1; i <= 7; i++) {
  const rr = await post('/api/agent/add', { pid, agent: { id: `extra${i}`, name: `候选${i}`, role: '候补', adapter: 'mock', model: 'deck-fast' } });
  if (rr.ok) added++;
}
st = await state(pid);
ok(st.project.agents.length === 12 && added === 7, '补满到 12 位成员');
const over = await post('/api/agent/add', { pid, agent: { id: 'extra8', name: '超限', adapter: 'mock' } });
ok(!over.ok && /最多 12 个/.test(over.error || ''), '第 13 位被拒绝并给出上限提示');

console.log('\n【7】buildContext：职责与团队分工是否注入提示词');
const deck = new Deck({ config: { guides: { maxDepth: 2 } }, store: null, broadcast: () => {} });
const ctxCoder = deck.buildContext(st.project, st.project.agents.find((a) => a.id === 'coder'));
ok(ctxCoder.includes('你的职责范围与边界') && ctxCoder.includes('负责 /api 接口与数据模型实现'), 'coder 的上下文包含自己的职责边界');
ok(ctxCoder.includes('同项目队友与分工'), '上下文包含团队分工花名册');
ok(ctxCoder.includes('@qa · 测试员 · 自动化测试 · 回归验证') && ctxCoder.includes('负责编写自动化测试与回归验证'), '花名册里带出 qa 的名字、角色与职责摘要');
ok(!ctxCoder.includes('@researcher'), '已移除的 researcher 不再出现在花名册');
ok(ctxCoder.includes('只做属于你职责范围的部分'), '协作规则已按职责表述');
const extra8 = st.project.agents.find((a) => a.id === 'extra1');
const ctxNoDuty = deck.buildContext(st.project, extra8);
ok(ctxNoDuty.includes('未单独配置，按角色标签与用户指令理解'), '未填写职责的成员得到兜底说明而不是空段落');

console.log(`\n════════ 结果：${pass} 通过 / ${fail} 失败 ════════`);
console.log(`临时项目：${pid}（清理：停服 → 删除 data/projects/${pid} 与 data/sandbox-manage → 把 config.activeProject 改回 ${DEMO_PID} → 重启）`);
process.exit(fail ? 1 : 0);
