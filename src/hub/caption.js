import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// Caption proyek skill: contents/<slug>/caption.txt (atau video/caption-fb.txt).
// make_caption.py menulis beberapa bagian "=== Judul ===": untuk Facebook yang dipakai hanya caption panjang.

const CANDIDATES = [['video', 'caption-fb.txt'], ['caption-fb.txt'], ['caption.txt'], ['video', 'caption.txt']];

/** Ambil teks caption untuk Facebook dari isi file caption. */
export function captionFrom(text) {
  const raw = String(text ?? '').replace(/\r\n/g, '\n').trim();
  if (!/^===\s*.+?\s*===\s*$/m.test(raw)) return raw;
  const sections = [];
  let cur = null;
  for (const line of raw.split('\n')) {
    const m = /^===\s*(.+?)\s*===\s*$/.exec(line);
    if (m) {
      cur = { title: m[1], lines: [] };
      sections.push(cur);
    } else if (cur) cur.lines.push(line);
  }
  const pick = sections.find((s) => /facebook|panjang|reels/i.test(s.title)) || sections[0];
  return pick ? pick.lines.join('\n').trim() : raw;
}

/** Caption proyek: { file (relatif dari root), text } atau null bila belum ada/kosong. */
export function findCaption(root, slug) {
  for (const parts of CANDIDATES) {
    const f = join(root, 'contents', slug, ...parts);
    if (!existsSync(f)) continue;
    const text = captionFrom(readFileSync(f, 'utf8')).slice(0, 5000);
    if (text) return { file: ['contents', slug, ...parts].join('/'), text };
  }
  return null;
}
