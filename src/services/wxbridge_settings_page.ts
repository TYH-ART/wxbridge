export const settingsPage = `<!doctype html>
<html lang="zh-CN" data-theme="dark">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>WxBridge · 厂商管理</title>
<style>
:root { color-scheme:dark; --bg:#12171e; --panel:#1a222c; --raised:#212c37; --line:#30404c; --fg:#eef4f7; --muted:#a1b2bd; --accent:#86ddcf; --deep:#153d39; --danger:#ffb3af; }
* { box-sizing:border-box; }
[hidden] { display:none !important; }
body { margin:0; min-width:310px; background:var(--bg); color:var(--fg); font:14px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif; }
button, input, select { font:inherit; }
button { cursor:pointer; white-space:nowrap; }
button:disabled { opacity:.5; cursor:default; }
button:focus-visible, input:focus-visible, select:focus-visible, summary:focus-visible { outline:2px solid var(--accent); outline-offset:3px; }
button, input, select { border:1px solid var(--line); border-radius:8px; }
button { color:var(--fg); background:#202b35; min-height:36px; padding:6px 12px; }
button:hover:enabled { background:#2a3944; }
.primary { background:var(--accent); border-color:transparent; color:#102723; font-weight:670; }
.primary:hover:enabled { background:#adf4e9; }
.ghost { background:transparent; border-color:transparent; color:var(--muted); }
.ghost:hover:enabled { color:var(--fg); }
.danger { color:var(--danger); }
h1,h2,h3,p { margin:0; }
.topbar { height:62px; border-bottom:1px solid var(--line); background:#171e27; }
.brand { width:min(1120px,100% - 64px); height:100%; margin:auto; display:flex; align-items:center; gap:10px; font-size:16px; font-weight:700; letter-spacing:-.015em; }
.brand svg { color:var(--accent); }
.layout { width:min(1120px,100% - 64px); margin:46px auto; display:grid; grid-template-columns:200px minmax(0,1fr); gap:36px; }
aside { padding-top:4px; }
.nav { display:grid; gap:6px; }
.nav button { display:flex; gap:10px; align-items:center; text-align:left; background:transparent; border-color:transparent; color:var(--muted); padding:10px 12px; }
.nav button[aria-current="page"] { background:var(--deep); border-color:#2b514c; color:var(--accent); }
.icon { width:18px; height:18px; flex:none; stroke:currentColor; fill:none; stroke-width:1.7; stroke-linecap:round; stroke-linejoin:round; }
.head { display:flex; justify-content:space-between; align-items:start; gap:14px; margin-bottom:24px; }
.head h1 { font-size:31px; letter-spacing:-.045em; line-height:1.15; }
.head p { color:var(--muted); margin-top:8px; }
.head .primary { padding:8px 14px; min-height:40px; }
.providers { border:1px solid var(--line); border-radius:13px; overflow:hidden; background:var(--panel); }
.provider-row { display:grid; grid-template-columns:42px minmax(0,1fr) auto; gap:12px; align-items:center; padding:14px 16px; }
.provider-row + .provider-row { border-top:1px solid var(--line); }
.provider-row.selected { background:#1c2c30; }
.provider-icon { width:42px; height:42px; display:grid; place-items:center; background:#2b3946; border:1px solid #40505d; color:#e3edf1; border-radius:11px; font-weight:680; font-size:13px; flex:none; }
.selected .provider-icon { background:#20443c; border-color:#315a4e; color:var(--accent); }
.name { font-size:15px; overflow-wrap:anywhere; }
.meta { color:var(--muted); margin-top:2px; font-size:12px; overflow-wrap:anywhere; }
.row-actions { display:flex; align-items:center; justify-content:end; gap:4px; flex-wrap:wrap; }
.row-actions button { min-height:34px; }
.status-pill { display:inline-flex; align-items:center; gap:6px; padding:3px 8px; color:var(--accent); font-size:12px; border:1px solid #36534e; border-radius:999px; white-space:nowrap; }
.status-pill::before { content:""; width:6px; height:6px; border-radius:100%; background:currentColor; }
.empty { padding:28px 18px; color:var(--muted); }
.feedback { min-height:20px; margin-top:12px; color:var(--accent); }
.feedback.error { color:var(--danger); }
dialog { width:min(820px,100% - 32px); border:1px solid #455763; border-radius:16px; background:var(--panel); color:var(--fg); padding:0; box-shadow:0 24px 75px #0007; max-height:min(90vh,780px); overflow:auto; }
dialog::backdrop { background:#060b10aa; }
.dialog-head { display:flex; align-items:center; justify-content:space-between; border-bottom:1px solid var(--line); padding:17px 23px; }
.dialog-head h2 { font-size:20px; letter-spacing:-.025em; }
.dialog-head button { min-width:34px; padding:0 8px; font-size:20px; }
.dialog-grid { display:grid; grid-template-columns:190px minmax(0,1fr); }
.templates { padding:18px 13px; border-right:1px solid var(--line); display:grid; align-content:start; gap:6px; }
.templates h3 { padding:0 8px 9px; color:var(--muted); font-size:12px; font-weight:580; }
.templates button { text-align:left; border-color:transparent; background:transparent; }
.templates button[aria-pressed="true"] { background:var(--deep); color:var(--accent); border-color:#39635a; }
.editor { min-width:0; padding:19px 23px 18px; }
fieldset { margin:0; padding:0; border:0; min-width:0; }
.fields { display:grid; gap:14px; }
label { display:block; font-weight:620; }
input, select { color:var(--fg); width:100%; min-width:0; height:39px; background:#151e26; padding:7px 10px; font-weight:400; }
input::placeholder { color:#91a4b2; }
.field-label { display:block; margin-bottom:5px; }
.inline { display:flex; gap:7px; }
.inline input { flex:1; }
.model-selector { margin-top:7px; }
#reuse-chat-key-label { display:flex; gap:8px; align-items:center; font-weight:400; color:var(--muted); }
#reuse-chat-key-label input { width:auto; height:auto; }
.model-hint { margin-top:6px; color:var(--muted); font-size:12px; }
details { border:1px solid var(--line); border-radius:8px; padding:9px 11px; }
summary { cursor:pointer; }
details p { color:var(--muted); font-size:12px; margin:8px 0; }
.storage { display:grid; gap:9px; grid-template-columns:1fr 1fr; margin-top:10px; }
.dialog-foot { display:flex; gap:8px; flex-wrap:wrap; padding:13px 23px 16px; border-top:1px solid var(--line); justify-content:flex-end; }
@media(max-width:680px) {
  .brand,.layout { width:calc(100% - 32px); }
  .layout { grid-template-columns:1fr; gap:23px; margin-top:24px; }
  .nav { display:flex; }
  .head h1 { font-size:25px; }
  .head { margin-bottom:16px; }
  .dialog-grid { grid-template-columns:1fr; }
  .templates { display:flex; flex-wrap:wrap; border-right:0; border-bottom:1px solid var(--line); padding:12px; }
  .templates h3 { width:100%; padding-bottom:0; }
  .templates button { padding:5px 8px; min-height:32px; }
  .editor,.dialog-head,.dialog-foot { padding-inline:15px; }
  .provider-row { padding:12px; }
  .row-actions { grid-column:2; justify-content:start; }
  .storage { grid-template-columns:1fr; }
}
</style>
<script src="/settings.js" defer></script>
</head>
<body>
<header class="topbar"><div class="brand">
  <svg aria-hidden="true" class="icon" viewBox="0 0 24 24"><path d="M3 18v-4a9 9 0 0 1 18 0v4M3 16h18M8 16v4m8-4v4M12 5v11"/></svg>WxBridge
</div></header>
<div class="layout">
  <aside><nav class="nav" aria-label="功能">
    <button type="button" data-module="chat" aria-current="page"><svg aria-hidden="true" class="icon" viewBox="0 0 24 24"><path d="M4 5h16v11H9l-5 4z"/><path d="M8 10h8M8 13h5"/></svg>微信聊天</button>
    <button type="button" data-module="transcription"><svg aria-hidden="true" class="icon" viewBox="0 0 24 24"><path d="M3 10v4m4-7v10m5-14v18m5-14v10m4-7v4"/></svg>视频转写</button>
  </nav></aside>
  <main>
    <div class="head"><div><h1 id="title">微信聊天</h1><p id="description">在微信发「豆包」后，使用当前启用的聊天模型。</p></div><button id="add" class="primary" type="button" disabled>＋ 添加厂商</button></div>
    <div id="profiles" class="providers" aria-label="已保存的厂商"><p class="empty">正在读取厂商配置…</p></div>
    <p id="page-feedback" class="feedback" role="status"></p>
  </main>
</div>
<dialog id="dialog" aria-labelledby="dialog-title">
  <div class="dialog-head"><h2 id="dialog-title">添加厂商</h2><button id="close" class="ghost" aria-label="关闭" type="button">×</button></div>
  <div class="dialog-grid">
    <nav class="templates" id="templates" aria-label="厂商预设"></nav>
    <form class="editor" id="editor" autocomplete="off">
      <fieldset id="editor-fields"><div class="fields">
        <label><span class="field-label">厂商名称</span><input name="name" maxlength="80" required></label>
        <label id="protocol" hidden><span class="field-label">接口协议</span><select name="protocol"><option value="openai">OpenAI Chat Completions</option><option value="anthropic">Anthropic Messages</option></select></label>
        <label id="endpoint" hidden><span class="field-label">API 地址</span><input name="baseUrl" placeholder="https://api.example.com/v1" maxlength="512" spellcheck="false"><span id="endpoint-hint" class="model-hint"></span></label>
        <label><span class="field-label">API Key</span><input type="password" name="apiKey" maxlength="512" autocomplete="new-password" spellcheck="false"></label>
        <label id="reuse-chat-key-label" hidden><input type="checkbox" id="reuse-chat-key">使用聊天里已保存的 API Key</label>
        <p id="provider-hint" class="model-hint" hidden></p>
        <div id="model-picker">
          <label class="field-label" for="model">模型</label>
          <div class="inline"><input id="model" name="model" maxlength="192" spellcheck="false" placeholder="填写模型 ID 或刷新列表"><button id="fetch-models" type="button">刷新模型列表</button></div>
          <select id="model-options" class="model-selector" aria-label="服务商返回的模型" hidden></select>
        </div>
        <details id="storage" hidden><summary>配置私有音频存储（TOS）</summary>
          <p>豆包录音文件识别标准版通过限时链接读取音轨。配置私有桶，并给凭证授权读、写和删除 wxbridge-asr/ 下的对象。建议设置 1 天过期。</p>
          <div class="storage">
            <label><span class="field-label">地域</span><input name="region" placeholder="cn-beijing" spellcheck="false"></label>
            <label><span class="field-label">桶名</span><input name="bucket" spellcheck="false"></label>
            <label><span class="field-label">Access Key ID</span><input name="accessKeyId" type="password" autocomplete="new-password"></label>
            <label><span class="field-label">Access Key Secret</span><input name="accessKeySecret" type="password" autocomplete="new-password"></label>
          </div>
        </details>
      </div></fieldset>
      <p id="editor-feedback" class="feedback" role="status"></p>
    </form>
  </div>
  <div class="dialog-foot"><button id="cancel" class="ghost" type="button">取消</button><button id="test" type="button">测试连接</button><button id="save" class="primary" type="submit" form="editor">测试并保存</button></div>
</dialog>
</body>
</html>`;

