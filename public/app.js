/* ============================================================
   Agent Deck · 微信式前端（原生 ES 模块，无构建步骤）
   左：项目窄栏 + 成员列表；右：单聊 / 协作大厅（群聊）；抽屉：协作总线
   ============================================================ */

const ACCENTS = {
  violet: '#7c6cf5', blue: '#3b82f6', teal: '#14b8a6', amber: '#e59a1a', rose: '#f43f5e',
  lime: '#84cc16', indigo: '#6366f1', cyan: '#06b6d4', orange: '#f97316', pink: '#ec4899',
};
const ADAPTER_LABEL = { claude: 'Claude', codex: 'Codex', dsh: 'DSH', workbuddy: 'WorkBuddy', mock: 'Mock', cli: 'CLI' };
const EMOJIS = ['🧭', '🔍', '⚡', '🛡️', '🚀', '🤖', '🧠', '🎨', '📊', '✍️', '🧪', '🗂️'];

const S = {
  pid: localStorage.getItem('deck.pid') || '',
  projects: [],
  project: null,
  guides: { maxDepth: 2, maxAutoPerMin: 18, windowSec: 60 },
  adapters: {},
  catalog: {},
  colors: Object.keys(ACCENTS),
  events: [],
  runtime: {},
  drafts: {},
  unread: {},
  inputDrafts: {},
  filter: '',
  active: 'group', // 'group' | agentId
  maxAgents: 12,
  workspace: null,
  health: {},
  loaded: false,
};

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
const flat = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const clip = (s, n = 34) => { const t = flat(s); return t.length > n ? t.slice(0, n) + '…' : t; };
const fmtTime = (ts) => new Date(ts).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' });
function fmtSep(ts) {
  const d = new Date(ts);
  const hm = fmtTime(ts);
  if (d.toDateString() === new Date().toDateString()) return hm;
  return `${d.getMonth() + 1}月${d.getDate()}日 ${hm}`;
}

function agentOf(id) { return S.project?.agents.find((a) => a.id === id) || null; }
function accentOf(idOrAgent) {
  const a = typeof idOrAgent === 'string' ? agentOf(idOrAgent) : idOrAgent;
  return a ? (ACCENTS[a.color] || ACCENTS.indigo) : '#07c160';
}
function nameOf(id) { if (id === 'user') return '你'; return agentOf(id)?.name || id; }
function emojiOf(id) { if (id === 'user') return '🙋'; return agentOf(id)?.emoji || '🤖'; }

async function api(path, body) {
  const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
  let j;
  try { j = await r.json(); } catch { j = { ok: false, error: `响应异常 (${r.status})` }; }
  if (!r.ok || j.ok === false) throw new Error(j.error || `请求失败 (${r.status})`);
  return j;
}

/* ───────────── Toast ───────────── */
function toast(text, tone = 'info', ms = 3000) {
  const box = $('#toasts');
  const el = document.createElement('div');
  el.className = `toast ${tone === 'err' ? 'err' : tone === 'warn' ? 'warn' : ''}`;
  el.textContent = text;
  box.appendChild(el);
  while (box.children.length > 2) box.firstElementChild.remove();
  setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 260); }, ms);
}

