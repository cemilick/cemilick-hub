import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';

// Proxy penerjemah tool untuk gateway yang tidak mendukung tool use native (mis. claudespro).
//
//   Claude Code (eksekutor) --tools native--> proxy --teks <function_calls>--> gateway (otak)
//   Claude Code <--tool_use native-- proxy <--teks <invoke ...>-- gateway
//
// - Definisi tool ditulis ke system prompt; field "tools" tidak dikirim ke gateway.
// - Riwayat tool_use/tool_result diubah menjadi teks <function_calls>/<function_results>.
// - Jawaban gateway diurai: blok <invoke> menjadi tool_use asli, teks SETELAH blok terakhir dibuang
//   (model kadang mengarang "Output: ..." sendiri). Claude Code yang benar-benar menjalankan tool.
// - Bila gateway ternyata mengembalikan tool_use native, itu diteruskan apa adanya.

const TOOL_PROMPT = (tools) => `In this environment you have access to a set of tools you can use to answer the user's question.
You can invoke functions by writing a "<function_calls>" block like the following as part of your reply:
<function_calls>
<invoke name="$FUNCTION_NAME">
<parameter name="$PARAMETER_NAME">$PARAMETER_VALUE</parameter>
...
</invoke>
<invoke name="$FUNCTION_NAME2">
...
</invoke>
</function_calls>

String and scalar parameters should be specified as is, while lists and objects should use JSON format.

Here are the functions available in JSONSchema format:
<functions>
${tools.map((t) => `<function>${JSON.stringify({ description: t.description || '', name: t.name, parameters: t.input_schema || {} })}</function>`).join('\n')}
</functions>

IMPORTANT tool rules:
- To use a tool you MUST write a <function_calls> block exactly in the format above. Describing a command in prose or in a markdown code block does NOT run it.
- After </function_calls> STOP your reply immediately. The system runs the tools and sends the results back in <function_results>. Never write, guess or simulate tool results yourself.
- Only claim a file exists or a command succeeded after you have seen it in <function_results>.`;

const esc = (v) => (typeof v === 'string' ? v : JSON.stringify(v));

function toolCallsText(blocks) {
  return `<function_calls>\n${blocks.map((b) => `<invoke name="${b.name}">\n${Object.entries(b.input || {})
    .map(([k, v]) => `<parameter name="${k}">${esc(v)}</parameter>`).join('\n')}\n</invoke>`).join('\n')}\n</function_calls>`;
}

function resultText(block, name) {
  const parts = Array.isArray(block.content) ? block.content : [{ type: 'text', text: String(block.content ?? '') }];
  const text = parts.filter((p) => p.type === 'text').map((p) => p.text).join('\n');
  const images = parts.filter((p) => p.type === 'image');
  const body = block.is_error ? `<error>${text}</error>` : `<output>${text}</output>`;
  return { text: `<result>\n<name>${name || 'tool'}</name>\n${body}\n</result>`, images };
}

const clean = (b) => {
  const { cache_control, citations, ...rest } = b; // eslint-disable-line no-unused-vars
  return rest;
};

/** Ubah pesan Claude Code (tool native) menjadi pesan teks untuk gateway. */
export function toTextMessages(messages) {
  const names = new Map(); // tool_use_id -> nama tool
  const out = [];
  for (const m of messages) {
    if (typeof m.content === 'string') {
      out.push({ role: m.role, content: m.content });
      continue;
    }
    const content = [];
    const uses = [];
    const results = [];
    const resultImages = [];
    const flushUses = () => {
      if (uses.length) content.push({ type: 'text', text: toolCallsText(uses.splice(0)) });
    };
    for (const b of m.content || []) {
      if (b.type === 'tool_use') {
        names.set(b.id, b.name);
        uses.push(b);
      } else if (b.type === 'tool_result') {
        const r = resultText(b, names.get(b.tool_use_id));
        results.push(r.text);
        resultImages.push(...r.images.map(clean));
      } else if (b.type === 'text') {
        flushUses();
        if (b.text) content.push({ type: 'text', text: b.text });
      } else if (b.type === 'image' || b.type === 'document') {
        flushUses();
        content.push(clean(b));
      }
      // thinking/redacted_thinking/server tool: tidak dikirim
    }
    flushUses();
    if (results.length) content.unshift({ type: 'text', text: `<function_results>\n${results.join('\n')}\n</function_results>` }, ...resultImages);
    if (!content.length) content.push({ type: 'text', text: '(kosong)' });
    out.push({ role: m.role, content });
  }
  // gateway butuh peran bergantian; gabungkan pesan berurutan dengan peran sama
  const merged = [];
  for (const m of out) {
    const last = merged.at(-1);
    const arr = (c) => (typeof c === 'string' ? [{ type: 'text', text: c }] : c);
    if (last && last.role === m.role) last.content = [...arr(last.content), ...arr(m.content)];
    else merged.push({ ...m });
  }
  return merged;
}

