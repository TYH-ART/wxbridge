import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { ModelServiceError, type ProviderProfile } from './wxbridge_provider_profiles.js';
import { formatTranscription, probeWav } from './wxbridge_transcription.js';

const endpoint = 'https://openspeech.bytedance.com/api/v3/auc/bigmodel';
const maxAge = 4 * 60 * 60 * 1000;
type DoubaoTask = { id: string; sent: boolean; started: number };

class DoubaoError extends ModelServiceError {
  constructor(message: string, readonly retryable = false) { super(message); }
}

export class DoubaoTranscription {
  private readonly client: S3Client;

  constructor(private readonly config: ProviderProfile, private readonly fetcher = fetch) {
    const { storage } = config;
    if (!storage) throw new DoubaoError('请完成豆包语音的私有 TOS 桶配置。');
    this.client = new S3Client({
      region: storage.region,
      endpoint: `https://tos-s3-${storage.region}.volces.com`,
      credentials: { accessKeyId: storage.accessKeyId, secretAccessKey: storage.accessKeySecret },
      requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED', maxAttempts: 1,
    });
  }

  close() { this.client.destroy(); }

  async upload(key: string, source: string | Buffer, signal: AbortSignal) {
    const size = typeof source === 'string' ? (await fs.stat(source)).size : source.length;
    if (!size || size >= 512 * 1024 * 1024) throw new DoubaoError('音频为空或超过 512 MB。');
    const body = typeof source === 'string' ? createReadStream(source) : source;
    try {
      await this.client.send(new PutObjectCommand({
        Bucket: this.config.storage.bucket, Key: key, Body: body, ContentLength: size, ContentType: 'audio/wav',
      }), { abortSignal: AbortSignal.any([signal, AbortSignal.timeout(180_000)]) });
      return await getSignedUrl(this.client, new GetObjectCommand({ Bucket: this.config.storage.bucket, Key: key }),
        { expiresIn: maxAge / 1000 });
    } catch (error) {
      if (error instanceof DoubaoError) throw error;
      throw new DoubaoError('临时音轨上传失败，请检查 TOS 桶、地域和写入权限。');
    } finally {
      if (!Buffer.isBuffer(body)) body.destroy();
    }
  }

  async remove(key: string) {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.config.storage.bucket, Key: key }),
      { abortSignal: AbortSignal.timeout(10_000) });
  }

  async submit(id: string, url: string, signal: AbortSignal) {
    await this.request('submit', id, {
      user: { uid: 'wxbridge' }, audio: { url, format: 'wav' },
      request: { model_name: 'bigmodel', enable_itn: false, enable_ddc: false, enable_punc: true, enable_auto_lang: true, show_utterances: true },
    }, signal);
  }

  async query(id: string, signal: AbortSignal): Promise<string | null> {
    const { status, response } = await this.request('query', id, {}, signal);
    if (status === '20000003') return '';
    if (status !== '20000000') return null;
    const data = await response.json().catch(() => null) as {
      result?: { text?: string; utterances?: Array<{ start_time: number; text: string }> };
    } | null;
    if (!data?.result) throw new DoubaoError('豆包语音未返回转写结果。', true);
    return formatTranscription({
      text: data.result.text,
      segments: data.result.utterances?.map(item => ({ start: item.start_time / 1000, text: item.text })),
    });
  }

  private async request(action: 'submit' | 'query', id: string, body: object, signal: AbortSignal) {
    let response: Response;
    try {
      response = await this.fetcher(`${endpoint}/${action}`, {
        method: 'POST', redirect: 'error', body: JSON.stringify(body),
        signal: AbortSignal.any([signal, AbortSignal.timeout(24_000)]),
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': this.config.apiKey,
          'X-Api-Resource-Id': 'volc.seedasr.auc', 'X-Api-Request-Id': id,
          ...(action === 'submit' ? { 'X-Api-Sequence': '-1' } : {}) },
      });
    } catch {
      throw new DoubaoError('豆包语音网络连接异常。', true);
    }
    const status = response.headers.get('x-api-status-code');
    if (response.ok && status === '20000000' && action === 'query') return { status, response };
    await response.body?.cancel().catch(() => {});
    if (response.ok && (status === '20000000' || action === 'query' && ['20000001', '20000002', '20000003'].includes(status))) {
      return { status, response };
    }
    if (response.status === 401 || response.status === 403) throw new DoubaoError('豆包语音 Key 无效，或账号未开通录音文件识别 2.0。');
    if (response.status === 402) throw new DoubaoError('豆包语音额度不足。');
    if (status === '45000006') throw new DoubaoError('豆包语音无法读取 TOS 临时音轨。');
    if (response.status === 429 || response.status >= 500 || ['55000031', '55000001'].includes(status)) {
      throw new DoubaoError('豆包语音正在限流或暂时繁忙。', true);
    }
    const hint = /^\d{8}$/u.test(status ?? '') ? `（${status}）` : '';
    throw new DoubaoError(`豆包语音请求失败${hint}。`);
  }
}

