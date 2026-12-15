// Run beside .env on the Mac, with the desktop app closed. Never copy a WeChat token.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const root = path.join(home, 'weixin', 'openclaw-weixin');
const index = path.join(root, 'accounts.json');
const account = path.join(root, 'accounts', 'wxbridge.json');
const manifest = JSON.parse(fs.readFileSync(path.join(home, 'profiles/desktop/package.json'), 'utf8'));
if (!manifest.dsh?.profile?.bundles?.includes('dsh-plugin-weixin')) throw Error('Install dsh-plugin-weixin first');
const env = fs.readFileSync('.env', 'utf8');
const existing = fs.existsSync(index) ? JSON.parse(fs.readFileSync(index, 'utf8')) : [];
if (existing.length || fs.existsSync(account) || /^WXBRIDGE_HARNESS_KEY=/m.test(env)) {
  throw Error('Existing account or relay key found. No changes made.');
}
const token = randomBytes(32).toString('hex');
const record = { token, baseUrl: 'http://127.0.0.1:17864', userId: 'wxbridge-owner@im.wechat', savedAt: new Date().toISOString() };
fs.mkdirSync(path.dirname(account), { recursive: true, mode: 0o700 });
fs.writeFileSync(account, JSON.stringify(record), { flag: 'wx', mode: 0o600 });
fs.writeFileSync(index, JSON.stringify(['wxbridge']), { mode: 0o600 });
fs.appendFileSync('.env', '\nWXBRIDGE_HARNESS_KEY=' + token + '\n');
fs.chmodSync('.env', 0o600);
console.log('WXbridge local account configured. Restart the container and desktop app.');
