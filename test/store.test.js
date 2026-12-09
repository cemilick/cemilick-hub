import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from '../src/store.js';
import { addDays, todayIn } from '../src/time.js';

const TODAY = '2026-12-05';
const item = (n) => ({ chatId: '1', driveFileId: `file${n}`, caption: `cap ${n}` });

test('antrean kosong -> hari ini, berikutnya -> besok, lusa', () => {
  const s = createStore(':memory:');
  assert.equal(s.enqueue(item(1), TODAY).scheduledDate, TODAY);
  assert.equal(s.enqueue(item(2), TODAY).scheduledDate, '2026-12-06');
  assert.equal(s.enqueue(item(3), TODAY).scheduledDate, '2026-12-07');
});

test('jadwal terakhir sudah lewat -> hari ini', () => {
  const s = createStore(':memory:');
  s.enqueue(item(1), '2026-12-01');
  assert.equal(s.enqueue(item(2), TODAY).scheduledDate, TODAY);
});

test('enqueue mengembalikan state user ke IDLE', () => {
  const s = createStore(':memory:');
  s.setState('1', 'WAIT_CAPTION', 'file1');
  s.enqueue(item(1), TODAY);
  assert.deepEqual(s.getState('1'), { step: 'IDLE', driveFileId: null });
});

test('sudah tayang hari ini -> antrean baru ke besok dan claim berikutnya ditahan', () => {
  const s = createStore(':memory:');
  const a = s.enqueue(item(1), TODAY);
  const claimed = s.claimDue(TODAY);
  assert.equal(claimed.id, a.id);
  assert.equal(claimed.attempts, 1);
  s.markPosted(a.id, 'fb123', TODAY);

  // backlog dari kemarin tidak boleh ikut tayang hari ini
  const s2 = s.enqueue(item(2), TODAY);
  assert.equal(s2.scheduledDate, '2026-12-06');
  assert.equal(s.claimDue('2026-12-06')?.id, s2.id);
});

test('backlog beberapa hari hanya tayang 1 per hari', () => {
  const s = createStore(':memory:');
  s.enqueue(item(1), '2026-12-01');
  s.enqueue(item(2), '2026-12-01');
  const first = s.claimDue(TODAY);
  s.markPosted(first.id, 'fb1', TODAY);
  assert.equal(s.claimDue(TODAY), null);
});

test('item masa depan belum diambil', () => {
  const s = createStore(':memory:');
  s.enqueue(item(1), TODAY);
  s.enqueue(item(2), TODAY);
  const first = s.claimDue(TODAY);
  s.markFailed(first.id, 'x', 1);
  assert.equal(s.claimDue(TODAY), null, 'item #2 dijadwalkan besok');
});

test('gagal -> PENDING sampai batas percobaan, lalu FAILED; FAILED membebaskan slot dan bisa di-retry', () => {
  const s = createStore(':memory:');
  const a = s.enqueue(item(1), TODAY);
  s.claimDue(TODAY);
  assert.equal(s.markFailed(a.id, 'err1', 2), 'PENDING');
  s.claimDue(TODAY);
  assert.equal(s.markFailed(a.id, 'err2', 2), 'FAILED');

  // slot hari ini kosong lagi
  const b = s.enqueue(item(2), TODAY);
  assert.equal(b.scheduledDate, TODAY);

  assert.equal(s.retryItem(a.id, TODAY), '2026-12-06');
  assert.equal(s.retryItem(a.id, TODAY), null, 'sudah bukan FAILED');
});

test('recoverInterrupted menandai PROCESSING jadi FAILED', () => {
  const s = createStore(':memory:');
  const a = s.enqueue(item(1), TODAY);
  s.claimDue(TODAY);
  assert.deepEqual(s.recoverInterrupted().map((r) => r.id), [a.id]);
  assert.equal(s.listActive()[0].status, 'FAILED');
});

test('hapus hanya untuk PENDING/FAILED', () => {
  const s = createStore(':memory:');
  const a = s.enqueue(item(1), TODAY);
  s.claimDue(TODAY);
  assert.equal(s.deleteItem(a.id), false);
});

test('riwayat chat urut dan dibatasi', () => {
  const s = createStore(':memory:');
  for (let i = 0; i < 5; i++) s.addHistory('1', i % 2 ? 'assistant' : 'user', `m${i}`);
  assert.deepEqual(s.getHistory('1', 3).map((m) => m.content), ['m2', 'm3', 'm4']);
  s.clearHistory('1');
  assert.equal(s.getHistory('1', 3).length, 0);
});

test('helper tanggal', () => {
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  // 2026-12-05 17:30 UTC = 2026-12-06 00:30 WIB
  assert.equal(todayIn('Asia/Jakarta', new Date('2026-12-05T17:30:00Z')), '2026-12-06');
});