export async function transcribeWithDoubao(profile: ProviderProfile, directory: string, signal: AbortSignal) {
  const filename = path.join(directory, 'doubao-asr.json');
  let task = await fs.readFile(filename, 'utf8').then(data => JSON.parse(data) as DoubaoTask).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  task ??= { id: randomUUID(), sent: false, started: Date.now() };
  const save = async () => {
    await fs.writeFile(filename + '.tmp', JSON.stringify(task), { mode: 0o600 });
    await fs.rename(filename + '.tmp', filename);
  };
  await save();
  const key = `wxbridge-asr/${task.id}.wav`;
  const service = new DoubaoTranscription(profile);
  try {
    if (!task.sent) {
      const url = await service.upload(key, path.join(directory, 'input.wav'), signal);
      task.sent = true;
      await save();
      // A failed connection may still have reached Doubao. Query the same ID rather than resubmitting.
      await service.submit(task.id, url, signal).catch(error => {
        if (!(error instanceof DoubaoError) || !error.retryable) throw error;
      });
    }
    while (Date.now() - task.started < maxAge) {
      signal.throwIfAborted();
      const result = await service.query(task.id, signal).catch(error => {
        if (error instanceof DoubaoError && error.retryable) return null;
        throw error;
      });
      if (result !== null) return result;
      await delay(15_000, undefined, { signal });
    }
    throw new DoubaoError('豆包语音转写等待超时，可以重新发起任务。');
  } finally {
    if (!signal.aborted) await service.remove(key).catch(() => {});
    service.close();
  }
}

export async function probeDoubao(profile: ProviderProfile) {
  const signal = AbortSignal.timeout(43_000);
  const id = randomUUID();
  const key = `wxbridge-asr/test-${id}.wav`;
  const service = new DoubaoTranscription(profile);
  let pending = false;
  try {
    let url = await service.upload(key, probeWav(), signal);
    const unsigned = new URL(url);
    unsigned.search = '';
    if ((await fetch(unsigned, { method: 'HEAD', redirect: 'error', signal })).ok) {
      throw new DoubaoError('这个桶允许公开读取，请换成私有桶。');
    }
    const signed = await fetch(url, { headers: { Range: 'bytes=0-0' }, redirect: 'error', signal });
    await signed.body?.cancel();
    if (!signed.ok) throw new DoubaoError('TOS 签名链接无法读取音轨，请检查读取权限。');
    await service.remove(key).catch(() => { throw new DoubaoError('TOS 凭证缺少删除音轨的权限。'); });
    url = await service.upload(key, probeWav(), signal);
    await service.submit(id, url, signal);
    pending = true;
    await delay(1500, undefined, { signal });
    const result = await service.query(id, signal).catch(error => {
      if (error instanceof DoubaoError && error.retryable) return null;
      pending = false;
      throw error;
    });
    pending = result === null;
    return pending ? 'TOS 验证通过，豆包语音已接受测试任务。' : '豆包语音和 TOS 测试通过。';
  } finally {
    if (!pending) await service.remove(key).catch(() => {});
    service.close();
  }
}
