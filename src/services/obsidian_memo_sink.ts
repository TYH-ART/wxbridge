import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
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
}

export interface ObsidianMemoWriteResult {
  relativePath: string;
  duplicate: boolean;
  attachmentCount: number;
}

export interface ObsidianMemoSinkLike {
  enabled: boolean;
  write(input: ObsidianMemoWriteInput): Promise<ObsidianMemoWriteResult>;
  isAllowedSender(senderId: string | null): boolean;
}

interface SinkOptions {
  vaultPath: string;
  memoDirectory: string;
  attachmentDirectory: string;
  allowedSenders: Set<string>;
  discovery: boolean;
  appendWechatTag: boolean;
}

export class ObsidianMemoSink implements ObsidianMemoSinkLike {
  public readonly enabled = true;

  public constructor(private readonly options: SinkOptions) {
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
    const existing = await fs.stat(memoPath).catch(() => null);
    if (existing) {
      return {
        relativePath: relativeVaultPath(this.options.vaultPath, memoPath),
        duplicate: true,
        attachmentCount: 0,
      };
    }

    const attachments = await this.copyAttachments(input.attachments ?? [], createdAt, stableId);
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
      `wechatMsgId: ${yamlString(messageId || stableId)}`,
      '---',
      '',
    ].join('\n');
    const document = `${frontmatter}${body}\n`;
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
      attachmentCount: attachments.length,
    };
  }

  private formatBody(content: string): string {
    const tagged = this.options.appendWechatTag && !/(^|\s)#微信(?:\s|$)/u.test(content)
      ? `${content}\n#微信`
      : content;
    // A blank first line keeps the inbound WeChat text in the Memos body.
    return `\n\n${tagged}`;
  }

  private async copyAttachments(attachments: InboundAttachment[], createdAt: Date, stableId: string) {
    const copied: Array<{ path: string; name: string; mime: string; size: number }> = [];
    for (const [index, attachment] of attachments.entries()) {
      const source = String(attachment.localPath ?? '').trim();
      if (!source) continue;
      const originalName = String(attachment.fileName ?? path.basename(source) ?? `attachment-${index + 1}`);
      const fileName = `${formatMemoBasename(createdAt)}-${safePart(stableId)}-${index + 1}-${safeFileName(originalName)}`;
      const destination = path.join(this.options.attachmentDirectory, fileName);
      await fs.copyFile(source, destination);
      const stat = await fs.stat(destination);
      copied.push({
        path: relativeVaultPath(this.options.vaultPath, destination),
        name: originalName,
        mime: String(attachment.mimeType ?? inferMime(originalName)),
        size: stat.size,
      });
    }
    return copied;
  }
}

export function createObsidianMemoSinkFromEnv(env: NodeJS.ProcessEnv = process.env): ObsidianMemoSink | null {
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
    '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4',
  };
  return map[extension] ?? 'application/octet-stream';
}

function parseBoolean(value: unknown, fallback: boolean): boolean {
  if (value === undefined || value === null || String(value).trim() === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(value).trim().toLowerCase());
}
