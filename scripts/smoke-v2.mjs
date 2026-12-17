/**
 * v2 直连改版 · 专项冒烟
 *   node scripts/smoke-v2.mjs
 * 覆盖：直连发现卡（仅 codex/claude/dsh/workbuddy，无桌面端/共享工作区成员）、一键直连接入（dsh/workbuddy）、
 *       工作区仅生成 .agentdeck/WORKLOG.md（不写 inbox/outbox、不改根 AGENTS/CLAUDE）、
 *       工作记录（指令 / 回复 / 转交 自动追加）、旧 external 成员迁移、旧接口移除（bridge/say、connect/launch 404）。
 * 会在 data/projects/ 下新建临时项目并在末尾移除；不修改演示项目。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE = process.env.DECK_URL || 'http://127.0.0.1:4317';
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

async function main() {
  const st0 = await state();
  const demoPid = st0.activePid;
  const demoTmp = path.join(ROOT, 'data', 'projects', 'v2smoke-' + Date.now());
  const cwd = path.join(demoTmp, 'workspace');
  const c = await post('/api/project/create', { name: 'v2直连冒烟', cwd, brief: '', template: 'blank' });
  const pid = c.projectId;
  ok(!!pid, '创建临时项目', c.error);

  // 1) 适配器状态 & 发现卡：只有直连
  let st = await state(pid);
  ok(!st.adapters.external && st.adapters.dsh && st.adapters.workbuddy, '适配器列表含 dsh/workbuddy 且无 external', Object.keys(st.adapters));
  const disc = await (await fetch(`${BASE}/api/discover?pid=${pid}`)).json();
  const keys = (disc.cards || []).map((x) => x.key);
  ok(JSON.stringify(keys) === JSON.stringify(['codex-cli', 'claude-cli', 'dsh', 'workbuddy']), '发现卡只列直连目标', keys.join(','));
  ok((disc.cards || []).every((x) => x.kind === undefined && !/桌面端|共享工作区收件箱/.test(x.how)), '发现卡无桌面端/收件箱描述');
  ok((disc.cards || []).find((x) => x.key === 'dsh')?.adapter === 'dsh' && disc.cards.find((x) => x.key === 'workbuddy')?.adapter === 'workbuddy', 'dsh/workbuddy 映射到直连适配器');

  // 2) 工作区：只生成 WORKLOG.md，不产生 inbox/outbox，不改根 AGENTS/CLAUDE
  ok(st.workspace && st.workspace.worklogReady === true, '新建项目自动准备 .agentdeck/WORKLOG.md', st.workspace?.worklog);
  const kit = path.join(cwd, '.agentdeck');
  ok(fs.existsSync(path.join(kit, 'WORKLOG.md')) && !fs.existsSync(path.join(kit, 'inbox')) && !fs.existsSync(path.join(kit, 'outbox')), '工作区无 inbox/outbox');
  ok(!fs.existsSync(path.join(cwd, 'AGENTS.md')) && !fs.existsSync(path.join(cwd, 'CLAUDE.md')), '不写项目根 AGENTS.md / CLAUDE.md');
  const init = await post('/api/workspace/init', { pid });
  ok(init.ok && init.info?.worklogReady && !init.info?.pendingOutbox, 'workspace/init 返回工作记录信息');
  const refresh = await post('/api/workspace/refresh', { pid });
  ok(refresh.ok && Array.isArray(refresh.info?.worklogTail) && refresh.info.worklogTail.some((l) => l.includes('工作记录')), 'workspace/refresh 返回记录尾部');

  // 3) 旧接口移除
  const say = await post('/api/bridge/say', { pid, from: 'a', text: 'hi' });
  ok(say.status === 404, '/api/bridge/say 已移除（404）', say.status);
  const launch = await post('/api/connect/launch', { pid, key: 'dsh' });
  ok(launch.status === 404, '/api/connect/launch 已移除（404）', launch.status);

  // 4) 一键直连接入 dsh / workbuddy（只加成员，不发指令以免消耗/需要登录）
  const dshCard = disc.cards.find((x) => x.key === 'dsh');
  if (dshCard?.available) {
    const r = await post('/api/connect', { pid, key: 'dsh' });
    ok(r.ok && r.agent.adapter === 'dsh' && r.agent.via === 'dsh', '直连接入 dsh 成员', r.error);
    ok(!fs.existsSync(path.join(kit, 'inbox')), '直连 dsh 不创建 inbox');
  } else ok(true, '当前环境无 DSH，跳过直连接入（不视为失败）');
  const wbCard = disc.cards.find((x) => x.key === 'workbuddy');
  if (wbCard?.available) {
    const r = await post('/api/connect', { pid, key: 'workbuddy' });
    ok(r.ok && r.agent.adapter === 'workbuddy' && r.agent.via === 'workbuddy', '直连接入 workbuddy 成员', r.error);
  } else ok(true, '当前环境无 WorkBuddy CLI，跳过直连接入');
  // 拒绝 external（旧前端/旧脚本调用不应再生成文件收发成员）
  const ext = await post('/api/agent/add', { pid, agent: { id: 'ext', name: '外部旧成员', adapter: 'external', via: 'dsh' } });
  ok(ext.ok && ext.agent?.adapter === 'dsh', '新增请求里的旧 external 自动映射为直连 dsh', ext.agent && ext.agent.adapter);
  await post('/api/agent/remove', { pid, agentId: 'ext' });

  // 5) 工作记录：mock 成员 指令 / 回复 / 转交
  await post('/api/agent/add', { pid, agent: { id: 'arch', name: '架构师', role: '方案', duty: '拆解任务', adapter: 'mock', model: 'deck-deep' } });
  await post('/api/agent/add', { pid, agent: { id: 'coder', name: '工程师', role: '编码', duty: '实现代码', adapter: 'mock', model: 'deck-fast' } });
  await post('/api/send', { pid, to: ['arch'], text: '请拆解并交给工程师实现登录页' });
  for (let i = 0; i < 30; i++) {
    await sleep(500);
    st = await state(pid);
    const busy = Object.values(st.project.runtime || {}).some((r) => r.status !== 'idle');
    const hasReply = st.project.events.some((e) => e.type === 'agent_message');
    if (!busy && hasReply) break;
  }
  const tail = (st.workspace?.worklogTail || []).join('\n');
  ok(tail.includes('用户 → @arch') && tail.includes('指令'), 'WORKLOG 记录用户指令', tail.slice(0, 160));
  ok(tail.includes('@arch | 回复'), 'WORKLOG 记录 Agent 回复', tail.slice(0, 200));
  ok(/转交/.test(tail) || /@arch → @\w+/.test(tail), 'WORKLOG 记录 @ 转交', tail.slice(-220));
  const rawLog = fs.readFileSync(path.join(kit, 'WORKLOG.md'), 'utf8');
  ok(rawLog.includes('做了什么') && rawLog.includes('不承担消息通信'), 'WORKLOG 头部说明共享工作区定位');

  // 5.5) v2.1 成员连通状态（/api/health、state.health、适配器凭据状态）
  const hl = await (await fetch(`${BASE}/api/health?pid=${pid}`)).json();
  ok(hl.ok && hl.health && ['arch', 'coder'].every((id) => hl.health[id] && hl.health[id].state === 'ok' && hl.health[id].label === '已连通'), '成员连通状态：mock 成员显示已连通', JSON.stringify(hl.health || {}).slice(0, 160));
  ok(hl.adapters && ['dsh', 'workbuddy'].every((k) => hl.adapters[k] && hl.adapters[k].auth && ['ok', 'warn', 'bad'].includes(hl.adapters[k].auth.state)), '适配器带凭据状态（ok/warn/bad）', Object.fromEntries(Object.entries(hl.adapters || {}).map(([k, v]) => [k, v.auth && v.auth.state])));
  const wbAu = hl.adapters?.workbuddy?.auth || {};
  ok(typeof wbAu.label === 'string' && typeof wbAu.detail === 'string', 'WorkBuddy 连通状态含可读说明', wbAu);
  const stH = await state(pid);
  ok(stH.health && stH.health.arch?.state === 'ok' && stH.health.arch?.adapter === 'mock', 'state 响应含每个成员的 health 字段', stH.health && stH.health.arch);
  ok(stH.health.arch?.lastOkAt > 0 || stH.health.arch?.lastErrorAt === 0, 'health 记录最近一次调用结果时间字段', stH.health.arch);

  // 6) 模拟适配器：用 mock 脚本验证 dsh adapter 的 JSON 事件解析 & 会话续接
  const { run: runDsh } = await import('../src/adapters/dsh.js');
  const mockDir = path.join(cwd, '_mockadapter');
  fs.mkdirSync(mockDir, { recursive: true });
  const script = path.join(mockDir, 'mock-dsh.mjs');
  fs.writeFileSync(script, [
    "const a=process.argv.slice(2);",
    "console.log(JSON.stringify({type:'session',sessionId:a.includes('--session-id')?'session-resumed':'session-new'}));",
    "console.log(JSON.stringify({type:'tool_call',tool:'read_file'}));",
    "console.log(JSON.stringify({type:'text',text:'收到，'}));",
    "console.log(JSON.stringify({type:'text',text:'这是 DSH 直连回复'}));",
    "console.log(JSON.stringify({type:'final',sessionId:a.includes('--session-id')?'session-resumed':'session-new',reason:{kind:'completed'},text:'收到，这是 DSH 直连回复'}));",
  ].join('\n'));
  const events = [];
  const ctxBase = { project: { cwd }, prompt: '测试', config: { adapters: {} }, bin: process.execPath, adapterInfo: { script }, cb: { onSession: (v) => events.push('session:' + v), onDelta: (d) => events.push('delta:' + d), onTool: (t) => events.push('tool:' + t) } };
  const r1 = await runDsh({ ...ctxBase, agent: { id: 'd', sessionId: '' } }).promise;
  ok(r1.text === '收到，这是 DSH 直连回复' && r1.error === '' && events.includes('session:session-new') && events.some((e) => e.startsWith('delta:')) && events.includes('tool:工具 · read_file'), 'DSH 适配器解析 NDJSON（session/text/tool/final）', JSON.stringify({ r1, events }).slice(0, 200));
  const ev2 = [];
  const r2 = await runDsh({ ...ctxBase, agent: { id: 'd', sessionId: 'session-resumed' }, cb: { ...ctxBase.cb, onSession: (v) => ev2.push(v) } }).promise;
  ok(r2.text && ev2.includes('session-resumed'), 'DSH 适配器 --session-id 续接', ev2);
  // 失败信息翻译
  const failScript = path.join(mockDir, 'fail-dsh.mjs');
  fs.writeFileSync(failScript, "console.log(JSON.stringify({type:'final',sessionId:'s',reason:{kind:'error',error:{message:'no API key for provider route',code:'MISSING_CREDENTIAL'}},text:''}));\n");
  const r3 = await runDsh({ ...ctxBase, agent: { id: 'd', sessionId: '' }, adapterInfo: { script: failScript } }).promise;
  ok(/DEEPSEEK_API_KEY/.test(r3.error || ''), 'DSH 适配器把 MISSING_CREDENTIAL 翻译为可读提示', r3.error);

  // WorkBuddy 内置 CLI 适配器（mock stream-json 事件）
  const { run: runWb } = await import('../src/adapters/workbuddy.js');
  const wbMock = path.join(mockDir, 'mock-wb.mjs');
  fs.writeFileSync(wbMock, [
    "console.log(JSON.stringify({type:'system',subtype:'init',session_id:'wb-s1',model:'auto'}));",
    "console.log(JSON.stringify({type:'stream_event',event:{type:'content_block_delta',delta:{type:'text_delta',text:'WB 直连回复'}}}));",
    "console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,result:'WB 直连回复',session_id:'wb-s1',usage:{input_tokens:3,output_tokens:2}}));",
  ].join('\n'));
  const wbEv = [];
  const rw = await runWb({ ...ctxBase, agent: { id: 'w', sessionId: '' }, adapterInfo: { script: wbMock }, cb: { ...ctxBase.cb, onSession: (v) => wbEv.push(v), onMeta: (m) => wbEv.push('meta:' + (m.model || '')) } }).promise;
  ok(rw.text === 'WB 直连回复' && rw.error === '' && wbEv.includes('wb-s1') && rw.usage?.input_tokens === 3, 'WorkBuddy 适配器解析 stream-json（session/delta/result）', JSON.stringify({ rw, wbEv }).slice(0, 200));

  // 清理临时项目（移除成员并删目录由脚本外处理更稳妥：通过 API 无删除项目接口，这里只清成员）
  for (const a of (await state(pid)).project.agents) await post('/api/agent/remove', { pid, agentId: a.id });
  // 切回演示项目
  await post('/api/settings', { activeProject: demoPid });
  console.log('\n临时项目：' + pid + '（可停服后删除 data/projects/' + path.basename(demoTmp) + '）');
  console.log(`\n════════ 结果：${pass} 通过 / ${fail} 失败 ════════`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
