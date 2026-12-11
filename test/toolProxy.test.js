import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { parseToolText, startToolProxy, toTextMessages, upstreamBody } from '../src/hub/toolProxy.js';

const TOOLS = [
  { name: 'Bash', description: 'run', input_schema: { type: 'object', properties: { command: { type: 'string' }, timeout: { type: 'number' } } } },
  { name: 'Write', description: 'write', input_schema: { type: 'object', properties: { file_path: { type: 'string' }, content: { type: 'string' } } } },
  { name: 'TodoWrite', description: 'todo', input_schema: { type: 'object', properties: { todos: { type: 'array' } } } },
];

test('parseToolText: <invoke> jadi tool_use, tipe parameter mengikuti schema, output karangan dibuang', () => {
  const text = `Saya jalankan dulu.
<function_calls>
<invoke name="Bash">
<parameter name="command">echo studio-ok</parameter>
<parameter name="timeout">60000</parameter>
</invoke>
<invoke name="TodoWrite">
<parameter name="todos">[{"content":"a","status":"pending"}]</parameter>
</invoke>
</function_calls>

Output:
\`\`\`
studio-ok
\`\`\``;
  const { content, stopReason } = parseToolText(text, TOOLS);
  assert.equal(stopReason, 'tool_use');
  assert.equal(content[0].text, 'Saya jalankan dulu.');
  assert.deepEqual(content[1].input, { command: 'echo studio-ok', timeout: 60000 });
  assert.deepEqual(content[2].input.todos, [{ content: 'a', status: 'pending' }]);
  assert.equal(content.length, 3, 'teks "Output:" karangan model tidak diteruskan');

  // dipotong stop sequence: </invoke> dan </function_calls> hilang
  const cut = parseToolText('<function_calls>\n<invoke name="Write">\n<parameter name="file_path">a.txt</parameter>\n<parameter name="content">baris1\nbaris2</parameter>\n', TOOLS);
  assert.deepEqual(cut.content[0].input, { file_path: 'a.txt', content: 'baris1\nbaris2' });

  assert.deepEqual(parseToolText('Halo saja', TOOLS), { content: [{ type: 'text', text: 'Halo saja' }], stopReason: 'end_turn' });
});

test('toTextMessages + upstreamBody: tool_use/tool_result jadi teks, tools tidak dikirim ke gateway', () => {
  const msgs = toTextMessages([
    { role: 'user', content: 'buat file' },
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'x' }, { type: 'text', text: 'oke' }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'a.txt' }] }, { type: 'text', text: 'lanjut', cache_control: { type: 'ephemeral' } }] },
  ]);
  assert.equal(msgs[1].content[1].text.includes('<invoke name="Bash">\n<parameter name="command">ls</parameter>'), true);
  assert.ok(!JSON.stringify(msgs[1]).includes('thinking'));
  assert.match(msgs[2].content[0].text, /<function_results>[\s\S]*<name>Bash<\/name>[\s\S]*<output>a\.txt<\/output>/);
  assert.ok(!JSON.stringify(msgs).includes('cache_control'));

  const { body } = upstreamBody({ model: 'm', system: [{ type: 'text', text: 'SYS' }], tools: TOOLS, messages: [{ role: 'user', content: 'hai' }], thinking: { type: 'enabled' } });
  assert.equal(body.tools, undefined);
  assert.equal(body.thinking, undefined);
  assert.match(body.system, /^SYS[\s\S]*<function>\{"description":"run","name":"Bash"/);
  assert.ok(body.stop_sequences.includes('</function_calls>'));
});

function sseOf(text) {
  return [
    { type: 'message_start', message: { model: 'claude-sonnet-x', usage: { input_tokens: 12 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: text.slice(0, 10) } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: text.slice(10) } },
    { type: 'message_delta', delta: { stop_reason: 'stop_sequence' }, usage: { output_tokens: 7 } },
  ].map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
}

