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
  // ウェブアプリのURL（デプロイの「…/exec」）。運営側のアドレスをメールで送るときに使う
  WEBAPP_URL: 'https://script.google.com/macros/s/AKfycbwv9N5dWx7EYgIun-ChkX0VU4rydcnN-H1hMxe8sJ_4eyGGrEdTr2jrGiLFusOj-MhseQ/exec',
};

const SHEET_BOOKINGS = '申込';
const SHEET_BLOCKS = '受けない時間';
const HEADERS = ['受付日時', '申込番号', '状態', '日付', '始まり', '終わり', '講座', '場所', 'お名前', '電話', 'メール', 'ご要望', '講座ID', '場所ID'];

// ---------- 入口 ----------

function doGet(e) {
  const action = (e && e.parameter && e.parameter.action) || 'busy';
  if (action === 'admin') return adminPage(e);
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

// =============================================================
// 運営側の画面（たけさん専用）— 2026-12-04 追加
//   開き方：ウェブアプリのURL のうしろに ?action=admin&key=合いことば
//   合いことばは setupAdmin() を1回実行すると作られ、take@ にメールで届く
//   合いことばを知らない人が開いても、何も見えない
// =============================================================

function adminKey() {
  return PropertiesService.getScriptProperties().getProperty('ADMIN_KEY') || '';
}
function okKey(key) {
  const k = adminKey();
  return !!k && key === k;
}

// 1回だけ実行：合いことばを作り、運営側のアドレスをメールで送る（作り直すと前のアドレスは使えなくなる）
function setupAdmin() {
  const key = Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '').slice(0, 8);
  PropertiesService.getScriptProperties().setProperty('ADMIN_KEY', key);
  const url = SETTINGS.WEBAPP_URL + '?action=admin&key=' + key;
  MailApp.sendEmail(SETTINGS.OWNER_EMAIL, '【申込アプリ】運営側の画面のアドレス（人に教えないでください）',
    '運営側の画面のアドレスです。スマホで開いて、ホーム画面に追加してください。\n\n' + url +
    '\n\nこのアドレスを知っている人は、申込の一覧（お名前・電話・メール）を見られます。人に教えないでください。\n' +
    '漏れたかもしれないときは、Apps Script で setupAdmin をもう一度実行すると、新しいアドレスに変わります。');
  Logger.log(url);
}

function adminPage(e) {
  const key = (e && e.parameter && e.parameter.key) || '';
  if (!okKey(key)) {
    return HtmlService.createHtmlOutput('<p style="font-family:sans-serif;padding:24px">このページは開けません。</p>');
  }
  return HtmlService.createHtmlOutput(ADMIN_HTML.replace('__KEY__', key))
    .setTitle('e-edu申込 運営')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

function adminList(key, withPast) {
  if (!okKey(key)) throw new Error('key');
  const today = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd');
  const rows = sheet(SHEET_BOOKINGS).getDataRange().getValues();
  const bookings = [];
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    if (!r[1]) continue;
    const b = { row: i + 1, received: asDate(r[0]) === String(r[0]) ? String(r[0]) : Utilities.formatDate(r[0], 'Asia/Tokyo', 'yyyy-MM-dd HH:mm'),
      id: String(r[1]), status: String(r[2]), date: asDate(r[3]), start: asTime(r[4]), end: asTime(r[5]),
      course: String(r[6]), place: String(r[7]), name: String(r[8]), phone: String(r[9]), email: String(r[10]), note: String(r[11]) };
    if (withPast || b.date >= today) bookings.push(b);
  }
  bookings.sort((a, b) => (a.date + a.start).localeCompare(b.date + b.start));
  const brows = sheet(SHEET_BLOCKS).getDataRange().getValues();
  const blocksOut = [];
  for (let i = 1; i < brows.length; i++) {
    const r = brows[i];
    if (!r[0]) continue;
    const b = { row: i + 1, date: asDate(r[0]), start: asTime(r[1]), end: asTime(r[2]), reason: String(r[3] || '') };
    if (withPast || b.date >= today) blocksOut.push(b);
  }
  blocksOut.sort((a, b) => (a.date + a.start).localeCompare(b.date + b.start));
  return { today, bookings, blocks: blocksOut };
}

function adminSetStatus(key, row, id, status) {
  if (!okKey(key)) throw new Error('key');
  if (['仮予約', '確定', 'キャンセル'].indexOf(status) < 0) throw new Error('status');
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const sh = sheet(SHEET_BOOKINGS);
    if (String(sh.getRange(row, 2).getValue()) !== id) throw new Error('行が動きました。読み直してください');
    sh.getRange(row, 3).setValue(status);
  } finally { lock.releaseLock(); }
  return true;
}

