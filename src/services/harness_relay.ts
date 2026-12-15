import { randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import { DatabaseSync } from 'node:sqlite';

const peer = 'wxbridge-owner@im.wechat';
const minute = 60_000;
const prefix = '/ilink/bot/';

async function bodyOf(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 65536) throw new Error('oversize');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString());
}

// A local text-only transport for the desktop plugin. Only WXbridge owns
// WeChat credentials, the real sender id and the WeChat context token.
export class HarnessRelay {
  private db: DatabaseSync;
  private lastPoll = -Infinity;
  private wake?: () => void;
  private closing = false;
  readonly server = createServer(async (req, res) => {
    const finish = (status: number, data: object = { ret: -1 }) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(data));
    };
    const supplied = Buffer.from(req.headers.authorization ?? '');
    const expected = Buffer.from('Bearer ' + this.token);
    if (req.method !== 'POST' || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      return finish(403);
    }
    try {
      const body = await bodyOf(req);
      switch (req.url) {
        case prefix + 'getupdates':
          if (this.wake) return finish(409);
          return finish(200, await this.poll(body.get_updates_buf));
        case prefix + 'sendmessage':
          return finish(200, await this.outbound(body.msg));
        case prefix + 'getconfig':
        case prefix + 'sendtyping':
        case prefix + 'msg/notifystart':
        case prefix + 'msg/notifystop':
          return finish(200, { ret: 0 });
        default: return finish(404);
      }
    } catch { finish(400); }
  });

  constructor(private owner: string, private token: string, filename: string,
    private send: (owner: string, text: string) => Promise<boolean>, private now = Date.now) {
    if (!/^[^\s,*]+@im\.wechat$/.test(owner) || !/^[a-f0-9]{64}$/.test(token)) {
      throw new Error('Harness requires one private WeChat sender and a 32-byte hex relay key');
    }
    this.db = new DatabaseSync(filename);
    this.db.exec('PRAGMA secure_delete=ON; CREATE TABLE IF NOT EXISTS queue (id TEXT PRIMARY KEY, ts INTEGER, text TEXT);' +
      'CREATE TABLE IF NOT EXISTS deliveries (id TEXT PRIMARY KEY, ts INTEGER);' +
      'CREATE TABLE IF NOT EXISTS activation (owner TEXT PRIMARY KEY, ts INTEGER)');
    if (this.db.prepare('SELECT 1 FROM activation WHERE owner<>?').get(owner)) {
      this.db.exec('DELETE FROM queue; DELETE FROM deliveries; DELETE FROM activation');
    }
    this.server.once('close', () => this.db.close());
  }

  stop() {
    if (this.closing) return;
    this.closing = true;
    this.wake?.();
    this.server.close();
    this.server.closeAllConnections();
  }

  private activeAt() {
    return Number(this.db.prepare('SELECT ts FROM activation WHERE owner=?').get(this.owner)?.ts ?? -Infinity);
  }

  async handle(scope: string, text: string, messageId: string | null): Promise<string | null> {
    if (scope !== JSON.stringify([this.owner, this.owner])) return null;
    const now = this.now();
    const match = /^大肥鱼(?:[，,：:\s。！!]*)([\s\S]*)$/u.exec(text);
    // Exact greetings only: ordinary notes such as 在公司开会 must stay notes.
    const phrase = text.trim().replace(/[。！？!?，,~～…．.]+$/u, '').trim();
    const greeting = /^(?:在|在吗|在嘛|在不在|还在吗|在不在呀|在吗呀|干啥呢|干嘛呢|在干嘛|在干什么|在忙吗|忙吗|你好|你好呀|嗨|嗨呀|哈喽|哈啰|早安|早上好|晚上好|hello|hi)$/iu.test(phrase);
    const active = now - this.activeAt() < 10 * minute;
    if (/^(?:退出聊天|结束聊天|关闭大肥鱼|退下吧|退下|滚|拜拜|撤吧|再见|回头聊|先不聊了|不聊了|下次聊|晚安|bye|bye bye)$/iu.test(phrase)) {
      this.db.exec('DELETE FROM activation; DELETE FROM queue');
      return '已回到记笔记模式，大肥鱼已暂停主动消息。';
    }
    if (!match && !greeting && !active) return null;
    if (now - this.lastPoll > 25_000) return '大肥鱼未连接，请在 Mac 上打开 DeepSeek Harness。这条消息未写入笔记。';
    const question = match ? match[1].trim() : text;
    if (question.length > 6000) return '消息太长，请拆成 6000 字以内再发。';
    if (question && !this.db.prepare('SELECT 1 FROM queue WHERE id=?').get(messageId || '')) {
      if (Number(this.db.prepare('SELECT COUNT(*) n FROM queue WHERE text IS NOT NULL').get()?.n) >= 32) {
        return '大肥鱼待处理的消息过多，请稍后重试。';
      }
      this.db.prepare('INSERT INTO queue VALUES (?,?,?)').run(messageId || randomUUID(), now, question);
    }
    this.db.prepare('INSERT OR REPLACE INTO activation VALUES (?,?)').run(this.owner, now);
    if (question) this.wake?.();
    return question ? '' : '大肥鱼来了。10 分钟不聊会自动恢复记笔记，发「退出聊天」可同时暂停主动消息。';
  }

  private pending() {
    return this.db.prepare('SELECT id,ts,text FROM queue WHERE text IS NOT NULL AND ts>? ORDER BY rowid LIMIT 1')
      .get(this.now() - 10 * minute);
  }

  private async poll(cursor: unknown) {
    this.lastPoll = this.now();
    if (typeof cursor === 'string' && cursor) this.db.prepare('UPDATE queue SET text=NULL WHERE id=?').run(cursor);
    this.db.prepare('DELETE FROM queue WHERE ts<?').run(this.now() - 1440 * minute);
    this.db.prepare('UPDATE queue SET text=NULL WHERE text IS NOT NULL AND ts<=?').run(this.now() - 10 * minute);
    if (!this.pending()) await new Promise<void>(resolve => {
      const timer = setTimeout(() => this.wake?.(), 10_000);
      this.wake = () => { clearTimeout(timer); this.wake = undefined; resolve(); };
    });
    const row = this.pending();
    if (!row) return { ret: 0, msgs: [] };
    return { ret: 0, get_updates_buf: row.id, msgs: [{
      message_id: row.id, from_user_id: peer, message_type: 1, create_time_ms: row.ts,
      context_token: 'wxbridge-local', item_list: [{ type: 1, text_item: { text: row.text } }],
    }] };
  }

  private async outbound(msg: any) {
    const item = msg?.item_list?.[0];
    const text = item?.text_item?.text;
    const id = msg?.client_id;
    if (msg?.to_user_id !== peer || msg.item_list?.length !== 1 || item?.type !== 1 ||
      typeof text !== 'string' || !text.trim() || text.length > 12000 ||
      typeof id !== 'string' || !id || id.length > 256 || this.now() - this.activeAt() >= 1440 * minute) {
      return { ret: -1 };
    }
    this.db.prepare('DELETE FROM deliveries WHERE ts<?').run(this.now() - 1440 * minute);
    if (!this.db.prepare('INSERT OR IGNORE INTO deliveries VALUES (?,?)').run(id, this.now()).changes) {
      return { ret: 0, message_id: id };
    }
    if (!await this.send(this.owner, text).catch(() => false)) {
      this.db.prepare('DELETE FROM deliveries WHERE id=?').run(id);
      return { ret: -1 };
    }
    return { ret: 0, message_id: id };
  }
}
