import { douyinPasscode, readTweet, savePictures, type SocialPost } from './social_post.js';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { resolveFfmpegPath, resolveFfprobePath } from '../core/media_tool_paths.js';
import type { InboundAttachment, InboundTextEvent } from '../types/platform.js';
import type { ObsidianMemoSink, ObsidianMediaUpdate } from './obsidian_memo_sink.js';
import type { WxBridgeModelSettings } from './wxbridge_model_settings.js';
import { ModelServiceError } from './wxbridge_provider_profiles.js';
import { transcribeWithUpload } from './wxbridge_transcription.js';
import { transcribeWithDoubao } from './wxbridge_doubao_transcription.js';
import { transcriptParagraph } from './wxbridge_transcript_text.js';

const run = promisify(execFile);
const mediaTimeout = 20 * 60 * 1000;
const maxVideoBytes = 350 * 1024 ** 2;
const videoExtensions = new Set(['.mp4', '.mov', '.mkv', '.webm', '.m4v']);
const jobName = /^[a-f0-9]{12}$/u;
const extractors = {
  x: 'twitter',
  youtube: 'youtube,youtube:tab',
  bilibili: 'bilibili',
  douyin: 'douyin',
  vimeo: 'vimeo',
  dailymotion: 'dailymotion',
  youku: 'youku',
  tiktok: 'tiktok,vm.tiktok',
};
type Platform = keyof typeof extractors;
type Action = 'archive' | 'summary' | 'transcript';
type Stage = 'queued' | 'waiting-file' | 'downloading-douyin' | 'analyzing' | 'cloud-transcribing' | 'remote-transcribing' | 'finished';
interface MediaRequest {
  action: Action;
  keepVideo: boolean;
  url?: string;
  platform?: Platform;
  attachment?: InboundAttachment;
}

interface Job {
  id: string;
  scopeId: string;
  senderId: string;
  note: string;
  stage: Stage;
  request: Omit<MediaRequest, 'attachment'>;
  title?: string;
  input?: string;
  originalTranscript?: string;
  manual?: { filename: string; size: number; changedAt: number };
  notice?: string;
  notifyAfter?: number;
  returnVideo?: boolean;
  douyinRequestedAt?: number;
  shareText?: string;
  sourceArchiveId?: string;
  sourceWechatVideo?: string;
  analysisFailed?: boolean;
  remote?: { profileId: string; revision: string; name: string };

}

interface MediaInput {
  content: string;
  attachments: InboundAttachment[];
  scopeId: string;
  senderId: string;
  messageId: string | null;
  reference?: InboundTextEvent['reference'];
  forceTranscription?: boolean;
}

interface AnalysisResult {
  transcript?: string;
  summary?: string;
  error?: string;
}

interface Options {
  root: string;
  inbox: string;
  sink: Pick<ObsidianMemoSink, 'write' | 'updateMedia'> & Partial<Pick<ObsidianMemoSink, 'findArchivedVideo' | 'findWechatVideo' | 'sourceText'>>;
  notify: (scopeId: string, message: string) => Promise<boolean>;
  videoUrl?: (id: string) => Promise<string | undefined>;
  sendVideo?: (scopeId: string, file: string) => Promise<boolean>;
  downloader?: string;
  douyinBrowser?: boolean;
  modelSettings?: Pick<WxBridgeModelSettings, 'get'>;
}

export class ObsidianMediaWorkflow {
  private readonly abort = new AbortController();
  private timer: ReturnType<typeof setInterval> | null = null;
  private active: Promise<void> | null = null;
  private readonly remoteWork = new Map<string, Promise<void>>();

  constructor(private readonly options: Options) {}

  start() {
    this.timer = setInterval(() => {
      if (this.active) return;
      this.active = this.tick().catch(error => this.log(error)).finally(() => { this.active = null; });
    }, 2000);
    this.timer.unref();
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    this.abort.abort();
    await this.active;
    await Promise.allSettled(this.remoteWork.values());
  }

