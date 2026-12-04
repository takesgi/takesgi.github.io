// gas/Code.gs を Node でまねて動かすテスト：node gas/test_code.js
const fs = require('fs');
const vm = require('vm');

function makeEnv() {
  const sheets = {};
  const mails = [];
  const mkSheet = (name) => {
    const rows = [];
    const raw = [];
    return {
      name, rows, raw,
      appendRow: (r) => raw.push(r) && rows.push(r.map((v) => (typeof v === 'string' && v.startsWith("'")) ? v.slice(1) : v)),
      setFrozenRows: () => {},
      getDataRange: () => ({ getValues: () => rows.map((r) => r.slice()) }),
    };
  };
  const ss = {
    getSheetByName: (n) => sheets[n] || null,
    insertSheet: (n) => (sheets[n] = mkSheet(n)),
    getUrl: () => 'https://docs.google.com/spreadsheets/d/TEST',
  };
  const ctx = {
    SpreadsheetApp: { getActive: () => ss },
    ContentService: { MimeType: { JSON: 'json' }, createTextOutput: (t) => ({ t, setMimeType() { return this; } }) },
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock: () => {} }) },
    MailApp: { sendEmail: (to, subj, body) => mails.push({ to, subj, body }) },
    Utilities: { formatDate: (d, tz, f) => f === 'HH:mm' ? '10:00' : (f === 'yyyy-MM-dd' ? '2026-12-10' : '2026-12-04 19:00') },
    console,
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(__dirname + '/Code.gs', 'utf8') + '\nthis.SETTINGS = SETTINGS;', ctx);
  return { ctx, sheets, mails };
}

let fails = 0;
function ok(cond, label) { console.log((cond ? 'OK  ' : 'NG  ') + label); if (!cond) fails++; }
const post = (ctx, obj) => JSON.parse(ctx.doPost({ postData: { contents: JSON.stringify(obj) } }).t);
const get = (ctx) => JSON.parse(ctx.doGet({ parameter: { action: 'busy' } }).t);
const base = { date: '2026-12-10', start: '10:00', courseId: 'free', placeId: 'office', name: '山田 花子', phone: '090-1111-2222', email: 'a@example.com', note: '' };

{
  const { ctx, sheets, mails } = makeEnv();
  ctx.SETTINGS.OWNER_EMAIL = 'owner@example.com';
  const r1 = post(ctx, base);
  ok(r1.ok && r1.booking.id === 'EE-20261210-001', '1件目が記録され、申込番号 EE-20261210-001');
  ok(sheets['申込'].rows.length === 2 && sheets['申込'].rows[1][2] === '仮予約', '申込シートに「仮予約」で1行');
  ok(mails[0].to === 'owner@example.com', '竹中への知らせメールが届く');
  ok(mails.some((m) => m.to === 'a@example.com'), 'お客さんにも受付メール（既定 true）');
  const r2 = post(ctx, { ...base, start: '10:30', name: '別の人' });
  ok(!r2.ok && r2.taken, '重なる時間（10:30〜）は taken で断る');
  const r3 = post(ctx, { ...base, start: '11:00' });
  ok(r3.ok && r3.booking.id === 'EE-20261210-002', '続きの時間（11:00〜）は受ける・番号は002');
  const r4 = post(ctx, { ...base, start: '12:30', placeId: 'visit' });
  ok(!r4.ok && r4.taken, '出張は前後60分を空ける（11:00〜12:00 の直後12:30は不可）');
  const r5 = post(ctx, { ...base, start: '13:00', placeId: 'visit' });
  ok(r5.ok, '出張 13:00 は可（前の終わり12:00から60分）');
  const busy = get(ctx);
  ok(busy.ok && busy.bookings.length === 3, '空いていない時間を3件返す');
  ok(busy.bookings.every((b) => !('name' in b) && !('phone' in b) && !('email' in b)), '名前・電話・メールは返さない');
  sheets['申込'].rows[1][2] = 'キャンセル';
  ok(post(ctx, { ...base, start: '10:00', name: '次の人' }).ok, 'キャンセルにした枠は、また受けられる');
  sheets['受けない時間'].rows.push(['2026-12-11', '09:00', '12:00', '所用']);
  ok(post(ctx, { ...base, date: '2026-12-11', start: '11:00' }).taken, '受けない時間とは重ならない');
  ok(post(ctx, { ...base, date: '2026-12-11', start: '12:00' }).ok, '受けない時間の直後は受ける');
  ok(post(ctx, { ...base, website: 'http://spam' }).error === 'spam', '見えない欄が埋まっていたら受けない');
  ok(post(ctx, { ...base, courseId: 'xxx' }).error === 'course', '知らない講座は受けない');
  const n = post(ctx, { ...base, date: '2026-12-14', name: '=HYPERLINK("x")' });
  ok(n.ok && String(sheets['申込'].raw.slice(-1)[0][8]).startsWith("'="), '名前が = で始まっても計算式にならない');
}
{
  const { ctx, mails } = makeEnv();
  ctx.SETTINGS.OWNER_EMAIL = 'owner@example.com';
  ctx.SETTINGS.SEND_CUSTOMER_MAIL = true; // 既定も true
  post(ctx, base);
  ok(mails.length === 2 && mails[1].to === 'a@example.com' && mails[1].body.includes('仮予約'), 'SEND_CUSTOMER_MAIL=true ならお客さんにも受付メール');
}
console.log(fails ? fails + '件 NG' : '全部OK');
process.exit(fails ? 1 : 0);
