import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { parse } from 'yaml';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { resolveFfmpegPath } from '../../src/core/media_tool_paths.js';
import { ObsidianMediaWorkflow, parseMediaRequest, shouldHandleMediaMessage } from '../../src/services/obsidian_media_workflow.js';
import { WxBridgeOriginals, syncLimit, videoFolders } from '../../src/services/wxbridge_originals.js';
import { createObsidianMemoSinkFromEnv } from '../../src/services/obsidian_memo_sink.js';

test('media requests preserve the default archive action and recognize summary and transcript requests', () => {
  assert.deepEqual(parseMediaRequest('12.39 复制打开抖音 https://v.douyin.com/abc-123/ 这条', []), {
    action: 'archive', keepVideo: true, url: 'https://v.douyin.com/abc-123/', platform: 'douyin',
  });
  assert.deepEqual(parseMediaRequest('帮我总结这条，视频也留着 https://youtu.be/jNQXAC9IVRw?si=tracking', []), {
    action: 'summary', keepVideo: true, url: 'https://youtu.be/jNQXAC9IVRw', platform: 'youtube',
  });
  assert.deepEqual(parseMediaRequest('/转写 https://www.bilibili.com/video/BV1GJ411x7h7/?p=2&spm_id_from=abc', []), {
    action: 'transcript', keepVideo: false, url: 'https://www.bilibili.com/video/BV1GJ411x7h7/?p=2', platform: 'bilibili',
  });
  assert.equal(parseMediaRequest('https://v.douyin.com.example.org/path', []), null);
  assert.equal(parseMediaRequest('https://example.org@v.douyin.com/path', []), null);
  assert.equal(parseMediaRequest('https://www.youtube.com/playlist?list=1234', []), null);
  assert.equal(parseMediaRequest('https://www.youtube.com:123/watch?v=jNQXAC9IVRw', []), null);
  assert.equal(parseMediaRequest('', [{ kind: 'voice', localPath: '/voice.wav' }])?.action, 'transcript');
});

test('question marks in copied share titles still route to video archiving', () => {
  assert(shouldHandleMediaMessage('5.35 复制打开抖音，看看【海缸的作品】？ https://v.douyin.com/abc/', []));
  assert.equal(shouldHandleMediaMessage('这个视频说了什么？ https://v.douyin.com/abc/', []), false);
  for (const url of ['https://v.youku.com/v_show/id_X123==.html', 'https://vimeo.com/1234',
    'https://dai.ly/x123', 'https://vm.tiktok.com/Z123/']) {
    assert(shouldHandleMediaMessage(url, []));
    assert.equal(parseMediaRequest(url, [])?.action, 'archive');
  }
});

