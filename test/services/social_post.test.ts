import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';
import { douyinPasscode, parseTweet, savePictures } from '../../src/services/social_post.js';
import { parseMediaRequest, shouldHandleMediaMessage, ObsidianMediaWorkflow } from '../../src/services/obsidian_media_workflow.js';
import { createObsidianMemoSinkFromEnv } from '../../src/services/obsidian_memo_sink.js';
import { WxBridgeOriginals } from '../../src/services/wxbridge_originals.js';

test('browser and mobile share URLs preserve work IDs, not tracking parameters', () => {
  const id = '7707786803504142683';
  for (const [link, expected] of [
    ['https://www.douyin.com/user/abc?from_tab_name=main&modal_id=' + id + '&vid=88', 'https://www.douyin.com/video/' + id],
    ['https://www.douyin.com/?vid=' + id, 'https://www.douyin.com/video/' + id],
    ['https://www.iesdouyin.com/share/slides/' + id + '/?foo=bar', 'https://www.douyin.com/note/' + id],
    ['https://www.douyin.com/article/123?utm=test', 'https://www.douyin.com/article/123'],
    ['https://player.bilibili.com/player.html?bvid=BV1GJ411x7h7&page=2', 'https://www.bilibili.com/video/BV1GJ411x7h7?p=2'],
    ['https://www.youtube.com/embed/jNQXAC9IVRw?si=a', 'https://www.youtube.com/watch?v=jNQXAC9IVRw'],
    ['https://x.com/torontobigface/status/2132099287324778975?s=19', 'https://x.com/torontobigface/status/2132099287324778975'],
    ['https://mobile.twitter.com/example/status/123/photo/1', 'https://x.com/example/status/123'],
  ]) {
    assert.equal(parseMediaRequest(link, [])?.url, expected);
    assert(shouldHandleMediaMessage(link, []));
  }
  assert.equal(parseMediaRequest('https://www.douyin.com/user/abc?vid=oops', []), null);
  assert.equal(parseMediaRequest('https://x.com.invalid/person/status/123', []), null);
  assert.equal(parseMediaRequest('https://x.com/person', []), null);
});

test('X text uses the first line as title, preserves paragraphs and detects video', () => {
  const tweet = { id_str: '123', text: '标题\n\n第一段\n第二段', user: { name: '作者' } };
  assert.deepEqual(parseTweet(tweet, '123'), { title: '标题', author: '作者', text: tweet.text, images: [], video: false });
  assert.equal(parseTweet({ ...tweet, mediaDetails: [{ type: 'video' }] }, '123').video, true);
  assert.throws(() => parseTweet(tweet, '456'));
});

test('albums preserve order and existing edits, reject bogus images and do not duplicate attachments', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'social-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const vault = path.join(root, 'vault');
  const sink = createObsidianMemoSinkFromEnv({ OBSIDIAN_VAULT_PATH: vault, OBSIDIAN_MEMO_DISCOVERY: 'true' },
    new WxBridgeOriginals(path.join(root, 'private')))!;
  const { relativePath } = await sink.write({ content: '原始分享', messageId: 'post',
    mediaSource: { platform: 'douyin', url: 'https://www.douyin.com/note/123' } });
  const note = path.join(vault, relativePath);
  await fs.appendFile(note, '\n补充笔记\n');
  let requests = 0;
  const pictures = await savePictures([['https://localhost/no', 'https://p3.douyinpic.com/one'],
    ['https://pbs.twimg.com/bad', 'https://pbs.twimg.com/two']], root, new AbortController().signal, async url => {
      requests++;
      return new Response(String(url).endsWith('bad') ? '<html>' : Buffer.from('89504e470d0a1a0a', 'hex'));
    });
  assert.equal(requests, 3);
  assert.equal(pictures.length, 2);
  const update = { id: 'abc123abc123', title: '标题', post: { text: '标题\n\n正文', pictures } };
  await sink.updateMedia(relativePath, update);
  await sink.updateMedia(relativePath, update);
  const raw = await fs.readFile(note, 'utf8');
  const [, header, body] = raw.split('---\n');
  assert.match(body, /标题\n\n正文\n\n补充笔记/u);
  const meta = parse(header);
  assert.equal(meta.attachments.length, 2);
  assert.equal(meta.wxbridgeSourceText, '原始分享');
  for (const item of meta.attachments) await fs.access(path.join(vault, item.path));
});

test('a code redirecting to the homepage keeps the title and share without claiming success', async t => {
  const content = '9:/ :5pm 09/05 u@f.oQ 【普通大学生，再见。】长按复制打开抖音，即可阅读文章 ➝➝Example0001234➝➝';
  assert(shouldHandleMediaMessage(content, []));
  assert.equal(douyinPasscode(content)?.title, '普通大学生，再见。');
  t.mock.method(globalThis, 'fetch', async () => Response.redirect('https://www.douyin.com'));
  let saved = '';
  const flow = new ObsidianMediaWorkflow({ root: '.', inbox: '.', notify: async () => true,
    sink: { write: async input => { saved = input.content; return { relativePath: 'note.md', duplicate: false, attachmentCount: 0 }; },
      updateMedia: async () => {} } });
  assert.match(await flow.accept({ content, attachments: [], scopeId: 'me', senderId: 'me', messageId: '123' }), /未获取原文/u);
  assert(saved.includes(content));
});