test('proxy end-to-end: gateway palsu yang hanya bisa teks -> Claude Code menerima tool_use asli', async () => {
  const seen = [];
  const gw = createServer((req, res) => {
    let b = '';
    req.on('data', (d) => { b += d; });
    req.on('end', () => {
      seen.push({ key: req.headers['x-api-key'], beta: req.headers['anthropic-beta'], body: JSON.parse(b) });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(sseOf('<function_calls>\n<invoke name="Bash">\n<parameter name="command">echo hai</parameter>\n</invoke>\n'));
    });
  });
  await new Promise((r) => gw.listen(0, '127.0.0.1', r));
  const proxy = startToolProxy({ baseUrl: `http://127.0.0.1:${gw.address().port}`, apiKey: 'cr-live-RAHASIA' });
  const url = await proxy.ready;

  const denied = await fetch(`${url}/v1/messages`, { method: 'POST', headers: { 'x-api-key': 'salah' }, body: '{}' });
  assert.equal(denied.status, 401);

  const res = await fetch(`${url}/v1/messages`, {
    method: 'POST',
    headers: { 'x-api-key': proxy.token, 'anthropic-beta': 'fine-grained-tool-streaming', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'claude-sonnet-x', max_tokens: 100, stream: true, tools: TOOLS, messages: [{ role: 'user', content: 'jalankan' }] }),
  });
  const events = (await res.text()).split('\n').filter((l) => l.startsWith('data:')).map((l) => JSON.parse(l.slice(5)));
  const start = events.find((e) => e.type === 'content_block_start' && e.content_block.type === 'tool_use');
  assert.equal(start.content_block.name, 'Bash');
  const delta = events.find((e) => e.delta?.type === 'input_json_delta');
  assert.deepEqual(JSON.parse(delta.delta.partial_json), { command: 'echo hai' });
  assert.equal(events.find((e) => e.type === 'message_delta').delta.stop_reason, 'tool_use');
  assert.equal(seen[0].key, 'cr-live-RAHASIA', 'kunci asli dipasang oleh proxy');
  assert.equal(seen[0].beta, undefined, 'header beta tidak diteruskan');
  assert.equal(seen[0].body.tools, undefined);

  // non-stream juga didukung
  const j = await (await fetch(`${url}/v1/messages`, {
    method: 'POST', headers: { 'x-api-key': proxy.token },
    body: JSON.stringify({ model: 'm', max_tokens: 10, tools: TOOLS, messages: [{ role: 'user', content: 'x' }] }),
  })).json();
  assert.equal(j.stop_reason, 'tool_use');
  assert.equal(j.content[0].input.command, 'echo hai');

  await proxy.close();
  gw.close();
});

test('proxy: perintah dalam blok kode markdown -> diminta ulang sekali; pengingat format ada di pesan user terakhir', async () => {
  const seen = [];
  const gw = createServer((req, res) => {
    let b = '';
    req.on('data', (d) => { b += d; });
    req.on('end', () => {
      const body = JSON.parse(b);
      seen.push(body);
      const retry = JSON.stringify(body.messages).includes('TIDAK dijalankan karena ditulis sebagai blok kode');
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(sseOf(retry
        ? '<function_calls>\n<invoke name="Bash">\n<parameter name="command">echo ulang</parameter>\n</invoke>\n'
        : 'Saya jalankan:\n```bash\necho ulang\n```\n\nOutput: ulang'));
    });
  });
  await new Promise((r) => gw.listen(0, '127.0.0.1', r));
  const proxy = startToolProxy({ baseUrl: `http://127.0.0.1:${gw.address().port}`, apiKey: 'k' });
  const url = await proxy.ready;
  const j = await (await fetch(`${url}/v1/messages`, {
    method: 'POST', headers: { 'x-api-key': proxy.token },
    body: JSON.stringify({ model: 'm', max_tokens: 10, tools: TOOLS, messages: [{ role: 'user', content: 'jalankan echo' }] }),
  })).json();
  assert.equal(seen.length, 2, 'diminta ulang tepat sekali');
  assert.match(JSON.stringify(seen[0].messages.at(-1)), /system-reminder[\s\S]*Bash\(command\?, timeout\?\)/);
  assert.equal(j.stop_reason, 'tool_use');
  assert.equal(j.content.find((c) => c.type === 'tool_use').input.command, 'echo ulang');
  assert.ok(!JSON.stringify(j).includes('Output: ulang'), 'jawaban blok kode tidak diteruskan');

  // jawaban teks biasa (tanpa blok kode perintah) tidak diulang
  seen.length = 0;
  const plain = parseToolText('Naskah sudah siap, silakan rekam audio.', TOOLS);
  assert.equal(plain.stopReason, 'end_turn');
  await proxy.close();
  gw.close();
});

test('parseToolText: format tool call DeepSeek (｜DSML｜) juga dikenali', () => {
  const text = 'Saya jalankan.\n<｜DSML｜ calls>\n<｜DSML｜ invoke name="Bash">\n<｜DSML｜ parameter name="command" string="true">echo studio-ok-$((7000+731))</｜DSML｜ parameter>\n<｜DSML｜ parameter name="timeout" string="false">60000</｜DSML｜ parameter>\n</｜DSML｜ invoke>\n</｜DSML｜ calls>';
  const { content, stopReason } = parseToolText(text, TOOLS);
  assert.equal(stopReason, 'tool_use');
  assert.equal(content[0].text, 'Saya jalankan.');
  assert.deepEqual(content[1].input, { command: 'echo studio-ok-$((7000+731))', timeout: 60000 });
  // terpotong di tengah parameter
  const cut = parseToolText('<｜DSML｜ invoke name="Bash">\n<｜DSML｜ parameter name="command" string="true">ls -la', TOOLS);
  assert.equal(cut.content[0].input.command, 'ls -la');
});

