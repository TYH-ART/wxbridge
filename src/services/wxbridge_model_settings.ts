import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  chatProtocol, localTranscriptionId, modelIdentifier, ModelServiceError, providerId, providerProfile,
  type ChatProtocol, type ProviderModule, type ProviderProfile,
} from './wxbridge_provider_profiles.js';
export { ModelServiceError } from './wxbridge_provider_profiles.js';

export const chatProviders = {
  doubao: {
    label: '豆包（火山方舟）',
    defaultModel: 'doubao-seed-2-0-mini-260428',
    endpoint: 'https://ark.cn-beijing.volces.com/api/v3/chat/completions',
    models: 'https://ark.cn-beijing.volces.com/api/v3/models',
  },
  deepseek: {
    label: 'DeepSeek',
    defaultModel: 'deepseek-flash',
    endpoint: 'https://api.deepseek.com/chat/completions',
    models: 'https://api.deepseek.com/models',
  },
  qwen: {
    label: '千问（阿里云百炼·北京）',
    defaultModel: 'qwen3.8-flash',
    endpoint: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
    models: 'https://dashscope.aliyuncs.com/api/v1/models',
  },
  openai: {
    label: 'OpenAI',
    defaultModel: 'gpt-5-mini',
    endpoint: 'https://api.openai.com/v1/chat/completions',
    models: 'https://api.openai.com/v1/models',
  },
} as const;

export const chatProvider = providerId;
const modelId = modelIdentifier;
export const chatFields = z.object({ provider: chatProvider, model: modelId });
const chatSchema = chatFields.extend({ apiKey: z.string(), revision: z.string(), baseUrl: z.string().optional(), protocol: chatProtocol.optional() });
const stateSchema = z.object({
  profiles: z.array(providerProfile).default([]),
  active: z.object({ chat: z.string().nullable(), transcription: z.string() })
    .default({ chat: null, transcription: localTranscriptionId }),
});
const storedSchema = stateSchema.extend({
  chat: chatSchema.optional(),
  asr: z.object({ apiKey: z.string(), bucket: z.string(), region: z.string(), accessKeyId: z.string(), accessKeySecret: z.string() }).optional(),
});

export type ChatSettings = z.infer<typeof chatSchema>;
type ProfileState = z.infer<typeof stateSchema>;
export type ChatMessage = { role: 'system' | 'user' | 'assistant'; content: string };

export class WxBridgeModelSettings {
  private pending: Promise<void> = Promise.resolve();

  constructor(private readonly filename: string) {}

  static async open(directory: string, legacyFile: string) {
    const folder = path.join(directory, '模型设置');
    await fs.mkdir(folder, { recursive: true, mode: 0o700 });
    const file = path.join(folder, 'models.json');
    if (!(await fs.stat(file).catch(error => { if (error.code !== 'ENOENT') throw error; return null; }))) {
      const legacy = await fs.readFile(legacyFile).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
      if (legacy) {
        storedSchema.parse(JSON.parse(legacy.toString('utf8')));
        const temp = file + '.' + randomUUID() + '.tmp';
        try {
          await fs.writeFile(temp, legacy, { mode: 0o600, flag: 'wx' });
          await fs.rename(temp, file);
        } finally { await fs.rm(temp, { force: true }); }
      }
    }
    return new WxBridgeModelSettings(file);
  }

  async get(): Promise<ProfileState & { chat?: ChatSettings; transcription?: ProviderProfile }> {
    let stored: z.infer<typeof storedSchema>;
    try {
      stored = storedSchema.parse(JSON.parse(await fs.readFile(this.filename, 'utf8')));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      stored = storedSchema.parse({});
    }
    const { profiles, active } = stored;
    if (stored.chat && !profiles.some(item => item.module === 'chat')) {
      const legacy = stored.chat;
      profiles.push({ ...legacy, id: 'legacy-chat', name: chatProviders[legacy.provider]?.label ?? '自定义厂商', module: 'chat' });
      active.chat = 'legacy-chat';
    }
    if (stored.asr && !profiles.some(item => item.module === 'transcription')) {
      const { apiKey, ...storage } = stored.asr;
      profiles.push({
        id: 'legacy-asr', module: 'transcription', provider: 'doubao', name: '豆包语音',
        model: '录音文件识别 2.0 标准版', revision: 'legacy', apiKey, storage,
      });
      active.transcription = 'legacy-asr';
    }
    return {
      profiles, active,
      chat: profiles.find(item => item.module === 'chat' && item.id === active.chat),
      transcription: profiles.find(item => item.module === 'transcription' && item.id === active.transcription),
    };
  }

  save(profile: ProviderProfile, activate = false) {
    return this.update(state => {
      const currentIndex = state.profiles.findIndex(item => item.id === profile.id);
      if (currentIndex >= 0) state.profiles[currentIndex] = profile;
      else state.profiles.push(profile);
      if (activate || (profile.module === 'chat' && !state.active.chat)) {
        state.active[profile.module] = profile.id;
      }
    });
  }