export const settingsScript = `
const byId = id => document.getElementById(id);
const field = name => byId('editor').elements.namedItem(name);
const tabs = [...document.querySelectorAll('[data-module]')];
const modules = {
  chat: { title: '微信聊天', description: '在微信发「豆包」后，使用当前启用的聊天模型。' },
  transcription: { title: '视频转写', description: '本机 Whisper 直接可用。云端转写可添加厂商，DeepSeek 只填 API Key。' },
};
const marks = { doubao: '豆', deepseek: 'DS', qwen: 'Q', openai: 'OA', custom: 'API', local: 'W' };
let settings, editor, current = 'chat', editing = false, pageBusy = false;
const text = (tag, value, css) => {
  const el = document.createElement(tag);
  el.textContent = value;
  if (css) el.className = css;
  return el;
};
function feedback(id, value = '', error = false) {
  const el = byId(id);
  el.textContent = value;
  el.classList.toggle('error', error);
}
function button(label, handler, classes = '') {
  const el = text('button', label, classes);
  el.type = 'button';
  el.addEventListener('click', handler);
  return el;
}
async function api(input) {
  const response = await fetch('/api/providers', input ? {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
  } : undefined);
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || '请求失败。');
  return result;
}
async function reload() {
  settings = await api();
  render();
}
function render() {
  for (const tab of tabs) {
    if (tab.dataset.module === current) tab.setAttribute('aria-current', 'page');
    else tab.removeAttribute('aria-current');
  }
  byId('title').textContent = modules[current].title;
  byId('description').textContent = modules[current].description;
  byId('add').disabled = !settings || pageBusy;
  if (!settings) return;
  const rows = settings.profiles.filter(item => item.module === current);
  if (current === 'transcription') rows.unshift({
    id: settings.localTranscriptionId, provider: 'local', name: '本机 Whisper', model: '音频留在这台 Mac',
  });
  const active = settings.active[current];
  byId('profiles').replaceChildren(...(rows.length ? rows.map(profile => profileRow(profile, active === profile.id))
    : [text('p', '还没有聊天厂商。添加一个厂商后即可使用。', 'empty')]));
}
function profileRow(profile, selected) {
  const row = text('div', '', 'provider-row' + (selected ? ' selected' : ''));
  const identity = text('div', '', 'identity');
  const label = text('h2', profile.name, 'name');
  identity.append(label, text('p', profile.model, 'meta'));
  const actions = text('div', '', 'row-actions');
  if (selected) actions.append(text('span', '使用中', 'status-pill'));
  else {
    const activate = button('启用', () => mutate({ action: 'activate', module: current, id: profile.id }));
    activate.setAttribute('aria-label', '启用 ' + profile.name);
    actions.append(activate);
  }
  if (profile.provider !== 'local') {
    const edit = button('编辑', () => openEditor(profile), 'ghost');
    edit.setAttribute('aria-label', '编辑 ' + profile.name);
    actions.append(edit);
    if (!selected) {
      const remove = button('删除', () => {
        if (window.confirm('删除「' + profile.name + '」的厂商配置？')) mutate({ action: 'remove', id: profile.id });
      }, 'ghost danger');
      remove.setAttribute('aria-label', '删除 ' + profile.name);
      actions.append(remove);
    }
  }
  row.append(text('div', marks[profile.provider], 'provider-icon'), identity, actions);
  return row;
}
async function mutate(input) {
  if (pageBusy) return;
  pageBusy = true;
  try { const result = await api(input); await reload(); feedback('page-feedback', result.message); }
  catch (error) { feedback('page-feedback', error.message, true); }
  finally { pageBusy = false; render(); }
}
function openEditor(profile) {
  editing = Boolean(profile);
  editor = { module: current, profile, preset: settings.presets[current].find(item => item.id === profile?.provider) ?? settings.presets[current][0] };
  byId('dialog-title').textContent = editing ? '编辑厂商' : '添加厂商';
  setPreset(editor.preset);
  byId('dialog').showModal();
}
function setPreset(preset) {
  editor.preset = preset;
  const previous = editor.profile;
  const tools = settings.presets[editor.module].filter(item => !editing || item.id === preset.id);
  byId('templates').replaceChildren(text('h3', editing ? '所属厂商' : '厂商预设'), ...tools.map(item => {
    const pick = button(item.name, () => setPreset(item));
    pick.setAttribute('aria-pressed', String(item.id === preset.id));
    return pick;
  }));
  field('name').value = previous?.name ?? (preset.id === 'custom' ? '' : preset.name);
  field('apiKey').value = '';
  field('apiKey').disabled = false;
  byId('reuse-chat-key').checked = false;
  editor.chatKeyProfile = editor.module === 'transcription' && !editing && ['deepseek', 'openai'].includes(preset.id)
    ? settings.profiles.find(item => item.id === settings.active.chat && item.provider === preset.id && item.hasKey) : undefined;
  byId('reuse-chat-key-label').hidden = !editor.chatKeyProfile;
  field('apiKey').placeholder = previous?.hasKey ? '已保存，留空沿用' : preset.id === 'custom' ? '没有鉴权时可留空' : '粘贴该厂商的 API Key';
  field('baseUrl').value = previous?.baseUrl ?? '';
  field('model').value = previous?.model ?? preset.model;
  const keyOnly = editor.module === 'transcription' && preset.mode === 'fixed';
  byId('model-picker').hidden = preset.mode !== 'catalog';
  const providerHint = byId('provider-hint');
  providerHint.hidden = preset.mode === 'catalog';
  providerHint.textContent = keyOnly
    ? '使用 DeepSeek ASR。粘贴 API Key 即可，长音频会自动分段。'
    : '使用录音文件识别 2.0 标准版，需配置下方的私有 TOS 桶。';
  byId('fetch-models').hidden = preset.mode !== 'catalog';
  byId('model-options').hidden = true;
  byId('endpoint').hidden = preset.id !== 'custom';
  byId('protocol').hidden = editor.module !== 'chat' || preset.id !== 'custom';
  field('protocol').value = previous?.protocol ?? 'openai';
  updateEndpointHint();
  byId('storage').hidden = preset.mode !== 'storage';
  byId('storage').open = false;
  field('region').value = previous?.storage?.region ?? 'cn-beijing';
  field('bucket').value = previous?.storage?.bucket ?? '';
  for (const name of ['accessKeyId', 'accessKeySecret']) {
    field(name).value = '';
    field(name).placeholder = previous?.storage?.hasKey ? '已保存，留空沿用' : '';
  }
  byId('save').textContent = editor.module === 'transcription' && !editing ? '测试并启用' : '测试并保存';
  feedback('editor-feedback');
}
function updateEndpointHint() {
  const anthropic = editor.module === 'chat' && field('protocol').value === 'anthropic';
  const route = editor.module === 'transcription' ? 'OpenAI /audio/transcriptions'
    : anthropic ? 'Anthropic /messages' : 'OpenAI /chat/completions';
  byId('endpoint-hint').textContent = '兼容 ' + route + '，填写它前面的基础地址。';
  byId('model-options').hidden = true;
}
function draft(action) {
  const input = { action, module: editor.module, id: editor.profile?.id, provider: editor.preset.id,
    activate: action === 'save' && editor.module === 'transcription' && !editing };
  for (const name of ['name', 'apiKey', 'baseUrl', 'model', 'protocol']) input[name] = field(name).value;
  if (byId('reuse-chat-key').checked && editor.chatKeyProfile) {
    input.chatKeyProfileId = editor.chatKeyProfile.id;
    input.apiKey = '';
  }
  if (editor.preset.mode === 'storage') {
    input.storage = {};
    for (const name of ['region', 'bucket', 'accessKeyId', 'accessKeySecret']) input.storage[name] = field(name).value;
  }
  return input;
}
function lock(busy) {
  byId('editor-fields').disabled = busy;
  for (const id of ['save', 'test', 'close', 'cancel']) byId(id).disabled = busy;
  for (const pick of byId('templates').querySelectorAll('button')) pick.disabled = busy;
}
async function runEditor(action) {
  if (byId('editor-fields').disabled) return;
  const input = draft(action);
  lock(true);
  feedback('editor-feedback', action === 'models' ? '正在刷新模型…' : '正在测试连接…');
  try {
    const result = await api(input);
    if (action === 'models') {
      const menu = byId('model-options');
      menu.replaceChildren(new Option('选择厂商返回的模型', ''),
        ...result.models.map(item => new Option(item.name === item.id ? item.id : item.name + ' · ' + item.id, item.id)));
      menu.hidden = !result.models.length;
      if (result.models.some(item => item.id === input.model)) menu.value = input.model;
      feedback('editor-feedback', result.message || (result.models.length ? '已获取 ' + result.models.length + ' 个模型。' : '没有查到适用的模型。可以直接测试模型输入框里的 ID。'));
    } else if (action === 'save') {
      await reload();
      byId('dialog').close();
      feedback('page-feedback', result.message);
    } else feedback('editor-feedback', result.message);
  } catch (error) {
    if (editor.preset.mode === 'storage' && !field('bucket').value.trim()) byId('storage').open = true;
    feedback('editor-feedback', error.message + (action === 'models' ? ' 也可以手动填写模型 ID。' : ''), true);
  } finally { lock(false); }
}
for (const tab of tabs) tab.addEventListener('click', () => {
  current = tab.dataset.module;
  feedback('page-feedback');
  render();
});
byId('add').addEventListener('click', () => openEditor());
for (const id of ['close', 'cancel']) byId(id).addEventListener('click', () => byId('dialog').close());
byId('dialog').addEventListener('cancel', event => { if (byId('editor-fields').disabled) event.preventDefault(); });
byId('dialog').addEventListener('close', () => {
  for (const name of ['apiKey', 'accessKeyId', 'accessKeySecret']) field(name).value = '';
});
for (const name of ['apiKey', 'baseUrl']) field(name).addEventListener('input', () => { byId('model-options').hidden = true; });
field('protocol').addEventListener('change', updateEndpointHint);
byId('reuse-chat-key').addEventListener('change', event => {
  field('apiKey').disabled = event.target.checked;
  byId('model-options').hidden = true;
});
byId('fetch-models').addEventListener('click', () => runEditor('models'));
byId('model-options').addEventListener('change', event => { if (event.target.value) field('model').value = event.target.value; });
byId('test').addEventListener('click', () => {
  if (byId('editor').reportValidity()) runEditor('test');
});
byId('editor').addEventListener('submit', event => { event.preventDefault(); runEditor('save'); });
reload().catch(error => feedback('page-feedback', error.message, true));
`;
