// =============================================================
// js/store.js — 申込をGoogleスプレッドシート（Apps Script）に送る【本番版】
// 見本版（yoyaku-demo）はブラウザの中に保存していたが、本番版は
//   - ページを開いたときに、空いていない時間（日付・時間・場所だけ）を受け取る（fetchBusy）
//   - 「この内容で申し込む」で、申込をスプレッドシートに送る（submit）
// 名前・電話・メールはブラウザに残さない。
// ほかのファイル（availability.js など）は、これまでどおり load() で records を受け取る。
// =============================================================

const Store = (function () {
  let records = { version: DATA_VERSION, bookings: [], blocks: [] };
  let loaded = false;

  function load() { return records; }
  function save() { /* 本番版はブラウザに保存しない */ }
  function isLoaded() { return loaded; }

  // 受け取った形を、空きの計算（availability.js）が読む形にそろえる
  function apply(data) {
    records = {
      version: DATA_VERSION,
      bookings: (data.bookings || []).map((b, i) => ({
        id: 'busy-' + i, date: b.date, start: b.start, end: b.end,
        courseId: b.courseId, placeId: b.placeId, status: 'active',
      })),
      blocks: (data.blocks || []).map((b, i) => ({
        id: 'block-' + i, date: b.date, start: b.start, end: b.end, reason: b.reason || '',
      })),
    };
    loaded = true;
  }

  async function fetchBusy() {
    const res = await fetch(LIVE.submitUrl + '?action=busy', { method: 'GET' });
    const data = await res.json();
    if (!data.ok) throw new Error('busy');
    apply(data);
    return records;
  }

  // 申込を送る。text/plain で送るのは、ブラウザの事前確認（CORS）を起こさないため
  async function submit(draft) {
    const body = JSON.stringify({
      date: draft.date, start: draft.start, courseId: draft.courseId, placeId: draft.placeId,
      name: draft.name, phone: draft.phone, email: draft.email, note: draft.note || '',
      website: draft.website || '',
    });
    const res = await fetch(LIVE.submitUrl, {
      method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body,
    });
    const data = await res.json();
    if (data.ok) {
      const c = Availability.findCourse(draft.courseId);
      return { ok: true, booking: { ...draft, id: data.booking.id, end: data.booking.end || Availability.toTime(Availability.toMinutes(draft.start) + c.minutes) } };
    }
    if (data.taken) {
      try { await fetchBusy(); } catch (e) { /* 読み直せなくても案内は出す */ }
      return { ok: false, message: TAKEN_MESSAGE };
    }
    return { ok: false, error: data.error || 'error' };
  }

  // テスト（tests/）用：受け取ったことにして records を入れる
  function setForTest(data) { apply(data); }

  return { load, save, isLoaded, fetchBusy, submit, setForTest };
})();
