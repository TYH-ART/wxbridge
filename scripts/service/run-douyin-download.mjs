import { createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const [jobsDir, playwrightModule] = process.argv.slice(2);
if (!jobsDir || !playwrightModule) throw new Error('Usage: node run-douyin-download.mjs <jobs-dir> <playwright-module>');
const { chromium } = await import(pathToFileURL(path.resolve(playwrightModule)).href);
const lifetime = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => lifetime.abort());

const origin = 'https://www.douyin.com';
const maxBytes = 350 * 1024 * 1024;
const jobId = /^[a-f0-9]{12}$/u;

async function readPublicVideo(url) {
  const video = new URL(url);
  const id = /^\/video\/(\d+)\/?$/u.exec(video.pathname)?.[1];
  if (video.origin !== origin || !id) throw new Error('Unsupported Douyin URL.');
  const browser = await chromium.launch({
    channel: 'chrome', headless: true, chromiumSandbox: true, timeout: 15_000,
  });
  function closeBrowser() { void browser.close().catch(() => {}); }
  lifetime.signal.addEventListener('abort', closeBrowser, { once: true });
  try {
    lifetime.signal.throwIfAborted();
    // Each public page opens in a fresh browser context, leaving the user's Chrome profile untouched.
    const page = await browser.newPage();
    const [response] = await Promise.all([
      page.waitForResponse(candidate => {
        const request = new URL(candidate.url());
        return candidate.ok() && request.origin === origin
          && request.pathname === '/aweme/v1/web/aweme/detail/'
          && request.searchParams.get('aweme_id') === id;
      }, { timeout: 20_000 }),
      page.goto(video.href, { waitUntil: 'domcontentloaded', timeout: 20_000 }),
    ]);
    const data = (await response.json()).aweme_detail;
    if (data?.aweme_id !== id || !data.video) throw new Error('The public page did not expose a playable video.');
    if (Number(data.video.duration) > 2 * 60 * 60 * 1000) throw new Error('Video exceeds the duration limit.');
    const userAgent = await page.evaluate(() => navigator.userAgent);
    const urls = [...new Set([
      ...(data.video.play_addr_h264?.url_list ?? []),
      ...(data.video.play_addr?.url_list ?? []),
    ])].filter(source => typeof source === 'string' && mediaUrl(source)).slice(0, 4);
    if (!urls.length) throw new Error('The public page supplied no supported video URL.');
    return { title: typeof data.desc === 'string' ? data.desc.trim().slice(0, 250) : undefined, urls, userAgent };
  } finally {
    lifetime.signal.removeEventListener('abort', closeBrowser);
    await browser.close().catch(() => {});
  }
}

function mediaUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.port && !url.username && !url.password
      && (url.hostname.endsWith('.douyinvod.com') || url.hostname.endsWith('.douyincdn.com'))) return url;
  } catch {}
  return null;
}

async function fetchVideo(source, userAgent, destination) {
  const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(120_000)]);
  let current = mediaUrl(source);
  let response;
  for (let hop = 0; current && hop < 4; hop++) {
    response = await fetch(current, { redirect: 'manual', signal, headers: {
      'user-agent': userAgent, referer: origin + '/',
    } });
    if (response.status < 300 || response.status >= 400) break;
    const next = response.headers.get('location');
    await response.body?.cancel();
    response = null;
    current = next && mediaUrl(new URL(next, current).href);
  }
  const length = Number(response?.headers.get('content-length'));
  const mime = response?.headers.get('content-type') ?? '';
  if (!response?.ok || !response.body || !/^(video\/mp4|application\/octet-stream)(?:;|$)/iu.test(mime)
    || length > maxBytes) {
    await response?.body?.cancel();
    throw new Error('The media response was unavailable or exceeded the size limit.');
  }

  let bytes = 0;
  const limit = new Transform({
    transform(chunk, _encoding, callback) {
      bytes += chunk.length;
      callback(bytes <= maxBytes ? null : new Error('Video exceeds the size limit.'), chunk);
    },
  });
  const temporary = `${destination}.${randomUUID()}.part`;
  try {
    await pipeline(Readable.fromWeb(response.body), limit, createWriteStream(temporary, { flags: 'wx', mode: 0o600 }), { signal });
    const total = response.headers.get('content-range')?.match(/\/(\d+)$/u)?.[1];
    if ((total && bytes !== Number(total)) || (length && bytes !== length)) {
      throw new Error('The server returned an incomplete video.');
    }
    const fd = await fs.open(temporary, 'r');
    try {
      const signature = Buffer.alloc(8);
      await fd.read(signature, 0, signature.length, 0);
      if (signature.subarray(4).toString() !== 'ftyp') throw new Error('The media response was not an MP4.');
    } finally {
      await fd.close();
    }
    await fs.rename(temporary, destination);
  } finally {
    await fs.unlink(temporary).catch(() => {});
  }
}

async function readJson(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

async function processJob(dir) {
  const jobPath = path.join(dir, 'job.json');
  const resultPath = path.join(dir, 'douyin-result.json');
  const job = await readJson(jobPath);
  if (job?.stage !== 'downloading-douyin' || await readJson(resultPath)) return;
  const request = await readJson(path.join(dir, 'douyin-request.json'));
  if (!request?.url) return;

  let result;
  try {
    const video = await readPublicVideo(request.url);
    let lastError;
    for (const source of video.urls) {
      try {
        await fetchVideo(source, video.userAgent, path.join(dir, 'douyin.mp4'));
        result = { downloaded: true, title: video.title };
        break;
      } catch (error) {
        lifetime.signal.throwIfAborted();
        lastError = error;
      }
    }
    if (!result) throw lastError;
  } catch (error) {
    if (lifetime.signal.aborted) return;
    process.stderr.write(`[douyin-download] ${path.basename(dir)} ${String(error?.message).split('\n')[0]}\n`);
    result = { downloaded: false };
  }
  if ((await readJson(jobPath))?.stage !== 'downloading-douyin') return;
  const temporary = `${resultPath}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, JSON.stringify(result), { flag: 'wx', mode: 0o600 });
    await fs.rename(temporary, resultPath);
  } finally {
    await fs.unlink(temporary).catch(() => {});
  }
}

while (!lifetime.signal.aborted) {
  try {
    for (const entry of await fs.readdir(jobsDir, { withFileTypes: true })) {
      if (lifetime.signal.aborted) break;
      if (entry.isDirectory() && jobId.test(entry.name)) {
        await processJob(path.join(jobsDir, entry.name)).catch(error => {
          process.stderr.write(`[douyin-download] ${entry.name} ${String(error?.message).split('\n')[0]}\n`);
        });
      }
    }
  } catch (error) {
    if (error.code !== 'ENOENT') process.stderr.write(`[douyin-download] ${error.message}\n`);
  }
  await delay(1500, undefined, { signal: lifetime.signal }).catch(() => {});
}
