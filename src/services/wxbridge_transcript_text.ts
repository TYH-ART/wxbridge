export function transcriptParagraph(transcript: string): string {
  const parts = transcript.split(/\r?\n/u).map(line => line
    .replace(/^\s*\[\d{1,3}:\d{2}(?::\d{2})?(?:[.,]\d+)?\]\s*/u, '')
    .replace(/\s+/gu, ' ').trim()).filter(Boolean);
  let paragraph = parts[0] ?? '';
  for (const part of parts.slice(1)) {
    const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(paragraph.slice(-1) + part[0]);
    if (cjk && /[\p{L}\p{N}]$/u.test(paragraph) && /^[\p{L}\p{N}]/u.test(part)) paragraph += '，';
    paragraph += (cjk || /[，。！？；：、]$/u.test(paragraph) || /^[,.!?;:，。！？；：、]/u.test(part) ? '' : ' ') + part;
  }
  if (/[\p{L}\p{N}]$/u.test(paragraph)) {
    paragraph += /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(paragraph) ? '。' : '.';
  }
  return paragraph;
}
