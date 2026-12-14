'use strict';

// ---------- Halaman login ----------
if (document.body.classList.contains('login')) {
  const e = new URLSearchParams(location.search).get('e');
  const msg = {
    invalid: 'Token salah atau sudah kedaluwarsa (token berganti tiap hari).',
    blocked: 'Terlalu banyak percobaan gagal. Coba lagi 15 menit lagi.',
  }[e];
  if (msg) {
    const el = document.getElementById('err');
    el.textContent = msg;
    el.hidden = false;
  }
} else {
  hubApp();
}

function hubApp() {
  const $ = (id) => document.getElementById(id);
  const ROUTES = {
    dashboard: { title: 'Dashboard', build: buildDashboard },
    generate: { title: 'Generate Video', build: buildGenerate },
    scratch: { title: 'Generate from Scratch', build: buildAgent, group: 'generate' },
    continue: { title: 'Continue Previous Project', build: buildContinue, group: 'generate' },
    final: { title: 'Render Final Video', build: buildRender, group: 'generate' },
    history: { title: 'History', build: buildHistory },
  };
  // alamat lama tetap jalan (bookmark / link lama)
  const ALIASES = { render: 'final', agent: 'scratch' };
  const ACTIVE = ['QUEUED', 'RENDERING'];

  let state = null; // /api/state
  let insights = null; // /api/insights
  let route = null;
  let page = null; // { update() } dari halaman aktif
  let modalJobId = null;
  let modalUpdate = null;
  let lastSig = '';


  // ---------- util ----------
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
    if (text) notice.t = setTimeout(() => (el.hidden = true), 7000);
  }

  const num = (n) => (n == null ? '—' : Number(n).toLocaleString('id-ID'));
  const fmtEta = (s) => (s == null ? '' : s >= 3600 ? `${Math.floor(s / 3600)} j ${Math.round((s % 3600) / 60)} m` : s >= 60 ? `${Math.round(s / 60)} menit` : `${s} dtk`);
  const toDate = (s) => (s ? new Date(/Z|[+-]\d\d:?\d\d$/.test(s) ? s : `${s.replace(' ', 'T')}Z`) : null);
  const fmtDate = (s) => (s ? toDate(s).toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'short' }) : '—');
  const fmtDay = (s) => (s ? toDate(s).toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric' }) : '—');
  const fmtDur = (s) => (s ? `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}` : '—');
  const fmtMb = (b) => (b ? `${(b / 1e6).toFixed(1)} MB` : '—');
  const fmtSize = (b) => (b == null ? '—' : b >= 1e6 ? fmtMb(b) : b >= 1e3 ? `${Math.round(b / 1e3)} KB` : `${b} B`);

  function badge(j) {
    if (j.archiveStatus === 'ARCHIVED') return ['Diarsip', 'gray'];
    if (j.archiveStatus === 'ARCHIVING') return ['Mengarsip…', 'blue'];
    if (j.postedAt) return ['Tayang', 'green'];
    if (j.queueStatus === 'PROCESSING') return ['Upload FB…', 'blue'];
    if (j.queueStatus === 'PENDING') return ['Dijadwalkan', 'yellow'];
    if (j.queueStatus === 'FAILED') return ['Upload gagal', 'red'];
    return {
      QUEUED: ['Antre render', 'yellow'],
      RENDERING: ['Rendering', 'blue'],
      RENDERED: ['Siap publish', 'teal'],
      FAILED: ['Render gagal', 'red'],
      CANCELLED: ['Dibatalkan', 'gray'],
    }[j.status] ?? [j.status, 'gray'];
  }
  const badgeEl = (j) => {
    const [label, color] = badge(j);
    return h('span', { class: `badge ${color}` }, label);
  };

  function thumb(j, cls = '') {
    if (ACTIVE.includes(j.status)) {
      return h('div', { class: `thumb loading ${cls}` },
        h('div', { class: 'spinner' }),
        h('span', { class: 'thumb-label' }, j.status !== 'RENDERING' ? 'Antre' : j.format === 'skill' && !j.progress ? 'Mulai' : `${Math.round(j.progress * 100)}%`));
    }
    if (j.hasThumb) {
      return h('div', { class: `thumb ${cls}` }, h('img', { src: `/media/${j.id}.jpg?v=${encodeURIComponent(j.renderedAt || '')}`, alt: '', loading: 'lazy' }));
    }
    return h('div', { class: `thumb empty ${cls}` }, h('span', {}, j.status === 'FAILED' ? '!' : '▶'));
  }

  // ---------- aksi job ----------
  async function act(j, action, body, okMsg) {
    try {
      const r = await api(`/api/jobs/${j.id}/${action}`, body ?? {});
      notice(typeof okMsg === 'function' ? okMsg(r) : okMsg, 'ok');
    } catch (err) {
      if (err.data?.needForce && await askConfirm({
        icon: '⚠️', title: 'Tetap publish sekarang?',
        text: [err.message, 'Aturan 1 video per hari akan terlewati.'], ok: 'Tetap publish',
      })) {
        return act(j, action, { ...body, force: true }, okMsg);
      }
      notice(err.message, 'err');
    }
    await refresh(true);
  }

  function actionButtons(j, { compact = false } = {}) {
    const out = [];
    const btn = (text, onclick, cls = '') => out.push(h('button', { class: `${cls}${compact ? ' small' : ''}`, onclick }, text));
    if (ACTIVE.includes(j.status)) {
      btn('Batalkan', async () => await askConfirm({
        icon: '⏹️', title: 'Batalkan render?', text: `Render "${j.title}" dihentikan. Bisa dirender lagi nanti.`, ok: 'Batalkan render', cancel: 'Kembali', danger: true,
      }) && act(j, 'cancel', {}, 'Render dibatalkan'), 'ghost');
    }
    if (j.status === 'RENDERED' && !j.postedAt && (!j.queueStatus || j.queueStatus === 'FAILED')) {
      btn('Publish sekarang', async () => await askConfirm({
        icon: '📤', title: 'Publish ke Facebook sekarang?', text: `"${j.title}" langsung diunggah dan tayang di Page.`, ok: 'Publish sekarang',
      }) && act(j, 'publish', {}, 'Sedang diunggah ke Facebook…'), 'primary');
      btn(`Antrekan ${state.publishTime}`, () => act(j, 'queue', {}, (r) => `Dijadwalkan ${r.label}, jam ${r.time} WIB`));
    }
    if (j.queueStatus === 'PENDING') btn('Batalkan jadwal', () => act(j, 'unqueue', {}, 'Jadwal dibatalkan'), 'ghost');
    if (j.postedAt && (!j.archiveStatus || j.archiveStatus === 'ARCHIVE_FAILED')) {
      btn('📦 Arsipkan', async () => await askConfirm({
        icon: '📦', title: 'Arsipkan ke Google Drive?',
        text: `Video, zip proyek, dan caption "${j.title}" diunggah ke Drive. File di server baru dihapus setelah semua file di Drive cocok (MD5).`, ok: 'Arsipkan',
      }) && act(j, 'archive', {}, 'Mengarsip ke Google Drive…'), 'primary');
    }
    if (j.format === 'studio' && j.studioId && ['FAILED', 'CANCELLED'].includes(j.status)) {
      out.push(h('a', { class: `btn${compact ? '' : ' btn-lg'}`, href: `#/continue/${j.studioId}`, onclick: () => closeModal() }, 'Buka proyek'));
    } else if (['FAILED', 'CANCELLED'].includes(j.status) || (j.status === 'RENDERED' && !j.queueStatus && !j.postedAt)) {
      btn(j.status === 'RENDERED' ? 'Render ulang' : 'Render lagi', () => act(j, 'render', {}, 'Masuk antrean render'), 'ghost');
    }
    if (!ACTIVE.includes(j.status) && !j.queueStatus && !j.postedAt) {
      btn('Hapus', async () => {
        if (!await askConfirm({
          icon: '🗑️', title: 'Hapus job ini?', text: `"${j.title}" beserta videonya dihapus dari server. Tidak bisa dibatalkan.`, ok: 'Hapus', danger: true,
        })) return;
        await act(j, 'delete', {}, 'Dihapus');
        if (modalJobId === j.id) closeModal();
      }, 'ghost danger');
    }
    return out;
  }

  function statusLines(j) {
    const out = [];
    const p = (text, cls = 'small') => out.push(h('p', { class: cls }, ...[text].flat()));
    if (j.status === 'RENDERING' && j.format === 'skill' && !j.progress) {
      out.push(h('div', { class: 'bar indeterminate' }, h('div')));
      p('Menjalankan skrip render final skill (HD)…', 'small muted');
    } else if (j.status === 'RENDERING') {
      out.push(h('div', { class: 'bar' }, h('div', { 'data-w': j.progress })));
      p(`${Math.round(j.progress * 100)}% · sisa ±${fmtEta(j.eta)}`);
    }
    if (j.status === 'QUEUED') p('Menunggu giliran render.', 'small muted');
    if (j.studioId) p(['Dari proyek Studio · ', h('a', { href: `#/continue/${j.studioId}`, onclick: () => closeModal() }, 'buka proyek →')], 'small muted');
    if (j.error) p(j.error, 'small err');
    if (j.queueStatus === 'PENDING') p(`Tayang ${j.scheduledLabel}, jam ${state.publishTime} WIB`);
    if (j.queueStatus === 'FAILED' && j.queueError) p(`Facebook: ${j.queueError}`, 'small err');
    if (j.postedAt) {
      p([`Tayang ${fmtDate(j.postedAt)} · `, h('a', { href: `https://www.facebook.com/reel/${j.fbVideoId}`, target: '_blank', rel: 'noopener' }, 'lihat Reels')]);
      if (!j.archiveStatus) p(`Otomatis diarsip ke Drive ${state.archiveAfterDays} hari setelah tayang.`, 'small muted');
    }
    if (j.archiveStatus === 'ARCHIVE_FAILED') p(`Arsip gagal: ${j.archiveError} (file lokal tidak dihapus)`, 'small err');
    if (j.archiveStatus === 'ARCHIVED') p([`Diarsip ${fmtDate(j.archivedAt)} · `, h('a', { href: j.driveUrl, target: '_blank', rel: 'noopener' }, 'folder Drive')]);
    return out;
  }

  const applyBars = (root) => {
    for (const bar of root.querySelectorAll('[data-w]')) bar.style.width = `${Math.round(Number(bar.dataset.w) * 100)}%`;
  };

  // ---------- modal detail job ----------
  function openJob(id) {
    const j = state.jobs.find((x) => x.id === id);
    if (!j) return;
    modalJobId = id;
    const media = h('div', { class: 'modal-media' });
    const info = h('div', { class: 'modal-status' });
    const actions = h('div', { class: 'actions' });
    const canEdit = () => {
      const x = state.jobs.find((y) => y.id === id);
      return x && !x.queueStatus && !x.postedAt && x.archiveStatus !== 'ARCHIVED';
    };
    const caption = h('textarea', { rows: 9, maxlength: 5000 });
    caption.value = j.caption;
    const saveBtn = h('button', { class: 'ghost small', onclick: () => act(j, 'caption', { caption: caption.value }, 'Caption disimpan') }, 'Simpan caption');
    const genBtn = h('button', { class: 'small', hidden: true }, '📝 Generate caption');
    genBtn.addEventListener('click', async () => {
      genBtn.disabled = true;
      genBtn.textContent = 'Membuat caption…';
      try {
        const r = await api(`/api/jobs/${id}/gencaption`, {});
        caption.value = r.caption;
        notice('📝 Caption dibuat dari skrip skill', 'ok');
        await refresh(true);
      } catch (e) {
        notice(e.message, 'err');
      } finally {
        genBtn.disabled = false;
        genBtn.textContent = '📝 Generate caption';
      }
    });
    const logPre = h('pre', { class: 'log', hidden: true });
    const logBtn = h('button', {
      class: 'ghost small',
      onclick: async () => {
        logPre.hidden = !logPre.hidden;
        if (!logPre.hidden) {
          logPre.textContent = 'memuat…';
          logPre.textContent = await api(`/api/jobs/${id}/log`).catch((e) => e.message);
          logPre.scrollTop = logPre.scrollHeight;
        }
      },
    }, 'Log render');

    let mediaKind = '';
    modalUpdate = () => {
      const x = state.jobs.find((y) => y.id === id);
      if (!x) return closeModal();
      const kind = x.hasVideo ? 'video' : ACTIVE.includes(x.status) ? `loading${Math.round(x.progress * 100)}` : 'thumb';
      const playing = media.querySelector('video') && !media.querySelector('video').paused;
      if (kind !== mediaKind && !playing) {
        mediaKind = kind;
        media.replaceChildren(x.hasVideo
          ? h('video', { src: `/media/${x.id}.mp4`, controls: true, preload: 'metadata', playsinline: true, poster: x.hasThumb ? `/media/${x.id}.jpg` : null })
          : thumb(x, 'big'));
      }
      info.replaceChildren(
        h('div', { class: 'row' }, badgeEl(x), h('span', { class: 'muted small' }, `#${x.id} · ${x.slug}`)),
        h('p', { class: 'small muted' }, `Diunggah ${fmtDate(x.createdAt)} · ${fmtDur(x.duration)} · ${fmtMb(x.bytes)}`),
        ...statusLines(x),
      );
      applyBars(info);
      actions.replaceChildren(...actionButtons(x), logBtn);
      const editable = canEdit();
      caption.disabled = !editable;
      saveBtn.hidden = !editable;
      genBtn.hidden = !(editable && x.canGenCaption && !caption.value.trim());
      if (!caption.value.trim() && x.caption) caption.value = x.caption;
    };

    $('modalBody').replaceChildren(
      h('div', { class: 'modal-grid' },
        media,
        h('div', { class: 'modal-side' },
          h('h2', {}, j.title),
          info,
          h('label', { class: 'small muted' }, 'Caption'),
          caption,
          h('div', { class: 'row caption-actions' }, saveBtn, genBtn),
          actions,
          logPre)),
    );
    modalUpdate();
    $('modal').hidden = false;
    document.body.classList.add('no-scroll');
  }

  function showModal(node) {
    modalJobId = null;
    modalUpdate = null;
    $('modalBody').replaceChildren(node);
    $('modal').classList.add('modal-sm');
    $('modal').hidden = false;
    document.body.classList.add('no-scroll');
  }

  /**
   * Dialog konfirmasi bergaya modal Hub (pengganti dialog bawaan browser). Tampil di atas modal lain.
   * @returns {Promise<boolean>}
   */
  function askConfirm({ title, text, ok = 'Ya', cancel = 'Batal', danger = false, icon = '' }) {
    return new Promise((resolve) => {
      const prevFocus = document.activeElement;
      const okBtn = h('button', { type: 'button', class: danger ? 'danger-fill' : 'primary' }, ok);
      const cancelBtn = h('button', { type: 'button', class: 'ghost' }, cancel);
      const layer = h('div', { class: 'modal modal-sm confirm-layer', role: 'dialog', 'aria-modal': 'true' },
        h('div', { class: 'modal-card' },
          h('button', { type: 'button', class: 'modal-close', 'aria-label': 'Tutup', onclick: () => done(false) }, '✕'),
          h('div', { class: 'confirm-modal' },
            h('h2', {}, icon ? `${icon} ${title}` : title),
            ...(Array.isArray(text) ? text : [text]).filter(Boolean).map((t) => (typeof t === 'string' ? h('p', {}, t) : t)),
            h('div', { class: 'actions' }, cancelBtn, okBtn))));
      const onKey = (e) => {
        if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); done(false); }
        else if (e.key === 'Enter' && document.activeElement !== cancelBtn) { e.stopPropagation(); e.preventDefault(); done(true); }
      };
      function done(v) {
        window.removeEventListener('keydown', onKey, true);
        layer.remove();
        if ($('modal').hidden) document.body.classList.remove('no-scroll');
        prevFocus?.focus?.();
        resolve(v);
      }
      okBtn.addEventListener('click', () => done(true));
      cancelBtn.addEventListener('click', () => done(false));
      layer.addEventListener('click', (e) => e.target === layer && done(false));
      window.addEventListener('keydown', onKey, true);
      document.body.append(layer);
      document.body.classList.add('no-scroll');
      okBtn.focus();
    });
  }

  function closeModal() {
    const v = $('modalBody').querySelector('video');
    if (v) v.pause();
    $('modal').hidden = true;
    $('modal').classList.remove('modal-sm');
    $('modalBody').replaceChildren();
    modalJobId = null;
    modalUpdate = null;
    document.body.classList.remove('no-scroll');
  }
  $('modalClose').addEventListener('click', closeModal);
  $('modal').addEventListener('click', (e) => e.target === $('modal') && closeModal());
  document.addEventListener('keydown', (e) => e.key === 'Escape' && !$('modal').hidden && closeModal());

  // ---------- upload ----------
  function upload(file, msgEl, barEl) {
    if (!file) return;
    if (!file.name.toLowerCase().endsWith('.zip')) return notice('Pilih file .zip', 'err');
    const xhr = new XMLHttpRequest();
    barEl.hidden = false;
    msgEl.textContent = `Mengunggah ${file.name}…`;
    xhr.upload.onprogress = (e) => e.lengthComputable && (barEl.firstElementChild.style.width = `${(e.loaded / e.total) * 100}%`);
    xhr.onload = () => {
      barEl.hidden = true;
      let data = {};
      try { data = JSON.parse(xhr.responseText); } catch { /* bukan JSON */ }
      if (xhr.status === 201) {
        msgEl.textContent = `✅ ${data.job.title} masuk antrean render.`;
        refresh(true);
      } else if (xhr.status === 401) location.href = '/';
      else msgEl.textContent = `❌ ${data.error || `HTTP ${xhr.status}`}`;
    };
    xhr.onerror = () => { barEl.hidden = true; msgEl.textContent = '❌ Koneksi terputus saat upload'; };
    xhr.open('POST', '/api/upload');
    xhr.setRequestHeader('X-Hub', '1');
    xhr.setRequestHeader('Content-Type', 'application/zip');
    xhr.send(file);
  }

  function dropzone() {
    const msg = h('p', { class: 'small' });
    const bar = h('div', { class: 'bar', hidden: true }, h('div'));
    const pick = h('button', { class: 'primary' }, 'Pilih file zip');
    const zone = h('section', { class: 'card drop' },
      h('div', { class: 'drop-ico' }, '⇪'),
      h('p', {}, h('b', {}, 'Tarik file zip proyek ke sini')),
      h('p', { class: 'muted small' }, 'Buat zip di laptop: ', h('code', {}, 'npm run hub:pack -- <slug>'), ' · render 1080×1920, satu per satu sesuai antrean'),
      pick, bar, msg);
    const input = $('file');
    pick.addEventListener('click', () => input.click());
    input.onchange = (e) => { upload(e.target.files[0], msg, bar); input.value = ''; };
    zone.addEventListener('dragover', (e) => { e.preventDefault(); zone.classList.add('over'); });
    zone.addEventListener('dragleave', () => zone.classList.remove('over'));
    zone.addEventListener('drop', (e) => { e.preventDefault(); zone.classList.remove('over'); upload(e.dataTransfer.files[0], msg, bar); });
    return zone;
  }

  // ---------- halaman: Dashboard ----------
  function kpi(label, value, sub, tone = '') {
    return h('div', { class: `kpi ${tone}` }, h('span', { class: 'kpi-label' }, label), h('b', { class: 'kpi-value' }, value), sub ? h('span', { class: 'kpi-sub' }, sub) : null);
  }

  function buildDashboard(view) {
    const hubRow = h('section', { class: 'kpis' });
    const platforms = h('section', { class: 'platforms' });
    const fbStats = h('section', { class: 'kpis' });
    const reels = h('section', { class: 'card' });
    const insightNote = h('div');
    view.append(
      h('h2', { class: 'section-title' }, 'Ringkasan Render Hub'), hubRow,
      h('h2', { class: 'section-title' }, 'Platform'), platforms,
      h('h2', { class: 'section-title' }, 'Facebook · Reels'), fbStats, insightNote, reels,
    );

    const refreshBtn = h('button', { class: 'ghost small', onclick: () => loadInsights(true) }, '↻ Perbarui insight');
    const stamp = h('span', { class: 'muted small' });
    $('topActions').replaceChildren(stamp, refreshBtn);

    function renderHub() {
      const jobs = state.jobs;
      const active = jobs.filter((j) => ACTIVE.includes(j.status));
      const ready = jobs.filter((j) => j.status === 'RENDERED' && !j.queueStatus && !j.postedAt);
      const scheduled = jobs.filter((j) => j.queueStatus === 'PENDING').sort((a, b) => a.scheduledDate.localeCompare(b.scheduledDate));
      const posted = jobs.filter((j) => j.postedAt);
      const waitingArchive = posted.filter((j) => j.archiveStatus !== 'ARCHIVED');
      const rendering = active.find((j) => j.status === 'RENDERING');
      hubRow.replaceChildren(
        kpi('Antrean render', active.length, rendering ? `Rendering ${Math.round(rendering.progress * 100)}%` : 'tidak ada yang berjalan', active.length ? 'blue' : ''),
        kpi('Siap publish', ready.length, ready.length ? 'menunggu Publish / Antrekan' : '—', ready.length ? 'teal' : ''),
        kpi('Terjadwal', scheduled.length, scheduled[0] ? `berikutnya ${scheduled[0].scheduledLabel}` : 'belum ada jadwal', scheduled.length ? 'yellow' : ''),
        kpi('Sudah tayang', posted.length, state.postedToday ? 'hari ini sudah tayang' : 'hari ini belum tayang', 'green'),
        kpi('Menunggu arsip', waitingArchive.length, state.drive ? `otomatis ${state.archiveAfterDays} hari` : '⚠️ Drive belum terhubung'),
      );
    }

    function platformCard(key, name, logo, p) {
      const head = h('div', { class: 'pf-head' }, h('span', { class: `pf-logo ${key}` }, logo), h('b', {}, name));
      if (!p) return h('div', { class: 'card platform' }, head, h('p', { class: 'muted small' }, 'Memuat…'));
      if (p.connected && !p.error && p.page) {
        return h('div', { class: 'card platform connected' }, head,
          h('div', { class: 'pf-body' },
            p.page.picture ? h('img', { class: 'avatar', src: p.page.picture, alt: '' }) : null,
            h('div', {}, h('b', {}, p.page.name), h('p', { class: 'muted small' }, `${p.page.category ?? ''} · ${num(p.page.followers)} pengikut`))),
          h('div', { class: 'pf-foot' }, h('span', { class: 'badge green' }, 'Terhubung'), h('a', { href: p.page.link, target: '_blank', rel: 'noopener', class: 'small' }, 'Buka Page ↗')));
      }
      if (p.error) {
        return h('div', { class: 'card platform' }, head, h('p', { class: 'small err' }, p.error),
          h('div', { class: 'pf-foot' }, h('span', { class: 'badge red' }, 'Bermasalah'), h('span', { class: 'muted small' }, 'Cek token: npm run fb:login')));
      }
      return h('div', { class: 'card platform' }, head,
        h('p', { class: 'muted small' }, p.note ?? p.reason ?? ''),
        h('div', { class: 'pf-foot' }, h('span', { class: 'badge gray' }, 'Belum terhubung'), h('button', { class: 'ghost small', disabled: true }, p.available === false ? 'Segera hadir' : 'Hubungkan')));
    }

    function renderInsights() {
      const pf = insights?.platforms;
      platforms.replaceChildren(
        platformCard('fb', 'Facebook', 'f', pf?.facebook),
        platformCard('yt', 'YouTube', '▶', pf?.youtube),
        platformCard('tt', 'TikTok', '♪', pf?.tiktok),
      );
      const fb = pf?.facebook;
      stamp.textContent = insights ? `Insight ${fmtDate(insights.fetchedAt)}${insights.cached ? ' (cache)' : ''}` : '';
      if (!fb?.page) {
        fbStats.replaceChildren(kpi('Pengikut', '—'), kpi('Reels', '—'), kpi('Views', '—'), kpi('Likes', '—'), kpi('Komentar', '—'));
        reels.replaceChildren(h('p', { class: 'muted small' }, insights ? 'Data Facebook belum tersedia.' : 'Memuat insight Facebook…'));
        return;
      }
      fbStats.replaceChildren(
        kpi('Pengikut', num(fb.page.followers), `${num(fb.page.fans)} suka Page`),
        kpi('Reels', num(fb.totals.reels), '25 terbaru'),
        kpi('Views', num(fb.totals.views), 'total Reels terbaru'),
        kpi('Likes', num(fb.totals.likes)),
        kpi('Komentar', num(fb.totals.comments)),
      );
      insightNote.replaceChildren(fb.readInsights === false
        ? h('p', { class: 'hint small' }, 'ℹ️ Insight lanjutan (jangkauan, durasi tonton, plays per Reels) butuh izin ', h('code', {}, 'read_insights'), '. Tambahkan izin itu di app Meta lalu jalankan ', h('code', {}, 'npm run fb:login'), '.')
        : '');
      reels.replaceChildren(
        h('div', { class: 'card-head' }, h('b', {}, 'Reels terbaru'), h('span', { class: 'muted small' }, `${fb.reels.length} video`)),
        fb.reels.length
          ? h('div', { class: 'table-wrap' }, h('table', { class: 'table' },
            h('thead', {}, h('tr', {}, h('th', {}, 'Video'), h('th', {}, 'Tanggal'), h('th', { class: 'num' }, 'Views'), h('th', { class: 'num' }, 'Likes'), h('th', { class: 'num' }, 'Komentar'), h('th', {}, ''))),
            h('tbody', {}, fb.reels.map((r) => h('tr', {},
              h('td', {}, h('div', { class: 'cell-video' },
                r.thumbnail ? h('img', { class: 'mini', src: r.thumbnail, alt: '' }) : h('span', { class: 'mini empty' }),
                h('span', { class: 'clip' }, r.title || '(tanpa caption)'))),
              h('td', { class: 'nowrap' }, fmtDay(r.createdAt)),
              h('td', { class: 'num' }, num(r.views)),
              h('td', { class: 'num' }, num(r.likes)),
              h('td', { class: 'num' }, num(r.comments)),
              h('td', {}, h('a', { href: r.url, target: '_blank', rel: 'noopener', class: 'small' }, 'Buka ↗')))))))
          : h('p', { class: 'muted small' }, 'Belum ada Reels di Page ini.'),
      );
    }

    async function loadInsights(force) {
      refreshBtn.disabled = true;
      try {
        insights = await api(`/api/insights${force ? '?refresh=1' : ''}`);
      } catch (err) {
        notice(`Gagal memuat insight: ${err.message}`, 'err');
      }
      refreshBtn.disabled = false;
      if (route === 'dashboard') renderInsights();
    }

    renderHub();
    renderInsights();
    if (!insights) loadInsights(false);
    return { update: renderHub };
  }

  // ---------- halaman: Render Video ----------
  function buildRender(view) {
    $('topActions').replaceChildren();
    const active = h('div', { class: 'active-list' });
    const recent = h('div');
    view.append(
      dropzone(),
      h('section', { class: 'card' }, h('div', { class: 'card-head' }, h('b', {}, 'Sedang diproses'), h('span', { class: 'muted small' }, 'satu render sekaligus')), active),
      h('section', { class: 'card' },
        h('div', { class: 'card-head' }, h('b', {}, 'Riwayat render terakhir'), h('a', { href: '#/history', class: 'small' }, 'Lihat semua →')),
        recent),
    );

    function update() {
      const act = state.jobs.filter((j) => ACTIVE.includes(j.status)).sort((a, b) => (a.status === 'RENDERING' ? -1 : 1) - (b.status === 'RENDERING' ? -1 : 1) || a.id - b.id);
      active.replaceChildren(...(act.length
        ? act.map((j) => h('div', { class: 'active-item' },
          thumb(j, 'sm'),
          h('div', { class: 'grow' },
            h('div', { class: 'row' }, h('b', { class: 'clip' }, j.title), badgeEl(j)),
            j.status === 'RENDERING' && j.format === 'skill' && !j.progress
              ? [h('div', { class: 'bar indeterminate' }, h('div')), h('p', { class: 'small muted' }, 'Skrip render final skill (HD) · ',
                j.studioId ? h('a', { href: `#/continue/${j.studioId}` }, 'buka proyek') : 'proyek Studio')]
              : j.status === 'RENDERING'
                ? [h('div', { class: 'bar' }, h('div', { 'data-w': j.progress })), h('p', { class: 'small muted' }, `${Math.round(j.progress * 100)}% · sisa ±${fmtEta(j.eta)}`)]
                : h('p', { class: 'small muted' }, 'Menunggu giliran')),
          h('div', { class: 'actions' }, h('button', { class: 'ghost small', onclick: () => openJob(j.id) }, 'Detail'), ...actionButtons(j, { compact: true }))))
        : [h('p', { class: 'muted small empty' }, 'Tidak ada render yang berjalan. Unggah zip, atau klik Render final di proyek Studio.')]));
      applyBars(active);

      const done = state.jobs.filter((j) => !ACTIVE.includes(j.status)).slice(0, 5);
      recent.replaceChildren(done.length
        ? h('div', { class: 'table-wrap' }, h('table', { class: 'table' },
          h('thead', {}, h('tr', {}, h('th', {}, 'Video'), h('th', {}, 'Status'), h('th', { class: 'num' }, 'Durasi'), h('th', { class: 'num' }, 'Ukuran'), h('th', {}, 'Selesai render'), h('th', {}, ''))),
          h('tbody', {}, done.map((j) => h('tr', { class: 'clickable', onclick: () => openJob(j.id) },
            h('td', {}, h('div', { class: 'cell-video' }, thumb(j, 'mini'), h('span', { class: 'clip' }, j.title))),
            h('td', {}, badgeEl(j)),
            h('td', { class: 'num' }, fmtDur(j.duration)),
            h('td', { class: 'num nowrap' }, fmtMb(j.bytes)),
            h('td', { class: 'nowrap' }, j.renderedAt ? fmtDate(j.renderedAt) : '—'),
            h('td', {}, h('button', { class: 'ghost small' }, 'Detail')))))))
        : h('p', { class: 'muted small empty' }, 'Belum ada riwayat render.'));
    }
    update();
    return { update };
  }

  // ---------- halaman: History ----------
  const FILTERS = [
    ['all', 'Semua', () => true],
    ['active', 'Diproses', (j) => ACTIVE.includes(j.status)],
    ['ready', 'Siap publish', (j) => j.status === 'RENDERED' && !j.queueStatus && !j.postedAt],
    ['scheduled', 'Dijadwalkan', (j) => j.queueStatus === 'PENDING'],
    ['posted', 'Tayang', (j) => j.postedAt && j.archiveStatus !== 'ARCHIVED'],
    ['archived', 'Diarsip', (j) => j.archiveStatus === 'ARCHIVED'],
    ['failed', 'Gagal', (j) => j.status === 'FAILED' || j.queueStatus === 'FAILED' || j.archiveStatus === 'ARCHIVE_FAILED'],
  ];
  let historyFilter = 'all';

  function buildHistory(view) {
    $('topActions').replaceChildren();
    const chips = h('div', { class: 'chips' });
    const search = h('input', { type: 'search', placeholder: 'Cari judul / slug…', class: 'search' });
    const grid = h('div', { class: 'grid' });
    view.append(h('div', { class: 'toolbar' }, chips, search), grid);
    search.addEventListener('input', () => update());

    function update() {
      chips.replaceChildren(...FILTERS.map(([key, label, fn]) => {
        const n = state.jobs.filter(fn).length;
        return h('button', { class: `chip${historyFilter === key ? ' on' : ''}`, onclick: () => { historyFilter = key; update(); } }, `${label} `, h('span', { class: 'chip-n' }, n));
      }));
      const q = search.value.trim().toLowerCase();
      const fn = FILTERS.find(([k]) => k === historyFilter)[2];
      const jobs = state.jobs.filter(fn).filter((j) => !q || j.title.toLowerCase().includes(q) || j.slug.includes(q));
      grid.replaceChildren(...(jobs.length
        ? jobs.map((j) => h('article', { class: 'vcard', tabindex: 0, onclick: () => openJob(j.id), onkeydown: (e) => e.key === 'Enter' && openJob(j.id) },
          thumb(j),
          h('div', { class: 'vcard-body' },
            badgeEl(j),
            h('b', { class: 'vcard-title' }, j.title),
            h('span', { class: 'muted small' }, `${fmtDay(j.createdAt)} · ${fmtDur(j.duration)}`))))
        : [h('p', { class: 'muted empty' }, 'Tidak ada video untuk filter ini.')]));
    }
    update();
    return { update };
  }

  // ---------- halaman: AI Agent (Studio berbasis skill) ----------
  // Markdown ringan yang aman (dibangun lewat DOM, tanpa innerHTML):
  // blok ``` kode ```, `inline code`, **tebal**, dan tautan http(s).
  function renderInline(text) {
    const out = [];
    const re = /(`[^`\n]+`|\*\*[^*\n]+\*\*|(?<![\w*])\*[^*\s][^*\n]*\*(?![\w*])|https?:\/\/[^\s<>()]+)/g;
    let last = 0;
    let m;
    while ((m = re.exec(text))) {
      if (m.index > last) out.push(text.slice(last, m.index));
      const t = m[0];
      if (t.startsWith('`')) out.push(h('code', {}, t.slice(1, -1)));
      else if (t.startsWith('**')) out.push(h('b', {}, t.slice(2, -2)));
      else if (t.startsWith('*')) out.push(h('em', {}, t.slice(1, -1)));
      else out.push(h('a', { href: t, target: '_blank', rel: 'noopener' }, t));
      last = m.index + t.length;
    }
    if (last < text.length) out.push(text.slice(last));
    return out;
  }

  function renderRich(text) {
    const parts = String(text ?? '').split(/```/);
    return parts.map((part, i) => {
      if (i % 2 === 0) return part ? h('div', { class: 'md-text' }, renderInline(part.replace(/^\n+|\n+$/g, ''))) : null;
      const nl = part.indexOf('\n');
      const lang = nl > -1 ? part.slice(0, nl).trim() : '';
      const code = (nl > -1 ? part.slice(nl + 1) : part).replace(/\n$/, '');
      const copy = h('button', { type: 'button', class: 'ghost small code-copy', onclick: () => copyText(code, copy) }, 'Salin');
      return h('div', { class: 'md-code' },
        h('div', { class: 'md-code-head' }, h('span', {}, lang || 'kode'), copy),
        h('pre', {}, h('code', {}, code)));
    });
  }

  async function copyText(text, btn) {
    try {
      await navigator.clipboard.writeText(text);
      const old = btn.textContent;
      btn.textContent = 'Tersalin ✓';
      setTimeout(() => (btn.textContent = old), 1500);
    } catch {
      notice('Gagal menyalin ke clipboard', 'err');
    }
  }

  const studio = { meta: null, sessions: [], drafts: new Map(), pending: new Map() };
  const STEPS = ['Ide', 'Naskah', 'Audio .wav', 'Preview', 'Final'];
  const FINAL_TEXT = 'Preview sudah oke. Render versi final.';
  const QUICK = [
    ['👍 Lanjut', 'Oke, lanjut.'],
    ['✏️ Revisi', 'Revisi: '],
    ['🎬 Render preview', 'Audio sudah lengkap. Lanjutkan sampai render preview.'],
    ['🎞️ Render final', FINAL_TEXT],
    ['📊 Status render', 'Bagaimana status render-nya? Cek log dan file hasilnya.'],
  ];

  const skillOf = (id) => studio.meta?.skills.find((s) => s.id === id) || { id, label: id, emoji: '✨', audio: [], blurb: '' };
  const fileUrl = (p, v) => `/api/studio/file?path=${encodeURIComponent(p)}${v ? `&v=${Math.round(v)}` : ''}`;
  const extOf = (p) => (p.split('.').pop() || '').toLowerCase();
  const baseName = (p) => p.split('/').pop();

  function sessionBadge(s) {
    if (s.status === 'running') return h('span', { class: 'badge blue' }, 'Sedang dikerjakan');
    if (s.status === 'error') return h('span', { class: 'badge red' }, 'Error');
    return h('span', { class: 'badge teal' }, 'Menunggu balasanmu');
  }

  function fmtAgo(ms) {
    const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (s < 60) return 'baru saja';
    if (s < 3600) return `${Math.floor(s / 60)} menit lalu`;
    if (s < 86400) return `${Math.floor(s / 3600)} jam lalu`;
    return new Date(ms).toLocaleDateString('id-ID', { day: 'numeric', month: 'short' });
  }

  const fmtClock = (ms) => {
    const s = Math.max(0, Math.floor(ms / 1000));
    return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  };

  async function loadStudioMeta(force = false) {
    if (studio.meta && !force) return studio.meta;
    studio.meta = await api('/api/studio/meta');
    renderAgentSubmenu();
    return studio.meta;
  }

  async function loadStudioSessions() {
    studio.sessions = (await api('/api/studio/sessions')).sessions;
    renderAgentSubmenu();
    return studio.sessions;
  }

  // --- Generate Video: pilih dari nol (Studio) atau render final (antrean Render Hub) ---
  function buildGenerate(view) {
    $('topActions').replaceChildren();
    const scratchInfo = h('span', { class: 'muted small' });
    const finalInfo = h('span', { class: 'muted small' });
    const continueInfo = h('span', { class: 'muted small' });
    view.append(h('section', { class: 'gen-grid' },
      h('a', { class: 'skill-card gen-card', href: '#/scratch' },
        h('span', { class: 'skill-emoji big' }, '✨'),
        h('b', {}, 'Generate from Scratch'),
        h('span', { class: 'muted' }, 'Mulai dari ide. Pilih jenis video (Rani & Reno, Explainer 3D, Horor, Pixel, …), lalu Claude menulis naskah, kamu kirim audio .wav, revisi lewat chat, sampai preview jadi.'),
        scratchInfo,
        h('span', { class: 'skill-go' }, 'Buka →')),
      h('a', { class: 'skill-card gen-card', href: '#/continue' },
        h('span', { class: 'skill-emoji big' }, '💬'),
        h('b', {}, 'Continue Previous Project'),
        h('span', { class: 'muted' }, 'Lanjutkan chat proyek sebelumnya: kirim audio, minta revisi, render preview, atau render final. Cari berdasarkan judul.'),
        continueInfo,
        h('span', { class: 'skill-go' }, 'Buka →')),
      h('a', { class: 'skill-card gen-card', href: '#/final' },
        h('span', { class: 'skill-emoji big' }, '🎞️'),
        h('b', {}, 'Render Final Video'),
        h('span', { class: 'muted' }, 'Render versi final HD, lalu publish ke Facebook. Upload zip hasil hub:pack, atau klik Render final di proyek Studio.'),
        finalInfo,
        h('span', { class: 'skill-go' }, 'Buka →'))));

    function update() {
      const active = state.jobs.filter((j) => ACTIVE.includes(j.status)).length;
      const ready = state.jobs.filter((j) => j.status === 'RENDERED' && !j.posted_at).length;
      finalInfo.textContent = [active ? `${active} sedang diproses` : 'Antrean kosong', ready ? `${ready} siap publish` : ''].filter(Boolean).join(' · ');
      const running = studio.sessions.filter((x) => x.status === 'running').length;
      scratchInfo.textContent = `${studio.meta?.skills.length ?? '…'} jenis video`;
      continueInfo.textContent = studio.sessions.length
        ? `${studio.sessions.length} proyek${running ? ` · ${running} sedang dikerjakan` : ''}`
        : 'Belum ada proyek';
    }
    update();
    Promise.all([loadStudioSessions(), loadStudioMeta()]).then(() => route === 'generate' && update()).catch(() => { });
    return { update };
  }

  function buildAgent(view, args = []) {
    const [mode, param] = args;
    if (mode === 'new' && param) return buildStudioNew(view, param);
    if (mode === 'p' && param) { // alamat lama
      history.replaceState(null, '', `#/continue/${encodeURIComponent(param)}`);
      route = 'continue';
      return buildStudioProject(view, param);
    }
    return buildStudioHome(view);
  }

  function loadingCard(text) {
    return h('section', { class: 'card agent-empty' }, h('div', { class: 'spinner' }), h('p', { class: 'muted small' }, text));
  }

  /** Label mesin AI: opencode (utama) atau akun Claude Code (cadangan). */
  function engineLabel(i, meta = studio.meta) {
    if (i === 'opencode') return `⚡ opencode${meta?.provider?.model ? ` · ${meta.provider.model}` : ''}`;
    return `🟣 Claude · ${i}`;
  }

  function studioWarnings(meta) {
    const warns = [];
    if (!meta.skills.length) warns.push(['Tidak ada skill di ', h('code', {}, `${meta.root}/.claude/skills`), '. Jalankan ', h('code', {}, 'bash fbpro-sync.sh'), ' dari laptop.']);
    if (!meta.instances.list.length) warns.push(['Belum ada mesin AI di server: pasang ', h('code', {}, 'opencode'), ' (lalu ', h('code', {}, 'opencode auth login'), ') atau akun Claude di ', h('code', {}, '~/claude-instances'), '.']);
    else if (meta.provider?.mode !== 'opencode') warns.push(['opencode tidak aktif di server; Studio memakai akun Claude. Cek dengan ', h('code', {}, 'npm run studio:check'), '.']);
    return warns.map((w) => h('p', { class: 'hint small' }, '⚠️ ', ...w));
  }

  // --- Generate from Scratch: pilih jenis video ---
  function buildStudioHome(view) {
    const reload = h('button', { class: 'ghost small', onclick: () => paint(true) }, '↻ Muat ulang');
    $('topActions').replaceChildren(reload);
    const skillsBox = h('section', { class: 'skill-grid' });
    const warn = h('div');
    view.append(
      warn,
      h('h2', { class: 'section-title' }, 'Pilih jenis video'), skillsBox,
      h('p', { class: 'muted small' }, 'Mau melanjutkan proyek yang sudah ada? ', h('a', { href: '#/continue' }, 'Continue previous project →')),
    );
    skillsBox.append(loadingCard('Memuat skill…'));

    async function paint(force) {
      reload.disabled = true;
      try {
        const meta = await loadStudioMeta(force);
        if (route !== 'scratch') return;
        warn.replaceChildren(...studioWarnings(meta));
        skillsBox.replaceChildren(...meta.skills.map((s) => h('a', { class: 'skill-card', href: `#/scratch/new/${s.id}` },
          h('span', { class: 'skill-emoji' }, s.emoji),
          h('b', {}, s.label),
          h('span', { class: 'muted small' }, s.blurb),
          h('span', { class: 'skill-go small' }, 'Mulai →'))));
      } catch (err) {
        skillsBox.replaceChildren(h('p', { class: 'small err' }, `Gagal memuat Studio: ${err.message}`));
      } finally {
        reload.disabled = false;
      }
    }
    paint(false);
    return { update() { } };
  }

  // --- Continue Previous Project: cari & pilih chat proyek sebelumnya ---
  function buildContinue(view, args = []) {
    if (args[0]) return buildStudioProject(view, args[0]);
    const reload = h('button', { class: 'ghost small', onclick: () => paint(true) }, '↻ Muat ulang');
    $('topActions').replaceChildren(reload);
    const listBox = h('div');
    const countEl = h('span', { class: 'muted small' });
    const searchEl = h('input', { type: 'search', class: 'search', placeholder: 'Cari judul proyek…', 'aria-label': 'Cari judul proyek' });
    searchEl.addEventListener('input', () => paintList());
    const warn = h('div');
    view.append(warn, h('section', { class: 'card' },
      h('div', { class: 'card-head' }, h('div', { class: 'row' }, h('b', {}, 'Semua proyek'), countEl), searchEl),
      listBox));
    listBox.append(loadingCard('Memuat proyek…'));

    async function paint(force) {
      reload.disabled = true;
      try {
        const [meta] = await Promise.all([loadStudioMeta(force), loadStudioSessions()]);
        if (route !== 'continue') return;
        warn.replaceChildren(...studioWarnings(meta));
        paintList();
      } catch (err) {
        listBox.replaceChildren(h('p', { class: 'small err' }, `Gagal memuat proyek: ${err.message}`));
      } finally {
        reload.disabled = false;
      }
    }

    function paintList() {
      const q = searchEl.value.trim().toLowerCase();
      const all = studio.sessions;
      const list = q ? all.filter((x) => String(x.title || '').toLowerCase().includes(q)) : all;
      countEl.textContent = q ? `${list.length} dari ${all.length} proyek` : `${all.length} proyek`;
      listBox.replaceChildren(
        list.length
          ? h('div', { class: 'project-list' }, list.map((s) => {
            const k = skillOf(s.skill);
            return h('a', { class: 'project-row', href: `#/continue/${s.id}` },
              h('span', { class: 'project-emoji' }, k.emoji),
              h('div', { class: 'grow' },
                h('div', { class: 'row' }, h('b', { class: 'clip' }, s.title), sessionBadge(s)),
                h('span', { class: 'muted small clip' }, `${k.label} · ${fmtAgo(s.updatedAt)}${s.fileCount ? ` · ${s.fileCount} file` : ''}`),
                s.preview ? h('span', { class: 'small clip project-preview' }, s.preview.replace(/[`*]+/g, '')) : null),
              h('span', { class: 'skill-go small' }, 'Lanjutkan →'));
          }))
          : h('p', { class: 'muted small empty' }, q
            ? `Tidak ada proyek dengan judul "${searchEl.value.trim()}".`
            : ['Belum ada proyek. ', h('a', { href: '#/scratch' }, 'Mulai dari Generate from Scratch →')]),
      );
    }

    paint(false);
    const timer = setInterval(async () => {
      if (document.hidden) return;
      await loadStudioSessions().catch(() => { });
      if (route === 'continue') paintList();
    }, 5000);
    return { update() { }, destroy: () => clearInterval(timer) };
  }

  // --- form ide untuk skill tertentu ---
  function buildStudioNew(view, skillId) {
    $('topActions').replaceChildren(h('a', { class: 'small', href: '#/scratch' }, '← Semua proyek'));
    view.append(loadingCard('Memuat…'));
    (async () => {
      let meta;
      try {
        meta = await loadStudioMeta();
      } catch (err) {
        view.replaceChildren(h('p', { class: 'small err' }, err.message));
        return;
      }
      if (route !== 'scratch') return;
      const k = meta.skills.find((s) => s.id === skillId);
      if (!k) {
        view.replaceChildren(h('section', { class: 'card agent-empty' }, h('b', {}, `Skill "${skillId}" tidak ditemukan`), h('a', { href: '#/scratch' }, '← Kembali')));
        return;
      }
      $('pageTitle').textContent = `${k.emoji} ${k.label}`;
      const idea = h('textarea', { rows: 6, maxlength: 8000, placeholder: k.placeholder });
      idea.value = studio.drafts.get(`new:${skillId}`) || '';
      idea.addEventListener('input', () => studio.drafts.set(`new:${skillId}`, idea.value));
      const inst = meta.instances.list.length > 1
        ? h('select', { class: 'select' }, meta.instances.list.map((i) => h('option', { value: i, selected: i === meta.instances.default || null }, engineLabel(i, meta))))
        : null;
      const btn = h('button', { type: 'submit', class: 'primary', disabled: !meta.instances.list.length || null }, 'Mulai buat naskah →');
      const form = h('form', {
        class: 'card new-form',
        onsubmit: async (e) => {
          e.preventDefault();
          if (!idea.value.trim()) return idea.focus();
          btn.disabled = true;
          btn.textContent = 'Memulai…';
          try {
            const r = await api('/api/studio/sessions', { skill: skillId, idea: idea.value, instanceId: inst?.value });
            studio.drafts.delete(`new:${skillId}`);
            location.hash = `#/continue/${r.session.id}`;
          } catch (err) {
            notice(err.message, 'err');
            btn.disabled = false;
            btn.textContent = 'Mulai buat naskah →';
          }
        },
      },
      h('div', { class: 'new-head' },
        h('span', { class: 'skill-emoji big' }, k.emoji),
        h('div', {}, h('h2', {}, k.label), h('p', { class: 'muted small' }, k.blurb))),
      h('ol', { class: 'steps' }, STEPS.map((s, i) => h('li', { class: i === 0 ? 'on' : '' }, h('span', {}, i + 1), s))),
      h('label', { class: 'field' }, h('b', {}, 'Mau video seperti apa?'),
        h('span', { class: 'muted small' }, 'Tulis ide seadanya: topik, sudut pandang, gaya, atau contoh hook. Claude akan menganalisis, menulis naskah, lalu menunggu audio darimu.'),
        idea),
      inst ? h('label', { class: 'field inline' }, h('span', { class: 'small muted' }, 'Mesin AI'), inst) : null,
      k.audio.length ? h('p', { class: 'hint small' }, '🎙️ Setelah naskah jadi, kamu akan diminta mengunggah: ', ...k.audio.flatMap((a, i) => [i ? ', ' : '', h('code', {}, a)])) : null,
      h('details', { class: 'skill-about' }, h('summary', { class: 'small' }, 'Tentang skill ini'), h('p', { class: 'muted small' }, k.description)),
      h('div', { class: 'actions end' }, btn));
      idea.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) form.requestSubmit();
      });
      view.replaceChildren(form);
      idea.focus();
    })();
    return { update() { } };
  }

  // --- percakapan proyek ---
  function buildStudioProject(view, id) {
    let s = null;
    let sig = '';
    let timer = null;
    let tick = null;
    let alive = true;
    const openGroups = new Set();
    const textCache = new Map();

    const head = h('section', { class: 'card project-head' });
    const msgs = h('div', { class: 'studio-messages' });
    const live = h('div', { class: 'studio-live', hidden: true });
    const filesBox = h('aside', { class: 'card studio-files' });
    const chips = h('div', { class: 'attach-chips' });
    const fileInput = h('input', { type: 'file', accept: 'audio/*,.wav,.mp3,.m4a,.flac,.ogg', multiple: true, hidden: true });
    const attachBtn = h('button', { type: 'button', class: 'ghost icon-btn attach-btn', title: 'Lampirkan audio (.wav)', onclick: () => fileInput.click() }, '📎');
    const text = h('textarea', { rows: 1, placeholder: 'Balas, minta revisi, atau lampirkan audio…' });
    const sendBtn = h('button', { type: 'submit', class: 'primary' }, 'Kirim');
    const audioHint = h('p', { class: 'muted small composer-hint' });
    const quick = h('div', { class: 'quick' }, QUICK.map(([label, t]) => h('button', {
      type: 'button',
      class: 'chip small',
      onclick: () => {
        // skill yang didukung Render Hub: render final lewat antrean Render Video, bukan oleh Claude
        if (t === FINAL_TEXT) return openFinalModal();
        text.value = t;
        text.dispatchEvent(new Event('input'));
        text.focus();
        text.setSelectionRange(t.length, t.length);
      },
    }, label)));
    const form = h('form', { class: 'composer', onsubmit: (e) => { e.preventDefault(); send(); } },
      quick, chips, h('div', { class: 'composer-row' }, attachBtn, text, sendBtn), audioHint);

    const pend = () => {
      if (!studio.pending.has(id)) studio.pending.set(id, []);
      return studio.pending.get(id);
    };

    view.append(h('div', { class: 'studio-layout' },
      h('div', { class: 'studio-main' }, head, h('section', { class: 'card studio-chat' }, msgs, live, form)),
      filesBox), fileInput);
    $('topActions').replaceChildren(h('a', { class: 'small', href: '#/continue' }, '← Semua proyek'));
    msgs.append(loadingCard('Memuat proyek…'));

    const autoGrow = () => {
      text.style.height = 'auto';
      text.style.height = `${Math.min(text.scrollHeight, 220)}px`;
    };
    text.value = studio.drafts.get(id) || '';
    text.addEventListener('input', () => { studio.drafts.set(id, text.value); autoGrow(); });
    text.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        form.requestSubmit();
      }
    });
    fileInput.addEventListener('change', () => {
      for (const f of fileInput.files) uploadAudio(f);
      fileInput.value = '';
    });
    const chat = form.parentElement;
    chat.addEventListener('dragover', (e) => { e.preventDefault(); chat.classList.add('over'); });
    chat.addEventListener('dragleave', (e) => { if (!chat.contains(e.relatedTarget)) chat.classList.remove('over'); });
    chat.addEventListener('drop', (e) => {
      e.preventDefault();
      chat.classList.remove('over');
      if (lockedJob()) return notice(`Chat dikunci selama render final (job #${lockedJob()}) berjalan.`, 'err');
      for (const f of e.dataTransfer.files) uploadAudio(f);
    });

    function uploadAudio(file) {
      const item = { name: file.name, progress: 0, path: null, error: null };
      pend().push(item);
      paintChips();
      const xhr = new XMLHttpRequest();
      item.xhr = xhr;
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) {
          item.progress = e.loaded / e.total;
          paintChips();
        }
      };
      xhr.onload = () => {
        let data = {};
        try { data = JSON.parse(xhr.responseText); } catch { /* bukan JSON */ }
        if (xhr.status === 201) item.path = data.path;
        else if (xhr.status === 401) location.href = '/';
        else item.error = data.error || `HTTP ${xhr.status}`;
        item.xhr = null;
        paintChips();
      };
      xhr.onerror = () => { item.error = 'Koneksi terputus'; item.xhr = null; paintChips(); };
      xhr.open('POST', `/api/studio/sessions/${id}/upload?name=${encodeURIComponent(file.name)}`);
      xhr.setRequestHeader('X-Hub', '1');
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.send(file);
    }

    function paintChips() {
      const list = pend();
      chips.replaceChildren(...list.map((a) => h('span', { class: `attach-chip${a.error ? ' err' : ''}${a.path ? ' ok' : ''}` },
        '🎵 ', a.name,
        a.error ? h('span', {}, ` · ${a.error}`) : a.path ? h('span', { class: 'muted' }, ' · siap') : h('span', { class: 'muted' }, ` · ${Math.round(a.progress * 100)}%`),
        h('button', {
          type: 'button',
          class: 'chip-x',
          title: 'Hapus lampiran',
          onclick: () => {
            a.xhr?.abort();
            list.splice(list.indexOf(a), 1);
            paintChips();
          },
        }, '✕'))));
      paintComposer();
    }

    const lockedJob = () => (s?.final?.locked ? s.final.jobId : null);

    function paintComposer() {
      const running = s?.status === 'running';
      const uploading = pend().some((a) => !a.path && !a.error);
      const lock = lockedJob();
      form.classList.toggle('locked', Boolean(lock));
      text.disabled = Boolean(lock);
      attachBtn.disabled = Boolean(lock);
      for (const b of quick.querySelectorAll('button')) b.disabled = Boolean(lock);
      sendBtn.disabled = Boolean(lock) || running || uploading || !s;
      sendBtn.textContent = lock ? '🔒 Dikunci' : uploading ? 'Mengunggah…' : 'Kirim';
      text.placeholder = lock
        ? `🔒 Chat dikunci selama render final (job #${lock}) berjalan`
        : running ? 'Claude sedang bekerja… kamu bisa menyiapkan pesan & audio berikutnya' : 'Balas, minta revisi, atau lampirkan audio…';
    }

    async function send() {
      if (lockedJob()) return;
      const ready = pend().filter((a) => a.path);
      const msg = text.value.trim();
      if (!msg && !ready.length) return text.focus();
      sendBtn.disabled = true;
      try {
        const r = await api(`/api/studio/sessions/${id}/message`, { text: msg, attachments: ready.map((a) => a.path) });
        text.value = '';
        studio.drafts.delete(id);
        studio.pending.set(id, pend().filter((a) => !a.path));
        autoGrow();
        paintChips();
        apply(r.session, true);
      } catch (err) {
        notice(err.message, 'err');
      } finally {
        paintComposer();
      }
    }

    // pesan tool berurutan digabung jadi satu baris "langkah"
    function groupMessages(list) {
      const out = [];
      for (const m of list) {
        const last = out[out.length - 1];
        if (m.role === 'tool') {
          if (last?.role === 'tools') last.items.push(m);
          else out.push({ role: 'tools', id: `g${m.id}`, items: [m] });
        } else out.push(m);
      }
      return out;
    }

    function preview(p) {
      const f = s.files.find((x) => x.path === p);
      if (!f || f.missing) return null;
      const ext = extOf(p);
      const url = fileUrl(p, f.mtime);
      const label = h('div', { class: 'file-label' },
        h('span', { class: 'clip' }, p),
        h('a', { href: `${url}&download=1`, class: 'small' }, `Unduh · ${fmtSize(f.size)}`));
      if (['mp4', 'mov', 'webm'].includes(ext)) {
        return h('div', { class: 'file-prev video' }, h('video', { src: url, controls: true, preload: 'metadata', playsinline: true }), label);
      }
      if (['png', 'jpg', 'jpeg', 'webp', 'gif'].includes(ext)) {
        return h('div', { class: 'file-prev img' }, h('a', { href: url, target: '_blank', rel: 'noopener' }, h('img', { src: url, alt: baseName(p), loading: 'lazy' })), label);
      }
      if (['wav', 'mp3', 'm4a'].includes(ext)) {
        return h('div', { class: 'file-prev audio' }, h('audio', { src: url, controls: true, preload: 'none' }), label);
      }
      // teks: tampil saat dibuka
      const pre = h('pre', { class: 'log' }, 'memuat…');
      const det = h('details', { class: 'file-prev text' }, h('summary', {}, `📄 ${baseName(p)}`), label, pre);
      det.addEventListener('toggle', async () => {
        if (!det.open) return;
        const key = `${p}@${f.mtime}`;
        if (!textCache.has(key)) {
          const t = await api(fileUrl(p, f.mtime)).catch((e) => `Gagal: ${e.message}`);
          textCache.set(key, typeof t === 'string' ? t : JSON.stringify(t, null, 2));
        }
        pre.textContent = textCache.get(key);
      });
      return det;
    }

    const mentioned = (t) => {
      const out = [];
      const re = /(?:contents|series|topics|briefs|inbox)\/[^\s`'"()<>*]+?\.(?:mp4|mov|webm|png|jpe?g|webp|gif|txt|md|json|srt|wav|mp3|m4a)(?=$|[\s`'"),.:;])/gi;
      for (const m of String(t).matchAll(re)) if (!out.includes(m[0])) out.push(m[0]);
      return out;
    };

    function paintMessage(m) {
      if (m.role === 'tools') {
        const lastItem = m.items[m.items.length - 1];
        const errs = m.items.filter((x) => x.error).length;
        const det = h('details', { class: 'tool-group', open: openGroups.has(m.id) || null },
          h('summary', {}, h('span', { class: 'tool-ico' }, '🔧'),
            h('span', { class: 'clip' }, `${m.items.length} langkah · ${lastItem.text}`),
            errs ? h('span', { class: 'badge red' }, `${errs} gagal`) : null),
          h('ol', {}, m.items.map((x) => h('li', { class: x.error ? 'err' : '' }, x.text, x.error ? h('div', { class: 'small' }, x.error) : null))));
        det.addEventListener('toggle', () => (det.open ? openGroups.add(m.id) : openGroups.delete(m.id)));
        return det;
      }
      if (m.role === 'system') return h('div', { class: `studio-sys${m.error ? ' err' : ''}` }, m.text);
      if (m.role === 'user') {
        return h('div', { class: 'agent-msg user' },
          h('div', { class: 'agent-msg-role' }, h('span', {}, 'Kamu')),
          h('div', { class: 'agent-msg-body' }, m.text),
          m.attachments?.length ? h('div', { class: 'msg-attach' }, m.attachments.map((a) => h('span', { class: 'attach-chip ok' }, `🎵 ${baseName(a)}`))) : null);
      }
      const copy = h('button', { type: 'button', class: 'ghost small msg-copy', onclick: () => copyText(m.text, copy) }, 'Salin');
      const previews = mentioned(m.text).map(preview).filter(Boolean);
      return h('div', { class: 'agent-msg assistant' },
        h('div', { class: 'agent-msg-role' }, h('span', {}, `${skillOf(s.skill).emoji} ${s.instanceId === 'opencode' ? 'AI' : 'Claude'}`), copy),
        h('div', { class: 'agent-msg-body' }, renderRich(m.text)),
        previews.length ? h('div', { class: 'msg-files' }, previews) : null);
    }

    /** Pilih "mesin" proyek (opencode / akun Claude); riwayat ikut dipindah atau diringkas. */
    function engineSelect(running) {
      const inst = studio.meta?.instances;
      if (!inst || inst.list.length < 2) return null;
      const label = (i) => engineLabel(i);
      const sel = h('select', {
        class: 'select small engine-select', disabled: running || Boolean(lockedJob()),
        title: running ? 'Hentikan AI dulu untuk mengganti mesin' : 'Mesin yang mengerjakan proyek ini',
      }, inst.list.map((i) => h('option', { value: i, selected: i === s.instanceId || null }, label(i))));
      sel.addEventListener('change', async () => {
        const target = sel.value;
        sel.disabled = true;
        try {
          const r = await api(`/api/studio/sessions/${id}/engine`, { instanceId: target });
          apply(r.session, true);
          notice(`Mesin diganti ke ${label(target)}. Kirim "lanjutkan" untuk meneruskan.`, 'ok');
        } catch (e) {
          notice(e.message, 'err');
          sel.value = s.instanceId;
          sel.disabled = false;
        }
      });
      return sel;
    }

    /** Pilih model opencode untuk proyek ini (hanya mesin opencode). */
    function modelSelect(running) {
      if (s.instanceId !== 'opencode') return null;
      const prov = studio.meta?.provider || {};
      const models = prov.models || [];
      const current = s.model || prov.model || '';
      if (!models.length && !current) return null;
      const list = [...new Set([...(current && !models.includes(current) ? [current] : []), ...models])];
      const sel = h('select', {
        class: 'select small model-select', disabled: running || Boolean(lockedJob()),
        title: running ? 'Hentikan AI dulu untuk mengganti model' : 'Model AI untuk proyek ini (berlaku mulai pesan berikutnya)',
      },
      h('option', { value: '', selected: !s.model || null }, `🧠 default${prov.model ? ` · ${prov.model}` : ''}`),
      list.map((m) => h('option', { value: m, selected: m === s.model || null }, `🧠 ${m}`)));
      sel.addEventListener('change', async () => {
        const target = sel.value;
        sel.disabled = true;
        try {
          const r = await api(`/api/studio/sessions/${id}/model`, { model: target });
          apply(r.session, true);
          notice(`Model diganti ke ${target || 'default'}. Berlaku mulai pesan berikutnya.`, 'ok');
        } catch (e) {
          notice(e.message, 'err');
          sel.value = s.model || '';
          sel.disabled = false;
        }
      });
      return sel;
    }

    function paintHead() {
      const k = skillOf(s.skill);
      const running = s.status === 'running';
      $('pageTitle').textContent = `${k.emoji} ${k.label}`;
      head.replaceChildren(
        h('div', { class: 'project-title' },
          h('span', { class: 'agent-avatar' }, k.emoji),
          h('div', { class: 'grow' },
            h('b', { class: 'clip' }, s.title),
            h('span', { class: 'muted small' }, `${k.label} · ${s.instanceId === 'opencode' ? `opencode${s.model ? ` · ${s.model}` : ''}` : `akun ${s.instanceId}`} · dibuat ${fmtDate(new Date(s.createdAt).toISOString())}${s.costUsd ? ` · $${s.costUsd.toFixed(2)}` : ''}`)),
          sessionBadge(s)),
        h('div', { class: 'actions' },
          engineSelect(running),
          modelSelect(running),
          finalAction(running),
          running
            ? h('button', { class: 'small danger', onclick: stop }, '■ Hentikan')
            : h('button', {
              class: 'ghost small danger', onclick: remove, disabled: Boolean(lockedJob()),
              title: lockedJob() ? 'Tidak bisa dihapus selama render final berjalan' : 'Hapus proyek ini',
            }, 'Hapus proyek')),
      );
      const lock = lockedJob();
      if (lock) {
        const pct = s.final.jobStatus === 'RENDERING' && s.final.progress ? ` ${Math.round(s.final.progress * 100)}%` : '';
        audioHint.replaceChildren(`🔒 Render final job #${lock} ${s.final.jobStatus === 'QUEUED' ? 'sedang antre' : `sedang dirender${pct}`}. Chat & hapus proyek dikunci sampai selesai atau dibatalkan · `,
          h('a', { href: '#/final' }, 'lihat Render Final Video →'));
        return;
      }
      const need = k.audio?.length ? ['🎙️ Audio yang dibutuhkan: ', ...k.audio.flatMap((a, i) => [i ? ', ' : '', h('code', {}, a)]), ' · klik 📎 atau tarik file ke sini'] : [];
      audioHint.replaceChildren(...need);
    }

    function finalAction(running) {
      const f = s.final || {};
      if (running) return null;
      const retry = f.jobId && ['FAILED', 'CANCELLED'].includes(f.jobStatus);
      if (f.jobId && !retry) {
        const label = f.jobPosted ? 'sudah tayang' : { QUEUED: 'antre', RENDERING: 'dirender', RENDERED: 'siap publish' }[f.jobStatus] || f.jobStatus || '';
        return h('a', { class: 'btn ghost small', href: '#/final', title: 'Lihat di Render Final Video' }, `🎞️ Job #${f.jobId}${label ? ` · ${label}` : ''}`);
      }
      if (retry) return h('button', { class: 'small primary', onclick: openFinalModal, title: `Job #${f.jobId} ${f.jobStatus === 'FAILED' ? 'gagal' : 'dibatalkan'}` }, '🔁 Coba render final lagi');
      if (!f.preview) return null;
      return h('button', { class: 'small primary', onclick: openFinalModal }, '🎞️ Render final');
    }

    async function openFinalModal() {
      if (!s) return;
      // status terbaru (caption/preview/job bisa berubah sejak polling terakhir)
      try {
        const r = await api(`/api/studio/sessions/${id}`);
        if (alive) apply(r.session);
      } catch { /* pakai data yang ada */ }
      const f = s.final || {};
      if (s.status === 'running') return notice('Claude masih bekerja. Tunggu sampai selesai.', 'err');
      const err = h('p', { class: 'small err', hidden: true });
      const cancel = h('button', { type: 'button', class: 'ghost', onclick: closeModal }, 'Batal');
      const ok = h('button', { type: 'button', class: 'primary' }, 'Ya, render final HD');
      const capBtn = h('button', { type: 'button', class: 'small' }, '📝 Buat caption');
      capBtn.addEventListener('click', async () => {
        capBtn.disabled = true;
        capBtn.textContent = 'Membuat caption…';
        err.hidden = true;
        try {
          const r = await api(`/api/studio/sessions/${id}/caption`, {});
          if (r.mode === 'claude') {
            closeModal();
            apply(r.session, true);
            notice('📝 Claude sedang membuat caption. Klik Render final lagi setelah selesai.');
            return;
          }
          apply(r.session, true);
          notice(`📝 Caption dibuat: ${r.caption.file}`, 'ok');
          closeModal();
          openFinalModal(); // buka ulang: caption sudah ada, tombol render aktif
        } catch (e) {
          err.textContent = e.message;
          err.hidden = false;
          capBtn.disabled = false;
          capBtn.textContent = '📝 Coba buat caption lagi';
        }
      });
      ok.addEventListener('click', async () => {
        ok.disabled = true;
        cancel.disabled = true;
        ok.textContent = f.hub ? 'Membungkus proyek (hub:pack)…' : 'Memasukkan ke antrean…';
        err.hidden = true;
        try {
          const r = await api(`/api/studio/sessions/${id}/final`, {});
          s = r.session;
          closeModal();
          await refresh(true);
          location.hash = '#/final';
          notice(`🎞️ "${r.job.title}" masuk antrean Render Final Video sebagai job #${r.job.id}. Chat proyeknya dikunci sampai selesai.`);
        } catch (e) {
          err.textContent = e.message;
          err.hidden = false;
          ok.disabled = false;
          cancel.disabled = false;
          ok.textContent = 'Coba lagi';
        }
      });
      showModal(h('div', { class: 'confirm-modal' },
        h('h2', {}, '🎞️ Render final HD?'),
        f.hub
          ? h('p', {}, 'Proyek ', h('code', {}, f.slug || '(slug belum diketahui)'), ' akan dibungkus dengan ', h('code', {}, 'hub:pack'),
            ' lalu masuk antrean ', h('b', {}, 'Render Final Video'), ' dan dirender HD 1080×1920 memakai GPU server.')
          : h('p', {}, 'Proyek ', h('code', {}, f.slug || '(slug belum diketahui)'), ' masuk antrean ', h('b', {}, 'Render Final Video'),
            '. Server menjalankan skrip render final skill-nya (HD) tanpa Claude, satu per satu sesuai antrean.'),
        h('p', { class: 'small' }, '🔒 Selama antre/dirender, chat dan tombol hapus proyek dikunci.'),
        h('p', { class: 'muted small' }, 'Setelah itu video bisa dipublish ke Facebook atau diantrekan. Render 4K tidak dipakai.'),
        f.preview ? null : h('p', { class: 'hint small' }, '⚠️ Belum ada video preview di proyek ini. Sebaiknya cek preview dulu.'),
        f.caption
          ? h('p', { class: 'muted small' }, '📝 Caption: ', h('code', {}, f.caption))
          : h('div', { class: 'caption-missing' },
            h('p', { class: 'small err' }, '⚠️ Caption belum ada, jadi render final belum bisa.'),
            capBtn),
        f.jobId && ['FAILED', 'CANCELLED'].includes(f.jobStatus)
          ? h('p', { class: 'hint small' }, `Job sebelumnya (#${f.jobId}) ${f.jobStatus === 'FAILED' ? 'gagal' : 'dibatalkan'}. Ini akan membuat job baru.`)
          : null,
        err,
        h('div', { class: 'actions' }, cancel, ok)));
      if (!f.caption) {
        ok.disabled = true;
        ok.title = 'Caption belum ada';
        cancel.focus();
      } else ok.focus();
    }

    function paintFiles() {
      const files = s.files.filter((f) => !f.missing);
      filesBox.replaceChildren(
        h('div', { class: 'card-head' }, h('b', {}, 'Berkas hasil'), h('span', { class: 'muted small' }, files.length)),
        files.length
          ? h('ul', { class: 'file-list' }, files.map((f) => h('li', {},
            h('a', { href: fileUrl(f.path, f.mtime), target: '_blank', rel: 'noopener', title: f.path },
              `${{ mp4: '🎬', mov: '🎬', webm: '🎬', png: '🖼️', jpg: '🖼️', jpeg: '🖼️', webp: '🖼️', wav: '🎵', mp3: '🎵', m4a: '🎵' }[extOf(f.path)] || '📄'} ${baseName(f.path)}`),
            h('span', { class: 'muted small clip' }, `${f.path.split('/').slice(0, -1).join('/')} · ${fmtSize(f.size)}`))))
          : h('p', { class: 'muted small' }, 'Naskah, lembar review, dan video yang disebut Claude akan muncul di sini.'),
      );
    }

    function paintLive() {
      const running = s.status === 'running';
      live.hidden = !running;
      clearInterval(tick);
      if (!running) return;
      const lastTool = [...s.messages].reverse().find((m) => m.role === 'tool');
      const step = h('span', { class: 'muted small clip' });
      const clock = h('b', { class: 'small' });
      const upd = () => {
        clock.textContent = fmtClock(Date.now() - (s.runStartedAt || Date.now()));
        step.textContent = lastTool ? ` · ${lastTool.text}` : ' · menyiapkan…';
      };
      upd();
      tick = setInterval(upd, 1000);
      live.replaceChildren(h('div', { class: 'typing' }, h('i'), h('i'), h('i')), h('span', { class: 'small' }, s.instanceId === 'opencode' ? 'AI sedang bekerja ' : 'Claude sedang bekerja '), clock, step);
    }

    function apply(next, forceScroll = false) {
      if (!alive) return;
      const first = !s;
      s = next;
      const last = s.messages[s.messages.length - 1];
      const nextSig = `${s.status}|${s.messages.length}|${last?.id}|${last?.text?.length}|${last?.error || ''}|${s.files.map((f) => `${f.path}:${f.mtime}`).join(',')}`;
      paintHead();
      paintLive();
      paintComposer();
      if (nextSig !== sig) {
        sig = nextSig;
        const nearBottom = msgs.scrollHeight - msgs.scrollTop - msgs.clientHeight < 120;
        // pertahankan video yang sedang diputar: jangan gambar ulang bila ada yang main
        const playing = [...msgs.querySelectorAll('video,audio')].some((v) => !v.paused);
        if (!playing || first) {
          msgs.replaceChildren(...groupMessages(s.messages).map(paintMessage));
          if (first || forceScroll || nearBottom) msgs.scrollTop = msgs.scrollHeight;
        }
        paintFiles();
      }
      schedule();
    }

    function schedule() {
      clearTimeout(timer);
      if (!alive) return;
      timer = setTimeout(poll, s?.status === 'running' ? 2000 : 15000);
    }

    async function poll() {
      if (!alive) return;
      if (document.hidden) return schedule();
      try {
        apply((await api(`/api/studio/sessions/${id}`)).session);
      } catch (err) {
        if (/tidak ditemukan/i.test(err.message)) {
          msgs.replaceChildren(h('div', { class: 'agent-empty' }, h('b', {}, 'Proyek tidak ditemukan'), h('a', { href: '#/continue' }, '← Semua proyek')));
          return;
        }
        schedule();
      }
    }

    async function stop() {
      if (!await askConfirm({
        icon: '■', title: 'Hentikan Claude?', text: 'Proses yang sedang berjalan dihentikan. Pekerjaan yang sudah tersimpan tetap ada, dan kamu bisa melanjutkan lewat chat.', ok: 'Hentikan', cancel: 'Kembali', danger: true,
      })) return;
      await api(`/api/studio/sessions/${id}/stop`, {}).catch((e) => notice(e.message, 'err'));
      setTimeout(poll, 600);
    }

    async function remove() {
      if (!await askConfirm({
        icon: '🗑️', title: 'Hapus proyek?',
        text: [`"${s.title}" dihapus dari daftar. Riwayat chat dan audio di inbox ikut terhapus.`, h('p', { class: 'hint small' }, 'File hasil di contents/ (naskah, video) TIDAK dihapus.')],
        ok: 'Hapus proyek', danger: true,
      })) return;
      try {
        await api(`/api/studio/sessions/${id}/delete`, {});
        notice('Proyek dihapus', 'ok');
        location.hash = '#/continue';
      } catch (err) {
        notice(err.message, 'err');
      }
    }

    Promise.all([loadStudioMeta().catch(() => null), api(`/api/studio/sessions/${id}`)])
      .then(([, r]) => apply(r.session, true))
      .catch((err) => msgs.replaceChildren(h('div', { class: 'agent-empty' }, h('b', {}, err.message), h('a', { href: '#/continue' }, '← Semua proyek'))));
    paintChips();
    requestAnimationFrame(autoGrow);

    return {
      update() { },
      destroy() {
        alive = false;
        clearTimeout(timer);
        clearInterval(tick);
      },
    };
  }

  // ---------- sidebar: submenu Generate Video bisa dilipat ----------
  const navGroup = document.querySelector('.nav-group');
  const navToggle = $('navToggle');
  function setSubmenuOpen(open, save = true) {
    if (!navGroup) return;
    navGroup.classList.toggle('collapsed', !open);
    navToggle?.setAttribute('aria-expanded', String(open));
    if (save) localStorage.setItem('hub.genOpen', open ? '1' : '0');
  }
  setSubmenuOpen(localStorage.getItem('hub.genOpen') !== '0', false);
  navToggle?.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    setSubmenuOpen(navGroup.classList.contains('collapsed'));
  });

  // ---------- sidebar: badge proyek Studio yang sedang dikerjakan ----------
  function renderAgentSubmenu() {
    const el = $('continueBadge');
    if (!el) return;
    const running = studio.sessions.filter((x) => x.status === 'running').length;
    el.hidden = !running;
    el.textContent = running;
  }
  loadStudioSessions().catch(() => { });

  // ---------- router & polling ----------
  function go() {
    let [name, ...args] = (location.hash.replace(/^#\/?/, '') || 'dashboard').split('/').map(decodeURIComponent);
    if (ALIASES[name]) {
      const fixed = `#/${[ALIASES[name], ...args].map(encodeURIComponent).join('/')}`;
      history.replaceState(null, '', fixed);
      name = ALIASES[name];
    }
    route = ROUTES[name] ? name : 'dashboard';
    const group = ROUTES[route].group;
    if (group === 'generate' && navGroup?.classList.contains('collapsed')) setSubmenuOpen(true, false);
    for (const a of document.querySelectorAll('.nav a[data-route]')) {
      a.classList.toggle('on', a.dataset.route === route);
      a.classList.toggle('parent-on', a.dataset.route === group);
    }
    renderAgentSubmenu();
    $('pageTitle').textContent = ROUTES[route].title;
    document.title = `${ROUTES[route].title} · Render Hub`;
    closeSidebar();
    page?.destroy?.();
    page = null;
    const view = $('view');
    view.replaceChildren();
    view.dataset.route = route;
    if (!state) return;
    page = ROUTES[route].build(view, args);
    window.scrollTo(0, 0);
  }

  async function refresh(force = false) {
    try {
      const next = await api('/api/state');
      const sig = JSON.stringify(next.jobs);
      const first = !state;
      state = next;
      const activeCount = state.jobs.filter((j) => ACTIVE.includes(j.status)).length;
      $('navBadge').hidden = !activeCount;
      $('navBadge').textContent = activeCount;
      $('genBadge').hidden = !activeCount;
      $('genBadge').textContent = activeCount;
      $('session').textContent = `Sesi sampai ${fmtDate(state.session.expiresAt)}${state.drive ? '' : ' · ⚠️ Drive belum terhubung'}`;
      if (first) return go();
      if (force || sig !== lastSig) {
        const typing = document.activeElement?.tagName === 'TEXTAREA' && $('modal').contains(document.activeElement);
        page?.update();
        if (modalUpdate && !typing) modalUpdate();
      }
      lastSig = sig;
    } catch (err) {
      if (err.message !== 'Sesi habis') notice(`Gagal memuat: ${err.message}`, 'err');
    }
  }

  // tinggi topbar bisa berubah (wrap di layar kecil); dipakai CSS halaman chat
  const topbar = document.querySelector('.topbar');
  if (topbar && 'ResizeObserver' in window) {
    new ResizeObserver(() => document.documentElement.style.setProperty('--topbar-h', `${topbar.offsetHeight}px`)).observe(topbar);
  }

  // sidebar mobile
  const openSidebar = () => { $('sidebar').classList.add('open'); $('scrim').hidden = false; };
  function closeSidebar() { $('sidebar').classList.remove('open'); $('scrim').hidden = true; }
  $('menuBtn').addEventListener('click', openSidebar);
  $('scrim').addEventListener('click', closeSidebar);

  $('logoutAll').addEventListener('click', async () => {
    if (!await askConfirm({
      icon: '🔒', title: 'Logout semua sesi?', text: 'Semua browser yang sedang login dikeluarkan, termasuk browser ini. Login lagi memakai token hari ini (/token di bot).', ok: 'Logout semua', danger: true,
    })) return;
    await api('/api/logout-all', {}).catch(() => { });
    location.href = '/';
  });

  window.addEventListener('hashchange', go);
  refresh();
  setInterval(() => !document.hidden && refresh(), 4000);
}