import fs from 'node:fs/promises';
import path from 'node:path';

export interface SocialPost {
  title: string;
  text: string;
  author?: string;
  images: string[][];
  video?: boolean;
}

export function douyinPasscode(content: string) {
  if (!content.includes('抖音') || /https?:\/\//iu.test(content)) return null;
  const code = /[➝→➜]{1,3}\s*([\w-]{6,48})\s*[➝→➜]{1,3}/u.exec(content)?.[1];
  if (!code) return null;
  return { code, title: /【([^】\n]{1,250})】/u.exec(content)?.[1] || '抖音分享' };
}

export function parseTweet(tweet: any, id: string): SocialPost {
  if (tweet?.id_str !== id || typeof tweet.text !== 'string') throw Error('X 帖子不可用');
  const media = Array.isArray(tweet.mediaDetails) ? tweet.mediaDetails : [];
  let text = tweet.note_tweet?.text || tweet.text;
  for (const item of media) if (item.url) text = text.replaceAll(item.url, '');
  for (const item of tweet.entities?.urls ?? []) {
    if (item.url && item.expanded_url) text = text.replaceAll(item.url, () => item.expanded_url);
  }
  text = text.trim();
  const author = tweet.user?.name;
  const title = tweet.article?.title || text.split(/\r?\n/u)[0].slice(0, 100) || (author || 'X') + ' 的帖子';
  const photos = media.length ? media.filter(m => m.type === 'photo') : tweet.photos ?? [];
  return { title, author, text, images: photos.map(p => [p.media_url_https ?? p.url]),
    video: Boolean(tweet.video || media.some(m => ['video', 'animated_gif'].includes(m.type))) };
}

export async function readTweet(link: string, signal: AbortSignal) {
  const id = new URL(link).pathname.split('/').at(-1);
  if (!/^\d{1,22}$/u.test(id)) throw Error('无效的 X 帖子编号');
  const response = await fetch('https://cdn.syndication.twimg.com/tweet-result?id=' + id + '&token=a', {
    redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]),
  });
  if (!response.ok) throw Error('X 帖子暂时无法读取');
  return parseTweet(await response.json(), id);
}

function imageType(b: Buffer) {
  if (b.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) return 'jpg';
  if (b.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'png';
  if (b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  if (/^GIF8[79]a/u.test(b.toString('ascii', 0, 6))) return 'gif';
  if (b.toString('ascii', 4, 12) === 'ftypavif') return 'avif';
  throw Error('图片格式无效');
}

export async function savePictures(images: string[][], dir: string, signal: AbortSignal, request = fetch) {
  const files: string[] = [];
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(120000)]);
  let remaining = 150 * 1024 ** 2;
  for (const [index, candidates] of images.slice(0, 60).entries()) {
    for (const src of candidates.slice(0, 4)) {
      if (timeout.aborted || remaining <= 0) break;
      try {
        const url = new URL(src);
        if (url.protocol !== 'https:' || url.port || url.username || url.password ||
          !/^(?:pbs\.twimg\.com|[\w.-]+\.(?:douyinpic|douyincdn|byteimg|douyinstatic|toutiaoimg)\.com)$/iu.test(url.hostname)) continue;
        const response = await request(url, { redirect: 'error', signal: AbortSignal.any([timeout, AbortSignal.timeout(12000)]),
          headers: url.hostname === 'pbs.twimg.com' ? {} : { referer: 'https://www.douyin.com/' } });
        if (!response.ok || !response.body) { await response.body?.cancel(); continue; }
        let size = 0;
        const chunks: Uint8Array[] = [];
        for await (const chunk of response.body) {
          remaining -= chunk.length;
          size += chunk.length;
          if (remaining < 0 || size > 20 * 1024 ** 2) throw Error('图片过大');
          chunks.push(chunk);
        }
        const bytes = Buffer.concat(chunks);
        const file = path.join(dir, 'photo-' + (index + 1) + '.' + imageType(bytes));
        await fs.writeFile(file, bytes, { mode: 0o600 });
        files.push(file);
        break;
      } catch { signal.throwIfAborted(); }
    }
  }
  return files;
}
