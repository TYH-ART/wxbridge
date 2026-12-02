// This document runs inside the card iframe. Obsidian only renders standard Markdown HTML.
export function videoCardPage(token: string, nonce: string): string {
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<style nonce="${nonce}">
*{box-sizing:border-box}html,body{height:100%;margin:0;background:#191919;color:white;font:14px system-ui}
button,video{width:100%;height:100%;display:block}button{border:0;padding:0;position:relative;cursor:pointer;color:white;background:transparent}
img{width:100%;height:100%;object-fit:contain;display:block}.icon{position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);border:1px solid white;border-radius:50%;width:36px;height:36px;display:grid;place-items:center;background:#0006;font:24px system-ui}
time{position:absolute;bottom:6px;right:8px;text-shadow:0 1px 3px black;font-weight:600}video{object-fit:contain}
[hidden]{display:none}output{position:absolute;bottom:0;left:0;right:0;padding:4px;background:#222e;text-align:center;pointer-events:none}
</style>
<button type="button" aria-label="加载并播放原视频"><img hidden alt=""><span class="icon" aria-hidden="true">↓</span><time></time></button>
<video hidden controls playsinline preload="none"></video><output hidden role="status"></output>
<script nonce="${nonce}">
const button = document.querySelector('button'), video = document.querySelector('video');
const status = document.querySelector('output'), image = document.querySelector('img');
const options = new URLSearchParams(location.hash.slice(1));
const poster = options.get('poster');
if (poster && /^[A-Za-z0-9+/]+=*$/.test(poster)) { image.src = 'data:image/jpeg;base64,' + poster; image.hidden = false; }
const seconds = Number(options.get('seconds'));
if (Number.isFinite(seconds) && seconds > 0) document.querySelector('time').textContent = Math.floor(seconds/60) + ':' + String(Math.floor(seconds)%60).padStart(2,'0');
let activated = false, pulse;
function request(action, keepalive = false) {
  return fetch('/' + action + '/${token}', { method:'POST', headers:{'X-WxBridge-Save':'1'}, keepalive })
    .then(response => { if (!response.ok) throw Error(); });
}
function syncError() { status.hidden = false; status.textContent = '同步请求失败，请检查与 Mac 的连接。'; }
function finish() {
  if (!activated) return;
  activated = false;
  clearInterval(pulse);
  void request('save', true).catch(syncError);
}
button.addEventListener('click', () => {
  if (activated) return;
  activated = true;
  status.hidden = true;
  button.hidden = true;
  video.hidden = false;
  video.src = '/original/${token}';
  void video.play().catch(() => { if (video.error) showRetry(); });
  void request('viewing').catch(syncError);
  pulse = setInterval(() => { void request('viewing').catch(syncError); }, 15000);
});
function showRetry() {
  finish();
  video.hidden = true;
  button.hidden = false;
  status.textContent = '无法播放，点中央按钮重试'; status.hidden = false;
}
video.addEventListener('error', showRetry);
video.addEventListener('pause', finish);
video.addEventListener('ended', finish);
window.addEventListener('pagehide', finish);
</script></html>`;
}