  async accept(input: MediaInput): Promise<string | null> {
    const pass = !input.reference && !input.attachments.length && douyinPasscode(input.content);
    if (pass) {
      // A share code is not necessarily a web link. Only accept a verified
      // redirect to an individual Douyin work, never a homepage or search hit.
      const resolved = await resolveShareLink('https://v.douyin.com/' + pass.code + '/', 'douyin', this.abort.signal)
        .catch(() => null);
      if (!resolved) {
        await this.options.sink.write({ content: pass.title + '\n\n' + input.content,
          scopeId: input.scopeId, senderId: input.senderId, messageId: input.messageId });
        return '已保存标题和抖音口令，未获取原文。请在抖音打开作品，分享带网址的链接。';
      }
      input = { ...input, content: input.content + '\n' + resolved };
    }
    const supplement = /^\/补视频\s+([a-f0-9]{12})(?:\s|$)/u.exec(input.content);
    if (supplement) return this.supplement(input, supplement[1]);

    const selected = /^\/?(?:转写|提取文字)\s+([0-9a-f]{12})$/iu.exec(input.content.trim());
    if (selected) {
      const job = await this.getJob(selected[1].toLowerCase());
      if (!job || job.senderId !== input.senderId || job.scopeId !== input.scopeId || !job.request.url || job.request.action !== 'archive') return '没有找到这个视频任务。';
      input = { ...input, reference: { text: job.request.url, title: job.title || '', messageId: '' } };
    }
    const quotedLink = input.reference && [input.reference.text, input.reference.title]
      .map(text => parseMediaRequest(text, []))
      .find(parsed => parsed?.url);
    let original = input.reference ? await this.findQuotedArchive(input, quotedLink?.url) : null;
    const quotedVideo = !original && !quotedLink && input.reference?.messageId && input.reference.video
      ? await this.options.sink.findWechatVideo?.(input.reference.messageId) : null;
    if (input.reference && !original && !quotedVideo && !quotedLink) {
      const recent = await this.recentArchives(input);
      if (recent.length === 1) original = recent[0];
      else if (recent.length) return '微信引用信息不足，请选要转写的视频：\n' + recent.slice(0, 4)
        .map(job => (job.title || '视频') + '　提取文字 ' + job.id).join('\n');
    }
    const request = input.reference
      ? (original || quotedLink || quotedVideo) && { action: 'transcript' as const, keepVideo: !original && !quotedVideo,
        url: original?.request.url ?? quotedLink?.url, platform: original?.request.platform ?? quotedLink?.platform }
      : parseMediaRequest(input.content, input.attachments);
    if (!request) return null;
    const id = messageJobId(input.senderId, input.messageId ?? randomUUID());
    const existing = await this.getJob(id);
    if (existing) return `归档任务 ${id} 已收录。`;
    const profile = request.action === 'transcript' && !request.attachment?.transcriptText?.trim()
      ? (await this.options.modelSettings?.get())?.transcription : null;
    if (original || quotedVideo) {
      for (const candidateId of await this.listJobIds()) {
        const candidate = await this.getJob(candidateId);
        if (!candidate || candidate.senderId !== input.senderId || candidate.scopeId !== input.scopeId || candidate.analysisFailed) continue;
        if (original ? candidate.sourceArchiveId !== original.id : candidate.sourceWechatVideo !== input.reference?.messageId) continue;
        if (candidate.request.action !== request.action) continue;
        if (candidate.remote?.profileId !== profile?.id || (input.forceTranscription && candidate.stage === 'finished')) continue;
        return candidate.stage === 'finished' ? '这条视频已有转写，已保存在原笔记。' : '这条视频正在等待或进行转写。';
      }
    }
    const archivedNote = original?.note ?? quotedVideo?.note;
    const attachment = 'attachment' in request ? request.attachment : undefined;
    const { relativePath } = archivedNote ? { relativePath: archivedNote } : await this.options.sink.write({
      content: input.reference ? (quotedLink?.url ?? input.content) : input.content || '微信语音',
      attachments: input.attachments,
      senderId: input.senderId, scopeId: input.scopeId,
      messageId: input.messageId,
      mediaSource: request.url ? { url: request.url, platform: request.platform } : undefined,
    });
    const savedRequest = {
      action: request.action, keepVideo: request.keepVideo, url: request.url, platform: request.platform,
    };
    const dir = this.jobDir(id);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const job: Job = {
      id, note: relativePath, senderId: input.senderId, scopeId: input.scopeId,
      returnVideo: Boolean(this.options.sendVideo && request.url && request.action === 'archive'),
      shareText: request.url ? input.content.slice(0, 6000) : undefined,
      stage: 'queued', request: savedRequest, sourceArchiveId: original?.id,
      sourceWechatVideo: quotedVideo ? input.reference?.messageId : undefined,
      remote: profile ? { profileId: profile.id, revision: profile.revision, name: profile.name } : undefined,
    };
    if (attachment?.transcriptText?.trim() && attachment.kind === 'voice') {
      job.originalTranscript = attachment.transcriptText.trim();
    } else if (attachment) {
      const extension = path.extname(attachment.fileName || attachment.localPath).toLowerCase();
      job.input = `received${/^\.[a-z0-9]{1,8}$/u.test(extension) ? extension : '.bin'}`;
      await fs.copyFile(attachment.localPath, path.join(dir, job.input));
    }
    await this.save(job);
    return request.action === 'transcript' ? `已收到，正在转写。任务编号 ${id}。` : `已收录，正在处理。任务编号 ${id}。`;
  }

