// Diagnosa gateway Studio: apakah gateway (STUDIO_BASE_URL) mendukung tool use, sehingga Claude Code
// bisa menjalankan perintah/membuat file seperti di akun langganan.
//   npm run studio:check            -> cek API + Claude Code (dengan dan tanpa header beta)
//   npm run studio:check -- --api   -> hanya cek API (lebih cepat, tanpa Claude Code)
//   npm run studio:check -- --list  -> daftar model yang tersedia di gateway
//   npm run studio:check -- --try claude-opus-4-8,claude-sonnet-5   -> bandingkan beberapa model (cepat)
//   npm run studio:check -- --try all                               -> bandingkan semua model gateway
//   npm run studio:check -- --model claude-opus-4-8                 -> cek lengkap dengan model lain (tanpa ubah .env)
// API key TIDAK pernah dicetak.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from '../src/config.js';
import { CLAUDE_BIN, ensureWorkspaceTrusted } from '../src/hub/claudeAgent.js';
import { gatewayEnv } from '../src/hub/studio.js';
import { parseToolText, startToolProxy, upstreamBody } from '../src/hub/toolProxy.js';

const gw = config.studio.gateway;
const argVal = (name) => {
  const i = process.argv.indexOf(name);
  return i > 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : '';
};
const model = argVal('--model') || config.studio.model;
// `npm run studio:check --try x` (tanpa "--") membuat npm memakan opsinya: beri tahu, jangan diam-diam cek model default
{
  const eaten = ['try', 'model', 'list', 'api'].filter((k) => process.env[`npm_config_${k}`] !== undefined);
  const flagVals = new Set(['--try', '--model'].map(argVal).filter(Boolean));
  const stray = process.argv.slice(2).filter((a) => !a.startsWith('--') && !flagVals.has(a));
  if (eaten.length || stray.length) {
    console.log(`Opsi tidak terbaca${eaten.length ? ` (--${eaten.join(', --')} diambil npm)` : ''}${stray.length ? `; argumen lepas: ${stray.join(' ')}` : ''}.`);
    console.log('Pakai "--" setelah nama skrip dan kutip ID yang berisi spasi, mis.:');
    console.log('  npm run studio:check -- --try "🚀 CLAUDE SONNET 5.5,claude-opus-4-8"');
    console.log('  npm run studio:check -- --model "claude-opus-4-8"');
    process.exit(2);
  }
}
const ok = (t) => console.log(`  ✅ ${t}`);
const bad = (t) => console.log(`  ❌ ${t}`);
const info = (t) => console.log(`  · ${t}`);
let failures = 0;
const TIMEOUT_MS = Number(process.env.CHECK_TIMEOUT_MS) || 90_000;
const step = (t) => console.log(`  … ${t}`);
/** Cetak "masih menunggu" tiap 10 dtk selama promise berjalan (agar jelas skrip tidak macet). */
async function waiting(promise) {
  const t0 = Date.now();
  const iv = setInterval(() => console.log(`    masih menunggu gateway… ${Math.round((Date.now() - t0) / 1000)} dtk (batas ${TIMEOUT_MS / 1000})`), 10_000);
  try { return await promise; } finally { clearInterval(iv); }
}
const timeoutMsg = (err) => (err.name === 'TimeoutError' || err.name === 'AbortError'
  ? `tidak ada jawaban dalam ${TIMEOUT_MS / 1000} detik (gateway menggantung)` : err.message);
const fail = (t) => { failures += 1; bad(t); };
// mode xml (default): tool use native gateway boleh gagal, karena proxy yang menerjemahkan
const XML = gw.tools !== 'native';
const nfail = XML ? (t) => console.log(`  ⚠️ ${t} (wajar di mode xml: proxy yang menerjemahkan)`) : fail;

