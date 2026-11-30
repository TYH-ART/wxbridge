import crypto from 'node:crypto';
import { createReadStream } from 'node:fs';
import { parseMediaRequest } from './obsidian_media_workflow.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseDocument } from 'yaml';
import { defaultCodexBridgeStateDir } from '../platforms/weixin/config.js';
import { createVideoThumbnailJpeg } from '../platforms/weixin/official/media/thumbnail.js';
import { WxBridgeOriginals, syncLimit, type Download, type VideoInfo } from './wxbridge_originals.js';
import type { InboundAttachment } from '../types/platform.js';

export type ObsidianMemoType = 'note' | 'task';

export interface ObsidianMemoWriteInput {
  content: string;
  createdAt?: Date;
  senderId?: string | null;
  messageId?: string | null;
  pinned?: boolean;
  type?: ObsidianMemoType;
  attachments?: InboundAttachment[];
  onDemand?: boolean;
  scopeId?: string;
}

export interface ObsidianMemoWriteResult {
  relativePath: string;
  duplicate: boolean;
  attachmentCount: number;
}

export interface ObsidianMemoSinkLike {
  enabled: boolean;
  write(input: ObsidianMemoWriteInput): Promise<ObsidianMemoWriteResult>;
  markOnDemand?(messageId: string, scope: string, index: number): Promise<string>;
  isAllowedSender(senderId: string | null): boolean;
}

export interface ObsidianMediaUpdate {
  id: string;
  title?: string;
  summary?: string;
  transcript?: string;
  transcriptionProvider?: string;
  status?: string;
  video?: { localPath: string; extension: string; platform?: VideoInfo['platform']; url?: string };
}

interface Attachment { path: string; name: string; mime: string; size: number; managed: boolean }
interface SinkOptions {
  originals: WxBridgeOriginals;
  vaultPath: string;
  memoDirectory: string;
  attachmentDirectory: string;
  allowedSenders: Set<string>;
  discovery: boolean;
  appendWechatTag: boolean;
}

export class ObsidianMemoSink implements ObsidianMemoSinkLike {
  public readonly enabled = true;
  private readonly mediaUpdates = new Map<string, Promise<void>>();

  public constructor(private readonly options: SinkOptions) {
    for (const directory of [options.originals.directory, options.originals.videos]) {
      if (pathIsInside(options.vaultPath, directory)) throw new Error('原件目录必须在 Vault 外');
    }
    assertInside(this.options.vaultPath, this.options.memoDirectory);
    assertInside(this.options.vaultPath, this.options.attachmentDirectory);
  }

  public isAllowedSender(senderId: string | null): boolean {
    if (this.options.allowedSenders.size > 0) {
      return Boolean(senderId && this.options.allowedSenders.has(senderId));
    }
    return this.options.discovery;
  }