/* ───────────── 轻量 Markdown ───────────── */
function md(src) {
  const text = String(src ?? '');
  const parts = text.split(/```[^\n]*\n?/);
  let out = '';
  parts.forEach((blk, i) => {
    if (i % 2 === 1) { out += `<pre><code>${esc(blk.replace(/\n$/, ''))}</code></pre>`; return; }
    out += mdBlocks(esc(blk));
  });
  return out;
}

function mdBlocks(t) {
  const codes = [];
  t = t.replace(/`([^`\n]+)`/g, (_, c) => { codes.push(c); return `\u0000${codes.length - 1}\u0000`; });
  t = t.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  t = t.replace(/(^|[\s(（【,，。:：;；])@([A-Za-z][A-Za-z0-9_-]{1,15})/g, (m, pre, id) => {
    if (!agentOf(id)) return m;
    return `${pre}<span class="mention" data-act="mention" data-id="${id}" title="打开与 ${esc(nameOf(id))} 的对话">@${id}</span>`;
  });

  const lines = t.split(/\r?\n/);
  let html = '';
  let list = null;
  let para = [];
  const flushPara = () => { if (para.length) { html += `<p>${para.join('<br>')}</p>`; para = []; } };
  const closeList = () => { if (list) { html += `</${list}>`; list = null; } };

  for (const raw of lines) {
    const line = raw.trim();
    const ul = raw.match(/^\s*[-*+]\s+(.*)$/);
    const ol = raw.match(/^\s*\d+[.、)]\s+(.*)$/);
    const h = raw.match(/^\s*#{1,4}\s+(.*)$/);
    if (!line) { flushPara(); closeList(); continue; }
    if (ul) {
      flushPara();
      if (list !== 'ul') { closeList(); list = 'ul'; html += '<ul>'; }
      html += `<li>${ul[1]}</li>`;
    } else if (ol) {
      flushPara();
      if (list !== 'ol') { closeList(); list = 'ol'; html += '<ol>'; }
      html += `<li>${ol[1]}</li>`;
    } else if (h) {
      flushPara(); closeList();
      html += `<p><strong>${h[1]}</strong></p>`;
    } else {
      closeList();
      para.push(line);
    }
  }
  flushPara(); closeList();
  return html.replace(/\u0000(\d+)\u0000/g, (_, n) => `<code>${codes[Number(n)]}</code>`);
}

/* ───────────── 状态加载 ───────────── */
async function loadState(pid) {
  const q = pid ? `?pid=${encodeURIComponent(pid)}` : '';
  const data = await (await fetch(`/api/state${q}`)).json();
  S.pid = data.activePid;
  localStorage.setItem('deck.pid', S.pid);
  S.projects = data.projects || [];
  S.project = data.project;
  S.guides = data.guides || S.guides;
  S.adapters = data.adapters || {};
  S.catalog = data.catalog || {};
  S.colors = data.colors || S.colors;
  S.maxAgents = data.maxAgents || 12;
  S.workspace = data.workspace || null;
  S.health = data.health || {};
  S.events = (data.project?.events || []).slice();
  S.runtime = data.project?.runtime || {};
  S.drafts = {};
  S.unread = {};
  S.inputDrafts = {};
  S.filter = '';
  const s = $('#memberSearch'); if (s) s.value = '';
  const ids = (S.project?.agents || []).map((a) => a.id);
  const saved = localStorage.getItem('deck.conv.' + S.pid);
  S.active = saved && (saved === 'group' || ids.includes(saved)) ? saved : (ids[0] || 'group');
  localStorage.setItem('deck.conv.' + S.pid, S.active);
  S.loaded = true;
  renderAll();
  refreshQuickConnect();
}

function renderAll() {
  if (!S.project) return;
  renderRail();
  renderSidebarHead();
  renderConvList();
  buildChatHeader();
  renderChat({ stickBottom: true });
  renderComposerMeta();
  renderSideFoot();
  renderDrawerContent();
}

/* ───────────── 项目窄栏 / 列表头 / 脚注 ───────────── */
function renderRail() {
  $('#railProjects').innerHTML = S.projects.map((p) => `
    <div class="rail-item ${p.id === S.pid ? 'active' : ''}" data-pid="${p.id}" title="${esc(p.name)} · ${p.agentCount} 位成员">
      <span>${esc(p.emoji || '📁')}</span>
    </div>`).join('') + `
    <div class="rail-item rail-add" data-act="new-project" title="新建项目">＋</div>`;
}

function renderSidebarHead() {
  const p = S.project; if (!p) return;
  $('#projName').textContent = p.name;
  const running = p.agents.filter((a) => S.runtime[a.id]?.status === 'running').length;
  const queued = p.agents.filter((a) => S.runtime[a.id]?.status === 'queued').length;
  $('#projMeta').textContent = `${p.agents.length} 位成员` + (running ? ` · ${running} 个生成中` : queued ? ` · ${queued} 个排队` : ' · 空闲');
}

function renderSideFoot() {
  const p = S.project; if (!p) return;
  const auto = p.settings?.autoRoute !== false;
  const list = Object.values(S.adapters);
  const okCount = list.filter((a) => a.ok).length;
  $('#sideFoot').innerHTML = `<span class="sf-dot ${auto ? '' : 'off'}"></span><span>自动转交 <b>${auto ? '已开启' : '已暂停'}</b></span><span style="opacity:.45">·</span><span>适配器 <b>${okCount}/${list.length}</b></span>`;
}

/* ───────────── 会话列表 ───────────── */
function relatesTo(e, aid) {
  switch (e.type) {
    case 'user_message': return e.to === aid;
    case 'agent_message':
    case 'agent_error': return e.agentId === aid;
    case 'notify': return e.to === aid;
    case 'system': return e.scope === aid;
    default: return false;
  }
}

/** 成员连通状态：{ state: ok | warn | bad | error | unknown, label, detail } */
function connInfoOf(a) {
  const h = S.health && S.health[a.id];
  if (h && h.state) return h;
  const ad = S.adapters[a.adapter] || {};
  if (ad.needsBin && !ad.ok) return { state: 'bad', label: '未安装', detail: '' };
  const au = ad.auth || {};
  if (au.state && au.state !== 'ok') return { state: au.state, label: au.label || '未就绪', detail: au.detail || '' };
  return { state: 'ok', label: '已连通', detail: au.detail || '' };
}

function agentStatusClass(a) {
  const st = S.runtime[a.id]?.status;
  if (st === 'running') return 'running';
  if (st === 'queued') return 'queued';
  const h = connInfoOf(a);
  if (h.state === 'warn') return 'warn';
  if (h.state === 'bad' || h.state === 'error') return 'bad';
  if (h.state === 'ok') return 'ok';
  return 'idle';
}

function groupAvatarHtml(agents, cls = 'lg') {
  const top = (agents || []).slice(0, 4);
  if (!top.length) return `<div class="avatar ${cls}" style="--accent:#07c160">👥</div>`;
  if (top.length === 1) return `<div class="avatar ${cls}" style="--accent:${accentOf(top[0])}">${esc(top[0].emoji)}</div>`;
  return `<div class="avatar ${cls} group">${top.map((a) => `<span>${esc(a.emoji)}</span>`).join('')}</div>`;
}

const isNoise = (e) => e.type === 'system' && /^忽略重复转交/.test(e.text || '');

function previewOf(e, isGroup) {
  switch (e.type) {
    case 'user_message': return { text: `你：${clip(e.text, 40)}`, cls: '' };
    case 'notify': {
      if (isGroup) {
        const from = e.from === 'user' ? '你' : nameOf(e.from);
        return { text: `${from} → ${nameOf(e.to)}：${clip(e.text, 34)}`, cls: '' };
      }
      return { text: e.from === 'user' ? `你 @提及：${clip(e.text, 40)}` : `${nameOf(e.from)} 转交：${clip(e.text, 40)}`, cls: '' };
    }
    case 'agent_message': return { text: clip(e.text, 40), cls: '' };
    case 'agent_error': return { text: `⚠ 运行失败：${clip(e.message, 36)}`, cls: 'warn' };
    case 'system': return { text: clip(e.text, 40), cls: e.tone === 'warn' ? 'warn' : '' };
    default: return null;
  }
}

function convState(id) {
  const agents = S.project.agents;
  const unread = S.unread[id] || 0;
  if (id === 'group') {
    const running = agents.filter((a) => S.runtime[a.id]?.status === 'running');
    if (running.length) return { preview: `${running.map((a) => a.name).join('、')} 正在生成…`, cls: 'typing', ts: Date.now(), unread };
    const evs = S.events;
    let e = null;
    for (let i = evs.length - 1; i >= 0; i--) { if (!isNoise(evs[i])) { e = evs[i]; break; } }
    if (!e) return { preview: agents.length ? '还没有消息，在下方发第一条群消息' : '还没有成员，点「＋」添加 Agent', cls: '', ts: 0, unread };
    const p = previewOf(e, true);
    return { preview: p ? p.text : '', cls: p ? p.cls : '', ts: e.ts, unread };
  }
  const a = agentOf(id);
  if (!a) return { preview: '', cls: '', ts: 0, unread };
  if (S.runtime[a.id]?.status === 'running') return { preview: '正在生成…', cls: 'typing', ts: Date.now(), unread };
  const evs = S.events.filter((e) => relatesTo(e, a.id) && !isNoise(e));
  if (!evs.length) return { preview: '还没有对话，发条指令试试', cls: '', ts: 0, unread };
  const e = evs[evs.length - 1];
  const p = previewOf(e, false);
  return { preview: p ? p.text : '', cls: p ? p.cls : '', ts: e.ts, unread };
}

function renderConvList() {
  const p = S.project; if (!p) return;
  const agents = p.agents;
  const q = S.filter.trim().toLowerCase();
  const parts = [];

  // 群聊：协作大厅
  const gs = convState('group');
  parts.push(`
    <div class="conv-item ${S.active === 'group' ? 'active' : ''}" data-conv="group" style="--accent:var(--brand)" title="协作大厅：汇总全部成员的发言、转交与护栏提示">
      <div class="conv-av">${groupAvatarHtml(agents, 'lg')}</div>
      <div class="conv-main">
        <div class="conv-top"><span class="conv-name">协作大厅</span><span class="conv-time">${gs.ts ? fmtTime(gs.ts) : ''}</span></div>
        <div class="conv-bottom"><span class="conv-prev ${gs.cls}">${esc(gs.preview)}</span>${gs.unread ? `<span class="conv-badge">${gs.unread > 99 ? '99+' : gs.unread}</span>` : ''}</div>
      </div>
    </div>`);

  // 成员
  const members = agents.filter((a) => !q || a.id.includes(q) || a.name.toLowerCase().includes(q) || (a.role || '').toLowerCase().includes(q));
  if (!members.length) {
    parts.push(`<div class="conv-empty">${agents.length ? `没有匹配「${esc(S.filter)}」的成员` : '还没有成员，点右上角「＋」添加一个 Agent'}</div>`);
  }
  for (const a of members) {
    const cs = convState(a.id);
    const st = agentStatusClass(a);
    const h = connInfoOf(a);
    parts.push(`
      <div class="conv-item ${S.active === a.id ? 'active' : ''}" data-conv="${a.id}" style="--accent:${accentOf(a)}" title="@${a.id} · ${esc(a.role || '团队成员')}">
        <div class="conv-av"><div class="avatar" style="--accent:${accentOf(a)}">${esc(a.emoji)}</div><span class="status-dot ${st}"></span></div>
        <div class="conv-main">
          <div class="conv-top"><span class="conv-name">${esc(a.name)}</span><span class="conn-tag ${esc(h.state)}" title="连通状态：${esc(h.label)}${h.detail ? ' · ' + esc(h.detail) : ''}">${esc(h.label)}</span><span class="conv-time">${cs.ts ? fmtTime(cs.ts) : ''}</span></div>
          <div class="conv-bottom"><span class="conv-prev ${cs.cls}">${esc(cs.preview)}</span>${cs.unread ? `<span class="conv-badge">${cs.unread > 99 ? '99+' : cs.unread}</span>` : ''}</div>
        </div>
      </div>`);
  }
  $('#convList').innerHTML = parts.join('');
}

/* ───────────── 聊天头部 ───────────── */
function buildChatHeader() {
  const head = $('#chatHead');
  const p = S.project; if (!p) return;
  if (S.active === 'group') {
    head.innerHTML = `
      <div class="ch-left">
        ${groupAvatarHtml(p.agents, 'lg')}
        <div class="ch-info">
          <div class="ch-name"><b>协作大厅</b><span class="handle">全员 ${p.agents.length} 人</span></div>
          <div class="ch-sub"><span>全部成员的发言、转交与护栏提示都汇总在这里</span></div>
        </div>
      </div>
      <div class="ch-right">
        <div class="auto-mini" title="自动转交总开关：关闭后 Agent 回复里的 @ 不再自动投递">
          <span>自动转交</span>
          <label class="switch"><input type="checkbox" id="swAutoTop" ${p.settings?.autoRoute !== false ? 'checked' : ''}><i></i></label>
        </div>
        <span class="hdiv"></span>
        <button class="hbtn" data-act="open-bus" title="协作总线与调度设置">☰</button>
      </div>`;
  } else {
    const a = agentOf(S.active);
    if (!a) { S.active = p.agents[0]?.id || 'group'; return buildChatHeader(); }
    const accent = accentOf(a);
    head.innerHTML = `
      <div class="ch-left">
        <div class="avatar lg" style="--accent:${accent}">${esc(a.emoji)}</div>
        <div class="ch-info">
          <div class="ch-name"><b>${esc(a.name)}</b><span class="handle">@${a.id}</span><span class="adapter-chip ${a.adapter}">${esc(ADAPTER_LABEL[a.adapter] || a.adapter)}</span></div>
          <div class="ch-sub"><span class="status-pill" data-role="status"><i></i>空闲</span><span class="ch-role" title="${esc(a.duty || a.role || '')}">${esc(a.role || '团队成员')}</span></div>
        </div>
      </div>
      <div class="ch-right">
        <div class="model-box" title="切换该 Agent 的模型（下一条指令生效，可下拉或手填）">
          <span class="model-label">模型</span>
          <input class="model-input" data-role="model" list="dl-${a.id}" value="${esc(a.model)}" placeholder="默认模型" spellcheck="false" autocomplete="off" />
          <datalist id="dl-${a.id}"></datalist>
        </div>
        <button class="hbtn" data-act="reset" title="重置会话：清空上下文，下一条指令开启新会话">↺</button>
        <button class="hbtn stop-d" data-act="stop" title="停止当前运行并清空排队" disabled>■</button>
        <button class="hbtn" data-act="remove" title="移出项目">✕</button>
        <span class="hdiv"></span>
        <button class="hbtn" data-act="open-bus" title="协作总线与调度设置">☰</button>
      </div>`;
    patchHeader();
  }
  syncAutoControls();
}

function patchHeader() {
  if (S.active === 'group') return;
  const a = agentOf(S.active); if (!a) return;
  const head = $('#chatHead');
  const statusEl = head.querySelector('[data-role=status]'); if (!statusEl) return;
  const rt = S.runtime[a.id] || { status: 'idle' };
  const h = connInfoOf(a);
  let cls = ''; let label = '空闲';
  if (rt.status === 'running') { cls = 'running'; label = '生成中…'; }
  else if (rt.status === 'queued') { cls = 'queued'; label = `排队 ${rt.queued || 1}`; }
  else if (h.state === 'ok') { cls = 'ok'; label = h.label || '已连通'; }
  else if (h.state === 'warn' || h.state === 'unknown') { cls = 'warn'; label = h.label || '需处理'; }
  else if (h.state === 'bad' || h.state === 'error') { cls = 'bad'; label = h.label || '未就绪'; }
  statusEl.className = `status-pill ${cls}`;
  statusEl.title = h.detail || '';
  statusEl.innerHTML = `<i></i>${esc(label)}`;
  const stopBtn = head.querySelector('[data-act=stop]');
  if (stopBtn) stopBtn.disabled = !(rt.status === 'running' || rt.status === 'queued');
  const modelInput = head.querySelector('[data-role=model]');
  if (modelInput) {
    if (document.activeElement !== modelInput) modelInput.value = a.model || '';
    const dl = head.querySelector(`#dl-${a.id}`);
    if (dl) {
      const models = [...new Set([...(S.catalog[a.adapter] || []), ...(a.model ? [a.model] : [])])];
      dl.innerHTML = models.map((m) => `<option value="${esc(m)}"></option>`).join('');
    }
  }
}

/* ───────────── 消息渲染 ───────────── */
function maybeSep(ts, lastTs) {
  if (!lastTs || ts - lastTs > 5 * 60 * 1000) return `<div class="time-sep">${fmtSep(ts)}</div>`;
  return '';
}

function userBubbleHtml(e, targets, mentions, isMemberChat) {
  const chips = [];
  if (!isMemberChat) {
    const names = targets.map((t) => nameOf(t)).join('、');
    chips.push(`<span class="chip mention">发给 ${esc(names)}</span>`);
  }
  const extra = (mentions || []).filter((m) => !targets.includes(m));
  for (const m of extra) chips.push(`<span class="chip mention">已通知 @${esc(m)}</span>`);
  return `<div class="row out">
    <div class="row-av"><div class="avatar me">🙋</div></div>
    <div class="bubble-wrap">
      <div class="bubble out"><div class="md">${md(e.text)}</div></div>
      ${chips.length ? `<div class="msg-foot">${chips.join('')}</div>` : ''}
    </div>
  </div>`;
}

function notifyBubbleHtml(e) {
  const fromAcc = e.from === 'user' ? 'var(--brand)' : accentOf(e.from);
  const who = e.from === 'user' ? '你' : nameOf(e.from);
  const whoEmoji = e.from === 'user' ? '🙋' : emojiOf(e.from);
  const tag = e.via === 'mention' ? '@ 提及' : (e.hop > 1 ? `转交 · 第 ${e.hop} 层` : '转交');
  return `<div class="row in">
    <div class="row-av"><div class="avatar" style="--accent:${fromAcc}">${esc(whoEmoji)}</div></div>
    <div class="bubble-wrap">
      <div class="bubble-name" style="--relay:${fromAcc};color:${fromAcc}">${esc(who)} <span class="tag-relay">${esc(tag)}</span></div>
      <div class="bubble in relay" style="--relay:${fromAcc}"><div class="md">${md(e.text)}</div></div>
    </div>
  </div>`;
}

function relayChipHtml(e) {
  const fromAcc = e.from === 'user' ? '#07c160' : accentOf(e.from);
  const toAcc = accentOf(e.to);
  const fromWho = e.from === 'user' ? '你' : nameOf(e.from);
  const fromEmoji = e.from === 'user' ? '🙋' : emojiOf(e.from);
  const tag = e.via === 'mention' ? '@ 提及' : (e.hop > 1 ? `转交 · 第${e.hop}层` : '转交');
  const snip = clip(e.text, 34);
  return `<div class="relay-line"><div class="relay-chip" data-act="open-conv" data-conv="${e.to}" title="打开与 ${esc(nameOf(e.to))} 的对话">
    <span class="rc-av" style="--accent:${fromAcc}">${esc(fromEmoji)}</span><b style="color:${fromAcc}">${esc(fromWho)}</b>
    <span class="rc-arrow">→</span>
    <span class="rc-av" style="--accent:${toAcc}">${esc(emojiOf(e.to))}</span><b style="color:${toAcc}">${esc(nameOf(e.to))}</b>
    <span class="rc-tag">${esc(tag)}</span><span class="rc-text">${esc(snip)}</span>
  </div></div>`;
}

function agentBubbleHtml(e, a, showName) {
  const accent = accentOf(a);
  const chips = (e.notified || []).map((t) => `<span class="chip handoff" data-act="open-conv" data-conv="${t}" title="打开与 ${esc(nameOf(t))} 的对话">↗ 已转交 @${esc(t)}</span>`).join('');
  const dur = e.durationMs ? `${(e.durationMs / 1000).toFixed(1)}s` : '';
  const tok = e.usage?.output_tokens ? `${e.usage.output_tokens} tok` : '';
  const meta = (showName ? [dur, tok] : [e.model ? `<span style="font-family:var(--font-mono)">${esc(e.model)}</span>` : '', dur, tok]).filter(Boolean);
  return `<div class="row in">
    <div class="row-av"><div class="avatar" style="--accent:${accent}">${esc(a.emoji)}</div></div>
    <div class="bubble-wrap">
      ${showName ? `<div class="bubble-name" style="color:${accent}">${esc(a.name)} ${e.model ? `<span class="mini-model">${esc(e.model)}</span>` : ''}</div>` : ''}
      <div class="bubble in"><div class="md">${md(e.text)}</div></div>
      ${chips ? `<div class="msg-foot">${chips}</div>` : ''}
      ${meta.length ? `<div class="msg-meta">${meta.join('<span class="meta-dot">·</span>')}</div>` : ''}
    </div>
  </div>`;
}

function errorBubbleHtml(e, a, showName) {
  const accent = a ? accentOf(a) : '#e5484d';
  const name = a ? a.name : `@${e.agentId}`;
  return `<div class="row in">
    <div class="row-av"><div class="avatar" style="--accent:${accent}">${esc(a ? a.emoji : '⚠️')}</div></div>
    <div class="bubble-wrap">
      ${showName ? `<div class="bubble-name" style="color:${accent}">${esc(name)}</div>` : ''}
      <div class="bubble error">
        <div class="err-title">⚠ 运行失败${e.model ? ` · ${esc(e.model)}` : ''}</div>
        <div class="err-body">${esc(e.message)}</div>
      </div>
    </div>
  </div>`;
}

function sysLineHtml(e) {
  return `<div class="sys-line ${e.tone || ''}">${esc(e.text)}</div>`;
}

function draftBubbleInner(a, showName) {
  const d = S.drafts[a.id];
  const accent = accentOf(a);
  const tools = d?.tools || [];
  const act = d?.activity || '';
  const nameRow = showName ? `<div class="bubble-name" style="color:${accent}">${esc(a.name)}</div>` : '';
  const body = (d && d.text)
    ? `<div class="md">${md(d.text)}<span class="caret"></span></div>`
    : `<div class="typing"><i></i><i></i><i></i></div>`;
  const bits = [];
  if (act) bits.push(`<span>${esc(act)}</span>`);
  if (d && d.text) bits.push(`<span class="eq"><i></i><i></i><i></i><i></i></span>`);
  for (const t of tools.slice(-2)) bits.push(`<span class="tool-chip">🔧 ${esc(t)}</span>`);
  if (!bits.length) bits.push('<span>正在思考…</span>');
  return `${nameRow}<div class="bubble in draft" style="--accent:${accent}">${body}<div class="draft-meta">${bits.join('')}</div></div>`;
}

function draftBubblesFor(agents, showName) {
  return agents.map((a) => `<div class="row in" data-draft="${a.id}">
    <div class="row-av"><div class="avatar" style="--accent:${accentOf(a)}">${esc(a.emoji)}</div></div>
    <div class="bubble-wrap">${draftBubbleInner(a, showName)}</div>
  </div>`).join('');
}

function isNearBottom() {
  const body = $('#chatBody');
  return body.scrollHeight - body.scrollTop - body.clientHeight < 90;
}

function memberEventHtml(e, a) {
  switch (e.type) {
    case 'user_message': return userBubbleHtml(e, [a.id], e.mentions || [], true);
    case 'notify': return notifyBubbleHtml(e);
    case 'agent_message': return agentBubbleHtml(e, a, false);
    case 'agent_error': return errorBubbleHtml(e, a, false);
    case 'system': return sysLineHtml(e);
    default: return '';
  }
}

/** 聊天区顶部的连通提示条（未安装 / 需登录 / 上次调用失败） */
function connBannerHtml(a) {
  const h = connInfoOf(a);
  if (!h || h.state === 'ok') return '';
  const wbBtn = a.adapter === 'workbuddy' && (h.state === 'warn' || h.state === 'error')
    ? '<button class="btn primary sm" data-act="wb-login">去登录 WorkBuddy CLI</button>' : '';
  const retry = (h.state === 'error' || h.state === 'warn') ? '<button class="btn ghost sm" data-act="recheck-health">重新检测</button>' : '';
  return `<div class="conn-alert ${esc(h.state)} chat-banner"><b>连通提示 · ${esc(h.label)}</b> · ${esc(h.detail || '')}${wbBtn}${retry}</div>`;
}

function groupConnBannerHtml() {
  const items = (S.project?.agents || []).map((a) => ({ a, h: connInfoOf(a) })).filter((x) => x.h.state !== 'ok');
  if (!items.length) return '';
  return `<div class="conn-alert warn chat-banner"><b>连通提示</b> · ${items.map((x) => `@${x.a.id} ${x.h.label}`).join('、')}（点左侧对应成员查看原因与处理入口）</div>`;
}

function memberWelcomeHtml(a) {
  const h = connInfoOf(a);
  const unavailable = h.state === 'bad';
  const attention = h.state === 'warn' || h.state === 'error';
  return `<div class="welcome">
    <div class="avatar xl" style="--accent:${accentOf(a)}">${esc(a.emoji)}</div>
    <h3>${unavailable ? `${esc(ADAPTER_LABEL[a.adapter] || a.adapter)} 还没就绪` : attention ? `${esc(a.name)} 需要先处理一下` : `和 ${esc(a.name)} 聊聊`}</h3>
    <p>${unavailable || attention
      ? '先按上方提示处理连通问题，然后在下方输入框直接下指令；回复会实时流式出现在这里，需要队友接力时用独立一行的 <code>@队友id</code> 自动转交。'
      : `在下方输入框直接下指令，回复会实时流式出现在这里；需要队友接力时，${esc(a.name)} 会在回复里用独立一行的 <code>@队友id</code> 自动转交。`}</p>
    ${a.duty ? `<div class="welcome-duty"><b>负责范围</b><span>${esc(a.duty)}</span></div>` : ''}
    <div class="tips"><span>连接状态：${esc(h.label)}</span><span>Enter 发送</span><span>Shift+Enter 换行</span><span>右上角可切换模型</span>${a.adapter === 'mock' ? '<span>演示 Adapter · 不耗额度</span>' : ''}</div>
  </div>`;
}

function groupWelcomeHtml() {
  const agents = S.project.agents;
  if (!agents.length) {
    return `<div class="welcome">
      <div class="avatar xl" style="--accent:#07c160">👥</div>
      <h3>项目里还没有成员</h3>
      <p>添加一个 Agent（Codex / Claude / 通用 CLI / 演示模拟）后，就能在左侧和它单聊；它与其他 Agent 的转交也会实时汇总到这里。</p>
      <div class="tips"><span data-act="add-agent" style="cursor:pointer;border-color:var(--brand);color:var(--brand-deep)">＋ 添加第一个 Agent</span></div>
    </div>`;
  }
  return `<div class="welcome">
    ${groupAvatarHtml(agents, 'xl')}
    <h3>协作大厅</h3>
    <p>这里是项目全员的时间线：每个人的发言、Agent 之间的转交、护栏拦截都会汇总到这里。<br>在下方发消息会把指令<b>广播给全部成员</b>；点左侧成员可与它单聊。</p>
    <div class="tips"><span>点成员单聊</span><span>点转交气泡可跳到对方</span><span>下方是群发</span></div>
  </div>`;
}

function memberFeedHtml(a) {
  const evs = S.events.filter((e) => relatesTo(e, a.id));
  let html = connBannerHtml(a);
  let lastTs = 0;
  const running = S.runtime[a.id]?.status === 'running';
  if (!evs.length && !running && !S.drafts[a.id]) html += memberWelcomeHtml(a);
  for (const e of evs) {
    html += maybeSep(e.ts, lastTs);
    lastTs = e.ts;
    html += memberEventHtml(e, a);
  }
  if (running || S.drafts[a.id]) html += draftBubblesFor([a], false);
  return html;
}

function groupFeedHtml() {
  const agents = S.project.agents;
  let html = groupConnBannerHtml();
  let lastTs = 0;
  const evs = S.events;
  if (!evs.length) html += groupWelcomeHtml();
  for (let i = 0; i < evs.length; i++) {
    const e = evs[i];
    if (e.type === 'user_message') {
      const targets = [e.to];
      let j = i + 1;
      while (j < evs.length && evs[j].type === 'user_message' && evs[j].text === e.text && Math.abs(evs[j].ts - e.ts) < 1500 && !targets.includes(evs[j].to)) {
        targets.push(evs[j].to); j++;
      }
      html += maybeSep(e.ts, lastTs); lastTs = e.ts;
      html += userBubbleHtml(e, targets, e.mentions || [], false);
      i = j - 1;
      continue;
    }
    if (e.type === 'notify') {
      html += maybeSep(e.ts, lastTs); lastTs = e.ts;
      html += relayChipHtml(e);
      continue;
    }
    if (e.type === 'agent_message') {
      const a = agentOf(e.agentId); if (!a) continue;
      html += maybeSep(e.ts, lastTs); lastTs = e.ts;
      html += agentBubbleHtml(e, a, true);
      continue;
    }
    if (e.type === 'agent_error') {
      const a = agentOf(e.agentId);
      html += maybeSep(e.ts, lastTs); lastTs = e.ts;
      html += errorBubbleHtml(e, a, true);
      continue;
    }
    if (e.type === 'system') {
      html += maybeSep(e.ts, lastTs); lastTs = e.ts;
      html += sysLineHtml(e);
    }
  }
  const runners = agents.filter((a) => S.runtime[a.id]?.status === 'running' || S.drafts[a.id]);
  if (runners.length) html += draftBubblesFor(runners, true);
  return html;
}

function renderChat(opts = {}) {
  if (!S.project) return;
  const body = $('#chatBody');
  const inner = $('#chatInner');
  const stick = opts.stickBottom || isNearBottom();
  if (S.active === 'group') {
    inner.innerHTML = groupFeedHtml();
  } else {
    const a = agentOf(S.active);
    inner.innerHTML = a ? memberFeedHtml(a) : '';
  }
  if (stick) requestAnimationFrame(() => { body.scrollTop = body.scrollHeight; });
}

function updateDraftDom(aid) {
  if (!(S.active === 'group' || S.active === aid)) return;
  const a = agentOf(aid); if (!a) return;
  const body = $('#chatBody');
  const slot = $(`[data-draft="${aid}"]`, $('#chatInner'));
  if (!slot) { renderChat(); return; }
  const near = isNearBottom();
  const wrap = slot.querySelector('.bubble-wrap');
  if (wrap) wrap.innerHTML = draftBubbleInner(a, S.active === 'group');
  if (near) body.scrollTop = body.scrollHeight;
}

/* ───────────── 输入区 ───────────── */
function autoGrowInput() {
  const ta = $('#chatInput');
  ta.style.height = 'auto';
  ta.style.height = Math.min(170, Math.max(66, ta.scrollHeight)) + 'px';
}

function updateSendState() {
  const ta = $('#chatInput');
  $('#btnSend').disabled = !ta.value.trim();
}

function renderComposerMeta() {
  const ta = $('#chatInput');
  const hint = $('#composerHint');
  if (!S.project) return;
  if (S.active === 'group') {
    const n = S.project.agents.length;
    ta.placeholder = n ? '输入指令，将广播给全部成员…' : '项目里还没有成员，点左侧「＋」添加 Agent';
    hint.innerHTML = `群发：同一条指令将同时发给全部 <b>${n}</b> 位成员`;
  } else {
    const a = agentOf(S.active);
    ta.placeholder = a ? `给「${a.name}」发消息…` : '选择一位成员开始对话';
    hint.innerHTML = `正文写 <code>@队友</code> 可同时通知对方；只有独立成行的 @ 才会触发自动转交`;
    if (a && S.adapters[a.adapter]) {
      const ad = S.adapters[a.adapter];
      const h = connInfoOf(a);
      const stateTxt = h.state === 'ok' ? '' : `（${h.label}）`;
      hint.innerHTML += ` · <span style="opacity:.75" title="${esc(h.detail || '')}">直连：${esc(ad.label || a.adapter)}${esc(stateTxt)} · <b class="hint-conn ${esc(h.state)}">${esc(h.label)}</b></span>`;
    }
  }
  ta.value = S.inputDrafts[S.active] || '';
  autoGrowInput();
  updateSendState();
}

async function sendChat() {
  const ta = $('#chatInput');
  const text = ta.value.trim();
  if (!text || !S.project) return;
  const agents = S.project.agents;
  let targets;
  if (S.active === 'group') {
    targets = agents.map((a) => a.id);
    if (!targets.length) { toast('当前项目还没有成员，先添加一个 Agent', 'warn'); return; }
  } else {
    if (!agentOf(S.active)) return;
    targets = [S.active];
  }
  try {
    await api('/api/send', { pid: S.pid, to: targets, text });
    ta.value = '';
    S.inputDrafts[S.active] = '';
    autoGrowInput();
    updateSendState();
  } catch (e) {
    toast(e.message, 'err');
    updateSendState();
  }
}

function openConv(id) {
  if (id !== 'group' && !agentOf(id)) return;
  const ta = $('#chatInput');
  if (S.active === id) {
    if (S.unread[id]) { S.unread[id] = 0; renderConvList(); }
    return;
  }
  if (ta) S.inputDrafts[S.active] = ta.value;
  S.active = id;
  S.unread[id] = 0;
  localStorage.setItem('deck.conv.' + S.pid, id);
  buildChatHeader();
  renderConvList();
  renderComposerMeta();
  renderChat({ stickBottom: true });
  if (ta) { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }
}

/* ───────────── SSE 事件 ───────────── */
function setLive(ok) {
  // 侧栏没有单独的在线胶囊：用脚注的适配器状态 + 页面标题提示；断线时弹出轻提示
  document.title = ok ? 'Agent Deck · 多 Agent 调度台' : 'Agent Deck · 连接已断开…';
  if (!ok && S.loaded) {
    if (!S._offToastAt || Date.now() - S._offToastAt > 15000) {
      S._offToastAt = Date.now();
      toast('与本地服务的连接断开，正在重连…', 'warn', 3200);
    }
  }
}

function ensureDraft(aid, runId) {
  let d = S.drafts[aid];
  if (!d || (runId && d.runId !== runId)) {
    d = { runId: runId || '', text: '', tools: [], activity: '' };
    S.drafts[aid] = d;
  }
  return d;
}

function onBusEvent(ev) {
  if (!ev || !ev.type) return;
  if (ev.type === 'hello') return;
  if (ev.type === 'projects_changed') { loadState(S.pid).catch(() => {}); return; }
  if (ev.pid && ev.pid !== S.pid) return;

  switch (ev.type) {
    case 'settings':
      if (S.project) { S.project.settings = ev.settings; syncAutoControls(); renderSideFoot(); buildChatHeaderIfGroup(); }
      return;
    case 'project_updated':
      if (S.project) {
        if (ev.project?.settings) S.project.settings = ev.project.settings;
        let wsChanged = false;
        for (const k of ['name', 'cwd', 'brief']) {
          if (ev.project?.[k] !== undefined && ev.project[k] !== S.project[k]) {
            S.project[k] = ev.project[k];
            if (k === 'name' || k === 'cwd') wsChanged = true;
          }
        }
        renderSidebarHead(); syncAutoControls(); renderSideFoot();
        if (wsChanged) refreshWorkspaceInfo();
      }
      return;
    case 'runtime':
      S.runtime = ev.runtime || {};
      renderConvList(); patchHeader(); if (S.active === 'group') renderChat(); else renderChat();
      renderStats(); renderSidebarHead();
      return;
    case 'agent_status': {
      const prev = S.runtime[ev.agentId]?.status;
      S.runtime[ev.agentId] = { status: ev.status, queued: ev.queued || 0 };
      if (ev.status === 'idle') delete S.drafts[ev.agentId];
      if (ev.status === 'running' && S.drafts[ev.agentId] && S.drafts[ev.agentId].runId && ev.runId && S.drafts[ev.agentId].runId !== ev.runId) delete S.drafts[ev.agentId];
      renderConvList(); renderSidebarHead(); renderStats(); renderSideFoot();
      if (S.active === ev.agentId || S.active === 'group') { patchHeader(); renderChat(); }
      if (prev === 'running' && ev.status !== 'running') patchHeader();
      if (ev.status === 'idle') setTimeout(refreshHealth, 350);
      return;
    }
    case 'agent_delta': {
      const d = ensureDraft(ev.agentId, ev.runId);
      d.text += ev.delta;
      updateDraftDom(ev.agentId);
      return;
    }
    case 'agent_activity': {
      const d = ensureDraft(ev.agentId, ev.runId);
      if (ev.activity) d.activity = ev.activity;
      if (ev.label && !d.tools.includes(ev.label)) { d.tools.push(ev.label); if (d.tools.length > 6) d.tools.shift(); d.activity = ''; }
      updateDraftDom(ev.agentId);
      return;
    }
    case 'session':
      return;
    default:
      break;
  }

  // ── 持久化事件 ──
  if (!ev.id) return;
  S.events.push(ev);
  if (S.events.length > 900) S.events.shift();

  switch (ev.type) {
    case 'user_message': {
      renderConvList(); renderStats(); renderSidebarHead();
      if (S.active === 'group' || S.active === ev.to) renderChat({ stickBottom: true });
      break;
    }
    case 'notify': {
      if (ev.from !== 'user') {
        if (S.active !== ev.to) S.unread[ev.to] = (S.unread[ev.to] || 0) + 1;
        if (S.active !== 'group') S.unread.group = (S.unread.group || 0) + 1;
      }
      renderConvList(); renderStats(); renderBus(); renderSidebarHead();
      if (S.active === 'group' || S.active === ev.to) renderChat();
      if (ev.from !== 'user' && ev.via === 'handoff' && S.active !== 'group' && S.active !== ev.to) {
        toast(`✈ ${nameOf(ev.from)} → ${nameOf(ev.to)}：${clip(ev.text, 24)}`);
      }
      break;
    }
    case 'agent_message':
    case 'agent_error': {
      delete S.drafts[ev.agentId];
      if (S.active !== ev.agentId) S.unread[ev.agentId] = (S.unread[ev.agentId] || 0) + 1;
      if (S.active !== 'group') S.unread.group = (S.unread.group || 0) + 1;
      if (ev.type === 'agent_error') toast(`@${ev.agentId} 运行失败：${clip(ev.message, 56)}`, 'err', 4200);
      renderConvList(); renderStats(); renderSidebarHead();
      if (S.active === 'group' || S.active === ev.agentId) { renderChat(); patchHeader(); }
      setTimeout(refreshHealth, 350);
      break;
    }
    case 'system': {
      if (ev.tone === 'warn' && !isNoise(ev)) {
        toast(ev.text, 'warn', 3800);
        if (ev.scope && S.active !== ev.scope) S.unread[ev.scope] = (S.unread[ev.scope] || 0) + 1;
        if (S.active !== 'group') S.unread.group = (S.unread.group || 0) + 1;
      }
      renderConvList(); renderStats(); renderBus(); renderSidebarHead();
      if (S.active === 'group' || S.active === ev.scope) { renderChat(); patchHeader(); }
      break;
    }
    default:
      break;
  }
}

function connectSSE() {
  let es;
  try { es = new EventSource('/api/stream'); } catch { setLive(false); return; }
  let openedOnce = false;
  es.onopen = () => {
    setLive(true);
    if (openedOnce && S.loaded) loadState(S.pid).catch(() => {});
    openedOnce = true;
  };
  es.onerror = () => setLive(false);
  es.onmessage = (m) => {
    try { onBusEvent(JSON.parse(m.data)); } catch (err) { console.warn('SSE parse', err); }
  };
}

function buildChatHeaderIfGroup() {
  if (S.active === 'group') buildChatHeader();
}

/* ───────────── 抽屉 / 协作总线 ───────────── */
function openDrawer() {
  $('#drawerMask').hidden = false;
  $('#drawer').hidden = false;
  renderDrawerContent();
}
function closeDrawer() {
  $('#drawerMask').hidden = true;
  $('#drawer').hidden = true;
}

function renderDrawerContent() {
  renderStats();
  syncAutoControls();
  renderBus();
  renderAdapterList();
  renderInterop();
}

function syncAutoControls() {
  const auto = S.project?.settings?.autoRoute !== false;
  const a = $('#swAuto'); if (a) a.checked = auto;
  const b = $('#swAutoTop'); if (b) b.checked = auto;
  const d = $('#inDepth'); if (d && document.activeElement !== d) d.value = S.guides.maxDepth;
  const r = $('#inRate'); if (r && document.activeElement !== r) r.value = S.guides.maxAutoPerMin;
}

function renderStats() {
  const evs = S.events;
  const directs = evs.filter((e) => e.type === 'user_message').length;
  const handoffs = evs.filter((e) => e.type === 'notify' && e.from !== 'user').length;
  const agents = S.project?.agents || [];
  const running = agents.filter((a) => S.runtime[a.id]?.status === 'running').length;
  const queued = agents.filter((a) => S.runtime[a.id]?.status === 'queued').length;
  const box = $('#busStats'); if (!box) return;
  box.innerHTML = `
    <div class="stat"><b>${directs}</b><span>指令</span></div>
    <div class="stat ${handoffs ? 'hot' : ''}"><b>${handoffs}</b><span>自动转交</span></div>
    <div class="stat ${running ? 'warn' : ''}"><b>${running}</b><span>运行中${queued ? ` · 排队 ${queued}` : ''}</span></div>`;
}

function renderBus() {
  const feed = $('#busFeed'); if (!feed) return;
  const items = S.events.filter((e) => e.type === 'notify' || (e.type === 'system' && !e.scope)).slice(-60).reverse();
  const notifCount = S.events.filter((e) => e.type === 'notify').length;
  const cnt = $('#busCount'); if (cnt) cnt.textContent = `${notifCount} 次投递`;
  if (!items.length) {
    feed.innerHTML = `<div class="bus-empty">暂无转交。<br>当 Agent 回复里出现独立一行的 <code>@队友id</code>，或你在消息里 @ 了某位队友，这里会实时出现一条投递记录。</div>`;
    return;
  }
  feed.innerHTML = items.map((e) => {
    if (e.type === 'system') {
      return `<div class="bus-item guard">
        <div class="bi-top"><span class="bi-hop guard">护栏</span><span class="bi-time">${fmtTime(e.ts)}</span></div>
        <div class="bi-text">${esc(e.text)}</div>
      </div>`;
    }
    const fromA = e.from === 'user' ? '#07c160' : accentOf(e.from);
    const toA = accentOf(e.to);
    return `<div class="bus-item" data-act="open-conv" data-conv="${e.to}" style="--accent:${toA}">
      <div class="bi-top">
        <span class="bi-from" style="color:${fromA}"><span class="bi-av" style="--accent:${fromA}">${emojiOf(e.from)}</span><span class="bi-name">${esc(nameOf(e.from))}</span></span>
        <span class="bi-arrow">→</span>
        <span class="bi-to" style="color:${toA}"><span class="bi-av" style="--accent:${toA}">${emojiOf(e.to)}</span><span class="bi-name">${esc(nameOf(e.to))}</span></span>
        <span class="bi-time">${fmtTime(e.ts)}</span>
      </div>
      <div class="bi-text">${esc(e.text)}</div>
      <div class="bi-tags">
        <span class="bi-hop ${e.via === 'mention' ? 'mention' : 'handoff'}">${e.via === 'mention' ? '@ 提及' : `第 ${e.hop || 1} 层转交`}</span>
        ${e.from !== 'user' ? `<span class="bi-now">${fmtTime(e.ts)} 投递</span>` : ''}
      </div>
    </div>`;
  }).join('');
}

function renderAdapterList() {
  const order = ['codex', 'claude', 'dsh', 'workbuddy', 'cli', 'mock'];
  const chips = order.map((k) => {
    const a = S.adapters[k]; if (!a) return '';
    const au = a.auth || {};
    let cls = a.ok ? 'ok' : 'bad';
    if (a.ok && au.state && au.state !== 'ok') cls = 'warn';
    const tip = `${a.label}${a.bin ? ' · ' + a.bin : ''}${au.detail ? '\n' + au.detail : ''}`;
    return `<span class="ad-chip ${cls}" title="${esc(tip)}">
      <i></i>${esc(a.label)}${a.version ? ` <small>${esc(a.version)}</small>` : ''}${a.ok && au.state === 'warn' ? ' ⚠' : ''}
    </span>`;
  }).join('');
  const box = $('#adapterList'); if (!box) return;
  box.innerHTML = `<div class="bus-foot-label">适配器状态</div>${chips}<button class="bus-redetect" data-act="redetect" title="重新探测本机 CLI">↻ 重探测</button>`;
}

async function redetect() {
  try {
    const res = await api('/api/adapters/redetect', {});
    S.adapters = res.adapters; S.catalog = res.catalog;
    await refreshHealth();
    renderAdapterList(); renderSideFoot(); patchHeader(); renderConvList();
    toast('已重新探测本机适配器');
  } catch (err) { toast(err.message, 'err'); }
}

/* ───────────── 成员连通性刷新 & WorkBuddy CLI 登录引导 ───────────── */
let healthTimer = null;
async function refreshHealth() {
  if (!S.pid || !S.loaded) return;
  try {
    const d = await (await fetch(`/api/health?pid=${encodeURIComponent(S.pid)}`)).json();
    if (!d.ok) return;
    S.health = d.health || S.health;
    if (d.adapters) S.adapters = d.adapters;
    renderConvList(); patchHeader(); renderAdapterList(); renderComposerMeta();
    const modal = $('#modal');
    if (modal && modal.dataset.view === 'manager' && !modal.querySelector('.mg-row.editing')) openManagerModal(null);
  } catch { /* 忽略：健康检查失败不影响聊天 */ }
}

async function launchWorkBuddyLogin() {
  try {
    const res = await api('/api/workbuddy/login', { pid: S.pid });
    toast('已打开登录终端：在里面输入 /login 回车，按提示在浏览器完成登录；完成后回面板点「重新检测」或等自动刷新', 'ok', 6000);
    if (res && res.ok) {
      try { await navigator.clipboard.writeText('/login'); } catch { /* 忽略 */ }
    }
    setTimeout(refreshHealth, 4000);
  } catch (err) { toast(err.message, 'err', 5000); }
}

/* ───────────── 弹层 ───────────── */
function openModal(html, cls = '', view = '') {
  const mask = $('#modalMask');
  const modal = $('#modal');
  modal.className = `modal ${cls}`.trim();
  modal.dataset.view = view;
  modal.innerHTML = html;
  mask.hidden = false;
}
function closeModal() {
  const modal = $('#modal');
  $('#modalMask').hidden = true;
  modal.innerHTML = '';
  modal.dataset.view = '';
  modal.className = 'modal';
}

function openBroadcastModal() {
  const agents = S.project.agents;
  if (!agents.length) { toast('当前项目还没有成员', 'warn'); return; }
  const sel = new Set(agents.map((a) => a.id));
  openModal(`
    <div class="modal-head">
      <div><div class="modal-title">📣 广播指令</div><div class="modal-sub">同一条指令同时发给多个成员。每个人在自己的对话里独立执行、各自排队，互不阻塞；正文里写 <code style="font-family:var(--font-mono)">@队友id</code> 仍会通知到对方。</div></div>
      <button class="modal-close" data-close>✕</button>
    </div>
    <div class="modal-body">
      <div class="field"><label>接收对象 <small>点击切换选中</small></label>
        <div class="chk-list" id="bcList">
          ${agents.map((a) => `<div class="chk-item on" data-id="${a.id}" style="--accent:${ACCENTS[a.color] || ACCENTS.indigo}"><span class="ci-av">${esc(a.emoji)}</span><span>${esc(a.name)}</span><span class="ci-tick">✓</span></div>`).join('')}
        </div>
      </div>
      <div class="field"><label>指令内容</label>
        <textarea id="bcText" placeholder="例如：各自用一句话汇报你负责的模块当前状态，并指出最需要其他人配合的一点。"></textarea>
      </div>
    </div>
    <div class="modal-foot">
      <button class="btn ghost" data-close>取消</button>
      <button class="btn primary" id="bcSend">发送给所选成员</button>
    </div>`);
  const modal = $('#modal');
  $('#bcList', modal).addEventListener('click', (e) => {
    const it = e.target.closest('.chk-item'); if (!it) return;
    const id = it.dataset.id;
    if (sel.has(id)) sel.delete(id); else sel.add(id);
    it.classList.toggle('on', sel.has(id));
    $('.ci-tick', it).textContent = sel.has(id) ? '✓' : '';
  });
  const doSend = async () => {
    const text = $('#bcText', modal).value.trim();
    if (!text) { toast('请填写指令内容', 'warn'); return; }
    if (!sel.size) { toast('至少选择一个成员', 'warn'); return; }
    const btn = $('#bcSend', modal); btn.disabled = true;
    try {
      await api('/api/send', { pid: S.pid, to: [...sel], text });
      closeModal();
      toast(`已广播给 ${sel.size} 个成员`);
    } catch (e) { toast(e.message, 'err'); btn.disabled = false; }
  };
  $('#bcSend', modal).addEventListener('click', doSend);
  $('#bcText', modal).focus();
}

function openNewProjectModal() {
  const tpls = [
    { id: 'real', ic: '🛠️', name: '研发小队', desc: 'Codex CLI × 2 + Claude Code × 1，真实执行任务' },
    { id: 'demo', ic: '🎬', name: '演示小队', desc: '5 个 Mock Agent，不耗额度，用来熟悉面板与转交' },
    { id: 'blank', ic: '📦', name: '空白项目', desc: '只建项目，成员稍后自己添加' },
  ];
  let tpl = 'real';
  openModal(`
    <div class="modal-head">
      <div><div class="modal-title">＋ 新建项目</div><div class="modal-sub">一个项目 = 一个工作目录 + 一支 Agent 小队 + 独立的对话与事件历史。</div></div>
      <button class="modal-close" data-close>✕</button>
    </div>
    <div class="modal-body">
      <div class="field"><label>项目名称</label><input type="text" id="npName" placeholder="例如：官网改版" maxlength="40" /></div>
      <div class="field"><label>工作目录 <small>Agent 的 cwd，所有文件读写都在这里</small></label><input type="text" id="npCwd" placeholder="例如：D:\\workbuddyLoad\\我的项目" /></div>
      <div class="field"><label>选择初始小队</label>
        <div class="tpl-grid" id="npTpl">
          ${tpls.map((t) => `<div class="tpl-card ${t.id === tpl ? 'on' : ''}" data-tpl="${t.id}"><div class="tpl-ic">${t.ic}</div><div class="tpl-name">${t.name}</div><div class="tpl-desc">${t.desc}</div></div>`).join('')}
        </div>
      </div>
      <div class="field"><label>项目简报 <small>会注入每个 Agent 的上下文，可稍后修改</small></label>
        <textarea id="npBrief" placeholder="一句话说明目标、约束、交付物。例如：把官网首页改成新版视觉，技术栈 Next.js，本周五前出可预览版本。"></textarea>
      </div>
      <div class="form-note" id="npNote"></div>
    </div>
    <div class="modal-foot">
      <button class="btn ghost" data-close>取消</button>
      <button class="btn primary" id="npCreate">创建项目</button>
    </div>`);
  const modal = $('#modal');
  const notes = {
    real: `真实 CLI 模式：<code>architect</code> / <code>coder</code> 走 Codex CLI（本机检测：${S.adapters.codex?.ok ? '✓ ' + esc(S.adapters.codex.version) : '未找到'}）；<code>reviewer</code> 走 Claude Code（${S.adapters.claude?.ok ? '✓ ' + esc(S.adapters.claude.version) : '未找到'}，⚠ 若未登录会给出提示，先执行 <code>claude</code> 完成 /login）。<br>权限：默认以跳过审批的完全自动模式运行，Agent 会直接读写工作目录，请先确认目录范围。`,
    demo: `演示模式：5 个 Mock Agent 按「架构师 → 调研员 → 工程师 → 评审官 → 运维」自动接力，不调用任何外部服务、不消耗额度，适合先熟悉面板与转交规则。`,
    blank: `空白项目：创建后点成员列表右上角的「＋」逐个接入。支持 Codex CLI、Claude Code、通用 CLI（命令模板，stdin 传提示词）与演示模拟。`,
  };
  const syncNote = () => { $('#npNote', modal).innerHTML = notes[tpl]; };
  syncNote();
  $('#npTpl', modal).addEventListener('click', (e) => {
    const card = e.target.closest('.tpl-card'); if (!card) return;
    tpl = card.dataset.tpl;
    $$('.tpl-card', modal).forEach((c) => c.classList.toggle('on', c.dataset.tpl === tpl));
    syncNote();
  });
  $('#npCreate', modal).addEventListener('click', async () => {
    const name = $('#npName', modal).value.trim();
    if (!name) { toast('请填写项目名称', 'warn'); return; }
    const btn = $('#npCreate', modal); btn.disabled = true;
    try {
      const res = await api('/api/project/create', { name, cwd: $('#npCwd', modal).value.trim(), brief: $('#npBrief', modal).value.trim(), template: tpl });
      closeModal();
      await loadState(res.projectId);
      toast(`项目「${name}」已创建`);
    } catch (e) { toast(e.message, 'err'); btn.disabled = false; }
  });
  $('#npName', modal).focus();
}

function openBriefModal() {
  const p = S.project;
  openModal(`
    <div class="modal-head">
      <div><div class="modal-title">📋 项目简报</div><div class="modal-sub">简报会作为每个 Agent 的上下文注入（新会话或上下文首轮生效，已开会话可点右上角 ↺ 重置）。</div></div>
      <button class="modal-close" data-close>✕</button>
    </div>
    <div class="modal-body">
      <div class="field"><label>项目名称</label><input type="text" id="brName" value="${esc(p.name)}" maxlength="40" /></div>
      <div class="field"><label>工作目录（cwd）</label><input type="text" id="brCwd" value="${esc(p.cwd)}" /></div>
      <div class="field"><label>项目简报 / 目标 / 约束</label><textarea id="brBrief" style="min-height:120px">${esc(p.brief || '')}</textarea></div>
      <div class="form-note">项目 ID：<code>${esc(p.id)}</code> · 事件与状态文件位于 <code>data/projects/${esc(p.id)}/</code></div>
    </div>
    <div class="modal-foot">
      <button class="btn ghost" data-close>取消</button>
      <button class="btn primary" id="brSave">保存</button>
    </div>`);
  const modal = $('#modal');
  $('#brSave', modal).addEventListener('click', async () => {
    try {
      const res = await api('/api/project/update', { pid: S.pid, patch: { name: $('#brName', modal).value.trim(), cwd: $('#brCwd', modal).value.trim(), brief: $('#brBrief', modal).value.trim() } });
      S.project.name = res.project.name; S.project.cwd = res.project.cwd; S.project.brief = res.project.brief;
      closeModal();
      renderSidebarHead();
      refreshWorkspaceInfo();
      toast('项目信息已保存');
    } catch (e) { toast(e.message, 'err'); }
  });
}

function openAddAgentModal(opts = {}) {
  const maxA = S.maxAgents || 12;
  if ((S.project.agents.length || 0) >= maxA) { toast(`一个项目最多 ${maxA} 个 Agent`, 'warn'); return; }
  const adOrder = ['codex', 'claude', 'dsh', 'workbuddy', 'cli', 'mock'];
  let adapter = S.adapters.codex?.ok ? 'codex' : 'mock';
  let color = ['indigo', 'cyan', 'lime', 'orange', 'pink', 'violet'][S.project.agents.length % 6];
  let emoji = '🤖';
  openModal(`
    <div class="modal-head">
      <div><div class="modal-title">＋ 添加 Agent</div><div class="modal-sub">仅加入当前项目「<b>${esc(S.project.name)}</b>」，其他项目不受影响。新成员会出现在左侧成员列表，拥有独立的会话、模型、队列和收件箱；负责范围会写进系统提示词。</div></div>
      <button class="modal-close" data-close>✕</button>
    </div>
    <div class="modal-body">
      <div class="form-row">
        <div class="field"><label>显示名称</label><input type="text" id="aaName" placeholder="例如：测试工程师" maxlength="24" /></div>
        <div class="field"><label>标识 <small>用于 @ 转交，添加后不可改</small></label><input type="text" id="aaId" placeholder="qa" maxlength="16" spellcheck="false" style="font-family:var(--font-mono)" /></div>
      </div>
      <div class="field"><label>角色分工 <small>一句话概括负责哪块</small></label><input type="text" id="aaRole" placeholder="例如：自动化测试 · 回归验证" maxlength="40" /></div>
      <div class="field"><label>负责范围与边界 <small>可选 · 会写进系统提示词与团队花名册</small></label>
        <textarea id="aaDuty" maxlength="800" placeholder="例如：负责自动化测试与回归验证；不直接修改业务代码，发现问题交给对应负责人。"></textarea>
      </div>
      <div class="field"><label>形象</label>
        <div style="display:flex;gap:14px;flex-wrap:wrap;align-items:center">
          <div class="emoji-row" id="aaEmoji">${EMOJIS.map((x) => `<div class="emoji-opt ${x === emoji ? 'on' : ''}" data-emoji="${x}">${x}</div>`).join('')}</div>
          <div class="swatches" id="aaColors">${S.colors.map((c) => `<div class="swatch ${c === color ? 'on' : ''}" data-color="${c}" style="--c:${ACCENTS[c] || '#888'}" title="${c}"></div>`).join('')}</div>
        </div>
      </div>
      <div class="form-row">
        <div class="field"><label>适配器</label>
          <select id="aaAdapter">
            ${adOrder.map((k) => {
              const a = S.adapters[k] || {};
              const suffix = k === 'mock' ? ' · 内置演示' : k === 'cli' ? ' · 任意命令模板' : k === 'dsh' ? (a.ok ? ` · 直连 headless${a.version ? ' ' + a.version : ''}` : ' · 未检测到') : k === 'workbuddy' ? (a.ok ? ` · 直连 CLI${a.version ? ' ' + a.version : ''}` : ' · 未检测到') : a.ok ? ` · 直连 CLI ${a.version || ''}` : ' · 未检测到';
              return `<option value="${k}" ${k === adapter ? 'selected' : ''}>${a.label || ADAPTER_LABEL[k]}${suffix}</option>`;
            }).join('')}
          </select>
        </div>
        <div class="field"><label>模型 <small>可下拉或手填</small></label><input type="text" id="aaModel" list="aaModelList" spellcheck="false" style="font-family:var(--font-mono)" /><datalist id="aaModelList"></datalist></div>
      </div>
      <div class="field" id="aaCmdField" hidden><label>命令模板 <small>提示词从 stdin 传入</small></label>
        <input type="text" id="aaCmd" placeholder="例如：workbuddy run --model {model}  或  gemini -m {model}" spellcheck="false" style="font-family:var(--font-mono)" />
        <div class="help">占位符：<code>{model}</code> 当前模型、<code>{cwd}</code> 项目目录、<code>{name}</code> 显示名、<code>{id}</code> 标识。进程的工作目录即项目 cwd，stdout 全部文本作为回复。</div>
      </div>
      <div class="form-note" id="aaNote"></div>
    </div>
    <div class="modal-foot">
      <button class="btn ghost" data-close>取消</button>
      <button class="btn primary" id="aaAdd">添加 Agent</button>
    </div>`);

  const modal = $('#modal');
  const setModelList = () => {
    const opts = S.catalog[adapter] || [];
    $('#aaModelList', modal).innerHTML = opts.map((m) => `<option value="${esc(m)}"></option>`).join('');
    $('#aaModel', modal).value = opts[0] || '';
    $('#aaCmdField', modal).hidden = adapter !== 'cli';
    const a = S.adapters[adapter] || {};
    const notes = {
      codex: `Codex CLI（直连）：每次指令调用 <code>codex.exe exec --json</code>，自动续接 thread；首轮会注入团队上下文。${a.ok ? `已检测到 <code>v${esc(a.version)}</code>。` : '⚠ 未检测到可执行文件，请检查安装。'}`,
      claude: `Claude Code（直连）：<code>claude.exe -p --output-format stream-json</code>，通过 <code>--resume</code> 续接会话，系统提示词由 <code>--append-system-prompt</code> 注入。${a.ok ? `已检测到 <code>v${esc(a.version)}</code>。` : '⚠ 未检测到可执行文件。'} 若未登录会在对话里报错，先在终端执行 <code>claude</code> 完成 /login。`,
      dsh: `DSH（直连）：用 Electron Node 模式直接运行 DSH 桌面版内置 headless runner（<code>--profile headless --json</code>），无需打开/切换 DSH 窗口，会话用 <code>--session-id</code> 续接。${a.ok ? `已检测到 <code>${esc(a.version || '')}</code>。` : '⚠ 未检测到 DeepSeek Harness，可在 data/config.json 配置 adapters.dsh。'} 面板会<b>自动复用 DSH 桌面端的 DeepSeek 账号登录态</b>（自动附加补丁开启账号插件）；未登录桌面端时才需要 <code>DEEPSEEK_API_KEY</code>。`,
      workbuddy: `WorkBuddy（直连）：直接调用 WorkBuddy 安装包内置 codebuddy CLI（<code>-p --output-format stream-json --resume</code>），会话自动续接，无需打开 WorkBuddy 窗口。${a.ok ? `已检测到 <code>v${esc(a.version || '')}</code>。` : '⚠ 未检测到内置 CLI。'} 首次使用需点「去登录 WorkBuddy CLI」完成一次 <code>/login</code>（登录态保存在面板独立文件，不影响桌面端登录）。`,
      cli: `通用 CLI（直连命令模板）：把你的 Agent 命令填进模板即可接入。无会话续接，每次独立执行。`,
      mock: `演示模拟：不调用外部服务，按角色模板流式回复并按顺序自动转交给下一位，用来验证链路。`,
    };
    $('#aaNote', modal).innerHTML = notes[adapter] || '';
  };
  setModelList();

  $('#aaAdapter', modal).addEventListener('change', (e) => { adapter = e.target.value; setModelList(); });
  $('#aaEmoji', modal).addEventListener('click', (e) => {
    const it = e.target.closest('.emoji-opt'); if (!it) return;
    emoji = it.dataset.emoji;
    $$('.emoji-opt', modal).forEach((x) => x.classList.toggle('on', x.dataset.emoji === emoji));
  });
  $('#aaColors', modal).addEventListener('click', (e) => {
    const it = e.target.closest('.swatch'); if (!it) return;
    color = it.dataset.color;
    $$('.swatch', modal).forEach((x) => x.classList.toggle('on', x.dataset.color === color));
  });
  $('#aaId', modal).addEventListener('input', (e) => {
    e.target.value = e.target.value.toLowerCase().replace(/[^a-z0-9_-]/g, '').replace(/^[^a-z]+/, '');
  });
  $('#aaAdd', modal).addEventListener('click', async () => {
    const id = $('#aaId', modal).value.trim();
    const name = $('#aaName', modal).value.trim();
    if (!/^[a-z][a-z0-9_-]{1,15}$/.test(id)) { toast('标识需小写字母开头，2-16 位，仅 a-z 0-9 _ -', 'warn'); return; }
    if (!name) { toast('请填写显示名称', 'warn'); return; }
    const cmd = $('#aaCmd', modal).value.trim();
    if (adapter === 'cli' && !cmd) { toast('通用 CLI 需要填写命令模板', 'warn'); return; }
    const btn = $('#aaAdd', modal); btn.disabled = true;
    try {
      await api('/api/agent/add', { pid: S.pid, agent: {
        id, name, role: $('#aaRole', modal).value.trim(), duty: $('#aaDuty', modal).value.trim(),
        emoji, color, adapter, model: $('#aaModel', modal).value.trim(), cliCommand: cmd,
      } });
      closeModal();
      await loadState(S.pid);
      if (opts.fromManager) {
        openManagerModal(null);
        toast(`@${id} 已加入当前项目`);
      } else {
        openConv(id);
        toast(`@${id} 已加入项目`);
      }
    } catch (e) { toast(e.message, 'err'); btn.disabled = false; }
  });
  $('#aaName', modal).focus();
}

/* ───────────── 成员与分工管理 ───────────── */
let mgEdit = null; // 管理弹层内正在编辑的临时状态：{ emoji, color, adapter }

function statusInfoOf(a) {
  const rt = S.runtime[a.id] || { status: 'idle' };
  const h = connInfoOf(a);
  if (rt.status === 'running') return { cls: 'running', label: '生成中…', detail: h.detail || '' };
  if (rt.status === 'queued') return { cls: 'queued', label: `排队 ${rt.queued || 1}`, detail: h.detail || '' };
  const cls = h.state === 'ok' ? 'ok' : h.state === 'warn' ? 'warn' : (h.state === 'bad' || h.state === 'error') ? 'bad' : '';
  return { cls, label: h.label || '空闲', detail: h.detail || '' };
}

async function removeAgentFlow(a) {
  if (!a) return false;
  if (!window.confirm(`将 @${a.id}（${a.name}）移出当前项目「${S.project.name}」？\n历史消息会保留在事件流里，但该成员会从成员列表消失；其他项目不受影响。`)) return false;
  try {
    await api('/api/agent/remove', { pid: S.pid, agentId: a.id });
    await loadState(S.pid);
    toast(`已移除 @${a.id}`);
    return true;
  } catch (err) { toast(err.message, 'err'); return false; }
}

function openManagerModal(editingId = null) {
  const p = S.project;
  if (!p) return;
  const agents = p.agents;
  const maxA = S.maxAgents || 12;
  const editing = editingId ? agentOf(editingId) : null;
  mgEdit = editing ? { emoji: editing.emoji, color: editing.color, adapter: editing.adapter } : null;
  const adOrder = ['codex', 'claude', 'dsh', 'workbuddy', 'cli', 'mock'];

  const rowView = (a) => {
    const st = statusInfoOf(a);
    return `<div class="mg-row" data-agent="${a.id}" style="--accent:${accentOf(a)}">
      <div class="avatar lg" style="--accent:${accentOf(a)}">${esc(a.emoji)}</div>
      <div class="mg-main">
        <div class="mg-title">
          <b>${esc(a.name)}</b><span class="handle">@${a.id}</span>
          <span class="adapter-chip ${a.adapter}">${esc(ADAPTER_LABEL[a.adapter] || a.adapter)}</span>
          <span class="status-pill ${st.cls}" title="${esc(st.detail || '')}"><i></i>${esc(st.label)}</span>
        </div>
        <div class="mg-role">${esc(a.role || '未填写角色标签')}</div>
        <div class="mg-duty ${a.duty ? '' : 'empty'}">${a.duty ? esc(a.duty) : '未配置负责范围 —— 点「编辑」写清它负责哪一块、不碰哪一块。'}</div>
        <div class="mg-meta"><span style="font-family:var(--font-mono)">${esc(a.model || '默认模型')}</span><span class="mg-conn">连通：${esc(st.label)}${st.detail ? ' · ' + esc(st.detail) : ''}</span></div>
      </div>
      <div class="mg-actions">
        <button class="mg-btn" data-mg="chat" title="打开与它的对话">单聊</button>
        <button class="mg-btn" data-mg="edit" title="编辑职责、形象、适配器与模型">编辑</button>
        <button class="mg-btn danger" data-mg="remove" title="移出当前项目">移除</button>
      </div>
    </div>`;
  };

  const rowEdit = (a) => {
    const st = statusInfoOf(a);
    const opts = S.catalog[mgEdit.adapter] || [];
    return `<div class="mg-row editing" data-agent="${a.id}" style="--accent:${accentOf(a)}">
      <div class="mg-row-head">
        <div class="avatar lg" style="--accent:${accentOf(a)}">${esc(a.emoji)}</div>
        <div class="mg-main">
          <div class="mg-title"><b>编辑「${esc(a.name)}」的分工</b><span class="handle">@${a.id}</span><span class="status-pill ${st.cls}" title="${esc(st.detail || '')}"><i></i>${esc(st.label)}</span></div>
          <div class="mg-idnote">标识 @${a.id} 不可修改：历史消息与 @ 转交都靠它定位。</div>
        </div>
      </div>
      <div class="mg-form">
        <div class="form-row">
          <div class="field"><label>显示名称</label><input type="text" id="mgName" value="${esc(a.name)}" maxlength="24" /></div>
          <div class="field"><label>角色标签 <small>一句话说明负责哪块</small></label><input type="text" id="mgRole" value="${esc(a.role || '')}" maxlength="40" placeholder="例如：接口设计 · 数据模型" /></div>
        </div>
        <div class="field"><label>负责范围与边界 <small>注入系统提示词和团队花名册，队友据此判断该找谁</small></label>
          <textarea id="mgDuty" maxlength="800" placeholder="例如：负责 /api 接口设计与评审；不直接改数据库迁移脚本，涉及表结构先 @architect 确认。">${esc(a.duty || '')}</textarea>
        </div>
        <div class="field"><label>形象</label>
          <div style="display:flex;gap:14px;flex-wrap:wrap;align-items:center">
            <div class="emoji-row" id="mgEmoji">${EMOJIS.map((x) => `<div class="emoji-opt ${x === mgEdit.emoji ? 'on' : ''}" data-emoji="${x}">${x}</div>`).join('')}</div>
            <div class="swatches" id="mgColors">${S.colors.map((c) => `<div class="swatch ${c === mgEdit.color ? 'on' : ''}" data-color="${c}" style="--c:${ACCENTS[c] || '#888'}" title="${c}"></div>`).join('')}</div>
          </div>
        </div>
        <div class="form-row">
          <div class="field"><label>适配器 <small>更换后原会话会重置</small></label>
            <select id="mgAdapter">
              ${adOrder.map((k) => {
                const ad = S.adapters[k] || {};
                const suffix = k === 'mock' ? ' · 内置演示' : k === 'cli' ? ' · 任意命令模板' : k === 'dsh' ? (ad.ok ? ` · 直连 headless${ad.version ? ' ' + ad.version : ''}` : ' · 未检测到') : k === 'workbuddy' ? (ad.ok ? ` · 直连 CLI${ad.version ? ' ' + ad.version : ''}` : ' · 未检测到') : ad.ok ? ` · 直连 CLI ${ad.version || ''}` : ' · 未检测到';
                return `<option value="${k}" ${k === mgEdit.adapter ? 'selected' : ''}>${esc(ad.label || ADAPTER_LABEL[k])}${esc(suffix)}</option>`;
              }).join('')}
            </select>
          </div>
          <div class="field"><label>模型 <small>可下拉或手填</small></label><input type="text" id="mgModel" list="mgModelList" value="${esc(a.model || '')}" spellcheck="false" style="font-family:var(--font-mono)" /><datalist id="mgModelList">${opts.map((m) => `<option value="${esc(m)}"></option>`).join('')}</datalist></div>
        </div>
        <div class="field" id="mgCmdField" ${mgEdit.adapter === 'cli' ? '' : 'hidden'}><label>命令模板 <small>仅通用 CLI 需要，提示词从 stdin 传入</small></label>
          <input type="text" id="mgCmd" value="${esc(a.cliCommand || '')}" placeholder="例如：workbuddy run --model {model}" spellcheck="false" style="font-family:var(--font-mono)" />
        </div>
        <div class="mg-edit-foot">
          <span class="mg-edit-tip">保存立即生效；职责变更对新会话生效（Codex 已开会话请点聊天头部的 ↺ 重置）</span>
          <button class="btn ghost sm" data-mg="cancel">取消</button>
          <button class="btn primary sm" data-mg="save">保存分工</button>
        </div>
      </div>
    </div>`;
  };

  const html = `
    <div class="modal-head">
      <div>
        <div class="modal-title">🧩 成员与分工管理</div>
        <div class="modal-sub">当前项目：<b>${esc(p.name)}</b>。这里的新增、调岗、移除<b>只影响这个项目</b>，其他项目的成员与职责互不影响。负责范围会写进每位成员的系统提示词，决定它负责哪一块、不碰哪一块。</div>
      </div>
      <button class="modal-close" data-close>✕</button>
    </div>
    <div class="mg-bar">
      <span class="mg-count"><b>${agents.length}</b> / ${maxA} 位成员</span>
      <span class="mg-hint">${editing ? '正在编辑：修改后点「保存分工」' : '点「编辑」可调整职责、适配器与模型；职责对新会话生效'}</span>
      <button class="btn ghost sm" id="mgQuick" title="自动扫描本机 Codex / Claude / DSH 等并一键接入当前项目">⚡ 一键连接</button>
      <button class="btn primary sm" id="mgAdd" ${agents.length >= maxA ? 'disabled title="已达上限"' : ''}>＋ 新增成员</button>
    </div>
    <div class="mg-list" id="mgList">
      ${agents.length ? agents.map((a) => (editing && a.id === editing.id ? rowEdit(a) : rowView(a))).join('') : '<div class="mg-empty">这个项目还没有成员。点右上角「＋ 新增成员」接入第一个 Agent（Codex / Claude / 通用 CLI / 演示模拟）。</div>'}
    </div>`;

  openModal(html, 'wide', 'manager');
}

async function saveManagerEdit(a, modal) {
  if (!mgEdit) return;
  const name = $('#mgName', modal).value.trim();
  if (!name) { toast('请填写显示名称', 'warn'); return; }
  const duty = $('#mgDuty', modal).value.trim();
  if (duty.length > 800) { toast('负责范围请控制在 800 字以内', 'warn'); return; }
  const patch = {
    name,
    role: $('#mgRole', modal).value.trim(),
    duty,
    emoji: mgEdit.emoji,
    color: mgEdit.color,
    adapter: mgEdit.adapter,
    model: $('#mgModel', modal).value.trim(),
    cliCommand: $('#mgCmd', modal)?.value.trim() || '',
  };
  const saveBtn = $('[data-mg="save"]', modal);
  if (saveBtn) saveBtn.disabled = true;
  try {
    const res = await api('/api/agent/update', { pid: S.pid, agentId: a.id, patch });
    Object.assign(a, res.agent);
    renderConvList(); renderSidebarHead(); renderSideFoot();
    buildChatHeader();
    toast(`@${a.id} 的分工已保存`);
    openManagerModal(null);
  } catch (e) {
    toast(e.message, 'err');
    if (saveBtn) saveBtn.disabled = false;
  }
}

/* ───────────── 工作区 · 活动记录（共享工作区只记录谁做了什么） ───────────── */
async function refreshWorkspaceInfo() {
  try {
    const res = await api('/api/workspace/refresh', { pid: S.pid });
    if (res.info) S.workspace = res.info;
    renderInterop();
    if ($('#modal')?.dataset.view === 'workspace') openWorkspaceModal();
  } catch { /* 忽略：工作目录不可写等情况不影响聊天 */ }
}

function renderInterop() {
  const box = $('#interopBox');
  if (!box || !S.project) return;
  const w = S.workspace || {};
  const agents = S.project.agents || [];
  const directN = agents.filter((a) => a.adapter !== 'mock').length;
  box.innerHTML = `
    <div class="interop-title">🗂 工作区 · 活动记录</div>
    <div class="interop-path" title="${esc(w.cwd || S.project.cwd || '')}">${esc(w.cwd || S.project.cwd || '')}</div>
    <div class="interop-chips">
      <span class="ip-chip ${w.worklogReady ? 'ok' : 'todo'}"><i></i>.agentdeck/WORKLOG.md</span>
      <span class="ip-chip ok"><i></i>直连成员 ${directN} / ${agents.length}</span>
    </div>
    <div class="ip-actions">
      <button class="btn primary sm" data-act="interop-open">查看工作记录</button>
    </div>
    <div class="interop-note">共享工作区只存工作文件与活动流水（谁做了什么）；指令由面板直接下发给各 Agent 的直连适配器，<b>不需要切换窗口或粘贴开场指令</b>。</div>`;
}

function openWorkspaceModal() {
  const p = S.project;
  if (!p) return;
  const w = S.workspace || {};
  const labels = [...new Set((p.agents || []).map((a) => ADAPTER_LABEL[a.adapter] || a.adapter))];
  openModal(`
    <div class="modal-head">
      <div><div class="modal-title">🗂 工作区与活动记录</div><div class="modal-sub">共享工作区只是工作目录 + 活动记录（谁做了什么），不承担消息收发；所有指令通过直连适配器下发。</div></div>
      <button class="modal-close" data-close>✕</button>
    </div>
    <div class="modal-body">
      <div class="field"><label>工作目录（cwd）</label><div class="interop-path" style="margin:0">${esc(w.cwd || p.cwd || '')}</div></div>
      <div class="interop-chips" style="margin:0">
        <span class="ip-chip ${w.worklogReady ? 'ok' : 'todo'}"><i></i>.agentdeck/WORKLOG.md${w.worklogBytes ? ` · ${esc(String(w.worklogBytes))} B` : ''}</span>
        <span class="ip-chip ok"><i></i>直连适配器：${esc(labels.join(' / ') || '—')}</span>
      </div>
      <div class="field"><label>最近记录 <small>自动追加：用户指令 / Agent 回复 / 转交 / 错误</small></label>
        <pre class="ip-prompt" id="wsLog">${esc((w.worklogTail || []).join('\n') || '（还没有记录；发一条指令后会自动写入）')}</pre>
      </div>
      <div class="form-note">记录文件：<code>${esc(w.worklog || (p.cwd + '\\.agentdeck\\WORKLOG.md'))}</code>。不再使用 <code>.agentdeck/inbox</code> / <code>outbox</code> 文件收发消息，也不会改写项目根的 <code>AGENTS.md</code> / <code>CLAUDE.md</code>。</div>
    </div>
    <div class="modal-foot">
      <button class="btn ghost" id="wsOpenFolder">打开工作目录</button>
      <button class="btn ghost" id="wsInit">确保记录文件存在</button>
      <span style="flex:1"></span>
      <button class="btn ghost" id="wsRefresh">↻ 刷新记录</button>
      <button class="btn primary" data-close>关闭</button>
    </div>`, 'wide', 'workspace');
  const modal = $('#modal');
  $('#wsOpenFolder', modal).addEventListener('click', async () => {
    try { const r = await api('/api/connect/open-folder', { pid: S.pid }); toast(`已打开工作目录：${r.cwd}`); }
    catch (err) { toast(err.message, 'err'); }
  });
  $('#wsInit', modal).addEventListener('click', async () => {
    try {
      const res = await api('/api/workspace/init', { pid: S.pid });
      if (res.info) S.workspace = res.info;
      renderInterop(); openWorkspaceModal();
      toast('工作区记录文件已就绪（.agentdeck/WORKLOG.md）');
    } catch (err) { toast(err.message, 'err'); }
  });
  $('#wsRefresh', modal).addEventListener('click', async () => {
    const btn = $('#wsRefresh', modal); btn.disabled = true;
    try {
      const res = await api('/api/workspace/refresh', { pid: S.pid });
      if (res.info) S.workspace = res.info;
      const pre = $('#wsLog', modal);
      if (pre) pre.textContent = (S.workspace?.worklogTail || []).join('\n') || '（还没有记录；发一条指令后会自动写入）';
      renderInterop();
      toast('已刷新工作记录');
    } catch (err) { toast(err.message, 'err'); }
    btn.disabled = false;
  });
}

/* ───────────── 直连本机 Agent（一键接入，无需切换窗口） ───────────── */
let connCards = [];

async function refreshQuickConnect() {
  const el = $('#qcSub');
  if (!el) return;
  try {
    const d = await (await fetch(`/api/discover?pid=${encodeURIComponent(S.pid)}`)).json();
    const cards = d.cards || [];
    S.discovery = cards;
    const avail = cards.filter((c) => c.available);
    const short = (c) => (c.key === 'dsh' ? 'DSH' : c.label.replace(/ · .*/, '').replace('Codex 桌面版', 'Codex').replace('Claude Code', 'Claude'));
    el.textContent = avail.length
      ? `可直连 ${avail.length} 个：${avail.map(short).slice(0, 4).join('、')}${avail.length > 4 ? ' 等' : ''}`
      : '点击扫描本机可直连的 Agent';
  } catch { el.textContent = '点击扫描本机可直连的 Agent'; }
}

async function openConnectModal() {
  let data;
  try { data = await (await fetch(`/api/discover?pid=${encodeURIComponent(S.pid)}`)).json(); }
  catch (e) { toast('扫描本机 Agent 失败：' + e.message, 'err'); return; }
  connCards = data.cards || [];
  S.discovery = connCards;
  if (data.adapters) S.adapters = data.adapters;
  if (data.health) S.health = data.health;
  const p = S.project;
  const avail = connCards.filter((c) => c.available).length;

  const cardHtml = (c) => {
    const sg = c.suggest || {};
    const acc = ACCENTS[sg.color] || ACCENTS.indigo;
    const adAu = (S.adapters[c.adapter] || {}).auth || {};
    const st = c.available
      ? `<span class="status-pill"><i></i>已检测${c.version ? ` ${esc(c.version)}` : ''}</span>`
      : `<span class="status-pill bad"><i></i>未检测到</span>`;
    const authState = !c.available ? '' : (adAu.state === 'ok' ? 'ok' : 'warn');
    const authPill = authState
      ? `<span class="status-pill ${authState}" title="${esc(adAu.detail || '')}"><i></i>${esc(adAu.label || '已连通')}</span>`
      : '';
    const authNote = c.available && authState === 'warn' ? `<div class="conn-alert warn" style="margin-top:6px"><b>${esc(adAu.label || '需处理')}</b> · ${esc(adAu.detail || '')}</div>` : '';
    const wbLogin = c.adapter === 'workbuddy' && c.available && authState === 'warn'
      ? '<button class="btn ghost sm" data-conn="wb-login" title="打开终端窗口完成 WorkBuddy CLI 的 /login 登录">去登录</button>' : '';
    const on = (c.connected || []).length;
    const modeTxt = c.mode === 'headless' ? '直连 · headless' : c.mode === 'builtin-cli' ? '直连 · 内置 CLI' : '直连 · CLI';
    return `<div class="conn-card ${c.available ? '' : 'off'}" data-key="${esc(c.key)}">
      <div class="avatar lg" style="--accent:${acc}">${esc(sg.emoji || '🤖')}</div>
      <div class="conn-main">
        <div class="conn-title">
          <b>${esc(c.label)}</b>
          <span class="adapter-chip ${esc(c.adapter)}">${esc(modeTxt)}</span>
          ${st}
          ${authPill}
          ${on ? `<span class="conn-on">✓ 已直连 ${c.connected.map((id) => '@' + id).join('、')}</span>` : ''}
        </div>
        <div class="conn-how">${esc(c.how)}</div>
        ${c.note ? `<div class="conn-note">${esc(c.note)}</div>` : ''}
        ${authNote}
        <div class="conn-who">加入后：<b>${esc(sg.emoji || '')} ${esc(sg.name || '')}</b> <span class="handle">@${esc(sg.id || '')}</span> · ${esc(sg.role || '')}${sg.model ? ` · 模型 <code>${esc(sg.model)}</code>` : ''}<br><span class="conn-duty">${esc(sg.duty || '')}</span></div>
      </div>
      <div class="conn-actions">
        ${wbLogin}
        <button class="btn primary sm" data-conn="connect" data-key="${esc(c.key)}" ${c.available ? '' : 'disabled'}>${on ? '＋ 再连一位' : '⚡ 直连接入'}</button>
      </div>
    </div>`;
  };

  openModal(`
  <div id="connRoot">
    <div class="modal-head">
      <div><div class="modal-title">⚡ 直连本机 Agent</div>
        <div class="modal-sub">扫描本机可由面板<b>直接拉起并续接会话</b>的 Agent 运行时（发现 <b>${avail}</b> 个）。点「直连接入」即把对应成员加入当前项目「<b>${esc(p.name)}</b>」，之后在面板里直接下指令——<b>不需要打开/切换各 Agent 窗口，也不需要复制开场指令</b>。仅影响当前项目。</div></div>
      <button class="modal-close" data-close>✕</button>
    </div>
    <div class="conn-bar">
      <span class="conn-hint">直连调度：面板直接调用各 Agent 的命令行 / headless 运行器并自动续接会话；共享工作区只用于工作文件与活动记录（谁做了什么）。</span>
      <button class="btn ghost sm" data-conn="open-folder" title="在资源管理器里打开当前项目的工作目录">打开工作目录</button>
    </div>
    <div class="conn-list" id="connList">
      ${connCards.length ? connCards.map(cardHtml).join('') : '<div class="mg-empty">没有扫描到可直连的 Agent。可以手动添加，或在 data/config.json 配置路径后重新扫描。</div>'}
    </div>
    <div class="modal-foot">
      <button class="btn ghost" data-conn="manual">＋ 手动添加（完整表单）</button>
      <span style="flex:1"></span>
      <button class="btn ghost" data-conn="rescan">↻ 重新扫描</button>
      <button class="btn primary" data-close>完成</button>
    </div>
  </div>`, 'wide', 'connect');

  const modal = $('#modal');
  const root = $('#connRoot', modal);
  root.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-conn]');
    if (!btn) return;
    const act = btn.dataset.conn;
    const card = connCards.find((c) => c.key === btn.dataset.key);
    if (act === 'rescan') { openConnectModal(); return; }
    if (act === 'manual') { openAddAgentModal(); return; }
    if (act === 'wb-login') { await launchWorkBuddyLogin(); return; }
    if (act === 'open-folder') {
      btn.disabled = true;
      try { const r = await api('/api/connect/open-folder', { pid: S.pid }); toast(`已打开工作目录：${r.cwd}`); }
      catch (err) { toast(err.message, 'err'); }
      setTimeout(() => { if (document.body.contains(btn)) btn.disabled = false; }, 900);
      return;
    }
    if (!card) return;
    if (act === 'connect') {
      btn.disabled = true;
      try {
        const res = await api('/api/connect', { pid: S.pid, key: card.key });
        await loadState(S.pid);
        toast(`已直连 ${card.label} → @${res.agent.id}（${res.agent.name}）：之后直接在面板下指令即可，无需切换窗口`, 'ok', 3600);
        openConnectModal();
      } catch (err) { toast(err.message, 'err', 4200); btn.disabled = false; }
    }
  });
}