test('updating a video task keeps the original note and attachments and does not add the video twice', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'wxbridge-memo-test-'));
  const originals = new WxBridgeOriginals(path.join(directory, 'private'));
  try {
    const image = path.join(directory, 'original.png');
    const video = path.join(directory, 'sample.mp4');
    await fs.writeFile(image, 'original image fixture');
    await fs.writeFile(video, 'video fixture');
    const sink = createObsidianMemoSinkFromEnv({ OBSIDIAN_VAULT_PATH: path.join(directory, 'vault'), OBSIDIAN_MEMO_DISCOVERY: 'true' }, originals)!;
    const { relativePath } = await sink.write({
      content: '原始链接和备注', messageId: '1234',
      attachments: [{ kind: 'image', localPath: image, fileName: 'original.png', mimeType: 'image/png' }],
    });
    const notePath = path.join(directory, 'vault', relativePath);
    await fs.appendFile(notePath, '\n这是用户补充的内容。\n');
    const update = { id: 'abc123abc123', title: '视频标题', video: { localPath: video, extension: '.mp4', platform: 'youtube' as const } };
    await sink.updateMedia(relativePath, { ...update, status: '处理中' });
    await sink.updateMedia(relativePath, { ...update, summary: '视频摘要', transcript: '[00:00:01] 旧转写' });
    await sink.updateMedia(relativePath, { id: 'def123def123', status: '处理中' });
    await sink.updateMedia(relativePath, { id: 'def123def123', transcript: '[00:00:01] 今天，天气很好。\n[00:00:03] 我们出门走走\n[00:00:05] 顺便买菜' });
    const note = await fs.readFile(notePath, 'utf8');
    assert.match(note, /原始链接和备注/);
    assert.match(note, /这是用户补充的内容/);
    assert.match(note, /视频摘要/);
    const body = note.split('\n---\n')[1];
    assert.match(body, /^\n视频标题\n\n<!-- wxbridge-video:/u);
    assert.match(body, /今天，天气很好。我们出门走走，顺便买菜。/u);
    assert.doesNotMatch(body, /处理中|旧转写|### 转写|\[00:00|下载|视频封面/u);
    assert.match(note, /mime: "image\/png"/);
    assert.equal(body.match(/<!-- wxbridge-video:/gu)?.length, 1);
    const archived = await sink.findArchivedVideo(update.id);
    assert.match(archived, /YouTube/u);
    assert.equal(await fs.readFile(archived, 'utf8'), 'video fixture');
    assert.equal((await fs.readFile(archived + '.transcript.txt', 'utf8')).trim(), '今天，天气很好。我们出门走走，顺便买菜。');
    assert.doesNotMatch(body, /<iframe/u);
    assert.doesNotMatch(body, /<video|src="[^"]*\/original\//u);
    assert.doesNotMatch(note.split('\n---\n')[0], /mime: .*video/u);
  } finally {
    originals.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('size boundary, manual conversion, migration and download from a second client', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wxbridge-originals-'));
  const originals = new WxBridgeOriginals(path.join(root, 'private'));
  const server = originals.server();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    originals.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  const address = server.address();
  assert(address && typeof address === 'object');
  const vault = path.join(root, 'vault');
  const sink = createObsidianMemoSinkFromEnv({ OBSIDIAN_VAULT_PATH: vault, OBSIDIAN_MEMO_DISCOVERY: 'true' }, originals);
  const source = path.join(root, 'report.bin');
  await fs.writeFile(source, 'file');
  const input = { scopeId: 'room', senderId: 'me', content: '附件', attachments: [{ kind: 'file' as const, localPath: source }] };
  const body = (relative: string) => fs.readFile(path.join(vault, relative), 'utf8');
  await fs.truncate(source, syncLimit);
  const small = await sink.write({ ...input, messageId: 'small' });
  assert.doesNotMatch(await body(small.relativePath), /\[下载\]/u);
  await fs.truncate(source, syncLimit + 1);
  const large = await sink.write({ ...input, messageId: 'large', onDemand: true });
  const document = await body(large.relativePath);
  const token = /\/files\/([a-f0-9]{32})/u.exec(document)[1];
  const url = 'http://127.0.0.1:' + address.port;
  const res = await fetch(url + '/files/' + token);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-disposition'), /attachment/u);
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), await fs.readFile(source));
  assert.equal((await fetch(url + '/files/' + '0'.repeat(32))).status, 404);
  assert.equal((await fetch(url + '/')).status, 404);
  assert.match(await sink.markOnDemand('small', 'wrong-scope', 1), /无法确认/u);
  assert.match(await sink.markOnDemand('small', JSON.stringify(['room', 'me']), 1), /已改为/u);
  assert.match(await body(small.relativePath), /\[下载\]/u);
  assert.deepEqual(await fs.readdir(path.join(vault, 'Memos/_attachments')), []);

  const file = path.join(vault, 'Memos/_attachments/video-0123456789ab.mp4');
  await fs.writeFile(file, 'legacy video');
  const legacy = path.join(vault, 'Memos', '20260101-000000-wx-legacy.md');
  await fs.writeFile(legacy, '---\nsource: wechat\nwechatMsgId: legacy\nattachments:\n  - path: Memos/_attachments/video-0123456789ab.mp4\n    name: video-0123456789ab.mp4\n    mime: video/mp4\n    managed: true\n---\nhttps://v.douyin.com/abc-123/\n');
  assert.equal(await sink.migrateAttachments(), 1);
  assert.equal(await sink.migrateAttachments(), 0);
  assert.match(await fs.readFile(legacy, 'utf8'), /!\[\[Memos\/_attachments\/video-0123456789ab\.mp4\]\]/u);
  assert.equal(await fs.readFile(await sink.findArchivedVideo('0123456789ab'), 'utf8'), 'legacy video');
  assert.equal(await fs.readFile(file, 'utf8'), 'legacy video');
});

