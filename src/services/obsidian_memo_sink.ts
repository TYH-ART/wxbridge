import { createVideoThumbnailJpeg } from '../platforms/weixin/official/media/thumbnail.js';
import crypto from 'node:crypto';
import { createReadStream } from 'node:fs';
import { parseMediaRequest } from './obsidian_media_workflow.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseDocument } from 'yaml';
import { defaultCodexBridgeStateDir } from '../platforms/weixin/config.js';
import { WxBridgeOriginals, type Download, type VideoInfo } from './wxbridge_originals.js';
import { transcriptParagraph } from './wxbridge_transcript_text.js';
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
  mediaSource?: { url: string; platform?: VideoInfo['platform'] };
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
  status?: string;
  post?: { text: string; author?: string; pictures: string[] };
  video?: { localPath: string; extension: string; platform?: VideoInfo['platform']; url?: string };
}

interface MemoVideo { native?: boolean; parts?: string[]; size?: number; id: string; token: string; path: string; stream?: string; card?: string; width?: number; height?: number; duration?: number; poster?: string; watch?: string; synced?: boolean }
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
  private readonly mediaUpdates = new Map<string, Promise<unknown>>();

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
    const videos: MemoVideo[] = [];
    let videoTitle: string | undefined;
    for (const [index, item] of (input.attachments ?? []).entries()) {
      if (!item.localPath) continue;
      const name = item.fileName || path.basename(item.localPath);
      const fileName = formatMemoBasename(createdAt) + '-' + safePart(stableId) + '-' + (index + 1) + '-' + safeFileName(name);
      const inferred = inferMime(name);
      const mime = item.mimeType && item.mimeType !== 'application/octet-stream' ? item.mimeType
        : item.kind === 'video' && !inferred.startsWith('video/') ? 'video/mp4' : inferred;
      if (mime.startsWith('video/') || item.kind === 'video') {
        const id = safePart(stableId) + '-' + (index + 1);
        const title = directVideoTitle(name);
        const extension = videoExtension(name, mime);
        const video = await this.options.originals.save(item.localPath, note + '/' + fileName,
          title + extension, inferMime('video' + extension),
          { platform: 'wechat', id, title, note });
        const preview = await this.embedVideo(id, video.token, item.localPath);
        if (input.onDemand) videos.push(preview);
        else {
          const kept = await this.publishVideo(preview, video, item.localPath);
          videos.push(kept.video);
          attachments.push(kept.attachment);
        }
        videoTitle ??= title;
        continue;
      }
      if (input.onDemand) {
        downloads.push(await this.options.originals.save(item.localPath, note + '/' + fileName, name, mime));
        continue;
      }
      const { size } = await fs.stat(item.localPath);
      const destination = path.join(this.options.attachmentDirectory, fileName);
      await atomicCopy(item.localPath, destination);
      attachments.push({ path: relativeVaultPath(this.options.vaultPath, destination), name, mime, size, managed: true });
    }
    const timestamp = formatLocalIso(createdAt);
    const body = input.mediaSource || videos.length
      ? '\n' + (videoTitle ?? '视频') + videos.map(video => '\n\n' + videoEmbed(video)).join('')
      : this.formatBody(content);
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
      ...(videos.length ? ['wxbridgeVideos: ' + JSON.stringify(videos)] : []),
      ...(input.mediaSource ? ['wxbridgeMediaSource: ' + JSON.stringify(input.mediaSource)] : []),
      ...(input.mediaSource || videos.length ? ['wxbridgeSourceText: ' + yamlString(content)] : []),
      ...(input.scopeId && input.senderId ? ['wxbridgeOwner: ' + scopeHash(JSON.stringify([input.scopeId, input.senderId]))] : []),
      `wechatMsgId: ${yamlString(messageId || stableId)}`,
      '---',
      '',
    ].join('\n');
    const document = `${frontmatter}${body}${this.downloadLinks(downloads)}\n`;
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
      attachmentCount: attachments.length + downloads.length + videos.filter(v => !v.synced).length,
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
    const videos: MemoVideo[] = meta.wxbridgeVideos ?? [];
    if (synced.filter(a => !videos.some(v => v.path === a.path)).length + remote.length + videos.length !== 1) return null;
    const token = videos[0]?.token ?? remote[0]?.token;
    const file = token ? (await this.options.originals.locate(token))?.file
      ?? (videos[0] ? await this.attachmentFile(videos[0].path) : null)
      : await this.attachmentFile(synced[0].path);
    return file ? { file, note: relativeVaultPath(this.options.vaultPath, memoPath) } : null;
  }

  public async sourceText(note: string): Promise<string | undefined> {
    const file = path.resolve(this.options.vaultPath, note);
    assertInside(this.options.memoDirectory, file);
    const content = await fs.readFile(file, 'utf8').catch(() => null);
    if (!content) return undefined;
    const [header, body] = splitMemo(content);
    return parseHeader(header).toJS().wxbridgeSourceText ?? body.trim().split('\n')[0];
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

  private async embedVideo(id: string, token: string, source: string): Promise<MemoVideo> {
    const thumbnail = await createVideoThumbnailJpeg(source);
    try {
      const poster = thumbnail ? (await fs.readFile(thumbnail.filePath)).toString('base64') : undefined;
      const info = thumbnail?.info;
      const w = info?.width || 320;
      const h = info?.height || 180;
      const scale = Math.min(320 / w, 240 / h);
      return { id, token, path: '', native: true, poster,
        width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)),
        duration: Math.round((info?.durationMs || 0) / 1000) };
    } finally { await thumbnail?.cleanup(); }
  }

  private async publishVideo(preview: MemoVideo, item: Omit<Download, 'token'>, source: string) {
    const destination = path.join(this.options.attachmentDirectory, 'original-video-' + preview.token + videoExtension(source, item.mime));
    if ((await fs.stat(destination).catch(() => null))?.size !== item.size) await atomicCopy(source, destination);
    const relative = relativeVaultPath(this.options.vaultPath, destination);
    const parts = await writeSyncParts(source, destination, item.size);
    const video: MemoVideo = { id: preview.id, token: preview.token, path: relative, synced: true, native: true,
      poster: preview.poster, width: preview.width, height: preview.height, duration: preview.duration, size: item.size, parts };
    return { video, attachment: { path: relative, name: item.name, size: item.size, mime: item.mime, managed: true } };
  }

  public async keepOriginalVideo(token: string): Promise<boolean> {
    const video = await this.options.originals.coverVideo(token);
    if (!video) return false;
    const file = path.resolve(this.options.vaultPath, video.note);
    assertInside(await fs.realpath(this.options.memoDirectory), await fs.realpath(file));
    return this.editMedia(file, async () => {
      await this.convertLegacyVideo(file);
      const original = await fs.readFile(file, 'utf8');
      const [header, body] = splitMemo(original);
      const doc = parseHeader(header);
      const videos: MemoVideo[] = doc.toJS().wxbridgeVideos ?? [];
      const item = videos.find(item => item.token === token);
      if (!item) return false;
      const attachments: Attachment[] = doc.toJS().attachments ?? [];
      const preview = item.native || item.poster ? item : await this.embedVideo(item.id, token, video.file);
      const kept = await this.publishVideo(preview, video, video.file);
      if (item.native && item.synced && item.path === kept.video.path && item.size === video.size &&
        JSON.stringify(item.parts) === JSON.stringify(kept.video.parts) && attachments.some(a => a.path === item.path)) return true;
      doc.set('wxbridgeVideos', videos.map(row => row === item ? kept.video : row));
      doc.set('attachments', [...attachments.filter(a => a.path !== kept.attachment.path), kept.attachment]);
      await replaceMemo(file, original, serializeHeader(doc) + '\n---\n' + body.replace(videoEmbed(item), () => videoEmbed(kept.video)));
      return true;
    });
  }

  public async processVideoRequests(): Promise<void> {
    const directory = path.join(this.options.memoDirectory, '_wxbridge_requests');
    const files = await fs.readdir(directory).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    for (const name of files) {
      const token = /^([a-f0-9]{32})\.md$/u.exec(name)?.[1];
      if (!token) continue;
      try {
        // Keep a failed request for the next pass. Only archive-owned tokens resolve.
        if (await this.keepOriginalVideo(token)) await fs.rm(path.join(directory, name), { force: true });
      } catch (error) { console.error('[wxbridge] 视频接收待重试', error); }
    }
  }

  public async updateMedia(relativePath: string, update: ObsidianMediaUpdate): Promise<void> {
    const resolved = path.resolve(this.options.vaultPath, relativePath);
    return this.editMedia(resolved, () => this.writeMediaUpdate(resolved, update));
  }

  private async editMedia<T>(resolved: string, edit: () => Promise<T>): Promise<T> {
    const previous = this.mediaUpdates.get(resolved) ?? Promise.resolve();
    const pending = previous.catch(() => {}).then(edit);
    this.mediaUpdates.set(resolved, pending);
    try {
      return await pending;
    } finally {
      if (this.mediaUpdates.get(resolved) === pending) this.mediaUpdates.delete(resolved);
    }
  }

  private async writeMediaUpdate(memoPath: string, update: ObsidianMediaUpdate): Promise<void> {
    assertInside(this.options.memoDirectory, memoPath);
    const original = await fs.readFile(memoPath, 'utf8');
    const [frontmatter, currentBody] = splitMemo(original);
    const doc = parseHeader(frontmatter);
    const meta = doc.toJS();
    let videos: MemoVideo[] = meta.wxbridgeVideos ?? [];
    let body = currentBody;

    if (update.post) {
      if (!/^[a-f0-9]{12}$/u.test(update.id)) throw Error('无效的帖子编号');
      if (meta.wxbridgeMediaSource?.postId === update.id) return;
      const title = cleanVideoTitle(update.title || '图文');
      const attachments: Attachment[] = meta.attachments ?? [];
      await fs.mkdir(this.options.attachmentDirectory, { recursive: true });
      for (const source of update.post.pictures) {
        const name = path.basename(source);
        if (!/^photo-\d+\.(jpg|png|gif|webp|avif)$/u.test(name)) throw Error('图片格式无效');
        const destination = path.join(this.options.attachmentDirectory, update.id + '-' + name);
        await atomicCopy(source, destination);
        const mime = 'image/' + path.extname(name).slice(1).replace(/^jpg$/u, 'jpeg');
        attachments.push({ path: relativeVaultPath(this.options.vaultPath, destination),
          name, mime, size: (await fs.stat(destination)).size, managed: true });
      }
      const text = update.post.text.trim();
      const rest = text.startsWith(title + '\n') || text === title ? text.slice(title.length).trim() : text;
      const addition = body.replace(/^\s*视频(?:\n|$)/u, '').trim();
      body = '\n' + [title, rest, addition].filter(Boolean).join('\n\n') + '\n';
      doc.set('attachments', attachments);
      doc.set('wxbridgeMediaSource', { ...meta.wxbridgeMediaSource, postId: update.id, title, author: update.post.author || '' });
    } else if (update.video) {
      const { localPath, extension, platform, url } = update.video;
      if (!/^[a-f0-9]{12}$/u.test(update.id) || !/^\.[a-z0-9]{1,8}$/u.test(extension)) {
        throw new Error('视频编号或格式无效');
      }
      const title = cleanVideoTitle(update.title || '视频');
      const note = relativeVaultPath(this.options.vaultPath, memoPath);
      const download = await this.options.originals.save(localPath, 'video:' + update.id, title + extension,
        inferMime('video' + extension), { platform: platform ?? 'other', title, id: update.id, url, note });
      const previous = videos.find(item => item.id === update.id);
      const video = previous?.synced && previous.token === download.token ? previous : await this.embedVideo(update.id, download.token, localPath);
      if (previous) {
        body = body.replace(videoEmbed(previous), () => videoEmbed(video));
      } else {
        const parts = body.startsWith('\n\n') ? ['', body.trim()] : splitVideoBody(body);
        const share = url && !meta.wxbridgeMediaSource ? splitLegacyShare(parts[1]) : null;
        body = videoBody(meta.wxbridgeMediaSource?.title ? parts[0] : title, [videoEmbed(video), share?.remainder ?? parts[1]]);
        if (share) doc.set('wxbridgeSourceText', share.text);
      }
      videos = [...videos.filter(item => item.id !== update.id), video];
      doc.set('wxbridgeVideos', videos);
      if ((meta.wxbridgeMediaSource || url) && !meta.wxbridgeMediaSource?.title) {
        doc.set('wxbridgeMediaSource', { url, platform, ...meta.wxbridgeMediaSource, title });
      }
    } else if (update.title && meta.wxbridgeMediaSource && !meta.wxbridgeMediaSource.title) {
      const title = cleanVideoTitle(update.title);
      body = videoBody(title, [splitVideoBody(body)[1]]);
      doc.set('wxbridgeMediaSource', { ...meta.wxbridgeMediaSource, title });
    }

    if (update.summary) body = setMediaSection(body, 'summary', '### 摘要\n\n' + update.summary);
    if (update.transcript) {
      const text = transcriptParagraph(update.transcript);
      if (text) {
        if (videos.length === 1) await this.options.originals.saveTranscript(videos[0].token, text);
        body = setMediaSection(body, 'transcript', text);
      }
    }
    const next = serializeHeader(doc) + '\n---\n' + body;
    if (next !== original) await replaceMemo(memoPath, original, next);
  }

  public async migrateVideos(): Promise<number> {
    let updated = 0;
    for (const name of await fs.readdir(this.options.memoDirectory)) {
      if (!/-wx-[\w-]+\.md$/u.test(name)) continue;
      const file = path.join(this.options.memoDirectory, name);
      let changed = await this.editMedia(file, () => this.convertLegacyVideo(file));
      const [header] = splitMemo(await fs.readFile(file, 'utf8'));
      const videos: MemoVideo[] = parseHeader(header).toJS().wxbridgeVideos ?? [];
      for (const item of videos) {
        if (item.synced && !item.native && await this.keepOriginalVideo(item.token)) changed = true;
      }
      if (changed) updated++;
    }
    return updated;
  }

  private async convertLegacyVideo(file: string): Promise<boolean> {
    const original = await fs.readFile(file, 'utf8');
    const [header, currentBody] = splitMemo(original);
    const doc = parseHeader(header);
    const meta = doc.toJS();
    if (meta.source !== 'wechat' || !meta.wechatMsgId) return false;
    if (meta.wxbridgeVideos?.length) {
      let body = currentBody;
      const videos = (meta.wxbridgeVideos as MemoVideo[]).map(item => {
        if (!item.card || item.native || item.synced) return item;
        const previous = videoEmbed(item);
        if (!body.includes(previous)) return item;
        const next = { ...item, native: true };
        delete next.card;
        body = body.replace(previous, () => videoEmbed(next));
        return next;
      });
      if (body === currentBody) return false;
      doc.set('wxbridgeVideos', videos);
      await replaceMemo(file, original, serializeHeader(doc) + '\n---\n' + body);
      return true;
    }

    const note = relativeVaultPath(this.options.vaultPath, file);
    const downloads: Download[] = meta.wxbridgeDownloads ?? [];
    const synced: Attachment[] = meta.attachments ?? [];
    const videos: MemoVideo[] = [];
    const movedTokens = new Set<string>();
    const movedPaths = new Set<string>();
    let body = currentBody;
    let videoTitle: string | undefined;
    let sourceLink: string | undefined;

    for (const item of downloads) {
      if (!item.mime?.startsWith('video/')) continue;
      const video = await this.options.originals.videoDetails(item.token);
      if (!video || video.info.note !== note) continue;
      const line = new RegExp('^.* · \\[(?:下载|下载原视频)\\]\\(<https?://[^>\\s]+/files/' + item.token + '>\\)[ \\t]*$', 'mu');
      if (!line.test(body)) continue;
      const embedded = await this.embedVideo(video.info.id, item.token, video.file);
      videos.push(embedded);
      movedTokens.add(item.token);
      videoTitle ??= video.info.title;
      sourceLink ??= video.info.url;
      body = body.replace(line, '');
      const previousCover = relativeVaultPath(this.options.memoDirectory, path.join(this.options.attachmentDirectory, 'cover-' + safePart(video.info.id) + '.jpg'));
      body = body.replace('![视频封面](<' + previousCover + '>)', '');
    }

    for (const [index, item] of synced.entries()) {
      if (!item.managed || !item.mime?.startsWith('video/')) continue;
      const source = await this.attachmentFile(item.path);
      if (!source) continue;
      const filename = path.basename(source);
      const previous = /^original-video-([a-f0-9]{32})\.[a-z0-9]+$/iu.exec(filename);
      const archived = /^video-([a-f0-9]{12})\.[a-z0-9]+$/iu.exec(filename);
      const stored = previous && await this.options.originals.videoDetails(previous[1]);
      const link = archived && parseMediaRequest(body, []);
      const id = stored ? stored.info.id : archived?.[1] ?? safePart(String(meta.wechatMsgId)) + '-' + (index + 1);
      const title = stored ? stored.info.title : legacyVideoHeading(body, id) || directVideoTitle(item.name || filename);
      const info: VideoInfo = { platform: stored ? stored.info.platform : (link && link.platform) || 'wechat',
        id, title, url: (stored && stored.info.url) || (link && link.url) || undefined, note };
      const download = stored && previous ? { token: previous[1] } : await this.options.originals.save(source,
        archived ? 'video:' + id : note + '/' + filename, item.name || filename, item.mime, info);
      const extension = videoExtension(filename, item.mime);
      const embedded = extension === path.extname(filename)
        ? { id, token: download.token, path: item.path }
        : await this.embedVideo(id, download.token, source);
      videos.push(embedded);
      movedPaths.add(item.path);
      videoTitle ??= title;
      sourceLink ??= info.url;
      body = body.replace(videoEmbed({ path: item.path }), '');
    }

    if (!videos.length) return false;
    let summary: string | undefined;
    let transcript: string | undefined;
    const title = videos.map(video => legacyVideoHeading(body, video.id)).find(Boolean) || videoTitle || '视频';
    body = body.replace(/<!-- wxbridge-media:([\w-]+):start -->\s*([\s\S]*?)\s*<!-- wxbridge-media:\1:end -->/gu,
      (_, _id: string, section: string) => {
        const [beforeTranscript, text] = section.split(/^### 转写[^\n]*\n/mu, 2);
        summary = /^### 摘要[ \t]*\n([\s\S]+)/mu.exec(beforeTranscript)?.[1].trim() || summary;
        transcript = text?.trim() || transcript;
        return '';
      });

    const paragraphs = body.trim().split(/\n[ \t]*\n/u);
    const sourceText = paragraphs[0]?.replace(/\n#微信[ \t]*$/u, '');
    const parsed = sourceText && parseMediaRequest(sourceText, []);
    if (parsed?.url || /^(?:微信附件|微信视频|#微信)$/u.test(sourceText ?? '') || sourceText === title) {
      paragraphs.shift();
      if (sourceText) doc.set('wxbridgeSourceText', sourceText);
    }
    if (sourceLink || parsed?.url) doc.set('wxbridgeMediaSource', { url: sourceLink ?? parsed?.url, title: cleanVideoTitle(title) });
    doc.set('wxbridgeVideos', videos);
    if (movedPaths.size) doc.set('attachments', synced.filter(item => !movedPaths.has(item.path)));
    if (movedTokens.size) doc.set('wxbridgeDownloads', downloads.filter(item => !movedTokens.has(item.token)));

    body = videoBody(title, [...videos.map(videoEmbed), ...paragraphs]);
    if (summary) body = setMediaSection(body, 'summary', '### 摘要\n\n' + summary);
    if (transcript) body = setMediaSection(body, 'transcript', transcriptParagraph(transcript));
    await replaceMemo(file, original, serializeHeader(doc) + '\n---\n' + body);
    return true;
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
    const converted = await this.migrateVideos();
    await this.cleanupConversions();
    return converted;
  }

  private async convertMemo(file: string, selected: number) {
    const original = await fs.readFile(file, 'utf8');
    const [header, body] = splitMemo(original);
    const doc = parseHeader(header);
    const meta = doc.toJS();
    if (meta.source !== 'wechat' || !meta.wechatMsgId || !Array.isArray(meta.attachments)) return 0;
    const item: Attachment | undefined = meta.attachments[selected - 1];
    if (!item?.managed || typeof item.path !== 'string' || item.mime?.startsWith('video/')) return 0;
    const filename = path.basename(item.path);
    const receivedPrefix = path.basename(file, '.md').replace('-wx-', '-') + '-';
    if (!filename.startsWith(receivedPrefix)) return 0;
    const source = await this.attachmentFile(item.path);
    if (!source) return 0;
    const note = relativeVaultPath(this.options.vaultPath, file);
    const download = await this.options.originals.save(source, note + '/' + filename, item.name || filename, item.mime || inferMime(filename));
    this.options.originals.trackConversion(item.path, download.token);
    doc.set('attachments', meta.attachments.filter((_: Attachment, index: number) => index + 1 !== selected));
    doc.set('wxbridgeDownloads', [...(meta.wxbridgeDownloads ?? []), download]);
    await replaceMemo(file, original, serializeHeader(doc) + '\n---\n' + body.trimEnd() + this.downloadLinks([download]) + '\n');
    return 1;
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

function cleanVideoTitle(title: string): string {
  return title.replace(/[\r\n]+/gu, ' ').trim() || '视频';
}

function directVideoTitle(name: string): string {
  const title = path.parse(name).name;
  return /^media-[a-f0-9-]{36}$/iu.test(title) || /^(?:video|wechat|received)?[-_\d]*$/iu.test(title) ? '微信视频' : cleanVideoTitle(title);
}

function videoExtension(name: string, mime: string): string {
  const extension = path.extname(name).toLowerCase();
  if (/^\.(?:mp4|mov|mkv|webm|ogv)$/u.test(extension)) return extension;
  if (mime === 'video/webm') return '.webm';
  if (mime === 'video/quicktime') return '.mov';
  return '.mp4';
}

function videoEmbed(video: Omit<MemoVideo, 'id' | 'token'> & { token?: string }): string {
  if (video.native && !video.synced) {
    const marker = '<!-- wxbridge-video:' + video.token + ' -->';
    return video.poster ? marker + '\n<img alt="视频封面" width="' + (video.width || 320) +
      '" src="data:image/jpeg;base64,' + video.poster + '">' : marker;
  }
  if (video.card) {
    const url = new URL(video.card);
    // Fragments stay on the device. The thumbnail travels with the Markdown note.
    url.hash = new URLSearchParams({ poster: video.poster || '', seconds: String(video.duration || 0) }).toString();
    const src = url.href.replaceAll('&', '&amp;').replaceAll('"', '&quot;');
    const width = video.width || 320;
    const height = video.height || 180;
    return '<iframe title="原位播放视频" width="' + width + '" height="' + height +
      '" style="display:block;border:0;width:min(100%,' + width + 'px);height:auto;aspect-ratio:' + width + '/' + height +
      '" allow="autoplay; fullscreen" allowfullscreen src="' + src + '"></iframe>';
  }
  if (video.watch) {
    const name = 'wx-' + video.watch.split('/').at(-1);
    const href = video.watch.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
    const src = video.poster ? 'data:image/jpeg;base64,' + video.poster : 'data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%22320%22 height=%22180%22%3E%3Crect width=%22320%22 height=%22180%22 fill=%22%23333%22/%3E%3Cpath d=%22M145 65l45 25-45 25z%22 fill=%22white%22/%3E%3C/svg%3E';
    return '<img width="320" style="max-width:100%;max-height:240px;object-fit:contain" src="' + src + '" usemap="#' + name + '" alt="查看原视频"><map name="' + name + '"><area shape="default" href="' + href + '" target="_blank" rel="noopener" alt="查看原视频"></map>';
  }
  if (video.synced) return '![[' + video.path + '|320]]';
  if (video.stream) {
    const poster = video.poster ? ' poster="data:image/jpeg;base64,' + video.poster + '"' : '';
    const url = video.stream.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
    return '<video controls playsinline preload="none" width="320" style="max-width:100%;max-height:240px"' + poster + ' src="' + url + '"></video>';
  }
  return '![[' + video.path + ']]';
}

function videoBody(title: string, sections: string[]): string {
  return '\n' + [cleanVideoTitle(title), ...sections.map(section => section.trim()).filter(Boolean)].join('\n\n') + '\n';
}

function splitVideoBody(body: string): [string, string] {
  const [title, ...remaining] = body.trimStart().split('\n');
  return [title, remaining.join('\n').trim()];
}

function splitLegacyShare(body: string): { text: string; remainder: string } | null {
  const [first, ...rest] = body.trim().split(/\n[ \t]*\n/u);
  const text = first.replace(/\n#微信[ \t]*$/u, '');
  return parseMediaRequest(text, [])?.url ? { text, remainder: rest.join('\n\n') } : null;
}

function legacyVideoHeading(body: string, id: string): string | undefined {
  return body.split('<!-- wxbridge-media:' + id + ':start -->')[1]?.trimStart().match(/^## ([^\r\n]+)/u)?.[1];
}

function setMediaSection(body: string, kind: 'summary' | 'transcript', text: string): string {
  const start = '<!-- wxbridge-' + kind + ':start -->';
  const end = '<!-- wxbridge-' + kind + ':end -->';
  const block = start + '\n\n' + text.replaceAll(start, '').replaceAll(end, '') + '\n\n' + end;
  const from = body.indexOf(start);
  const to = body.indexOf(end, from + start.length);
  return from >= 0 && to >= 0 ? body.slice(0, from) + block + body.slice(to + end.length) : body.trimEnd() + '\n\n' + block + '\n';
}

async function replaceMemo(path: string, original: string, next: string) {
  const temp = path + '.' + crypto.randomUUID() + '.tmp';
  try {
    await fs.writeFile(temp, next, { flag: 'wx' });
    if (await fs.readFile(path, 'utf8') !== original) throw new Error('笔记正在编辑，请重试');
    await fs.rename(temp, path);
  } finally { await fs.rm(temp, { force: true }); }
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
    '.mkv': 'video/x-matroska', '.ogv': 'video/ogg', '.3gp': 'video/3gpp', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4',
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

// Each verified part fits through vault sync providers with a per-file size limit.
async function writeSyncParts(source: string, destination: string, size: number): Promise<string[] | undefined> {
  if (size <= 20 * 1024 * 1024) return;
  const folder = destination + '.parts';
  await fs.mkdir(folder, { recursive: true });
  const hashes: string[] = [];
  for await (const chunk of createReadStream(source, { highWaterMark: 4 * 1024 * 1024 })) {
    const data = Buffer.from(chunk);
    const digest = crypto.createHash('sha256').update(data).digest('hex');
    const file = path.join(folder, digest + '.bin');
    const stored = await fs.readFile(file).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!stored?.equals(data)) {
      const tmp = file + '.' + crypto.randomUUID() + '.tmp';
      try { await fs.writeFile(tmp, data, { flag: 'wx' }); await fs.rename(tmp, file); }
      finally { await fs.rm(tmp, { force: true }); }
    }
    hashes.push(digest);
  }
  return hashes;
}
