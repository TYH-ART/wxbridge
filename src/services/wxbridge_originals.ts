import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, mkdirSync } from 'node:fs';
import fs from 'node:fs/promises';
import { hostname } from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { videoCardPage } from './wxbridge_video_card.js';
import { resolveFfmpegPath } from '../core/media_tool_paths.js';

const run = promisify(execFile);

export const syncLimit = 20 * 1024 * 1024;
export const downloadPort = 17863;
export interface Download {
  token: string;
  name: string;
  mime: string;
  size: number;
}
export const videoFolders = { x: 'X', douyin: '抖音', bilibili: '哔哩哔哩', youtube: 'YouTube', vimeo: 'Vimeo',
  dailymotion: 'Dailymotion', youku: '优酷', tiktok: 'TikTok', wechat: '微信', other: '其他' };
export function usesVideoCover(platform?: string) {
  return platform === 'douyin' || platform === 'bilibili' || platform === 'youtube';
}

export interface VideoInfo {
  platform: keyof typeof videoFolders;
  title: string;
  id: string;
  url?: string;
  note?: string;
  cover?: boolean;
}

function readableName(value: string) {
  let result = '';
  for (const ch of value.normalize('NFC').replace(/[\x00-\x1f\x7f/\\:*?"<>|]/gu, '-').trim()) {
    if (Buffer.byteLength(result + ch) > 120) break;
    result += ch;
  }
  return result.replace(/^\.+/u, '') || '视频';
}

const validToken = /^[a-f0-9]{32}$/u;

export class WxBridgeOriginals {
  private database?: DatabaseSync;
  private previewJob?: { token: string; encoding: Promise<void> };
  readonly baseUrl: string;

  constructor(readonly directory: string, baseUrl = `http://${hostname()}:${downloadPort}`,
    readonly videos = path.join(directory, '视频归档')) {
    const url = new URL(baseUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error('Invalid WXBRIDGE_DOWNLOAD_BASE_URL');
    }
    this.baseUrl = url.href.replace(/\/$/u, '');
  }

  private get db() {
    if (!this.database) {
      mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      const db = new DatabaseSync(path.join(this.directory, 'originals.sqlite'));
      db.exec(`CREATE TABLE IF NOT EXISTS originals (
        token TEXT PRIMARY KEY, asset TEXT NOT NULL, digest TEXT NOT NULL, name TEXT NOT NULL,
        mime TEXT NOT NULL, size INTEGER NOT NULL, videoPath TEXT, UNIQUE(asset, digest)
      );
      CREATE TABLE IF NOT EXISTS converted (relative TEXT PRIMARY KEY, token TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS requested_video_sync (token TEXT PRIMARY KEY, due INTEGER NOT NULL)`);
      this.database = db;
    }
    return this.database;
  }

  close() {
    this.database?.close();
    this.database = undefined;
  }

  async save(source: string, asset: string, name: string, mime: string, video?: VideoInfo): Promise<Download> {
    const db = this.db;
    const token = randomUUID().replaceAll('-', '');
    const folder = video ? path.join(this.videos, videoFolders[video.platform]) : this.directory;
    await fs.mkdir(folder, { recursive: true, mode: 0o700 });
    const temporary = path.join(folder, '.' + token + '.part');
    try {
      await fs.copyFile(source, temporary, fs.constants.COPYFILE_EXCL);
      await fs.chmod(temporary, 0o600);
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(temporary)) hash.update(chunk);
      const digest = hash.digest('hex');
      const { size } = await fs.stat(temporary);
      const extension = /^\.[a-z0-9]{1,8}$/iu.exec(path.extname(name))?.[0] ?? '.bin';
      const filename = video ? readableName(video.title) + ' [' + readableName(video.id).slice(0, 32) + '-' + digest.slice(0, 12) + ']' + extension : token;
      const videoPath = video ? path.join(videoFolders[video.platform], filename) : null;
      const previous = db.prepare('SELECT token, videoPath FROM originals WHERE asset = ? AND digest = ?').get(asset, digest);
      const storedToken = String(previous?.token ?? token);
      const storedPath = previous?.videoPath ? String(previous.videoPath) : videoPath;
      const file = storedPath ? path.join(this.videos, storedPath) : path.join(this.directory, storedToken);
      await fs.rename(temporary, file);
      if (video) {
        const sidecar = file + '.json';
        await fs.writeFile(temporary, JSON.stringify({ ...video, name, size, sha256: digest, file: path.basename(file) }, null, 2) + '\n', { mode: 0o600 });
        await fs.rename(temporary, sidecar);
      }
      db.prepare('INSERT OR IGNORE INTO originals(token, asset, digest, name, mime, size, videoPath) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(storedToken, asset, digest, name, mime, size, storedPath);
      const saved = db.prepare('SELECT token, name, mime, size FROM originals WHERE asset = ? AND digest = ?').get(asset, digest);
      return saved as unknown as Download;
    } finally {
      await fs.rm(temporary, { force: true });
    }
  }

  async locate(token: string) {
    if (!validToken.test(token)) return null;
    const record = this.db.prepare('SELECT name, size, mime, videoPath FROM originals WHERE token = ?').get(token);
    if (!record) return null;
    const root = record.videoPath ? this.videos : this.directory;
    const file = path.join(root, String(record.videoPath ?? token));
    const real = await fs.realpath(file).catch(() => null);
    if (!real || !real.startsWith(await fs.realpath(root) + path.sep)) return null;
    const stat = await fs.lstat(file).catch(() => null);
    return stat?.isFile() && stat.size === record.size ? { file, size: stat.size, name: String(record.name), mime: String(record.mime), video: Boolean(record.videoPath) } : null;
  }

  async saveTranscript(token: string, text: string) {
    const video = await this.locate(token);
    if (!video || !video.file.startsWith(this.videos + path.sep)) return;
    const file = video.file + '.transcript.txt';
    const temp = file + '.' + randomUUID() + '.tmp';
    try {
      await fs.writeFile(temp, text.trim() + '\n', { mode: 0o600, flag: 'wx' });
      await fs.rename(temp, file);
    } finally { await fs.rm(temp, { force: true }); }
  }

  trackConversion(relative: string, token: string) {
    this.db.prepare('INSERT OR REPLACE INTO converted VALUES (?, ?)').run(relative, token);
  }

  conversions() {
    return this.db.prepare('SELECT relative, converted.token, digest FROM converted JOIN originals USING(token)').all() as
      Array<{ relative: string; token: string; digest: string }>;
  }

  finishConversion(relative: string) { this.db.prepare('DELETE FROM converted WHERE relative = ?').run(relative); }

  async videoUrl(id: string) {
    const row = this.db.prepare('SELECT token FROM originals WHERE asset = ? ORDER BY rowid DESC LIMIT 1').get('video:' + id);
    return row ? this.baseUrl + '/watch/' + row.token : undefined;
  }

  async archivedVideo(id: string) {
    const row = this.db.prepare('SELECT token FROM originals WHERE asset = ? ORDER BY rowid DESC LIMIT 1').get('video:' + id);
    return row ? (await this.locate(String(row.token)))?.file : null;
  }

  async videoDetails(token: string) {
    const item = await this.locate(token);
    if (!item?.video) return null;
    const info: VideoInfo | null = await fs.readFile(item.file + '.json', 'utf8')
      .then(text => JSON.parse(text)).catch(() => null);
    return info && { ...item, info };
  }

  async coverVideo(token: string) {
    const item = await this.videoDetails(token);
    if (!item) return null;
    const { info } = item;
    return info.note && /^[\w-]+$/u.test(info.id)
      ? { ...item, note: info.note, id: info.id } : null;
  }

  link(download: Download, cover = false) {
    const name = download.name.replace(/[\r\n]/gu, ' ').replace(/([\\`*_[\]<>])/gu, '\\$1');
    const url = this.baseUrl;
    if (!cover) return `${name} · [下载](<${url}/files/${download.token}>)`;
    return `**▶ 视频** · ${name} · [查看原视频](<${url}/watch/${download.token}>) · [下载原视频](<${url}/files/${download.token}>)`;
  }

  private async preview(token: string, source: string) {
    const directory = path.join(this.directory, 'previews-v1');
    const file = path.join(directory, token + '.mp4');
    let size = await fileSize(file);
    if (size) return { file, size };
    if (this.previewJob?.token !== token) {
      if (this.previewJob) return null;
      const encoding = this.encodePreview(source, file).finally(() => { this.previewJob = undefined; });
      this.previewJob = { token, encoding };
    }
    await this.previewJob.encoding;
    size = await fileSize(file);
    if (!size) throw new Error('Empty MP4 preview');
    return { file, size };
  }

  private async encodePreview(source: string, target: string) {
    await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    const temp = target + '.' + randomUUID() + '.mp4';
    try {
      await run(resolveFfmpegPath(), [
        '-nostdin', '-hide_banner', '-loglevel', 'error', '-i', source,
        '-map', '0:V:0', '-map', '0:a:0?', '-sn', '-dn', '-map_metadata', '-1',
        '-vf', "fps=20,scale='min(640,iw)':'min(640,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
        '-c:v', 'libx264', '-preset', 'veryfast', '-threads', '2', '-pix_fmt', 'yuv420p',
        '-crf', '29', '-maxrate', '320k', '-bufsize', '640k', '-c:a', 'aac', '-ac', '1', '-b:a', '48k',
        '-movflags', '+faststart', temp,
      ], { timeout: 10 * 60_000 });
      await fs.chmod(temp, 0o600);
      await fs.rename(temp, target);
    } finally {
      await fs.rm(temp, { force: true });
    }
  }

  server(saveVideo?: (token: string) => Promise<boolean>) {
    const server = createServer(async (req, res) => {
      try {
        const route = /^\/(files|preview|watch|original|inline|card|viewing|save)\/([a-f0-9]{32})$/u.exec(req.url ?? '');
        if (!route || !(['save', 'viewing'].includes(route[1]) ? req.method === 'POST' : ['GET', 'HEAD'].includes(req.method))) { res.writeHead(404).end(); return; }
        const [, kind, token] = route;
        if (kind === 'card') {
          if (!await this.coverVideo(token)) { res.writeHead(404).end(); return; }
          const nonce = randomUUID();
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'private, no-store',
            'Referrer-Policy': 'no-referrer',
            'Content-Security-Policy': `default-src 'none'; img-src data:; media-src 'self'; connect-src 'self'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'`,
          }).end(req.method === 'HEAD' ? undefined : videoCardPage(token, nonce));
          return;
        }
        if (kind === 'save' || kind === 'viewing') {
          if (req.headers.origin !== new URL(this.baseUrl).origin || req.headers['x-wxbridge-save'] !== '1') {
            res.writeHead(403).end();
            return;
          }
          if (kind === 'viewing') {
            if (!saveVideo || !await this.coverVideo(token)) { res.writeHead(404).end(); return; }
            // Publishing an attachment refreshes Memos and would interrupt active playback.
            this.db.prepare('INSERT OR REPLACE INTO requested_video_sync VALUES (?, ?)').run(token, Date.now() + 45_000);
            res.writeHead(204).end();
          } else if (await saveVideo?.(token)) {
            this.db.prepare('DELETE FROM requested_video_sync WHERE token = ?').run(token);
            res.writeHead(204).end();
          } else res.writeHead(404).end();
          return;
        }
        const original = kind === 'original' || kind === 'inline';
        if (kind === 'watch') {
          if (!await this.coverVideo(token)) { res.writeHead(404).end(); return; }
          const nonce = randomUUID();
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
            'Referrer-Policy': 'no-referrer',
            'Content-Security-Policy': `default-src 'none'; media-src 'self'; connect-src 'self'; script-src 'nonce-${nonce}'; frame-ancestors 'none'`,
          }).end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>查看原视频</title>
<video controls playsinline preload="metadata" width="100%" src="/original/${token}"></video>
<button type="button">同步原视频</button> 播放后自动同步到其他设备。 <span role="status"></span>
<script nonce="${nonce}">
const video = document.querySelector('video');
const button = document.querySelector('button');
const status = document.querySelector('[role=status]');
async function save() {
  button.disabled = true;
  status.textContent = '正在保存原视频…';
  try {
    const response = await fetch('/save/${token}', {method:'POST', headers:{'X-WxBridge-Save':'1'}});
    if (!response.ok) throw Error();
    status.textContent = '原视频已保存到笔记。';
  } catch {
    status.textContent = '保存失败，请重试。';
    button.disabled = false;
  }
}
video.addEventListener('playing', () => { if (!button.disabled) void save(); });
button.addEventListener('click', save);
${req.headers['sec-fetch-user'] === '?1' && req.headers['sec-fetch-mode'] === 'navigate' ? 'void save();' : ''}
</script></html>`);
          return;
        }
        const item = original ? await this.videoDetails(token) : await this.locate(token);
        const preview = kind === 'preview';
        if (!item || (preview && !item.video)) { res.writeHead(404).end(); return; }
        const media = preview ? await this.preview(token, item.file) : item;
        if (!media) {
          res.writeHead(503, { 'Retry-After': '10', 'Content-Type': 'text/plain; charset=utf-8' })
            .end('正在准备另一条视频的压缩版，请稍后重试。');
          return;
        }
        const range = readRange(req.headers.range, media.size);
        if (range === false) { res.writeHead(416, { 'Content-Range': 'bytes */' + media.size }).end(); return; }
        if (kind === 'inline' && req.method === 'GET' && req.headers['sec-fetch-dest'] !== 'document' &&
          req.headers.purpose !== 'prefetch' && req.headers['sec-purpose'] !== 'prefetch') {
          if (!await saveVideo?.(token)) { res.writeHead(503).end(); return; }
        }
        const name = encodeURIComponent(item.name).replace(/['()*]/gu, c => '%' + c.charCodeAt(0).toString(16));
        res.writeHead(range ? 206 : 200, {
          'Content-Type': preview ? 'video/mp4' : original ? item.mime : 'application/octet-stream',
          'Content-Length': range ? range.end - range.start + 1 : media.size,
          ...(range ? { 'Content-Range': `bytes ${range.start}-${range.end}/${media.size}` } : {}),
          'Content-Disposition': preview || original ? 'inline' : "attachment; filename*=UTF-8''" + name,
          'Accept-Ranges': 'bytes',
          'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer',
        });
        if (req.method === 'HEAD') res.end();
        else await pipeline(createReadStream(media.file, range || undefined), res);
      } catch {
        if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' })
          .end('暂时无法打开这个文件。可返回笔记重试，或使用原视频下载链接。');
        else res.destroy();
      }
    });
    if (saveVideo) {
      let busy = false;
      const timer = setInterval(async () => {
        if (busy) return;
        busy = true;
        try {
          const due = this.db.prepare('SELECT token FROM requested_video_sync WHERE due <= ? LIMIT 1').get(Date.now());
          if (!due) return;
          const token = String(due.token);
          this.db.prepare('UPDATE requested_video_sync SET due = ? WHERE token = ?').run(Date.now() + 60_000, token);
          if (await saveVideo(token)) this.db.prepare('DELETE FROM requested_video_sync WHERE token = ?').run(token);
        } catch (error) { console.error('[wxbridge] 视频同步待重试', error); }
        finally { busy = false; }
      }, 5000);
      timer.unref();
      server.once('close', () => clearInterval(timer));
    }
    return server;
  }
}

async function fileSize(file: string) {
  const stat = await fs.lstat(file).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  return stat?.isFile() ? stat.size : 0;
}

function readRange(header: string | undefined, size: number): { start: number; end: number } | false | undefined {
  if (!header) return undefined;
  const match = /^bytes=(\d*)-(\d*)$/u.exec(header);
  if (!match || (!match[1] && !match[2])) return false;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  return start <= end ? { start, end } : false;
}
