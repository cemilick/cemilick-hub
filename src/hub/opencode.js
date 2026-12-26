// Mesin opencode untuk Studio: `opencode run --format json` di folder FBPRO.
// opencode memuat .claude/skills sendiri; agen .claude/agents/*.md disalin ke .opencode/agents/ (format opencode).
import { execFile, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const OPENCODE_ID = 'opencode';

/** Nama tool opencode -> nama tool Claude Code (untuk ringkasan di chat). */
const TOOL_NAMES = {
  shell: 'Bash', bash: 'Bash', read: 'Read', write: 'Write', edit: 'Edit', multiedit: 'MultiEdit', patch: 'Edit',
  glob: 'Glob', grep: 'Grep', search: 'Grep', list: 'Glob', skill: 'Skill', task: 'Task', subagent: 'Task',
  webfetch: 'WebFetch', websearch: 'WebSearch', todowrite: 'TodoWrite', todoread: 'TodoWrite',
};

/** Tool opencode -> { name, input } dengan kunci input ala Claude Code. */
export function normalizeOpencodeTool(tool, input = {}) {
  const name = TOOL_NAMES[String(tool || '').toLowerCase()] || tool || 'tool';
  const i = { ...input };
  i.file_path ??= input.filePath ?? input.path;
  i.subagent_type ??= input.agent ?? input.subagent ?? input.subagentType;
  i.skill ??= input.name;
  return { name, input: i };
}

/** opencode bisa dijalankan? (dicek sekali saat Hub start) */
export function opencodeAvailable(bin = 'opencode') {
  try {
    const r = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 20_000, shell: process.platform === 'win32' });
    return r.status === 0 ? (r.stdout || '').trim() || 'ok' : null;
  } catch {
    return null;
  }
}

/** Daftar model dari `opencode models` (provider/model per baris). */
export function listOpencodeModels(bin = 'opencode') {
  return new Promise((done) => {
    execFile(bin, ['models'], { timeout: 90_000, maxBuffer: 4 * 1024 * 1024, shell: process.platform === 'win32' }, (err, stdout) => {
      if (err && !stdout) return done([]);
      done([...new Set(String(stdout).split(/\r?\n/).map((l) => l.trim()).filter((l) => MODEL_RE.test(l)))]);
    });
  });
}
export const MODEL_RE = /^[\w.-]+\/[\w.:@#/-]+$/;

/** Isi sesi opencode (mis. subagent yang berjalan di latar) lewat `opencode session export <id>`. */
export function exportOpencodeSession(bin, sessionId, cwd) {
  return new Promise((done) => {
    execFile(bin, ['session', 'export', sessionId], { cwd, timeout: 60_000, maxBuffer: 64 * 1024 * 1024, shell: process.platform === 'win32' }, (err, stdout) => {
      try {
        done(JSON.parse(stdout));
      } catch {
        done(null);
      }
    });
  });
}

/**
 * Langkah tool yang sudah selesai di sebuah sesi hasil export:
 * [{ id, tool, input, status, error, childSession }] + idle (sesi sedang menganggur).
 */
export function sessionSteps(exported) {
  const steps = [];
  const msgs = Array.isArray(exported?.messages) ? exported.messages : [];
  for (const m of msgs) {
    for (const c of Array.isArray(m.content) ? m.content : Array.isArray(m.parts) ? m.parts : []) {
      if (c?.type !== 'tool') continue;
      const st = c.state || {};
      if (st.status !== 'completed' && st.status !== 'error') continue;
      steps.push({
        id: c.id || c.callID,
        tool: c.name || c.tool,
        input: st.input || {},
        status: st.status,
        error: st.status === 'error' ? String(st.error || (st.content || []).map((x) => x.text || '').join(' ') || 'gagal') : null,
        childSession: st.metadata?.sessionID || st.metadata?.metadata?.sessionID || null,
      });
    }
  }
  return { steps, idle: msgs.at(-1)?.type === 'idle' };
}

function splitFrontmatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!m) return { fm: {}, body: text };
  const fm = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z_-]+):\s*(.*)$/.exec(line);
    if (kv) fm[kv[1]] = kv[2].replace(/^["']|["']$/g, '').trim();
  }
  return { fm, body: m[2] };
}

/**
 * Salin agen Claude (.claude/agents/*.md) ke .opencode/agents/ sebagai subagent opencode.
 * Frontmatter Claude (tools: Read, Edit / model: sonnet) tidak dikenal opencode, jadi hanya description + mode yang dibawa.
 * Hanya menulis bila isinya berubah. Mengembalikan daftar nama agen.
 */
export function syncOpencodeAgents(root) {
  const src = join(root, '.claude', 'agents');
  if (!existsSync(src)) return [];
  const dest = join(root, '.opencode', 'agents');
  mkdirSync(dest, { recursive: true });
  const names = [];
  for (const f of readdirSync(src)) {
    if (!f.endsWith('.md')) continue;
    const { fm, body } = splitFrontmatter(readFileSync(join(src, f), 'utf8'));
    const desc = (fm.description || f.replace(/\.md$/, '')).replace(/\s+/g, ' ');
    const out = `---\n# Dibuat otomatis oleh Render Hub dari .claude/agents/${f} - jangan diedit di sini.\ndescription: ${JSON.stringify(desc)}\nmode: subagent\n---\n\n${body.trim()}\n`;
    const target = join(dest, f);
    if (!existsSync(target) || readFileSync(target, 'utf8') !== out) writeFileSync(target, out);
    names.push(f.replace(/\.md$/, ''));
  }
  return names;
}

/** Argumen `opencode run`. Prompt dikirim lewat stdin. */
export function opencodeArgs({ model, session, title }) {
  return [
    'run',
    '--format', 'json',
    '--auto', // izin tool disetujui otomatis (yang dilarang di config tetap ditolak)
    '--standalone', // server pribadi per proses: ikut mati saat proses dihentikan
    ...(model ? ['--model', model] : []),
    ...(session ? ['--session', session] : ['--title', title || 'Studio']),
  ];
}

/** Config tambahan (OPENCODE_CONFIG_CONTENT): aturan Studio sebagai instructions, dialog pertanyaan dimatikan. */
export function opencodeConfig(rulesFile) {
  return JSON.stringify({
    instructions: [rulesFile.replace(/\\/g, '/')],
    permission: { question: 'deny' },
  });
}
