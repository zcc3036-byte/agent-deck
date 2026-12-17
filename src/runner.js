import { ADAPTERS } from './adapters/index.js';
import { uid } from './util.js';
import { appendWorklog } from './workspace.js';

const MENTION_LINE = /^(?:\*\*)?@([A-Za-z][A-Za-z0-9_-]{1,15})(?:\*\*)?\s*[:：,，]?\s*(.+)$/;
const DEDUPE_MS = 15000;

/**
 * Deck：调度内核
 * - 每个 Agent 一条独立队列：跨 Agent 并行、同 Agent 串行
 * - 适配器统一回调：onSession / onDelta / onTool / onActivity
 * - 解析回复中以 @id 开头的独立行 → 生成 notify 事件 → 投递给对方
 * - 护栏：转交层数上限、重复转交去重、每分钟限流（触发即自动暂停自动转交）
 */
export class Deck {
  constructor({ config, store, broadcast }) {
    this.config = config;
    this.store = store;
    this.broadcast = broadcast;
    this.adapters = {};
    this.runtime = new Map();      // `${pid}:${aid}` -> { status, queue, run }
    this.recent = new Map();       // 去重表
    this.budget = new Map();       // pid -> [ts]
  }

  setAdapters(status) {
    this.adapters = status || {};
  }

  rt(pid, aid) {
    const key = `${pid}:${aid}`;
    if (!this.runtime.has(key)) this.runtime.set(key, { status: 'idle', queue: [], run: null });
    return this.runtime.get(key);
  }

  snapshot(pid) {
    const out = {};
    const proj = this.store.get(pid);
    if (!proj) return out;
    for (const a of proj.state.agents) {
      const r = this.rt(pid, a.id);
      out[a.id] = {
        status: r.status, queued: r.queue.length,
        attempt: r.run?.job?.attempt || 0,
        lastActivityAt: r.run?.lastActivityAt || 0,
        timedOut: !!(r.run?.timedOut),
        lastOkAt: r.lastOkAt || 0, lastErrorAt: r.lastErrorAt || 0, lastError: r.lastError || '',
      };
    }
    return out;
  }

  emit(pid, ev) {
    const full = this.store.append(pid, ev);
    this.broadcast(full);
    return full;
  }

  emitLive(pid, ev) {
    this.broadcast({ ts: Date.now(), pid, ...ev });
  }

  // ───────────────────── 用户指令 ─────────────────────

  /** 解析用户输入里任意位置出现的 @id（支持 @all） */
  findMentions(state, text) {
    const out = [];
    const re = /@([A-Za-z][A-Za-z0-9_-]{1,15})/g;
    let m;
    while ((m = re.exec(String(text || '')))) {
      const key = m[1].toLowerCase();
      if (['all', 'everyone'].includes(key)) {
        for (const a of state.agents) if (!out.includes(a.id)) out.push(a.id);
        continue;
      }
      const t = state.agents.find((a) => a.id.toLowerCase() === key);
      if (t && !out.includes(t.id)) out.push(t.id);
    }
    return out;
  }

  dispatch(pid, { to, text }) {
    const proj = this.store.require(pid);
    const state = proj.state;
    const body = String(text || '').trim().slice(0, 8000);
    if (!body) throw new Error('指令内容不能为空');
    const list = (Array.isArray(to) ? to : [to]).filter((id, i, arr) => id && arr.indexOf(id) === i && state.agents.some((a) => a.id === id));
    if (!list.length) throw new Error('请选择要接收指令的 Agent');

    const mentioned = this.findMentions(state, body);
    for (const t of list) {
      this.emit(pid, { type: 'user_message', to: t, text: body, mentions: mentioned.filter((m) => m !== t) });
      appendWorklog(state, { actor: `用户 → @${t}`, action: '指令', text: body });
    }
    for (const t of list) {
      this.enqueue(pid, t, { text: body, from: 'user', hop: 0, via: 'direct' });
    }
    // 文本里 @ 到的其他 Agent：作为用户发起的 notify 投递（不受自动转交开关影响）
    for (const m of mentioned) {
      if (list.includes(m)) continue;
      this.emit(pid, { type: 'notify', from: 'user', to: m, text: body, via: 'mention', hop: 1 });
      appendWorklog(state, { actor: `用户 → @${m}`, action: '@ 提及', text: body });
      this.enqueue(pid, m, { text: body, from: 'user', hop: 1, via: 'mention' });
    }
    return { targets: list, mentioned };
  }

