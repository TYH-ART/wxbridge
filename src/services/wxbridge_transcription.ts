import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { callProvider } from './wxbridge_model_settings.js';
import { ModelServiceError, modelIdentifier, type ProviderProfile } from './wxbridge_provider_profiles.js';

const run = promisify(execFile);
const openaiAudioUrl = 'https://api.openai.com/v1/audio/transcriptions';
const deepseekAudioUrl = 'https://api.deepseek.com/v1/tools/asr';
const sampleRate = 16_000;

type Segment = { start?: number; text?: string };
type SpeechResult = { text?: string; segments?: Segment[] };

export async function listTranscriptionModels(config: Pick<ProviderProfile, 'provider' | 'apiKey' | 'baseUrl'>, fetcher = fetch) {
  const url = config.provider === 'openai' ? 'https://api.openai.com/v1/models' : `${config.baseUrl}/models`;
  const result = await callProvider(url, config.apiKey, fetcher, { signal: AbortSignal.timeout(20_000) }) as {
    data?: Array<{ id?: unknown; name?: unknown; domain?: string; task_type?: string[] }>;
  } | null;
  if (!Array.isArray(result?.data)) throw new ModelServiceError('厂商没有返回模型列表，可以直接填写模型 ID。');
  const models = new Map<string, { id: string; name: string }>();
  for (const item of result.data) {
    const model = modelIdentifier.safeParse(item?.id);
    if (!model.success) continue;
    if (config.provider === 'openai' && !/transcrib|whisper/iu.test(model.data)) continue;
    if (Array.isArray(item.task_type) && !item.task_type.some(task => /speechrecognition|transcri|\basr\b/iu.test(task))) continue;
    const name = typeof item.name === 'string' ? item.name.slice(0, 128) : model.data;
    models.set(model.data, { id: model.data, name });
  }
  return [...models.values()];
}

export async function requestTranscription(
  profile: Pick<ProviderProfile, 'provider' | 'model' | 'apiKey' | 'baseUrl'>,
  wav: Uint8Array<ArrayBuffer>, signal: AbortSignal, fetcher = fetch,
): Promise<SpeechResult> {
  const endpoint = profile.provider === 'deepseek' ? deepseekAudioUrl
    : profile.provider === 'openai' ? openaiAudioUrl : `${profile.baseUrl}/audio/transcriptions`;
  const form = new FormData();
  form.append('file', new Blob([wav], { type: 'audio/wav' }), 'audio.wav');
  if (profile.provider !== 'deepseek') {
    form.append('model', profile.model);
    if (profile.provider === 'openai' && profile.model === 'whisper-1') form.append('response_format', 'verbose_json');
  }
  const result = await callProvider(endpoint, profile.apiKey, fetcher, {
    method: 'POST', body: form, signal: AbortSignal.any([signal, AbortSignal.timeout(240_000)]),
  }) as SpeechResult | null;
  if (typeof result?.text !== 'string' && !Array.isArray(result?.segments)) {
    throw new ModelServiceError('厂商未返回可识别的转写结果，请检查模型和音频转写接口。');
  }
  return result;
}

export async function transcribeWithUpload(profile: ProviderProfile, directory: string, signal: AbortSignal) {
  const wav = path.join(directory, 'input.wav');
  const { stdout } = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', wav],
    { signal, timeout: 20_000 });
  const duration = Number(stdout.trim());
  if (!Number.isFinite(duration) || duration <= 0) throw new ModelServiceError('无法读取音轨时长。');
  // DeepSeek limits each file to 120 seconds. Both branches stay below the upload limits.
  const chunkSeconds = profile.provider === 'deepseek' ? 110 : 480;
  const transcript: string[] = [];
  for (let offset = 0, index = 0; offset < duration; offset += chunkSeconds, index += 1) {
    signal.throwIfAborted();
    const stem = path.join(directory, `asr-part-${index}`);
    const saved = await fs.readFile(stem + '.txt', 'utf8').catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (saved !== null) {
      transcript.push(saved);
      continue;
    }
    const split = duration > chunkSeconds;
    const uploadFile = split ? stem + '.wav' : wav;
    try {
      if (split) {
        await run('ffmpeg', ['-nostdin', '-v', 'error', '-y', '-ss', String(offset), '-i', wav,
          '-t', String(chunkSeconds), '-c:a', 'pcm_s16le', uploadFile], { signal, timeout: 40_000 });
      }
      const result = await requestTranscription(profile, Uint8Array.from(await fs.readFile(uploadFile)), signal);
      const text = formatTranscription(result, offset);
      await fs.writeFile(stem + '.tmp', text, { mode: 0o600 });
      await fs.rename(stem + '.tmp', stem + '.txt');
      transcript.push(text);
    } finally {
      if (split) await fs.unlink(uploadFile).catch(() => {});
    }
  }
  return transcript.filter(Boolean).join('\n\n');
}

export function formatTranscription(result: SpeechResult, offset = 0) {
  const timed = Array.isArray(result.segments) ? result.segments.flatMap(segment =>
    typeof segment?.text === 'string' && segment.text.trim() && Number.isFinite(segment.start)
      ? [`[${timestamp(offset + segment.start)}] ${segment.text.trim()}`] : []) : [];
  return timed.length ? timed.join('\n') : result.text?.trim() ? `[${timestamp(offset)}] ${result.text.trim()}` : '';
}

function timestamp(seconds: number) {
  const whole = Math.floor(Math.max(0, seconds));
  return [Math.floor(whole / 3600), Math.floor(whole / 60) % 60, whole % 60]
    .map(value => String(value).padStart(2, '0')).join(':');
}

export function probeWav() {
  const buffer = Buffer.alloc(44 + sampleRate * 2);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(buffer.length - 8, 4);
  buffer.write('WAVEfmt ', 8);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(buffer.length - 44, 40);
  return buffer;
}
