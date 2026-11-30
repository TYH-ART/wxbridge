import { z } from 'zod';

export const providerModule = z.enum(['chat', 'transcription']);
export type ProviderModule = z.infer<typeof providerModule>;

export const presets = {
  chat: [
    { id: 'doubao', name: '火山方舟', model: 'doubao-seed-2-0-mini-260428', mode: 'catalog' },
    { id: 'deepseek', name: 'DeepSeek', model: 'deepseek-flash', mode: 'catalog' },
    { id: 'qwen', name: '阿里云百炼', model: 'qwen3.8-flash', mode: 'catalog' },
    { id: 'openai', name: 'OpenAI', model: 'gpt-5-mini', mode: 'catalog' },
    { id: 'custom', name: '自定义厂商', model: '', mode: 'catalog' },
  ],
  transcription: [
    { id: 'deepseek', name: 'DeepSeek', model: 'DeepSeek ASR', mode: 'fixed' },
    { id: 'openai', name: 'OpenAI', model: 'gpt-transcribe', mode: 'catalog' },
    { id: 'doubao', name: '豆包语音', model: '录音文件识别 2.0 标准版', mode: 'storage' },
    { id: 'custom', name: '自定义厂商', model: '', mode: 'catalog' },
  ],
} as const;

export const localTranscriptionId = 'local-whisper';
export const profileKey = z.string().trim().max(512).regex(/^[!-~]*$/u);
export const profileId = z.string().regex(/^[A-Za-z0-9-]{1,80}$/u);
export const providerId = z.enum(['doubao', 'deepseek', 'qwen', 'openai', 'custom']);
export const modelIdentifier = z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,191}$/u);
export const providerStorage = z.object({
  bucket: z.string().trim().regex(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/u),
  region: z.string().trim().regex(/^[a-z]{2}-[a-z]+[0-9]?$/u),
  accessKeyId: profileKey,
  accessKeySecret: profileKey,
});
export const chatProtocol = z.enum(['openai', 'anthropic']);
export type ChatProtocol = z.infer<typeof chatProtocol>;
export const providerProfile = z.object({
  id: profileId,
  module: providerModule,
  provider: providerId,
  name: z.string().trim().min(1).max(80),
  model: z.string().trim().min(1).max(192),
  apiKey: profileKey,
  baseUrl: z.string().max(512).optional(),
  protocol: chatProtocol.optional(),
  revision: z.string(),
  storage: providerStorage.optional(),
});
export type ProviderProfile = z.infer<typeof providerProfile>;
export type ProviderStorage = z.infer<typeof providerStorage>;

export class ModelServiceError extends Error {}

export function normalizeCustomBase(value: string) {
  let url: URL;
  try { url = new URL(value.trim()); }
  catch { throw new ModelServiceError('请输入完整的 API 地址，例如 https://example.com/v1。'); }
  const local = ['localhost', '127.0.0.1', '[::1]', 'host.docker.internal', 'host.orb.internal'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:')) || url.username || url.password || url.search || url.hash) {
    throw new ModelServiceError('自定义地址须使用 HTTPS。本机服务可用 HTTP。');
  }
  return url.href.replace(/\/+$/u, '');
}
