/**
 * 認養計畫 · 雲端登記（Google 表單 + Apps Script）
 * 適用：產線改善認養版、星圖像素認養版（每個活動請各建一份專案與一份表單）
 *
 *  - claim  ：領證時由伺服器核發「唯一」證書編號，並把這筆認養寫入 Google 表單的回應
 *  - lookup ：用「證書編號 + 姓名」查詢已登記的認養紀錄
 *
 * 唯一性：編號來自存放在指令碼屬性中的流水號，每次核發前以 LockService 鎖定、先加一再使用，
 *         因此不會重複，即使刪除表單回應，編號也不會被重新使用。
 */

// ★ 1. 貼上你的 Google 表單 ID（表單編輯網址 .../forms/d/【這一段】/edit）
const FORM_ID = '1Z2dhUYlpzs0z0nqYZUnXaEEbE79JGBZEkwA-vzyTK84';
// 時區（顯示在證書上的認養日期）
const TZ = 'Asia/Taipei';
// 表單題目：標題只要「等於或包含」下列任一名稱即可（建議 4 題皆為簡答；資訊可用段落）
const TITLE = {
  id:   ['證書編號'],
  name: ['姓名'],
  uid:  ['廠域代碼', '像素代碼', '活動代碼', '代碼'],
  info: ['廠域資訊', '像素資訊', '活動資訊', '資訊']
};
const NAME_RE = /^[\p{Script=Han}A-Za-z][\p{Script=Han}A-Za-z .·'’\-]{0,27}$/u;

function doGet(e) {
  const p = (e && e.parameter) || {};
  let out;
  try {
    if (p.action === 'claim') out = claim_(p);
    else if (p.action === 'lookup') out = lookup_(p);
    else out = { ok: true, msg: 'adoption api ready' };
  } catch (err) {
    out = { ok: false, error: String((err && err.message) || err) };
  }
  const text = JSON.stringify(out);
  const cb = p.callback;
  if (cb && /^[\w$.]+$/.test(cb)) {
    return ContentService.createTextOutput(cb + '(' + text + ')')
      .setMimeType(ContentService.MimeType.JAVASCRIPT);
  }
  return ContentService.createTextOutput(text).setMimeType(ContentService.MimeType.JSON);
}

function norm_(s) { return String(s || '').normalize('NFKC').trim().toLowerCase(); }
function pad_(n, w) { return String(n).padStart(w, '0'); }
function check_(n) { return pad_((n * 7 + 3) % 97, 2); }          // 防輸入錯誤的檢查碼
function makeId_(n) { return pad_(n, 6) + check_(n); }            // 8 位數：6 位流水號 + 2 位檢查碼

/** 依題目標題找題目：先完全相符，找不到再找「標題包含關鍵字」的題目。 */
function findItem_(form, titles) {
  const items = form.getItems();
  let hit = null;
  titles.forEach(function (t) {
    items.forEach(function (i) { if (!hit && norm_(i.getTitle()) === norm_(t)) hit = i; });
  });
  if (hit) return hit;
  titles.forEach(function (t) {
    items.forEach(function (i) { if (!hit && norm_(i.getTitle()).indexOf(norm_(t)) >= 0) hit = i; });
  });
  return hit;
}
function getBy_(m, titles) {
  for (let a = 0; a < titles.length; a++) { const t = norm_(titles[a]); if (m[t] !== undefined) return m[t]; }
  for (let a = 0; a < titles.length; a++) {
    const t = norm_(titles[a]);
    for (const k in m) { if (k.indexOf(t) >= 0) return m[k]; }
  }
  return '';
}

function claim_(p) {
  if (FORM_ID.indexOf('請貼上') === 0) throw new Error('尚未設定表單 ID');
  const name = String(p.name || '').trim();
  const uid = String(p.uid || '').trim();
  const info = String(p.info || '').slice(0, 300);
  if (!NAME_RE.test(name)) throw new Error('姓名格式不正確');
  if (!/^\d{1,8}$/.test(uid)) throw new Error('代碼不正確');

  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const props = PropertiesService.getScriptProperties();
    const n = Number(props.getProperty('SEQ') || '0') + 1;
    if (n > 999999) throw new Error('編號已用盡');
    props.setProperty('SEQ', String(n));            // 先加一再使用：就算後面失敗，也不會重複核發
    const id = makeId_(n);
    const date = Utilities.formatDate(new Date(), TZ, 'yyyy / MM / dd');

    submitToForm_(id, name, uid, info);

    try {                                           // 快速查詢索引（失敗也沒關係，查詢會改掃描表單）
      props.setProperty('R' + pad_(n, 6), JSON.stringify({ n: norm_(name), name: name, u: uid, d: date }));
    } catch (e) {}
    return { ok: true, id: id, date: date };
  } finally {
    lock.releaseLock();
  }
}