function coerce(raw, schema) {
  const type = schema?.type;
  const v = raw.replace(/^\n/, '').replace(/\n$/, '');
  if (type === 'string') return v;
  if (type === 'number' || type === 'integer') return Number.isFinite(Number(v)) ? Number(v) : v;
  if (type === 'boolean') return /^true$/i.test(v.trim());
  if (type === 'array' || type === 'object') {
    try { return JSON.parse(v); } catch { return v; }
  }
  if (/^[[{]/.test(v.trim())) {
    try { return JSON.parse(v); } catch { /* biarkan string */ }
  }
  return v;
}

const INVOKE_RE = /<(?:antml:|｜DSML｜\s*)?invoke\s+name="([^"]+)"[^>]*>([\s\S]*?)<\/(?:antml:|｜DSML｜\s*)?invoke>/gu;
const PARAM_RE = /<(?:antml:|｜DSML｜\s*)?parameter\s+name="([^"]+)"[^>]*>([\s\S]*?)<\/(?:antml:|｜DSML｜\s*)?parameter>/gu;
const CALLS_OPEN_RE = /<(?:antml:|｜DSML｜\s*)?(?:function_)?calls>|<(?:antml:|｜DSML｜\s*)?invoke\s+name="/u;

/**
 * Urai teks jawaban gateway -> blok content Anthropic. tools: definisi tool dari request (untuk tipe parameter).
 * Return { content, stopReason }.
 */