  public async write(input: ObsidianMemoWriteInput): Promise<ObsidianMemoWriteResult> {
    const content = String(input.content ?? '').replace(/\r\n/g, '\n').trim();
    if (!content) throw new Error('Memo 内容不能为空');
    const createdAt = input.createdAt ?? new Date();
    const messageId = String(input.messageId ?? '').trim();
    const stableId = messageId || crypto.createHash('sha256')
      .update(`${input.senderId ?? ''}\n${createdAt.toISOString()}\n${content}`)
      .digest('hex').slice(0, 24);
    await fs.mkdir(this.options.memoDirectory, { recursive: true });
    await fs.mkdir(this.options.attachmentDirectory, { recursive: true });

    const baseName = `${formatMemoBasename(createdAt)}-wx-${safePart(stableId)}`;
    const memoPath = path.join(this.options.memoDirectory, `${baseName}.md`);
    const previous = messageId ? await this.findMessage(messageId) : null;
    if (previous || (await fs.stat(memoPath).catch(() => null))) {
      return {
        relativePath: relativeVaultPath(this.options.vaultPath, previous ?? memoPath),
        duplicate: true,
        attachmentCount: 0,
      };
    }

    const note = relativeVaultPath(this.options.vaultPath, memoPath);
    const attachments: Attachment[] = [];
    const downloads: Download[] = [];
    let covers = '';
    for (const [index, item] of (input.attachments ?? []).entries()) {
      if (!item.localPath) continue;
      const name = item.fileName || path.basename(item.localPath);
      const fileName = formatMemoBasename(createdAt) + '-' + safePart(stableId) + '-' + (index + 1) + '-' + safeFileName(name);
      const mime = item.mimeType || inferMime(name);
      const videoMime = mime.startsWith('video/') ? mime : inferMime(name);
      const size = (await fs.stat(item.localPath)).size;
      const video: VideoInfo | undefined = item.kind === 'video' || videoMime.startsWith('video/')
        ? { platform: 'wechat', title: path.parse(name).name, id: safePart(stableId) + '-' + (index + 1), note } : undefined;
      if (size > syncLimit || input.onDemand || video) {
        downloads.push(await this.options.originals.save(item.localPath, note + '/' + fileName, name,
          video ? (videoMime.startsWith('video/') ? videoMime : 'video/mp4') : mime, video));
        if (video) covers += await this.cover(item.localPath, video.id);
        continue;
      }
      const destination = path.join(this.options.attachmentDirectory, fileName);
      await atomicCopy(item.localPath, destination);
      attachments.push({ path: relativeVaultPath(this.options.vaultPath, destination), name, mime, size, managed: true });
    }
    const timestamp = formatLocalIso(createdAt);
    const body = this.formatBody(content);
    const frontmatter = [
      '---',
      `created: ${timestamp}`,
      `modified: ${timestamp}`,
      `pinned: ${input.pinned === true ? 'true' : 'false'}`,
      'source: wechat',
      `type: ${input.type === 'task' ? 'task' : 'note'}`,
      `completed: ${input.type === 'task' ? 'false' : 'false'}`,
      'completedAt:',
      `attachments: ${attachments.length ? '\n' + attachments.map((item) => `  - path: ${yamlString(item.path)}\n    name: ${yamlString(item.name)}\n    mime: ${yamlString(item.mime)}\n    size: ${item.size}\n    managed: true`).join('\n') : '[]'}`,
      ...(downloads.length ? ['wxbridgeDownloads: ' + JSON.stringify(downloads)] : []),
      ...(input.scopeId && input.senderId ? ['wxbridgeOwner: ' + scopeHash(JSON.stringify([input.scopeId, input.senderId]))] : []),
      `wechatMsgId: ${yamlString(messageId || stableId)}`,
      '---',
      '',
    ].join('\n');
    const document = `${frontmatter}${body}${covers}${this.downloadLinks(downloads)}\n`;
    try {
      await fs.writeFile(memoPath, document, { encoding: 'utf8', flag: 'wx' });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        return { relativePath: relativeVaultPath(this.options.vaultPath, memoPath), duplicate: true, attachmentCount: 0 };
      }
      throw error;
    }
    return {
      relativePath: relativeVaultPath(this.options.vaultPath, memoPath),
      duplicate: false,
      attachmentCount: attachments.length + downloads.length,
    };
  }

  public async findArchivedVideo(id: string): Promise<string | null> {
    if (!/^[a-f0-9]{12}$/u.test(id)) return null;
    const stored = await this.options.originals.archivedVideo(id);
    if (stored) return stored;
    for (const extension of ['.mp4', '.mov', '.mkv', '.webm', '.m4v']) {
      const candidate = path.join(this.options.attachmentDirectory, `video-${id}${extension}`);
      if ((await fs.stat(candidate).catch(() => null))?.isFile()) return candidate;
    }
    return null;
  }

  public async findWechatVideo(messageId: string): Promise<{ note: string; file: string } | null> {
    const memoPath = await this.findMessage(messageId);
    if (!memoPath) return null;
    const [header] = splitMemo(await fs.readFile(memoPath, 'utf8'));
    const meta = parseHeader(header).toJS();
    const synced = (meta.attachments ?? []).filter((a: Attachment) => a.mime?.startsWith('video/'));
    const remote = (meta.wxbridgeDownloads ?? []).filter((a: Download) => a.mime?.startsWith('video/'));
    if (synced.length + remote.length !== 1) return null;
    const file = synced.length ? await this.attachmentFile(synced[0].path) : (await this.options.originals.locate(remote[0].token))?.file;
    return file ? { file, note: relativeVaultPath(this.options.vaultPath, memoPath) } : null;
  }

  private async findMessage(id: string) {
    const names = await fs.readdir(this.options.memoDirectory).catch(error => {
      if (error.code === 'ENOENT') return [] as string[];
      throw error;
    });
    for (const name of names.filter(n => n.endsWith('-wx-' + safePart(id) + '.md'))) {
      const file = path.join(this.options.memoDirectory, name);
      const [header] = splitMemo(await fs.readFile(file, 'utf8'));
      if (String(parseHeader(header).get('wechatMsgId')) === id) return file;
    }
    return null;
  }

  private async attachmentFile(relative: string) {
    const file = await fs.realpath(path.resolve(this.options.vaultPath, relative)).catch(() => null);
    if (file) assertInside(await fs.realpath(this.options.attachmentDirectory), file);
    return file;
  }

  private downloadLinks(items: Download[]) {
    return items.length ? '\n\n' + items.map(item => this.options.originals.link(item)).join('\n\n') : '';
  }

  private async cover(source: string, id: string) {
    const target = path.join(this.options.attachmentDirectory, 'cover-' + id + '.jpg');
    const thumb = await createVideoThumbnailJpeg(source);
    if (!thumb) return '';
    try {
      await atomicCopy(thumb.filePath, target);
      return '\n\n![视频封面](<' + relativeVaultPath(this.options.memoDirectory, target) + '>)';
    } finally { await thumb.cleanup(); }
  }

  public async updateMedia(relativePath: string, update: ObsidianMediaUpdate): Promise<void> {
    const resolved = path.resolve(this.options.vaultPath, relativePath);
    const previous = this.mediaUpdates.get(resolved) ?? Promise.resolve();
    const pending = previous.catch(() => {}).then(() => this.writeMediaUpdate(resolved, update));
    this.mediaUpdates.set(resolved, pending);
    try {
      await pending;
    } finally {
      if (this.mediaUpdates.get(resolved) === pending) this.mediaUpdates.delete(resolved);
    }
  }

  private async writeMediaUpdate(memoPath: string, update: ObsidianMediaUpdate): Promise<void> {
    assertInside(this.options.memoDirectory, memoPath);
    const original = await fs.readFile(memoPath, 'utf8');
    const [frontmatter, body] = splitMemo(original);
    let metadata = frontmatter;
    let appended = '';
    if (update.video) {
      if (!/^[a-f0-9]{12}$/u.test(update.id) || !/^\.[a-z0-9]{1,8}$/u.test(update.video.extension)) throw new Error('视频编号或格式无效');
      const name = 'video-' + update.id + update.video.extension;
      const info: VideoInfo = { platform: update.video.platform ?? 'other', title: update.title || name,
        id: update.id, url: update.video.url, note: relativeVaultPath(this.options.vaultPath, memoPath) };
      const download = await this.options.originals.save(update.video.localPath, 'video:' + update.id,
        (update.title || 'video-' + update.id).slice(0, 160) + update.video.extension, inferMime(name), info);
      const doc = parseHeader(frontmatter);
      const items: Download[] = doc.toJS().wxbridgeDownloads ?? [];
      if (!items.some(item => item.token === download.token)) {
        doc.set('wxbridgeDownloads', [...items, download]);
        metadata = serializeHeader(doc);
        appended = await this.cover(update.video.localPath, update.id) + this.downloadLinks([download]);
      }
    }

    if (update.transcript) {
      const videos: Download[] = (parseHeader(metadata).toJS().wxbridgeDownloads ?? []).filter((item: Download) => item.mime.startsWith('video/'));
      if (videos.length === 1) await this.options.originals.saveTranscript(videos[0].token, update.transcript);
    }
    const start = `<!-- wxbridge-media:${update.id}:start -->`;
    const end = `<!-- wxbridge-media:${update.id}:end -->`;
    const sections = [update.title && `## ${update.title.replace(/[\r\n]+/gu, ' ')}`,
      update.status, update.summary && `### 摘要\n\n${update.summary}`,
      update.transcript && `### 转写${update.transcriptionProvider ? ' · ' + update.transcriptionProvider.replace(/[\r\n]+/gu, ' ') : ''}\n\n${update.transcript}`].filter(Boolean);
    const block = [start, ...sections.map(section => section.replaceAll(start, '').replaceAll(end, '')), end].join('\n\n');
    const from = body.indexOf(start);
    const to = body.indexOf(end, from + start.length);
    const updated = from >= 0 && to >= 0
      ? `${body.slice(0, from)}${block}${body.slice(to + end.length)}`
      : `${body.trimEnd()}\n\n${block}\n`;
    const temporary = `${memoPath}.${crypto.randomUUID()}.tmp`;
    try {
      await fs.writeFile(temporary, `${metadata}\n---\n${updated}${appended}`, { flag: 'wx' });
      if (await fs.readFile(memoPath, 'utf8') !== original) throw new Error('Memo 正在编辑，稍后重试');
      await fs.rename(temporary, memoPath);
    } finally {
      await fs.unlink(temporary).catch(() => {});
    }
  }

  public async markOnDemand(messageId: string, scope: string, index: number) {
    const file = await this.findMessage(messageId);
    if (!file) return '找不到引用的附件笔记。';
    const [header] = splitMemo(await fs.readFile(file, 'utf8'));
    if (parseHeader(header).get('wxbridgeOwner') !== scopeHash(scope)) return '无法确认这条附件笔记属于当前聊天。';
    return this.convertSelected(file, index);
  }

  public async markLocalAttachment(note: string, index: number) {
    const file = path.resolve(this.options.vaultPath, note);
    assertInside(await fs.realpath(this.options.memoDirectory), await fs.realpath(file));
    if (!file.endsWith('.md')) throw new Error('请选择微信 Memo');
    return this.convertSelected(file, index);
  }

  private async convertSelected(file: string, index: number) {
    if (!Number.isSafeInteger(index) || index < 1) throw new Error('附件编号从 1 开始');
    const count = await this.convertMemo(file, index);
    await this.cleanupConversions();
    return count ? '这个附件已改为按需下载。' : '没有对应的同步附件，请检查编号或笔记中的下载链接。';
  }

  public async migrateAttachments() {
    const names = await fs.readdir(this.options.memoDirectory);
    let converted = 0;
    for (const name of names.filter(n => /-wx-[\w-]+\.md$/u.test(n))) {
      converted += await this.convertMemo(path.join(this.options.memoDirectory, name));
    }
    await this.cleanupConversions();
    return converted;
  }

  private async convertMemo(file: string, selected?: number) {
    const original = await fs.readFile(file, 'utf8');
    const [header, body] = splitMemo(original);
    const doc = parseHeader(header);
    const meta = doc.toJS();
    if (meta.source !== 'wechat' || !meta.wechatMsgId || !Array.isArray(meta.attachments)) return 0;
    let upgraded = body;
    let upgradedLinks = 0;
    let covers = '';
    if (selected === undefined) {
      const matches = new Map<string, Download>((meta.wxbridgeDownloads ?? [])
        .filter((item: Download) => item.mime?.startsWith('video/'))
        .map((item: Download) => [item.token, item]));
      upgraded = body.replace(/^[^\r\n]+ · \[下载\]\(<https?:\/\/[^>\s]+\/files\/([a-f0-9]{32})>\)$/gmu, (line, token) => {
        const item = matches.get(token);
        if (!item) return line;
        upgradedLinks++;
        return this.options.originals.link(item);
      });
      if (upgradedLinks && matches.size === 1 && !body.includes('![视频封面]')) {
        const token = matches.keys().next().value;
        const originalVideo = await this.options.originals.locate(token);
        if (originalVideo) covers += await this.cover(originalVideo.file, token);
      }
    }
    const kept: Attachment[] = [];
    const downloads: Download[] = [];
    const note = relativeVaultPath(this.options.vaultPath, file);
    for (const [index, item] of (meta.attachments as Attachment[]).entries()) {
      kept.push(item);
      if (!item.managed || typeof item.path !== 'string' || (selected && index + 1 !== selected)) continue;
      const filename = path.basename(item.path);
      const archived = /^video-([a-f0-9]{12})\.(?:mp4|mov|mkv|webm|m4v)$/iu.exec(filename);
      const receivedPrefix = path.basename(file, '.md').replace('-wx-', '-') + '-';
      if (!archived && !filename.startsWith(receivedPrefix)) continue;
      const source = await this.attachmentFile(item.path);
      if (!source) continue;
      const size = (await fs.stat(source)).size;
      const inferred = inferMime(filename);
      const video = !!archived || item.mime?.startsWith('video/') || inferred.startsWith('video/');
      if (selected === undefined && !video && size <= syncLimit) continue;
      const id = archived?.[1] ?? safePart(String(meta.wechatMsgId)) + '-' + (index + 1);
      const link = archived ? parseMediaRequest(body, []) : null;
      const heading = archived && body.split('<!-- wxbridge-media:' + id + ':start -->')[1]?.match(/^## (.+)$/mu)?.[1];
      const info: VideoInfo | undefined = video ? {
        platform: archived ? link?.platform ?? 'other' : 'wechat', id, url: link?.url, title: heading || path.parse(item.name || filename).name, note,
      } : undefined;
      const mime = video && !item.mime?.startsWith('video/') ? inferred : item.mime || inferred;
      const download = await this.options.originals.save(source, archived ? 'video:' + id : note + '/' + filename,
        item.name || filename, mime, info);
      this.options.originals.trackConversion(item.path, download.token);
      if (video) covers += await this.cover(source, id);
      downloads.push(download);
      kept.pop();
    }
    if (!downloads.length && !upgradedLinks) return 0;
    if (downloads.length) {
      doc.set('attachments', kept);
      doc.set('wxbridgeDownloads', [...(meta.wxbridgeDownloads ?? []), ...downloads]);
    }
    const metadata = downloads.length ? serializeHeader(doc) : header;
    const temp = file + '.' + crypto.randomUUID() + '.tmp';
    try {
      await fs.writeFile(temp, metadata + '\n---\n' + upgraded.trimEnd() + covers + this.downloadLinks(downloads) + '\n', { flag: 'wx' });
      if (await fs.readFile(file, 'utf8') !== original) throw new Error('笔记正在编辑，请重试');
      await fs.rename(temp, file);
    } finally { await fs.rm(temp, { force: true }); }
    return downloads.length + upgradedLinks;
  }

  private async cleanupConversions() {
    const pending = this.options.originals.conversions();
    if (!pending.length) return;
    // Retain a vault copy while any note still references its path, including user-written embeds.
    const referenced = new Set<string>();
    const entries = await fs.readdir(this.options.vaultPath, { recursive: true, withFileTypes: true });
    for (const entry of entries.filter(e => e.isFile() && e.name.endsWith('.md'))) {
      const document = await fs.readFile(path.join(entry.parentPath, entry.name), 'utf8');
      const [metadata, ...rest] = document.split('\n---\n');
      const text = metadata.replace(/^wxbridgeDownloads:[^\n]*(?:\n[ \t]+[^\n]*)*/mu, '') + rest.join('\n---\n').replace(/^[^\n]* · \[(?:下载|下载原视频)\]\(<https?:\/\/[^>\s]+\/files\/[a-f0-9]{32}>\)$/gmu, '');
      for (const item of pending) {
        const name = path.basename(item.relative);
        if (text.includes(name) || text.includes(encodeURIComponent(name))) referenced.add(item.relative);
      }
    }
    for (const item of pending) {
      if (referenced.has(item.relative)) continue;
      const source = await this.attachmentFile(item.relative);
      const stored = await this.options.originals.locate(item.token);
      if (source && stored) {
        const digest = async (file: string) => {
          const hash = crypto.createHash('sha256');
          for await (const chunk of createReadStream(file)) hash.update(chunk);
          return hash.digest('hex');
        };
        const before = await fs.stat(source);
        if (await digest(source) !== item.digest || await digest(stored.file) !== item.digest) continue;
        const after = await fs.stat(source);
        if (after.ino !== before.ino || after.mtimeMs !== before.mtimeMs) continue;
        await fs.unlink(source);
      }
      if (stored) this.options.originals.finishConversion(item.relative);
    }
  }

  private formatBody(content: string): string {
    const tagged = this.options.appendWechatTag && !/(^|\s)#微信(?:\s|$)/u.test(content)
      ? `${content}\n#微信`
      : content;
    // A blank first line keeps the inbound WeChat text in the Memos body.
    return `\n\n${tagged}`;
  }
}