function submitToForm_(id, name, uid, info) {
  const form = FormApp.openById(FORM_ID);
  const found = form.getItems().map(function (it) { return it.getTitle(); });
  const resp = form.createResponse();
  [[TITLE.id, id], [TITLE.name, name], [TITLE.uid, uid], [TITLE.info, info]].forEach(function (pair) {
    const it = findItem_(form, pair[0]);
    if (!it) throw new Error('表單缺少題目「' + pair[0][0] + '」（此表單目前的題目：' + (found.join('、') || '無') + '）。請確認 FORM_ID 是否為正確的表單');
    const type = it.getType();
    const ir = (type === FormApp.ItemType.PARAGRAPH_TEXT)
      ? it.asParagraphTextItem().createResponse(pair[1])
      : it.asTextItem().createResponse(pair[1]);
    resp.withItemResponse(ir);
  });
  resp.submit();
}

function lookup_(p) {
  const id = String(p.id || '').replace(/\D/g, '');
  const name = norm_(p.name);
  if (id.length !== 8 || !name) return { ok: false, error: 'not_found' };
  const n = Number(id.slice(0, 6));
  if (check_(n) !== id.slice(6)) return { ok: false, error: 'not_found' };

  const raw = PropertiesService.getScriptProperties().getProperty('R' + id.slice(0, 6));
  if (raw) {
    const r = JSON.parse(raw);
    if (r.n === name) return { ok: true, id: id, name: r.name, uid: r.u, date: r.d };
    return { ok: false, error: 'not_found' };
  }
  const hit = scan_(id, name);                      // 索引不存在時，改掃描表單回應
  return hit || { ok: false, error: 'not_found' };
}

function scan_(id, name) {
  const rs = FormApp.openById(FORM_ID).getResponses();
  for (let i = rs.length - 1; i >= 0; i--) {
    const m = {};
    rs[i].getItemResponses().forEach(function (ir) { m[norm_(ir.getItem().getTitle())] = String(ir.getResponse()); });
    if (getBy_(m, TITLE.id) === id && norm_(getBy_(m, TITLE.name)) === name) {
      return { ok: true, id: id, name: getBy_(m, TITLE.name), uid: getBy_(m, TITLE.uid),
               date: Utilities.formatDate(rs[i].getTimestamp(), TZ, 'yyyy / MM / dd') };
    }
  }
  return null;
}

/** 第一次部署前，在編輯器選這個函式按「執行」，完成授權並檢查表單。 */
function setup() {
  if (FORM_ID.indexOf('請貼上') === 0) throw new Error('請先填入 FORM_ID');
  const form = FormApp.openById(FORM_ID);
  Logger.log('表單名稱：' + form.getTitle());
  Logger.log('表單目前的題目：' + form.getItems().map(function (i) { return '「' + i.getTitle() + '」'; }).join('、'));
  Object.keys(TITLE).forEach(function (k) {
    if (!findItem_(form, TITLE[k])) throw new Error('表單缺少題目：' + TITLE[k][0] + '（請看「執行記錄」中列出的目前題目）');
  });
  if (!form.isAcceptingResponses()) throw new Error('表單目前「不接受回覆」，請到表單的「回覆」分頁開啟「接受回覆」');
  Logger.log('設定正確，可以部署。');
}
