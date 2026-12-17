// 通用 CLI 适配器测试桩：从 stdin 读提示词，打印模型与提示词开头
let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { raw += d; });
process.stdin.on('end', () => {
  const i = process.argv.indexOf('--model');
  const model = i > -1 ? process.argv[i + 1] : '(none)';
  const flat = raw.replace(/\s+/g, ' ').trim();
  console.log(`[echo-agent] model=${model} ｜ 收到 ${raw.length} 字，开头：${flat.slice(0, 48)}`);
});
