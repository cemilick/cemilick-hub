// Diagnosa gateway Studio: apakah gateway (STUDIO_BASE_URL) mendukung tool use, sehingga Claude Code
// bisa menjalankan perintah/membuat file seperti di akun langganan.
//   npm run studio:check            -> cek API + Claude Code (dengan dan tanpa header beta)
//   npm run studio:check -- --api   -> hanya cek API (lebih cepat, tanpa Claude Code)
// API key TIDAK pernah dicetak.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from '../src/config.js';
import { CLAUDE_BIN, ensureWorkspaceTrusted } from '../src/hub/claudeAgent.js';
import { gatewayEnv } from '../src/hub/studio.js';

const gw = config.studio.gateway;
const model = config.studio.model;
const ok = (t) => console.log(`  ✅ ${t}`);
const bad = (t) => console.log(`  ❌ ${t}`);
const info = (t) => console.log(`  · ${t}`);
let failures = 0;
const TIMEOUT_MS = Number(process.env.CHECK_TIMEOUT_MS) || 90_000;
const step = (t) => console.log(`  … ${t}`);
const timeoutMsg = (err) => (err.name === 'TimeoutError' || err.name === 'AbortError'
  ? `tidak ada jawaban dalam ${TIMEOUT_MS / 1000} detik (gateway menggantung)` : err.message);
const fail = (t) => { failures += 1; bad(t); };

if (!gw.baseUrl || !gw.apiKey) {
  console.log('STUDIO_BASE_URL / STUDIO_API_KEY belum diisi: Studio memakai akun langganan, tidak ada gateway untuk dicek.');
  process.exit(1);
}
const host = (() => { try { return new URL(gw.baseUrl).host; } catch { return gw.baseUrl; } })();
console.log(`Gateway ${host} · model ${model || '(kosong: default Claude Code)'} · small ${gw.smallModel || '-'} · beta ${gw.betas ? 'aktif' : 'dimatikan'}`);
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
    const r = await fetch(`${gw.baseUrl}/v1/messages`, { method: 'POST', headers, body: body(false), signal: AbortSignal.timeout(TIMEOUT_MS) });
    const j = await r.json().catch(() => ({}));
    info(`jawaban dalam ${((Date.now() - t0) / 1000).toFixed(1)} dtk`);
    if (!r.ok) fail(`/v1/messages (tool, non-stream) HTTP ${r.status}: ${JSON.stringify(j).slice(0, 300)}`);
    else {
      const use = (j.content || []).find((c) => c.type === 'tool_use');
      if (use) ok(`tool use non-stream jalan: ${use.name}(${JSON.stringify(use.input)}) · model ${j.model}`);
      else fail(`gateway tidak mengembalikan tool_use (stop_reason ${j.stop_reason}). Gateway membuang "tools": Claude Code tidak akan bisa menjalankan apa pun.`);
    }
  } catch (err) {
    fail(`/v1/messages (tool, non-stream): ${timeoutMsg(err)}`);
  }

  // Claude Code selalu streaming: tool_use harus datang sebagai content_block_start + input_json_delta
  try {
    step('tool use streaming (cara Claude Code)…');
    const t0 = Date.now();
    const r = await fetch(`${gw.baseUrl}/v1/messages`, { method: 'POST', headers, body: body(true), signal: AbortSignal.timeout(TIMEOUT_MS) });
    const text = await r.text();
    info(`jawaban dalam ${((Date.now() - t0) / 1000).toFixed(1)} dtk`);
    if (!r.ok) fail(`/v1/messages (tool, stream) HTTP ${r.status}: ${text.slice(0, 300)}`);
    else {
      const start = /"type":\s*"content_block_start"[^\n]*"type":\s*"tool_use"/.test(text);
      const delta = /input_json_delta/.test(text);
      if (start && delta) ok('tool use streaming jalan (content_block_start tool_use + input_json_delta)');
      else if (start) fail('streaming memulai tool_use tetapi tanpa input_json_delta: argumen tool hilang.');
      else if (/text_delta/.test(text)) fail('streaming hanya mengirim teks, tanpa tool_use: gateway tidak meneruskan tool use saat streaming.');
      else fail(`format streaming tidak dikenali: ${text.slice(0, 200)}`);
    }
  } catch (err) {
    fail(`/v1/messages (tool, stream): ${timeoutMsg(err)}`);
  }
}

function claudeRun(betas) {
  return new Promise((resolve) => {
    const work = mkdtempSync(join(tmpdir(), 'studio-check-'));
    const cfg = mkdtempSync(join(tmpdir(), 'studio-check-cfg-'));
    ensureWorkspaceTrusted(cfg, work);
    const env = { ...gatewayEnv(process.env, { ...gw, betas }, model), CLAUDE_CONFIG_DIR: cfg };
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
    child.stdin.end('Jalankan perintah bash berikut dengan tool Bash, lalu balas dengan outputnya saja: echo studio-ok-7731');
  });
}

async function claudeChecks() {
  console.log('\n2) Claude Code lewat gateway (perintah: echo studio-ok-7731)');
  for (const betas of [false, true]) {
    const label = betas ? 'header beta AKTIF' : 'header beta dimatikan (default Studio)';
    step(`${label}: menjalankan Claude Code (maks. 3 menit)…`);
    const r = await claudeRun(betas);
    if (!r.init) {
      fail(`${label}: Claude Code tidak mulai (exit ${r.code ?? 'dihentikan setelah 3 menit'}). ${r.err.trim().slice(-300)}`);
      continue;
    }
    info(`${label}: model ${r.init.model}, tool dimuat ${r.init.tools?.length ?? '?'}${r.init.tools?.includes('Bash') ? ' (termasuk Bash)' : ' (TANPA Bash)'}`);
    if (r.result?.is_error) fail(`${label}: error ${String(r.result.result || r.result.subtype).slice(0, 300)}`);
    else if (r.ran) ok(`${label}: Bash dijalankan (${r.uses.length} tool call) ✓ bisa eksekusi seperti instance`);
    else if (r.uses.length) fail(`${label}: tool dipanggil tetapi hasilnya tidak sampai (${r.uses.map((u) => u.name).join(', ')})`);
    else fail(`${label}: Claude hanya menjawab teks tanpa menjalankan tool. Balasan: ${String(r.result?.result || '').slice(0, 200)}`);
  }
}

await apiChecks();
if (!process.argv.includes('--api')) await claudeChecks();
console.log(failures ? `\n${failures} masalah ditemukan. Lihat README (Studio > Gateway) untuk solusinya.` : '\nSemua cek lulus.');
process.exitCode = failures ? 1 : 0;