export function parseToolText(text, tools = []) {
  const schemas = new Map(tools.map((t) => [t.name, t.input_schema?.properties || {}]));
  const open = text.search(CALLS_OPEN_RE);
  if (open < 0) return { content: text.trim() ? [{ type: 'text', text }] : [], stopReason: 'end_turn' };
  const before = text.slice(0, open).replace(/```[a-z]*\s*$/i, '').trimEnd();
  const content = before ? [{ type: 'text', text: before }] : [];
  // stop sequence </function_calls> bisa memotong penutup; tambahkan bila invoke terakhir belum ditutup
  let body = text.slice(open);
  if (/<(?:antml:|｜DSML｜\s*)?invoke\s+name="[^"]+"[^>]*>(?![\s\S]*<\/(?:antml:|｜DSML｜\s*)?invoke>)/u.test(body)) body += '</invoke>';
  // parameter terakhir terpotong (stop sequence/max token): tutup juga
  if (/<(?:antml:|｜DSML｜\s*)?parameter\s+name="[^"]+"[^>]*>(?:(?!<\/(?:antml:|｜DSML｜\s*)?parameter>)[\s\S])*<\/(?:antml:|｜DSML｜\s*)??invoke>$/u.test(body)) body = body.replace(/<\/(?:antml:|｜DSML｜\s*)??invoke>$/u, '</parameter></invoke>');
  for (const m of body.matchAll(INVOKE_RE)) {
    const props = schemas.get(m[1]) || {};
    const input = {};
    for (const p of m[2].matchAll(PARAM_RE)) input[p[1]] = coerce(p[2], props[p[1]]);
    content.push({ type: 'tool_use', id: `toolu_${randomBytes(12).toString('hex')}`, name: m[1], input });
  }
  // <function_calls> berisi <parameter> tanpa <invoke name="..."> (model lupa tag pembuka):
  // tebak tool dari nama parameternya, mis. command -> Bash, file_path+content -> Write
  if (!content.some((c) => c.type === 'tool_use')) {
    const params = [...body.matchAll(PARAM_RE)];
    const name = params.length ? guessTool(params.map((p) => p[1]), tools) : null;
    if (name) {
      const props = schemas.get(name) || {};
      const input = {};
      for (const p of params) input[p[1]] = coerce(p[2], props[p[1]]);
      content.push({ type: 'tool_use', id: `toolu_${randomBytes(12).toString('hex')}`, name, input });
    }
  }
  const hasTool = content.some((c) => c.type === 'tool_use');
  if (!hasTool && !content.length) content.push({ type: 'text', text });
  return { content, stopReason: hasTool ? 'tool_use' : 'end_turn' };
}

/** Tool yang schema-nya memuat semua nama parameter; null bila tidak ada / ambigu. */
export function guessTool(names, tools) {
  const want = [...new Set(names)];
  const fit = tools.filter((t) => {
    const props = t.input_schema?.properties || {};
    const req = t.input_schema?.required || [];
    return want.every((n) => n in props) && req.every((r) => want.includes(r));
  });
  if (fit.length === 1) return fit[0].name;
  // ambigu: pilih yang parameternya paling pas (sedikit properti tambahan); Bash untuk "command"
  if (fit.some((t) => t.name === 'Bash') && want.includes('command')) return 'Bash';
  return null;
}

const SHELL_FENCE_RE = /```(?:bash|sh|shell|zsh|console|powershell|ps1|cmd)?\s*\n[\s\S]*?```/i;
/** Model menulis perintah sebagai blok kode, bukan <function_calls>: minta ulang sekali. */
// "Saya baca skill dan cek kondisi file dulu." lalu berhenti: mengumumkan tindakan tanpa memanggil tool
const INTENT_RE = new RegExp([
  String.raw`\b(?:saya|aku|kita)\s+(?:akan\s+|mau\s+|perlu\s+|coba\s+)?(?:baca|membaca|cek|mengecek|periksa|memeriksa|lihat|melihat|jalankan|menjalankan|buat|membuat|tulis|menulis|mulai|memulai|muat|memuat|siapkan|menyiapkan|render|build|impor|import|perbaiki|memperbaiki|ubah|mengubah|cari|mencari|panggil|memanggil|eksekusi)\b`,
  String.raw`\b(?:mulai|pertama|berikut(?:nya)?)\s*(?:,|:)?\s*(?:saya|aku|kita)\b`,
  String.raw`\bdulu\s*[.!:…]*\s*$`,
  // kalimat terakhir berupa perintah ke diri sendiri: "Cek dulu syaratnya.", "Cari skrip pemeriksa ..."
  String.raw`(?:^|[.!:]\s+)(?:cek|cari|baca|lihat|periksa|jalankan|buka|coba|pastikan|verifikasi|uji|tes|bandingkan|telusuri)\b[^.?!]*[.!…]?\s*$`,
  String.raw`\b(?:let me|i'll|i will|let's|first,? i|now i(?:'ll| will)|i'm going to)\b`,
  // "Kujalankan build ...", "Kubaca dulu ..."
  String.raw`\bku(?:jalankan|baca|cek|periksa|lihat|tulis|buat|perbaiki|ubah|cari|render|uji|coba|impor|siapkan|lanjutkan)\b`,
  // "Sekarang cek placeholder ...", "Selanjutnya tulis shots.js ..."
  String.raw`\b(?:sekarang|selanjutnya|berikutnya|lalu|kemudian|langsung|lanjut)\s*,?\s+(?:aku\s+|saya\s+|kita\s+)?(?:ku)?(?:cek|mengecek|cari|baca|membaca|lihat|periksa|jalankan|menjalankan|buka|tulis|menulis|buat|membuat|render|merender|uji|menguji|tes|perbaiki|ubah|impor|build|siapkan|lanjut(?:kan)?)\b`,
].join('|'), 'i');

// kalimat untuk user ("Cek hasilnya ya", "silakan rekam ...") bukan niat model
const TO_USER_RE = /\b(?:kamu|anda|silakan|silahkan|tolong|ya|balas|kirim|rekam|unggah|upload)\b|mu\b/i;
// tanda laporan selesai / menunggu user: bukan langkah yang terputus
const DONE_RE = /\b(?:selesai semua|sudah selesai|siap (?:di)?publish|siap dirender final|menunggu (?:audio|persetujuan|balasan|keputusan)|done|finished)\b|✅/i;

/**
 * 'code' = perintah ditulis sebagai blok kode; 'intent' = mengumumkan tindakan tanpa tool call;
 * 'stalled' = di tengah tugas (pesan terakhir hasil tool) tetapi membalas pendek tanpa tool & tanpa menyapa user;
 * null = jawaban biasa.
 */
export function needsToolRetry(text, tools, { midTask = false } = {}) {
  if (!tools.length) return null;
  // format tool call rusak (tak bisa diurai sama sekali): minta tulis ulang
  if (CALLS_OPEN_RE.test(text)) return parseToolText(text, tools).stopReason === 'tool_use' ? null : 'broken';
  if (SHELL_FENCE_RE.test(text)) return 'code';
  // hanya jawaban pendek (bukan laporan panjang / pertanyaan ke user)
  const t = text.trim();
  // balasan kosong (gateway memotong / model diam): tidak ada yang bisa ditampilkan atau dijalankan
  if (!t) return 'empty';
  if (t.length > 600 || /\?\s*$/.test(t)) return null;
  const lastPara = t.split(/\n\s*\n/).at(-1);
  const lastSentence = lastPara.split(/(?<=[.!…])\s+/).at(-1);
  if (TO_USER_RE.test(lastSentence)) return null;
  if (INTENT_RE.test(lastPara)) return 'intent';
  // sedang di tengah rangkaian tool: balasan pendek tanpa tool hampir selalu langkah yang terputus
  if (midTask && t.length <= 400 && !DONE_RE.test(t)) return 'stalled';
  return null;
}

/** Pesan terakhir dari Claude Code berisi tool_result = model sedang di tengah tugas. */
export function isMidTask(messages) {
  const last = messages?.at(-1);
  return last?.role === 'user' && Array.isArray(last.content) && last.content.some((c) => c?.type === 'tool_result');
}
export const RETRY_PROMPT = 'Perintah di atas TIDAK dijalankan karena ditulis sebagai blok kode markdown. Jangan menulis hasilnya sendiri. Tulis ulang sekarang HANYA sebagai blok <function_calls> dengan <invoke name="Bash"> (atau tool lain yang sesuai), lalu berhenti.';
export const EMPTY_PROMPT = 'Balasanmu barusan kosong. Kerjakan permintaan terakhir user sekarang: bila perlu membaca/menjalankan sesuatu tulis blok <function_calls>, bila tidak tulis jawabanmu.';
export const BROKEN_PROMPT = 'Tool call di atas TIDAK dijalankan karena formatnya rusak: setiap pemanggilan wajib berbentuk <invoke name="NamaTool"> ... </invoke> di dalam <function_calls>, dengan <parameter name="..."> di dalamnya. Tulis ulang sekarang dengan format yang benar, lalu berhenti.';
export const STALLED_PROMPT = 'Kamu berhenti di tengah tugas tanpa memanggil tool, jadi tidak ada yang berjalan. Bila masih ada langkah, LANJUTKAN sekarang dengan blok <function_calls> (tanpa mengulang pengumuman). Bila tugas memang sudah selesai atau kamu perlu jawaban user, tulis laporan/pertanyaan akhirnya dengan jelas.';
export const INTENT_PROMPT = 'Kamu menulis akan melakukan sesuatu, tetapi TIDAK memanggil tool apa pun, jadi tidak ada yang dijalankan. Lakukan sekarang: tulis blok <function_calls> untuk langkah tersebut (mis. Read/Glob/Bash/Skill), lalu berhenti dan tunggu <function_results>. Jangan mengulang pengumuman.';

/** System prompt dibungkus agar terbaca sebagai instruksi operator, bukan bagian permintaan user. */
// Bentuk netral: tanpa tag "system" dan tanpa kalimat "abaikan persona" (disaring/ditolak sebagian gateway).
export function systemAsUser(system) {
  return `Panduan kerja untuk seluruh percakapan ini (ikuti di setiap balasan):
- Kamu bekerja sebagai agen: kerjakan tugas dengan memanggil tool sampai benar-benar selesai; jangan berhenti hanya untuk mengumumkan rencana.

${system}

---
`;
}

/** Gabungkan blok teks jadi satu string (sebagian gateway hanya membaca satu blok). Blok non-teks (gambar) dipertahankan. */
function flatten(content) {
  if (typeof content === 'string') return content;
  if (content.every((b) => b.type === 'text')) return content.map((b) => b.text).join('\n\n');
  return content;
}

/** Bangun body request ke gateway dari request Claude Code. */
/** Pengingat singkat format tool; ditempel di pesan user terakhir karena sebagian gateway mengabaikan/memotong system prompt. */
export function toolReminder(tools) {
  const sig = tools.map((t) => {
    const props = Object.keys(t.input_schema?.properties || {});
    const req = new Set(t.input_schema?.required || []);
    return `${t.name}(${props.map((k) => (req.has(k) ? k : `${k}?`)).join(', ')})`;
  }).join('; ');
  return `<system-reminder>
Tools available: ${sig}
To run a tool you MUST write exactly:
<function_calls>
<invoke name="Bash">
<parameter name="command">ls -la</parameter>
<parameter name="description">List files</parameter>
</invoke>
</function_calls>
A command inside a markdown code block (\`\`\`bash ...\`\`\`) is NOT executed. After </function_calls> stop and wait for <function_results>. Never invent tool output.
</system-reminder>`;
}

export function upstreamBody(req) {
  const tools = Array.isArray(req.tools) ? req.tools.filter((t) => t.name && t.input_schema) : [];
  const sys = typeof req.system === 'string' ? req.system : (req.system || []).map((b) => b.text || '').join('\n\n');
  const system = tools.length ? `${sys}\n\n${TOOL_PROMPT(tools)}` : sys;
  const messages = toTextMessages(req.messages || []);
  // gateway seperti claudespro MEMBUANG field system (diganti persona miliknya), padahal pesan user dipatuhi:
  // salin system prompt Claude Code (cara kerja agen, aturan tool, aturan Studio, daftar skill) ke pesan user pertama
  const first = messages.find((m) => m.role === 'user');
  if (system.trim() && first) {
    const arr = typeof first.content === 'string' ? [{ type: 'text', text: first.content }] : first.content;
    first.content = flatten([{ type: 'text', text: systemAsUser(system) }, ...arr]);
  }
  const last = messages.at(-1);
  if (tools.length && last?.role === 'user') {
    const arr = typeof last.content === 'string' ? [{ type: 'text', text: last.content }] : last.content;
    last.content = flatten([...arr, { type: 'text', text: toolReminder(tools) }]);
  }
  const body = {
    model: req.model,
    max_tokens: req.max_tokens || 8192,
    stream: true,
    system,
    messages,
  };
  if (typeof req.temperature === 'number') body.temperature = req.temperature;
  const stops = [...(req.stop_sequences || []), ...(tools.length ? ['</function_calls>'] : [])];
  if (stops.length) body.stop_sequences = stops;
  return { body, tools };
}

/** Baca stream SSE gateway -> { text, nativeBlocks, usage, stopReason, model }. */
async function readUpstream(res) {
  const type = res.headers.get('content-type') || '';
  if (!type.includes('text/event-stream')) {
    const j = await res.json();
    const text = (j.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('');
    const nativeBlocks = (j.content || []).filter((c) => c.type === 'tool_use');
    return { text, nativeBlocks, usage: j.usage || {}, stopReason: j.stop_reason, model: j.model };
  }
  const decoder = new TextDecoder();
  let buf = '';
  let text = '';
  const usage = {};
  let stopReason = null;
  let model = null;
  const native = new Map(); // index -> { block, json }
  const reader = res.body.getReader();
  for (; ;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      let e;
      try { e = JSON.parse(line.slice(5).trim()); } catch { continue; }
      if (e.type === 'message_start') {
        Object.assign(usage, e.message?.usage || {});
        model = e.message?.model || model;
      } else if (e.type === 'content_block_start' && e.content_block?.type === 'tool_use') {
        native.set(e.index, { block: { ...e.content_block, input: {} }, json: '' });
      } else if (e.type === 'content_block_delta') {
        if (e.delta?.type === 'text_delta') text += e.delta.text;
        else if (e.delta?.type === 'input_json_delta' && native.has(e.index)) native.get(e.index).json += e.delta.partial_json || '';
      } else if (e.type === 'message_delta') {
        Object.assign(usage, e.usage || {});
        stopReason = e.delta?.stop_reason || stopReason;
      } else if (e.type === 'error') {
        const err = new Error(e.error?.message || 'error dari gateway');
        err.upstream = e;
        throw err;
      }
    }
  }
  const nativeBlocks = [...native.values()].map(({ block, json }) => {
    try { return { ...block, input: json ? JSON.parse(json) : {} }; } catch { return { ...block, input: {} }; }
  });
  return { text, nativeBlocks, usage, stopReason, model };
}

function sse(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

/**
 * Jalankan proxy di 127.0.0.1 (port acak). Return { ready: Promise<url>, url(), token, close() }.
 * Claude Code memakai ANTHROPIC_BASE_URL=url dan ANTHROPIC_API_KEY=token; kunci gateway asli tetap di proxy.
 */
export function startToolProxy({ baseUrl, apiKey, log = () => { }, fetchImpl = fetch }) {
  const token = `local-${randomBytes(18).toString('hex')}`;
  const upstream = baseUrl.replace(/\/+$/, '');
  const authed = (req) => req.headers['x-api-key'] === token || req.headers.authorization === `Bearer ${token}`;

  const server = createServer(async (req, res) => {
    try {
      if (!authed(req)) {
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'token proxy salah' } }));
      }
      const url = new URL(req.url, 'http://x');
      let raw = '';
      for await (const c of req) raw += c;

      if (req.method === 'POST' && url.pathname === '/v1/messages/count_tokens') {
        // perkiraan lokal (gateway tidak wajib mendukung endpoint ini)
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ input_tokens: Math.ceil(raw.length / 3.5) }));
      }
      if (req.method !== 'POST' || url.pathname !== '/v1/messages') {
        const r = await fetchImpl(`${upstream}${url.pathname}${url.search}`, {
          method: req.method, headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
          body: req.method === 'GET' || req.method === 'HEAD' ? undefined : raw,
        });
        res.writeHead(r.status, { 'content-type': r.headers.get('content-type') || 'application/json' });
        return res.end(Buffer.from(await r.arrayBuffer()));
      }

      const reqBody = JSON.parse(raw || '{}');
      const { body, tools } = upstreamBody(reqBody);
      const wantStream = Boolean(reqBody.stream);
      const msgId = `msg_${randomBytes(12).toString('hex')}`;
      let ping = null;
      if (wantStream) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
        sse(res, 'message_start', {
          type: 'message_start',
          message: { id: msgId, type: 'message', role: 'assistant', model: reqBody.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } },
        });
        ping = setInterval(() => sse(res, 'ping', { type: 'ping' }), 10_000); // jaga koneksi selama menunggu gateway
      }
      const t0 = Date.now();
      const call = async (b) => {
        const r = await fetchImpl(`${upstream}/v1/messages`, {
          method: 'POST',
          headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json', accept: 'text/event-stream' },
          body: JSON.stringify(b),
        });
        if (!r.ok) {
          const detail = await r.text();
          const err = new Error(`gateway HTTP ${r.status}: ${detail.slice(0, 500)}`);
          err.status = r.status;
          err.body = detail;
          throw err;
        }
        return readUpstream(r);
      };
      let up;
      try {
        up = await call(body);
        const midTask = isMidTask(reqBody.messages);
        let why = up.nativeBlocks.length ? null : needsToolRetry(up.text, tools, { midTask });
        // sampai 2 kali: model lambat "menyerah" di tengah rangkaian langkah
        for (let attempt = 1; why && attempt <= 2; attempt++) {
          log({
            code: 'model menulis perintah sebagai blok kode; minta ulang dalam format <function_calls>',
            intent: 'model mengumumkan tindakan tanpa memanggil tool; minta ulang dalam format <function_calls>',
            stalled: 'model berhenti di tengah tugas tanpa memanggil tool; minta lanjut',
            broken: 'format <function_calls> rusak (tanpa <invoke name>); minta tulis ulang',
            empty: 'balasan gateway kosong; minta ulang',
          }[why] + ` (percobaan ${attempt})`);
          const prompt = { code: RETRY_PROMPT, intent: INTENT_PROMPT, stalled: STALLED_PROMPT, broken: BROKEN_PROMPT, empty: EMPTY_PROMPT }[why];
          const retry = await call({
            ...body,
            messages: [...body.messages, { role: 'assistant', content: up.text.trim() || '(kosong)' }, { role: 'user', content: `${prompt}\n\n${toolReminder(tools)}` }],
          });
          const usage = {
            input_tokens: (up.usage.input_tokens || 0) + (retry.usage.input_tokens || 0),
            output_tokens: (up.usage.output_tokens || 0) + (retry.usage.output_tokens || 0),
          };
          if (retry.nativeBlocks.length || parseToolText(retry.text, tools).stopReason === 'tool_use') {
            // pertahankan pengumuman awal sebagai teks pembuka bila jawaban ulang langsung tool call
            if ((why === 'intent' || why === 'stalled') && !retry.nativeBlocks.length && !retry.text.slice(0, retry.text.search(CALLS_OPEN_RE)).trim()) {
              retry.text = `${up.text.trim()}\n${retry.text}`;
            }
            retry.usage = usage;
            up = retry;
            break;
          }
          if ((why === 'stalled' || why === 'empty') && retry.text.trim()) {
            // pakai jawaban terbaru; bila itu laporan akhir/pertanyaan ke user, why menjadi null dan berhenti
            retry.usage = usage;
            up = retry;
          }
          why = needsToolRetry(up.text, tools, { midTask });
          if (why && attempt === 2) log('ulangan juga tanpa <function_calls>; jawaban teks diteruskan');
        }
      } catch (err) {
        clearInterval(ping);
        log(`gagal: ${err.message}`);
        const status = err.status && err.status >= 400 ? err.status : 502;
        const payload = { type: 'error', error: { type: status === 429 ? 'rate_limit_error' : 'api_error', message: err.message } };
        if (wantStream) {
          sse(res, 'error', payload);
          return res.end();
        }
        res.writeHead(status, { 'content-type': 'application/json' });
        return res.end(JSON.stringify(payload));
      }
      clearInterval(ping);

      const parsed = up.nativeBlocks.length
        ? { content: [...(up.text ? [{ type: 'text', text: up.text }] : []), ...up.nativeBlocks], stopReason: 'tool_use' }
        : parseToolText(up.text, tools);
      const stopReason = parsed.stopReason === 'tool_use' ? 'tool_use' : (up.stopReason === 'max_tokens' ? 'max_tokens' : 'end_turn');
      const usage = { input_tokens: up.usage.input_tokens || 0, output_tokens: up.usage.output_tokens || 0 };
      const toolNames = parsed.content.filter((c) => c.type === 'tool_use').map((c) => c.name);
      log(`${reqBody.model} ${((Date.now() - t0) / 1000).toFixed(1)} dtk${toolNames.length ? ` -> tool: ${toolNames.join(', ')}` : ''}`);

      if (!wantStream) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ id: msgId, type: 'message', role: 'assistant', model: reqBody.model, content: parsed.content, stop_reason: stopReason, stop_sequence: null, usage }));
      }
      parsed.content.forEach((block, index) => {
        if (block.type === 'text') {
          sse(res, 'content_block_start', { type: 'content_block_start', index, content_block: { type: 'text', text: '' } });
          sse(res, 'content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text: block.text } });
        } else {
          sse(res, 'content_block_start', { type: 'content_block_start', index, content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} } });
          sse(res, 'content_block_delta', { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } });
        }
        sse(res, 'content_block_stop', { type: 'content_block_stop', index });
      });
      sse(res, 'message_delta', { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage });
      sse(res, 'message_stop', { type: 'message_stop' });
      res.end();
    } catch (err) {
      log(`error proxy: ${err.message}`);
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: err.message } }));
    }
  });
  server.requestTimeout = 0;
  let url = null;
  const ready = new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.unref(); // jangan menahan proses tetap hidup
      url = `http://127.0.0.1:${server.address().port}`;
      resolve(url);
    });
  });
  return { ready, url: () => url, token, close: () => new Promise((r) => server.close(() => r())) };
}