test('needsToolRetry: kenali pengumuman tindakan tanpa tool call, jangan ganggu jawaban biasa', async () => {
  const { needsToolRetry } = await import('../src/hub/toolProxy.js');
  for (const t of ['Saya baca skill dan cek kondisi file dulu.', 'Oke, saya jalankan build sekarang.', "Let me read the skill first.", 'Pertama, saya akan memeriksa topik.', 'Struktur proyek sebenarnya ada. Saya cari sumbernya.', 'Semua prasyarat ada. Cek dulu syaratnya.', 'Cari skrip pemeriksa yang memunculkan pesan itu.']) {
    assert.equal(needsToolRetry(t, TOOLS), 'intent', t);
  }
  assert.equal(needsToolRetry('Saya jalankan:\n```bash\nls\n```', TOOLS), 'code');
  for (const t of [
    'Naskah sudah siap. Silakan rekam narasi.wav lalu unggah.',
    'Pilih opsi hook:\n1. A\n2. B\nMau yang mana?',
    'Preview siap: `contents/x/video/x-preview.mp4`',
    'Preview siap. Cek hasilnya ya, kalau oke balas render final.',
    'Naskah selesai. Silakan cek naskahmu.',
  ]) assert.equal(needsToolRetry(t, TOOLS), null, t);
  assert.equal(needsToolRetry('Saya cek dulu.', []), null, 'tanpa tools tidak diulang');
});

test('needsToolRetry: "Sekarang cek ...", "Kujalankan ...", dan balasan pendek di tengah rangkaian tool', async () => {
  const { needsToolRetry, isMidTask } = await import('../src/hub/toolProxy.js');
  assert.equal(needsToolRetry('Sekarang cek placeholder shots.js dan satu info tabel waktu sebelum menulis adegan', TOOLS), 'intent');
  assert.equal(needsToolRetry('Kujalankan build (timeline, skor horor).', TOOLS), 'intent');
  assert.equal(needsToolRetry('Build selesai: mix audio 134,4 detik.', TOOLS, { midTask: true }), 'stalled');
  assert.equal(needsToolRetry('Build selesai: mix audio 134,4 detik.', TOOLS), null, 'bukan di tengah tugas -> jawaban biasa');
  assert.equal(needsToolRetry('✅ Preview selesai: contents/x/video/x-preview.mp4', TOOLS, { midTask: true }), null);
  assert.equal(needsToolRetry('Preview siap. Silakan cek ya.', TOOLS, { midTask: true }), null);
  assert.equal(needsToolRetry('Mau lanjut render final?', TOOLS, { midTask: true }), null);
  assert.ok(isMidTask([{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: 'ok' }] }]));
  assert.ok(!isMidTask([{ role: 'user', content: 'halo' }]));
});

test('proxy: berhenti di tengah tugas tanpa tool -> diminta lanjut (maks 2x), lalu tool_use diteruskan', async () => {
  const seen = [];
  const gw = createServer((req, res) => {
    let b = '';
    req.on('data', (d) => { b += d; });
    req.on('end', () => {
      seen.push(JSON.parse(b));
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      // 2 kali berhenti, baru memanggil tool pada percobaan ke-2
      res.end(sseOf(seen.length < 3
        ? 'Build selesai: mix audio 134,4 detik.'
        : '<function_calls>\n<invoke name="Bash">\n<parameter name="command">cat shots.js</parameter>\n</invoke>\n'));
    });
  });
  await new Promise((r) => gw.listen(0, '127.0.0.1', r));
  const proxy = startToolProxy({ baseUrl: `http://127.0.0.1:${gw.address().port}`, apiKey: 'k' });
  const url = await proxy.ready;
  const messages = [
    { role: 'user', content: 'lanjutkan' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'build' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'mix 134.4s' }] },
  ];
  const j = await (await fetch(`${url}/v1/messages`, {
    method: 'POST', headers: { 'x-api-key': proxy.token },
    body: JSON.stringify({ model: 'm', max_tokens: 10, tools: TOOLS, messages }),
  })).json();
  assert.equal(seen.length, 3);
  assert.match(JSON.stringify(seen[1].messages.at(-1)), /berhenti di tengah tugas/);
  assert.equal(j.stop_reason, 'tool_use');
  assert.equal(j.content.find((c) => c.type === 'tool_use').input.command, 'cat shots.js');
  await proxy.close();
  gw.close();
});