function splitMemo(document: string): [string, string] {
  const end = document.indexOf('\n---\n', 4);
  if (!document.startsWith('---\n') || end < 0) throw new Error('找不到 Memo 元数据');
  return [document.slice(0, end), document.slice(end + 5)];
}

export function createObsidianMemoSinkFromEnv(env: NodeJS.ProcessEnv = process.env, originals?: WxBridgeOriginals): ObsidianMemoSink | null {
  const vaultPath = path.resolve(env.OBSIDIAN_VAULT_PATH?.trim() || '/vault');
  const memoRelative = safeRelative(env.OBSIDIAN_MEMOS_DIR?.trim() || 'Memos');
  const attachmentRelative = safeRelative(env.OBSIDIAN_MEMOS_ATTACHMENTS_DIR?.trim() || `${memoRelative}/_attachments`);
  const allowedSenders = new Set((env.OBSIDIAN_MEMO_ALLOWED_SENDERS ?? env.WEIXIN_MEMO_ALLOWED_SENDERS ?? '')
    .split(',').map((item) => item.trim()).filter(Boolean));
  const discovery = parseBoolean(env.OBSIDIAN_MEMO_DISCOVERY, false);
  const appendWechatTag = parseBoolean(env.OBSIDIAN_MEMO_APPEND_TAG, true);
  if (!parseBoolean(env.OBSIDIAN_MEMO_ENABLED, true)) return null;
  if (allowedSenders.size === 0 && !discovery) {
    process.stderr.write('[obsidian-memos] no allowed sender configured; inbound WeChat messages will be denied until OBSIDIAN_MEMO_DISCOVERY=true or OBSIDIAN_MEMO_ALLOWED_SENDERS is set.\n');
  }
  return new ObsidianMemoSink({
    originals: originals ?? createOriginals(env),
    vaultPath,
    memoDirectory: path.resolve(vaultPath, memoRelative),
    attachmentDirectory: path.resolve(vaultPath, attachmentRelative),
    allowedSenders,
    discovery,
    appendWechatTag,
  });
}