/* ───────────── 顶栏动作 ───────────── */
async function switchProject(pid) {
  if (!pid || pid === S.pid) return;
  try {
    await loadState(pid);
    api('/api/settings', { activeProject: pid }).catch(() => {});
  } catch (e) { toast(`切换项目失败：${e.message}`, 'err'); }
}

async function onModelChange(input) {
  const a = agentOf(S.active); if (!a) return;
  const val = input.value.trim();
  if (val === (a.model || '')) return;
  try {
    await api('/api/agent/update', { pid: S.pid, agentId: a.id, patch: { model: val } });
    a.model = val;
    patchHeader();
    renderConvList();
    toast(`@${a.id} 模型已切换为 ${val || '默认'}`);
  } catch (e) {
    input.value = a.model || '';
    toast(e.message, 'err');
  }
}

function handleHeadAction(act) {
  const a = agentOf(S.active);
  switch (act) {
    case 'open-bus': openDrawer(); break;
    case 'stop':
      if (!a) break;
      api('/api/agent/stop', { pid: S.pid, agentId: a.id }).catch((err) => toast(err.message, 'err'));
      break;
    case 'reset':
      if (!a) break;
      api('/api/agent/reset', { pid: S.pid, agentId: a.id }).then(() => toast(`@${a.id} 会话已重置`)).catch((err) => toast(err.message, 'err'));
      break;
    case 'remove':
      removeAgentFlow(a);
      break;
    default: break;
  }
}

