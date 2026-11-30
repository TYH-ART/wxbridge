import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { z } from 'zod';
import { settingsPage, settingsScript } from './wxbridge_settings_page.js';
import { arkPublicChatModels, completeChat, listChatModels, type WxBridgeModelSettings } from './wxbridge_model_settings.js';
import {
  chatProtocol, localTranscriptionId, modelIdentifier, ModelServiceError, normalizeCustomBase, presets,
  profileId, profileKey, providerId, providerModule, providerStorage, type ProviderProfile,
} from './wxbridge_provider_profiles.js';
import { listTranscriptionModels, probeWav, requestTranscription } from './wxbridge_transcription.js';
import { probeDoubao } from './wxbridge_doubao_transcription.js';

const actionSchema = z.object({ action: z.enum(['models', 'test', 'save', 'activate', 'remove']) });
const addressFields = z.object({
  id: profileId.optional(),
  chatKeyProfileId: profileId.optional(),
  module: providerModule, provider: providerId,
  apiKey: profileKey.default(''), baseUrl: z.string().trim().max(512).default(''), protocol: chatProtocol.optional(),
});
const profileFields = addressFields.extend({
  name: z.string().trim().min(1).max(80),
  model: z.string().trim().max(192).default(''),
  storage: providerStorage.optional(),
  activate: z.boolean().default(false),
});
export const wxBridgeSettingsPort = 17862;

type SettingsOptions = {
  chat?: typeof completeChat;
  chatModels?: typeof listChatModels;
  audioModels?: typeof listTranscriptionModels;
  audio?: typeof requestTranscription;
  doubao?: typeof probeDoubao;
};

