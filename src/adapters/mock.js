/**
 * 演示适配器：不调用任何外部服务，纯本地生成带角色风格的回复，
 * 用来验证面板交互、流式渲染、@ 转交链路。mock 角色的回复会按花名册顺序
 * 自动转交给下一位（受 maxDepth 约束），所以整条协作链路能跑起来看。
 */

const TEMPLATES = {
  architect: (ask, next) => `先对齐方案，再动手。针对「${ask}」我按依赖拆成三步：

1. **定边界** —— 明确输入输出、验收标准和不能碰的部分
2. **拆模块** —— 接口先行，实现后补，模块之间只通过约定通信
3. **留回退** —— 每一步都能单独验证，出问题可以局部回滚

风险点：需求里含糊的地方最容易返工，先让调研同学把事实钉死。

${next ? `@${next} 请按上面的拆分先推进你负责的部分，完成后把结论带回这里。` : ''}`,

  researcher: (ask, next) => `围绕「${ask}」做了核对，结论如下：

- 现有技术栈可以直接支撑，不需要引入新依赖
- 同类方案里，成熟做法是先做最小闭环，再补自动化
- 需要注意的约束：运行环境、权限边界、以及失败后的可恢复性

资料已整理成要点，可直接作为实现依据。

${next ? `@${next} 约束已确认，可以进入实现阶段。` : ''}`,

  coder: (ask, next) => `已按约定完成实现，改动集中在单个模块内：

\`\`\`
+ 实现主流程（含边界判断与错误处理）
+ 补充自测用例 3 条：正常路径 / 空输入 / 异常分支
~ 复用现有工具函数，未新增依赖
\`\`\`

自测结果：3/3 通过。已知取舍：为保持简单，暂未做并发优化。

${next ? `@${next} 改动已完成，请复核：重点看边界条件和错误处理。` : ''}`,

  reviewer: (ask, next) => `复核结论：**通过** ✅

- 逻辑与约定一致，边界条件有覆盖
- 错误处理没有吞异常，失败路径可观测
- 1 条可选建议：后续可以把重复的校验逻辑抽成公共函数

没有阻塞项。

${next ? `@${next} 复核通过，可以进入交付环节。` : ''}`,

  ops: (ask) => `交付检查清单已过一遍：

- 环境依赖齐全，配置项已对齐
- 启动 / 停止 / 回滚路径都验证过
- 监控与日志能定位问题，无遗留临时文件

本次任务闭环，可以验收。`,

  generic: (ask) => `收到，已完成「${ask}」这一步。

（当前是演示适配器，用来走通界面与转交链路；在列头把适配器换成 Codex / Claude / 通用 CLI 后，同一条指令会交给真实 Agent 执行。）`,
};

const ROLE_KEY = [
  [/架构|architect/i, 'architect'],
  [/调研|research/i, 'researcher'],
  [/工程|编码|开发|coder|dev/i, 'coder'],
  [/评审|review|reviewer/i, 'reviewer'],
  [/运维|交付|ops/i, 'ops'],
];

function pickKind(agent) {
  if (TEMPLATES[agent.id]) return agent.id;
  for (const [re, kind] of ROLE_KEY) if (re.test(`${agent.id} ${agent.name} ${agent.role}`)) return kind;
  return 'generic';
}

function excerpt(text, n = 34) {
  const t = String(text || '').replace(/\s+/g, ' ').replace(/^〔[^〕]*〕\s*/, '').trim();
  return t.length > n ? t.slice(0, n) + '…' : t || '当前任务';
}

export function run(ctx) {
  const { agent, project, ask, hop = 0, maxDepth = 2, cb } = ctx;
  let cancelled = false;
  let timer = null;

  const promise = new Promise((resolve) => {
    const timers = [];
    const later = (fn, ms) => {
      const t = setTimeout(() => { if (!cancelled) fn(); }, ms);
      timers.push(t);
    };
    const finish = (payload) => {
      timers.forEach(clearTimeout);
      resolve(payload);
    };

    const roster = project.agents || [];
    const myIdx = roster.findIndex((a) => a.id === agent.id);
    const nextAgent = myIdx >= 0 ? roster[(myIdx + 1) % roster.length] : null;
    const canHandoff = !!nextAgent && nextAgent.id !== agent.id && roster.length > 1;
    const kind = pickKind(agent);
    const text = TEMPLATES[kind](excerpt(ask), canHandoff ? nextAgent.id : null);
    const total = 500 + Math.min(900, text.length * 1.2);

    cb.onActivity?.('思考中');
    later(() => {
      cb.onTool?.(kind === 'coder' ? '写入文件 · 3 处' : kind === 'researcher' ? '检索资料 · 3 条' : '整理思路');
      cb.onActivity?.('生成回复');
    }, 260);

    // 按标点 / 换行切块，模拟打字流
    const chunks = text.match(/[\s\S]{1,6}(?:[，。；：、\n]|$)|[\s\S]{1,6}/g) || [text];
    let i = 0;
    let acc = '';
    const step = () => {
      const chunk = chunks[i++];
      if (chunk === undefined) {
        later(() => finish({ text, usage: { input_tokens: 0, output_tokens: 0, mock: true }, durationMs: total }), 40);
        return;
      }
      acc += chunk;
      cb.onDelta?.(chunk);
      later(step, 16 + Math.min(40, chunk.length * 4));
    };
    later(step, 420);
  });

  return {
    promise,
    kill() {
      cancelled = true;
      return true;
    },
  };
}