  activate(module: ProviderModule, id: string) {
    return this.update(state => {
      if (!(module === 'transcription' && id === localTranscriptionId)
          && !state.profiles.some(item => item.module === module && item.id === id)) {
        throw new ModelServiceError('找不到这个厂商配置，请刷新列表。');
      }
      state.active[module] = id;
    });
  }

  remove(id: string) {
    return this.update(state => {
      const profile = state.profiles.find(item => item.id === id);
      if (!profile) throw new ModelServiceError('这个厂商配置已经不存在。');
      if (state.active[profile.module] === id) throw new ModelServiceError('请先启用另一个厂商，再删除当前配置。');
      state.profiles = state.profiles.filter(item => item.id !== id);
    });
  }

  private update(change: (state: ProfileState) => void): Promise<void> {
    const update = this.pending.then(async () => {
      const state = stateSchema.parse(await this.get());
      change(state);
      const settings = stateSchema.parse(state);
      await fs.mkdir(path.dirname(this.filename), { recursive: true, mode: 0o700 });
      const temp = `${this.filename}.${randomUUID()}.tmp`;
      try {
        await fs.writeFile(temp, JSON.stringify(settings) + '\n', { mode: 0o600, flag: 'wx' });
        await fs.rename(temp, this.filename);
      } finally {
        await fs.unlink(temp).catch(() => {});
      }
    });
    this.pending = update.catch(() => {});
    return update;
  }
}

type ProviderPayload = {
  error?: { code?: unknown }; code?: unknown;
  choices?: Array<{ message?: { content?: unknown } }>;
};

// Some Ark list entries only include an ID and a name.
const nonChatArkModel = /^(?:hitem3d|hyper3d|(?:doubao-)?seed(?:ance|ream))|(?:^|[-_])(?:embedding|translation|rerank|tts|asr|realtime)(?:[-_]|$)/iu;

type ModelItem = {
  id?: unknown; model?: unknown; name?: unknown; display_name?: unknown; domain?: string;
  task_type?: string[]; capabilities?: string[];
  input_modalities?: string[]; output_modalities?: string[];
  modalities?: { input_modalities?: string[]; output_modalities?: string[] };
};

export const arkPublicChatModels = [
  { id: 'doubao-seed-2-0-mini-260428', name: 'Seed 2.0 Mini（公开模型）' },
  { id: 'doubao-seed-2-0-lite-260428', name: 'Seed 2.0 Lite（公开模型）' },
  { id: 'doubao-seed-2-1-lite-260915', name: 'Seed 2.1 Lite（公开模型）' },
];

const chatTasks = new Set(['textgeneration', 'chatcompletion', 'chatcompletions']);
const isChatTask = (task: unknown) => typeof task === 'string' && chatTasks.has(task.toLowerCase().replace(/[^a-z]/gu, ''));
const hasText = (modalities?: string[]) => !Array.isArray(modalities) || !modalities.length
  || modalities.some(value => typeof value === 'string' && value.trim().toLowerCase() === 'text');

export async function listChatModels(
  provider: ChatSettings['provider'], apiKey: string, fetcher = fetch, baseUrl?: string, protocol?: ChatProtocol,
  diagnostics?: { received: number },
): Promise<Array<{ id: string; name: string }>> {
  const signal = AbortSignal.timeout(20_000);
  const endpoint = provider === 'custom' ? `${baseUrl}/models` : chatProviders[provider].models;
  const models = new Map<string, { id: string; name: string }>();
  let cursor: string | undefined;
  let page = 1;
  while (page <= 30) {
    const url = new URL(endpoint);
    if (provider === 'qwen') {
      url.search = new URLSearchParams({ capabilities: 'TG', page_no: String(page), page_size: '100' }).toString();
    }
    if (protocol === 'anthropic' && cursor) url.searchParams.set('after_id', cursor);
    const data = await callProvider(url.href, apiKey, fetcher, { signal }, protocol) as (ProviderPayload & {
      success?: boolean; data?: ModelItem[]; output?: { models?: ModelItem[]; total?: number; page_size?: number };
      has_more?: boolean; last_id?: string;
    }) | null;
    const items = provider === 'qwen' ? data?.output?.models : data?.data;
    if (!Array.isArray(items) || data?.success === false) {
      throw new ModelServiceError('服务商没有返回可用的模型列表，请检查 API Key 或重试。');
    }
    if (diagnostics) diagnostics.received += items.length;
    for (const item of items) {
      if (!item) continue;
      const domain = typeof item.domain === 'string' ? item.domain.trim().toUpperCase() : '';
      if (domain && !['LLM', 'VLM'].includes(domain)) continue;
      if (Array.isArray(item.task_type) && item.task_type.length && !item.task_type.some(isChatTask)) continue;
      if (Array.isArray(item.capabilities) && provider === 'qwen' && !item.capabilities.includes('TG')) continue;
      const input = item.modalities?.input_modalities ?? item.input_modalities;
      const output = item.modalities?.output_modalities ?? item.output_modalities;
      if (!hasText(input) || !hasText(output)) continue;
      const id = modelId.safeParse(item.id ?? item.model);
      if (!id.success || models.has(id.data)) continue;
      if (provider === 'doubao' && [id.data, item.name].some(value => typeof value === 'string' && nonChatArkModel.test(value))) continue;
      const label = item.display_name ?? item.name;
      const name = typeof label === 'string' ? label.trim().slice(0, 128) : '';
      models.set(id.data, { id: id.data, name: name || id.data });
    }
    if (protocol === 'anthropic' && data?.has_more && data.last_id && data.last_id !== cursor) {
      cursor = data.last_id;
      page += 1;
      continue;
    }
    const pageSize = data?.output?.page_size;
    const total = data?.output?.total;
    if (provider !== 'qwen' || !total || !pageSize || page * pageSize >= total || items.length === 0) break;
    page += 1;
  }
  return [...models.values()];
}