  // ───────────────────── 队列与执行 ─────────────────────

  enqueue(pid, aid, job) {
    const proj = this.store.get(pid);
    const agent = proj?.state.agents.find((a) => a.id === aid);
    if (!agent) return;
    const r = this.rt(pid, aid);
    const j = { id: job.id || uid('job'), hop: job.hop || 0, from: job.from || 'user', via: job.via || 'direct', text: job.text, attempt: job.attempt || 0 };
    if (r.run) {
      r.queue.push(j);
      r.status = 'queued';
      this.emitLive(pid, { type: 'agent_status', agentId: aid, status: 'queued', queued: r.queue.length });
      return;
    }
    this.start(pid, agent, j);
  }

  async start(pid, agent, job) {
    const proj = this.store.require(pid);
    const r = this.rt(pid, agent.id);
    const runId = uid('run');
    const run = {
      id: runId, job, handle: null, cancelled: false, text: '', tools: [], resolvedModel: '',
      startedAt: Date.now(), lastActivityAt: Date.now(), timer: null, timedOut: false, watchdogKill: false,
    };
    r.run = run;
    r.status = 'running';
    this.emitLive(pid, {
      type: 'agent_status', agentId: agent.id, status: 'running', queued: r.queue.length, runId,
      attempt: job.attempt || 0,
    });

    // 看门狗参数：连续 idleTimeoutMs 无任何活动（文本/工具/思考）就判定卡死。
    // 每次活动把截止时间往后推（无进展超时），避免误杀正在正常干活的长任务。
    const idleFloor = Math.max(1, Number(this.config.runner?.minIdleMs) || 30000); // 生产下限，测试可调低
    const idleMs = Math.max(idleFloor, Number(this.config.runner?.idleTimeoutMs) || 600000);
    const idleMin = Math.max(1, Math.round(idleMs / 60000));
    const maxRetries = Math.max(0, Number(this.config.runner?.maxRetries) ?? 2);

    const adapterId = ADAPTERS[agent.adapter] ? agent.adapter : 'mock';
    const adapter = ADAPTERS[adapterId];
    const ctxText = this.buildContext(proj.state, agent);

    let prompt = '';
    if (job.from && job.from !== 'user') {
      const fromAgent = proj.state.agents.find((a) => a.id === job.from);
      prompt += `〔来自 @${fromAgent?.name || job.from}（@${job.from}）的${job.via === 'mention' ? '@ 提及' : '转交'}〕\n`;
    }
    prompt += job.text;

    const isFirst = !agent.sessionId;
    // 没有独立 system prompt 注入位的直连适配器：在首轮把团队上下文拼进提示词
    if (['codex', 'dsh', 'workbuddy'].includes(adapterId) && isFirst) {
      prompt = `【调度台上下文 · 仅首轮】\n${ctxText}\n\n---\n\n${prompt}`;
    }

    // 每次真实活动都给看门狗续期（无进展超时）
    const touch = () => {
      if (run.cancelled || run.timedOut) return;
      run.lastActivityAt = Date.now();
      if (run.timer) clearTimeout(run.timer);
      run.timer = setTimeout(() => {
        if (run.cancelled || run.timedOut) return;
        run.timedOut = true;
        const el = Math.max(1, Math.round((Date.now() - run.startedAt) / 60000));
        this.emitLive(pid, { type: 'agent_status', agentId: agent.id, status: 'stalled', runId, attempt: job.attempt || 0 });
        this.emit(pid, {
          type: 'system', scope: agent.id, tone: 'warn',
          text: `⏱ @${agent.id} 连续 ${idleMin} 分钟无进展（本次已运行 ${el} 分钟），判定卡死并终止进程；${(job.attempt || 0) < maxRetries ? `将重置会话后自动重试（第 ${(job.attempt || 0) + 1}/${maxRetries} 次）。` : '重试次数已用尽。'}`,
        });
        try { run.handle?.kill?.(); } catch { /* ignore */ }
      }, idleMs);
    };
    touch(); // 从任务启动即开始计时

    let res;
    try {
      const handle = adapter.run({
        agent, project: proj.state, prompt, ask: job.text, system: ctxText,
        isFirst, hop: job.hop, maxDepth: this.config.guides.maxDepth,
        config: this.config, bin: this.adapters[adapterId]?.bin || '',
        adapterInfo: this.adapters[adapterId] || {},
        cb: {
          onSession: (sid) => {
            if (!sid) return;
            const cur = this.store.get(pid)?.state.agents.find((a) => a.id === agent.id);
            if (cur && cur.sessionId !== sid) {
              cur.sessionId = sid;
              this.store.saveState(pid);
              this.emitLive(pid, { type: 'session', agentId: agent.id, sessionId: sid });
            }
          },
          onDelta: (d) => {
            if (run.cancelled || !d) return;
            touch();
            run.text += d;
            this.broadcast({ type: 'agent_delta', pid, agentId: agent.id, runId, delta: d });
          },
          onTool: (label) => {
            if (run.cancelled || !label) return;
            touch();
            if (!run.tools.includes(label)) {
              run.tools.push(label);
              if (run.tools.length > 6) run.tools.shift();
            }
            this.broadcast({ type: 'agent_activity', pid, agentId: agent.id, runId, label });
          },
          onActivity: (label) => {
            if (run.cancelled) return;
            touch();
            this.broadcast({ type: 'agent_activity', pid, agentId: agent.id, runId, activity: label });
          },
          onMeta: (m) => {
            if (m?.model) run.resolvedModel = m.model;
          },
        },
      });
      run.handle = handle;
      res = await handle.promise;
    } catch (e) {
      res = { text: '', error: String(e?.message || e) };
    }

    // 被手动停止：调用方已清理 runtime，这里静默退出
    if (run.cancelled) return;
    if (run.timer) { clearTimeout(run.timer); run.timer = null; }

    // ── 看门狗超时处理：kill 后进程 close 产出的 res 不作数，改为「重置会话 + 队首重试」──
    let skipResult = false;
    if (run.timedOut) {
      const attempt = job.attempt || 0;
      if (attempt < maxRetries) {
        // 坏会话是常见卡死原因：清掉 sessionId，重试时启用全新会话并重新注入团队上下文
        try {
          const cur = this.store.get(pid)?.state.agents.find((a) => a.id === agent.id);
          if (cur && cur.sessionId) {
            cur.sessionId = '';
            this.store.saveState(pid);
            this.emitLive(pid, { type: 'session', agentId: agent.id, sessionId: '' });
          }
        } catch { /* ignore */ }
        // 重试任务入队首：finally 会立即从队首取出执行，因此不跳过、且优先于后面排队的消息
        r.queue.unshift({ ...job, id: uid('job'), attempt: attempt + 1 });
        r.status = 'queued';
        this.emitLive(pid, { type: 'agent_status', agentId: agent.id, status: 'queued', queued: r.queue.length, retry: attempt + 1 });
        skipResult = true; // 不写本次超时残留结果；finally 照常取出重试任务
      } else {
        // 重试次数用尽：作为明确错误走正常错误流程，释放队列给后续消息
        res = { text: '', error: `⏱ @${agent.id} 连续 ${idleMin} 分钟无进展，已终止并重试 ${maxRetries} 次仍卡死，放弃本条任务并继续后续消息。` };
      }
    }

    // 记录最近一次调用结果（供成员连通性标识判断「上次调用失败」）
    if (!skipResult) {
      if (res?.error) {
        r.lastErrorAt = Date.now();
        r.lastError = String(res.error).slice(0, 300);
      } else {
        r.lastOkAt = Date.now();
        r.lastError = '';
      }
    }

    try {
      if (skipResult) {
        // 由 finally 调度队首的重试任务
      } else if (res?.error) {
        const errMsg = String(res.error);
        this.emit(pid, { type: 'agent_error', agentId: agent.id, runId, message: errMsg, model: run.resolvedModel || agent.model, adapter: adapterId });
        appendWorklog(proj.state, { actor: `@${agent.id}`, action: '错误', text: errMsg, extra: `${adapterId}${agent.model ? ' · ' + agent.model : ''}` });
      } else {
        const text = String(res?.text || run.text || '').trim() || '（无文本输出）';
        const candidates = this.parseHandoffs(proj.state, agent.id, text);
        const state = proj.state;
        const delivered = candidates.filter((c) => this.checkHandoff(pid, agent.id, c.to, job.hop + 1, c.text).ok);
        this.emit(pid, {
          type: 'agent_message', agentId: agent.id, runId, text,
          model: run.resolvedModel || agent.model || '', adapter: adapterId,
          durationMs: res?.durationMs || Date.now() - run.startedAt,
          usage: res?.usage || null,
          notified: delivered.map((d) => d.to),
        });
        appendWorklog(proj.state, {
          actor: `@${agent.id}`, action: '回复', text,
          extra: `${adapterId}${(run.resolvedModel || agent.model) ? ' · ' + (run.resolvedModel || agent.model) : ''}`,
        });
        for (const c of candidates) this.handoff(pid, { from: agent.id, to: c.to, text: c.text, hop: job.hop + 1 });
      }
    } finally {
      if (r.run === run) {
        r.run = null;
        if (r.queue.length) {
          const next = r.queue.shift();
          this.start(pid, agent, next);
        } else {
          r.status = 'idle';
          this.emitLive(pid, { type: 'agent_status', agentId: agent.id, status: 'idle', queued: 0 });
        }
      }
    }
  }