  private async findQuotedArchive(input: MediaInput, url?: string): Promise<Job | null> {
    const matchesScope = (job: Job | null) => job?.senderId === input.senderId
      && job.scopeId === input.scopeId && job.request.keepVideo && !job.sourceArchiveId;
    if (input.reference?.messageId) {
      const exact = await this.getJob(messageJobId(input.senderId, input.reference.messageId));
      if (matchesScope(exact)) return exact;
    }
    const normalize = (value: string) => value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
    const snippets = [input.reference?.title, input.reference?.text].filter(Boolean).map(normalize);
    if (!url && !snippets.length) return null;
    const titleMatches: Job[] = [];
    let latest: { job: Job; date: number; available: boolean } | null = null;
    for (const id of await this.listJobIds()) {
      const candidate = await this.getJob(id);
      if (!matchesScope(candidate)) continue;
      if (!url || candidate.request.url !== url) {
        const title = normalize(candidate.title || '');
        const raw = candidate.shareText ?? await this.options.sink.sourceText?.(candidate.note);
        const share = normalize(raw || '');
        if (share && snippets.some(snippet => snippet.length >= 12 && (share.includes(snippet) || snippet.includes(share.slice(0, 24))))) {
          titleMatches.push(candidate);
          continue;
        }
        if (title.length >= 8 && snippets.some(snippet => snippet.includes(title) ||
          (snippet.length >= 10 && title.startsWith(snippet)) || snippet.includes(title.slice(0, 16)))) titleMatches.push(candidate);
        continue;
      }
      if (candidate.request.url !== url) continue;
      const date = (await fs.stat(path.join(this.jobDir(id), 'job.json'))).mtimeMs;
      const available = candidate.stage === 'finished';
      if (!latest || (available && !latest.available) || (available === latest.available && date > latest.date)) {
        latest = { job: candidate, date, available };
      }
    }
    return latest?.job ?? (titleMatches.length === 1 ? titleMatches[0] : null);
  }

  async recentVideo(input: MediaInput) {
    const [latest] = await this.recentArchives(input);
    return latest && this.accept({ ...input, reference: { text: latest.request.url, title: '', messageId: '' } });
  }

  private async recentArchives(input: MediaInput): Promise<Job[]> {
    const matches: { job: Job; date: number }[] = [];
    for (const id of await this.listJobIds()) {
      const job = await this.getJob(id);
      if (job?.scopeId !== input.scopeId || job.senderId !== input.senderId || job.request.action !== 'archive' || !job.request.url) continue;
      const date = (await fs.stat(path.join(this.jobDir(id), 'job.json'))).mtimeMs;
      if (date >= Date.now() - 15 * 60_000) matches.push({ job, date });
    }
    return matches.sort((a, b) => b.date - a.date).map(item => item.job);
  }

  private async listJobIds() {
    try {
      return (await fs.readdir(this.options.root)).filter(id => jobName.test(id));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }

  private async supplement(input: MediaInput, id: string): Promise<string> {
    const job = await this.getJob(id);
    if (!job || job.senderId !== input.senderId || job.stage !== 'waiting-file') {
      return '找不到可补文件的任务，请检查任务编号。';
    }
    const video = input.attachments.find(isVideo);
    if (!video) return `请把视频放到 Mac 的 WxBridge 收件目录 ${id} 子文件夹，或在同一条微信消息里附上视频。`;
    const extension = path.extname(video.fileName || video.localPath).toLowerCase();
    const target = path.join(this.options.inbox, id, `wechat${videoExtensions.has(extension) ? extension : '.mp4'}`);
    await fs.mkdir(path.dirname(target), { recursive: true });
    const partial = `${target}.${randomUUID()}.part`;
    try {
      await fs.copyFile(video.localPath, partial);
      await fs.rename(partial, target);
    } finally {
      await fs.unlink(partial).catch(() => {});
    }
    return `已收到补充视频，正在处理任务 ${id}。`;
  }

  private async tick() {
    await fs.mkdir(this.options.root, { recursive: true, mode: 0o700 });
    for (const id of await this.listJobIds()) {
      if (this.abort.signal.aborted) return;
      try {
        const job = await this.getJob(id);
        if (!job) continue;
        if (job.notice && (!job.notifyAfter || job.notifyAfter <= Date.now())) await this.sendNotice(job);
        if (job.stage === 'queued') await this.prepare(job);
        if (job.stage === 'waiting-file') await this.checkInbox(job);
        if (job.stage === 'downloading-douyin') await this.checkDouyinDownload(job);
        if (job.stage === 'analyzing' && job.request.action === 'archive') {
          await this.finish(job, '视频已归档。', 'finished');
        } else if (job.stage === 'analyzing') {
          await this.finishAnalysis(job);
        }
        if (job.stage === 'cloud-transcribing') await this.resumeLocalTranscription(job);
        if (job.stage === 'remote-transcribing') this.startRemoteTranscription(job);
      } catch (error) {
        this.log(error, id);
      }
    }
  }

  private async prepare(job: Job) {
    const dir = this.jobDir(job.id);
    let source = job.input;
    let transcript = job.originalTranscript;
    let archivedPath = job.sourceWechatVideo
      ? (await this.options.sink.findWechatVideo?.(job.sourceWechatVideo))?.file ?? null : null;
    if (job.sourceArchiveId) {
      const original = await this.getJob(job.sourceArchiveId);
      archivedPath = await this.options.sink.findArchivedVideo?.(job.sourceArchiveId) ?? null;
      if (!archivedPath && original && original.stage !== 'finished') return;
    }
    if (source && job.request.keepVideo && !(await this.isVideoFile(path.join(dir, source)))) {
      await this.finish(job, '补充文件无法识别为视频，请换一个可播放的 MP4 文件。', 'waiting-file');
      return;
    }

    if (job.request.platform === 'x' && job.request.action === 'archive' && !source && !archivedPath) {
      const post = await readTweet(job.request.url, this.abort.signal).catch(() => null);
      this.abort.signal.throwIfAborted();
      if (post && !post.video) return this.finishPost(job, post);
    }
    if (job.request.url && !source && !archivedPath) {
      try {
        if (await this.queueDouyinDownload(job)) return;
        const info = await this.download(job, dir);
        job.title = info.title;
        source = info.filename;
        transcript = info.transcript;
      } catch (error) {
        if (this.abort.signal.aborted) return;
        this.log(error, job.id);
        await this.waitForManualVideo(job);
        return;
      }
    }

    const update: ObsidianMediaUpdate = { id: job.id, title: job.title };
    if (source && (job.request.keepVideo || (job.request.platform && videoExtensions.has(path.extname(source)) && await this.isVideoFile(path.join(dir, source))))) {
      update.video = { localPath: path.join(dir, source), extension: path.extname(source), platform: job.request.platform, url: job.request.url };
    }
    if (job.request.action === 'archive') {
      if (!update.video) throw new Error('归档任务缺少视频原件');
      await this.finish(job, '视频已归档。', 'finished', update);
      return;
    }
    if (!transcript) {
      try {
        if (!source && !archivedPath) throw new Error('Missing audio input.');
        await run(resolveFfmpegPath(), ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-i',
          archivedPath ?? path.join(dir, source), '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', path.join(dir, 'input.wav')],
        { signal: this.abort.signal, timeout: mediaTimeout });
      } catch (error) {
        if (this.abort.signal.aborted) return;
        this.log(error, job.id);
        job.analysisFailed = true;
        await this.finish(job, '未能提取可转写的音轨。', 'finished', update);
        return;
      }
    }
    if (job.remote && !transcript) {
      await this.options.sink.updateMedia(job.note, { ...update, status: `正在通过 ${job.remote.name} 转写。` });
      job.stage = 'remote-transcribing';
      delete job.notice;
      await this.save(job);
      return;
    }
    await this.queueLocalAnalysis(job, update, transcript);
  }