export async function completeChat(
  config: ChatSettings, messages: ChatMessage[], fetcher = fetch, maxTokens = 768,
): Promise<string> {
  if (config.protocol === 'anthropic') {
    const system = messages.filter(message => message.role === 'system').map(message => message.content).join('\n');
    const data = await callProvider(`${config.baseUrl}/messages`, config.apiKey, fetcher, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: config.model, max_tokens: maxTokens, ...(system ? { system } : {}),
        messages: messages.filter(message => message.role !== 'system'),
      }),
      signal: AbortSignal.timeout(35_000),
    }, 'anthropic') as { content?: Array<{ type: string; text?: string }> } | null;
    const answer = data?.content?.filter(block => block.type === 'text').map(block => block.text).join('\n').trim();
    if (!answer) throw new ModelServiceError('厂商未返回可用的文字回复。');
    return answer;
  }
  const providerOptions = config.provider === 'qwen' ? { enable_thinking: false }
    : ['doubao', 'deepseek'].includes(config.provider) ? { thinking: { type: 'disabled' } } : {};
  const endpoint = config.provider === 'custom' ? `${config.baseUrl}/chat/completions` : chatProviders[config.provider].endpoint;
  const data = await callProvider(endpoint, config.apiKey, fetcher, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: config.model, messages,
      ...(config.provider === 'openai' ? { max_completion_tokens: maxTokens } : { max_tokens: maxTokens }), ...providerOptions }),
    signal: AbortSignal.timeout(35_000),
  });
  const choice = data?.choices?.[0];
  const answer = choice?.message?.content;
  if (typeof answer !== 'string' || !answer.trim()) {
    throw new ModelServiceError('模型没有返回可用的文字回复，请检查模型 ID。');
  }
  return answer.trim();
}

export async function callProvider(url: string, apiKey: string, fetcher: typeof fetch, init: RequestInit, protocol?: ChatProtocol) {
  const headers = new Headers(init.headers);
  if (protocol === 'anthropic') {
    headers.set('anthropic-version', '2023-06-01');
    if (apiKey) headers.set('x-api-key', apiKey);
  } else if (apiKey) {
    headers.set('Authorization', `Bearer ${apiKey}`);
  }
  let response: Response;
  try {
    response = await fetcher(url, { ...init, headers, redirect: 'error' });
  } catch {
    throw new ModelServiceError('模型连接超时或网络异常，请稍后重试。');
  }
  const data = await response.json().catch(() => null) as ProviderPayload | null;
  if (!response.ok) {
    const code = String(data?.error?.code ?? data?.code ?? '');
    throw new ModelServiceError(modelErrorMessage(response.status, code));
  }
  return data;
}

export function modelErrorMessage(status: number, code: string): string {
  if (status === 402 || /balance|arrear|unpaid|insufficient.quota|overdue/iu.test(code)) {
    return '模型账户余额或可用额度不足，请检查服务商账单。';
  }
  if (status === 401 || /invalid.*key|authentication/iu.test(code)) {
    return 'API Key 无效或已失效，请在本机设置页更新。';
  }
  if (status === 429) return '模型服务暂时限流，请稍后重试。';
  if (status === 403 || status === 404 || /modelnotopen|modelnotfound|accessdenied/iu.test(code)) {
    return '模型不可访问，请确认已开通模型且 API Key 有调用权限。';
  }
  if (status === 400) return '模型拒绝了这次请求，请检查模型 ID 或换个说法。';
  return '模型服务暂时不可用，请稍后重试。';
}