  // ───────────────────── 转交与护栏 ─────────────────────

  /** 只认「独立成行、以 @id 开头」的提及，避免正文里随口提到队友就触发转交 */
  parseHandoffs(state, selfId, text) {
    const out = [];
    const seen = new Set();
    for (const raw of String(text || '').split(/\r?\n/)) {
      const line = raw.replace(/^\s*(?:[-*+]\s+)?/, '').trim();
      const m = line.match(MENTION_LINE);
      if (!m) continue;
      const key = m[1].toLowerCase();
      const rest = m[2].trim();
      if (!rest) continue;
      let targets = [];
      if (['all', 'everyone'].includes(key)) {
        targets = state.agents.filter((a) => a.id !== selfId).map((a) => a.id);
      } else {
        const t = state.agents.find((a) => a.id.toLowerCase() === key);
        if (t && t.id !== selfId) targets = [t.id];
      }
      for (const to of targets) {
        const k = `${to}|${rest.slice(0, 80)}`;
        if (seen.has(k)) continue;
        seen.add(k);
        out.push({ to, text: rest });
      }
    }
    return out;
  }

  checkHandoff(pid, from, to, hop, text) {
    const proj = this.store.get(pid);
    const st = proj?.state;
    const g = this.config.guides;
    const toAgent = st?.agents.find((a) => a.id === to);
    if (!toAgent || to === from) return { ok: false, reason: 'unknown' };
    if (!st.settings.autoRoute) return { ok: false, reason: 'paused', msg: `自动转交已暂停：@${from} → @${to} 的转交未发出` };
    if (hop > g.maxDepth) return { ok: false, reason: 'depth', msg: `已达最大转交层数（${g.maxDepth} 层），@${from} → @${to} 的转交被拦截，防止无限接力` };
    const now = Date.now();
    const dkey = `${pid}|${from}|${to}|${String(text).slice(0, 80)}`;
    if (now - (this.recent.get(dkey) || 0) < DEDUPE_MS) return { ok: false, reason: 'dedupe', msg: `忽略重复转交：@${from} → @${to}（${Math.round(DEDUPE_MS / 1000)} 秒内相同内容）` };
    const arr = (this.budget.get(pid) || []).filter((t) => now - t < g.windowSec * 1000);
    if (arr.length >= g.maxAutoPerMin) return { ok: false, reason: 'rate', msg: `自动转交触发限流（${g.windowSec} 秒内超过 ${g.maxAutoPerMin} 次），已自动暂停自动转交，请确认后重新开启` };
    return { ok: true };
  }

