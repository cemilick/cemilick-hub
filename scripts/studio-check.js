// Cek mesin opencode Studio di server:
//   npm run studio:check                      -> versi, login/model, skill & agen terlihat, tool call sungguhan
//   npm run studio:check -- --model provider/model
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from '../src/config.js';
import { opencodeArgs, opencodeAvailable, syncOpencodeAgents } from '../src/hub/opencode.js';

const argv = process.argv.slice(2);
const flag = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
const bin = config.studio.opencode.bin;
const model = flag('--model') ?? config.studio.opencode.model;
const root = config.studio.dir;
let bad = 0;
const ok = (t) => console.log(`  ✅ ${t}`);
const fail = (t) => { bad += 1; console.log(`  ❌ ${t}`); };

function run(cwd, prompt, timeoutMs = 240_000) {
  return new Promise((done) => {
    const child = spawn(bin, opencodeArgs({ model, title: 'studio-check' }), { cwd, stdio: ['pipe', 'pipe', 'pipe'], shell: process.platform === 'win32' });
    const events = [];
    let buf = '', err = '';
    const t0 = Date.now();
    const tick = setInterval(() => console.log(`    … ${Math.round((Date.now() - t0) / 1000)} dtk`), 15_000);
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', (c) => {
      buf += c;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
        try { events.push(JSON.parse(line)); } catch { /* bukan JSON */ }
      }
    });
    child.stderr.on('data', (c) => { err = (err + c).slice(-2000); });
    child.on('close', (code) => {
      clearInterval(tick); clearTimeout(timer);
      const text = events.filter((e) => e.type === 'text').map((e) => e.part.text).join('\n');
      const tools = events.filter((e) => e.type === 'tool_use').map((e) => e.part.tool);
      const error = events.find((e) => e.type === 'error')?.error?.message || (code ? err.trim() || `exit ${code}` : '');
      done({ text, tools, error, secs: Math.round((Date.now() - t0) / 1000) });
    });
    child.on('error', (e) => done({ text: '', tools: [], error: e.message, secs: 0 }));
    child.stdin.end(prompt);
  });
}

console.log(`opencode: ${bin} · model: ${model || '(default config opencode)'} · root: ${root}\n`);
console.log('1) Perintah opencode');
const ver = opencodeAvailable(bin);
if (ver) ok(`terpasang (${ver})`);
else { fail(`'${bin}' tidak bisa dijalankan. Pasang opencode di server (versi sama dengan laptop: @opencode/cli) atau isi OPENCODE_BIN`); process.exit(1); }

console.log('\n2) Tool call sungguhan (shell + read di folder sementara)');
const dir = mkdtempSync(join(tmpdir(), 'studio-check-'));
writeFileSync(join(dir, 'kode.txt'), 'APEL-9031\n');
const r = await run(dir, 'Jalankan perintah shell `ls`, lalu baca file kode.txt dengan tool read, lalu balas hanya dengan isi file itu.');
rmSync(dir, { recursive: true, force: true });
if (r.error) fail(`gagal: ${r.error.slice(0, 400)}${/auth|key|login|unauthor/i.test(r.error) ? '  -> jalankan: opencode auth login' : ''}`);
else {
  (r.tools.length ? ok : fail)(`tool dipanggil: ${r.tools.join(', ') || 'tidak ada'} (${r.secs} dtk)`);
  (r.text.includes('APEL-9031') ? ok : fail)(`jawaban: ${JSON.stringify(r.text.trim().slice(0, 120))}`);
}

console.log(`\n3) Skill & agen di ${root}`);
if (!existsSync(join(root, '.claude', 'skills'))) fail('folder .claude/skills tidak ada (cek STUDIO_DIR / fbpro-sync.sh)');
else {
  const agents = syncOpencodeAgents(root);
  ok(`agen disalin ke .opencode/agents: ${agents.join(', ') || '(tidak ada)'}`);
  const r2 = await run(root, 'Tanpa memanggil tool: sebutkan nama semua skill dan semua subagent yang tersedia untukmu, dipisah koma.');
  if (r2.error) fail(`gagal: ${r2.error.slice(0, 300)}`);
  else {
    for (const want of ['horror-lantern', 'explain-video', ...agents.slice(0, 3)]) {
      (r2.text.includes(want) ? ok : fail)(`${want} ${r2.text.includes(want) ? 'terlihat' : 'TIDAK terlihat'}`);
    }
  }
}

console.log(bad ? `\n${bad} cek gagal.` : '\nSemua cek lolos: Studio siap memakai opencode.');
process.exit(bad ? 1 : 0);
