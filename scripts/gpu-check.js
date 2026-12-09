// Cari kombinasi flag Chromium yang memakai iGPU (bukan SwiftShader/llvmpipe) untuk Render Hub.
//   npm run gpu:check
// Hasil yang "GPU ✔" bisa dipasang di .env:
//   RENDER_CHROME_ARGS=<flags dipisah spasi>
//   RENDER_CHANNEL=<chromium bila kolom channel = chromium>
import { chromium } from 'playwright';
import { existsSync, readdirSync } from 'node:fs';
import { execSync } from 'node:child_process';

const sh = (cmd) => {
  try {
    return execSync(cmd, { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  } catch {
    return '(tidak tersedia)';
  }
};

console.log('== Prasyarat ==');
console.log('user        :', sh('id'));
console.log('/dev/dri    :', existsSync('/dev/dri') ? readdirSync('/dev/dri').join(' ') : 'TIDAK ADA');
console.log('render node :', sh('ls -l /dev/dri/renderD128'));
console.log('mesa dri    :', sh('ls /usr/lib/x86_64-linux-gnu/dri/ 2>/dev/null | grep -E "iris|crocus|i965" | tr "\\n" " "') || '(tidak ada iris/crocus)');
console.log('vulkan icd  :', sh('ls /usr/share/vulkan/icd.d/ 2>/dev/null | tr "\\n" " "') || '(tidak ada)');
console.log('');

const COMBOS = [
  ['gl (default hub)', ['--enable-gpu', '--ignore-gpu-blocklist', '--use-angle=gl']],
  ['angle gl-egl', ['--enable-gpu', '--ignore-gpu-blocklist', '--use-gl=angle', '--use-angle=gl-egl']],
  ['egl', ['--enable-gpu', '--ignore-gpu-blocklist', '--use-gl=egl']],
  ['angle vulkan', ['--enable-gpu', '--ignore-gpu-blocklist', '--use-angle=vulkan', '--enable-features=Vulkan']],
  ['ozone headless egl', ['--enable-gpu', '--ignore-gpu-blocklist', '--ozone-platform=headless', '--use-gl=angle', '--use-angle=gl-egl']],
];
const CHANNELS = [undefined, 'chromium']; // undefined = headless shell (default), chromium = new headless

async function probe(args, channel) {
  let browser;
  try {
    browser = await chromium.launch({ args, ...(channel ? { channel } : {}), timeout: 30_000 });
    const page = await browser.newPage();
    const r = await page.evaluate(() => {
      const c = document.createElement('canvas');
      const gl = c.getContext('webgl2') || c.getContext('webgl');
      if (!gl) return { renderer: 'tanpa WebGL', ms: null };
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      const renderer = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
      // benchmark kecil: isi layar 1080x1920 berulang
      c.width = 1080;
      c.height = 1920;
      const t0 = performance.now();
      for (let i = 0; i < 60; i++) {
        gl.clearColor(Math.random(), 0.5, 0.5, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
      }
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
      return { renderer, ms: performance.now() - t0 };
    });
    return r;
  } catch (err) {
    return { renderer: `GAGAL: ${err.message.split('\n')[0].slice(0, 120)}`, ms: null };
  } finally {
    await browser?.close().catch(() => {});
  }
}

console.log('== Kombinasi ==');
const winners = [];
for (const channel of CHANNELS) {
  for (const [name, args] of COMBOS) {
    const r = await probe(args, channel);
    const gpu = !/swiftshader|llvmpipe|softpipe|tanpa WebGL|GAGAL/i.test(r.renderer);
    console.log(`${gpu ? 'GPU ✔' : 'CPU ✖'}  [${channel ?? 'shell'}] ${name.padEnd(20)} ${r.renderer}${r.ms != null ? `  (${r.ms.toFixed(0)} ms)` : ''}`);
    if (gpu) winners.push({ channel, args });
  }
}

console.log('');
if (winners.length) {
  const w = winners[0];
  console.log('Pasang di .env lalu restart bot:');
  console.log(`RENDER_CHROME_ARGS=${w.args.join(' ')}`);
  if (w.channel) console.log(`RENDER_CHANNEL=${w.channel}`);
} else {
  console.log('Tidak ada kombinasi yang memakai GPU. Kirim seluruh output ini untuk dianalisis.');
}