  handoff(pid, { from, to, text, hop }) {
    const check = this.checkHandoff(pid, from, to, hop, text);
    const proj = this.store.get(pid);
    if (!proj) return false;
    if (!check.ok) {
      if (check.reason === 'rate') {
        this.store.updateProject(pid, { settings: { autoRoute: false } });
        this.broadcast({ type: 'settings', pid, settings: proj.state.settings });
      }
      if (check.msg) this.emit(pid, { type: 'system', tone: 'warn', scope: to, text: check.msg });
      return false;
    }
    const now = Date.now();
    const arr = (this.budget.get(pid) || []).filter((t) => now - t < this.config.guides.windowSec * 1000);
    arr.push(now);
    this.budget.set(pid, arr);
    this.recent.set(`${pid}|${from}|${to}|${String(text).slice(0, 80)}`, now);

    this.emit(pid, { type: 'notify', from, to, text, via: 'handoff', hop });
    appendWorklog(proj.state, { actor: `@${from} → @${to}`, action: '转交', text, extra: `第 ${hop} 层` });
    this.enqueue(pid, to, { text, from, hop, via: 'handoff' });
    return true;
  }

  // ───────────────────── 控制操作 ─────────────────────

  stop(pid, aid) {
    const r = this.rt(pid, aid);
    r.queue = [];
    if (r.run) {
      r.run.cancelled = true;
      try { r.run.handle?.kill?.(); } catch { /* ignore */ }
      r.run = null;
      this.emit(pid, { type: 'system', tone: 'info', scope: aid, text: `⏹ 已停止 @${aid} 的当前运行，并清空排队` });
    }
    r.status = 'idle';
    this.emitLive(pid, { type: 'agent_status', agentId: aid, status: 'idle', queued: 0 });
  }