function safeRelative(value: string): string {
  const normalized = value.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized || normalized.split('/').some((part) => !part || part === '..' || part === '.obsidian')) {
    throw new Error('Obsidian 目录必须是 Vault 内的安全相对路径');
  }
  return normalized;
}

function assertInside(root: string, target: string): void {
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = path.resolve(target);
  if (resolvedTarget !== resolvedRoot && !resolvedTarget.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw new Error('Obsidian 路径必须位于 Vault 内');
  }
}

function relativeVaultPath(vaultPath: string, filePath: string): string {
  return path.relative(vaultPath, filePath).split(path.sep).join('/');
}

function yamlString(value: string): string {
  return JSON.stringify(value);
}

function safePart(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80) || 'message';
}

function safeFileName(value: string): string {
  const sanitized = value.trim().replace(/[\\/:*?"<>|]/g, '-').replace(/\s+/g, ' ');
  return (sanitized || 'attachment').slice(0, 100);
}

function formatMemoBasename(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function formatLocalIso(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const absolute = Math.abs(offsetMinutes);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}${sign}${pad(Math.floor(absolute / 60))}:${pad(absolute % 60)}`;
}

function inferMime(name: string): string {
  const extension = path.extname(name).toLowerCase();
  const map: Record<string, string> = {
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
    '.webp': 'image/webp', '.pdf': 'application/pdf', '.txt': 'text/plain', '.md': 'text/markdown',
    '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.m4v': 'video/x-m4v', '.webm': 'video/webm',
    '.mkv': 'video/x-matroska', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4',
  };
  return map[extension] ?? 'application/octet-stream';
}

function parseBoolean(value: unknown, fallback: boolean): boolean {
  if (value === undefined || value === null || String(value).trim() === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(value).trim().toLowerCase());
}

export function createOriginals(env: NodeJS.ProcessEnv, stateDir = env.CODEXBRIDGE_STATE_DIR || defaultCodexBridgeStateDir()) {
  return new WxBridgeOriginals(path.resolve(stateDir, 'private', 'originals'), env.WXBRIDGE_DOWNLOAD_BASE_URL, env.WXBRIDGE_VIDEO_DIR);
}

function scopeHash(scope: string) { return crypto.createHash('sha256').update(scope).digest('hex'); }
function pathIsInside(root: string, file: string) {
  return path.resolve(file) === path.resolve(root) || path.resolve(file).startsWith(path.resolve(root) + path.sep);
}
function parseHeader(header: string) {
  const doc = parseDocument(header.slice(4), { schema: 'core' });
  if (doc.errors.length) throw new Error('无法解析笔记元数据');
  return doc;
}
function serializeHeader(doc: ReturnType<typeof parseHeader>) {
  return '---\n' + doc.toString({ lineWidth: 0 }).trimEnd();
}
async function atomicCopy(source: string, destination: string) {
  const temp = destination + '.' + crypto.randomUUID() + '.tmp';
  try {
    await fs.copyFile(source, temp);
    await fs.rename(temp, destination);
  } finally { await fs.rm(temp, { force: true }); }
}