  private async queueLocalAnalysis(job: Job, update: ObsidianMediaUpdate, transcript?: string) {
    await this.options.sink.updateMedia(job.note, { ...update, status: '正在转写或生成摘要。' });
    await writeJson(path.join(this.jobDir(job.id), 'analysis.json'), { type: job.request.action, transcript });
    job.stage = 'analyzing';
    job.notice = undefined;
    await this.save(job);
  }

  private async queueDouyinDownload(job: Job): Promise<boolean> {
    if (!this.options.douyinBrowser || job.request.platform !== 'douyin' || job.douyinRequestedAt) return false;
    const url = await resolveShareLink(job.request.url, 'douyin', this.abort.signal);
    job.request.url = url;
    await writeJson(path.join(this.jobDir(job.id), 'douyin-request.json'), { url });
    job.stage = 'downloading-douyin';
    job.douyinRequestedAt = Date.now();
    delete job.notice;
    await this.save(job);
    return true;
  }

  private async finishPost(job: Job, post: SocialPost) {
    const pictures = await savePictures(post.images, this.jobDir(job.id), this.abort.signal);
    job.title = post.title;
    job.returnVideo = false;
    job.request.keepVideo = false;
    const status = post.images.length ? '已保存图文，图片 ' + pictures.length + '/' + post.images.length + ' 张。' : '已保存标题和正文。';
    await this.finish(job, status, 'finished', { id: job.id, title: post.title,
      post: { text: post.text, author: post.author, pictures } });
  }

  private async checkDouyinDownload(job: Job) {
    const dir = this.jobDir(job.id);
    const result = await readJson<{ title?: string; downloaded: boolean; post?: SocialPost }>(path.join(dir, 'douyin-result.json'));
    if (!result && Date.now() - job.douyinRequestedAt < 10 * 60_000) return;
    if (result?.post) return this.finishPost(job, result.post);
    const filename = 'douyin.mp4';
    if (!result?.downloaded || !(await this.isVideoFile(path.join(dir, filename)))) {
      await this.waitForManualVideo(job);
      return;
    }
    job.input = filename;
    job.title = result.title;
    job.stage = 'queued';
    await this.save(job);
  }

  private async waitForManualVideo(job: Job) {
    if (job.request.platform === 'x' || /\/(note|article)\//u.test(job.request.url ?? '')) {
      job.returnVideo = false;
      job.request.keepVideo = false;
      await this.finish(job, '无法读取公开内容，已保留原链接。', 'finished', { id: job.id, title: '待补充的分享',
        post: { text: job.shareText || job.request.url, pictures: [] } });
      return;
    }
    await this.finish(job, `自动下载未完成。将可播放的视频放入 WxBridge 收件目录的 ${job.id} 子文件夹即可补回这条笔记。`,
      'waiting-file');
  }

