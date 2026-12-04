/**
 * e-education レッスン申込アプリ — Googleスプレッドシート側のプログラム（Google Apps Script）
 *
 * しくみ：
 *   - 申込のページ（GitHub Pages）から、空いていない時間を聞かれたら答える（doGet）
 *     → 名前・電話・メールは返さない。日付と時間と場所だけ
 *   - 申込が送られてきたら（doPost）
 *       1. 同時に2人が押しても困らないように、順番待ち（ロック）をかける
 *       2. その枠がまだ空いているか、スプレッドシートを見てもう一度確かめる
 *       3. 空いていれば「申込」シートに1行足し、竹中にメールで知らせる
 *   - 受けない時間は「受けない時間」シートに竹中が手で書く（日付・始まり・終わり・理由）
 *
 * 置き方は「設定手順書.md」を見てください。下の SETTINGS だけ書きかえます。
 */

const SETTINGS = {
  // 申込が来たら知らせるメールの宛先（たけさんが決める）
  OWNER_EMAIL: 'take@e-education-jp.net',
  // お客さんにも「受け付けました」のメールを自動で送るか（true/false。たけさんが決める）
  SEND_CUSTOMER_MAIL: true,
  // 出張のとき、前後に空ける時間（分）。画面側 js/data.js の PLACES と同じにする
  BUFFER_MINUTES: { office: 0, visit: 60, online: 0 },
  // 講座の長さ（分）。画面側 js/data.js の COURSES と同じにする
  COURSE_MINUTES: { free: 60, beginner: 60, intermediate: 60, advanced: 60, master: 60 },
  COURSE_NAMES: { free: '初回無料相談', beginner: '初級', intermediate: '中級', advanced: '上級', master: '最上級' },
  PLACE_NAMES: { office: '事務所', visit: '出張', online: 'オンライン（Zoom）' },
  SCHOOL_NAME: 'e-education',
  PHONE: '090-2061-0749（平日9:00〜18:00）',
  EMAIL: 'take@e-education-jp.net',
};

const SHEET_BOOKINGS = '申込';
const SHEET_BLOCKS = '受けない時間';
const HEADERS = ['受付日時', '申込番号', '状態', '日付', '始まり', '終わり', '講座', '場所', 'お名前', '電話', 'メール', 'ご要望', '講座ID', '場所ID'];

// ---------- 入口 ----------

function doGet(e) {
  const action = (e && e.parameter && e.parameter.action) || 'busy';
  if (action !== 'busy') return json({ ok: false, error: 'unknown action' });
  return json({ ok: true, bookings: busyBookings(), blocks: blocks() });
}

function doPost(e) {
  let draft;
  try {
    draft = JSON.parse(e.postData.contents);
  } catch (err) {
    return json({ ok: false, error: 'bad request' });
  }
  const problem = check(draft);
  if (problem) return json({ ok: false, error: problem });

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) return json({ ok: false, error: 'busy' });
  try {
    if (!isFree(draft)) return json({ ok: false, taken: true });
    const booking = save(draft);
    notifyOwner(booking);
    if (SETTINGS.SEND_CUSTOMER_MAIL && booking.email) notifyCustomer(booking);
    return json({ ok: true, booking: { id: booking.id, date: booking.date, start: booking.start, end: booking.end } });
  } finally {
    lock.releaseLock();
  }
}

// ---------- 中身 ----------

function json(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function sheet(name) {
  const ss = SpreadsheetApp.getActive();
  let sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    if (name === SHEET_BOOKINGS) sh.appendRow(HEADERS);
    if (name === SHEET_BLOCKS) sh.appendRow(['日付', '始まり', '終わり', '理由']);
    sh.setFrozenRows(1);
  }
  return sh;
}

// セルの値を 'YYYY-MM-DD' / 'HH:MM' の文字にそろえる（スプレッドシートが日付や時刻に変えてしまうため）
function asDate(v) {
  if (v instanceof Date) return Utilities.formatDate(v, 'Asia/Tokyo', 'yyyy-MM-dd');
  return String(v).trim();
}
function asTime(v) {
  if (v instanceof Date) return Utilities.formatDate(v, 'Asia/Tokyo', 'HH:mm');
  const s = String(v).trim();
  return /^\d:\d\d$/.test(s) ? '0' + s : s;
}
function toMin(t) { const p = t.split(':'); return Number(p[0]) * 60 + Number(p[1]); }
function toTime(m) { return ('0' + Math.floor(m / 60)).slice(-2) + ':' + ('0' + (m % 60)).slice(-2); }

// 有効な申込（キャンセル以外）の、日付・時間・場所だけ
function busyBookings() {
  const rows = sheet(SHEET_BOOKINGS).getDataRange().getValues().slice(1);
  return rows
    .filter((r) => r[1] && String(r[2]) !== 'キャンセル')
    .map((r) => ({ date: asDate(r[3]), start: asTime(r[4]), end: asTime(r[5]), courseId: String(r[12]), placeId: String(r[13]) }));
}

function blocks() {
  const rows = sheet(SHEET_BLOCKS).getDataRange().getValues().slice(1);
  return rows
    .filter((r) => r[0] && r[1] && r[2])
    .map((r) => ({ date: asDate(r[0]), start: asTime(r[1]), end: asTime(r[2]), reason: String(r[3] || '') }));
}

