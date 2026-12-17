/**
 * 开发用截图/诊断脚本（走 CDP，连本机 9333 端口的无头 Edge）
 *   node scripts/shot.mjs --out _shots/light.png --width 1500 --height 940 --theme light
 *   node scripts/shot.mjs --out _shots/dark.png  --theme dark --eval "document.querySelector('#btnTheme').click()"
 */
import fs from 'node:fs';
import path from 'node:path';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, cur, i, arr) => {
  if (cur.startsWith('--')) acc.push([cur.slice(2), arr[i + 1] && !arr[i + 1].startsWith('--') ? arr[i + 1] : 'true']);
  return acc;
}, []));

const CDP = process.env.CDP_URL || 'http://127.0.0.1:9333';
const URL_PAGE = args.url || 'http://127.0.0.1:4317/';
const W = Number(args.width || 1500);
const H = Number(args.height || 940);
const OUT = path.resolve(args.out || '_shots/shot.png');
const THEME = args.theme || 'light';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const targets = await (await fetch(`${CDP}/json/list`)).json();
const page = targets.find((t) => t.type === 'page');
if (!page) { console.error('no page target'); process.exit(1); }

const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
let seq = 0;
const pending = new Map();
const logs = [];
ws.onmessage = (m) => {
  const d = JSON.parse(m.data);
  if (d.id && pending.has(d.id)) { const { resolve, reject } = pending.get(d.id); pending.delete(d.id); d.error ? reject(new Error(d.error.message)) : resolve(d.result); return; }
  if (d.method === 'Runtime.consoleAPICalled') logs.push(`[console.${d.params.type}] ` + d.params.args.map((a) => a.value ?? a.description ?? '').join(' '));
  if (d.method === 'Runtime.exceptionThrown') logs.push('[exception] ' + (d.params.exceptionDetails.exception?.description || d.params.exceptionDetails.text));
};
const send = (method, params = {}) => new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params })); });

await send('Page.enable');
await send('Runtime.enable');
if (args.fresh) {
  try { await send('Storage.clearDataForOrigin', { origin: new URL(URL_PAGE).origin, storageTypes: 'local_storage' }); } catch { /* ignore */ }
}
await send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1, mobile: false });
await send('Page.navigate', { url: URL_PAGE });
await sleep(2600);
if (THEME === 'dark') { await send('Runtime.evaluate', { expression: "document.documentElement.setAttribute('data-theme','dark')" }); }
if (args.eval) {
  const r = await send('Runtime.evaluate', { expression: args.eval, awaitPromise: true, returnByValue: true, userGesture: true });
  if (r.exceptionDetails) console.log('EVAL_ERR', r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  else if (r.result?.value !== undefined) console.log('EVAL', typeof r.result.value === 'string' ? r.result.value : JSON.stringify(r.result.value));
  await sleep(Number(args.wait || 900));
}
await sleep(300);

const diag = await send('Runtime.evaluate', {
  returnByValue: true,
  expression: `(() => {
    const vw = innerWidth, de = document.documentElement;
    const over = [...document.querySelectorAll('*')].filter(el => {
      if (el.closest('.chat-body') || el.closest('.drawer') || el.closest('.conv-list') || el.closest('.toasts')) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.right > vw + 1;
    }).slice(0, 10).map(el => el.tagName + '.' + String(el.className).slice(0, 36) + ' right=' + Math.round(el.getBoundingClientRect().right));
    const q = s => document.querySelector(s);
    const chat = q('.chat') ? q('.chat').getBoundingClientRect() : null;
    return JSON.stringify({ vw, docSW: de.scrollWidth, docCW: de.clientWidth, bodySW: document.body.scrollWidth, over,
      railW: q('.rail')?.offsetWidth, sideW: q('.sidebar')?.offsetWidth, chatW: chat ? Math.round(chat.width) : null,
      headH: q('.chat-head')?.offsetHeight, convItems: document.querySelectorAll('.conv-item').length,
      feedNodes: document.querySelectorAll('.chat-inner > *').length,
      active: q('.conv-item.active')?.dataset.conv || null,
      msgBubbles: document.querySelectorAll('.bubble').length, draftSlots: document.querySelectorAll('[data-draft]').length });
  })()`,
});
console.log('DIAG', diag.result.value);
if (logs.length) console.log('LOGS\n' + logs.join('\n')); else console.log('LOGS none');

const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, Buffer.from(shot.data, 'base64'));
console.log('SAVED', OUT, fs.statSync(OUT).size, 'bytes');

// 可选的第二步：继续交互后再截一张（同一页面会话内，便于验证流式/未读等瞬时状态）
if (args.out2) {
  if (args.eval2) { await send('Runtime.evaluate', { expression: args.eval2, awaitPromise: true }); }
  await sleep(Number(args.wait2 || 900));
  const diag2 = await send('Runtime.evaluate', {
    returnByValue: true,
    expression: `JSON.stringify({ active: document.querySelector('.conv-item.active')?.dataset.conv || null,
      convItems: [...document.querySelectorAll('.conv-item')].map(el => ({ c: el.dataset.conv, badge: el.querySelector('.conv-badge')?.textContent || '', prev: (el.querySelector('.conv-prev')?.textContent || '').slice(0, 22) })),
      bubbles: document.querySelectorAll('.bubble').length, drafts: document.querySelectorAll('[data-draft]').length,
      title: document.title })`,
  });
  console.log('DIAG2', diag2.result.value);
  const OUT2 = path.resolve(args.out2);
  const shot2 = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  fs.writeFileSync(OUT2, Buffer.from(shot2.data, 'base64'));
  console.log('SAVED', OUT2, fs.statSync(OUT2).size, 'bytes');
}
ws.close();
process.exit(0);