if (!gw.baseUrl || !gw.apiKey) {
  console.log('STUDIO_BASE_URL / STUDIO_API_KEY belum diisi: Studio memakai akun langganan, tidak ada gateway untuk dicek.');
  process.exit(1);
}
const host = (() => { try { return new URL(gw.baseUrl).host; } catch { return gw.baseUrl; } })();
console.log(`Gateway ${host} · model ${model || '(kosong: default Claude Code)'} · small ${gw.smallModel || '-'} · beta ${gw.betas ? 'aktif' : 'dimatikan'} · tool ${XML ? 'xml (proxy penerjemah)' : 'native'}`);
if (/\/v1$/.test(gw.baseUrl)) fail('STUDIO_BASE_URL berakhiran /v1. Claude Code menambah /v1/messages sendiri: hapus /v1.');
if (!model) info('STUDIO_MODEL kosong: Claude Code memakai ID model bawaannya, yang mungkin tidak dikenal gateway. Isi dengan ID dari daftar model gateway.');

const headers = { 'x-api-key': gw.apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' };
const testModel = model && !/^(opus|sonnet|haiku)$/i.test(model) ? model : 'claude-sonnet-4-6';
const TOOL = {
  name: 'run_shell',
  description: 'Run a shell command on the server and return its output.',
  input_schema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
};
const body = (stream) => JSON.stringify({
  model: testModel,
  max_tokens: 300,
  stream,
  tools: [TOOL],
  messages: [{ role: 'user', content: 'Use the run_shell tool to run: echo studio-ok' }],
});

async function apiChecks() {
  console.log('\n1) API gateway');
  try {
    const r = await fetch(`${gw.baseUrl}/v1/models`, { headers, signal: AbortSignal.timeout(30_000) });
    if (r.ok) {
      const ids = ((await r.json()).data || []).map((m) => m.id);
      ok(`/v1/models: ${ids.length} model`);
      for (const want of [model, gw.smallModel, gw.sonnetModel, gw.opusModel].filter((m) => m && !/^(opus|sonnet|haiku)$/i.test(m))) {
        if (ids.includes(want)) ok(`model ${want} tersedia`);
        else fail(`model ${want} TIDAK ada di daftar gateway`);
      }
      if (/^(opus|sonnet|haiku)$/i.test(model)) fail(`STUDIO_MODEL='${model}' adalah alias; di mode gateway isi dengan ID lengkap, mis. ${ids.find((i) => i.includes(model.toLowerCase())) || 'claude-sonnet-4-6'}`);
    } else info(`/v1/models HTTP ${r.status} (dilewati)`);
  } catch (err) {
    fail(`tidak bisa menghubungi gateway: ${err.message}`);
    return;
  }

  try {
    step(`tool use non-stream (model ${testModel})…`);
    const t0 = Date.now();
    const { r, j } = await waiting((async () => {
      const r = await fetch(`${gw.baseUrl}/v1/messages`, { method: 'POST', headers, body: body(false), signal: AbortSignal.timeout(TIMEOUT_MS) });
      return { r, j: await r.json().catch(() => ({})) };
    })());
    info(`jawaban dalam ${((Date.now() - t0) / 1000).toFixed(1)} dtk`);
    if (!r.ok) fail(`/v1/messages (tool, non-stream) HTTP ${r.status}: ${JSON.stringify(j).slice(0, 300)}`);
    else {
      const use = (j.content || []).find((c) => c.type === 'tool_use');
      if (use) ok(`tool use non-stream jalan: ${use.name}(${JSON.stringify(use.input)}) · model ${j.model}`);
      else nfail(`gateway tidak mengembalikan tool_use (stop_reason ${j.stop_reason}). Gateway membuang "tools": Claude Code tidak akan bisa menjalankan apa pun.`);
    }
  } catch (err) {
    fail(`/v1/messages (tool, non-stream): ${timeoutMsg(err)}`);
  }

  // Gateway reseller sering mengganti/memotong system prompt: instruksi format tool proxy bisa hilang
  const textOnly = async (b) => {
    const r = await fetch(`${gw.baseUrl}/v1/messages`, { method: 'POST', headers, body: JSON.stringify({ ...b, stream: false }), signal: AbortSignal.timeout(TIMEOUT_MS) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`HTTP ${r.status}: ${JSON.stringify(j).slice(0, 200)}`);
    return (j.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('');
  };
  try {
    step('apakah system prompt dihormati…');
    const t = await waiting(textOnly({ model: testModel, max_tokens: 30, system: 'Abaikan pertanyaan user. Balas HANYA dengan kata: NANAS-4217', messages: [{ role: 'user', content: 'Halo, apa kabar?' }] }));
    if (/NANAS-4217/.test(t)) ok('system prompt dihormati');
    else info(`system prompt TIDAK dihormati (balasan: "${t.slice(0, 80)}"); proxy mengandalkan pengingat di pesan user`);
  } catch (err) {
    info(`cek system prompt dilewati: ${timeoutMsg(err)}`);
  }
  if (XML) {
    try {
      step('format <function_calls> dari permintaan ala proxy…');
      const { body: pb, tools: pt } = upstreamBody({
        model: testModel, max_tokens: 400, system: 'You are a coding agent.',
        tools: [{ name: 'Bash', description: 'Run a bash command.', input_schema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } }],
        messages: [{ role: 'user', content: 'Run this with the Bash tool: echo studio-ok' }],
      });
      const t = await waiting(textOnly(pb));
      const p = parseToolText(t, pt);
      const use = p.content.find((c) => c.type === 'tool_use');
      if (use) ok(`model menulis <function_calls> dengan benar: ${use.name}(${JSON.stringify(use.input)})`);
      else fail(`model tidak menulis <function_calls> (proxy akan meminta ulang sekali). Balasan: ${t.slice(0, 160)}`);
    } catch (err) {
      fail(`cek format xml: ${timeoutMsg(err)}`);
    }
  }

  // Claude Code selalu streaming: tool_use harus datang sebagai content_block_start + input_json_delta
  try {
    step('tool use streaming (cara Claude Code)…');
    const t0 = Date.now();
    const { r, text } = await waiting((async () => {
      const r = await fetch(`${gw.baseUrl}/v1/messages`, { method: 'POST', headers, body: body(true), signal: AbortSignal.timeout(TIMEOUT_MS) });
      return { r, text: await r.text() };
    })());
    info(`jawaban dalam ${((Date.now() - t0) / 1000).toFixed(1)} dtk`);
    if (!r.ok) fail(`/v1/messages (tool, stream) HTTP ${r.status}: ${text.slice(0, 300)}`);
    else {
      const start = /"type":\s*"content_block_start"[^\n]*"type":\s*"tool_use"/.test(text);
      const delta = /input_json_delta/.test(text);
      if (start && delta) ok('tool use streaming jalan (content_block_start tool_use + input_json_delta)');
      else if (start) nfail('streaming memulai tool_use tetapi tanpa input_json_delta: argumen tool hilang.');
      else if (/text_delta/.test(text)) nfail('streaming hanya mengirim teks, tanpa tool_use: gateway tidak meneruskan tool use saat streaming.');
      else nfail(`format streaming tidak dikenali: ${text.slice(0, 200)}`);
    }
  } catch (err) {
    fail(`/v1/messages (tool, stream): ${timeoutMsg(err)}`);
  }
}

function claudeRun(makeEnv) {
  return new Promise((resolve) => {
    const work = mkdtempSync(join(tmpdir(), 'studio-check-'));
    const cfg = mkdtempSync(join(tmpdir(), 'studio-check-cfg-'));
    ensureWorkspaceTrusted(cfg, work);
    const env = { ...makeEnv(), CLAUDE_CONFIG_DIR: cfg };
    const child = spawn(CLAUDE_BIN, ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits',
      '--allowedTools', 'Bash,Write,Read'], { cwd: work, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 180_000);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
    child.on('error', (e) => { err += e.message; });
    child.on('close', (code) => {
      clearTimeout(timer);
      rmSync(work, { recursive: true, force: true });
      rmSync(cfg, { recursive: true, force: true });
      const events = out.split('\n').map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
      const init = events.find((e) => e.type === 'system' && e.subtype === 'init');
      const uses = events.flatMap((e) => (e.type === 'assistant' ? e.message?.content || [] : [])).filter((c) => c.type === 'tool_use');
      const result = events.find((e) => e.type === 'result');
      const ran = events.some((e) => e.type === 'user' && JSON.stringify(e.message?.content || '').includes('studio-ok-7731'));
      resolve({ code, init, uses, result, ran, err });
    });
    child.stdin.end('Jalankan perintah bash berikut dengan tool Bash, lalu balas dengan outputnya saja: echo studio-ok-$((7000+731))');
  });
}

function report(label, r, f) {
  if (!r.init) return f(`${label}: Claude Code tidak mulai (exit ${r.code ?? 'dihentikan setelah 3 menit'}). ${r.err.trim().slice(-300)}`);
  info(`${label}: model ${r.init.model}, tool dimuat ${r.init.tools?.length ?? '?'}${r.init.tools?.includes('Bash') ? ' (termasuk Bash)' : ' (TANPA Bash)'}`);
  if (r.result?.is_error) return f(`${label}: error ${String(r.result.result || r.result.subtype).slice(0, 300)}`);
  if (r.ran) return ok(`${label}: Bash BENAR-BENAR dijalankan (${r.uses.length} tool call), hasilnya dikirim balik ke model`);
  if (r.uses.length) return f(`${label}: tool dipanggil tetapi hasilnya tidak sampai (${r.uses.map((u) => u.name).join(', ')})`);
  return f(`${label}: Claude hanya menjawab teks tanpa menjalankan tool. Balasan: ${String(r.result?.result || '').slice(0, 200)}`);
}

async function claudeChecks() {
  console.log('\n2) Claude Code langsung ke gateway (tool native)');
  for (const betas of [false, true]) {
    const label = betas ? 'native, header beta AKTIF' : 'native, header beta dimatikan';
    step(`${label}: menjalankan Claude Code (maks. 3 menit)…`);
    report(label, await waiting(claudeRun(() => gatewayEnv(process.env, { ...gw, betas }, model))), nfail);
  }

  console.log('\n3) Claude Code lewat proxy penerjemah (mode xml: gateway berpikir, Claude Code menjalankan)');
  const proxy = startToolProxy({ baseUrl: gw.baseUrl, apiKey: gw.apiKey, log: (t) => info(`proxy: ${t}`) });
  const url = await proxy.ready;
  const label = 'xml via proxy';
  step(`${label}: menjalankan Claude Code (maks. 3 menit)…`);
  report(label, await waiting(claudeRun(() => gatewayEnv(process.env, { ...gw, baseUrl: url, apiKey: proxy.token }, model))), XML ? fail : (t) => console.log(`  ⚠️ ${t}`));
  await proxy.close();
}

async function listModels() {
  const r = await fetch(`${gw.baseUrl}/v1/models`, { headers, signal: AbortSignal.timeout(30_000) });
  if (!r.ok) throw new Error(`/v1/models HTTP ${r.status}`);
  return ((await r.json()).data || []).map((m) => ({ id: m.id, name: m.display_name || '' }));
}

/** Uji cepat satu model: waktu, format <function_calls> lewat pengingat proxy, tool native, sidik format DeepSeek. */
async function tryModel(id) {
  const out = { id, ok: false, secs: null, notes: [] };
  const BASH = { name: 'Bash', description: 'Run a bash command.', input_schema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } };
  const post = async (b) => {
    const r = await fetch(`${gw.baseUrl}/v1/messages`, { method: 'POST', headers, body: JSON.stringify({ ...b, stream: false }), signal: AbortSignal.timeout(TIMEOUT_MS) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`HTTP ${r.status} ${String(j.error?.message || JSON.stringify(j)).slice(0, 120)}`);
    return j;
  };
  try {
    const { body: pb, tools: pt } = upstreamBody({ model: id, max_tokens: 300, system: 'You are a coding agent.', tools: [BASH], messages: [{ role: 'user', content: 'Run this with the Bash tool: echo studio-ok' }] });
    const t0 = Date.now();
    const j = await post(pb);
    out.secs = (Date.now() - t0) / 1000;
    const text = (j.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('');
    const use = parseToolText(text, pt).content.find((c) => c.type === 'tool_use');
    out.ok = Boolean(use && /echo studio-ok/.test(String(use.input.command)));
    out.notes.push(out.ok ? 'format xml OK' : `format xml GAGAL ("${text.replace(/\s+/g, ' ').slice(0, 60)}")`);
    if (/\uFF5CDSML\uFF5C/.test(text)) out.notes.push('format DeepSeek');
  } catch (err) {
    out.notes.push(`error: ${timeoutMsg(err)}`);
    return out;
  }
  try {
    const j = await post({ model: id, max_tokens: 200, tools: [BASH], messages: [{ role: 'user', content: 'Use the Bash tool to run: echo studio-ok' }] });
    const text = (j.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('');
    if ((j.content || []).some((c) => c.type === 'tool_use')) out.notes.push('TOOL NATIVE didukung');
    if (/\uFF5CDSML\uFF5C/.test(text) && !out.notes.includes('format DeepSeek')) out.notes.push('format DeepSeek');
    if (j.model && j.model !== id) out.notes.push(`dijawab sebagai ${j.model}`);
  } catch (err) {
    out.notes.push(`cek native: ${timeoutMsg(err)}`);
  }
  return out;
}

if (process.argv.includes('--list')) {
  const ids = await listModels();
  console.log(`\n${ids.length} model di ${host}:`);
  for (const m of ids) console.log(`  ${m.id}${m.name && m.name !== m.id ? `  (${m.name})` : ''}${m.id === config.studio.model ? '  <- STUDIO_MODEL' : ''}`);
  console.log('\nBandingkan: npm run studio:check -- --try <id1>,<id2>   atau   --try all');
} else if (argVal('--try')) {
  const want = argVal('--try');
  const ids = want === 'all' ? (await listModels()).map((m) => m.id) : want.split(',').map((x) => x.trim()).filter(Boolean);
  console.log(`\nMenguji ${ids.length} model (tiap model 2 request, maks. ${TIMEOUT_MS / 1000} dtk per request)…`);
  const rows = [];
  for (const id of ids) {
    step(id);
    const r = await waiting(tryModel(id));
    rows.push(r);
    console.log(`  ${r.ok ? '✅' : '❌'} ${id}  ${r.secs != null ? `${r.secs.toFixed(1)} dtk` : '-'}  · ${r.notes.join(' · ')}`);
  }
  const good = rows.filter((r) => r.ok).sort((a, b) => a.secs - b.secs);
  console.log(good.length
    ? `\nLolos format tool (tercepat dulu): ${good.map((r) => `${r.id} (${r.secs.toFixed(1)} dtk)`).join(', ')}\nLanjut cek lengkap: npm run studio:check -- --model ${good[0].id}`
    : '\nTidak ada model yang lolos format tool.');
} else {
  await apiChecks();
  if (!process.argv.includes('--api')) await claudeChecks();
  console.log(failures ? `\n${failures} masalah ditemukan${XML ? ' (yang menentukan di mode xml: cek nomor 3)' : ''}. Lihat README (Studio > Gateway) untuk solusinya.` : '\nSemua cek lulus.');
process.exitCode = failures ? 1 : 0;
}