  reset(pid, aid) {
    const proj = this.store.require(pid);
    const agent = proj.state.agents.find((a) => a.id === aid);
    if (!agent) throw new Error(`Agent 不存在：${aid}`);
    this.stop(pid, aid);
    agent.sessionId = '';
    this.store.saveState(pid);
    this.emit(pid, { type: 'system', tone: 'info', scope: aid, text: `↺ @${aid} 的会话已重置，下一条指令将开启新会话` });
  }

  buildContext(state, agent) {
    const oneLine = (s, n) => {
      const t = String(s || '').replace(/\s+/g, ' ').trim();
      return t.length > n ? t.slice(0, n) + '…' : t;
    };
    const roster = state.agents.map((a) => {
      const line = `- @${a.id} · ${a.name}${a.role ? ' · ' + a.role : ''}`;
      return a.duty ? `${line} —— ${oneLine(a.duty, 56)}` : line;
    }).join('\n');
    return [
      `你是「${agent.name}」（@${agent.id}），在项目「${state.name}」中担任：${agent.role || '团队成员'}。`,
      agent.duty
        ? `你的职责范围与边界（由项目管理员配置，优先遵守）：\n${agent.duty}`
        : '你的职责范围：未单独配置，按角色标签与用户指令理解；不确定时先向用户确认分工。',
      `项目工作目录：${state.cwd}`,
      '共享工作区说明：项目目录只是大家共同的工作区，.agentdeck/WORKLOG.md 由调度台自动记录「谁做了什么」（指令 / 回复 / 转交 / 错误）；它不承担消息收发，所有任务都由面板通过直连适配器下发给成员，不需要人工切换窗口或粘贴开场指令。',
      state.brief ? `项目简报：\n${state.brief}` : '',
      `同项目队友与分工（不要重复别人负责的部分）：\n${roster}`,
      '',
      '协作规则（由多 Agent 调度台注入）：',
      '1. 只做属于你职责范围的部分，结论具体、可执行；完成后给出明确结论与交付物路径。',
      '2. 需要队友接力时：先判断哪一块归谁负责，再单独起一行，以 @队友id 开头，后面写清要对方做什么，例如：',
      '   @coder 请实现 /login 接口，入参 phone、code，返回 token，并附自测结果。',
      '   只有这种「独立成行、以 @id 开头」的行会被调度台自动转交；把 @xxx 写在正文中间不会触发。',
      '3. 不要 @ 自己；需要全员知晓时，单独一行写 @all 内容。',
      '4. 收到队友转交时，直接推进你负责的部分并简短说明结论；如果事项不在你的职责范围，转交给负责的队友并说明原因。',
      '5. 用户指令与项目管理员对分工的调整优先级最高。',
    ].filter((x) => x !== '').join('\n');
  }
}