  private async download(job: Job, dir: string): Promise<{ title?: string; filename?: string; transcript?: string }> {
    const { platform, action, keepVideo } = job.request;
    const url = await resolveShareLink(job.request.url, platform, this.abort.signal);
    const args = ['--ignore-config', '--no-cache-dir', '--no-playlist', '--no-progress', '--no-color',
      '--socket-timeout', '20', '--retries', '2', '--fragment-retries', '2',
      '--js-runtimes', 'node', '--use-extractors', extractors[platform]];
    const invoke = (options: string[]) => run(this.options.downloader ?? 'yt-dlp', [...args, ...options, '--', url], {
      cwd: dir, signal: this.abort.signal, timeout: mediaTimeout, maxBuffer: 1024 * 1024,
    });

    let transcript: string | undefined;
    let title: string | undefined;
    if (action === 'summary') {
      try {
        const result = await invoke(['--skip-download', '--write-subs', '--write-auto-subs', '--sub-format', 'vtt',
          '--sub-langs', 'zh.*,en.*,-live_chat', '--print', '%(title)j', '-o', 'captions.%(ext)s']);
        title = readTitle(result.stdout);
        transcript = await readSubtitle(dir);
      } catch {
        if (this.abort.signal.aborted) throw this.abort.signal.reason;
      }
    }

    if (keepVideo || !transcript) {
      const format = keepVideo
        ? ['-f', 'bv[height<=720][ext=mp4]+ba[ext=m4a]/b[height<=720][ext=mp4]/bv[height<=720]+ba/b[height<=720]/b',
          '--merge-output-format', 'mp4', '--remux-video', 'mp4']
        : ['-f', 'ba/b'];
      const result = await invoke([...format, '--max-filesize', '350M', '--match-filters', 'duration <=? 7200',
        '--no-simulate', '--print', 'after_move:%(title)j', '--print', 'after_move:%(filepath)j', '-o', 'download.%(ext)s']);
      const [downloadTitle, reportedFile] = result.stdout.trim().split('\n');
      title = readTitle(downloadTitle) || title;
      if (!reportedFile) throw new Error('Downloader did not produce a file.');
      const filename = path.basename(JSON.parse(reportedFile));
      if (!/^download\.[a-z0-9]{1,8}$/u.test(filename)) throw new Error('Unexpected download filename.');
      if (keepVideo && !(await this.isVideoFile(path.join(dir, filename)))) {
        throw new Error('Downloaded file does not contain a video track.');
      }
      return { title, filename, transcript };
    }
    return { title, transcript };
  }

  private async checkInbox(job: Job) {
    const inbox = path.join(this.options.inbox, job.id);
    await fs.mkdir(inbox, { recursive: true });
    const entries = await fs.readdir(inbox, { withFileTypes: true });
    const videos = entries.filter(entry => entry.isFile() && videoExtensions.has(path.extname(entry.name).toLowerCase()));
    if (videos.length === 0 && this.options.douyinBrowser && job.request.platform === 'douyin' && !job.douyinRequestedAt) {
      try {
        await this.queueDouyinDownload(job);
      } catch (error) {
        if (this.abort.signal.aborted) return;
        this.log(error, job.id);
        job.douyinRequestedAt = Date.now();
        await this.save(job);
      }
      return;
    }
    if (videos.length !== 1) return;
    const filename = videos[0].name;
    const source = path.join(inbox, filename);
    const stat = await fs.stat(source);
    if (!job.manual || job.manual.filename !== filename || job.manual.size !== stat.size || job.manual.changedAt !== stat.mtimeMs) {
      job.manual = { filename, size: stat.size, changedAt: stat.mtimeMs };
      await this.save(job);
      return;
    }
    if (!(await this.isVideoFile(source))) return;
    const input = `manual${path.extname(filename).toLowerCase()}`;
    await fs.copyFile(source, path.join(this.jobDir(job.id), input));
    job.input = input;
    job.title ||= path.basename(filename, path.extname(filename));
    job.stage = 'queued';
    job.notice = undefined;
    await this.save(job);
  }

