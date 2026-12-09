'use strict';

// ---------- Halaman login ----------
if (document.body.classList.contains('login')) {
  const e = new URLSearchParams(location.search).get('e');
  const msg = { invalid: 'Token salah atau sudah kedaluwarsa (token berganti tiap hari).', blocked: 'Terlalu banyak percobaan gagal. Coba lagi 15 menit lagi.' }[e];
  if (msg) {
    const el = document.getElementById('err');
    el.textContent = msg;
    el.hidden = false;
  }
} else {
  dashboard();
}

function dashboard() {
  const $ = (id) => document.getElementById(id);
  let state = null;
  const openLogs = new Set();
  const editing = new Map(); // id -> caption draft (jangan ditimpa saat polling)

  function h(tag, attrs = {}, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid instanceof Node ? kid : String(kid));
    return el;
  }

  async function api(path, body) {
    const res = await fetch(path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'X-Hub': '1', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: 'same-origin',
    });
    if (res.status === 401) {
      location.href = '/';
      throw new Error('Sesi habis');
    }
    const data = res.headers.get('content-type')?.includes('json') ? await res.json() : await res.text();
    if (!res.ok) {
      const err = new Error(data?.error || `HTTP ${res.status}`);
      err.data = data;
      throw err;
    }
    return data;
  }

  function notice(text, kind = 'info') {
    const el = $('notice');
    el.textContent = text;
    el.className = `notice ${kind}`;
    el.hidden = !text;
    clearTimeout(notice.t);
    if (text) notice.t = setTimeout(() => (el.hidden = true), 8000);
  }

  const fmtEta = (s) => (s == null ? '' : s >= 3600 ? `${Math.floor(s / 3600)} j ${Math.round((s % 3600) / 60)} m` : s >= 60 ? `${Math.round(s / 60)} menit` : `${s} dtk`);
  const fmtDate = (s) => (s ? new Date(`${s.replace(' ', 'T')}Z`).toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'short' }) : '');

  function badge(j) {
    if (j.archiveStatus === 'ARCHIVED') return ['Diarsip', 'gray'];
    if (j.archiveStatus === 'ARCHIVING') return ['Mengarsip…', 'blue'];
    if (j.postedAt) return ['Tayang', 'green'];
    if (j.queueStatus === 'PROCESSING') return ['Mengunggah ke FB…', 'blue'];
    if (j.queueStatus === 'PENDING') return ['Dijadwalkan', 'yellow'];
    if (j.queueStatus === 'FAILED') return ['Upload FB gagal', 'red'];
    return { QUEUED: ['Antre render', 'yellow'], RENDERING: ['Rendering', 'blue'], RENDERED: ['Siap publish', 'green'], FAILED: ['Render gagal', 'red'], CANCELLED: ['Dibatalkan', 'gray'] }[j.status] ?? [j.status, 'gray'];
  }

  async function act(j, action, body, okMsg) {
    try {
      const r = await api(`/api/jobs/${j.id}/${action}`, body ?? {});
      notice(typeof okMsg === 'function' ? okMsg(r) : okMsg, 'ok');
    } catch (err) {
      if (err.data?.needForce && confirm(`${err.message}\n\nTetap publish sekarang? (aturan 1 video/hari akan terlewati)`)) {
        return act(j, action, { ...body, force: true }, okMsg);
      }
      notice(err.message, 'err');
    }
    refresh();
  }

  function card(j) {
    const [label, color] = badge(j);
    const canEditCaption = !j.queueStatus && !j.postedAt && j.archiveStatus !== 'ARCHIVED';
    const buttons = [];
    const btn = (text, onclick, cls = '') => buttons.push(h('button', { class: cls, onclick }, text));

    if (j.status === 'QUEUED' || j.status === 'RENDERING') btn('Batalkan render', () => confirm('Batalkan render?') && act(j, 'cancel', {}, 'Render dibatalkan'), 'ghost');
    if (['FAILED', 'CANCELLED'].includes(j.status) || (j.status === 'RENDERED' && !j.queueStatus && !j.postedAt)) {
      btn(j.status === 'RENDERED' ? 'Render ulang' : 'Render lagi', () => act(j, 'render', {}, 'Masuk antrean render'), 'ghost');
    }
    if (j.status === 'RENDERED' && !j.postedAt && (!j.queueStatus || j.queueStatus === 'FAILED')) {
      btn('Publish sekarang', () => confirm(`Publish "${j.title}" ke Facebook sekarang?`) && act(j, 'publish', {}, 'Sedang diunggah ke Facebook…'), 'primary');
      btn(`Antrekan (${state.publishTime} WIB)`, () => act(j, 'queue', {}, (r) => `Dijadwalkan ${r.label}, jam ${r.time} WIB`));
    }
    if (j.queueStatus === 'PENDING') btn('Batalkan jadwal', () => act(j, 'unqueue', {}, 'Jadwal dibatalkan'), 'ghost');
    if (j.postedAt && (!j.archiveStatus || j.archiveStatus === 'ARCHIVE_FAILED')) {
      btn('📦 Arsipkan sekarang', () => confirm('Arsipkan ke Google Drive lalu hapus dari server?') && act(j, 'archive', {}, 'Mengarsip ke Google Drive…'), 'primary');
    }
    if (!['QUEUED', 'RENDERING'].includes(j.status) && !j.queueStatus && !j.postedAt) {
      btn('Hapus', () => confirm(`Hapus "${j.title}" dari server?`) && act(j, 'delete', {}, 'Dihapus'), 'ghost danger');
    }
    btn(openLogs.has(j.id) ? 'Tutup log' : 'Log', () => { openLogs.has(j.id) ? openLogs.delete(j.id) : openLogs.add(j.id); render(); }, 'ghost small');

    const info = [];
    if (j.status === 'RENDERING') info.push(h('div', { class: 'bar' }, h('div', { style: null, 'data-w': j.progress })), h('p', { class: 'small' }, `${Math.round(j.progress * 100)}% · sisa ±${fmtEta(j.eta)}`));
    if (j.error) info.push(h('p', { class: 'err small' }, j.error));
    if (j.queueStatus === 'PENDING') info.push(h('p', { class: 'small' }, `Tayang ${j.scheduledLabel}, jam ${state.publishTime} WIB (antrean #${j.queueId})`));
    if (j.queueStatus === 'FAILED' && j.queueError) info.push(h('p', { class: 'err small' }, `Facebook: ${j.queueError}`));
    if (j.postedAt) {
      info.push(h('p', { class: 'small' }, `Tayang ${fmtDate(j.postedAt)} · `, h('a', { href: `https://www.facebook.com/reel/${j.fbVideoId}`, target: '_blank', rel: 'noopener' }, 'lihat Reels')));
      if (!j.archiveStatus) info.push(h('p', { class: 'muted small' }, `Otomatis diarsip ke Drive ${state.archiveAfterDays} hari setelah tayang.`));
    }
    if (j.archiveStatus === 'ARCHIVE_FAILED') info.push(h('p', { class: 'err small' }, `Arsip gagal: ${j.archiveError} (file lokal tidak dihapus)`));
    if (j.archiveStatus === 'ARCHIVED') info.push(h('p', { class: 'small' }, `Diarsip ${fmtDate(j.archivedAt)} · `, h('a', { href: j.driveUrl, target: '_blank', rel: 'noopener' }, 'buka folder Drive')));

    const caption = h('textarea', { rows: 4, disabled: !canEditCaption, maxlength: 5000 });
    caption.value = editing.has(j.id) ? editing.get(j.id) : j.caption;
    caption.addEventListener('input', () => editing.set(j.id, caption.value));
    const saveCaption = canEditCaption
      ? h('button', { class: 'ghost small', onclick: async () => { await act(j, 'caption', { caption: caption.value }, 'Caption disimpan'); editing.delete(j.id); } }, 'Simpan caption')
      : null;

    const el = h('article', { class: 'job' },
      h('div', { class: 'job-head' },
        h('div', {}, h('h2', {}, j.title), h('p', { class: 'muted small' }, `#${j.id} · ${j.slug} · diunggah ${fmtDate(j.createdAt)}${j.bytes ? ` · ${(j.bytes / 1e6).toFixed(1)} MB` : ''}${j.duration ? ` · ${j.duration.toFixed(0)} dtk` : ''}`)),
        h('span', { class: `badge ${color}` }, label)),
      h('div', { class: 'job-body' },
        j.hasVideo ? h('video', { src: `/media/${j.id}.mp4`, controls: true, preload: 'metadata', playsinline: true }) : null,
        h('div', { class: 'job-side' },
          ...info,
          h('label', { class: 'small muted' }, 'Caption'), caption, saveCaption,
          h('div', { class: 'actions' }, buttons))),
      openLogs.has(j.id) ? h('pre', { class: 'log', 'data-log': j.id }, 'memuat…') : null);
    return el;
  }

  function render() {
    const root = $('jobs');
    // Jangan ganggu video yang sedang diputar / textarea yang sedang diketik.
    const playing = [...root.querySelectorAll('video')].some((v) => !v.paused);
    const typing = document.activeElement?.tagName === 'TEXTAREA';
    if (playing || typing) return;
    root.replaceChildren(...(state.jobs.length ? state.jobs.map(card) : [h('p', { class: 'muted empty' }, 'Belum ada proyek. Unggah zip untuk mulai.')]));
    for (const bar of root.querySelectorAll('[data-w]')) bar.style.width = `${Math.round(Number(bar.dataset.w) * 100)}%`;
    for (const pre of root.querySelectorAll('[data-log]')) api(`/api/jobs/${pre.dataset.log}/log`).then((t) => { pre.textContent = t; pre.scrollTop = pre.scrollHeight; }).catch(() => {});
    $('session').textContent = `Sesi sampai ${fmtDate(state.session.expiresAt)}${state.drive ? '' : ' · ⚠️ Drive belum terhubung'}`;
  }

  async function refresh() {
    try {
      state = await api('/api/state');
      render();
    } catch (err) {
      if (err.message !== 'Sesi habis') notice(`Gagal memuat: ${err.message}`, 'err');
    }
  }

  // ---------- Upload zip ----------
  function upload(file) {
    if (!file) return;
    if (!file.name.toLowerCase().endsWith('.zip')) return notice('Pilih file .zip', 'err');
    const xhr = new XMLHttpRequest();
    const bar = $('upbar');
    bar.hidden = false;
    $('upmsg').textContent = `Mengunggah ${file.name}…`;
    xhr.upload.onprogress = (e) => e.lengthComputable && (bar.firstElementChild.style.width = `${(e.loaded / e.total) * 100}%`);
    xhr.onload = () => {
      bar.hidden = true;
      let data = {};
      try { data = JSON.parse(xhr.responseText); } catch { /* bukan JSON */ }
      if (xhr.status === 201) {
        $('upmsg').textContent = `✅ ${data.job.title} masuk antrean render.`;
        refresh();
      } else if (xhr.status === 401) location.href = '/';
      else $('upmsg').textContent = `❌ ${data.error || `HTTP ${xhr.status}`}`;
    };
    xhr.onerror = () => { bar.hidden = true; $('upmsg').textContent = '❌ Koneksi terputus saat upload'; };
    xhr.open('POST', '/api/upload');
    xhr.setRequestHeader('X-Hub', '1');
    xhr.setRequestHeader('Content-Type', 'application/zip');
    xhr.send(file);
  }

  $('pick').addEventListener('click', () => $('file').click());
  $('file').addEventListener('change', (e) => upload(e.target.files[0]));
  const drop = $('drop');
  drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('over'); upload(e.dataTransfer.files[0]); });

  $('logoutAll').addEventListener('click', async () => {
    if (!confirm('Keluarkan SEMUA sesi (termasuk browser ini)?')) return;
    await api('/api/logout-all', {}).catch(() => {});
    location.href = '/';
  });

  refresh();
  setInterval(refresh, 4000);
}
