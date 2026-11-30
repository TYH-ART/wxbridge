import { chmodSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ChatMessage } from './wxbridge_model_settings.js';

type Turn = { id: number; question: string; answer: string };
type Digest = { through: number; summary: string };

export class WxBridgeChatMemory {
  private readonly db: DatabaseSync;

  constructor(filename = ':memory:') {
    if (filename !== ':memory:') mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(filename);
    if (filename !== ':memory:') chmodSync(filename, 0o600);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS turns (
        id INTEGER PRIMARY KEY, scope TEXT NOT NULL, message TEXT, question TEXT NOT NULL, answer TEXT NOT NULL,
        UNIQUE(scope, message)
      );
      CREATE INDEX IF NOT EXISTS turns_scope ON turns(scope, id);
      CREATE TABLE IF NOT EXISTS digests (scope TEXT PRIMARY KEY, through INTEGER NOT NULL, summary TEXT NOT NULL);
    `);
  }

  close() { this.db.close(); }

  previous(scope: string, message: string | null) {
    return this.db.prepare('SELECT answer FROM turns WHERE scope = ? AND message = ?').get(scope, message)?.answer as string | undefined;
  }

  record(scope: string, message: string | null, question: string, answer: string) {
    this.db.prepare('INSERT INTO turns(scope, message, question, answer) VALUES (?, ?, ?, ?)')
      .run(scope, message, question, answer);
  }

  digest(scope: string): Digest {
    return this.db.prepare('SELECT through, summary FROM digests WHERE scope = ?').get(scope) as Digest
      ?? { through: 0, summary: '' };
  }

  pendingDigest(scope: string, through: number) {
    // Keep the six newest exchanges verbatim. Summarize older ones in batches.
    const rows = this.db.prepare(`SELECT id, question, answer FROM turns WHERE scope = ? AND id > ?
      ORDER BY id LIMIT 14`).all(scope, through) as Turn[];
    return rows.length === 14 ? rows.slice(0, 8) : [];
  }

  saveDigest(scope: string, through: number, summary: string) {
    this.db.prepare('INSERT OR REPLACE INTO digests(scope, through, summary) VALUES (?, ?, ?)').run(scope, through, summary);
  }

  context(scope: string, query: string): ChatMessage[] {
    const recent = this.db.prepare('SELECT id, question, answer FROM turns WHERE scope = ? ORDER BY id DESC LIMIT 6')
      .all(scope) as Turn[];
    const words = [...new Intl.Segmenter('zh', { granularity: 'word' }).segment(query)]
      .filter(token => token.isWordLike && token.segment.length >= 2).map(token => token.segment.toLowerCase());
    const terms = [...new Set(words)].slice(0, 16);
    const messages: ChatMessage[] = [];
    if (terms.length && recent.length === 6) {
      const score = terms.map(() => '(instr(lower(question || answer), ?) > 0)').join(' + ');
      const older = this.db.prepare(`SELECT id, question, answer, (${score}) AS score FROM turns
        WHERE scope = ? AND id < ? AND score > 0 ORDER BY score DESC, id DESC LIMIT 2`)
        .all(...terms, scope, recent.at(-1).id) as Turn[];
      for (const turn of older.sort((a, b) => a.id - b.id)) {
        messages.push({ role: 'user', content: turn.question.slice(0, 700) }, { role: 'assistant', content: turn.answer.slice(0, 500) });
      }
    }
    let budget = 9000;
    const tail: ChatMessage[] = [];
    for (const turn of recent) {
      if (budget < 200) break;
      const question = turn.question.slice(0, Math.min(3000, Math.floor(budget * 0.65)));
      const answer = turn.answer.slice(0, Math.min(2000, budget - question.length));
      tail.unshift({ role: 'user', content: question }, { role: 'assistant', content: answer });
      budget -= question.length + answer.length;
    }
    return [...messages, ...tail];
  }
}