/* ───────────── 全局事件绑定 ───────────── */
function bindGlobal() {
  const savedTheme = localStorage.getItem('deck.theme') || 'light';
  document.documentElement.setAttribute('data-theme', savedTheme);
  $('#btnTheme').addEventListener('click', () => {
    const cur = document.documentElement.getAttribute('data-theme');
    const next = cur === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    localStorage.setItem('deck.theme', next);
  });

  // 项目窄栏
  $('#railProjects').addEventListener('click', (e) => {
    if (e.target.closest('[data-act="new-project"]')) { openNewProjectModal(); return; }
    const it = e.target.closest('.rail-item[data-pid]');
    if (it) switchProject(it.dataset.pid);
  });

  // 成员列表
  $('#btnAddMember').addEventListener('click', () => openAddAgentModal());
  $('#btnManageMembers').addEventListener('click', () => openManagerModal());
  $('#btnQuickConnect').addEventListener('click', openConnectModal);
  $('#memberSearch').addEventListener('input', (e) => { S.filter = e.target.value; renderConvList(); });
  $('#convList').addEventListener('click', (e) => {
    const it = e.target.closest('.conv-item[data-conv]');
    if (it) openConv(it.dataset.conv);
  });
  $('#sideFoot').addEventListener('click', openDrawer);
  $('#interopBox').addEventListener('click', (e) => {
    if (e.target.closest('[data-act="interop-open"]')) { refreshWorkspaceInfo().then(() => openWorkspaceModal()); return; }
  });

  // 聊天头部
  $('#chatHead').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-act]');
    if (btn) handleHeadAction(btn.dataset.act);
  });
  $('#chatHead').addEventListener('change', (e) => {
    const input = e.target.closest('.model-input');
    if (input) onModelChange(input);
  });
  $('#chatHead').addEventListener('keydown', (e) => {
    if (e.target.matches?.('.model-input') && e.key === 'Enter') e.target.blur();
  });

  // 消息区内点击（转交气泡 / @ 提及 / 添加成员）
  $('#chatInner').addEventListener('click', (e) => {
    const el = e.target.closest('[data-act]');
    if (!el) return;
    const act = el.dataset.act;
    if (act === 'open-conv' && el.dataset.conv) openConv(el.dataset.conv);
    else if (act === 'mention' && el.dataset.id) openConv(el.dataset.id);
    else if (act === 'add-agent') openAddAgentModal();
    else if (act === 'wb-login') launchWorkBuddyLogin();
    else if (act === 'recheck-health') { refreshHealth().then(() => toast('已重新检测成员连通状态')); }
  });

  // 输入区
  const ta = $('#chatInput');
  ta.addEventListener('input', () => {
    S.inputDrafts[S.active] = ta.value;
    autoGrowInput();
    updateSendState();
  });
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      sendChat();
    }
  });
  $('#btnSend').addEventListener('click', sendChat);
  $('#composer').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    if (btn.dataset.act === 'broadcast') openBroadcastModal();
    if (btn.dataset.act === 'brief') openBriefModal();
  });

  // 抽屉
  $('#btnBus').addEventListener('click', openDrawer);
  $('#btnBusClose').addEventListener('click', closeDrawer);
  $('#drawerMask').addEventListener('click', closeDrawer);
  $('#busFeed').addEventListener('click', (e) => {
    const it = e.target.closest('[data-act="open-conv"]');
    if (!it) return;
    closeDrawer();
    openConv(it.dataset.conv);
  });
  $('#adapterList').addEventListener('click', (e) => {
    if (e.target.closest('[data-act="redetect"]')) redetect();
  });

  // 开关 / 数值（委托，覆盖抽屉与群聊头部两处开关）
  document.addEventListener('change', async (e) => {
    const id = e.target.id;
    if (id === 'swAuto' || id === 'swAutoTop') {
      const val = e.target.checked;
      try {
        const res = await api('/api/project/update', { pid: S.pid, patch: { settings: { autoRoute: val } } });
        S.project.settings = res.project.settings;
        syncAutoControls(); renderSideFoot();
      } catch (err) { syncAutoControls(); toast(err.message, 'err'); }
      return;
    }
    if (id === 'inDepth') {
      try {
        const res = await api('/api/settings', { guides: { maxDepth: Number(e.target.value) } });
        S.guides = res.guides; e.target.value = S.guides.maxDepth;
        toast(`最大转交层数已设为 ${S.guides.maxDepth}`);
      } catch (err) { toast(err.message, 'err'); syncAutoControls(); }
      return;
    }
    if (id === 'inRate') {
      try {
        const res = await api('/api/settings', { guides: { maxAutoPerMin: Number(e.target.value) } });
        S.guides = res.guides; e.target.value = S.guides.maxAutoPerMin;
        toast(`每分钟转交上限已设为 ${S.guides.maxAutoPerMin}`);
      } catch (err) { toast(err.message, 'err'); syncAutoControls(); }
    }
  });

  // 成员与分工管理：#modal 是常驻节点，只在这里委托一次，避免重复绑定
  $('#modal').addEventListener('click', async (e) => {
    const modal = $('#modal');
    if (modal.dataset.view !== 'manager') return;
    const mgBtn = e.target.closest('[data-mg]');
    if (mgBtn) {
      const row = mgBtn.closest('.mg-row');
      const a = agentOf(row?.dataset.agent);
      const act = mgBtn.dataset.mg;
      if (act === 'edit' && a) { openManagerModal(a.id); return; }
      if (act === 'cancel') { openManagerModal(null); return; }
      if (act === 'chat' && a) { closeModal(); openConv(a.id); return; }
      if (act === 'remove' && a) { if (await removeAgentFlow(a)) openManagerModal(null); return; }
      if (act === 'save' && a) { await saveManagerEdit(a, modal); return; }
      return;
    }
    if (e.target.closest('#mgQuick')) { openConnectModal(); return; }
    if (e.target.closest('#mgAdd')) { openAddAgentModal({ fromManager: true }); return; }
    const em = e.target.closest('#mgEmoji .emoji-opt');
    if (em && mgEdit) {
      mgEdit.emoji = em.dataset.emoji;
      $$('#mgEmoji .emoji-opt', modal).forEach((x) => x.classList.toggle('on', x.dataset.emoji === mgEdit.emoji));
      return;
    }
    const sw = e.target.closest('#mgColors .swatch');
    if (sw && mgEdit) {
      mgEdit.color = sw.dataset.color;
      $$('#mgColors .swatch', modal).forEach((x) => x.classList.toggle('on', x.dataset.color === mgEdit.color));
    }
  });
  $('#modal').addEventListener('change', (e) => {
    const modal = $('#modal');
    if (modal.dataset.view !== 'manager' || e.target.id !== 'mgAdapter' || !mgEdit) return;
    mgEdit.adapter = e.target.value;
    const opts = S.catalog[mgEdit.adapter] || [];
    const dl = $('#mgModelList', modal);
    if (dl) dl.innerHTML = opts.map((m) => `<option value="${esc(m)}"></option>`).join('');
    const mi = $('#mgModel', modal);
    if (mi) mi.value = opts[0] || '';
    const cf = $('#mgCmdField', modal);
    if (cf) cf.hidden = mgEdit.adapter !== 'cli';
  });

  // 弹层
  $('#modalMask').addEventListener('click', (e) => {
    if (e.target.id === 'modalMask' || e.target.closest('[data-close]')) closeModal();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!$('#modalMask').hidden) { closeModal(); return; }
    if (!$('#drawer').hidden) closeDrawer();
  });
}

/* ───────────── 启动 ───────────── */
async function boot() {
  bindGlobal();
  // 支持 ?pid=xxx 直链打开某个项目（便于从文档/脚本跳转；加载后会记进 localStorage 并清理地址栏）
  const qpid = new URLSearchParams(location.search).get('pid') || '';
  try {
    await loadState(qpid || S.pid);
    if (qpid) history.replaceState(null, '', location.pathname);
  } catch (e) { console.error(e); toast('加载状态失败：' + e.message, 'err'); }
  connectSSE();
  if (healthTimer) clearInterval(healthTimer);
  healthTimer = setInterval(refreshHealth, 12000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshHealth(); });
  setTimeout(refreshHealth, 1500);
}

boot();