function check(d) {
  if (!d || typeof d !== 'object') return 'bad request';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d.date || '')) return 'date';
  if (!/^\d{2}:\d{2}$/.test(d.start || '')) return 'start';
  if (!SETTINGS.COURSE_MINUTES[d.courseId]) return 'course';
  if (!(d.placeId in SETTINGS.BUFFER_MINUTES)) return 'place';
  if (!d.name || String(d.name).length > 60) return 'name';
  if (!d.phone || String(d.phone).length > 30) return 'phone';
  if (d.email && String(d.email).length > 120) return 'email';
  if (d.note && String(d.note).length > 1000) return 'note';
  if (d.website) return 'spam'; // 人には見えない欄。機械が入れたら受けない
  return '';
}

// 前後の空き時間も含めて、ほかの申込・受けない時間と重ならないか
function isFree(d) {
  const minutes = SETTINGS.COURSE_MINUTES[d.courseId];
  const buf = SETTINGS.BUFFER_MINUTES[d.placeId];
  const s = toMin(d.start) - buf;
  const e = toMin(d.start) + minutes + buf;
  const clash = (os, oe) => s < oe && os < e;
  const hitBooking = busyBookings().some((b) => {
    if (b.date !== d.date) return false;
    const ob = SETTINGS.BUFFER_MINUTES[b.placeId] || 0;
    return clash(toMin(b.start) - ob, toMin(b.end) + ob);
  });
  if (hitBooking) return false;
  return !blocks().some((b) => b.date === d.date && clash(toMin(b.start), toMin(b.end)));
}

function save(d) {
  const sh = sheet(SHEET_BOOKINGS);
  const head = 'EE-' + d.date.replace(/-/g, '') + '-';
  const used = sh.getDataRange().getValues().slice(1).filter((r) => String(r[1]).indexOf(head) === 0).length;
  const id = head + ('00' + (used + 1)).slice(-3);
  const end = toTime(toMin(d.start) + SETTINGS.COURSE_MINUTES[d.courseId]);
  const now = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd HH:mm');
  // 先頭が = + - @ の文字は、計算式として読まれないように ' をつける
  const safe = (v) => { const s = String(v || ''); return /^[=+\-@]/.test(s) ? "'" + s : s; };
  sh.appendRow([now, id, '仮予約', "'" + d.date, "'" + d.start, "'" + end,
    SETTINGS.COURSE_NAMES[d.courseId], SETTINGS.PLACE_NAMES[d.placeId],
    safe(d.name), "'" + String(d.phone), safe(d.email), safe(d.note), d.courseId, d.placeId]);
  return { id, date: d.date, start: d.start, end, courseId: d.courseId, placeId: d.placeId,
    name: String(d.name), phone: String(d.phone), email: String(d.email || ''), note: String(d.note || '') };
}

function notifyOwner(b) {
  const body = [
    '新しい申込が届きました（仮予約）。',
    '',
    '申込番号：' + b.id,
    '日時：' + b.date + ' ' + b.start + '〜' + b.end,
    '講座：' + SETTINGS.COURSE_NAMES[b.courseId],
    '場所：' + SETTINGS.PLACE_NAMES[b.placeId],
    'お名前：' + b.name,
    '電話：' + b.phone,
    'メール：' + (b.email || '（なし）'),
    'ご要望：' + (b.note || '（なし）'),
    '',
    'お客さんには「1営業日以内に確定のご連絡をします」と表示しています。',
    '確定したら、スプレッドシートの「状態」を「確定」に、お断りするときは「キャンセル」にしてください（キャンセルにすると、その時間がまた選べるようになります）。',
    SpreadsheetApp.getActive().getUrl(),
  ].join('\n');
  MailApp.sendEmail(SETTINGS.OWNER_EMAIL, '【申込】' + b.date + ' ' + b.start + ' ' + SETTINGS.COURSE_NAMES[b.courseId] + '（' + b.name + ' 様）', body);
}

function notifyCustomer(b) {
  const body = [
    b.name + ' 様',
    '',
    SETTINGS.SCHOOL_NAME + 'の竹中です。お申し込みを受け付けました（まだ仮予約です）。',
    '1営業日以内に、確定のご連絡をお電話またはメールでいたします。',
    '',
    '■申込番号　' + b.id,
    '■日時　' + b.date + ' ' + b.start + '〜' + b.end,
    '■講座　' + SETTINGS.COURSE_NAMES[b.courseId],
    '■場所　' + SETTINGS.PLACE_NAMES[b.placeId],
    '',
    'ご不明な点は、お電話（' + SETTINGS.PHONE + '）か、このメールへの返信でお知らせください。',
    'このメールに心当たりがない場合は、お手数ですがお知らせください。',
  ].join('\n');
  MailApp.sendEmail(b.email, '【' + SETTINGS.SCHOOL_NAME + '】お申し込みを受け付けました（仮予約）', body);
}

// 置いたあとに1回だけ実行：シートを作り、メールを送る許可を出す（設定手順書の手順4）
function setup() {
  sheet(SHEET_BOOKINGS);
  sheet(SHEET_BLOCKS);
  MailApp.sendEmail(SETTINGS.OWNER_EMAIL, '【申込アプリ】知らせのメールのテスト', '申込アプリの知らせメールが届くか確かめるテストです。');
}
