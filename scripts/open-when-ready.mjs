// 等本地服务就绪后再打开浏览器（供 启动面板.bat 调用）
const url = process.argv[2] || 'http://127.0.0.1:4317';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

for (let i = 0; i < 80; i++) {
  try {
    const r = await fetch(`${url}/api/state`);
    if (r.ok) {
      const { spawn } = await import('node:child_process');
      if (process.platform === 'win32') {
        spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
      } else if (process.platform === 'darwin') {
        spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
      } else {
        spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
      }
      break;
    }
  } catch { /* 服务还没起来，继续等 */ }
  await sleep(400);
}
