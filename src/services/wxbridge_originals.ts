import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, mkdirSync } from 'node:fs';
import fs from 'node:fs/promises';
import { hostname } from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { pipeline } from 'node:stream/promises';

export const syncLimit = 20 * 1024 * 1024;
export const downloadPort = 17863;
export interface Download {
  token: string;
  name: string;
  mime: string;
  size: number;
}
export const videoFolders = { douyin: '抖音', bilibili: '哔哩哔哩', youtube: 'YouTube', wechat: '微信', other: '其他' };
export interface VideoInfo {
  platform: keyof typeof videoFolders;
  title: string;
  id: string;
  url?: string;
  note?: string;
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
      CREATE TABLE IF NOT EXISTS converted (relative TEXT PRIMARY KEY, token TEXT NOT NULL)`);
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
    const record = this.db.prepare('SELECT name, size, videoPath FROM originals WHERE token = ?').get(token);
    if (!record) return null;
    const root = record.videoPath ? this.videos : this.directory;
    const file = path.join(root, String(record.videoPath ?? token));
    const real = await fs.realpath(file).catch(() => null);
    if (!real || !real.startsWith(await fs.realpath(root) + path.sep)) return null;
    const stat = await fs.lstat(file).catch(() => null);
    return stat?.isFile() && stat.size === record.size ? { file, size: stat.size, name: String(record.name) } : null;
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

  async archivedVideo(id: string) {
    const row = this.db.prepare('SELECT token FROM originals WHERE asset = ? ORDER BY rowid DESC LIMIT 1').get('video:' + id);
    return row ? (await this.locate(String(row.token)))?.file : null;
  }

  link(download: Download) {
    const name = download.name.replace(/[\r\n]/gu, ' ').replace(/([\\`*_[\]<>])/gu, '\\$1');
    return `${name} · [下载](<${this.baseUrl}/files/${download.token}>)`;
  }

  server() {
    return createServer(async (req, res) => {
      try {
        const token = /^\/files\/([a-f0-9]{32})$/u.exec(req.url ?? '')?.[1];
        const item = token && ['GET', 'HEAD'].includes(req.method) && await this.locate(token);
        if (!item) { res.writeHead(404).end(); return; }
        const name = encodeURIComponent(item.name).replace(/['()*]/gu, c => '%' + c.charCodeAt(0).toString(16));
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream', 'Content-Length': item.size,
          'Content-Disposition': "attachment; filename*=UTF-8''" + name,
          'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer',
        });
        if (req.method === 'HEAD') res.end();
        else await pipeline(createReadStream(item.file), res);
      } catch {
        if (!res.headersSent) res.writeHead(500).end();
        else res.destroy();
      }
    });
  }
}