test('parseToolText: <function_calls> tanpa <invoke name> -> tool ditebak dari parameter; format rusak -> retry "broken"', async () => {
  const { needsToolRetry } = await import('../src/hub/toolProxy.js');
  const BASH = [
    { name: 'Bash', input_schema: { type: 'object', required: ['command'], properties: { command: { type: 'string' }, description: { type: 'string' }, timeout: { type: 'number' } } } },
    { name: 'Write', input_schema: { type: 'object', required: ['file_path', 'content'], properties: { file_path: { type: 'string' }, content: { type: 'string' } } } },
    { name: 'Read', input_schema: { type: 'object', required: ['file_path'], properties: { file_path: { type: 'string' }, limit: { type: 'number' } } } },
  ];
  // persis dari Studio: invoke pembuka hilang, penutup parameter bercampur DSML
  const r = parseToolText('<function_calls>\n<parameter name="command">wc -l a.js; grep -n "^export" a.js | head -60</parameter>\n<parameter name="description">List horror.js exports</｜DSML｜ parameter>\n</invoke>\n</function_calls>', BASH);
  assert.equal(r.stopReason, 'tool_use');
  const tu = r.content.find((c) => c.type === 'tool_use');
  assert.equal(tu.name, 'Bash');
  assert.equal(tu.input.command, 'wc -l a.js; grep -n "^export" a.js | head -60');
  assert.equal(tu.input.description, 'List horror.js exports');
  assert.equal(parseToolText('<function_calls>\n<parameter name="file_path">a.txt</parameter>\n<parameter name="content">x</parameter>\n</function_calls>', BASH).content.at(-1).name, 'Write');
  assert.equal(needsToolRetry('<function_calls>\n<parameter name="zzz">?</parameter>\n</function_calls>', BASH), 'broken');
  assert.equal(needsToolRetry('<function_calls>\n<parameter name="command">ls</parameter>\n</function_calls>', BASH), null);
});

test('proxy: balasan gateway kosong -> diminta ulang', async () => {
  const { needsToolRetry } = await import('../src/hub/toolProxy.js');
  assert.equal(needsToolRetry('', TOOLS), 'empty');
  const seen = [];
  const gw = createServer((req, res) => {
    let b = '';
    req.on('data', (d) => { b += d; });
    req.on('end', () => {
      seen.push(JSON.parse(b));
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(sseOf(seen.length === 1 ? '' : '<function_calls>\n<invoke name="Bash">\n<parameter name="command">ls</parameter>\n</invoke>\n'));
    });
  });
  await new Promise((r) => gw.listen(0, '127.0.0.1', r));
  const proxy = startToolProxy({ baseUrl: `http://127.0.0.1:${gw.address().port}`, apiKey: 'k' });
  const url = await proxy.ready;
  const j = await (await fetch(`${url}/v1/messages`, {
    method: 'POST', headers: { 'x-api-key': proxy.token },
    body: JSON.stringify({ model: 'm', max_tokens: 10, tools: TOOLS, messages: [{ role: 'user', content: 'revisi' }] }),
  })).json();
  assert.equal(seen.length, 2);
  assert.equal(seen[1].messages.at(-2).content, '(kosong)');
  assert.equal(j.stop_reason, 'tool_use');
  await proxy.close();
  gw.close();
});

test('upstreamBody: system prompt disalin ke pesan user pertama (gateway membuang field system)', () => {
  const { body } = upstreamBody({
    model: 'm', system: [{ type: 'text', text: 'You are Claude Code.' }, { type: 'text', text: 'ATURAN-STUDIO-77' }], tools: TOOLS,
    messages: [{ role: 'user', content: 'halo' }, { role: 'assistant', content: 'hai' }, { role: 'user', content: 'lanjut' }],
  });
  const first = JSON.stringify(body.messages[0].content);
  assert.equal(typeof body.messages[0].content, 'string', 'blok teks digabung jadi satu string');
  assert.match(first, /Panduan kerja[\s\S]*ATURAN-STUDIO-77[\s\S]*---[\s\S]*halo/);
  assert.doesNotMatch(first, /system_instructions|di atas persona/);
  assert.match(first, /halo/, 'isi pesan user asli tetap ada sesudahnya');
  assert.doesNotMatch(JSON.stringify(body.messages.at(-1).content), /ATURAN-STUDIO-77/, 'tidak diulang di tiap pesan');
  assert.match(body.system, /ATURAN-STUDIO-77/, 'field system tetap dikirim untuk gateway yang mematuhinya');
});
