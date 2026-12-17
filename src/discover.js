/**
 * 本机直连目标发现（v2）：
 * 只列出面板能「直接拉起 / 续接会话」的 Agent 通道，不再提供桌面窗口经共享工作区文件收发的伪成员：
 *   - Codex CLI（exec --json / resume）
 *   - Claude Code（-p stream-json / --resume）
 *   - DSH · DeepSeek Harness（桌面版内置 headless runner，Electron Node 模式直连）
 *   - WorkBuddy（安装包内置 codebuddy CLI，-p stream-json 直连）
 * 每个通道返回一张卡：{ key, label, adapter, mode, available, version, note, how, suggest, connected[] }
 * 点「直连」由 /api/connect 直接加入为对应 adapter 的成员；之后所有指令在面板内直接调度，无需切换窗口。
 */

const DIRECT_PRESETS = [
  {
    key: 'codex-cli', adapter: 'codex', label: 'Codex CLI', mode: 'cli',
    suggest: {
      id: 'codex', name: 'Codex', emoji: '⚡', color: 'blue',
      role: '编码实现 · 自测',
      duty: '负责在项目工作目录里写代码、跑测试与修复缺陷；改动集中在约定范围内，完成后把改动摘要与验证结果交给队友复核。',
    },
    how: (a) => `直连 Codex CLI${a.bin ? '（' + a.bin.split(/[\\/]/).pop() + '）' : ''}：直接拉起 exec --json 并自动续接 thread，无需打开任何窗口。`,
  },
  {
    key: 'claude-cli', adapter: 'claude', label: 'Claude Code', mode: 'cli',
    suggest: {
      id: 'claude', name: 'Claude', emoji: '🧠', color: 'amber',
      role: '分析 · 评审 · 文档',
      duty: '负责代码评审、方案分析与文档撰写；只提可执行的评审意见，不直接改数据库迁移脚本，有阻塞项就 @对应负责人 返工。',
    },
    how: (a) => `直连 Claude Code${a.bin ? '（' + a.bin.split(/[\\/]/).pop() + '）' : ''}：-p stream-json 逐 token 流式输出，会话自动续接。`,
  },
  {
    key: 'dsh', adapter: 'dsh', label: 'DSH · DeepSeek Harness', mode: 'headless',
    suggest: {
      id: 'dsh', name: 'DSH', emoji: '🐋', color: 'blue',
      role: 'DeepSeek Harness · 方案与实现',
      duty: '负责方案设计、实现与验证；完成后把结论与交付物路径写清楚，需要队友接力时单独起一行 @队友id。',
    },
    how: (a) => `直连 DSH 桌面版内置 headless runner（--profile headless --json，Electron Node 模式）：不经窗口、不复制开场指令，会话用 --session-id 续接${a.version ? ' · v' + a.version : ''}。`,
  },
  {
    key: 'workbuddy', adapter: 'workbuddy', label: 'WorkBuddy', mode: 'builtin-cli',
    suggest: {
      id: 'workbuddy', name: 'WorkBuddy', emoji: '🦊', color: 'lime',
      role: 'WorkBuddy 直连 · 日常协作',
      duty: '在 WorkBuddy 运行时里负责资料整理、文档与协作事务；完成后把结论写清楚，需要队友接力时单独起一行 @队友id。',
    },
    how: (a) => `直连 WorkBuddy 安装包内置 codebuddy CLI（-p stream-json）：会话自动续接，无需打开 WorkBuddy 窗口；若提示未登录需在终端完成一次 /login${a.version ? ' · CLI v' + a.version : ''}。`,
  },
];

export function discoverAgents({ config, adapters, catalog, project }) {
  const cards = [];
  const connectedOf = (key, adapter) => (project?.agents || [])
    .filter((a) => a.via === key || (a.adapter === adapter && !a.via))
    .map((a) => a.id);

  for (const p of DIRECT_PRESETS) {
    const a = adapters[p.adapter] || { ok: false, bin: '', version: '' };
    const avail = !!a.ok;
    let note = '';
    if (!avail) {
      note = p.adapter === 'dsh'
        ? '未检测到 DeepSeek Harness：请安装 DSH 桌面版，或在 data/config.json 的 adapters.dsh 配置 bin（DeepSeek Harness.exe）与 script。'
        : p.adapter === 'workbuddy'
          ? '未检测到 WorkBuddy 内置 CLI：请确认已安装 WorkBuddy 桌面版，或在 data/config.json 的 adapters.workbuddy 配置 bin（node.exe）与 script（codebuddy）。'
          : `未检测到 ${p.label} 可执行文件；请先安装，或在 data/config.json 配置 adapters.${p.adapter}.bin`;
    }
    cards.push({
      key: p.key, label: p.label, adapter: p.adapter, mode: p.mode,
      available: avail, version: a.version || '', note, how: p.how(a),
      suggest: { ...p.suggest, model: (catalog?.[p.adapter] || [])[0] || '', cliCommand: '' },
      connected: connectedOf(p.key, p.adapter),
    });
  }
  return cards;
}

export function findCard(cards, key) {
  return (cards || []).find((c) => c.key === key) || null;
}
