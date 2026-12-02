import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createCodexBridgeRuntime } from '../../src/runtime/bootstrap.js';
import { WxBridgeChat } from '../../src/services/wxbridge_chat.js';
import { completeChat, listChatModels, ModelServiceError, WxBridgeModelSettings } from '../../src/services/wxbridge_model_settings.js';
import { ObsidianMediaWorkflow } from '../../src/services/obsidian_media_workflow.js';
import { createObsidianMemoSinkFromEnv } from '../../src/services/obsidian_memo_sink.js';
import { createWxBridgeSettingsServer } from '../../src/services/wxbridge_settings_server.js';
import { localTranscriptionId } from '../../src/services/wxbridge_provider_profiles.js';
import { formatTranscription, probeWav, requestTranscription } from '../../src/services/wxbridge_transcription.js';

test('wake, quoted save, API failure and ten-minute timeout coexist with archive commands', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wxbridge-modes-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const sink = createObsidianMemoSinkFromEnv({ OBSIDIAN_VAULT_PATH: path.join(root, 'vault'), CODEXBRIDGE_STATE_DIR: path.join(root, 'state'), OBSIDIAN_MEMO_ALLOWED_SENDERS: 'me' });
  let now = 0;
  const chat = new WxBridgeChat({ get: async () => ({
    chat: { provider: 'doubao', model: 'test-model', apiKey: 'fake-key', revision: 'test' },
  }) }, () => now, async (_config, messages) => {
    if (messages.at(-1).content === '失效') throw new ModelServiceError('聊天 API Key 无效');
    return `答复 ${messages.at(-1).content}`;
  });
  const mediaCalls = [];
  const { services: { bridgeCoordinator } } = createCodexBridgeRuntime({
    obsidianMemoSink: sink,
    wxBridgeChat: chat,
    obsidianMediaWorkflow: { accept: async input => {
      mediaCalls.push(input);
      return input.reference ? '转写已排队' : '视频已收录';
    } },
  });
  let count = 0;
  const send = async (text: string, reference?: { messageId: string; text: string; title: string }) => {
    const result = await bridgeCoordinator.handleInboundEvent({
      platform: 'weixin', externalScopeId: 'chat', text, reference,
      metadata: { weixin: { senderId: 'me', messageId: String(++count) } },
    });
    return result.messages[0].text;
  };
  const link = 'https://www.youtube.com/watch?v=jNQXAC9IVRw';
  assert.equal(await send('今天开会'), '✅ 已保存');
  assert.equal(await send('别下载 ' + link), '✅ 已保存');
  assert.match(await send('豆包'), /聊天模式已开启/);
  assert.equal(await send('这里怎么设置？'), '答复 这里怎么设置？');
  assert.equal(await send('存到 Obsidian 里', { messageId: 'original', text: '到期续保', title: '' }), '✅ 已保存');
  const screenshotRequest = '给我讲这句话存进obsidian行吗';
  assert.match(await send(screenshotRequest), /没收到被引用的原文/u);
  assert.equal(await send(screenshotRequest, { messageId: 'question', text: '你是什么模型？', title: '' }), '✅ 已保存');
  assert.equal(await send('这句话存进 Obsidian 有什么好处？', { messageId: 'question', text: '你是什么模型？', title: '' }),
    '答复 这句话存进 Obsidian 有什么好处？');
  assert.equal(await send(link), '视频已收录');
  assert.equal(await send('把他说的话转成文字', { messageId: 'share', text: link, title: '' }), '转写已排队');
  assert.equal(await send('失效'), '聊天 API Key 无效');
  now += 600_000;
  assert.equal(await send('记住明天带伞'), '✅ 已保存');
  const notes = await Promise.all((await fs.readdir(path.join(root, 'vault/Memos'))).filter(name => name.endsWith('.md'))
    .map(name => fs.readFile(path.join(root, 'vault/Memos', name), 'utf8')));
  assert.equal(notes.length, 5);
  assert(notes.some(note => note.includes('到期续保')));
  assert(notes.some(note => note.includes('你是什么模型？')));
  assert(!notes.some(note => note.includes(screenshotRequest)));
  assert(!notes.some(note => note.includes('存到 Obsidian 里') || note.includes('失效')));
  assert.equal(mediaCalls.length, 2);
  assert.equal(mediaCalls[1].reference.messageId, 'share');
  assert.equal(await send('重新转写', { messageId: 'share', text: link, title: '' }), '转写已排队');
  assert.equal(mediaCalls[2].forceTranscription, true);
  assert.equal(await send('提取文字', { messageId: 'share', text: link, title: '' }), '转写已排队');
  assert.equal(mediaCalls[3].reference.messageId, 'share');
  assert.match(await send('提取文字'), /请引用/u);
});