  private async isVideoFile(file: string) {
    const stat = await fs.stat(file).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!stat || stat.size <= 0 || stat.size > maxVideoBytes) return false;
    const result = await run(resolveFfprobePath(), ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_type',
      '-of', 'csv=p=0', file], { signal: this.abort.signal, timeout: 30_000 }).catch(() => null);
    return result?.stdout.trim() === 'video';
  }

  private startRemoteTranscription(job: Job) {
    if (this.remoteWork.has(job.id) || this.remoteWork.size >= 2 || this.abort.signal.aborted) return;
    const work = this.finishRemoteTranscription(job).catch(error => this.log(error, job.id))
      .finally(() => this.remoteWork.delete(job.id));
    this.remoteWork.set(job.id, work);
  }

  private async finishRemoteTranscription(job: Job) {
    const dir = this.jobDir(job.id);
    const resultFile = path.join(dir, 'remote-result.json');
    let result = await readJson<{ transcript: string; status: string; failed: boolean }>(resultFile);
    if (!result) {
      try {
        const state = await this.options.modelSettings?.get();
        const profile = state?.profiles.find(item => item.id === job.remote?.profileId && item.revision === job.remote?.revision);
        if (!profile) throw new ModelServiceError('这次转写所用的厂商配置已变更，请重新发起转写。');
        const transcript = profile.provider === 'doubao'
          ? await transcribeWithDoubao(profile, dir, this.abort.signal)
          : await transcribeWithUpload(profile, dir, this.abort.signal);
        result = { transcript, failed: false, status: transcript ? '转写已写入 Obsidian。' : '没有识别到可转写的人声。' };
      } catch (error) {
        if (this.abort.signal.aborted) return;
        const status = error instanceof ModelServiceError ? error.message : '音轨转写未完成，请检查转写设置后重试。';
        result = { transcript: '', status, failed: true };
      }
      await writeJson(resultFile, result);
    }
    if (this.abort.signal.aborted) return;
    job.analysisFailed = result.failed;
    const transcript = result.transcript && transcriptParagraph(result.transcript);
    await this.finish(job, result.status, 'finished', {
      id: job.id, title: job.title, transcript,
    }, transcript?.slice(0, 520));
  }

  private async resumeLocalTranscription(job: Job) {
    const dir = this.jobDir(job.id);
    const completed = await readJson<{ transcript: string }>(path.join(dir, 'cloud-result.json'));
    await this.queueLocalAnalysis(job, { id: job.id, title: job.title }, completed?.transcript);
  }

  private async finishAnalysis(job: Job) {
    const result = await readJson<AnalysisResult>(path.join(this.jobDir(job.id), 'result.json'));
    if (!result) return;
    const summary = result.summary?.trim();
    const transcript = result.transcript && transcriptParagraph(result.transcript);
    const status = result.error
      ? (transcript ? '转写已保存，摘要生成失败。' : '转写或摘要未完成，请重发链接再试。')
      : job.request.action === 'summary' ? '摘要已写入 Obsidian。' : '转写已写入 Obsidian。';
    job.analysisFailed = Boolean(result.error && !transcript);
    const preview = (summary?.replace(/[#*]/gu, '') || transcript)?.slice(0, 520);
    await this.finish(job, status, 'finished', {
      id: job.id, title: job.title, summary, transcript,
    }, preview);
  }

  private async finish(job: Job, status: string, stage: Stage,
    update: ObsidianMediaUpdate = { id: job.id, title: job.title }, preview?: string) {
    if (stage === 'waiting-file') await fs.mkdir(path.join(this.options.inbox, job.id), { recursive: true });
    await this.options.sink.updateMedia(job.note, { ...update, status });
    job.stage = stage;
    job.notice = [status, preview].filter(Boolean).join('\n\n');
    job.notifyAfter = Date.now() + 2000;
    await this.save(job);
    if (stage === 'finished') {
      const dir = this.jobDir(job.id);
      for (const entry of await fs.readdir(dir)) {
        if (entry !== 'job.json') await fs.unlink(path.join(dir, entry)).catch(() => {});
      }
      delete job.input;
      delete job.originalTranscript;
      await this.save(job);
    }
  }

  private async sendNotice(job: Job) {
    if (job.returnVideo && job.stage === 'finished') {
      const file = await this.options.sink.findArchivedVideo?.(job.id);
      const url = await this.options.videoUrl?.(job.id);
      const delivered = !url && file && (await fs.stat(file)).size <= 20 * 1024 ** 2 && await this.options.sendVideo?.(job.scopeId, file).catch(() => false);
      delete job.returnVideo;
      if (delivered) {
        delete job.notice;
        delete job.notifyAfter;
        await this.save(job);
        return;
      }
      job.notice = url ? '视频已归档，点这里播放：' + url : '视频已归档。打开原笔记即可播放。';
      await this.save(job);
    }
    const sent = await this.options.notify(job.scopeId, job.notice!).catch(() => false);
    if (sent) {
      delete job.notice;
      delete job.notifyAfter;
    } else {
      job.notifyAfter = Date.now() + 5 * 60_000;
    }
    await this.save(job);
  }

  private jobDir(id: string) {
    return path.join(this.options.root, id);
  }

  private getJob(id: string) {
    return readJson<Job>(path.join(this.jobDir(id), 'job.json'));
  }

  private save(job: Job) {
    return writeJson(path.join(this.jobDir(job.id), 'job.json'), job);
  }

  private log(error: unknown, id?: string) {
    if (!this.abort.signal.aborted) {
      const stderr = (error as { stderr?: string })?.stderr;
      const message = stderr?.trim().split('\n').at(-1)
        || (error instanceof Error ? error.message.split('\n')[0] : String(error));
      process.stderr.write(`[obsidian-media] ${id ?? ''} ${message.slice(0, 300)}\n`);
    }
  }
}

function messageJobId(senderId: string, messageId: string) {
  return createHash('sha256').update(JSON.stringify([senderId, messageId])).digest('hex').slice(0, 12);
}

export function shouldHandleMediaMessage(content: string, attachments: InboundAttachment[]) {
  if (/^\/?(?:转写|提取文字)\s+[0-9a-f]{12}$/iu.test(content.trim())) return true;
  if (/^\/(?:补视频|总结|转写)(?:\s|$)/u.test(content)) return true;
  if (!attachments.length && douyinPasscode(content)) return true;
  const mediaRequest = parseMediaRequest(content, attachments);
  if (!mediaRequest) return false;
  const words = content.replace(/https?:\/\/\S+/gu, '').trim();
  if (mediaRequest.url && (/长按复制打开抖音|打开抖音，即可阅读文章/u.test(content) || isShareCaption(content) || /^\s*\[.*?\]\(https:\/\/[^\s]+\)\s*$/u.test(content))) return true;
  const question = /[？?]|^(?:能不能|可不可以|为什么|怎么|如何|是否|能否|请问)/u.test(words) || /(?:吗|嘛|呢)[。！!]?$/u.test(words);
  const declines = /^(?:不|不用|不要|别|无需|先不|暂不)/u.test(words);
  if (question || declines) return false;
  return !mediaRequest.url || !words || mediaRequest.action !== 'archive'
    || /复制(?:打开)?抖音|哔哩哔哩\]|【[^】]*】|#抖音|^分享(?:视频|链接)|^(?:帮我|请)?(?:下载|归档|保存)视频/u.test(words)
    || /^.{1,160}[-–—|]\s*(?:YouTube|哔哩哔哩)$/iu.test(words);
}

function isShareCaption(content: string) {
  return /^(?:[\d.]+\s+)?复制(?:打开)?抖音|^【[^】]+】[^\r\n]*哔哩哔哩/u.test(content.trim());
}

export function parseMediaRequest(content: string, attachments: InboundAttachment[]): MediaRequest | null {
  const links = content.replaceAll('\\&', '&').replaceAll('&amp;', '&').match(/https:\/\/[^\s<>"'，。！、；（）「」]+/gu) ?? [];
  const videoLink = links.map(link => matchVideoLink(link.replace(/[)\],.;!?]+$/u, ''))).find(Boolean);
  const voice = attachments.find(item => item.kind === 'voice');
  const intent = content.replace(/https?:\/\/[^\s<>"'，。！、；（）「」]+/gu, ' ');
  const isPlatformShare = Boolean(videoLink && isShareCaption(content));
  const summarize = !isPlatformShare && /^\/总结(?=\s|$)|(?:帮我|给我|请|只要|只做|只需)\s*(?:概括|总结|提炼)|^(?:总结|概括|提炼)(?:这条|一下|\s|$)/u.test(intent.trim());
  const transcribe = !isPlatformShare && /^(?:\/)?(?:转写|提取文字)(?=\s|$)|(?:帮我|请|只做|只要|只需要|只)\s*(?:转写|转文字)|(?:音频|语音)转文字/u.test(intent.trim());
  const action: Action = summarize ? 'summary' : transcribe || voice ? 'transcript' : 'archive';
  const keepVideo = action === 'archive'
    || (/保留视频|留下视频|视频也留|也保存视频|也下载视频/u.test(intent)
      && !/(?:不|不用|别|无需)(?:下载|保留|保存|留)视频/u.test(intent));
  if (videoLink) return { action, keepVideo, ...videoLink };
  const attachment = voice ?? ((summarize || transcribe) ? attachments.find(isVideo) : undefined);
  return attachment ? { action, keepVideo: false, attachment } : null;
}

function matchVideoLink(raw: string): { url: string; platform: Platform } | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.href.length > 2048) return null;
  const { hostname, pathname, searchParams } = url;
  let platform: Platform;
  if (['x.com', 'www.x.com', 'mobile.x.com', 'twitter.com', 'mobile.twitter.com', 'www.twitter.com'].includes(hostname)) {
    const post = /^\/(?:(\w{1,30})\/status(?:es)?|i\/web\/status)\/(\d{1,22})(?:\/(?:photo|video)\/\d+)?\/?$/u.exec(pathname);
    return post ? { platform: 'x', url: 'https://x.com/' + (post[1] || 'i') + '/status/' + post[2] } : null;
  } else if ((hostname === 'player.bilibili.com' && pathname === '/player.html') ||
    (['www.bilibili.com', 'm.bilibili.com'].includes(hostname) && pathname.startsWith('/list/'))) {
    const id = searchParams.get('bvid') || ('av' + searchParams.get('aid'));
    const page = searchParams.get('p') || (hostname === 'player.bilibili.com' && searchParams.get('page'));
    if (!/^(?:BV[a-z0-9]+|av\d+)$/iu.test(id)) return null;
    return { platform: 'bilibili', url: 'https://www.bilibili.com/video/' + id + (page && /^\d+$/u.test(page) ? '?p=' + page : '') };
  } else if (hostname === 'youtu.be' && /^\/[\w-]{11}\/?$/u.test(pathname)) {
    platform = 'youtube';
  } else if (['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'www.youtube-nocookie.com'].includes(hostname)
    && ((pathname === '/watch' && /^[\w-]{11}$/u.test(searchParams.get('v') ?? ''))
    || /^\/(?:shorts|live|embed|v)\/[\w-]{11}\/?$/u.test(pathname))) {
    if (/^\/(embed|v)\//u.test(pathname) || hostname === 'music.youtube.com') return { platform: 'youtube', url: 'https://www.youtube.com/watch?v=' + (pathname === '/watch' ? searchParams.get('v') : pathname.split('/')[2]) };
    platform = 'youtube';
  } else if (['vimeo.com', 'www.vimeo.com', 'player.vimeo.com'].includes(hostname) && /^\/(?:video\/)?\d+\/?$/u.test(pathname)) {
    platform = 'vimeo';
  } else if ((['dailymotion.com', 'www.dailymotion.com'].includes(hostname) && /^\/video\/[a-z0-9]+(?:_[^/]*)?\/?$/iu.test(pathname))
    || (hostname === 'dai.ly' && /^\/[a-z0-9]+\/?$/iu.test(pathname))) {
    platform = 'dailymotion';
  } else if (hostname === 'v.youku.com' && /^\/v_show\/id_[a-z0-9=+-]+\.html$/iu.test(pathname)) {
    platform = 'youku';
  } else if ((['www.tiktok.com', 'tiktok.com'].includes(hostname) && /^\/@[\w.-]+\/video\/\d+\/?$/u.test(pathname))
    || (['vm.tiktok.com', 'vt.tiktok.com'].includes(hostname) && /^\/[a-z0-9]+\/?$/iu.test(pathname))) {
    platform = 'tiktok';
  } else if (hostname === 'b23.tv' && /^\/[a-z0-9]+\/?$/iu.test(pathname)
    || ['www.bilibili.com', 'm.bilibili.com', 'bilibili.com'].includes(hostname)
      && /^\/video\/(?:BV[a-z0-9]+|av\d+)\/?$/iu.test(pathname)) {
    platform = 'bilibili';
  } else if (hostname === 'v.douyin.com' && /^\/[a-z0-9_-]+\/?$/iu.test(pathname)) {
    platform = 'douyin';
  } else if (['www.douyin.com', 'douyin.com', 'www.iesdouyin.com', 'm.douyin.com', 'm.iesdouyin.com', 'iesdouyin.com'].includes(hostname)) {
    const direct = /^\/(?:share\/)?(video|note|slides|article)\/(\d{1,22})\/?$/u.exec(pathname);
    const id = direct?.[2] || [searchParams.get('modal_id'), searchParams.get('vid')].find(v => /^\d{1,22}$/u.test(v ?? ''));
    if (!id) return null;
    const kind = direct?.[1] === 'slides' ? 'note' : direct?.[1] || 'video';
    return { url: 'https://www.douyin.com/' + kind + '/' + id, platform: 'douyin' };
  } else {
    return null;
  }
  for (const key of [...searchParams.keys()]) {
    if (!(platform === 'youtube' && key === 'v') && !(platform === 'bilibili' && key === 'p')) searchParams.delete(key);
  }
  url.hash = '';
  return { url: url.href, platform };
}

function readTitle(stdout = ''): string | undefined {
  try {
    const title = JSON.parse(stdout.trim());
    return typeof title === 'string' ? title.trim().slice(0, 250) : undefined;
  } catch {
    return undefined;
  }
}

function isVideo(attachment: InboundAttachment) {
  return attachment.kind === 'video' || attachment.mimeType?.startsWith('video/')
    || videoExtensions.has(path.extname(attachment.fileName || attachment.localPath).toLowerCase());
}

async function resolveShareLink(link: string, platform: Platform, signal: AbortSignal): Promise<string> {
  let current = new URL(link);
  const shortHost = platform === 'bilibili' ? 'b23.tv' : 'v.douyin.com';
  for (let hop = 0; current.hostname === shortHost && hop < 4; hop++) {
    const response = await fetch(current, {
      redirect: 'manual', signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    });
    const location = response.headers.get('location');
    await response.body?.cancel();
    if (!location || response.status < 300 || response.status >= 400) {
      throw new Error('短链接暂时无法展开。');
    }
    current = new URL(location, current);
    if (current.protocol !== 'https:' || current.username || current.password || current.port) break;
    const match = matchVideoLink(current.href);
    if (match?.platform !== platform) break;
    if (current.hostname !== shortHost) return match.url;
  }
  if (new URL(link).hostname !== shortHost) return link;
  throw new Error('短链接没有指向可处理的视频。');
}

async function readSubtitle(dir: string): Promise<string | undefined> {
  const files = (await fs.readdir(dir)).filter(name => /^captions\..+\.vtt$/u.test(name));
  files.sort((a, b) => Number(b.startsWith('captions.zh')) - Number(a.startsWith('captions.zh')));
  for (const name of files) {
    const raw = await fs.readFile(path.join(dir, name), 'utf8');
    if (raw.length > 4_000_000) continue;
    const lines: string[] = [];
    let previous = '';
    for (const cue of raw.split(/\r?\n\r?\n/u)) {
      const parts = cue.split(/\r?\n/u);
      const timeIndex = parts.findIndex(line => /^[\d:.]+\s+-->/u.test(line));
      if (timeIndex < 0) continue;
      const start = parts[timeIndex].split(/[.\s]/u)[0];
      const text = parts.slice(timeIndex + 1).join(' ').replace(/<[^>]*>/gu, '').replace(/\s+/gu, ' ').trim();
      if (text && text !== previous) lines.push(`[${start}] ${text}`);
      previous = text;
    }
    if (lines.length) return lines.join('\n');
  }
  return undefined;
}

async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8')) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function writeJson(file: string, value: unknown) {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temp, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
    await fs.rename(temp, file);
  } finally {
    await fs.unlink(temp).catch(() => {});
  }
}