function adminAddBlock(key, b) {
  if (!okKey(key)) throw new Error('key');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(b.date) || !/^\d{2}:\d{2}$/.test(b.start) || !/^\d{2}:\d{2}$/.test(b.end) || b.start >= b.end) throw new Error('日付と時間を確かめてください');
  sheet(SHEET_BLOCKS).appendRow(["'" + b.date, "'" + b.start, "'" + b.end, String(b.reason || '').slice(0, 100)]);
  return true;
}

function adminDeleteBlock(key, row, date, start) {
  if (!okKey(key)) throw new Error('key');
  const sh = sheet(SHEET_BLOCKS);
  const r = sh.getRange(row, 1, 1, 2).getValues()[0];
  if (asDate(r[0]) !== date || asTime(r[1]) !== start) throw new Error('行が動きました。読み直してください');
  sh.deleteRow(row);
  return true;
}

const ADMIN_HTML = `<!DOCTYPE html><html><head><base target="_top"><meta charset="utf-8">
<style>
*{box-sizing:border-box}body{margin:0;font-family:-apple-system,'Hiragino Sans','Noto Sans JP',sans-serif;background:#f3f5f9;color:#14213d;font-size:16px}
header{background:#0f1f3d;color:#fff;padding:14px 16px;position:sticky;top:0;z-index:2}
header b{color:#f5b700}header small{display:block;color:#cfe0ff;font-size:12px}
.tabs{display:flex;gap:8px;padding:10px 12px}.tabs button{flex:1;padding:10px;border:0;border-radius:10px;background:#dfe6f3;font-size:15px;font-weight:700}
.tabs button.on{background:#f5b700;color:#0f1f3d}
main{padding:0 12px 40px}.day{margin:14px 0 6px;font-weight:800;color:#0f1f3d}
.card{background:#fff;border-radius:14px;padding:12px 14px;margin-bottom:10px;box-shadow:0 1px 3px rgba(0,0,0,.08)}
.row1{display:flex;justify-content:space-between;align-items:center;font-weight:800;font-size:17px}
.badge{font-size:12px;padding:3px 9px;border-radius:99px;font-weight:700}
.b-仮予約{background:#fff3c4;color:#7a5600}.b-確定{background:#d6f5de;color:#14632b}.b-キャンセル{background:#eee;color:#777}
.meta{color:#445;font-size:14px;margin-top:4px;line-height:1.6}.note{background:#f6f7fb;border-radius:8px;padding:6px 8px;margin-top:6px;font-size:14px}
.acts{display:flex;gap:8px;flex-wrap:wrap;margin-top:10px}.acts a,.acts button{flex:1;min-width:30%;text-align:center;padding:10px 6px;border-radius:10px;border:0;font-size:14px;font-weight:700;text-decoration:none}
.tel{background:#0f1f3d;color:#fff}.mail{background:#dfe6f3;color:#0f1f3d}.ok{background:#1f8a43;color:#fff}.ng{background:#fff;color:#b3261e;border:1px solid #e3b4b0 !important}.back{background:#fff;color:#445;border:1px solid #ccd !important}
.cancelled{opacity:.55}.empty{color:#667;padding:20px 4px}
form{background:#fff;border-radius:14px;padding:12px 14px;margin:12px 0;display:grid;gap:8px}form label{font-size:13px;color:#445}
input{width:100%;padding:9px;font-size:16px;border:1px solid #ccd;border-radius:8px}.grid2{display:grid;grid-template-columns:1fr 1fr;gap:8px}
.add{background:#0f1f3d;color:#fff;border:0;border-radius:10px;padding:11px;font-weight:800;font-size:15px}
.tools{display:flex;justify-content:space-between;align-items:center;font-size:13px;color:#445;margin-top:4px}
#msg{position:fixed;left:12px;right:12px;bottom:14px;background:#0f1f3d;color:#fff;padding:12px;border-radius:12px;display:none;text-align:center}
</style></head><body>
<header><b>e-edu申込</b> 運営<small>申込の確定・キャンセルと、受けない時間の登録</small></header>
<div class="tabs"><button id="t1" class="on" onclick="tab(1)">申込</button><button id="t2" onclick="tab(2)">受けない時間</button></div>
<main><div class="tools"><label><input type="checkbox" id="past" style="width:auto" onchange="load()"> 過去も見る</label><button onclick="load()" style="border:0;background:none;color:#0f1f3d;font-weight:700">↻ 読み直す</button></div>
<div id="p1"></div><div id="p2" style="display:none"></div></main><div id="msg"></div>
<script>
const KEY='__KEY__';let D=null;
const W=['日','月','火','水','木','金','土'];
function esc(s){return String(s||'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}
function dlabel(d){const t=new Date(d+'T00:00:00+09:00');return d.slice(5).replace('-','/')+'（'+W[t.getDay()]+'）'}
function msg(t){const m=document.getElementById('msg');m.textContent=t;m.style.display='block';setTimeout(()=>m.style.display='none',2500)}
function tab(n){document.getElementById('t1').className=n==1?'on':'';document.getElementById('t2').className=n==2?'on':'';document.getElementById('p1').style.display=n==1?'':'none';document.getElementById('p2').style.display=n==2?'':'none'}
function call(fn,...a){return new Promise((ok,ng)=>google.script.run.withSuccessHandler(ok).withFailureHandler(e=>{msg('うまくいきませんでした：'+e.message);ng(e)})[fn](KEY,...a))}
async function load(){D=await call('adminList',document.getElementById('past').checked);draw()}
function draw(){
 let h='',last='';
 if(!D.bookings.length)h='<p class="empty">申込はまだありません。</p>';
 D.bookings.forEach(b=>{
  if(b.date!==last){h+='<div class="day">'+dlabel(b.date)+(b.date===D.today?' きょう':'')+'</div>';last=b.date}
  const tel=b.phone.replace(/[^0-9+]/g,'');
  h+='<div class="card '+(b.status==='キャンセル'?'cancelled':'')+'"><div class="row1"><span>'+esc(b.start)+'〜'+esc(b.end)+'　'+esc(b.name)+' 様</span><span class="badge b-'+esc(b.status)+'">'+esc(b.status)+'</span></div>'+
  '<div class="meta">'+esc(b.course)+'／'+esc(b.place)+'<br>'+esc(b.id)+'　受付 '+esc(b.received)+'</div>'+(b.note?'<div class="note">'+esc(b.note)+'</div>':'')+
  '<div class="acts"><a class="tel" href="tel:'+esc(tel)+'">📞 電話</a>'+(b.email?'<a class="mail" href="mailto:'+esc(b.email)+'?subject='+encodeURIComponent('【e-education】お申し込みの件（'+b.id+'）')+'">✉ メール</a>':'')+'</div>'+
  '<div class="acts">'+(b.status!=='確定'?'<button class="ok" onclick="st('+b.row+',\\''+b.id+'\\',\\'確定\\')">確定にする</button>':'')+
  (b.status!=='キャンセル'?'<button class="ng" onclick="st('+b.row+',\\''+b.id+'\\',\\'キャンセル\\')">キャンセル</button>':'<button class="back" onclick="st('+b.row+',\\''+b.id+'\\',\\'仮予約\\')">仮予約に戻す</button>')+'</div></div>'});
 document.getElementById('p1').innerHTML=h;
 let g='<form onsubmit="addB(event)"><b>受けない時間を足す</b><label>日付<input type="date" id="bd" required></label><div class="grid2"><label>始まり<input type="time" id="bs" value="09:00" required></label><label>終わり<input type="time" id="be" value="18:00" required></label></div><label>理由（自分だけが見ます）<input id="br" placeholder="例：議会"></label><button class="add">足す</button></form>';
 if(!D.blocks.length)g+='<p class="empty">受けない時間はありません。</p>';
 D.blocks.forEach(b=>{g+='<div class="card"><div class="row1"><span>'+dlabel(b.date)+' '+esc(b.start)+'〜'+esc(b.end)+'</span></div><div class="meta">'+esc(b.reason)+'</div><div class="acts"><button class="ng" onclick="delB('+b.row+',\\''+b.date+'\\',\\''+b.start+'\\')">削除</button></div></div>'});
 document.getElementById('p2').innerHTML=g;
}
async function st(row,id,s){if(!confirm(id+' を「'+s+'」にします。よろしいですか？'))return;await call('adminSetStatus',row,id,s);msg('「'+s+'」にしました');load()}
async function addB(e){e.preventDefault();await call('adminAddBlock',{date:bd.value,start:bs.value,end:be.value,reason:br.value});msg('足しました');load()}
async function delB(row,d,s){if(!confirm(dlabel(d)+' '+s+'〜 を削除します。よろしいですか？'))return;await call('adminDeleteBlock',row,d,s);msg('削除しました');load()}
load();
</script></body></html>`;