test('quoted video goes to the original archive note and does not create a copy', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wxbridge-reuse-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const sink = createObsidianMemoSinkFromEnv({ OBSIDIAN_VAULT_PATH: path.join(root, 'vault'), CODEXBRIDGE_STATE_DIR: path.join(root, 'state'), OBSIDIAN_MEMO_DISCOVERY: 'true' });
  const jobRoot = path.join(root, 'jobs');
  const media = new ObsidianMediaWorkflow({ root: jobRoot, inbox: path.join(root, 'inbox'), sink, notify: async () => true });
  const sender = { senderId: 'me', scopeId: 'chat', attachments: [] };
  const link = 'https://www.youtube.com/watch?v=jNQXAC9IVRw';
  const first = await media.accept({ ...sender, messageId: 'share', content: link });
  const archiveId = first.match(/[a-f0-9]{12}/u)[0];
  const next = await media.accept({
    ...sender, messageId: 'transcribe', content: '把他说的话转成文字',
    reference: { messageId: 'share', title: '', text: link },
  });
  const transcriptId = next.match(/[a-f0-9]{12}/u)[0];
  const job = JSON.parse(await fs.readFile(path.join(jobRoot, transcriptId, 'job.json'), 'utf8'));
  const source = JSON.parse(await fs.readFile(path.join(jobRoot, archiveId, 'job.json'), 'utf8'));
  assert.equal(job.sourceArchiveId, archiveId);
  assert.equal(job.note, source.note);
  assert.equal(job.request.action, 'transcript');
  assert.equal(job.request.keepVideo, false);
  assert.equal((await fs.readdir(path.join(root, 'vault/Memos'))).filter(name => name.endsWith('.md')).length, 1);
});