export function createWxBridgeSettingsServer(
  settings: WxBridgeModelSettings, port = wxBridgeSettingsPort, options: SettingsOptions = {},
) {
  const host = `127.0.0.1:${port}`;
  const origin = `http://${host}`;
  const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, (request, response) => {
    void handle(request, response).catch(error => {
      if (response.destroyed || response.headersSent) return;
      if (error instanceof z.ZodError) return json(response, 400, { error: '请检查名称、模型、接口地址和密钥字段。' });
      if (error instanceof SyntaxError) return json(response, 400, { error: '设置请求格式无效。' });
      if (error instanceof ModelServiceError) return json(response, 422, { error: error.message });
      return json(response, 500, { error: 'WxBridge 无法完成请求，请检查服务状态或稍后重试。' });
    });
  });
  let busy = false;
  return server;

  async function handle(request: IncomingMessage, response: ServerResponse) {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    response.setHeader('Content-Security-Policy',
      "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    if (request.headers.host !== host || request.headers['sec-fetch-site'] === 'cross-site') {
      return json(response, 403, { error: '请从这台 Mac 打开 WxBridge 本机设置页。' });
    }
    const route = request.url;
    if (request.method === 'GET' && (route === '/' || route === '/settings.js')) {
      const html = route === '/';
      response.writeHead(200, { 'Content-Type': html ? 'text/html; charset=utf-8' : 'text/javascript; charset=utf-8' });
      return response.end(html ? settingsPage : settingsScript);
    }
    if (request.method === 'GET' && route === '/api/providers') {
      const { profiles, active } = await settings.get();
      return json(response, 200, { presets, active, localTranscriptionId, profiles: profiles.map(publicProfile) });
    }
    if (request.method !== 'POST' || route !== '/api/providers') {
      return json(response, 404, { error: '页面不存在，请刷新设置页。' });
    }
    if (request.headers.origin !== origin || request.headers['content-type'] !== 'application/json') {
      return json(response, 403, { error: '请在本机设置页提交。' });
    }
    if (busy) return json(response, 409, { error: '另一项设置正在处理，请稍候。' });
    busy = true;
    try {
      const raw = await readInput(request);
      const { action } = actionSchema.parse(raw);
      if (action === 'activate') {
        const { module, id } = z.object({ module: providerModule, id: profileId }).parse(raw);
        await settings.activate(module, id);
        return json(response, 200, { message: '已切换。' });
      }
      if (action === 'remove') {
        await settings.remove(z.object({ id: profileId }).parse(raw).id);
        return json(response, 200, { message: '配置已删除。' });
      }

      const address = addressFields.parse(raw);
      const { profiles } = await settings.get();
      const previous = address.id ? profiles.find(item => item.id === address.id) : null;
      if (address.id && (!previous || previous.module !== address.module || previous.provider !== address.provider)) {
        throw new ModelServiceError('厂商设置已变更，请重新打开编辑页。');
      }
      const preset = presets[address.module].find(item => item.id === address.provider);
      if (!preset) throw new ModelServiceError('该厂商不适用于这个模块。');
      const baseUrl = address.provider === 'custom' ? normalizeCustomBase(address.baseUrl) : undefined;
      const protocol = address.module === 'chat' && address.provider === 'custom' ? address.protocol ?? 'openai' : undefined;
      let sharedKey = '';
      if (address.chatKeyProfileId) {
        const source = profiles.find(item => item.id === address.chatKeyProfileId && item.module === 'chat'
          && item.provider === address.provider);
        if (address.module !== 'transcription' || !['deepseek', 'openai'].includes(address.provider) || !source?.apiKey) {
          throw new ModelServiceError('找不到同一厂商的聊天 API Key，请重新选择或手动填写。');
        }
        sharedKey = source.apiKey;
      }
      const apiKey = address.apiKey || sharedKey || (previous?.baseUrl === baseUrl ? previous?.apiKey : '') || '';
      if (!apiKey && address.provider !== 'custom') throw new ModelServiceError('请填写这个厂商的 API Key。');

      if (action === 'models') {
        if (preset.mode !== 'catalog') throw new ModelServiceError('这个接口使用固定的语音模型。');
        const diagnostics = { received: 0 };
        const models = address.module === 'chat'
          ? await (options.chatModels ?? listChatModels)(address.provider, apiKey, undefined, baseUrl, protocol, diagnostics)
          : await (options.audioModels ?? listTranscriptionModels)({ provider: address.provider, apiKey, baseUrl });
        if (address.provider === 'doubao' && address.module === 'chat' && !models.length) {
          const details = diagnostics.received ? `方舟返回了 ${diagnostics.received} 项，其中没有识别到可用于通用聊天的模型。`
            : '方舟没有返回聊天模型。';
          return json(response, 200, { models: arkPublicChatModels, source: 'public-catalog',
            message: details + '下方为公开模型，点「测试连接」可确认当前 Key 是否能调用。' });
        }
        return json(response, 200, { models });
      }

      const input = profileFields.parse(raw);
      const model = preset.mode === 'catalog' ? modelIdentifier.parse(input.model) : preset.model;
      const profile: ProviderProfile = {
        id: previous?.id ?? randomUUID(), module: input.module, provider: input.provider,
        name: input.name, model, apiKey, baseUrl, protocol, revision: randomUUID(),
      };
      if (preset.mode === 'storage') {
        if (!input.storage) throw new ModelServiceError('请配置豆包语音使用的私有 TOS 桶。');
        const { region, bucket } = input.storage;
        const old = previous?.storage?.region === region && previous?.storage?.bucket === bucket ? previous.storage : null;
        const accessKeyId = input.storage.accessKeyId || old?.accessKeyId;
        const accessKeySecret = input.storage.accessKeySecret || old?.accessKeySecret;
        if (!accessKeyId || !accessKeySecret) throw new ModelServiceError('请填完整的 TOS Access Key ID 和 Secret。');
        profile.storage = { region, bucket, accessKeyId, accessKeySecret };
      }

      const message = await probe(profile);
      if (action === 'save') await settings.save(profile, input.activate);
      const saved = input.activate ? ' 配置已保存并启用。' : ' 配置已保存。';
      return json(response, 200, { message: action === 'save' ? message + saved : message });
    } finally {
      busy = false;
    }
  }

  async function probe(profile: ProviderProfile) {
    if (profile.module === 'chat') {
      await (options.chat ?? completeChat)(profile, [{ role: 'user', content: '请只回复 OK。' }], undefined, 384);
      return '聊天模型测试通过。';
    }
    if (profile.provider === 'doubao') return (options.doubao ?? probeDoubao)(profile);
    await (options.audio ?? requestTranscription)(profile, probeWav(), AbortSignal.timeout(35_000));
    return '转写接口测试通过。';
  }
}

function publicProfile({ apiKey, storage, revision, ...profile }: ProviderProfile) {
  return { ...profile, hasKey: Boolean(apiKey), storage: storage ? { region: storage.region, bucket: storage.bucket, hasKey: true } : undefined };
}

async function readInput(request: IncomingMessage) {
  if (Number(request.headers['content-length']) > 8192) throw new SyntaxError('Request too large');
  const parts: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > 8192) throw new SyntaxError('Request too large');
    parts.push(chunk);
  }
  return JSON.parse(Buffer.concat(parts).toString('utf8'));
}

function json(response: ServerResponse, status: number, value: object) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}