test('all video sources use the title field and one original video embed', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wxbridge-video-note-'));
  const originals = new WxBridgeOriginals(path.join(root, 'private'));
  const vault = path.join(root, 'vault');
  const sink = createObsidianMemoSinkFromEnv({ OBSIDIAN_VAULT_PATH: vault, OBSIDIAN_MEMO_DISCOVERY: 'true' }, originals);
  t.after(async () => {
    originals.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  const source = path.join(root, '原始视频.mp4');
  await fs.writeFile(source, 'original MP4 bytes');
  const data = await fs.readFile(source);
  async function verify(relativePath, title) {
    const [head, body] = (await fs.readFile(path.join(vault, relativePath), 'utf8')).split('\n---\n');
    assert.doesNotMatch(head, /mime: .*video\/|wxbridgeDownloads:/u);
    assert.equal(body.trim().split('\n')[0], title);
    assert.match(body, /<!-- wxbridge-video:[a-f0-9]{32} -->/u);
    assert(!body.includes('original-video-'));

  }
  const direct = await sink.write({ content: '微信附件', messageId: 'direct', attachments: [{ kind: 'video', localPath: source }] });
  assert.match(await fs.readFile(path.join(vault, direct.relativePath), 'utf8'), /!\[\[Memos\/_attachments\/original-video-[a-f0-9]{32}\.mp4\|320\]\]/u);
  assert.deepEqual(await fs.readFile((await sink.findWechatVideo('direct')).file), data);
  for (const [index, platform] of (Object.keys(videoFolders) as Array<keyof typeof videoFolders>).entries()) {
    const url = 'https://youtu.be/jNQXAC9IVRw';
    const { relativePath } = await sink.write({ content: '分享链接 ' + url, messageId: platform, mediaSource: { url, platform } });
    const update = { id: (index + 1).toString(16).padStart(12, '0'), title: platform + ' 的视频',
      video: { localPath: source, extension: '.mp4', platform, url }, status: '视频已归档。' };
    await sink.updateMedia(relativePath, update);
    await sink.updateMedia(relativePath, update);
    await verify(relativePath, update.title);
  }
});

test('legacy video links and covers migrate to the original and preserve user text and transcription', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wxbridge-watch-'));
  const originals = new WxBridgeOriginals(path.join(root, 'private'), 'http://localhost');
  const vault = path.join(root, 'vault');
  const sink = createObsidianMemoSinkFromEnv({ OBSIDIAN_VAULT_PATH: vault, OBSIDIAN_MEMO_DISCOVERY: 'true' }, originals);
  const server = originals.server(token => sink.keepOriginalVideo(token));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    originals.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  const source = path.join(root, 'demo.mp4');
  await fs.writeFile(source, 'legacy original MP4 bytes');
  const share = '4.84 复制打开抖音，看看【作品】 https://v.douyin.com/abc/';
  const { relativePath } = await sink.write({ content: share, messageId: 'legacy-link' });
  const file = path.join(vault, relativePath);
  const id = '0123456789ab';
  const download = await originals.save(source, 'video:' + id, '旧视频.mp4', 'video/mp4', {
    title: '旧视频标题', platform: 'douyin', id, note: relativePath,
  });
  const { token } = download;
  const legacy = (await fs.readFile(file, 'utf8')).replace('attachments: []',
    'attachments: []\nwxbridgeDownloads: ' + JSON.stringify([download])) +
    '\n<!-- wxbridge-media:' + id + ':start -->\n\n## 旧视频标题\n\n视频已归档。\n\n' +
    '### 摘要\n\n视频摘要。\n\n### 转写 · Whisper\n\n[00:00:01] 你好\n[00:00:02] 再见\n\n' +
    '<!-- wxbridge-media:' + id + ':end -->\n\n' + '![视频封面](<_attachments/cover-' + id + '.jpg>)\n\n' +
    originals.link(download, true) + '\n\n我自己的备注。\n';
  await fs.writeFile(file, legacy);
  const address = server.address();
  assert(address && typeof address === 'object');
  const base = 'http://127.0.0.1:' + address.port;
  assert.match(await (await fetch(base + '/watch/' + token)).text(), /addEventListener\('playing'/u);
  const stream = await fetch(base + '/original/' + token, { headers: { Range: 'bytes=0-7' } });
  assert.equal(stream.status, 206);
  assert.equal(stream.headers.get('content-type'), 'video/mp4');
  assert.deepEqual(Buffer.from(await stream.arrayBuffer()), (await fs.readFile(source)).subarray(0, 8));
  const save = () => fetch(base + '/save/' + token, {
    method: 'POST', headers: { Origin: originals.baseUrl, 'X-WxBridge-Save': '1' },
  });
  assert.equal((await fetch(base + '/save/' + token, { method: 'POST' })).status, 403);
  assert.equal((await save()).status, 204);
  assert.equal((await save()).status, 204);
  const body = (await fs.readFile(file, 'utf8')).split('\n---\n')[1];
  assert.match(body, /^\n旧视频标题\n\n!\[\[.*\|320\]\]/u);
  assert.doesNotMatch(body, /复制打开抖音|#微信|视频封面|查看原视频|下载原视频|视频已归档|### 转写|\[00:/u);
  assert.match(body, /我自己的备注。/u);
  assert.match(body, /视频摘要。/u);
  assert.match(body, /你好，再见。/u);
  assert.equal(await fs.readFile(path.join(vault,'Memos/_attachments','original-video-' + token + '.mp4'),'utf8'),'legacy original MP4 bytes');
  assert.equal(await sink.migrateVideos(), 0);
});

test('viewing an inline card defers publishing until playback stops or the viewer disappears', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wxbridge-card-'));
  const originals = new WxBridgeOriginals(root, 'http://localhost');
  const published: string[] = [];
  const server = originals.server(async token => { published.push(token); return true; });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const db = new DatabaseSync(path.join(root, 'originals.sqlite'));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    db.close();
    originals.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  const file = path.join(root, 'source.mp4');
  await fs.writeFile(file, 'test movie');
  const { token } = await originals.save(file, 'video:card', 'source.mp4', 'video/mp4',
    { title: '卡片', platform: 'bilibili', note: 'Memos/test.md', id: 'card' });
  const address = server.address();
  assert(address && typeof address === 'object');
  const base = 'http://127.0.0.1:' + address.port;
  const signal = (action: string) => fetch(base + '/' + action + '/' + token, {
    method: 'POST', headers: { Origin: originals.baseUrl, 'X-WxBridge-Save': '1' },
  });
  const pending = () => db.prepare('SELECT due FROM requested_video_sync WHERE token = ?').get(token);
  const page = await fetch(base + '/card/' + token);
  assert.equal(page.status, 200);
  const markup = await page.text();
  assert.match(markup, /aria-label="加载并播放原视频"/u);
  const tag = markup.match(/<video[^>]*>/u)?.[0] || '';
  assert.match(tag, /preload="none"/u);
  assert.doesNotMatch(tag, /src=/u);
  assert.equal(pending(), undefined);
  assert.equal((await fetch(base + '/viewing/' + token, { method: 'POST' })).status, 403);
  assert.equal((await signal('viewing')).status, 204);
  assert(Number(pending()?.due) > Date.now());
  assert.deepEqual(published, []);
  assert.equal((await signal('save')).status, 204);
  assert.deepEqual(published, [token]);
  assert.equal(pending(), undefined);

  // A device can close without delivering its final POST. Let the durable request expire.
  assert.equal((await signal('viewing')).status, 204);
  db.prepare('UPDATE requested_video_sync SET due = 0 WHERE token = ?').run(token);
  const deadline = Date.now() + 9000;
  while (pending() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(pending(), undefined);
  assert.deepEqual(published, [token, token]);
});

test('archive jobs finish without extracting audio or queuing transcription', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wxbridge-archive-only-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const jobRoot = path.join(root, 'jobs');
  const archive = path.join(root, 'sample.mp4');
  await promisify(execFile)(resolveFfmpegPath(), [
    '-v', 'error', '-f', 'lavfi', '-i', 'color=s=96x96:d=0.2', '-c:v', 'libx264', archive,
  ]);
  // A video without an audio track should still archive successfully.
  const updates = [];
  const deliveries = [];
  const media = new ObsidianMediaWorkflow({ root: jobRoot, inbox: path.join(root, 'inbox'),
    sink: { write: async () => ({ relativePath: 'test.md', duplicate: false, attachmentCount: 0 }),
      updateMedia: async (_note, update) => { updates.push(update); },
      findArchivedVideo: async () => archive },
    sendVideo: async (scope, file) => { deliveries.push([scope, file]); return true; },
    notify: async () => true,
  });
  const reply = await media.accept({ content: 'https://youtu.be/jNQXAC9IVRw', scopeId: 'scope', senderId: 'sender',
    messageId: 'link', attachments: [] });
  const id = reply.match(/[a-f0-9]{12}/u)[0];
  const jobFile = path.join(jobRoot, id, 'job.json');
  const job = JSON.parse(await fs.readFile(jobFile, 'utf8'));
  await fs.copyFile(archive, path.join(jobRoot, id, 'manual.mp4'));
  await fs.writeFile(jobFile, JSON.stringify({ ...job, input: 'manual.mp4' }));
  await media['tick']();
  assert.equal(updates[0].status, '视频已归档。');
  assert(updates[0].video);
  assert.equal(JSON.parse(await fs.readFile(jobFile, 'utf8')).stage, 'finished');
  assert.deepEqual(await fs.readdir(path.join(jobRoot, id)), ['job.json']);
  const finished = JSON.parse(await fs.readFile(jobFile, 'utf8'));
  await fs.writeFile(jobFile, JSON.stringify({ ...finished, notifyAfter: 0 }));
  await media['tick']();
  await media['tick']();
  assert.deepEqual(deliveries, [['scope', archive]]);
});

test('a synced vault request publishes the original once, with a normal attachment and verifiable parts', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wxbridge-vault-request-'));
  const originals = new WxBridgeOriginals(path.join(root, 'private'), 'http://offline.invalid');
  t.after(async () => { originals.close(); await fs.rm(root, { recursive: true, force: true }); });
  const vault = path.join(root, 'vault');
  const sink = createObsidianMemoSinkFromEnv({ OBSIDIAN_VAULT_PATH: vault, OBSIDIAN_MEMO_DISCOVERY: 'true' }, originals)!;
  const source = path.join(root, 'portrait.mp4');
  await fs.writeFile(source, 'video fixture');
  await fs.truncate(source, 21 * 1024 * 1024 + 17);
  const note = await sink.write({ messageId: 'large-video', content: '链接', mediaSource: { url: 'https://vimeo.com/123' } });
  await sink.updateMedia(note.relativePath, { id: 'abc012340001', title: '竖屏', video: { localPath: source, extension: '.mp4', platform: 'vimeo' } });
  const read = async () => parse((await fs.readFile(path.join(vault, note.relativePath), 'utf8')).split('---')[1]);
  const pending = await read(), token = pending.wxbridgeVideos[0].token;
  assert.deepEqual(pending.attachments, []);
  assert.deepEqual(await fs.readdir(path.join(vault, 'Memos/_attachments')), []);
  const request = path.join(vault, 'Memos/_wxbridge_requests', token + '.md');
  await fs.mkdir(path.dirname(request));
  await fs.writeFile(request, '接收视频');
  await sink.processVideoRequests();
  await assert.rejects(fs.stat(request), { code: 'ENOENT' });
  const kept = await read(), attachment = kept.attachments[0], parts = kept.wxbridgeVideos[0].parts;
  assert.equal(attachment.path, kept.wxbridgeVideos[0].path);
  assert.equal(attachment.managed, true);
  assert.equal(attachment.mime, 'video/mp4');
  const chunks = await Promise.all(parts.map(async (hash: string) => {
    const bytes = await fs.readFile(path.join(vault, attachment.path + '.parts', hash + '.bin'));
    assert(bytes.length <= 4 * 1024 * 1024);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), hash);
    return bytes;
  }));
  assert.deepEqual(Buffer.concat(chunks), await fs.readFile(source));
  await fs.writeFile(request, '接收视频');
  await sink.processVideoRequests();
  assert.deepEqual(await read(), kept);
});