test('chat and transcription vendors are configured and switched independently', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wxbridge-settings-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const filename = path.join(root, 'private', 'models.json');
  const settings = new WxBridgeModelSettings(filename);
  await fs.mkdir(path.dirname(filename), { recursive: true });
  await fs.writeFile(filename, JSON.stringify({
    chat: { provider: 'doubao', model: 'previous-chat', apiKey: 'secret-legacy', revision: 'old' },
  }));
  const reserve = createServer().listen(0, '127.0.0.1');
  await once(reserve, 'listening');
  const address = reserve.address();
  assert(typeof address === 'object' && address);
  const port = address.port;
  await new Promise<void>(resolve => reserve.close(() => resolve()));
  const checkedAudio = [];
  const server = createWxBridgeSettingsServer(settings, port, {
    chat: async config => {
      if (config.apiKey === 'bad') throw new ModelServiceError('Key 无效');
      return 'OK';
    },
    chatModels: async (provider, apiKey, _fetcher, _baseUrl, _protocol, diagnostics) => {
      if (provider === 'doubao' && apiKey === 'test-empty-list') {
        diagnostics.received = 8;
        return [];
      }
      if (provider !== 'doubao' || apiKey !== 'secret-legacy') throw new ModelServiceError('Key 无效');
      return [{ id: 'a-model', name: 'A model' }];
    },
    audio: async (config, wav) => {
      assert(wav.length > 44);
      checkedAudio.push({ key: config.apiKey, baseUrl: config.baseUrl });
      return { text: '' };
    },
  });
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const url = `http://127.0.0.1:${port}`;
  const request = (body: object, origin = url) => fetch(url + '/api/providers', {
    method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const chat = { module: 'chat', provider: 'doubao', id: 'legacy-chat', name: '旧聊天厂商', model: 'a-model', apiKey: '' };
  assert.equal((await request({ action: 'save', ...chat }, 'https://external.example')).status, 403);
  const models = await request({ action: 'models', ...chat });
  assert.deepEqual(await models.json(), { models: [{ id: 'a-model', name: 'A model' }] });
  const fallback = await (await request({ action: 'models', ...chat, apiKey: 'test-empty-list' })).json() as {
    source: string; models: Array<{ id: string; name: string }>; message: string;
  };
  assert.equal(fallback.source, 'public-catalog');
  assert.equal(fallback.models[0].id, 'doubao-seed-2-0-mini-260428');
  assert.match(fallback.models[0].name, /公开模型/u);
  assert.match(fallback.message, /方舟返回了 8 项/u);
  assert.equal((await request({ action: 'save', ...chat, apiKey: 'bad' })).status, 422);
  assert.equal((await settings.get()).chat.model, 'previous-chat');
  assert.equal((await request({ action: 'save', ...chat })).status, 200);

  const remote = { module: 'transcription', provider: 'custom', name: '外部语音',
    model: 'vendor/speech', baseUrl: 'https://speech.example/v1/', apiKey: 'secret-remote' };
  assert.equal((await request({ action: 'save', ...remote })).status, 200);
  const record = (await settings.get()).profiles.find(item => item.module === 'transcription');
  assert.equal((await settings.get()).active.transcription, localTranscriptionId);
  assert.equal((await request({ action: 'activate', module: 'transcription', id: record.id })).status, 200);
  assert.equal((await settings.get()).transcription.id, record.id);
  assert.equal((await settings.get()).chat.model, 'a-model');
  assert.equal((await request({ action: 'test', ...remote, id: record.id, apiKey: '', baseUrl: 'https://new.example/v1' })).status, 200);
  assert.deepEqual(checkedAudio, [{ key: 'secret-remote', baseUrl: 'https://speech.example/v1' }, { key: '', baseUrl: 'https://new.example/v1' }]);
  assert.equal((await request({ action: 'remove', id: record.id })).status, 422);
  assert.equal((await request({ action: 'activate', module: 'transcription', id: localTranscriptionId })).status, 200);
  assert.equal((await request({ action: 'remove', id: record.id })).status, 200);
  assert.equal((await request({ action: 'save', module: 'transcription', provider: 'deepseek', name: 'DeepSeek',
    apiKey: 'secret-one-key', activate: true })).status, 200);
  assert.equal((await settings.get()).transcription.model, 'DeepSeek ASR');
  assert.equal((await settings.get()).chat.model, 'a-model');
  const deepSeekAsr = { action: 'test', module: 'transcription', provider: 'deepseek', name: 'DeepSeek' };
  assert.equal((await request({ ...deepSeekAsr, chatKeyProfileId: 'legacy-chat' })).status, 422);
  await settings.save({
    id: 'chat-deepseek', module: 'chat', provider: 'deepseek', name: 'DeepSeek', model: 'deepseek-flash',
    apiKey: 'secret-shared', revision: 'chat-revision',
  });
  assert.equal((await request({ ...deepSeekAsr, chatKeyProfileId: 'chat-deepseek' })).status, 200);
  assert.equal(checkedAudio.at(-1).key, 'secret-shared');
  const view = await (await fetch(url + '/api/providers')).text();
  assert(!view.includes('secret-'));
  assert.match(view, /a-model/);
  // Windows reports an emulated mode. POSIX exposes the owner-only bits we set.
  if (process.platform !== 'win32') assert.equal((await fs.stat(filename)).mode & 0o777, 0o600);
});

test('direct transcription sends WAV multipart and offsets segment timestamps', async () => {
  const seen = [];
  const fakeFetch = (async (url, request) => {
    seen.push(String(url));
    assert.equal(new Headers(request.headers).get('authorization'), 'Bearer dummy');
    const form = request.body as FormData;
    assert.equal((form.get('file') as File).type, 'audio/wav');
    if (String(url).includes('deepseek')) assert.equal(form.has('model'), false);
    else assert.equal(form.get('model'), 'my/speech');
    return Response.json({ text: '你好', segments: [{ start: 1, text: '你好' }] });
  }) as typeof fetch;
  const signal = new AbortController().signal;
  const deepseek = await requestTranscription({ provider: 'deepseek', model: 'fixed', apiKey: 'dummy' }, probeWav(), signal, fakeFetch);
  await requestTranscription({ provider: 'custom', model: 'my/speech', apiKey: 'dummy', baseUrl: 'https://speech.example/v1' }, probeWav(), signal, fakeFetch);
  assert.deepEqual(seen, ['https://api.deepseek.com/v1/tools/asr', 'https://speech.example/v1/audio/transcriptions']);
  assert.equal(formatTranscription(deepseek, 110), '[00:01:51] 你好');
});

test('model discovery uses the key on the selected provider and filters non-chat models', async () => {
  const fakeFetch = (async (url, request) => {
    assert.equal(url, 'https://ark.cn-beijing.volces.com/api/v3/models');
    assert.equal(new Headers(request.headers).get('authorization'), 'Bearer dummy-key');
    assert.equal(request.redirect, 'error');
    return Response.json({ data: [
      { id: 'chat-id', domain: 'VLM', task_type: ['TextGeneration'] },
      { id: 'image-id', domain: 'ImageGeneration' },
      { id: 'speech-id', domain: 'Audio' },
      { id: 'vision-only', domain: 'VLM', task_type: ['VisualGrounding'] },
      { id: 'hitem3d-2-0-251223', name: 'hitem3d-2-0' },
      { id: 'hyper3d-gen2-260112' },
      { id: 'doubao-seed-translation-250915' },
      { id: 'doubao-embedding-large-text-250515' },
      { id: 'doubao-embedding-vision-250328' },
      { id: 'doubao-seed-2-0-mini-260428', domain: ' llm ', task_type: ['text_generation'], output_modalities: ['TEXT'] },
      { id: 'chat-id' },
    ] });
  }) as typeof fetch;
  assert.deepEqual(await listChatModels('doubao', 'dummy-key', fakeFetch), [
    { id: 'chat-id', name: 'chat-id' },
    { id: 'doubao-seed-2-0-mini-260428', name: 'doubao-seed-2-0-mini-260428' },
  ]);
});

test('Qwen model discovery follows the provider pagination', async () => {
  let pages = 0;
  const fakeFetch = (async (url) => {
    const request = new URL(String(url));
    assert.equal(request.searchParams.get('capabilities'), 'TG');
    assert.equal(request.searchParams.get('page_no'), String(++pages));
    return Response.json({ success: true, output: {
      page_size: 1, total: 2, models: [{ model: 'qwen-' + pages, capabilities: ['TG'] }],
    } });
  }) as typeof fetch;
  assert.deepEqual((await listChatModels('qwen', 'dummy-key', fakeFetch)).map(item => item.id), ['qwen-1', 'qwen-2']);
});

test('custom Anthropic providers discover models and use Messages with the configured key', async () => {
  const calls: string[] = [];
  const fetcher = (async (url, request) => {
    const endpoint = new URL(String(url));
    const headers = new Headers(request.headers);
    calls.push(endpoint.pathname);
    assert.equal(headers.get('x-api-key'), 'test-only');
    assert.equal(headers.get('anthropic-version'), '2023-06-01');
    if (endpoint.pathname === '/v1/models') {
      return Response.json({ data: [{ id: 'claude-test', display_name: 'Claude Test' }] });
    }
    const body = JSON.parse(String(request.body));
    assert.equal(body.system, 'system');
    assert.deepEqual(body.messages, [{ role: 'user', content: '测试' }]);
    return Response.json({ content: [{ type: 'text', text: 'OK' }] });
  }) as typeof fetch;
  const baseUrl = 'https://claude.example/v1';
  const models = await listChatModels('custom', 'test-only', fetcher, baseUrl, 'anthropic');
  assert.deepEqual(models, [{ id: 'claude-test', name: 'Claude Test' }]);
  const result = await completeChat({
    provider: 'custom', protocol: 'anthropic', baseUrl, model: 'claude-test', apiKey: 'test-only', revision: '1',
  }, [{ role: 'system', content: 'system' }, { role: 'user', content: '测试' }], fetcher);
  assert.equal(result, 'OK');
  assert.deepEqual(calls, ['/v1/models', '/v1/messages']);
});

test('chat remembers across vendors, restart and idle sessions, with scoped long-term recall', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wxbridge-memory-'));
  const { WxBridgeChatMemory } = await import('../../src/services/wxbridge_chat_memory.js');
  let provider: 'doubao' | 'deepseek' = 'doubao';
  let last = '';
  const settings = { get: async () => ({ chat: { provider, model: 'mock', revision: provider, apiKey: 'test' } }) };
  const filename = path.join(root, 'chat.sqlite');
  let memory = new WxBridgeChatMemory(filename);
  t.after(async () => {
    memory.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  const makeChat = () => new WxBridgeChat(settings, Date.now, async (cfg, messages) => {
    if (messages[0].content.startsWith('更新一份')) return '用户偏好乌龙茶';
    last = JSON.stringify(messages);
    return cfg.provider + '答复';
  }, memory);
  let chat = makeChat();
  await chat.handle('a', '豆包');
  await chat.handle('a', '我爱喝乌龙茶', '1');
  provider = 'deepseek';
  assert.equal(await chat.handle('a', '记得我喝什么吗？', '2'), 'deepseek答复');
  assert.match(last, /乌龙茶/u);
  for (let i = 0; i < 15; i++) await chat.handle('a', '今天的日程 ' + i);
  await chat.handle('a', '退出聊天');
  memory.close();
  memory = new WxBridgeChatMemory(filename);
  chat = makeChat();
  assert.equal(await chat.handle('a', '普通笔记'), null);
  await chat.handle('a', '豆包');
  await chat.handle('a', '我通常喝什么？');
  assert.match(last, /用户偏好乌龙茶/u);
  assert.equal(await chat.handle('a', '我爱喝乌龙茶', '1'), 'doubao答复');
  await chat.handle('b', '豆包');
  await chat.handle('b', '我通常喝什么？');
  assert.doesNotMatch(last, /乌龙茶/u);
});

test('memory questions get a local answer from the current chat and specific follow-ups send the history', async t => {
  const { WxBridgeChatMemory } = await import('../../src/services/wxbridge_chat_memory.js');
  const memory = new WxBridgeChatMemory();
  t.after(() => memory.close());
  const probe = '你记得之前的聊天内容吗';
  memory.record('chat', 'model', '你是啥模型', '我是 DeepSeek。');
  memory.record('chat', 'old-probe', probe, '我看不到之前的聊天记录。');
  const settings = { get: async () => ({ chat: { provider: 'deepseek' as const, model: 'test', apiKey: 'test', revision: 'test' } }) };
  const payloads = [];
  const chat = new WxBridgeChat(settings, Date.now, (config, messages) => completeChat(config, messages, async (_url, init) => {
    payloads.push(JSON.parse(String(init.body)));
    return Response.json({ choices: [{ message: { content: 'DeepSeek。' } }] });
  }), memory);

  assert.equal(await chat.handle('chat', probe), null);
  await chat.handle('chat', '豆包');
  await chat.handle('other-chat', '豆包');
  assert.match(await chat.handle('chat', probe + '？', 'new-probe'), /记得。.*你是啥模型/u);
  assert.match(await chat.handle('other-chat', '你有记忆吗？'), /还没有保存的 AI 问答/u);
  assert.match(await chat.handle('chat', '你会记下来吗'), /你是啥模型/u);
  assert.equal(payloads.length, 0);

  assert.equal(await chat.handle('chat', '你刚才说自己是什么模型？'), 'DeepSeek。');
  assert.equal(payloads.length, 1);
  assert.match(payloads[0].messages[0].content, /WxBridge 会保存这个微信聊天/u);
  assert.deepEqual(payloads[0].messages.slice(1, 3), [
    { role: 'user', content: '你是啥模型' },
    { role: 'assistant', content: '我是 DeepSeek。' },
  ]);
  assert.equal(memory.previous('chat', 'new-probe'), undefined);
});
