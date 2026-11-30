import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseMediaRequest } from '../../src/services/obsidian_media_workflow.js';
import { WxBridgeOriginals, syncLimit } from '../../src/services/wxbridge_originals.js';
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
    await sink.updateMedia(relativePath, { ...update, summary: '视频摘要', transcript: '[00:00:01] 转写' });
    const note = await fs.readFile(notePath, 'utf8');
    assert.match(note, /原始链接和备注/);
    assert.match(note, /这是用户补充的内容/);
    assert.match(note, /视频摘要/);
    assert.match(note, /转写/);
    assert.match(note, /mime: "image\/png"/);
    assert.equal(note.match(/\[下载\]/gu)?.length, 1);
    const archived = await sink.findArchivedVideo(update.id);
    assert.match(archived, /YouTube/u);
    assert.equal(await fs.readFile(archived, 'utf8'), 'video fixture');
    assert.match(await fs.readFile(archived + '.transcript.txt', 'utf8'), /转写/u);
    assert(!(await fs.readdir(path.join(directory, 'vault/Memos/_attachments'))).some(file => file.endsWith('.mp4')));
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
  const large = await sink.write({ ...input, messageId: 'large' });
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
  assert.match(await fs.readFile(legacy, 'utf8'), /\[下载\]/u);
  assert.equal(await fs.readFile(await sink.findArchivedVideo('0123456789ab'), 'utf8'), 'legacy video');
  await assert.rejects(fs.access(file));
});
