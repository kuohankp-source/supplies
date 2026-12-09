/* 備品管理系統 v3：前端（Firebase 版）
 * 手機直接讀寫 Cloud Firestore；誰能讀寫完全由安全規則（firebase/firestore.rules）把關。
 * 寫入邏輯（整批送出、沖銷、綁定）在 ops.js，網頁與自動測試共用。 */
import { initializeApp } from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js';
import {
  getAuth, signInAnonymously, signInWithEmailAndPassword, signOut, connectAuthEmulator
} from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js';
import * as F from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js';
import { makeOps, matchTags, buildPlan, reconState, RECON_MAX_ISSUES, RECON_MAX_OVER } from './ops.js';
import { HELP } from './help.js';

const CFG = window.SUPPLIES_CONFIG || {};
const IS_LOCAL = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
const EMU = IS_LOCAL && new URLSearchParams(location.search).has('emu');   // 本機模擬器（firebase/dev/seed-emulator.mjs）

const LIB = {
  zxing: 'https://cdn.jsdelivr.net/npm/@zxing/library@0.23.0/umd/index.min.js',
  jsbarcode: 'https://cdn.jsdelivr.net/npm/jsbarcode@3.12.3/dist/JsBarcode.all.min.js',
  niim: 'https://cdn.jsdelivr.net/npm/@mmote/niimbluelib@0.49.1/dist/umd/niimbluelib.min.js'
};

const KEY = {
  device: 'sup_device',
  data: 'sup_data',
  staff: 'sup_staff',
  admin: 'sup_admin',
  cart: 'sup_cart',
  printer: 'sup_printer'
};
const ADMIN_IDLE_MS = 30 * 60 * 1000;
const STAFF_IDLE_MS = 3 * 60 * 60 * 1000;   // 人員代碼閒置 3 小時自動清除
const HISTORY_MAX_DAYS = 92;                 // 紀錄查詢一次最多 3 個月
const CATEGORY_ORDER = ['零配件', '文具', '消耗品', '營業用品', '紙本', '貼紙', '環境清潔', '急救用品'];

const S = {
  device: null,      // { code, key, loc, name, role }
  data: null,        // { version, items[], locItems{地點:{代碼:設定}}, staff[], locations[], stores[] }
  opening: {},       // { 地點: true }
  staff: null,       // { code, name, last }
  admin: null,       // { uid, email, name, staff, last }
  view: '',
  scan: null,
  rec: { mode: 'mine', records: [] }
};

// ───────────────────────── 小工具 ─────────────────────────

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => Array.from(el.querySelectorAll(s));
const sleep = ms => new Promise(r => setTimeout(r, ms));

// 新版的資料存在 sp3_ 開頭（和第一版的 sup_ 分開，同一個網域也不會互相干擾）；模擬器用 sp3e_
function sk(k) { return k.replace(/^sup_/, EMU ? 'sp3e_' : 'sp3_'); }
function load(k, def = null) {
  k = sk(k);
  try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : def; } catch (e) { return def; }
}
function save(k, v) {
  k = sk(k);
  if (v === null || v === undefined) localStorage.removeItem(k);
  else localStorage.setItem(k, JSON.stringify(v));
}
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function todayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function dateAdd(str, days) {
  const d = new Date(str + 'T00:00:00');
  d.setDate(d.getDate() + days);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function newBatchId() {
  const r = (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2) + Date.now()).replace(/-/g, '');
  return 'B' + Date.now().toString(36) + r.slice(0, 10);
}
const loaded = {};
function loadScript(src) {
  if (!loaded[src]) {
    loaded[src] = new Promise((res, rej) => {
      const s = document.createElement('script');
      s.src = src; s.async = true;
      s.onload = res;
      s.onerror = () => { delete loaded[src]; rej(new Error('無法載入程式庫，請確認網路')); };
      document.head.appendChild(s);
    });
  }
  return loaded[src];
}

function fmtTime(d) {
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function itemMap() {
  if (!S._itemMap || S._itemMapSrc !== S.data) {
    S._itemMap = {};
    (S.data?.items || []).forEach(i => { S._itemMap[i.code] = i; });
    S._itemMapSrc = S.data;
  }
  return S._itemMap;
}
function itemName(code) { return itemMap()[code]?.name || code; }
function staffName(code) { return (S.data?.staff || []).find(s => s.code === code)?.name || code; }
function locations() { return S.data?.locations || []; }
function storeName(code) { return locations().find(s => s.code === code)?.name || code || ''; }
// 門市名單從設定讀（類型＝門市、沒有停用）；新增門市只要在「地點管理」加一筆
function storeCodes() { return locations().filter(l => l.type === '門市' && l.active !== false).map(l => l.code); }
function isStoreLoc(code) { return !!code && storeCodes().includes(code); }
function activeLocations() { return locations().filter(l => l.active !== false); }
function locConf(loc, code) { return S.data?.locItems?.[loc]?.[code]; }
function sortedCategories(items) {
  const set = [...new Set(items.map(i => i.category))];
  return set.sort((a, b) => {
    const ia = CATEGORY_ORDER.indexOf(a), ib = CATEGORY_ORDER.indexOf(b);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
  });
}

// ───────────────────────── 提示、音效 ─────────────────────────

let toastTimer;
function toast(msg, kind = '') {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'show ' + kind;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.className = kind; }, kind === 'err' ? 4000 : 2400);
}

let busyCount = 0;
function busy(msg = '處理中…') {
  busyCount++;
  $('#busyMsg').textContent = msg;
  $('#busy').hidden = false;
  let done = false;
  return () => {
    if (done) return;
    done = true;
    busyCount = Math.max(0, busyCount - 1);
    if (!busyCount) $('#busy').hidden = true;
  };
}

function confirmBox(msg, yes = '確定', danger = false) {
  return new Promise(resolve => {
    const d = $('#dlg');
    $('#dlgMsg').textContent = msg;
    $('#dlgYes').textContent = yes;
    $('#dlgYes').className = 'btn' + (danger ? ' danger' : '');
    const finish = v => { d.close(); resolve(v); };
    $('#dlgYes').onclick = () => finish(true);
    $('#dlgNo').onclick = () => finish(false);
    d.oncancel = e => { e.preventDefault(); finish(false); };
    d.showModal();
  });
}

// 多選一：options = [{ value, label }]，取消時回傳 null
function chooseBox(msg, options) {
  return new Promise(resolve => {
    const d = $('#dlgChoose');
    $('#chMsg').textContent = msg;
    $('#chList').innerHTML = options.map((o, i) => `<button class="btn block" data-i="${i}">${esc(o.label)}</button>`).join('');
    const finish = v => { d.close(); resolve(v); };
    $('#chList').onclick = e => { const b = e.target.closest('[data-i]'); if (b) finish(options[+b.dataset.i].value); };
    $('#chNo').onclick = () => finish(null);
    d.oncancel = e => { e.preventDefault(); finish(null); };
    d.showModal();
  });
}

let actx;
function tone(seq) {
  try {
    actx = actx || new (window.AudioContext || window.webkitAudioContext)();
    if (actx.state === 'suspended') actx.resume();
    let t = actx.currentTime + 0.01;
    seq.forEach(([f, d, type = 'sine', vol = 0.35]) => {
      const o = actx.createOscillator();
      const g = actx.createGain();
      o.type = type;
      o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(vol, t + 0.01);
      g.gain.exponentialRampToValueAtTime(0.0001, t + d);
      o.connect(g).connect(actx.destination);
      o.start(t);
      o.stop(t + d + 0.02);
      t += d + 0.04;
    });
  } catch (e) { /* 沒有音效就算了 */ }
}
const SND = {
  ok: () => { tone([[1320, 0.12]]); navigator.vibrate?.(40); },
  dupe: () => { tone([[880, 0.14, 'square', 0.25], [523, 0.14, 'square', 0.25], [880, 0.14, 'square', 0.25], [523, 0.22, 'square', 0.25]]); navigator.vibrate?.([120, 60, 120, 60, 200]); },
  err: () => { tone([[180, 0.4, 'sawtooth', 0.3]]); navigator.vibrate?.(300); },
  done: () => tone([[880, 0.1], [1175, 0.1], [1568, 0.18]])
};

// ───────────────────────── Firebase ─────────────────────────

class AppError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

// Firebase 錯誤轉成看得懂的訊息
function fbErr(e) {
  if (e instanceof AppError) return e;
  console.error(e);
  const c = String(e?.code || '');
  if (c === 'offline' || c === 'timeout') return new AppError('network', e.message);
  if (c.includes('resource-exhausted')) {
    return new AppError('quota', '今天系統使用量已達上限，台灣時間下午 4 點左右自動恢復。取用的袋子請先照常放進回收桶（不要倒進循環箱），收貨請先用紙筆記下。');
  }
  if (c.includes('permission-denied')) return new AppError('denied', '沒有權限執行這個操作。請先把 App 完全關掉再打開（可能是版本太舊），並確認手機日期時間是「自動設定」；還是不行，可能是這台裝置的綁定被重設了，請聯絡店長。');
  if (c.includes('unavailable') || c.includes('network') || c.includes('deadline') || c.includes('offline')) {
    return new AppError('network', '連線失敗，請確認網路後再試一次');
  }
  if (c === 'auth/invalid-credential' || c === 'auth/wrong-password' || c === 'auth/user-not-found' || c === 'auth/invalid-email') {
    return new AppError('login', 'Email 或密碼錯誤');
  }
  if (c === 'auth/too-many-requests') return new AppError('login', '嘗試太多次，請稍後再試');
  return new AppError('error', e?.message || '發生錯誤');
}

const FB = { app: null, auth: null, db: null, ops: null };

function initFirebase() {
  const conf = EMU
    ? { apiKey: 'fake', projectId: 'demo-supplies', authDomain: 'localhost', appId: 'emu' }
    : CFG.firebase;
  FB.app = initializeApp(conf);
  FB.auth = getAuth(FB.app);
  try {
    // 離線暫存：畫面先顯示暫存資料，再即時更新
    FB.db = F.initializeFirestore(FB.app, {
      localCache: F.persistentLocalCache({ tabManager: F.persistentMultipleTabManager() })
    });
  } catch (e) {
    FB.db = F.getFirestore(FB.app);
  }
  if (EMU) {
    connectAuthEmulator(FB.auth, 'http://127.0.0.1:9099', { disableWarnings: true });
    F.connectFirestoreEmulator(FB.db, '127.0.0.1', 8080);
  }
  FB.ops = makeOps(F, FB.db);
}

const db = () => FB.db;
const uid = () => FB.auth.currentUser?.uid;
const dref = (col, id) => F.doc(FB.db, col, id);

async function ensureAnon() {
  await FB.auth.authStateReady();
  if (!FB.auth.currentUser) await signInAnonymously(FB.auth);
}

// 確認目前登入身分已綁定這台裝置；沒有就用手機上保存的裝置碼＋密鑰重新綁定
async function ensureBinding() {
  const d = S.device;
  let ok = false;
  try {
    const s = await F.getDoc(dref('bindings', uid()));
    ok = s.exists() && s.data().code === d.code && s.data().key === d.key;
  } catch (e) {
    if (fbErr(e).code === 'network') return;   // 離線：先用暫存資料
  }
  if (ok) return;
  try {
    await FB.ops.rebind(uid(), d.code, d.key);
  } catch (e) {
    const er = fbErr(e);
    if (er.code === 'denied') { resetDevice(); throw new AppError('reset', '這台裝置的綁定已被重設，請重新輸入裝置碼'); }
    throw er;
  }
}

// 切換登入身分（管理者登入／登出）前後要停掉、再開監聽
const L = {};
function stopListeners() {
  Object.keys(L).forEach(k => { try { L[k](); } catch (e) { /* 忽略 */ } delete L[k]; });
  stopOverview();
}
function startListeners() {
  stopListeners();
  // 設定版本：GAS 同步後版本號會變，才重抓設定（省讀取次數）
  L.meta = F.onSnapshot(dref('config', 'meta'), snap => {
    const v = snap.data()?.version;
    if (v && (v !== S.data?.version || !S.data?.locations)) loadConfig(v).catch(e => toast(fbErr(e).message, 'err'));
  }, onListenErr);
  // 各地點期初模式
  L.settings = F.onSnapshot(F.collection(FB.db, 'settings'), qs => {
    const o = {};
    qs.forEach(d => { if (d.data().opening) o[d.id] = true; });
    S.opening = o;
    save('sup_opening', o);
    if (S.view === 'home') renderHome();
    if (S.view === 'opening') renderOpening();
    if (S.view === 'admin') renderAdmin();
  }, onListenErr);
  listenInbound();
}

// 送到本店、在途的出貨單（首頁「入庫」顯示幾張待收）
S.inbound = [];
S.counts = [];
function listenInbound() {
  L.inbound?.();
  L.counts?.();
  delete L.inbound;
  delete L.counts;
  S.inbound = [];
  S.counts = [];
  const store = curStore();
  if (!store) return;
  L.inbound = F.onSnapshot(F.query(F.collection(FB.db, 'shipments'), F.where('to', '==', store), F.where('status', '==', '在途')), qs => {
    S.inbound = qs.docs.map(shipFrom).sort((a, b) => a.at - b.at);
    if (S.view === 'home') renderHome();
    if (S.view === 'recvList') renderRecvList();
  }, onListenErr);
  // 本店進行中的盤點（首頁「盤點」按鈕；別台手機完成格子時即時打勾）
  L.counts = F.onSnapshot(F.query(F.collection(FB.db, 'counts'), F.where('loc', '==', store), F.where('status', '==', '進行中')), qs => {
    S.counts = qs.docs.map(shipFrom).sort((a, b) => a.at - b.at);
    if (S.view === 'home') renderHome();
    if (S.view === 'countDetail' && !CT.admin) onCountsChanged();
  }, onListenErr);
}
function shipFrom(d) {
  const x = d.data({ serverTimestamps: 'estimate' });
  return { id: d.id, ...x, at: x.at?.toDate ? x.at.toDate() : new Date() };
}
function srcName(code) { return code === 'VENDOR' ? '廠商直送' : storeName(code); }
let relistenAt = 0;
function onListenErr(e) {
  const er = fbErr(e);
  if (er.code !== 'denied' || !S.device || Date.now() - relistenAt < 15000) return;
  relistenAt = Date.now();
  ensureBinding().then(startListeners).catch(() => {});
}

async function loadConfig(version) {
  const [it, lo, li, st] = await Promise.all(['items', 'locations', 'locationItems', 'staff']
    .map(id => F.getDoc(dref('config', id)).then(s => s.data()?.list || {})));
  const items = Object.entries(it).map(([code, v]) => ({ code, name: v.name, category: v.category, active: v.active !== false }))
    .sort((a, b) => a.code.localeCompare(b.code));
  const locs = Object.entries(lo).map(([code, v]) => ({ code, ...v, active: v.active !== false }))
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  const staff = Object.entries(st).map(([code, v]) => ({ code, name: v.name, active: v.active !== false }))
    .sort((a, b) => a.code.localeCompare(b.code));
  S.data = { version, items, locItems: li, staff, locations: locs };
  S.data.stores = locs.filter(l => isStoreLoc(l.code));
  save(KEY.data, S.data);
  renderTopbar();
  if (S.view === 'home') renderHome();
  if (S.view === 'admin') renderAdmin();
  if (S.view === 'cfg') renderCfg();
  if (S.device && !L.inbound && L.meta) listenInbound();
}

// 裝置資料（地點、名稱、角色）：管理者在「裝置管理」改了會跟著變。
// 被重設綁定或停用時讀不到（規則拒絕）→ 用保存的密鑰重綁也會失敗 → 回到綁定畫面。
async function refreshDevice() {
  let s;
  try {
    s = await F.getDoc(dref('devices', S.device.code));
  } catch (e) {
    if (fbErr(e).code === 'denied') { await ensureBinding(); s = await F.getDoc(dref('devices', S.device.code)); }
    else throw e;
  }
  const d = s.data();
  if (!d || d.active === false || d.role === '停用') { resetDevice(); return; }
  const moved = S.device.loc !== (d.loc || '');
  Object.assign(S.device, { loc: d.loc || '', name: d.name, role: d.role });
  save(KEY.device, S.device);
  if (moved && L.meta) listenInbound();
  renderTopbar();
  if (S.view === 'home') renderHome();
}

// 網路狀態小圓點
function renderNet() {
  const el = $('#netDot');
  el.className = 'netdot ' + (navigator.onLine ? 'on' : 'off');
  el.title = navigator.onLine ? '已連線' : '離線中：畫面是暫存資料，送出需要網路';
}
window.addEventListener('online', renderNet);
window.addEventListener('offline', renderNet);

// ───────────────────────── 畫面切換 ─────────────────────────

const CFG_VIEWS = ['cfg', 'cfgForm'];
const ADMIN_VIEWS = ['admin', 'overview', 'history', 'opening', 'labels', 'anomaly', 'usage', 'ships', 'shipDetail', 'pick', 'cases', 'counts', ...CFG_VIEWS];
const isAdminView = v => ADMIN_VIEWS.includes(v);
const ENTER = {};
const LEAVE = {};

function show(view, opts = {}) {
  if (isAdminView(view) && !S.admin) view = 'adminLogin';
  if (S.view && LEAVE[S.view]) LEAVE[S.view](view);
  S.view = view;
  $$('main > section').forEach(s => { s.hidden = s.dataset.view !== view; });
  window.scrollTo(0, 0);
  if (opts.push !== false) history.pushState({ view }, '', '');
  if (ENTER[view]) ENTER[view](opts);
}

window.addEventListener('popstate', e => {
  if (HP.open) { closeHelp(); return; }   // 說明開著時，返回鍵只關說明
  const v = e.state?.view;
  if (S.view === 'bind') { history.pushState({ view: 'bind' }, '', ''); return; }
  show(v && v !== 'done' ? v : 'home', { push: false });
});

document.addEventListener('click', e => {
  const go = e.target.closest('[data-go]');
  if (go) {
    const [v, arg] = go.dataset.go.split(':');
    if (go.hasAttribute('data-needstaff') && !S.staff) { toast('請先輸入人員代碼', 'err'); $('#staffInput')?.focus(); return; }
    // 門市入庫：期初模式直接掃；平常要先選出貨單
    if (v === 'scan' && arg === '入庫' && !S.opening[curStore()]) { show('recvList'); return; }
    show(v, { arg });
    return;
  }
  if (e.target.closest('[data-back]')) history.back();
});

function renderTopbar() {
  const d = S.device;
  $('#storeLabel').textContent = d ? [storeName(curStore()), d.name].filter(Boolean).join('・') : '';
  $('#adminBadge').hidden = !S.admin;
  if (S.admin) $('#adminBadge').textContent = '管理者：' + S.admin.name;
}
$('#adminBadge').addEventListener('click', () => show('admin'));

// ───────────────────────── 使用說明（？） ─────────────────────────
// 蓋在目前畫面上，不切換畫面：掃到一半打開、關掉後清單和鏡頭狀態都還在。
const HP = { open: false, cat: '', q: '' };
function helpCats() { return HELP.filter(c => !c.admin || S.admin); }
// 依目前畫面先打開相關的分類
function helpCatFor() {
  const v = S.view, k = S.scan?.kind;
  if (v === 'scan') return k === '取用' ? '取用' : k === '收貨' || k === '入庫' ? '入庫' : k === '核對' ? '回收桶核對' : k === '盤點' ? '盤點' : (S.admin ? '管理：日常' : '開始使用');
  if (v === 'recvList') return '入庫';
  if (v === 'recon') return '回收桶核對';
  if (v === 'records') return '記錄與沖銷';
  if (v === 'countDetail') return S.admin ? '管理：日常' : '盤點';
  if (v === 'cfg' || v === 'cfgForm') return '管理：設定與緊急';
  if (isAdminView(v) && S.admin) return '管理：日常';
  return '開始使用';
}
function helpText(s) {
  return esc(s).replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
}
function renderHelp() {
  const cats = helpCats();
  if (!cats.some(c => c.cat === HP.cat)) HP.cat = cats[0].cat;
  const q = HP.q.trim().toLowerCase();
  $('#helpCats').innerHTML = cats.map(c => `<button class="chip ${!q && c.cat === HP.cat ? 'on' : ''}" data-hcat="${esc(c.cat)}">${esc(c.cat)}</button>`).join('');
  const item = (it, open) => `<details class="hq" ${open ? 'open' : ''}><summary>${esc(it.q)}</summary><div class="ha">${
    it.a.map(x => `<p class="${/^\d+\. /.test(x) ? 'st' : ''}">${helpText(x)}</p>`).join('')}</div></details>`;
  let html;
  if (q) {
    const hits = [];
    cats.forEach(c => c.items.forEach(it => { if ((it.q + it.a.join('')).toLowerCase().includes(q)) hits.push([c.cat, it]); }));
    html = hits.length ? hits.map(([c, it]) => `<div class="hcat">${esc(c)}</div>` + item(it, true)).join('')
      : '<div class="card center muted">找不到相關說明，換個字試試看。</div>';
  } else {
    const c = cats.find(x => x.cat === HP.cat);
    html = c.items.map((it, i) => item(it, i === 0)).join('');
  }
  $('#helpBody').innerHTML = html;
}
function openHelp() {
  if (HP.open) return;
  HP.open = true;
  HP.cat = helpCatFor();
  HP.q = '';
  $('#helpSearch').value = '';
  renderHelp();
  $('#helpPanel').hidden = false;
  $('#helpPanel').scrollTop = 0;
  history.pushState({ view: S.view, help: true }, '', '');
}
function closeHelp() {
  HP.open = false;
  $('#helpPanel').hidden = true;
}
$('#helpBtn').addEventListener('click', openHelp);
$('#helpClose').addEventListener('click', () => history.back());
$('#helpCats').addEventListener('click', e => {
  const b = e.target.closest('[data-hcat]');
  if (!b) return;
  HP.cat = b.dataset.hcat; HP.q = ''; $('#helpSearch').value = '';
  renderHelp();
  $('#helpPanel').scrollTop = 0;
});
$('#helpSearch').addEventListener('input', e => { HP.q = e.target.value; renderHelp(); });

// ───────────────────────── 裝置綁定 ─────────────────────────

function resetDevice() {
  stopListeners();
  S.device = null;
  save(KEY.device, null);
  if (S.admin) { setAdmin(null); signOut(FB.auth).catch(() => {}); }
  renderTopbar();
  show('bind');
  toast('這台裝置需要重新綁定', 'err');
}

$('#bindBtn').addEventListener('click', async () => {
  const code = $('#bindCode').value.trim().toUpperCase();
  if (!code) return toast('請輸入裝置碼', 'err');
  const done = busy('綁定中…');
  try {
    await ensureAnon();
    let r;
    // 先把這次要用的密鑰存在手機上：萬一逾時但其實已綁定成功，重試時用同一把密鑰重新綁定，不會把裝置碼鎖死
    const pend = load('sup_bind_pending');
    const key = pend?.code === code ? pend.key : FB.ops.newKey();
    save('sup_bind_pending', { code, key });
    try {
      r = await FB.ops.bindNew(uid(), code, key);
    } catch (e) {
      const er = fbErr(e);
      // 只有被規則拒絕（可能是上次其實已綁成功）才用同一把密鑰試 rebind；網路問題直接報錯，不再多等一次逾時
      if (pend?.code === code && er.code === 'denied') {
        try { await FB.ops.rebind(uid(), code, key); r = { code, key }; } catch (e2) { /* 上次沒綁成功 */ }
      }
      if (!r) {
        if (er.code === 'denied' || String(e.code).includes('not-found')) throw new AppError('bind', `裝置碼「${code}」不存在，或已經綁定在另一台裝置`);
        throw er;
      }
    }
    S.device = { code, key: r.key, loc: '', name: '', role: '' };
    save(KEY.device, S.device);
    await refreshDevice();
    save('sup_bind_pending', null);   // 確定讀得到裝置資料才清掉暫存密鑰
    startListeners();
    toast('綁定完成', 'ok');
    show('home');
  } catch (e) {
    toast(fbErr(e).message, 'err');
  } finally { done(); }
});

// ───────────────────────── 首頁 ─────────────────────────

// 目前做門市操作的店別：門市裝置固定本店；管理裝置可以自己選（存在這台裝置）
function isMgrDevice() { return S.device?.role === '管理'; }
function curStore() {
  if (isMgrDevice()) {
    const s = load('sup_opstore') || S.device?.loc;
    return isStoreLoc(s) ? s : '';
  }
  return isStoreLoc(S.device?.loc) ? S.device.loc : '';
}
function hasStore() { return isStoreLoc(curStore()); }

function restoreStaff() {
  const s = load(KEY.staff);
  S.staff = s && s.last && Date.now() - s.last < STAFF_IDLE_MS ? s : null;
}

function setStaff(code) {
  code = (code || '').trim().toUpperCase();
  const st = (S.data?.staff || []).find(s => s.code === code && s.active);
  S.staff = st ? { code: st.code, name: st.name, last: Date.now() } : null;
  save(KEY.staff, S.staff);
  return S.staff;
}

// 有操作就延長；閒置超過 3 小時自動清除人員（未送出的掃描會保留）
function touchStaff() {
  if (S.staff && Date.now() - (S.staff.last || 0) > 60 * 1000) {
    S.staff.last = Date.now();
    save(KEY.staff, S.staff);
  }
}
function checkStaffIdle() {
  if (!S.staff || Date.now() - (S.staff.last || 0) < STAFF_IDLE_MS) return;
  if (S.view === 'scan' && S.scan && !S.scan.mgr) saveCart();
  S.staff = null;
  save(KEY.staff, null);
  if (['scan', 'records', 'done'].includes(S.view) && !S.scan?.mgr) show('home');
  else if (S.view === 'home') renderHome();
  toast('閒置超過 3 小時，人員已自動登出；未送出的掃描都還在');
}
setInterval(checkStaffIdle, 60 * 1000);
['pointerdown', 'keydown'].forEach(ev => document.addEventListener(ev, () => { checkStaffIdle(); touchStaff(); }, true));

// 各人員未送出的入庫／取用（存在這台裝置，關掉網頁也不會不見）
function pendingCarts() {
  const pre = sk(`${KEY.cart}_${curStore()}_`);
  const out = [];
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (!k.startsWith(pre)) continue;
    const v = load(k);
    if (!v?.lines?.length) continue;
    const kind = k.slice(pre.length).split('_')[0].split(':')[0];
    out.push({ kind, staff: v.staff, n: v.lines.length });
  }
  return out;
}

function renderHome() {
  restoreStaff();
  const mgr = isMgrDevice();
  $('#homePick').hidden = !mgr;
  if (mgr) {
    const cur = curStore();
    $('#homePick').innerHTML = '<div class="muted small" style="margin-bottom:6px">管理裝置：選擇要操作的門市</div><div class="seg">' +
      (S.data?.stores || []).map(s => `<button data-opstore="${esc(s.code)}" class="${s.code === cur ? 'on' : ''}">${esc(s.name)}</button>`).join('') + '</div>';
  }
  const store = hasStore();
  $('#homeStore').hidden = !store;
  $('#homeAdminOnly').hidden = store || mgr || !!S.admin;
  $('#btnRecycle').hidden = !store;
  $('#btnAdminEntry').textContent = S.admin ? '管理功能' : '管理登入';
  if (!store) return;
  const inp = $('#staffInput');
  inp.value = S.staff?.code || '';
  const who = $('#staffWho');
  if (S.staff) {
    who.innerHTML = `<div class="name">${esc(S.staff.name)}</div><button class="link" id="staffChange" style="padding:0">換人</button>`;
    $('#staffChange').onclick = () => { setStaff(''); renderHome(); inp.focus(); };
  } else if (!S.data) {
    who.innerHTML = '<div class="muted">資料載入中…</div>';
  } else {
    who.innerHTML = '<div class="muted">輸入人員代碼（一個字母）</div>';
  }
  $$('[data-needstaff]').forEach(b => { b.disabled = !S.staff; });
  const opening = !!S.opening[curStore()];
  const nIn = S.inbound.length;
  $('#inSub').textContent = opening ? '期初：清點起始數量' : nIn ? `${nIn} 張出貨單待收貨` : '對出貨單收貨';
  const pend = pendingCarts();
  $('#homePending').innerHTML = pend.length
    ? '<div class="banner warn">還沒送出：' + pend.map(p => `${esc(staffName(p.staff))} ${esc(p.kind)} ${p.n} 件`).join('、') +
      '<div class="small" style="font-weight:400;margin-top:4px">輸入該人員代碼，再按入庫或取用就能接著掃、送出。</div></div>'
    : '';
  $('#homeOpening').innerHTML = opening
    ? '<div class="banner warn">期初模式開啟中：入庫會記為「期初」</div>' : '';
  const ct = S.counts[0];
  $('#btnCount').hidden = !ct;
  if (ct) {
    const left = Object.keys(ct.pos).length - Object.keys(ct.done || {}).length;
    $('#btnCount').innerHTML = `盤點<small>還有 ${left} 個位置未完成</small>`;
  }
}
$('#btnCount').addEventListener('click', () => {
  if (!S.staff) { toast('請先輸入人員代碼', 'err'); return; }
  if (S.counts[0]) show('countDetail', { id: S.counts[0].id });
});

ENTER.home = () => {
  renderHome();
  renderTopbar();
  // 回首頁時順便確認裝置資料（最多每 10 分鐘一次）
  if (S.device && Date.now() - (S.lastRefresh || 0) > 10 * 60 * 1000) {
    S.lastRefresh = Date.now();
    refreshDevice().catch(() => {});
  }
};

$('#staffInput').addEventListener('input', e => {
  const v = e.target.value.trim().toUpperCase();
  e.target.value = v;
  if (!v) { setStaff(''); renderHome(); return; }
  if (!setStaff(v)) {
    SND.err();
    toast(`人員代碼「${v}」不存在或已停用`, 'err');
    e.target.select();
  } else {
    e.target.blur();
  }
  renderHome();
});

$('#btnAdminEntry').addEventListener('click', () => show(S.admin ? 'admin' : 'adminLogin'));
$('#homePick').addEventListener('click', e => {
  const b = e.target.closest('[data-opstore]');
  if (!b) return;
  save('sup_opstore', b.dataset.opstore);
  S.rec.records = [];
  if (S.device) listenInbound();
  renderHome();
  renderTopbar();
});

// ───────────────────────── 入庫／取用／進貨 ─────────────────────────

// 未送出的清單：門市依「店別＋類型＋人員」分開存，換人掃描不會蓋掉別人的
function cartKey(kind, mgr, staff, store = curStore(), ship = null) {
  return mgr ? `${KEY.cart}_mgr_${mgr.loc}_${mgr.kind}_${mgr.to || ''}` : `${KEY.cart}_${store}_${kind}${ship ? ':' + ship : ''}_${staff}`;
}
const isChkKind = k => k === '核對' || k === '收貨';   // 用「清單＋劃線」的掃描

function saveCart() {
  const sc = S.scan;
  if (!sc) return;
  const k = cartKey(sc.kind, sc.mgr, sc.staff, sc.store, sc.ship?.id);
  const k2 = sc.count ? cartKey(sc.kind, null, sc.staff, sc.store, `${sc.count.id}.${sc.count.key}`) : k;
  if (sc.count) { save(k2, sc.lines.length ? { batchId: sc.batchId, lines: sc.lines, staff: sc.staff, last: sc.last } : null); return; }
  if (sc.lines.length || sc.counted != null) save(k, { batchId: sc.batchId, lines: sc.lines, staff: sc.staff, last: sc.last, counted: sc.counted ?? null });
  else save(k, null);
}

// 這一批實際寫入的類型：期初模式開啟時，門市入庫／倉庫進貨都記為「期初」
function scanType(sc) {
  if (sc.mgr) {
    if (sc.mgr.kind === '出貨') return '出貨';
    if (S.opening[sc.mgr.loc]) return '期初';
    return isStoreLoc(sc.mgr.loc) ? '廠商直送' : '進貨';   // 門市不能直接進貨：建「廠商 → 門市」的出貨單，等店員掃描收貨
  }
  if (sc.kind === '取用') return '取用';
  if (sc.kind === '收貨') return '調撥入庫';
  return S.opening[sc.store] ? '期初' : '';
}

function mgrTitle(m) {
  if (m.kind === '出貨') return `${storeName(m.loc)} → ${storeName(m.to)}`;
  return `${storeName(m.loc)}・${scanType({ mgr: m })}`;
}

// 管理者掃描時的「現有數量」：進入畫面時讀一次該地點庫存
const MG = { loc: '', stock: {} };
async function loadMgrStock(loc) {
  MG.loc = loc;
  MG.stock = {};
  try {
    const s = await F.getDoc(dref('stock', loc));
    if (MG.loc === loc) { MG.stock = s.data()?.q || {}; if (S.view === 'scan') renderPick(); }
  } catch (e) { /* 只是參考數字 */ }
}

ENTER.scan = opts => {
  // 盤點一格：opts.count = { id, key, pos, loc, expect[], admin }
  const cnt = opts.count || (!opts.arg && !opts.mgr && S.scan?.kind === '盤點' ? S.scan.count : null);
  if (cnt?.admin && !S.admin) { show('adminLogin', { push: false }); return; }
  // 管理者模式：opts.mgr = { loc, kind: '進貨' }
  const mgr = cnt ? null : opts.mgr || (opts.arg ? null : S.scan?.mgr) || null;
  if (mgr && !S.admin) { show('adminLogin', { push: false }); return; }
  const kind = cnt ? '盤點' : mgr ? mgr.kind : (['取用', '入庫', '核對', '收貨'].includes(opts.arg) ? opts.arg : S.scan?.kind || '取用');
  if (!mgr && !cnt?.admin && !S.staff) { show('home', { push: false }); return; }
  const ship = kind === '收貨' ? (opts.ship || S.scan?.ship) : null;
  if (kind === '收貨' && !ship) { show('home', { push: false }); return; }
  const who = mgr || cnt?.admin ? { code: S.admin.staff, name: S.admin.name } : S.staff;
  const saved = load(cartKey(kind, mgr, who.code, curStore(), ship?.id || (cnt ? `${cnt.id}.${cnt.key}` : null)));
  S.scan = {
    kind,
    mgr,
    ship,
    store: curStore(),
    staff: who.code,
    batchId: newBatchId(),
    lines: [],
    last: null,
    state: 'scanning',
    card: null,
    cooldownUntil: 0,
    counted: null,   // 核對：店員先數的袋數
    pend: null,      // 核對：待確認的取用（逐件展開），載入前是 null
    count: cnt       // 盤點：這一格
  };
  if (saved && (saved.lines?.length || saved.counted != null)) {
    Object.assign(S.scan, { batchId: saved.batchId, lines: saved.lines || [], last: saved.last, counted: saved.counted ?? null });
    if (saved.lines?.length) toast(`已恢復上次未送出的 ${saved.lines.length} 件`);
  }
  if (opts.preset?.length) {
    // 從取貨清單帶入：預期數量直接放進清單，撿貨時可以再增減
    const replaced = S.scan.lines.length;
    S.scan.lines = [];
    opts.preset.forEach(p => { for (let i = 0; i < p.qty; i++) S.scan.lines.push({ code: p.code, t: Date.now() }); });
    S.scan.last = null;
    saveCart();
    toast(`已帶入取貨清單 ${S.scan.lines.length} 件${replaced ? `（取代上次未送出的 ${replaced} 件）` : ''}，撿貨時可以再增減`);
  }
  $('[data-view="scan"]').classList.toggle('needcount', kind === '核對' && S.scan.counted == null);
  $('#scanList').classList.toggle('chk', isChkKind(kind));
  if (kind === '核對') loadPend();
  if (kind === '收貨') {
    // 出貨單上的每一件逐件展開，掃到就劃線
    S.scan.pend = [];
    Object.keys(ship.lines).sort().forEach(code => { for (let u = 0; u < ship.lines[code]; u++) S.scan.pend.push({ code }); });
  }
  const plus = kind !== '取用' && kind !== '出貨';
  const tone = kind === '核對' || kind === '盤點' ? 'chk' : (plus ? 'in' : 'out');
  $('#scanHead').className = 'viewhead scanhead ' + tone;
  $('#scanTitle').textContent = mgr ? mgrTitle(mgr) : kind === '核對' ? '回收桶核對' : kind === '收貨' ? `收貨：${srcName(ship.from)}`
    : kind === '盤點' ? `盤點：${storeName(cnt.loc)} ${cnt.pos}` : kind;
  $('#scanStaff').textContent = who.name;
  const type = scanType(S.scan);
  $('#scanOpening').innerHTML = kind === '盤點' ? '<div class="banner info">把這個位置裡<b>所有</b>標籤逐一掃描。A01～A06 請打開大夾鏈袋，裡面每一袋備品都要掃（備品本身的小袋、外箱封條不用拆）。<br>沒掃到的品項會記為 0；不屬於這個位置的也照掃，會標成「位置不符」。</div>'
    : type === '期初' ? '<div class="banner warn">期初模式：這批會記為「期初」</div>'
    : kind === '取用' ? '<div class="banner info">請將掃描後的夾鏈袋放入暫存回收桶</div>'
    : kind === '收貨' ? `<div class="banner info">逐袋掃描收到的備品，掃到的會劃線。以實際收到的為準。${ship.note ? '<br>備註：' + esc(ship.note) : ''}</div>`
    : type === '廠商直送' ? '<div class="banner info">門市不直接進貨：送出後會建一張「廠商直送」的出貨單，等門市店員掃描收貨才入帳。</div>'
    : kind === '出貨' ? '<div class="banner info">送出時會扣這裡的庫存，出貨單狀態為「在途」，收貨地點收貨後才入帳。</div>' : '';
  if (kind === '核對') renderCountStep();
  $('#scanSubmit').className = 'btn ' + tone;
  $('#scanSubmit').textContent = kind === '核對' ? '掃描結束' : kind === '收貨' ? '收貨完成' : kind === '盤點' ? '這個位置完成' : '送出';
  $('#scanPick').hidden = !mgr;
  $('#scanListTitle').textContent = mgr ? '已加入' : kind === '核對' ? '待確認清單' : kind === '收貨' ? '出貨單清單' : kind === '盤點' ? `這個位置（${cnt.pos}）` : '已掃描';
  if (mgr) {
    $('#pickHint').textContent = '選類別後按＋加入；也可以直接掃條碼。';
    const cats = sortedCategories(pickSource());
    $('#pickCat').innerHTML = cats.map(c => `<option>${esc(c)}</option>`).join('');
    loadMgrStock(mgr.loc);
  }
  renderScanCard();
  renderScanList();
  if (load('sup_cam_on', false)) startCamera();
};

LEAVE.scan = () => {
  stopCamera();
  saveCart();
};

function renderScanCard() {
  const c = S.scan.card;
  const box = $('#scanCard');
  if (!c) { box.innerHTML = ''; return; }
  if (c.error) {
    box.innerHTML = `<div class="scancard err"><div class="nm">${esc(c.code)}</div><div class="msg">${esc(c.error)}</div></div>`;
    return;
  }
  if (c.extraAsk) {
    // 核對：這袋沒有對應的取用（清單沒有，或這一項已經全部劃線）
    box.innerHTML = `
      <div class="scancard dupe">
        <div class="nm">${esc(c.item.name)}</div>
        <div class="msg">${S.scan.kind === '收貨' ? '這袋不在出貨單上（或這一項已經全部劃線）' : '這袋沒有對應的取用紀錄'}。如果是同一袋重複掃到，請按「取消」；如果真的是另一袋，請按「確認多一袋」。</div>
        <div class="row" style="margin-top:10px">
          <button class="btn ghost grow" id="extraNo" style="margin-top:0">取消</button>
          <button class="btn grow" id="extraYes" style="margin-top:0">確認多一袋</button></div>
      </div>`;
    $('#extraNo').addEventListener('click', () => { nextScan(); toast('已取消，沒有加入'); });
    $('#extraYes').addEventListener('click', () => {
      S.scan.lines.push({ code: c.item.code, t: Date.now(), extra: true });
      S.scan.last = c.item.code;
      saveCart();
      renderScanList();
      nextScan();
    });
    return;
  }
  const what = c.unit
    ? (c.unit.staff ? `✓ 對到 ${esc(staffName(c.unit.staff))} ${esc(fmtTime(new Date(c.unit.at)).slice(5))} 的取用` : '✓ 已劃掉出貨單上的一件')
    : `${esc(c.item.code)}・${esc(c.item.category)}　已加入 1 件`;
  box.innerHTML = `
    <div class="scancard ${c.dupe ? 'dupe' : 'ok'}">
      <div class="nm">${esc(c.item.name)}</div>
      <div class="cd">${what}</div>
      ${c.dupe ? '<div class="msg">⚠ 連續掃到相同品項，請確認</div>' : ''}
      ${S.scan.state === 'confirm' ? `<div class="row" style="margin-top:10px">
        <button class="btn ghost grow" id="scanUndo" style="margin-top:0">取消這一筆</button>
        <button class="btn grow" id="scanNext" style="margin-top:0">下一筆</button></div>` : ''}
    </div>`;
  $('#scanNext')?.addEventListener('click', nextScan);
  $('#scanUndo')?.addEventListener('click', undoScan);
}

// 剛掃到的這一筆不要（掃錯、重複掃到）：從清單拿掉，回到掃描
function undoScan() {
  const sc = S.scan;
  const removed = sc.lines.pop();
  sc.last = sc.lines.length ? sc.lines[sc.lines.length - 1].code : null;
  saveCart();
  renderScanList();
  nextScan();
  if (removed) toast(`已取消：${itemName(removed.code)}`);
}

function nextScan() {
  S.scan.state = 'scanning';
  S.scan.card = null;
  S.scan.cooldownUntil = Date.now() + 700;
  $('#camWrap').classList.remove('paused');
  renderScanCard();
}

function groupLines(lines) {
  const m = new Map();
  lines.forEach(l => {
    if (!m.has(l.code)) m.set(l.code, { code: l.code, qty: 0 });
    m.get(l.code).qty++;
  });
  return [...m.values()];
}

// ── 核對：先數袋子、待確認清單 ──
// 待確認＝這家店所有「未核對」、沒被沖銷的取用，逐件展開，依時間排序（同品項由最早的開始劃線）
// 核對一定要讀伺服器上的最新資料：離線時 getDocs 會安靜地回傳舊的（甚至空的）暫存，會變成一堆假補登
async function loadUnchecked(loc) {
  if (!navigator.onLine) throw Object.assign(new Error('目前沒有網路，回收桶核對要連上網路才能做。請先把袋子留在回收桶，連線後再核對。'), { code: 'offline' });
  // 也加上逾時：網路有連但其實不通時，不會一直卡在「比對中…」
  const qs = await FB.ops.net(() => F.getDocsFromServer(F.query(F.collection(FB.db, 'records'),
    F.where('loc', '==', loc), F.where('check', '==', '未核對'))), { read: true })();
  return qs.docs.map(d => {
    const x = d.data({ serverTimestamps: 'estimate' });
    return { id: d.id, code: x.code, qty: x.qty, at: x.at?.toMillis ? x.at.toMillis() : Date.now(), staff: x.staff, reversed: !!x.reversedBy, type: x.type };
  }).filter(r => r.type === '取用');
}

async function loadPend() {
  const sc = S.scan;
  try {
    const recs = await loadUnchecked(sc.store);
    const units = [];
    recs.filter(r => !r.reversed).forEach(r => {
      for (let u = 0; u < -r.qty; u++) units.push({ id: r.id, code: r.code, staff: r.staff, at: r.at });
    });
    units.sort((a, b) => a.at - b.at);
    if (S.scan !== sc) return;
    sc.pend = units;
    sc.pendErr = null;
  } catch (e) {
    if (S.scan !== sc) return;
    // 讀不到就保持「未讀取」並鎖住送出，不能當成「沒有待確認的取用」（會變成整批補登）
    sc.pend = null;
    sc.pendErr = fbErr(e).message;
    toast('讀取待確認清單失敗：' + sc.pendErr, 'err');
  }
  if (S.view === 'scan') { renderCountStep(); renderScanList(); }
}

// 每件待確認是否已劃線；多出的袋子（確認多一袋）另外列
function chkState(sc = S.scan) {
  const pend = sc.pend || [];
  const cnt = {};
  sc.lines.forEach(l => { cnt[l.code] = (cnt[l.code] || 0) + 1; });
  const used = {};
  const units = pend.map(u => {
    used[u.code] = (used[u.code] || 0) + 1;
    return { ...u, done: used[u.code] <= (cnt[u.code] || 0) };
  });
  const extra = {};
  Object.keys(cnt).forEach(c => { const n = cnt[c] - (used[c] || 0); if (n > 0) extra[c] = n; });
  return { units, extra, done: units.filter(u => u.done).length };
}

function renderCountStep() {
  const sc = S.scan;
  if (!sc || sc.kind !== '核對') return;
  const box = $('#scanOpening');
  $('[data-view="scan"]').classList.toggle('needcount', sc.counted == null);
  if (sc.counted == null) {
    box.innerHTML = `<div class="card countstep">
      <h3>第 1 步：回收桶裡有幾袋？</h3>
      <p class="muted small" style="margin:4px 0 10px">先把桶裡的夾鏈袋（含封條標籤）數一數，桶子是空的就填 0。</p>
      <div class="row"><input id="cntIn" type="number" inputmode="numeric" min="0" step="1" placeholder="袋數">
      <button class="btn" id="cntOk" style="margin-top:0">下一步</button></div></div>`;
    $('#cntOk').addEventListener('click', () => {
      const v = $('#cntIn').value.trim();
      if (!/^\d+$/.test(v)) return toast('請輸入袋數（數字）', 'err');
      sc.counted = +v;
      saveCart();
      renderCountStep();
      renderScanList();
    });
    $('#cntIn').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); $('#cntOk').click(); } });
    return;
  }
  if (sc.pend == null) {
    box.innerHTML = sc.pendErr
      ? `<div class="banner warn">讀取待確認清單失敗：${esc(sc.pendErr)}<br><button class="btn" id="pendRetry" style="margin-top:8px">重新讀取</button></div>`
      : '<div class="banner info">讀取待確認清單中…</div>';
    $('#pendRetry')?.addEventListener('click', () => { sc.pendErr = null; renderCountStep(); loadPend(); });
    return;
  }
  const n = sc.pend.length, N = sc.counted;
  box.innerHTML = (N === n
    ? `<div class="banner ok">你數了 ${N} 袋，待確認的取用也是 ${n} 件，數量吻合。請逐袋掃描。</div>`
    : `<div class="banner warn">你數了 ${N} 袋，系統待確認的取用有 ${n} 件，差 ${Math.abs(N - n)} 件。請逐袋掃描，系統會幫你找出是哪幾件。</div>`) +
    `<div class="right small"><button class="link small" id="cntRedo">重新數袋數</button></div>`;
  $('#cntRedo').addEventListener('click', () => { sc.counted = null; saveCart(); renderCountStep(); renderScanList(); });
}

function renderChkList() {
  const sc = S.scan;
  const ul = $('#scanList');
  if (sc.pend == null) {
    // 還沒讀到（或讀取失敗）待確認清單：一定要鎖住送出，不能當成「沒有待確認的取用」
    ul.innerHTML = `<li class="muted">${sc.pendErr ? '讀取失敗，請按上方「重新讀取」' : '讀取中…'}</li>`;
    $('#scanSubmit').disabled = true;
    return;
  }
  const st = chkState(sc);
  const total = st.units.length;
  const recv = sc.kind === '收貨';
  $('#scanListTitle').innerHTML = `${recv ? '出貨單清單' : '待確認清單'}　<span class="muted small">已${recv ? '收到' : '確認'} ${st.done}／${total}</span>`;
  let html = total ? '' : '<li class="muted">沒有待確認的取用</li>';
  html += st.units.map(u => `
    <li class="chkrow ${u.done ? 'done' : ''}" data-code="${esc(u.code)}">
      <div class="ck">${u.done ? '✓' : ''}</div>
      <div class="nm"><b>${esc(itemName(u.code))}</b><small>${u.staff ? `${esc(staffName(u.staff))}・${esc(fmtTime(new Date(u.at)).slice(5))}` : esc(u.code)}</small></div>
    </li>`).join('');
  const ex = Object.keys(st.extra);
  if (ex.length) {
    html += `<li class="chkhead">${recv ? '出貨單上沒有的（照實入帳，並通報店長）' : '多出的袋子（完成時補登）'}</li>` + ex.map(c => `
      <li class="chkrow extra">
        <div class="q">${st.extra[c]}</div>
        <div class="nm"><b>${esc(itemName(c))}</b><small>${esc(c)}</small></div>
        <button class="iconbtn del" data-del="${esc(c)}" aria-label="拿掉一件">−</button>
      </li>`).join('');
  }
  ul.innerHTML = html;
  $('#scanTotal').textContent = sc.lines.length;
  $('#scanTotalPre').textContent = '已掃';
  $('#scanTotalUnit').textContent = recv ? `件（出貨單 ${total} 件）` : sc.counted != null ? `袋（數了 ${sc.counted} 袋）` : '袋';
  $('#scanSubmit').disabled = recv ? false : (sc.counted == null || sc.pend == null);
}

// 劃線清單上點已確認的一件 → 取消這一件
$('#scanList').addEventListener('click', async e => {
  const li = e.target.closest('.chkrow.done');
  if (!li || !isChkKind(S.scan?.kind)) return;
  const name = li.querySelector('b').textContent;
  if (!await confirmBox(`取消一件「${name}」的確認？\n（取消後要重新掃那一袋）`, '取消確認')) return;
  const code = li.dataset.code;
  for (let i = S.scan.lines.length - 1; i >= 0; i--) {
    if (S.scan.lines[i].code === code) { S.scan.lines.splice(i, 1); break; }
  }
  saveCart();
  renderScanList();
});

function renderScanList() {
  if (isChkKind(S.scan.kind)) { renderChkList(); return; }
  if (S.scan.kind === '盤點') { renderCellList(); return; }
  $('#scanTotalUnit').textContent = '件';
  $('#scanTotalPre').textContent = '共';
  const groups = groupLines(S.scan.lines).reverse();
  const ul = $('#scanList');
  if (!groups.length) {
    ul.innerHTML = '<li class="muted">還沒有掃描任何備品</li>';
  } else {
    ul.innerHTML = groups.map(g => `
      <li>
        <div class="q">${g.qty}</div>
        <div class="nm"><b>${esc(itemName(g.code))}</b><small>${esc(g.code)}</small></div>
        <button class="iconbtn del" data-del="${esc(g.code)}" aria-label="刪掉一件">−</button>
      </li>`).join('');
  }
  $('#scanTotal').textContent = S.scan.lines.length;
  $('#scanClear').hidden = S.scan.lines.length < 2;
  $('#scanSubmit').disabled = !S.scan.lines.length && S.scan.kind !== '核對';
  if (S.scan.mgr) renderPick();
}

// 盤點一格：列出這一格應有的品項（盲盤：不顯示系統數量），掃到的顯示件數；不屬於這一格的標「位置不符」
function renderCellList() {
  const sc = S.scan;
  const cnt = {};
  sc.lines.forEach(l => { cnt[l.code] = (cnt[l.code] || 0) + 1; });
  const exp = sc.count.expect || [];
  const row = (code, wrong) => `
    <li class="${cnt[code] ? '' : 'zero'}">
      <div class="q">${cnt[code] || '—'}</div>
      <div class="nm"><b>${esc(itemName(code))}</b><small>${esc(code)}${wrong ? '・<span class="danger-text">位置不符</span>' : ''}</small></div>
      ${cnt[code] ? `<button class="iconbtn del" data-del="${esc(code)}" aria-label="刪掉一件">−</button>` : ''}
    </li>`;
  const extra = Object.keys(cnt).filter(c => !exp.includes(c)).sort();
  $('#scanList').innerHTML = (exp.length ? exp.map(c => row(c, false)).join('') : '<li class="muted">這個位置沒有設定品項，照實掃描即可</li>') +
    (extra.length ? '<li class="chkhead">不屬於這個位置（位置不符）</li>' + extra.map(c => row(c, true)).join('') : '');
  $('#scanTotalPre').textContent = '已掃';
  $('#scanTotalUnit').textContent = '件';
  $('#scanTotal').textContent = sc.lines.length;
  $('#scanClear').hidden = sc.lines.length < 2;
  $('#scanSubmit').disabled = false;
}

$('#scanClear').addEventListener('click', async () => {
  const sc = S.scan;
  if (!sc?.lines.length) return;
  if (!await confirmBox(`清空清單上的 ${sc.lines.length} 件？（還沒送出，不會動到庫存）`, '清空', true)) return;
  sc.lines = [];
  sc.last = null;
  saveCart();
  renderScanCard();
  renderScanList();
});

// 管理者進貨：清單挑選（列出全部啟用品項）
function pickSource() {
  return (S.data?.items || []).filter(i => i.active);
}
function renderPick() {
  if (!S.scan?.mgr) return;
  const cat = $('#pickCat').value;
  const st = MG.stock;
  const cnt = {};
  S.scan.lines.forEach(l => { cnt[l.code] = (cnt[l.code] || 0) + 1; });
  const list = pickSource().filter(i => !cat || i.category === cat);
  $('#pickList').innerHTML = list.map(i => {
    const n = cnt[i.code] || 0;
    const have = st[i.code] || 0;
    return `
      <div class="pickitem ${n ? 'on' : ''}" data-pick="${esc(i.code)}">
        <div class="nm"><b>${esc(i.name)}</b><small>${esc(i.code)}${have ? `・現有 ${have}` : ''}</small></div>
        <button class="iconbtn" data-pstep="-1" ${n ? '' : 'disabled'}>−</button>
        <div class="n">${n}</div>
        <button class="iconbtn" data-pstep="1">＋</button>
      </div>`;
  }).join('') || '<div class="empty">沒有品項</div>';
}
$('#pickCat').addEventListener('change', renderPick);
$('#pickList').addEventListener('click', e => {
  const b = e.target.closest('[data-pstep]');
  if (!b || !S.scan?.mgr) return;
  const code = b.closest('[data-pick]').dataset.pick;
  if (b.dataset.pstep === '1') {
    S.scan.lines.push({ code, t: Date.now() });
  } else {
    for (let i = S.scan.lines.length - 1; i >= 0; i--) {
      if (S.scan.lines[i].code === code) { S.scan.lines.splice(i, 1); break; }
    }
  }
  saveCart();
  renderScanList();
});

$('#scanList').addEventListener('click', e => {
  const b = e.target.closest('[data-del]');
  if (!b) return;
  const code = b.dataset.del;
  for (let i = S.scan.lines.length - 1; i >= 0; i--) {
    if (S.scan.lines[i].code === code) { S.scan.lines.splice(i, 1); break; }
  }
  if (!S.scan.lines.length) S.scan.last = null;
  saveCart();
  renderScanList();
});

let lastBad = { code: '', at: 0 };
function handleCode(raw, source) {
  if (S.view !== 'scan' || !S.scan || HP.open) return;   // 說明開著時鏡頭讀到的不算
  const code = String(raw || '').trim().toUpperCase().replace(/\s+/g, '');
  if (!code) return;
  if (S.scan.state === 'confirm') {
    if (source !== 'camera') { SND.err(); toast('請先按「下一筆」再掃', 'err'); }
    return;
  }
  if (source === 'camera' && Date.now() < S.scan.cooldownUntil) return;
  const it = itemMap()[code];
  if (!it || !it.active) {
    if (source === 'camera' && lastBad.code === code && Date.now() - lastBad.at < 2500) return;
    lastBad = { code, at: Date.now() };
    SND.err();
    S.scan.card = { code, error: !it ? '找不到這個代碼，沒有加入' : `「${it.name}」已停用，沒有加入` };
    renderScanCard();
    return;
  }
  const dupe = S.scan.last === code;
  if (isChkKind(S.scan.kind)) {
    if (S.scan.kind === '核對' && S.scan.counted == null) { SND.err(); toast('請先輸入回收桶裡有幾袋', 'err'); return; }
    if (S.scan.pend == null) { toast('清單讀取中，請稍候', 'err'); return; }
    const st = chkState();
    const unit = st.units.find(u => u.code === code && !u.done);
    S.scan.state = 'confirm';
    $('#camWrap').classList.add('paused');
    if (!unit) {
      // 清單沒有這一項，或已經全部劃線：先問是重複掃到還是真的多一袋
      S.scan.card = { item: it, extraAsk: true };
      SND.dupe();
      renderScanCard();
      return;
    }
    S.scan.lines.push({ code, t: Date.now() });
    S.scan.last = code;
    S.scan.card = { item: it, dupe, unit };
    dupe ? SND.dupe() : SND.ok();
    saveCart();
    renderScanCard();
    renderScanList();
    return;
  }
  S.scan.lines.push({ code, t: Date.now() });
  S.scan.last = code;
  S.scan.state = 'confirm';
  S.scan.card = { item: it, dupe };
  $('#camWrap').classList.add('paused');
  dupe ? SND.dupe() : SND.ok();
  saveCart();
  renderScanCard();
  renderScanList();
}

$('#manualAdd').addEventListener('click', () => {
  const v = $('#manualCode').value;
  $('#manualCode').value = '';
  handleCode(v, 'manual');
});
$('#manualCode').addEventListener('keydown', e => {
  if (e.key === 'Enter') { e.preventDefault(); $('#manualAdd').click(); }
});

// 藍牙掃碼槍（鍵盤模式）：一串字元加 Enter
let kb = { buf: '', at: 0 };
document.addEventListener('keydown', e => {
  if (S.view !== 'scan' || HP.open) return;   // 說明開著時不收掃碼槍輸入
  const tag = (e.target.tagName || '').toLowerCase();
  if (tag === 'input' || tag === 'select' || tag === 'textarea') return;
  const now = Date.now();
  if (now - kb.at > 300) kb.buf = '';
  kb.at = now;
  if (e.key === 'Enter') {
    if (kb.buf.length >= 2) { e.preventDefault(); handleCode(kb.buf, 'gun'); }
    else if (S.scan?.state === 'confirm' && !kb.buf && !S.scan.card?.extraAsk) { e.preventDefault(); nextScan(); }
    kb.buf = '';
  } else if (e.key.length === 1) {
    kb.buf += e.key;
  }
});

$('#scanSubmit').addEventListener('click', async () => {
  const sc = S.scan;
  if (sc.kind === '核對') {
    if (sc.state === 'confirm') nextScan();
    const n = sc.lines.length, N = sc.counted;
    if (n !== N) {
      const v = await chooseBox(n < N
        ? `你剛才數了 ${N} 袋，但只掃了 ${n} 袋。\n還有袋子沒掃到嗎？`
        : `你剛才數了 ${N} 袋，但掃了 ${n} 袋。\n是不是有同一袋重複掃到？可以在清單上點已劃線的那一件取消。`,
        [{ value: 'scan', label: n < N ? '繼續掃' : '回去檢查' }, { value: 'fix', label: `我數錯了，改成 ${n} 袋` }]);
      if (v !== 'fix') return;
      sc.counted = n;
      saveCart();
      renderCountStep();
      renderScanList();
    }
    startRecon();
    return;
  }
  if (sc.kind === '收貨') { submitReceive(); return; }
  if (sc.kind === '盤點') { submitCountCell(); return; }
  if (!sc.lines.length) return;
  const type = scanType(sc);
  if (!type) { toast('期初模式已關閉；門市入庫請選出貨單', 'err'); show('recvList'); return; }
  const lines = groupLines(sc.lines);
  const total = sc.lines.length;
  const loc = sc.mgr ? sc.mgr.loc : sc.store;
  const label = sc.mgr ? mgrTitle(sc.mgr) + (type === '出貨' ? '・出貨' : '') : (type === '期初' ? '期初入庫' : type);
  // 出貨超過出貨方目前庫存：警告但不擋
  const over = type === '出貨' ? lines.filter(l => l.qty > (MG.stock[l.code] || 0)) : [];
  const ok = await confirmBox(`確定送出「${label}」共 ${total} 件？\n\n` +
    lines.map(l => `${itemName(l.code)} × ${l.qty}`).join('\n') +
    (over.length ? '\n\n⚠ 超過目前庫存：\n' + over.map(l => `${itemName(l.code)}（現有 ${MG.stock[l.code] || 0}）`).join('\n') : '') +
    (type === '出貨' || type === '廠商直送' ? `\n\n送出後出貨單為「在途」，${storeName(type === '出貨' ? sc.mgr.to : loc)}收貨後才入帳。` : ''), '送出');
  if (!ok) return;
  const done = busy('送出中…');
  try {
    const sign = type === '取用' ? -1 : 1;
    const r = type === '出貨' || type === '廠商直送'
      ? await FB.ops.ship({
          uid: uid(), device: S.device, batchId: sc.batchId, staff: sc.staff,
          from: type === '出貨' ? loc : 'VENDOR', to: type === '出貨' ? sc.mgr.to : loc, lines
        })
      : await FB.ops.submit({
          uid: uid(), device: S.device, batchId: sc.batchId, loc, staff: sc.staff, type,
          lines: lines.map(l => ({ code: l.code, qty: sign * l.qty }))
        });
    if (sc.mgr) touchAdmin();
    sc.lines = [];
    sc.last = null;
    save(cartKey(sc.kind, sc.mgr, sc.staff, sc.store), null);
    SND.done();
    $('#doneTitle').textContent = (type === '出貨' || type === '廠商直送' ? `已建立出貨單，共 ${total} 件` : `${type}完成，共 ${total} 件`) + (r.dup ? '（先前已送出）' : '');
    $('#doneList').innerHTML = lines.map(x =>
      `<li><div class="q">${x.qty}</div><div class="nm"><b>${esc(itemName(x.code))}</b><small>${esc(x.code)}</small></div></li>`).join('') +
      (type === '取用' ? '<li class="muted">請將掃描後的夾鏈袋放入暫存回收桶</li>' : '') +
      (type === '出貨' || type === '廠商直送' ? `<li class="muted">狀態：在途，等${esc(storeName(type === '出貨' ? sc.mgr.to : loc))}收貨</li>` : '');
    S.lastKind = sc.kind;
    S.lastMgr = sc.mgr;
    $('#doneAgain').hidden = false;
    $('#doneHome').dataset.go = sc.mgr ? 'admin' : 'home';
    $('#doneHome').textContent = sc.mgr ? '回管理' : '回首頁';
    show('done', { push: false });
    history.replaceState({ view: sc.mgr ? 'admin' : 'home' }, '', '');
  } catch (e) {
    const er = fbErr(e);
    toast(er.code === 'network' ? er.message + '（掃描的資料還在）' : er.message, 'err');
  } finally { done(); }
});

$('#doneAgain').addEventListener('click', () => show('scan', S.lastMgr ? { mgr: S.lastMgr } : { arg: S.lastKind }));

// ── 門市收貨：選出貨單 → 逐袋掃描劃線 → 收貨完成 ──
ENTER.recvList = () => {
  if (!S.staff) { show('home', { push: false }); return; }
  renderRecvList();
};
function renderRecvList() {
  const list = S.inbound;
  $('#rlBody').innerHTML = list.length ? list.map(sh => `
    <div class="card shcard" data-recv="${esc(sh.id)}">
      <span class="tag shst 在途">在途</span>
      <div class="route">${esc(srcName(sh.from))} → ${esc(storeName(sh.to))}</div>
      <div class="meta">${esc(fmtTime(sh.at))}・${Object.keys(sh.lines).length} 項 ${sh.n} 件${sh.note ? '・' + esc(sh.note) : ''}</div>
    </div>`).join('')
    : '<div class="card empty">目前沒有要收貨的出貨單。<br><span class="small">管理者出貨後，這裡會自動出現。</span></div>';
}
$('#rlBody').addEventListener('click', e => {
  const c = e.target.closest('[data-recv]');
  if (!c) return;
  const sh = S.inbound.find(x => x.id === c.dataset.recv);
  if (sh) show('scan', { arg: '收貨', ship: sh });
});

function recvNotify(store, staff) {
  return (diffs, sh) => `【收貨差異】${storeName(store)}　收貨人：${staffName(staff)}\n出貨單：${srcName(sh.from)} → ${storeName(sh.to)}（${fmtTime(sh.at?.toDate ? sh.at.toDate() : new Date()).slice(5)}）\n` +
    diffs.map(d => `${d.source}：${itemName(d.code)} ×${d.qty}`).join('\n');
}

async function submitReceive() {
  const sc = S.scan;
  if (sc.state === 'confirm') nextScan();
  const recv = {};
  sc.lines.forEach(l => { recv[l.code] = (recv[l.code] || 0) + 1; });
  const diffs = FB.ops.shipDiffs(sc.ship.lines, recv);
  const short = diffs.filter(d => d.source === '短收'), over = diffs.filter(d => d.source === '多收');
  if (short.length) {
    const v = await chooseBox(`還有 ${short.reduce((a, d) => a + d.qty, 0)} 件沒掃到：\n` + short.map(d => `${itemName(d.code)} ×${d.qty}`).join('\n') +
      '\n\n找到了請繼續掃。確實沒收到的話，系統會開差異案件，晚上通報店長。',
      [{ value: 'scan', label: '找到了，繼續掃' }, { value: 'go', label: '確實沒收到，送出' }]);
    if (v !== 'go') return;
  }
  const total = sc.lines.length;
  const ok = await confirmBox(`確定收貨？共收到 ${total} 件\n\n` +
    Object.keys(recv).sort().map(c => `${itemName(c)} × ${recv[c]}`).join('\n') +
    (diffs.length ? '\n\n和出貨單不同（會開差異案件）：\n' + diffs.map(d => `${d.source} ${itemName(d.code)} ×${d.qty}`).join('\n') : ''), '收貨完成');
  if (!ok) return;
  const done = busy('送出中…');
  try {
    const r = await FB.ops.receive({ uid: uid(), device: S.device, batchId: sc.batchId, shipId: sc.ship.id, staff: sc.staff, recv, notify: recvNotify(sc.store, sc.staff) });
    sc.lines = [];
    sc.last = null;
    save(cartKey(sc.kind, null, sc.staff, sc.store, sc.ship.id), null);
    SND.done();
    $('#doneTitle').textContent = `收貨完成，共 ${total} 件` + (r.dup ? '（先前已送出）' : '');
    $('#doneList').innerHTML = Object.keys(recv).sort().map(c =>
      `<li><div class="q">${recv[c]}</div><div class="nm"><b>${esc(itemName(c))}</b><small>${esc(c)}</small></div></li>`).join('') +
      (r.diffs?.length ? `<li class="muted">和出貨單不同：${r.diffs.map(d => `${d.source} ${esc(itemName(d.code))} ×${d.qty}`).join('、')}（已開差異案件）</li>` : '');
    $('#doneAgain').hidden = true;
    $('#doneHome').dataset.go = 'home';
    $('#doneHome').textContent = '回首頁';
    show('done', { push: false });
    history.replaceState({ view: 'home' }, '', '');
  } catch (e) {
    if (e.code === 'changed') {
      save(cartKey(sc.kind, null, sc.staff, sc.store, sc.ship.id), null);
      toast(e.message, 'err');
      show('home');
      return;
    }
    const er = fbErr(e);
    toast(er.code === 'network' ? er.message + '（掃描的資料還在）' : er.message, 'err');
  } finally { done(); }
}

// 鏡頭
const cam = { stream: null, detect: null, timer: null, running: false };

// 只辨識畫面上「方框」範圍內的條碼：把方框換算成影像座標（影片是 object-fit: cover，會被裁切），裁下來再辨識。
// 不然原生 BarcodeDetector 會掃整個畫面，鏡頭裡有好幾張標籤時可能讀到方框外的那一張。
const crop = { c: document.createElement('canvas') };
crop.ctx = crop.c.getContext('2d', { willReadFrequently: true });
function aimCanvas(v) {
  const vw = v.videoWidth, vh = v.videoHeight;
  if (!vw) return null;
  const vr = v.getBoundingClientRect();
  const ar = $('#camAim').getBoundingClientRect();
  const scale = Math.max(vr.width / vw, vr.height / vh);
  const offX = (vr.width - vw * scale) / 2, offY = (vr.height - vh * scale) / 2;
  // 方框左右各放寬 5%、上下各放寬 25%，對不太準也讀得到，但不會讀到上下相鄰的標籤
  const padX = ar.width * 0.05, padY = ar.height * 0.25;
  let x = (ar.left - padX - vr.left - offX) / scale;
  let y = (ar.top - padY - vr.top - offY) / scale;
  let w = (ar.width + padX * 2) / scale;
  let h = (ar.height + padY * 2) / scale;
  x = Math.max(0, x); y = Math.max(0, y);
  w = Math.min(vw - x, w); h = Math.min(vh - y, h);
  if (w < 10 || h < 10) return null;
  crop.c.width = Math.round(w); crop.c.height = Math.round(h);
  crop.ctx.drawImage(v, x, y, w, h, 0, 0, crop.c.width, crop.c.height);
  return crop.c;
}

async function getDetector() {
  if ('BarcodeDetector' in window) {
    try {
      const formats = await window.BarcodeDetector.getSupportedFormats();
      if (formats.includes('code_128')) {
        const d = new window.BarcodeDetector({ formats: ['code_128'] });
        return async v => {
          const c = aimCanvas(v);
          if (!c) return null;
          const r = await d.detect(c);
          return r[0]?.rawValue || null;
        };
      }
    } catch (e) { /* 改用 ZXing */ }
  }
  await loadScript(LIB.zxing);
  const Z = window.ZXing;
  const hints = new Map();
  hints.set(Z.DecodeHintType.POSSIBLE_FORMATS, [Z.BarcodeFormat.CODE_128]);
  hints.set(Z.DecodeHintType.TRY_HARDER, true);
  const reader = new Z.MultiFormatReader();
  reader.setHints(hints);
  return async v => {
    const c = aimCanvas(v);
    if (!c) return null;
    try {
      const lum = new Z.HTMLCanvasElementLuminanceSource(c);
      return reader.decode(new Z.BinaryBitmap(new Z.HybridBinarizer(lum))).getText();
    } catch (e) {
      return null;
    } finally {
      reader.reset();
    }
  };
}

async function startCamera() {
  if (cam.running) return;
  const done = busy('開啟鏡頭…');
  try {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('這個瀏覽器不能使用鏡頭');
    cam.stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: false
    });
    const v = $('#camVideo');
    v.srcObject = cam.stream;
    await v.play();
    cam.detect = cam.detect || await getDetector();
    cam.running = true;
    save('sup_cam_on', true);
    $('#camOff').hidden = true;
    $('#camAim').hidden = false;
    loopCamera();
  } catch (e) {
    console.error(e);
    stopCamera();
    toast(e.name === 'NotAllowedError' ? '沒有鏡頭權限，請在瀏覽器設定允許使用相機' : (e.message || '無法開啟鏡頭'), 'err');
  } finally { done(); }
}

function stopCamera() {
  cam.running = false;
  clearTimeout(cam.timer);
  cam.stream?.getTracks().forEach(t => t.stop());
  cam.stream = null;
  const v = $('#camVideo');
  if (v) v.srcObject = null;
  $('#camOff').hidden = false;
  $('#camAim').hidden = true;
}

async function loopCamera() {
  if (!cam.running) return;
  try {
    if (S.scan?.state === 'scanning' && Date.now() >= S.scan.cooldownUntil) {
      const code = await cam.detect($('#camVideo'));
      if (code) handleCode(code, 'camera');
    }
  } catch (e) { /* 單一影格失敗不影響 */ }
  cam.timer = setTimeout(loopCamera, 140);
}

$('#camStart').addEventListener('click', startCamera);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { if (cam.running) { stopCamera(); cam.resume = true; } }
  else if (cam.resume && S.view === 'scan') { cam.resume = false; startCamera(); }
});

// ───────────────────────── 回收桶核對 ─────────────────────────
// 收班前把桶內標籤全部掃一遍 →「比對」→ 這家店所有未核對的取用（不限今天）依品項配對 → 處理差異 →「完成核對」

const RC = { match: null, tags: {}, unit: {}, cands: [], resp: null };

async function startRecon() {
  const sc = S.scan;
  if (sc.pend == null) return toast('待確認清單還沒讀到，請先按上方「重新讀取」', 'err');
  const done = busy('比對中…');
  try {
    const loc = sc.store;
    const recs = await loadUnchecked(loc);
    const tags = {};
    sc.lines.forEach(l => { tags[l.code] = (tags[l.code] || 0) + 1; });
    RC.tags = tags;
    RC.match = matchTags(recs, tags);
    RC.unit = {};
    RC.cands = Object.keys(RC.match.extra).length ? await respCandidates(loc) : [];
    RC.resp = RC.cands.length === 1 ? RC.cands[0] : null;
    show('recon');
  } catch (e) {
    toast(fbErr(e).message, 'err');
  } finally { done(); }
}

// 補登的責任人：上一次核對完成之後，在這家店送出過任何紀錄的人員
async function respCandidates(loc) {
  const last = await F.getDocs(F.query(F.collection(FB.db, 'reconciliations'),
    F.where('loc', '==', loc), F.orderBy('at', 'desc'), F.limit(1)));
  const since = last.docs[0]?.data().at || F.Timestamp.fromMillis(Date.now() - 7 * 86400000);
  const qs = await F.getDocs(F.query(F.collection(FB.db, 'records'),
    F.where('loc', '==', loc), F.where('at', '>', since), F.orderBy('at', 'desc'), F.limit(300)));
  const set = new Set();
  qs.docs.forEach(d => { const st = d.data().staff; if (st) set.add(st); });
  return [...set];
}

// 有掃沒袋的取用：部分對到袋子的排前面（這種一定要這次處理）
function rcMissRows() {
  return RC.match.rows.filter(r => r.missing).sort((a, b) => (b.matched > 0) - (a.matched > 0) || a.at - b.at);
}
// 選擇狀態（筆數、留到下次、還沒選幾件、每個按鈕能不能按）：ops.js 的 reconState()，有自動測試
function rcState() { return reconState(rcMissRows(), RC.unit); }

ENTER.recon = () => {
  if (!RC.match || !S.scan) { show('home', { push: false }); return; }
  renderRecon();
};

function renderRecon() {
  const m = RC.match;
  $('#rcStaff').textContent = '核對人：' + staffName(S.scan.staff);
  const matched = {};
  m.rows.forEach(r => { if (r.matched) matched[r.code] = (matched[r.code] || 0) + r.matched; });
  const extraKeys = Object.keys(m.extra);
  const miss = rcMissRows();
  const row = (name, code, n, extra = '') =>
    `<div class="rcrow"><div class="nm"><b>${esc(name)}</b><small>${esc(code)}${extra}</small></div><div class="n">${n}</div></div>`;
  let html = '';
  if (!m.rows.length && !extraKeys.length && !m.reversed.length) {
    html = '<div class="card center"><p>沒有未核對的取用，桶子裡也沒有標籤。</p><p class="muted small">按「完成核對」會留下一筆核對紀錄。</p></div>';
  }
  const mk = Object.keys(matched);
  if (mk.length) {
    html += `<div class="card rc ok"><h3>吻合 ${m.matchedTotal} 件</h3>` +
      mk.map(c => row(itemName(c), c, matched[c])).join('') + '</div>';
  }
  if (m.reversed.length) {
    html += `<div class="banner info">另有 ${m.reversed.length} 筆已沖銷的取用，不需要標籤，會直接標成已核對。</div>`;
  }
  if (extraKeys.length) {
    const total = extraKeys.reduce((a, c) => a + m.extra[c], 0);
    html += `<div class="card rc add"><h3>有袋沒掃 ${total} 件（會自動補登）</h3>` +
      extraKeys.map(c => row(itemName(c), c, m.extra[c])).join('') +
      '<div class="small" style="margin-top:10px"><b>責任人</b>（上次核對後在本店送出過紀錄的人）</div>' +
      '<div class="chips resp">' +
      (RC.cands.length
        ? RC.cands.map(c => `<button class="chip ${RC.resp === c ? 'on' : ''}" data-resp="${esc(c)}">${esc(c)} ${esc(staffName(c))}</button>`).join('') +
          (RC.cands.length > 1 ? `<button class="chip ${RC.resp ? '' : 'on'}" data-resp="">先不選（店長判斷）</button>` : '')
        : '<span class="muted small">找不到可能的人，由店長判斷</span>') +
      '</div></div>';
  }
  const st = rcState();
  if (miss.length) {
    const units = miss.reduce((a, r) => a + r.missing, 0);
    const { issues, full, deferred: defer } = st;   // full：合計滿 12 筆
    html += `<div class="card rc miss"><h3>還有 ${units} 件取用沒有對到袋子</h3>
      <p class="small" style="margin:0 0 6px">請先找找回收桶、桌面、垃圾桶。找到了就按「找到了」回去掃；找不到再逐件選擇。</p>
      <p class="small ${full || st.overFull ? 'warn-text' : 'muted'}" style="margin:0 0 6px">「多掃了」和「袋子不見」一次最多處理 ${RECON_MAX_ISSUES} 筆（其中「多掃了」最多 ${RECON_MAX_OVER} 筆），目前 ${issues} 筆。` +
      (st.mustLeft ? `上面 ${st.mustLeft} 筆有部分對到袋子，一定要這次選，已先保留額度。` : '') +
      (full ? (defer.length ? `<b>已經選滿，剩下 ${defer.length} 筆先不處理，會留到下次核對，並會通報店長。</b>` : '<b>已經選滿。</b>') : '') +
      (!full && st.overFull ? (defer.length
        ? `<b>「多掃了」已經選滿 ${RECON_MAX_OVER} 筆。剩下 ${defer.length} 筆可以選「袋子不見了」，或不選、留到下次核對（會通報店長）。</b>`
        : `<b>「多掃了」已經選滿 ${RECON_MAX_OVER} 筆。</b>`) : '') + '</p>' +
      (st.stuck ? `<div class="banner warn">部分對到袋子的取用超過 ${RECON_MAX_ISSUES} 筆，一次送不出去。請先不要把袋子倒進循環箱，聯絡店長處理。</div>` : '');
    miss.forEach(r => {
      const deferred = defer.includes(r.id);
      for (let u = 0; u < r.missing; u++) {
        const k = r.id + '|' + u;
        const v = RC.unit[k];
        // 按下去會超過上限的選項不能按
        const offOver = !st.canPick(r, u, 'over'), offLost = !st.canPick(r, u, 'lost');
        html += `<div class="rcrow ${deferred ? 'deferred' : ''}"><div class="nm"><b>${esc(itemName(r.code))}</b><small>${esc(fmtTime(new Date(r.at)).slice(5))}・${esc(staffName(r.staff))} 取用${r.matched ? '・<b>部分對到袋子，必選</b>' : ''}${deferred ? '・<b>留到下次核對</b>' : ''}</small></div>
          <div class="pick2">
            <button class="found" data-found="1">找到了</button>
            <button class="over ${v === 'over' ? 'on' : ''}" data-unit="${esc(k)}" data-v="over" ${offOver ? 'disabled' : ''}>多掃了</button>
            <button class="lost ${v === 'lost' ? 'on' : ''}" data-unit="${esc(k)}" data-v="lost" ${offLost ? 'disabled' : ''}>袋子不見了</button>
          </div></div>`;
      }
    });
    html += '<p class="muted small" style="margin:8px 0 0">多掃了：當初掃了但其實沒拿，會沖銷那一件。袋子不見了：會開差異案件，晚上通報店長。</p></div>';
  }
  $('#rcBody').innerHTML = html;
  const p = st.pending;
  const over = st.issues > RECON_MAX_ISSUES || st.overRows > RECON_MAX_OVER;
  $('#rcHint').textContent = over ? '超過一次的上限，請取消幾筆' : p ? `還有 ${p} 件沒選` : '確認無誤後按完成';
  $('#rcSubmit').disabled = p > 0 || over || st.stuck;
}

$('#rcBody').addEventListener('click', e => {
  if (e.target.closest('[data-found]')) {
    RC.match = null;
    history.back();
    toast('請把找到的袋子掃進來，再按「掃描結束」');
    return;
  }
  const u = e.target.closest('[data-unit]');
  if (u) {
    if (u.disabled) return;
    const k = u.dataset.unit;
    // 再按一次同一個選項＝取消（選滿上限時才能改選別筆）
    RC.unit[k] = RC.unit[k] === u.dataset.v ? undefined : u.dataset.v;
    if (!RC.unit[k]) delete RC.unit[k];
    renderRecon();
    return;
  }
  const r = e.target.closest('[data-resp]');
  if (r) { RC.resp = r.dataset.resp || null; renderRecon(); }
});

function reconNotify(plan, loc, staff) {
  const lines = [];
  if (plan.extra.length) {
    lines.push('有袋沒掃（已補登）：' + plan.extra.map(e => `${itemName(e.code)}×${e.qty}`).join('、') +
      '　責任人：' + (plan.resp ? staffName(plan.resp) : '待指定（' + (plan.respCands.map(staffName).join('、') || '無') + '）'));
  }
  if (plan.cases.length) {
    lines.push('袋子不見了：' + plan.cases.map(c => `${itemName(c.code)}×${c.qty}（${staffName(c.staff)} 取用）`).join('、'));
  }
  if (plan.summary.deferred) {
    lines.push(`超過一次的處理上限，還有 ${plan.summary.deferred} 件取用留到下次核對（仍是未核對）`);
  }
  if (!lines.length) return null;
  return `【回收桶核對】${storeName(loc)}　核對人：${staffName(staff)}\n` + lines.join('\n');
}

$('#rcSubmit').addEventListener('click', async () => {
  const sc = S.scan;
  const st = rcState();
  if (st.pending || st.stuck) return toast('還有沒選的項目', 'err');
  const choices = {};
  const defer = st.deferred;
  rcMissRows().forEach(r => {
    if (defer.includes(r.id)) return;
    const p = st.pick(r);
    choices[r.id] = { over: p.over, lost: p.lost };
  });
  let plan;
  try { plan = buildPlan(RC.match, RC.tags, choices, RC.resp, RC.cands, defer); } catch (e) { return toast(e.message, 'err'); }
  if (plan.reversals.length + plan.cases.length > RECON_MAX_ISSUES) return toast(`「多掃了」和「袋子不見」超過 ${RECON_MAX_ISSUES} 筆，請取消幾筆`, 'err');
  if (plan.reversals.length > RECON_MAX_OVER) return toast(`「多掃了」超過 ${RECON_MAX_OVER} 筆，請改幾筆或留到下次`, 'err');
  plan.notify = reconNotify(plan, sc.store, sc.staff);
  plan.summary.counted = sc.counted ?? null;
  const s = plan.summary;
  const ok = await confirmBox(`完成核對？\n\n吻合 ${s.matched} 件` +
    (s.added ? `\n補登 ${s.added} 件` : '') + (s.over ? `\n多掃沖銷 ${s.over} 件` : '') + (s.lost ? `\n袋子不見 ${s.lost} 件（會通報店長）` : '') +
    (s.deferred ? `\n\n⚠ 還有 ${s.deferred} 件取用超過一次上限，這次先不處理，留到下次核對。請通知店長。` : ''), '完成核對');
  if (!ok) return;
  const done = busy('寫入中…');
  try {
    const r = await FB.ops.reconcile({ uid: uid(), device: S.device, batchId: sc.batchId, loc: sc.store, staff: sc.staff, plan });
    sc.lines = [];
    sc.last = null;
    save(cartKey(sc.kind, null, sc.staff, sc.store), null);
    RC.match = null;
    SND.done();
    $('#doneTitle').textContent = '核對完成' + (r.dup ? '（先前已送出）' : '');
    $('#doneList').innerHTML = [
      ['吻合', s.matched], ['補登', s.added], ['多掃沖銷', s.over], ['袋子不見', s.lost], ['留到下次核對', s.deferred]
    ].filter(([, n]) => n).map(([t, n]) => `<li><div class="q">${n}</div><div class="nm"><b>${t}</b></div></li>`).join('') +
      '<li><div class="nm"><b style="font-size:22px;color:#0f766e">請把夾鏈袋放進循環箱</b></div></li>';
    $('#doneAgain').hidden = true;
    $('#doneHome').dataset.go = 'home';
    $('#doneHome').textContent = '回首頁';
    show('done', { push: false });
    history.replaceState({ view: 'home' }, '', '');
  } catch (e) {
    if (e.code === 'changed') { toast(e.message, 'err'); RC.match = null; history.back(); return; }
    const er = fbErr(e);
    toast(er.code === 'network' ? er.message + '（核對內容還在，可以再按「完成核對」）' : er.message, 'err');
  } finally { done(); }
});

// ───────────────────────── 記錄 ─────────────────────────

function recFrom(d) {
  const x = d.data({ serverTimestamps: 'estimate' });
  const at = x.at?.toDate ? x.at.toDate() : new Date();
  return {
    id: d.id, at, time: fmtTime(at), ymd: x.ymd, store: x.loc, staff: x.staff, code: x.code, qty: x.qty,
    type: x.type, resp: x.resp, note: x.note, check: x.check, reversed: !!x.reversedBy, devName: x.devName,
    ship: x.ship || null, caseId: x.caseId || null
  };
}

ENTER.records = () => {
  if (S.rec.mode !== 'store') S.rec.mode = 'mine';
  renderRecSeg();
  loadRecords();
};

function renderRecSeg() {
  $$('#recSeg button').forEach(b => b.classList.toggle('on', b.dataset.mode === S.rec.mode));
}

$('#recSeg').addEventListener('click', e => {
  const b = e.target.closest('button[data-mode]');
  if (!b) return;
  S.rec.mode = b.dataset.mode;
  renderRecSeg();
  renderRecords();
});
$('#recReload').addEventListener('click', loadRecords);

// 本店今天的紀錄（一次查詢：地點＋日期）
async function loadRecords() {
  $('#recList').innerHTML = '<div class="empty">載入中…</div>';
  try {
    const q = F.query(F.collection(FB.db, 'records'),
      F.where('loc', '==', curStore()), F.where('ymd', '==', FB.ops.ymd()), F.orderBy('at', 'desc'));
    const qs = await F.getDocs(q);
    S.rec.records = qs.docs.map(recFrom);
    renderRecords();
  } catch (e) {
    $('#recList').innerHTML = `<div class="empty">${esc(fbErr(e).message)}</div>`;
  }
}

// 店員只能沖銷自己今天、還沒核對的紀錄；管理者可以沖銷任何一筆
function canReverse(x) {
  if (x.type === '沖銷' || x.reversed || x.type === '出貨' || x.type === '調撥入庫' || x.type === '遺失') return false;
  if (x.type === '取用' && (x.check === '已核對' || x.check === '核對異常')) return false; // 核對過的取用改用盤點校正
  if (S.admin) return true;
  return !!S.staff && ['取用', '期初'].includes(x.type) && x.staff === S.staff.code && x.ymd === FB.ops.ymd() && (x.check === '未核對' || x.check == null);
}

function recRow(x, opts = {}) {
  const t = x.time.slice(opts.full ? 5 : 11, 16);
  const sign = x.qty > 0 ? '+' : '';
  const who = staffName(x.staff) + (x.resp ? `（責任：${staffName(x.resp)}）` : '');
  const status = (x.reversed ? '<span class="tag done">已沖銷</span>' : '') +
    (x.check && x.check !== '未核對' ? `<span class="tag done">${esc(x.check)}</span>` : '');
  const store = opts.showStore ? `${storeName(x.store)}・` : '';
  return `
    <div class="rrow ${x.reversed ? 'reversed' : ''}">
      <div class="tm">${esc(t)}</div>
      <div class="bd">
        <b>${esc(itemName(x.code))}</b>
        <small><span class="tag ${esc(x.type)}">${esc(x.type)}</span>${status}${esc(store)}${esc(who)}${x.note ? '・' + esc(x.note) : ''}</small>
      </div>
      <div class="q ${x.qty > 0 ? 'pos' : 'neg'}">${sign}${x.qty}</div>
      ${canReverse(x) ? `<button class="rev" data-rev="${esc(x.id)}">沖銷</button>` : ''}
    </div>`;
}

function renderRecords() {
  const all = S.rec.records || [];
  const me = S.staff?.code;
  const list = S.rec.mode === 'mine' ? all.filter(x => x.staff === me) : all;
  $('#recSummary').innerHTML = '';
  $('#recList').innerHTML = list.length ? list.map(x => recRow(x)).join('') : '<div class="empty">今天沒有紀錄</div>';
}

async function doReverse(id, list, after) {
  const x = list.find(r => r.id === id);
  if (!x) return;
  const ok = await confirmBox(`沖銷這一筆？\n\n${itemName(x.code)}　${x.type} ${x.qty > 0 ? '+' : ''}${x.qty}\n${x.time}\n\n會新增一筆數量相反的「沖銷」紀錄。`, '沖銷', true);
  if (!ok) return;
  const done = busy('沖銷中…');
  try {
    const staff = S.admin ? S.admin.staff : S.staff?.code;
    await FB.ops.reverse({ uid: uid(), device: S.device, batchId: newBatchId(), recordId: id, staff });
    if (S.admin) touchAdmin();
    toast('已沖銷', 'ok');
    await after();
  } catch (e) {
    toast(fbErr(e).message, 'err');
  } finally { done(); }
}

$('#recList').addEventListener('click', e => {
  const b = e.target.closest('[data-rev]');
  if (b) doReverse(b.dataset.rev, S.rec.records, loadRecords);
});

// ───────────────────────── 管理者 ─────────────────────────

function setAdmin(a) {
  S.admin = a;
  save(KEY.admin, a);
  renderTopbar();
}
function touchAdmin() {
  if (!S.admin) return;
  S.admin.last = Date.now();
  save(KEY.admin, S.admin);
}

// 登出管理者：換回匿名身分，再用手機上的裝置碼＋密鑰重新綁定（回到這台裝置的門市身分）
async function backToDevice() {
  stopListeners();
  setAdmin(null);
  await signOut(FB.auth).catch(() => {});
  await signInAnonymously(FB.auth);
  if (S.device) {
    await ensureBinding();
    startListeners();
  }
}

let loggingOut = false;
async function adminLogout(msg) {
  if (loggingOut) return;
  loggingOut = true;
  if (isAdminView(S.view) || S.scan?.mgr && S.view === 'scan') show('home');
  try { await backToDevice(); } catch (e) { toast(fbErr(e).message, 'err'); } finally { loggingOut = false; }
  renderHome();
  toast(msg || '已登出管理者');
}

function checkAdminIdle() {
  if (S.admin && Date.now() - (S.admin.last || 0) > ADMIN_IDLE_MS) adminLogout('管理者閒置 30 分鐘，已自動登出');
}
setInterval(checkAdminIdle, 30 * 1000);
['pointerdown', 'keydown'].forEach(ev => document.addEventListener(ev, () => {
  if (!S.admin) return;
  checkAdminIdle();
  if (S.admin && Date.now() - S.admin.last > 60 * 1000) touchAdmin();
}, true));

ENTER.adminLogin = () => {
  if (S.admin) { show('admin', { push: false }); return; }
  $('#admPw').value = '';
  $('#admEmail').value = load('sup_admin_email', '');
  setTimeout(() => ($('#admEmail').value ? $('#admPw') : $('#admEmail')).focus(), 50);
};

$('#admLoginBtn').addEventListener('click', async () => {
  const email = $('#admEmail').value.trim();
  const password = $('#admPw').value;
  if (!email || !password) return toast('請輸入 Email 和密碼', 'err');
  const done = busy('登入中…');
  try {
    stopListeners();
    const cred = await signInWithEmailAndPassword(FB.auth, email, password);
    await ensureBinding();
    const a = await F.getDoc(dref('admins', cred.user.uid));
    if (!a.exists()) {
      // 還不是管理者：送出申請，請現有管理者在「管理者名單」核准
      let sent = false;
      try { await FB.ops.requestAdmin(cred.user.uid, cred.user.email || email); sent = true; } catch (e) { /* 申請失敗就只提示 */ }
      await backToDevice();
      throw new AppError('login', sent
        ? '這個帳號還不是管理者，已送出申請。請現有管理者到「管理 → 管理者名單」核准後再登入。'
        : '這個帳號不在管理者名單裡');
    }
    save('sup_admin_email', email);
    // 早期從試算表同步進來的管理者沒有 Email：登入時自己補上（管理者名單才分得出誰是誰）
    const myEmail = cred.user.email || email;
    if (a.data().email !== myEmail) {
      FB.ops.updateAdmin(cred.user.uid, cred.user.uid, { name: a.data().name || myEmail, staff: a.data().staff || '', email: myEmail })
        .catch(e => console.warn('補 Email 失敗', e));
    }
    setAdmin({ uid: cred.user.uid, email, name: a.data().name || email, staff: a.data().staff || '', last: Date.now() });
    startListeners();
    $('#admPw').value = '';
    history.replaceState({ view: 'admin' }, '', '');
    show('admin', { push: false });
  } catch (e) {
    const er = fbErr(e);
    if (er.code === 'login' && !S.admin && FB.auth.currentUser?.isAnonymous === false) await backToDevice().catch(() => {});
    if (FB.auth.currentUser?.isAnonymous && S.device && !L.meta) startListeners();
    toast(er.message, 'err');
  } finally { done(); }
});
$('#admPw').addEventListener('keydown', e => { if (e.key === 'Enter') $('#admLoginBtn').click(); });
$('#admLogout').addEventListener('click', () => adminLogout());

// 管理首頁：頂端切換目前地點（七選一）
function admLoc() {
  const l = load('sup_admloc', 'W');
  return activeLocations().some(x => x.code === l) ? l : (activeLocations()[0]?.code || 'W');
}
function renderAdmin() {
  if (!S.admin) return;
  $('#admTitle').textContent = '管理（' + S.admin.name + '）';
  const cur = admLoc();
  $('#admLocs').innerHTML = activeLocations().map(l =>
    `<button data-admloc="${esc(l.code)}" class="${l.code === cur ? 'on' : ''}">${esc(l.name)}</button>`).join('');
  const l = locations().find(x => x.code === cur);
  $('#admLocInfo').innerHTML = l ? `${esc(l.code)}・${esc(l.type)}${l.note ? '・' + esc(l.note) : ''}` +
    (S.opening[cur] ? '　<b style="color:var(--danger)">期初模式開啟中</b>' : '') : '';
  $('#admInLabel').textContent = `${storeName(cur)}・${scanType({ mgr: { loc: cur, kind: '進貨' } })}`;
  $('#admShipLabel').textContent = `從${storeName(cur)}出貨`;
  adminBadges();
}

// 管理首頁的待處理數字（用計數查詢，每次只算 1 次讀取）
async function adminBadges() {
  const set = (id, n) => { const el = $(id); el.hidden = !n; el.textContent = n; };
  try {
    const [a, b, c] = await Promise.all([
      F.getCountFromServer(F.query(F.collection(FB.db, 'shipments'), F.where('status', '==', '在途'))),
      F.getCountFromServer(F.query(F.collection(FB.db, 'cases'), F.where('status', '==', '未結案'))),
      F.getCountFromServer(F.query(F.collection(FB.db, 'counts'), F.where('status', '==', '待確認')))
    ]);
    set('#admShipsN', a.data().count);
    set('#admCasesN', b.data().count);
    set('#admCountsN', c.data().count);
  } catch (e) { /* 只是提示數字 */ }
}
ENTER.admin = renderAdmin;
$('#admLocs').addEventListener('click', e => {
  const b = e.target.closest('[data-admloc]');
  if (!b) return;
  save('sup_admloc', b.dataset.admloc);
  renderAdmin();
});
$('#admIn').addEventListener('click', () => show('scan', { mgr: { loc: admLoc(), kind: '進貨' } }));

// 出貨／調撥：先選收貨地點（七個地點都可以互相調撥）
async function chooseDest(from) {
  const opts = activeLocations().filter(l => l.code !== from).map(l => ({ value: l.code, label: `${l.name}（${l.type}）` }));
  return chooseBox(`從「${storeName(from)}」出貨到哪裡？`, opts);
}
$('#admShip').addEventListener('click', async () => {
  const from = admLoc();
  const to = await chooseDest(from);
  if (to) show('scan', { mgr: { loc: from, kind: '出貨', to } });
});

// ───────── 出貨單 ─────────
const SH = { list: [], cur: null };
const SHIP_DAYS = 14;
ENTER.ships = loadShips;
$('#shReload').addEventListener('click', loadShips);
async function loadShips() {
  $('#shBody').innerHTML = '<div class="empty">載入中…</div>';
  try {
    const since = F.Timestamp.fromMillis(Date.now() - SHIP_DAYS * 86400000);
    const [a, b] = await Promise.all([
      F.getDocs(F.query(F.collection(FB.db, 'shipments'), F.where('status', '==', '在途'))),
      F.getDocs(F.query(F.collection(FB.db, 'shipments'), F.where('at', '>=', since), F.orderBy('at', 'desc')))
    ]);
    touchAdmin();
    const m = new Map();
    [...a.docs, ...b.docs].forEach(d => m.set(d.id, shipFrom(d)));
    SH.list = [...m.values()].sort((x, y) => y.at - x.at);
    renderShips();
  } catch (e) {
    $('#shBody').innerHTML = `<div class="empty">${esc(fbErr(e).message)}</div>`;
  }
}
function shipCard(sh) {
  const days = Math.floor((Date.now() - sh.at) / 86400000);
  return `<div class="card shcard" data-ship="${esc(sh.id)}">
    <span class="tag shst ${esc(sh.status)}">${esc(sh.status)}</span>
    <div class="route">${esc(srcName(sh.from))} → ${esc(storeName(sh.to))}</div>
    <div class="meta">${esc(fmtTime(sh.at))}・${Object.keys(sh.lines).length} 項 ${sh.n} 件${sh.status === '在途' && days >= 2 ? `・<b class="danger-text">已在途 ${days} 天</b>` : ''}${sh.note ? '・' + esc(sh.note) : ''}</div>
  </div>`;
}
function renderShips() {
  const open = SH.list.filter(x => x.status === '在途'), rest = SH.list.filter(x => x.status !== '在途');
  $('#shBody').innerHTML =
    `<h3 style="margin:4px">在途 ${open.length} 張</h3>` + (open.map(shipCard).join('') || '<div class="card empty">沒有在途的出貨單</div>') +
    `<h3 style="margin:14px 4px 4px">最近 ${SHIP_DAYS} 天</h3>` + (rest.map(shipCard).join('') || '<div class="card empty">沒有</div>');
}
$('#shBody').addEventListener('click', e => {
  const c = e.target.closest('[data-ship]');
  if (c) show('shipDetail', { id: c.dataset.ship });
});

ENTER.shipDetail = opts => {
  const sh = SH.list.find(x => x.id === opts.id) || SH.cur;
  if (!sh) { show('ships', { push: false }); return; }
  SH.cur = sh;
  SH.batch = newBatchId();
  renderShipDetail();
};
function renderShipDetail() {
  const sh = SH.cur;
  const wh = !isStoreLoc(sh.to);
  const canRecv = sh.status === '在途' && wh;       // 倉庫收貨：管理者確認實收，不用掃描
  $('#sdTitle').textContent = `${srcName(sh.from)} → ${storeName(sh.to)}`;
  const codes = [...new Set([...Object.keys(sh.lines), ...Object.keys(sh.recv || {})])].sort();
  let html = `<div class="card"><span class="tag shst ${esc(sh.status)}">${esc(sh.status)}</span>
    <div class="small">建立：${esc(fmtTime(sh.at))}・${esc(staffName(sh.staff))}</div>
    ${sh.recvAt ? `<div class="small">收貨：${esc(fmtTime(sh.recvAt.toDate ? sh.recvAt.toDate() : new Date()))}・${esc(staffName(sh.recvStaff))}</div>` : ''}
    ${sh.cancelAt ? `<div class="small">已撤銷：${esc(fmtTime(sh.cancelAt.toDate ? sh.cancelAt.toDate() : new Date()))}</div>` : ''}
    ${sh.note ? `<div class="small">備註：${esc(sh.note)}</div>` : ''}</div>`;
  html += '<div class="card"><div class="sdrow muted small"><div class="nm">品項</div><div class="n">出貨</div><div class="n">' + (canRecv ? '實收' : sh.recv ? '實收' : '') + '</div></div>' +
    codes.map(c => {
      const out = sh.lines[c] || 0;
      const got = sh.recv ? (sh.recv[c] || 0) : null;
      const last = canRecv ? `<input type="number" min="0" step="1" inputmode="numeric" data-rq="${esc(c)}" value="${out}">`
        : got == null ? '' : `<div class="n ${got !== out ? 'diff' : ''}">${got}</div>`;
      return `<div class="sdrow"><div class="nm"><b>${esc(itemName(c))}</b><small>${esc(c)}</small></div><div class="n">${out || '·'}</div>${last}</div>`;
    }).join('') + '</div>';
  if (sh.status === '在途' && !wh) html += '<div class="banner info">收貨地點是門市：等門市店員在「入庫」掃描收貨。</div>';
  if (canRecv) html += '<p class="muted small">倉庫收貨不用掃描：逐項核對實收數量（預設＝出貨數量），有不同時會開差異案件。</p>';
  $('#sdBody').innerHTML = html;
  $('#sdBar').hidden = sh.status !== '在途';
  $('#sdRecv').hidden = !canRecv;
}
$('#sdCancel').addEventListener('click', async () => {
  const sh = SH.cur;
  const back = sh.from === 'VENDOR' ? '' : `，${storeName(sh.from)}的庫存會加回`;
  if (!await confirmBox(`撤銷這張出貨單？\n${srcName(sh.from)} → ${storeName(sh.to)}　${sh.n} 件\n\n撤銷後門市就不能收貨${back}。`, '撤銷', true)) return;
  const done = busy('撤銷中…');
  try {
    await FB.ops.cancelShipment({ uid: uid(), device: S.device, batchId: SH.batch, shipId: sh.id, staff: S.admin.staff });
    touchAdmin();
    toast('已撤銷', 'ok');
    history.back();
    loadShips();
  } catch (e) { toast(e.code === 'changed' ? e.message : fbErr(e).message, 'err'); } finally { done(); }
});
$('#sdRecv').addEventListener('click', async () => {
  const sh = SH.cur;
  const recv = {};
  for (const inp of $$('#sdBody [data-rq]')) {
    const v = inp.value.trim();
    if (!/^\d+$/.test(v)) return toast('實收數量要是 0 以上的整數', 'err');
    if (+v) recv[inp.dataset.rq] = +v;
  }
  const diffs = FB.ops.shipDiffs(sh.lines, recv);
  if (!await confirmBox(`確認入帳到「${storeName(sh.to)}」？` +
    (diffs.length ? '\n\n和出貨單不同（會開差異案件）：\n' + diffs.map(d => `${d.source} ${itemName(d.code)} ×${d.qty}`).join('\n') : '\n\n實收和出貨單一致。'), '確認入帳')) return;
  const done = busy('入帳中…');
  try {
    await FB.ops.receive({ uid: uid(), device: S.device, batchId: SH.batch, shipId: sh.id, staff: S.admin.staff, recv, notify: recvNotify(sh.to, S.admin.staff) });
    touchAdmin();
    toast('已入帳', 'ok');
    history.back();
    loadShips();
  } catch (e) { toast(e.code === 'changed' ? e.message : fbErr(e).message, 'err'); } finally { done(); }
});

// ───────── 取貨清單：目前數量＋在途 < 基準量 ─────────
const PK = { to: '', from: '', stock: {}, src: {}, transit: {}, rows: [] };
ENTER.pick = () => {
  const withBase = activeLocations().filter(l => Object.values(S.data?.locItems?.[l.code] || {}).some(c => c.base > 0));
  if (!withBase.some(l => l.code === PK.to)) PK.to = withBase.find(l => isStoreLoc(l.code))?.code || withBase[0]?.code || '';
  $('#pkTo').innerHTML = withBase.map(l => `<button data-pkto="${esc(l.code)}" class="${l.code === PK.to ? 'on' : ''}">${esc(l.name)}</button>`).join('') ||
    '<span class="muted small">還沒有地點設定基準量</span>';
  pickDefaultFrom();
  loadPick();
};
function pickDefaultFrom() {
  const locs = activeLocations().filter(l => l.code !== PK.to);
  // 預設從該店的子倉庫撿貨；沒有就主倉庫
  const sub = locs.find(l => l.type === '子倉庫' && l.store === PK.to);
  const main = locs.find(l => l.type === '主倉庫');
  if (!locs.some(l => l.code === PK.from) || PK.autoFrom) { PK.from = (sub || main || locs[0])?.code || ''; PK.autoFrom = true; }
  $('#pkFrom').innerHTML = locs.map(l => `<option value="${esc(l.code)}" ${l.code === PK.from ? 'selected' : ''}>${esc(l.name)}（${esc(l.type)}）</option>`).join('');
}
$('#pkTo').addEventListener('click', e => {
  const b = e.target.closest('[data-pkto]');
  if (!b) return;
  PK.to = b.dataset.pkto;
  PK.autoFrom = true;
  ENTER.pick();
});
$('#pkFrom').addEventListener('change', e => { PK.from = e.target.value; PK.autoFrom = false; loadPick(); });
async function loadPick() {
  PK.sel = null;
  $('#pkBody').innerHTML = '<div class="empty">計算中…</div>';
  if (!PK.to) { $('#pkBody').innerHTML = '<div class="empty">沒有資料</div>'; return; }
  try {
    const [st, src, tr] = await Promise.all([
      F.getDoc(dref('stock', PK.to)), PK.from ? F.getDoc(dref('stock', PK.from)) : null,
      F.getDocs(F.query(F.collection(FB.db, 'shipments'), F.where('to', '==', PK.to), F.where('status', '==', '在途')))
    ]);
    touchAdmin();
    PK.stock = st.data()?.q || {};
    PK.src = src?.data()?.q || {};
    PK.transit = {};
    tr.docs.forEach(d => Object.entries(d.data().lines || {}).forEach(([c, n]) => { PK.transit[c] = (PK.transit[c] || 0) + n; }));
    renderPick2();
  } catch (e) {
    $('#pkBody').innerHTML = `<div class="empty">${esc(fbErr(e).message)}</div>`;
  }
}
function renderPick2() {
  const conf = S.data?.locItems?.[PK.to] || {};
  PK.rows = (S.data?.items || []).filter(i => i.active && conf[i.code]?.base > 0).map(i => {
    const q = PK.stock[i.code] || 0, t = PK.transit[i.code] || 0, b = conf[i.code].base;
    return { code: i.code, q, t, b, need: Math.max(0, b - q - t), have: PK.src[i.code] || 0 };
  }).filter(r => r.need > 0);
  // 撿貨地點有貨、但收貨地點不缺的品項（老闆 12-09 決定加）：預設不勾，店長自己決定要不要多補
  const needSet = new Set(PK.rows.map(r => r.code));
  PK.extra = PK.from ? (S.data?.items || []).filter(i => i.active && !needSet.has(i.code) && (PK.src[i.code] || 0) > 0).map(i => ({
    code: i.code, q: PK.stock[i.code] || 0, t: PK.transit[i.code] || 0, b: conf[i.code]?.base || 0, need: 0, have: PK.src[i.code] || 0, extra: true
  })) : [];
  // 預設只勾「撿貨地點有庫存」的品項，數量取 需補 與 現有 的較小值；要全部帶入請按「全選需補」
  if (!PK.sel) pkSelect('stock');
  const needTotal = PK.rows.reduce((a, r) => a + r.need, 0);
  const extraHtml = !PK.extra.length ? '' : `
      <details class="pkextra" ${PK.extraOpen ? 'open' : ''}>
        <summary>${esc(storeName(PK.from))}有貨、${esc(storeName(PK.to))}不缺：${PK.extra.length} 項（可勾選多補）</summary>
        <p class="muted small" style="margin:6px 0 8px">這些品項${esc(storeName(PK.to))}目前＋在途已經達到基準量（或沒設基準量）。勾選後預設帶入 1 件，可在出貨畫面再增減。</p>
        <table class="ov pk"><thead><tr><th>帶入</th><th style="text-align:left">品項</th><th>目前</th><th>在途</th><th>基準</th><th>${esc(storeName(PK.from))}</th></tr></thead><tbody>` +
        PK.extra.map(r => `<tr class="${PK.sel[r.code] ? 'on' : ''}" data-pkrow="${esc(r.code)}"><td><input type="checkbox" ${PK.sel[r.code] ? 'checked' : ''}></td>
          <td class="nm">${esc(itemName(r.code))}<small>${esc(r.code)}</small></td><td>${r.q}</td><td>${r.t || '·'}</td><td>${r.b || '—'}</td>
          <td><span class="qq">${r.have}</span></td></tr>`).join('') + '</tbody></table></details>';
  if (!PK.rows.length) {
    $('#pkBody').innerHTML = '<div class="empty">不用補貨 👍</div>' + extraHtml;
  } else {
    $('#pkBody').innerHTML = `
      <div class="pkbar">
        <button class="btn sm ghost" data-pksel="all">全選需補</button>
        <button class="btn sm ghost" data-pksel="stock">只選有庫存</button>
        <button class="btn sm ghost" data-pksel="none">全不選</button>
      </div>
      <p class="muted small" style="margin:6px 0 8px">共 ${PK.rows.length} 項、需補 ${needTotal} 件。勾選的品項才會帶入出貨，數量可在出貨畫面再增減。</p>
      <table class="ov pk"><thead><tr><th>帶入</th><th style="text-align:left">品項</th><th>目前</th><th>在途</th><th>基準</th><th>需補</th><th>${esc(storeName(PK.from))}</th></tr></thead><tbody>` +
      PK.rows.map(r => `<tr class="${PK.sel[r.code] ? 'on' : ''}" data-pkrow="${esc(r.code)}"><td><input type="checkbox" ${PK.sel[r.code] ? 'checked' : ''}></td>
        <td class="nm">${esc(itemName(r.code))}<small>${esc(r.code)}</small></td><td>${r.q}</td><td>${r.t || '·'}</td><td>${r.b}</td>
        <td><b>${r.need}</b></td><td class="${r.have < r.need ? 'short' : ''}"><span class="qq">${r.have}</span></td></tr>`).join('') + '</tbody></table>' + extraHtml;
  }
  pkTotals();
}
function pkSelect(mode) {
  PK.sel = {};
  PK.rows.forEach(r => {
    const n = mode === 'all' ? r.need : mode === 'stock' ? Math.min(r.need, r.have) : 0;
    if (n > 0) PK.sel[r.code] = n;
  });
}
function pkTotals() {
  const sel = PK.sel || {};
  const items = Object.keys(sel).length, units = Object.values(sel).reduce((a, n) => a + n, 0);
  $('#pkTotal').textContent = units;
  $('#pkItems').textContent = items;
  $('#pkGo').disabled = !units || !PK.from;
}
$('#pkBody').addEventListener('click', e => {
  const b = e.target.closest('[data-pksel]');
  if (b) { pkSelect(b.dataset.pksel); renderPick2(); return; }
  const tr = e.target.closest('[data-pkrow]');
  if (!tr) return;
  const r = [...PK.rows, ...(PK.extra || [])].find(x => x.code === tr.dataset.pkrow);
  if (!r) return;
  if (PK.sel[r.code]) delete PK.sel[r.code];
  else PK.sel[r.code] = r.extra ? 1 : r.have > 0 ? Math.min(r.need, r.have) : r.need;
  tr.classList.toggle('on', !!PK.sel[r.code]);
  tr.querySelector('input').checked = !!PK.sel[r.code];
  pkTotals();
});
$('#pkBody').addEventListener('toggle', e => { if (e.target.matches('.pkextra')) PK.extraOpen = e.target.open; }, true);
$('#pkGo').addEventListener('click', () => {
  const preset = [...PK.rows, ...(PK.extra || [])].filter(r => PK.sel?.[r.code]).map(r => ({ code: r.code, qty: PK.sel[r.code] }));
  if (!preset.length || !PK.from) return;
  show('scan', { mgr: { loc: PK.from, kind: '出貨', to: PK.to }, preset });
});

// ───────── 盤點（D 階段）─────────
// 管理者發起（地點＋範圍）→ 門市（倉庫由管理者）逐格盲盤 → 全部完成「待確認」→ 管理者確認，差額寫「校正」
const CT = { list: [], cur: null, cells: null, admin: false, loc: '', zones: null };
const CT_DAYS = 60;

function countZone(loc, code, conf) {
  return conf?.zone && conf.zone !== '無' ? conf.zone : zoneOf(conf?.position || '');
}
// 依地點與範圍展開要盤的格子：{ pos: { '0': 位置 }, expect: { '0': [品項代碼] }, n: 品項數 }
//   zones＝null 代表全部。門市固定列出 A01～A06、A0、B、X、急救包（空的格子也要看，可能有放錯的）。
function countPlan(loc, zones) {
  const conf = S.data?.locItems?.[loc] || {};
  const inScope = z => !zones || zones.includes(z);
  const byPos = new Map();
  if (isStoreLoc(loc)) POSITIONS.filter(p => p && inScope(zoneOf(p))).forEach(p => byPos.set(p, []));
  (S.data?.items || []).filter(i => i.active).forEach(i => {
    const c = conf[i.code];
    if (!inScope(countZone(loc, i.code, c))) return;
    const p = c?.position || '未設位置';
    if (!byPos.has(p)) byPos.set(p, []);
    byPos.get(p).push(i.code);
  });
  const order = p => { const i = POSITIONS.indexOf(p); return p === '未設位置' ? 999 : i < 0 ? 500 : i; };
  const list = [...byPos.keys()].sort((a, b) => order(a) - order(b) || a.localeCompare(b));
  const pos = {}, expect = {};
  list.forEach((p, i) => { pos[i] = p; expect[i] = byPos.get(p).sort(); });
  return { pos, expect, n: list.reduce((a, p) => a + byPos.get(p).length, 0) };
}
function countZones(loc) {
  const conf = S.data?.locItems?.[loc] || {};
  const z = new Set();
  (S.data?.items || []).filter(i => i.active).forEach(i => { const v = countZone(loc, i.code, conf[i.code]); if (v) z.add(v); });
  return [...z].sort();
}

ENTER.counts = () => {
  if (!CT.loc || !activeLocations().some(l => l.code === CT.loc)) CT.loc = admLoc();
  $('#ctLoc').innerHTML = activeLocations().map(l => `<option value="${esc(l.code)}" ${l.code === CT.loc ? 'selected' : ''}>${esc(l.name)}（${esc(l.type)}）</option>`).join('');
  CT.zones = null;
  renderCtScope();
  loadCounts();
};
$('#ctReload').addEventListener('click', loadCounts);
$('#ctLoc').addEventListener('change', e => { CT.loc = e.target.value; CT.zones = null; renderCtScope(); });
function renderCtScope() {
  const zs = countZones(CT.loc);
  $('#ctScope').innerHTML = `<div class="seg wrap"><button data-ctall class="${CT.zones ? '' : 'on'}">全部</button>` +
    zs.map(z => `<button data-ctzone="${esc(z)}" class="${CT.zones?.includes(z) ? 'on' : ''}">${esc(z)}</button>`).join('') + '</div>' +
    (zs.length ? '<div class="muted small" style="margin-top:4px">點盤點區可以多選；選「全部」就是整個地點。</div>' : '');
  const p = countPlan(CT.loc, CT.zones);
  const np = Object.keys(p.pos).length;
  $('#ctPreview').textContent = np ? `共 ${np} 個位置、${p.n} 個品項：` + Object.values(p.pos).join('、') : '這個範圍沒有品項';
  $('#ctCreate').disabled = !np;
}
$('#ctScope').addEventListener('click', e => {
  if (e.target.closest('[data-ctall]')) CT.zones = null;
  const b = e.target.closest('[data-ctzone]');
  if (b) {
    const z = b.dataset.ctzone;
    const cur = CT.zones || [];
    CT.zones = cur.includes(z) ? cur.filter(x => x !== z) : [...cur, z];
    if (!CT.zones.length) CT.zones = null;
  }
  renderCtScope();
});
$('#ctCreate').addEventListener('click', async () => {
  const loc = CT.loc;
  const p = countPlan(loc, CT.zones);
  if (!Object.keys(p.pos).length) return;
  const scope = CT.zones ? CT.zones.join('、') : '全部';
  if (!await confirmBox(`在「${storeName(loc)}」發起盤點？\n範圍：${scope}\n共 ${Object.keys(p.pos).length} 個位置、${p.n} 個品項`, '建立')) return;
  const done = busy('建立中…');
  try {
    // 同一地點同時兩張盤點：門市只看得到一張，兩張都確認還會重複校正 → 直接擋。
    //   向伺服器即時查（畫面上的清單可能還沒載完、或另一位管理者剛建立）
    const qs = await FB.ops.net(() => F.getDocsFromServer(F.query(F.collection(FB.db, 'counts'), F.where('status', 'in', ['進行中', '待確認']))), { read: true })();
    // 逾時重按：同一地點同一範圍沿用上次的盤點ID，就算上次其實已建立也不會開出第二張
    const sig = loc + '|' + scope;
    if (CT.pending?.sig !== sig) CT.pending = { sig, id: 'C' + newBatchId() };
    if (qs.docs.some(d => d.id === CT.pending.id)) {
      // 上次逾時那張其實已經建好、而且還沒結束
      CT.pending = null;
      loadCounts();
      return toast('已建立盤點單（上次其實已經送出成功）', 'ok');
    }
    const open = qs.docs.filter(d => d.data().loc === loc);
    if (open.length) {
      loadCounts();
      return toast(`「${storeName(loc)}」已經有一張盤點還沒結束（${open[0].data().status}），請先確認或撤銷那一張`, 'err');
    }
    const r = await FB.ops.createCount({ uid: uid(), countId: CT.pending.id, loc, scope: CT.zones || '全部', pos: p.pos, expect: p.expect, staff: S.admin.staff || '' });
    CT.pending = null;
    touchAdmin();
    loadCounts();
    // 這個ID已存在、但不在「進行中／待確認」→ 上次建好的那張已被撤銷或確認了，這次沒有開新單
    if (r?.dup) return toast(`上次建立的盤點單已經${r.status || '結束'}，這次沒有開新單。請再按一次「建立」`, 'err');
    toast('已建立盤點單', 'ok');
  } catch (e) { toast(fbErr(e).message, 'err'); } finally { done(); }
});

async function loadCounts() {
  $('#ctBody').innerHTML = '<div class="empty">載入中…</div>';
  try {
    const since = F.Timestamp.fromMillis(Date.now() - CT_DAYS * 86400000);
    const [a, b] = await Promise.all([
      F.getDocs(F.query(F.collection(FB.db, 'counts'), F.where('status', 'in', ['進行中', '待確認']))),
      F.getDocs(F.query(F.collection(FB.db, 'counts'), F.where('at', '>=', since), F.orderBy('at', 'desc')))
    ]);
    touchAdmin();
    const m = new Map();
    [...a.docs, ...b.docs].forEach(d => m.set(d.id, shipFrom(d)));
    CT.list = [...m.values()].sort((x, y) => y.at - x.at);
    renderCounts();
  } catch (e) {
    $('#ctBody').innerHTML = `<div class="empty">${esc(fbErr(e).message)}</div>`;
  }
}
function scopeText(c) { return Array.isArray(c.scope) ? c.scope.join('、') : '全部'; }
function countCard(c) {
  const n = Object.keys(c.pos).length, d = Object.keys(c.done || {}).length;
  return `<div class="card shcard" data-count="${esc(c.id)}">
    <span class="tag shst ${esc(c.status)}">${esc(c.status)}</span>
    <div class="route">${esc(storeName(c.loc))}・${esc(scopeText(c))}</div>
    <div class="meta">${esc(fmtTime(c.at))} 發起・已完成 ${d}／${n} 個位置${c.status === '已確認' && c.adj ? `・校正 ${Object.keys(c.adj).length} 項` : ''}</div>
  </div>`;
}
function renderCounts() {
  const open = CT.list.filter(x => ['進行中', '待確認'].includes(x.status)), rest = CT.list.filter(x => !open.includes(x));
  $('#ctBody').innerHTML =
    `<h3 style="margin:4px">進行中／待確認 ${open.length} 張</h3>` + (open.map(countCard).join('') || '<div class="card empty">沒有</div>') +
    `<h3 style="margin:14px 4px 4px">最近 ${CT_DAYS} 天</h3>` + (rest.map(countCard).join('') || '<div class="card empty">沒有</div>');
}
$('#ctBody').addEventListener('click', e => {
  const c = e.target.closest('[data-count]');
  if (c) show('countDetail', { id: c.dataset.count, admin: true });
});

// ── 盤點單明細 ──
ENTER.countDetail = async opts => {
  if (opts.id) { CT.admin = !!opts.admin && !!S.admin; CT.cur = { id: opts.id }; }
  if (!CT.cur) { show('home', { push: false }); return; }
  CT.cells = null;
  if (!CT.admin) {
    const c = S.counts.find(x => x.id === CT.cur.id);
    if (c) { CT.cur = c; renderCountDetail(); return; }
  }
  $('#cdBody').innerHTML = '<div class="empty">載入中…</div>';
  $('#cdBar').hidden = true;
  try {
    const s = await F.getDoc(F.doc(FB.db, 'counts', CT.cur.id));
    if (!s.exists()) throw new Error('找不到這張盤點單');
    CT.cur = shipFrom(s);
    if (CT.admin) {
      touchAdmin();
      if (['待確認', '已確認'].includes(CT.cur.status) || Object.keys(CT.cur.done || {}).length) {
        const cells = {};
        await Promise.all(Object.keys(CT.cur.done || {}).map(async k => {
          cells[k] = (await F.getDoc(F.doc(FB.db, 'counts', CT.cur.id, 'cells', k))).data();
        }));
        CT.cells = cells;
      }
    }
    renderCountDetail();
  } catch (e) {
    $('#cdBody').innerHTML = `<div class="empty">${esc(fbErr(e).message)}</div>`;
  }
};
// 門市畫面：別台手機完成格子、或盤點被撤銷／全部完成時
function onCountsChanged() {
  const c = S.counts.find(x => x.id === CT.cur?.id);
  if (c) { CT.cur = c; renderCountDetail(); return; }
  toast('這張盤點已經全部完成或被撤銷了');
  show('home', { push: false });
}
function renderCountDetail() {
  const c = CT.cur;
  $('#cdTitle').textContent = `盤點：${storeName(c.loc)}`;
  const keys = Object.keys(c.pos).sort((a, b) => a - b);
  const nDone = Object.keys(c.done || {}).length;
  const canDo = c.status === '進行中' && (CT.admin ? true : isStoreLoc(c.loc) && c.loc === curStore());
  let html = `<div class="card">
    <span class="tag shst ${esc(c.status)}">${esc(c.status)}</span>
    <div class="route" style="font-weight:800">${esc(storeName(c.loc))}・${esc(scopeText(c))}</div>
    <div class="meta muted small">${esc(fmtTime(c.at))} 發起・已完成 ${nDone}／${keys.length} 個位置</div>
    ${c.status === '進行中' ? '<p class="small" style="margin:8px 0 0">點一個還沒完成的位置開始盤點。盲盤：畫面不會顯示系統數量。</p>' : ''}
  </div><div class="card"><ul class="list">` + keys.map(k => {
    const d = c.done?.[k];
    const n = (c.expect?.[k] || []).length;
    return `<li class="ctpos ${d ? 'done' : canDo ? 'todo' : ''}" ${!d && canDo ? `data-cell="${esc(k)}"` : ''}>
      <div class="ck">${d ? '✓' : ''}</div>
      <div class="nm"><b>${esc(c.pos[k])}</b><small>${d ? `${esc(staffName(d.staff))}・${esc(fmtTime(d.at?.toDate ? d.at.toDate() : new Date()).slice(5))}` : `${n} 個品項`}</small></div>
      ${!d && canDo ? '<span class="go">盤點 ›</span>' : ''}
    </li>`;
  }).join('') + '</ul></div>';
  if (CT.admin && CT.cells && ['待確認', '已確認'].includes(c.status)) html += countDiffHtml(c);
  $('#cdBody').innerHTML = html;
  $('#cdBar').hidden = !(CT.admin && ['進行中', '待確認'].includes(c.status));
  $('#cdConfirm').hidden = c.status !== '待確認';
}
function countDiffHtml(c) {
  const { rows, outside } = FB.ops.countResult(c, CT.cells);
  const diff = rows.filter(r => r.diff).sort((a, b) => Math.abs(b.diff) - Math.abs(a.diff));
  const moved = rows.filter(r => r.misplaced.length);
  const fa = list => list.map(f => `${esc(f.pos)} ${f.n}`).join('、');
  let h = `<div class="card"><h3 style="margin-top:0">${c.status === '已確認' ? '盤點結果（已校正）' : '差異（確認後寫入校正）'}</h3>
    <p class="muted small" style="margin:0 0 8px">差異＝實盤 − 該位置送出當下的系統數量。用差額校正，盤點期間的取用不會被蓋掉。</p>`;
  h += diff.length ? `<table class="ov"><thead><tr><th style="text-align:left">品項</th><th>系統</th><th>實盤</th><th>差異</th></tr></thead><tbody>` +
    diff.map(r => `<tr><td class="nm">${esc(itemName(r.code))}<small>${esc(r.code)}・${esc(r.home)}</small></td><td>${r.sys}</td><td>${r.counted}</td>
      <td class="${r.diff < 0 ? 'short' : ''}"><span class="qq">${r.diff > 0 ? '+' : ''}${r.diff}</span></td></tr>`).join('') + '</tbody></table>'
    : '<div class="banner ok">全部一致，沒有差異 👍</div>';
  h += `<p class="muted small" style="margin:8px 0 0">共盤 ${rows.length} 項，${diff.length} 項有差異。</p></div>`;
  if (moved.length || outside.length) {
    h += `<div class="card"><h3 style="margin-top:0">位置不符</h3><p class="muted small" style="margin:0 0 8px">已算進實盤；請把東西放回正確位置。</p><ul class="list">` +
      moved.map(r => `<li><div class="nm"><b>${esc(itemName(r.code))}</b><small>應在 ${esc(r.home)}，在 ${fa(r.misplaced)} 找到</small></div></li>`).join('') +
      outside.map(r => `<li><div class="nm"><b>${esc(itemName(r.code))}</b><small>不在這次範圍：在 ${fa(r.foundAt)} 找到 ${r.counted} 件（不校正）</small></div></li>`).join('') +
      '</ul></div>';
  }
  return h;
}
$('#cdBody').addEventListener('click', e => {
  const li = e.target.closest('[data-cell]');
  if (!li) return;
  const c = CT.cur, k = li.dataset.cell;
  if (CT.admin && !S.admin.staff) { toast('這個管理者帳號沒有設定人員代碼，請先到「管理者名單」設定', 'err'); return; }
  if (!CT.admin && !S.staff) { toast('請先輸入人員代碼', 'err'); show('home'); return; }
  show('scan', { count: { id: c.id, key: k, pos: c.pos[k], loc: c.loc, expect: c.expect?.[k] || [], admin: CT.admin } });
});
$('#cdCancel').addEventListener('click', async () => {
  const c = CT.cur;
  if (!await confirmBox(`撤銷「${storeName(c.loc)}」這張盤點？\n已盤的位置會作廢，不會動到庫存。`, '撤銷盤點', true)) return;
  const done = busy('撤銷中…');
  try {
    await FB.ops.cancelCount({ uid: uid(), countId: c.id, staff: S.admin.staff || '' });
    touchAdmin();
    toast('已撤銷', 'ok');
    show('countDetail', { id: c.id, admin: true, push: false });
  } catch (e) { toast(fbErr(e).message, 'err'); } finally { done(); }
});
$('#cdConfirm').addEventListener('click', async () => {
  const c = CT.cur;
  const { rows } = FB.ops.countResult(c, CT.cells || {});
  const diff = rows.filter(r => r.diff);
  if (!await confirmBox(diff.length
    ? `確認盤點結果，寫入 ${diff.length} 筆校正？\n\n` + diff.map(r => `${itemName(r.code)} ${r.diff > 0 ? '+' : ''}${r.diff}`).join('\n')
    : '全部一致，確認後結束這張盤點？', '確認')) return;
  const done = busy('寫入中…');
  try {
    const r = await FB.ops.confirmCount({ uid: uid(), device: S.device, batchId: newBatchId(), countId: c.id, staff: S.admin.staff || '' });
    touchAdmin();
    toast(r.dup ? '先前已確認' : `已確認，校正 ${Object.keys(r.adj || {}).length} 項`, 'ok');
    show('countDetail', { id: c.id, admin: true, push: false });
  } catch (e) { toast(fbErr(e).message, 'err'); } finally { done(); }
});

// 盤點一格：送出
async function submitCountCell() {
  const sc = S.scan;
  if (sc.state === 'confirm') nextScan();
  const got = {};
  sc.lines.forEach(l => { got[l.code] = (got[l.code] || 0) + 1; });
  const exp = sc.count.expect || [];
  const zero = exp.filter(c => !got[c]);
  const wrong = Object.keys(got).filter(c => !exp.includes(c));
  const ok = await confirmBox(`「${sc.count.pos}」這個位置完成？共掃了 ${sc.lines.length} 件。\n\n` +
    (Object.keys(got).length ? Object.keys(got).map(c => `${itemName(c)} × ${got[c]}${wrong.includes(c) ? '（位置不符）' : ''}`).join('\n') : '（沒有掃到任何標籤）') +
    (zero.length ? `\n\n沒掃到、會記為 0：\n${zero.map(itemName).join('、')}` : '') + '\n\n送出後這個位置就不能再改。', '這個位置完成');
  if (!ok) return;
  const done = busy('送出中…');
  try {
    const r = await FB.ops.submitCell({ uid: uid(), device: S.device, countId: sc.count.id, key: sc.count.key, staff: sc.staff, got });
    if (sc.count.admin) touchAdmin();
    sc.lines = [];
    sc.last = null;
    saveCart();
    SND.done();
    toast(r.all ? '全部位置都完成了，等管理者確認' : `「${sc.count.pos}」完成`, 'ok');
    const back = { id: sc.count.id, admin: sc.count.admin, push: false };
    if (r.all && !sc.count.admin) { show('home', { push: false }); history.replaceState({ view: 'home' }, '', ''); return; }
    show('countDetail', back);
    history.replaceState({ view: 'countDetail' }, '', '');
  } catch (e) {
    if (e?.code === 'changed') {
      // 只有「這一格是這台裝置、這個人完成的」才可能是剛才其實送出成功（回應斷線）；
      //   盤點單被撤銷、或別人先盤完這一格 → 這次掃的沒有送出，要明確告訴店員
      const mine = e.reason === 'done' && e.doneBy?.device === S.device?.code && e.doneBy?.staff === sc.staff;
      sc.lines = []; sc.last = null; saveCart();
      if (mine) toast(e.all ? `「${sc.count.pos}」已經完成了（剛才其實已經送出成功），全部位置都完成了` : `「${sc.count.pos}」已經完成了（剛才其實已經送出成功），請看盤點進度`, 'ok');
      else if (e.reason === 'done') toast(`「${sc.count.pos}」已經由 ${staffName(e.doneBy?.staff) || '其他人'} 先完成了，你剛才掃的結果沒有送出`, 'err');
      else toast(e.message, 'err');
      // 盤點單已撤銷，或最後一格完成（全部完成）：門市回首頁；管理者回盤點清單
      if (e.reason === 'closed' || (mine && e.all)) {
        const to = sc.count.admin ? 'counts' : 'home';
        show(to, { push: false }); history.replaceState({ view: to }, '', ''); return;
      }
      show('countDetail', { id: sc.count.id, admin: sc.count.admin, push: false });
      history.replaceState({ view: 'countDetail' }, '', '');
      return;
    }
    const er = fbErr(e);
    toast(er.code === 'network' ? er.message + '（掃描結果還在）' : er.message, 'err');
  } finally { done(); }
}

// ───────── 差異案件：短收、多收、袋子不見 → 管理者結案 ─────────
const CS = { mode: 'open', list: [] };
ENTER.cases = loadCases;
$('#csReload').addEventListener('click', loadCases);
$('#csSeg').addEventListener('click', e => {
  const b = e.target.closest('[data-m]');
  if (!b) return;
  CS.mode = b.dataset.m;
  $$('#csSeg button').forEach(x => x.classList.toggle('on', x === b));
  loadCases();
});
function caseFrom(d) {
  const x = d.data({ serverTimestamps: 'estimate' });
  const t = v => v?.toDate ? v.toDate() : null;
  return { id: d.id, ...x, at: t(x.at) || new Date(), closeAt: t(x.closeAt) };
}
async function loadCases() {
  $('#csBody').innerHTML = '<div class="empty">載入中…</div>';
  try {
    const q = CS.mode === 'open'
      ? F.query(F.collection(FB.db, 'cases'), F.where('status', '==', '未結案'))
      : F.query(F.collection(FB.db, 'cases'), F.where('status', '==', '已結案'), F.where('at', '>=', F.Timestamp.fromMillis(Date.now() - 60 * 86400000)));
    const qs = await F.getDocs(q);
    touchAdmin();
    CS.list = qs.docs.map(caseFrom).sort((a, b) => b.at - a.at);
    renderCases();
  } catch (e) {
    $('#csBody').innerHTML = `<div class="empty">${esc(fbErr(e).message)}</div>`;
  }
}
// 每種案件可以用的結案方式
function caseMethods(c) {
  const ms = [];
  if (c.source === '短收') {
    if (c.from && c.from !== 'VENDOR') ms.push({ m: '沖銷', label: '出貨時多記了', hint: `${storeName(c.from)}的出貨紀錄沖銷，庫存加回` });
    ms.push({ m: '校正', label: '後來找到了', hint: '在找到的地點加回', loc: c.loc, qty: c.qty });
    ms.push({ m: '遺失', label: '確定遺失', hint: '只留紀錄，庫存不動' });
  } else if (c.source === '多收') {
    if (c.from && c.from !== 'VENDOR') ms.push({ m: '校正', label: '出貨方少記了', hint: `${storeName(c.from)}扣掉多送的`, loc: c.from, qty: -c.qty });
    ms.push({ m: '不調整', label: c.from === 'VENDOR' ? '廠商多送，收下' : '不調整', hint: '只結案，庫存不動' });
  } else {
    ms.push({ m: '校正', label: '找到了，沒用過', hint: '加回門市庫存', loc: c.loc, qty: c.qty });
    ms.push({ m: '遺失', label: '確定遺失', hint: '只留紀錄，庫存不動' });
  }
  return ms;
}
function renderCases() {
  if (!CS.list.length) { $('#csBody').innerHTML = `<div class="card empty">${CS.mode === 'open' ? '沒有未結案的案件 👍' : '最近 60 天沒有結案的案件'}</div>`; return; }
  $('#csBody').innerHTML = CS.list.map(c => {
    const who = c.source === '袋子不見' ? `${staffName(c.refStaff)} 取用、${staffName(c.staff)} 核對` : `${staffName(c.staff)} 收貨`;
    const route = c.ship ? `${srcName(c.from)} → ${storeName(c.loc)}` : storeName(c.loc);
    return `<div class="card">
      <span class="tag shst ${esc(c.status)}">${esc(c.status)}</span>
      <div class="route" style="font-weight:800;font-size:17px">${esc(c.source)}：${esc(itemName(c.code))} ×${c.qty}</div>
      <div class="muted small">${esc(route)}・${esc(fmtTime(c.at))}・${esc(who)}</div>
      ${c.status === '已結案'
        ? `<div class="small" style="margin-top:6px">結案：<b>${esc(c.closeMethod)}</b>${c.closeQty ? `（${esc(storeName(c.closeLoc))} ${c.closeQty > 0 ? '+' : ''}${c.closeQty}）` : ''}・${esc(staffName(c.closeStaff))}${c.closeAt ? '・' + esc(fmtTime(c.closeAt).slice(5)) : ''}${c.closeNote ? '・' + esc(c.closeNote) : ''}</div>`
        : `<div class="csbtns">${caseMethods(c).map((x, i) => `<button class="btn ghost" data-case="${esc(c.id)}" data-mi="${i}">${esc(x.label)}<br><small class="muted">${esc(x.m)}</small></button>`).join('')}</div>`}
    </div>`;
  }).join('');
}
$('#csBody').addEventListener('click', e => {
  const b = e.target.closest('[data-case]');
  if (!b) return;
  const c = CS.list.find(x => x.id === b.dataset.case);
  const m = caseMethods(c)[+b.dataset.mi];
  openCaseForm(c, m);
});
function openCaseForm(c, m) {
  const locOpts = activeLocations().map(l => opt(l.code, l.name, m.loc)).join('');
  openForm({
    title: `結案：${m.label}`,
    html: `<div><b>${esc(c.source)}：${esc(itemName(c.code))} ×${c.qty}</b><div class="muted small">${esc(m.hint)}</div></div>` +
      (m.m === '沖銷' ? field('沖銷件數', `<input id="fQty" type="number" min="1" max="${c.qty}" value="${c.qty}">`) : '') +
      (m.m === '校正' ? field('在哪個地點', `<select id="fLoc">${locOpts}</select>`) + field('校正數量（加回填正數，扣掉填負數）', `<input id="fQty" type="number" value="${m.qty}">`) : '') +
      field('備註（查明的原因）', '<input id="fNote" type="text" maxlength="60">'),
    onSave: async () => {
      const qty = m.m === '沖銷' || m.m === '校正' ? Number(fv('fQty')) : 0;
      if ((m.m === '沖銷' || m.m === '校正') && (!Number.isInteger(qty) || !qty)) return fail('請輸入數量（不能是 0）');
      if (m.m === '沖銷' && (qty < 1 || qty > c.qty)) return fail(`沖銷件數要在 1～${c.qty} 之間`);
      const loc = m.m === '校正' ? fv('fLoc') : null;
      if (!await confirmBox(`以「${m.m}」結案？` + (qty ? `\n${storeName(m.m === '沖銷' ? c.from : loc)} ${qty > 0 ? '+' : ''}${qty}` : '\n庫存不動'), '結案')) return false;
      const ok = await cfgRun(() => FB.ops.closeCase({ uid: uid(), device: S.device, batchId: newBatchId(), caseId: c.id, method: m.m, loc, qty, staff: S.admin.staff, note: fv('fNote') }), '已結案');
      if (ok) loadCases();
      return ok;
    }
  });
  $('#cfSave').textContent = '結案';
}

// 庫存總覽：即時監聽各地點的庫存文件（一個地點一份文件，一次讀取）
const OV = { group: 'store', stock: {}, transit: {}, unsub: [] };

function ovLocs() {
  const all = activeLocations();
  if (OV.group === 'store') return all.filter(l => isStoreLoc(l.code));
  if (OV.group === 'wh') return all.filter(l => !isStoreLoc(l.code));
  return all;
}
function stopOverview() {
  OV.unsub.forEach(u => { try { u(); } catch (e) { /* 忽略 */ } });
  OV.unsub = [];
}
function startOverview() {
  stopOverview();
  ovLocs().forEach(l => {
    OV.unsub.push(F.onSnapshot(dref('stock', l.code), s => {
      OV.stock[l.code] = s.data()?.q || {};
      if (S.view === 'overview') renderOverview();
    }, e => toast(fbErr(e).message, 'err')));
  });
  // 在途：還沒收貨的出貨單，算到收貨地點
  OV.unsub.push(F.onSnapshot(F.query(F.collection(FB.db, 'shipments'), F.where('status', '==', '在途')), qs => {
    const t = {};
    qs.docs.forEach(d => {
      const x = d.data();
      const m = t[x.to] = t[x.to] || {};
      Object.entries(x.lines || {}).forEach(([c, n]) => { m[c] = (m[c] || 0) + n; });
    });
    OV.transit = t;
    if (S.view === 'overview') renderOverview();
  }, e => toast(fbErr(e).message, 'err')));
}

ENTER.overview = () => {
  $$('#ovGroup button').forEach(b => b.classList.toggle('on', b.dataset.g === OV.group));
  const cats = sortedCategories(S.data?.items || []);
  const sel = $('#ovCat');
  const cur = sel.value;
  sel.innerHTML = '<option value="">全部類別</option>' + cats.map(c => `<option>${esc(c)}</option>`).join('');
  sel.value = cur;
  startOverview();
  renderOverview();
};
LEAVE.overview = stopOverview;
$('#ovReload').addEventListener('click', () => ENTER.overview());
$('#ovCat').addEventListener('change', renderOverview);
$('#ovShort').addEventListener('change', renderOverview);
$('#ovGroup').addEventListener('click', e => {
  const b = e.target.closest('[data-g]');
  if (!b) return;
  OV.group = b.dataset.g;
  ENTER.overview();
});

// 基準量 > 0 才列入待補；0＝不設基準
function renderOverview() {
  const locs = ovLocs();
  const cat = $('#ovCat').value;
  const onlyShort = $('#ovShort').checked;
  const lackTotal = {};
  locs.forEach(l => { lackTotal[l.code] = 0; });
  const items = (S.data?.items || []).filter(i => i.active && (!cat || i.category === cat));
  let html = '<thead><tr><th style="text-align:left">品項</th>' +
    locs.map(l => `<th>${esc(l.name)}</th>`).join('') + '</tr></thead><tbody>';
  let shown = 0;
  sortedCategories(items).forEach(c => {
    const rows = [];
    items.filter(i => i.category === c).forEach(i => {
      let anyShort = false;
      const cells = locs.map(l => {
        const cf = locConf(l.code, i.code);
        if (!cf) return '<td class="muted">—</td>';
        const q = OV.stock[l.code]?.[i.code] || 0;
        const tr = OV.transit[l.code]?.[i.code] || 0;
        const b = cf.base || 0;
        const lack = b > 0 ? Math.max(0, b - q - tr) : 0;
        if (lack > 0) { anyShort = true; lackTotal[l.code] += lack; }
        return `<td class="${lack > 0 ? 'short' : ''}"><span class="qq">${q || (b > 0 ? 0 : '·')}</span>${b > 0 ? `<span class="bb"> / ${b}</span>` : ''}${tr ? `<span class="transit">在途 ${tr}</span>` : ''}${lack > 0 ? `<span class="lack">缺 ${lack}</span>` : ''}</td>`;
      }).join('');
      if (onlyShort && !anyShort) return;
      rows.push(`<tr><td class="nm">${esc(i.name)}<small>${esc(i.code)}</small></td>${cells}</tr>`);
    });
    if (rows.length) {
      html += `<tr><td class="cat" colspan="${locs.length + 1}">${esc(c)}</td></tr>` + rows.join('');
      shown += rows.length;
    }
  });
  html += '</tbody>';
  $('#ovTable').innerHTML = shown ? html : '<tr><td class="empty">沒有符合的品項</td></tr>';
  $('#ovSummary').innerHTML = '格式：目前數量 / 基準量（基準量 0＝不列入待補）；在途＝已出貨、還沒收貨。缺＝基準量 −（目前＋在途）。即時更新。待補件數：' +
    locs.map(l => `${esc(l.name)} <b>${lackTotal[l.code]}</b>`).join('　');
}

// 紀錄查詢：依地點、日期區間查詢；類型、人員、品項在手機上篩選（不用建一堆索引）
const HS = { records: [] };
const TYPES = ['進貨', '出貨', '調撥入庫', '取用', '補登', '沖銷', '校正', '遺失', '期初'];
const HISTORY_LIMIT = 1000;

ENTER.history = () => {
  const fill = (sel, opts, all) => {
    const cur = sel.value;
    sel.innerHTML = `<option value="">${all}</option>` + opts.map(([v, t]) => `<option value="${esc(v)}">${esc(t)}</option>`).join('');
    sel.value = cur;
  };
  fill($('#hStore'), locations().map(s => [s.code, s.name]), '全部');
  fill($('#hType'), TYPES.map(t => [t, t]), '全部');
  fill($('#hStaff'), (S.data?.staff || []).map(s => [s.code, `${s.code} ${s.name}`]), '全部');
  fill($('#hItem'), (S.data?.items || []).map(i => [i.code, `${i.code} ${i.name}`]), '全部品項');
  if (!$('#hFrom').value) $('#hFrom').value = dateAdd(todayStr(), -6);
  if (!$('#hTo').value) $('#hTo').value = todayStr();
};

async function searchHistory() {
  const f = {
    loc: $('#hStore').value, type: $('#hType').value, staff: $('#hStaff').value,
    code: $('#hItem').value, from: $('#hFrom').value, to: $('#hTo').value
  };
  if (!f.from || !f.to || f.from > f.to) return toast('請選擇正確的日期區間', 'err');
  const days = (new Date(f.to + 'T00:00:00') - new Date(f.from + 'T00:00:00')) / 86400000 + 1;
  if (days > HISTORY_MAX_DAYS) return toast('一次最多查 3 個月；更久的請看「備品報表」試算表', 'err');
  const done = busy('查詢中…');
  try {
    const cons = [];
    if (f.loc) cons.push(F.where('loc', '==', f.loc));
    cons.push(F.where('at', '>=', F.Timestamp.fromDate(new Date(f.from + 'T00:00:00'))));
    cons.push(F.where('at', '<', F.Timestamp.fromDate(new Date(dateAdd(f.to, 1) + 'T00:00:00'))));
    cons.push(F.orderBy('at', 'desc'), F.limit(HISTORY_LIMIT));
    const qs = await F.getDocs(F.query(F.collection(FB.db, 'records'), ...cons));
    touchAdmin();
    const all = qs.docs.map(recFrom);
    HS.records = all.filter(x => (!f.type || x.type === f.type) && (!f.staff || x.staff === f.staff) && (!f.code || x.code === f.code));
    $('#hSummary').textContent = `共 ${HS.records.length} 筆` +
      (qs.size >= HISTORY_LIMIT ? `（這段期間超過 ${HISTORY_LIMIT} 筆，只查了最新的 ${HISTORY_LIMIT} 筆，請縮短日期）` : '');
    renderHistory(f);
  } catch (e) {
    toast(fbErr(e).message, 'err');
  } finally { done(); }
}
function renderHistory(f = { loc: $('#hStore').value }) {
  $('#hList').innerHTML = HS.records.length
    ? HS.records.map(x => recRow(x, { full: true, showStore: !f.loc })).join('')
    : '<div class="empty">沒有符合的紀錄</div>';
}
$('#hSearch').addEventListener('click', searchHistory);
$('#hList').addEventListener('click', e => {
  const b = e.target.closest('[data-rev]');
  if (b) doReverse(b.dataset.rev, HS.records, searchHistory);
});

// 異常統計：每位責任人的補登、沖銷、袋子不見、未核對天數（依月份）
const AN = { recs: [], cases: [], stats: {} };

function monthRange(ym) {
  const [y, m] = ym.split('-').map(Number);
  return [new Date(y, m - 1, 1), new Date(y, m, 1)];
}

ENTER.anomaly = () => {
  if (!$('#anMonth').value) $('#anMonth').value = todayStr().slice(0, 7);
  loadAnomaly();
};
$('#anLoad').addEventListener('click', loadAnomaly);

async function loadAnomaly() {
  const ym = $('#anMonth').value;
  if (!ym) return;
  const [from, to] = monthRange(ym);
  const tf = F.Timestamp.fromDate(from), tt = F.Timestamp.fromDate(to);
  const done = busy('統計中…');
  try {
    const [rq, cq, st] = await Promise.all([
      F.getDocs(F.query(F.collection(FB.db, 'records'), F.where('type', 'in', ['補登', '沖銷']), F.where('at', '>=', tf), F.where('at', '<', tt))),
      F.getDocs(F.query(F.collection(FB.db, 'cases'), F.where('at', '>=', tf), F.where('at', '<', tt))),
      F.getDoc(dref('stats', ym.replace('-', '')))
    ]);
    AN.recs = rq.docs.map(d => Object.assign(recFrom(d), { respCands: d.data().respCands || [] }));
    AN.cases = cq.docs.map(d => { const x = d.data({ serverTimestamps: 'estimate' }); return { id: d.id, ...x, at: x.at?.toDate ? x.at.toDate() : new Date() }; });
    AN.stats = st.data() || {};
    touchAdmin();
    renderAnomaly();
  } catch (e) {
    toast(fbErr(e).message, 'err');
  } finally { done(); }
}

function renderAnomaly() {
  const P = {};
  const get = p => (P[p] = P[p] || { addN: 0, addQ: 0, rev: 0, lost: 0, days: 0 });
  AN.recs.forEach(x => {
    if (x.type === '補登' && x.resp) { get(x.resp).addN++; get(x.resp).addQ += -x.qty; }
    if (x.type === '沖銷' && !x.ship && !x.caseId) get(x.resp || x.staff).rev++;   // 撤銷出貨單、案件結案不算個人失誤
  });
  AN.cases.forEach(c => { if (c.source === '袋子不見' && c.refStaff) get(c.refStaff).lost++; });
  Object.entries(AN.stats.unchecked || {}).forEach(([p, n]) => { get(p).days = n; });
  const order = (S.data?.staff || []).map(s => s.code);
  const idx = p => { const i = order.indexOf(p); return i < 0 ? 999 : i; };
  const people = Object.keys(P).sort((a, b) => idx(a) - idx(b));
  let html = '<div class="card"><h3>依責任人</h3>';
  html += people.length
    ? '<table class="ov antbl"><thead><tr><th style="text-align:left">人員</th><th>補登<br>次／件</th><th>沖銷<br>次</th><th>袋子<br>不見</th><th>未核對<br>天數</th></tr></thead><tbody>' +
      people.map(p => { const v = P[p]; return `<tr><td class="nm">${esc(staffName(p))}<small>${esc(p)}</small></td><td>${v.addN ? `${v.addN}／${v.addQ}` : '·'}</td><td>${v.rev || '·'}</td><td>${v.lost || '·'}</td><td>${v.days || '·'}</td></tr>`; }).join('') +
      '</tbody></table>'
    : '<div class="empty">這個月沒有異常</div>';
  html += '<p class="muted small">沖銷算在原紀錄的人員（回收桶核對的「多掃了」算在當初取用的人）。未核對天數每天凌晨統計，不含今天。</p></div>';

  // 待指定責任人的補登
  const pend = AN.recs.filter(x => x.type === '補登' && !x.resp);
  if (pend.length) {
    html += '<div class="card"><h3>補登待指定責任人</h3>' + pend.map(x => `
      <div class="rcrow" style="display:flex;gap:8px;align-items:center;padding:8px 0;border-bottom:1px solid var(--line)">
        <div class="grow"><b>${esc(itemName(x.code))} ×${-x.qty}</b><div class="muted small">${esc(storeName(x.store))}・${esc(x.time.slice(5))}・核對人 ${esc(staffName(x.staff))}</div></div>
        <select data-assign="${esc(x.id)}" style="width:auto">
          <option value="">選擇…</option>
          ${(x.respCands.length ? x.respCands : (S.data?.staff || []).filter(s => s.active).map(s => s.code))
            .map(c => `<option value="${esc(c)}">${esc(c)} ${esc(staffName(c))}</option>`).join('')}
        </select>
      </div>`).join('') + '</div>';
  }

  // 各店未核對的日子
  const su = AN.stats.storeUnchecked || {};
  const sl = Object.keys(su).filter(l => su[l]?.length);
  if (sl.length) {
    html += '<div class="card"><h3>沒有完成回收桶核對的日子</h3>' +
      sl.map(l => `<div><b>${esc(storeName(l))}</b> ${su[l].length} 天：<span class="muted small">${su[l].map(d => String(d).slice(4, 6) + '/' + String(d).slice(6)).join('、')}</span></div>`).join('') + '</div>';
  }

  // 這個月的差異案件
  if (AN.cases.length) {
    html += '<div class="card"><h3>差異案件</h3>' + AN.cases.sort((a, b) => b.at - a.at).map(c =>
      `<div class="small" style="padding:4px 0;border-bottom:1px solid var(--line)"><span class="tag">${esc(c.source)}</span><b>${esc(itemName(c.code))} ×${c.qty}</b>　${esc(storeName(c.loc))}・${esc(fmtTime(c.at).slice(5))}・${esc(staffName(c.refStaff || c.staff))}${c.source === '袋子不見' ? ' 取用' : ' 收貨'}・<span class="tag">${esc(c.status)}</span></div>`).join('') +
      '<p class="muted small">結案請到管理首頁的「差異案件」。</p></div>';
  }
  $('#anBody').innerHTML = html;
}

$('#anBody').addEventListener('change', async e => {
  const sel = e.target.closest('[data-assign]');
  if (!sel || !sel.value) return;
  const id = sel.dataset.assign;
  const done = busy('更新中…');
  try {
    await FB.ops.setResp(id, sel.value);
    touchAdmin();
    const x = AN.recs.find(r => r.id === id);
    if (x) x.resp = sel.value;
    toast(`已指定 ${staffName(sel.value)}`, 'ok');
    renderAnomaly();
  } catch (er) {
    toast(fbErr(er).message, 'err');
  } finally { done(); }
});

// 用量分析：每個品項、每家店、每月的用量（GAS 每天統計寫進 stats/{年月}）
const US = { loc: 'D', months: [], data: {} };

function lastMonths(n) {
  const out = [];
  const d = new Date();
  d.setDate(1);
  for (let i = 0; i < n; i++) {
    out.unshift(`${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}`);
    d.setMonth(d.getMonth() - 1);
  }
  return out;
}

ENTER.usage = async () => {
  $('#usLoc').innerHTML = (S.data?.stores || []).concat([{ code: 'ALL', name: '三店合計' }])
    .map(s => `<button data-usloc="${esc(s.code)}" class="${s.code === US.loc ? 'on' : ''}">${esc(s.name)}</button>`).join('');
  const cats = sortedCategories(S.data?.items || []);
  const sel = $('#usCat');
  const cur = sel.value;
  sel.innerHTML = '<option value="">全部類別</option>' + cats.map(c => `<option>${esc(c)}</option>`).join('');
  sel.value = cur;
  US.months = lastMonths(6);
  const done = busy('讀取中…');
  try {
    const snaps = await Promise.all(US.months.map(m => F.getDoc(dref('stats', m))));
    US.data = {};
    snaps.forEach((s, i) => { US.data[US.months[i]] = s.data()?.usage || {}; });
    touchAdmin();
  } catch (e) {
    toast(fbErr(e).message, 'err');
  } finally { done(); }
  renderUsage();
};
$('#usLoc').addEventListener('click', e => {
  const b = e.target.closest('[data-usloc]');
  if (!b) return;
  US.loc = b.dataset.usloc;
  $$('#usLoc button').forEach(x => x.classList.toggle('on', x === b));
  renderUsage();
});
$('#usCat').addEventListener('change', renderUsage);
$('#usNonzero').addEventListener('change', renderUsage);

function renderUsage() {
  const locs = US.loc === 'ALL' ? storeCodes() : [US.loc];
  const val = (m, code) => locs.reduce((a, l) => a + (US.data[m]?.[l]?.[code] || 0), 0);
  const cat = $('#usCat').value;
  const nz = $('#usNonzero').checked;
  const items = (S.data?.items || []).filter(i => !cat || i.category === cat);
  let html = '<thead><tr><th style="text-align:left">品項</th>' +
    US.months.map(m => `<th>${Number(m.slice(4))}月</th>`).join('') + '<th>月平均</th></tr></thead><tbody>';
  let shown = 0;
  sortedCategories(items).forEach(c => {
    const rows = [];
    items.filter(i => i.category === c).forEach(i => {
      const vs = US.months.map(m => val(m, i.code));
      const sum = vs.reduce((a, b) => a + b, 0);
      if (nz && !sum) return;
      const avg = Math.round(sum / US.months.length * 10) / 10;
      rows.push(`<tr><td class="nm">${esc(i.name)}<small>${esc(i.code)}</small></td>${vs.map(v => `<td>${v || '·'}</td>`).join('')}<td><b>${avg || '·'}</b></td></tr>`);
    });
    if (rows.length) {
      html += `<tr><td class="cat" colspan="${US.months.length + 2}">${esc(c)}</td></tr>` + rows.join('');
      shown += rows.length;
    }
  });
  html += '</tbody>';
  $('#usTable').innerHTML = shown ? html : '<tr><td class="empty">還沒有用量資料（每天凌晨統計前一天）</td></tr>';
}

// 期初模式（各地點）
ENTER.opening = renderOpening;

function renderOpening() {
  const row = s => {
    const on = !!S.opening[s.code];
    const what = isStoreLoc(s.code) ? '入庫' : '進貨';
    return `
    <div class="toggle">
      <div><b>${esc(s.name)}</b><div class="muted small">${on ? '開啟中：' + what + '記為期初' : '關閉'}</div></div>
      <label class="switch"><input type="checkbox" data-store="${esc(s.code)}" ${on ? 'checked' : ''}><span></span></label>
    </div>`;
  };
  $('#openingList').innerHTML = '<h3 style="margin:4px 0">門市</h3>' + locations().filter(l => isStoreLoc(l.code)).map(row).join('') +
    '<h3 style="margin:16px 0 4px">倉庫</h3>' + activeLocations().filter(l => !isStoreLoc(l.code)).map(row).join('');
}

$('#openingList').addEventListener('change', async e => {
  const cb = e.target.closest('input[data-store]');
  if (!cb) return;
  const loc = cb.dataset.store;
  const on = cb.checked;
  const ok = await confirmBox(`${on ? '開啟' : '關閉'}「${storeName(loc)}」的期初模式？`, on ? '開啟' : '關閉');
  if (!ok) { cb.checked = !on; return; }
  const done = busy('更新中…');
  try {
    await FB.ops.setOpening(loc, on, S.admin.name);
    touchAdmin();
    if (on) S.opening[loc] = true; else delete S.opening[loc];
    toast(`已${on ? '開啟' : '關閉'}期初模式`, 'ok');
  } catch (e) {
    cb.checked = !on;
    toast(fbErr(e).message, 'err');
  } finally {
    done();
    renderOpening();
  }
});

// ───────────────────────── 列印條碼（精臣 B21） ─────────────────────────

const LABEL = { w: 320, h: 240 };   // 40 × 30 mm，203 DPI（8 點／mm）
const LB = { cat: '', sel: {}, focus: null };
const PR = { client: null, info: '' };

function printSettings() {
  return Object.assign({ density: 3, dx: 0, dy: 0, rotate: false }, load(KEY.printer, {}));
}

ENTER.labels = (opts = {}) => {
  loadScript(LIB.jsbarcode).then(renderPreview).catch(e => toast(e.message, 'err'));
  loadScript(LIB.niim).catch(() => {});
  const ps = printSettings();
  $('#prDensity').innerHTML = [1, 2, 3, 4, 5].map(n => `<option>${n}</option>`).join('');
  $('#prDensity').value = ps.density;
  $('#prDx').value = ps.dx;
  $('#prDy').value = ps.dy;
  $('#prRotate').checked = ps.rotate;
  if (opts.code && itemMap()[opts.code]) {
    // 從品項管理過來：直接選好這個品項 1 張
    LB.cat = itemMap()[opts.code].category;
    LB.sel = { [opts.code]: 1 };
    LB.focus = opts.code;
  }
  renderLabelCats();
  renderLabelList();
  renderPrinter();
};

['prDensity', 'prDx', 'prDy', 'prRotate'].forEach(id => $('#' + id).addEventListener('change', () => {
  save(KEY.printer, {
    density: Number($('#prDensity').value) || 3,
    dx: Number($('#prDx').value) || 0,
    dy: Number($('#prDy').value) || 0,
    rotate: $('#prRotate').checked
  });
  renderPreview();
}));

function labelItems() {
  const inc = $('#lblInactive').checked;
  return (S.data?.items || []).filter(i => (inc || i.active) && (!LB.cat || i.category === LB.cat));
}

function renderLabelCats() {
  const cats = sortedCategories(S.data?.items || []);
  $('#lblCats').innerHTML = [['', '全部'], ...cats.map(c => [c, c])]
    .map(([v, t]) => `<button class="chip ${LB.cat === v ? 'on' : ''}" data-cat="${esc(v)}">${esc(t)}</button>`).join('');
}

function renderLabelList() {
  const list = labelItems();
  $('#lblList').innerHTML = list.map(i => {
    const n = LB.sel[i.code] || 0;
    return `
      <div class="lblitem" data-code="${esc(i.code)}">
        <input type="checkbox" ${n ? 'checked' : ''} data-check>
        <div class="nm" data-focus>${esc(i.name)} <small>${esc(i.code)}${i.active ? '' : '・停用'}</small></div>
        <div class="stepper">
          <button class="iconbtn" data-step="-1">−</button>
          <input type="number" min="0" max="99" value="${n}" data-qty>
          <button class="iconbtn" data-step="1">＋</button>
        </div>
      </div>`;
  }).join('') || '<div class="empty">沒有品項</div>';
  updateLabelTotal();
}

function updateLabelTotal() {
  const total = Object.values(LB.sel).reduce((a, b) => a + b, 0);
  $('#lblTotal').textContent = total;
  $('#lblPrint').disabled = !total;
}

function setLabelQty(code, n) {
  n = Math.max(0, Math.min(99, Math.floor(Number(n) || 0)));
  if (n) LB.sel[code] = n; else delete LB.sel[code];
  const row = $(`.lblitem[data-code="${CSS.escape(code)}"]`);
  if (row) {
    row.querySelector('[data-qty]').value = n;
    row.querySelector('[data-check]').checked = !!n;
  }
  LB.focus = code;
  updateLabelTotal();
  renderPreview();
}

$('#lblCats').addEventListener('click', e => {
  const b = e.target.closest('[data-cat]');
  if (!b) return;
  LB.cat = b.dataset.cat;
  renderLabelCats();
  renderLabelList();
});
$('#lblInactive').addEventListener('change', renderLabelList);
$('#lblList').addEventListener('click', e => {
  const row = e.target.closest('.lblitem');
  if (!row) return;
  const code = row.dataset.code;
  const st = e.target.closest('[data-step]');
  if (st) setLabelQty(code, (LB.sel[code] || 0) + Number(st.dataset.step));
  else if (e.target.closest('[data-check]')) setLabelQty(code, e.target.checked ? Math.max(1, LB.sel[code] || 0) : 0);
  else if (e.target.closest('[data-focus]')) { LB.focus = code; renderPreview(); }
});
$('#lblList').addEventListener('change', e => {
  if (!e.target.matches('[data-qty]')) return;
  setLabelQty(e.target.closest('.lblitem').dataset.code, e.target.value);
});
$('#lblAll').addEventListener('click', () => labelItems().forEach(i => { if (!LB.sel[i.code]) setLabelQty(i.code, 1); }));
$('#lblNone').addEventListener('click', () => { LB.sel = {}; renderLabelList(); renderPreview(); });

/** 把文字盡量放大塞進框內，最多兩行 */
function fitText(g, text, cx, top, maxW, maxH, maxSize, minSize) {
  const chars = [...text];
  for (let size = maxSize; size >= minSize; size -= 2) {
    g.font = `900 ${size}px "Noto Sans TC", "Noto Sans CJK TC", sans-serif`;
    const lh = Math.round(size * 1.12);
    if (g.measureText(text).width <= maxW && lh <= maxH) {
      g.fillText(text, cx, top + (maxH - lh) / 2);
      return;
    }
    if (lh * 2 <= maxH && chars.length > 1) {
      let best = null;
      for (let k = 1; k < chars.length; k++) {
        const a = chars.slice(0, k).join(''), b = chars.slice(k).join('');
        const w = Math.max(g.measureText(a).width, g.measureText(b).width);
        if (w <= maxW && (!best || w < best.w)) best = { a, b, w };
      }
      if (best) {
        const y = top + (maxH - lh * 2) / 2;
        g.fillText(best.a, cx, y);
        g.fillText(best.b, cx, y + lh);
        return;
      }
    }
  }
  g.font = `900 ${minSize}px sans-serif`;
  g.fillText(text, cx, top, maxW);
}


// 位置代號：A01～A06（A 箱裡第幾包大夾鏈袋）、A0、B、X、急救包。優先用目前門市的設定，沒有就用其他門市的。
function itemLoc(code) {
  const order = [curStore(), ...storeCodes()].filter(Boolean);
  for (const loc of order) {
    const p = locConf(loc, code)?.position;
    if (p) return locCode(p);
  }
  return '';
}
function locCode(raw) {
  raw = String(raw || '').trim();
  let m;
  if ((m = raw.match(/^備品A-(\d)$/))) return 'A0' + m[1];
  if (raw === '備品A') return 'A0';
  if (raw === '備品B') return 'B';
  if (raw === '使用中物品旁') return 'X';
  return raw;
}

function renderLabel(item, ps = printSettings()) {
  const { w: W, h: H } = LABEL;
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const g = c.getContext('2d');
  g.fillStyle = '#fff';
  g.fillRect(0, 0, W, H);
  g.save();
  if (ps.rotate) { g.translate(W, H); g.rotate(Math.PI); }
  g.translate(ps.dx || 0, ps.dy || 0);

  const loc = item.loc !== undefined ? item.loc : itemLoc(item.code);
  const layout = ps.layout || 'side';
  g.fillStyle = '#000';
  g.textBaseline = 'top';

  // 上半部：位置代號（黑底白字）＋品項名稱
  let bw = 0;
  if (loc) {
    g.font = '900 30px "Noto Sans TC", sans-serif';
    bw = Math.ceil(g.measureText(loc).width) + 18;
    const bh = 40;
    const by = layout === 'side' ? Math.round((118 - bh) / 2) : 6;
    g.beginPath();
    g.roundRect ? g.roundRect(6, by, bw, bh, 8) : g.rect(6, by, bw, bh);
    g.fill();
    g.fillStyle = '#fff';
    g.textAlign = 'center';
    g.fillText(loc, 6 + bw / 2, by + 5);
    g.fillStyle = '#000';
  }
  g.textAlign = 'center';
  if (layout === 'side') {
    const x0 = loc ? 6 + bw + 8 : 8;
    fitText(g, item.name, (x0 + W - 6) / 2, 4, W - 6 - x0, 110, 60, 20);
  } else {
    fitText(g, item.name, W / 2, 50, W - 16, 68, 60, 20);
  }

  // 下半部：條碼與代碼
  const bc = document.createElement('canvas');
  const draw = mod => window.JsBarcode(bc, item.code, { format: 'CODE128', width: mod, height: 80, displayValue: false, margin: 0, background: '#ffffff', lineColor: '#000000' });
  draw(3);
  if (bc.width > W - 40) draw(2);
  g.imageSmoothingEnabled = false;
  g.drawImage(bc, Math.round((W - bc.width) / 2), 126);
  g.font = '700 22px "Noto Sans TC", sans-serif';
  g.fillText(item.code, W / 2, 210);
  g.restore();

  // 轉成純黑白，預覽與列印一致
  const img = g.getImageData(0, 0, W, H);
  const p = img.data;
  for (let i = 0; i < p.length; i += 4) {
    const v = (p[i] * 0.299 + p[i + 1] * 0.587 + p[i + 2] * 0.114) < 150 ? 0 : 255;
    p[i] = p[i + 1] = p[i + 2] = v;
    p[i + 3] = 255;
  }
  g.putImageData(img, 0, 0);
  return c;
}

function renderPreview() {
  const cv = $('#lblPreview');
  const g = cv.getContext('2d');
  const code = LB.focus && itemMap()[LB.focus] ? LB.focus : Object.keys(LB.sel)[0] || labelItems()[0]?.code;
  if (!code || !window.JsBarcode) {
    g.fillStyle = '#fff';
    g.fillRect(0, 0, cv.width, cv.height);
    return;
  }
  g.drawImage(renderLabel(itemMap()[code]), 0, 0);
}

function renderPrinter() {
  const on = !!PR.client?.isConnected?.();
  $('#prDot').classList.toggle('on', on);
  $('#prStatus').textContent = on ? `已連線 ${PR.info}` : '標籤機未連線';
  $('#prConnect').textContent = on ? '中斷連線' : '連線標籤機';
}

async function connectPrinter() {
  if (!('serial' in navigator)) {
    throw new Error('這個瀏覽器不支援連線標籤機，請用 Android 的 Chrome 開啟');
  }
  await loadScript(LIB.niim);
  const lib = window.niimbluelib;
  const client = new lib.NiimbotSerialClient();
  client.on('disconnect', () => { PR.client = null; renderPrinter(); });
  const ports = await navigator.serial.getPorts();
  const info = await client.connect(ports.length === 1 ? { authorizedPort: ports[0] } : undefined);
  PR.client = client;
  const meta = client.getModelMetadata();
  PR.info = info?.deviceName || meta?.model || '';
  renderPrinter();
}

$('#prConnect').addEventListener('click', async () => {
  if (PR.client?.isConnected?.()) {
    try { await PR.client.disconnect(); } catch (e) { /* 忽略 */ }
    PR.client = null;
    renderPrinter();
    return;
  }
  const done = busy('連線標籤機…');
  try {
    await connectPrinter();
    toast('標籤機已連線', 'ok');
  } catch (e) {
    console.error(e);
    toast(e.name === 'NotFoundError' ? '沒有選擇標籤機' : '連線失敗：' + (e.message || e), 'err');
  } finally { done(); }
});

$('#lblPrint').addEventListener('click', async () => {
  const jobs = Object.entries(LB.sel).map(([code, copies]) => ({ item: itemMap()[code], copies })).filter(j => j.item && j.copies);
  if (!jobs.length) return;
  const total = jobs.reduce((a, j) => a + j.copies, 0);
  if (!PR.client?.isConnected?.()) {
    const done = busy('連線標籤機…');
    try { await connectPrinter(); } catch (e) { done(); toast('請先連線標籤機：' + (e.message || e), 'err'); return; } finally { done(); }
  }
  const ok = await confirmBox(`列印 ${jobs.length} 種品項，共 ${total} 張？`, '列印');
  if (!ok) return;
  const done = busy(`列印中 0 / ${total}`);
  const client = PR.client;
  const lib = window.niimbluelib;
  const ps = printSettings();
  const taskName = client.getPrintTaskType() || 'B21_L2B';
  const dir = client.getModelMetadata()?.printDirection || 'top';
  const task = client.protocol.newPrintTask(taskName, {
    totalPages: total, density: ps.density, labelType: lib.LabelType.WithGaps, statusTimeoutMs: 10000
  });
  let printed = 0;
  client.stopHeartbeat();
  try {
    await task.printInit();
    for (const j of jobs) {
      const enc = lib.ImageEncoder.encodeCanvas(renderLabel(j.item, ps), lib.PageColorType.SingleColor, dir);
      await task.printPage(enc, j.copies);
      await task.waitForPageFinished();
      printed += j.copies;
      $('#busyMsg').textContent = `列印中 ${printed} / ${total}`;
    }
    await task.waitForFinished();
    toast(`已列印 ${total} 張`, 'ok');
  } catch (e) {
    console.error(e);
    toast(`列印中斷（已印 ${printed} 張）：${e.message || e}`, 'err');
  } finally {
    try { await task.printEnd(); } catch (e) { /* 忽略 */ }
    try { client.startHeartbeat(); } catch (e) { /* 忽略 */ }
    done();
  }
});

// ───────────────────────── 啟動 ─────────────────────────

// ───────────────────────── 設定管理（品項、地點、人員、裝置、管理者）─────────────────────────
// 正本在 Firestore（config/*、devices、admins）；GAS 定時寫回試算表當唯讀副本。
// 代碼一旦建立就不能改、不能刪（歷史紀錄用代碼記），不用的改成「停用」。

const POSITIONS = ['', 'A01', 'A02', 'A03', 'A04', 'A05', 'A06', 'A0', 'B', 'X', '急救包'];
function zoneOf(pos) {
  if (/^A0\d?$/.test(pos)) return '備品A';
  if (pos === 'B') return '備品B';
  if (pos === 'X') return '使用中物品旁';
  if (pos === '急救包') return '急救包';
  return '';
}
const LOC_TYPES = ['主倉庫', '子倉庫', '門市'];
const CFG_KIND = { items: '品項管理', bases: '基準量設定', locs: '地點管理', staff: '人員管理', devices: '裝置管理', admins: '管理者名單' };
const CF = { kind: 'items', q: '', showOff: false, devices: null, admins: null, reqs: null, form: null,
  bLocs: [], bCat: '', bEdit: {}, bStock: null };

ENTER.cfg = (opts = {}) => {
  if (opts.arg && CFG_KIND[opts.arg]) { CF.kind = opts.arg; CF.q = ''; }
  $('#cfgTitle').textContent = CFG_KIND[CF.kind];
  $('#cfgAdd').hidden = CF.kind === 'admins' || CF.kind === 'bases';
  if (CF.kind === 'bases') { enterBases(); return; }
  renderCfgTools();
  if (CF.kind === 'devices' || CF.kind === 'admins') loadCfgRemote();
  renderCfg();
};

// ── 基準量設定：可同時選多個地點，一次調整所有品項的基準量（老闆 12-09 要求）──
// 選多個地點時，改一個品項＝這些地點都設成同一個數字；原本不一致的會標「不一致」並列出各地點的值。
function enterBases() {
  const locs = activeLocations();
  CF.bLocs = (CF.bLocs || []).filter(c => locs.some(l => l.code === c));
  if (!CF.bLocs.length) { const f = locs.find(l => l.type === '門市') || locs[0]; CF.bLocs = f ? [f.code] : []; CF.bEdit = {}; }
  renderBaseTools();
  loadBaseStock();
}
function renderBaseTools() {
  const locs = activeLocations();
  const cats = sortedCategories((S.data?.items || []).filter(i => i.active));
  $('#cfgTools').hidden = false;
  $('#cfgTools').innerHTML = `
    <div class="muted small" style="margin-bottom:6px">地點（可多選；選多個時，改的數字會同時套用到這些地點）</div>
    <div class="chips" id="bLocs">${locs.map(l => `<button data-bloc="${esc(l.code)}" class="chip ${CF.bLocs.includes(l.code) ? 'on' : ''}">${esc(l.name)}</button>`).join('')}</div>
    <div class="row wrap" style="margin-top:6px">
      <button class="btn sm ghost" data-bpick="門市">三家門市</button>
      <button class="btn sm ghost" data-bpick="子倉庫">三個子倉庫</button>
    </div>
    <div class="row wrap" style="margin-top:8px">
      <select id="bCat" class="grow" style="width:auto">${opt('', '全部類別', CF.bCat)}${cats.map(c => opt(c, c, CF.bCat)).join('')}</select>
      <input id="cfgQ" type="search" placeholder="搜尋名稱或代碼" value="${esc(CF.q)}" class="grow" style="width:auto">
    </div>
    <p class="muted small" style="margin:8px 0 0">基準量是警戒線：目前＋在途低於基準量才列入待補與低庫存通知；0＝不列入。改完按最下面的「儲存」。</p>`;
  $('#bCat').addEventListener('change', e => { CF.bCat = e.target.value; renderBases(); });
  $('#cfgQ').addEventListener('input', e => { CF.q = e.target.value.trim(); renderBases(); });
}
async function setBaseLocs(next) {
  if (!next.length) return toast('至少要選一個地點', 'err');
  if (Object.keys(CF.bEdit).length && !await confirmBox('還有沒儲存的修改，換地點會放棄這些修改，確定嗎？', '放棄修改', true)) return;
  CF.bLocs = activeLocations().map(l => l.code).filter(c => next.includes(c));
  CF.bEdit = {};
  renderBaseTools();
  loadBaseStock();
}
$('#cfgTools').addEventListener('click', e => {
  if (CF.kind !== 'bases') return;
  const b = e.target.closest('[data-bloc]');
  if (b) {
    const c = b.dataset.bloc;
    setBaseLocs(CF.bLocs.includes(c) ? CF.bLocs.filter(x => x !== c) : [...CF.bLocs, c]);
    return;
  }
  const p = e.target.closest('[data-bpick]');
  if (p) setBaseLocs(activeLocations().filter(l => l.type === p.dataset.bpick).map(l => l.code));
});
async function loadBaseStock() {
  CF.bStock = null;
  renderBases();
  try {
    const snaps = await Promise.all(CF.bLocs.map(c => F.getDoc(dref('stock', c))));
    CF.bStock = Object.fromEntries(CF.bLocs.map((c, i) => [c, snaps[i].data()?.q || {}]));
  } catch (e) { CF.bStock = {}; }
  if (S.view === 'cfg' && CF.kind === 'bases') renderBases();
}
const origBase = (loc, code) => Number(locConf(loc, code)?.base) || 0;
// 這個品項在所選地點的基準量：一致時回傳數字，不一致回傳 null
function baseOf(code) {
  if (code in CF.bEdit) return CF.bEdit[code];
  const vs = CF.bLocs.map(l => origBase(l, code));
  return vs.every(v => v === vs[0]) ? vs[0] : null;
}
function renderBases() {
  const items = (S.data?.items || []).filter(i => i.active && (!CF.bCat || i.category === CF.bCat) && match(CF.q, i.name, i.code));
  const st = CF.bStock, multi = CF.bLocs.length > 1;
  const nEdit = Object.keys(CF.bEdit).length;
  const head = multi ? `目前<br><small>${CF.bLocs.map(storeName).map(esc).join('／')}</small>` : '目前';
  $('#cfgBody').innerHTML = (sortedCategories(items).map(cat => `<div class="card"><h3>${esc(cat)}</h3>
      <table class="ov bases"><thead><tr><th style="text-align:left">品項</th><th>${head}</th><th>基準量</th></tr></thead><tbody>` +
      items.filter(i => i.category === cat).map(i => {
        const b = baseOf(i.code);
        const cur = st ? CF.bLocs.map(l => {
          const q = st[l]?.[i.code] || 0, bb = i.code in CF.bEdit ? CF.bEdit[i.code] : origBase(l, i.code);
          return `<span class="${bb > 0 && q < bb ? 'short' : ''}">${q}</span>`;
        }).join('／') : '…';
        const mixed = b === null ? `<div class="muted small">不一致：${CF.bLocs.map(l => esc(storeName(l)) + ' ' + origBase(l, i.code)).join('・')}</div>` : '';
        return `<tr class="${i.code in CF.bEdit ? 'chg' : ''}"><td class="nm">${esc(i.name)}<small>${esc(i.code)}</small>${mixed}</td>
          <td class="cur">${cur}</td>
          <td><div class="stepper"><button data-bstep="-1" data-code="${esc(i.code)}">−</button>
            <input data-bcode="${esc(i.code)}" type="number" min="0" step="1" inputmode="numeric" value="${b === null ? '' : b}" placeholder="不一致">
            <button data-bstep="1" data-code="${esc(i.code)}">＋</button></div></td></tr>`;
      }).join('') + '</tbody></table></div>').join('') || '<div class="empty">沒有品項</div>') +
    `<div class="totalbar"><div class="t">已修改 <b>${nEdit}</b> 項${multi ? `<span class="muted small">（套用到 ${CF.bLocs.length} 個地點）</span>` : ''}</div>
      <button class="btn ghost" id="bReset" ${nEdit ? '' : 'disabled'}>還原</button>
      <button class="btn" id="bSave" ${nEdit ? '' : 'disabled'}>儲存</button></div>`;
}
function setBase(code, v) {
  // 所有選到的地點本來就都是這個數字 → 不算修改
  if (CF.bLocs.every(l => origBase(l, code) === v)) delete CF.bEdit[code]; else CF.bEdit[code] = v;
}
$('#cfgBody').addEventListener('click', async e => {
  if (CF.kind !== 'bases') return;
  const st = e.target.closest('[data-bstep]');
  if (st) {
    const code = st.dataset.code;
    const cur = baseOf(code) ?? Math.max(...CF.bLocs.map(l => origBase(l, code)));   // 不一致時從最大值開始加減
    setBase(code, Math.max(0, cur + Number(st.dataset.bstep)));
    renderBases();
    return;
  }
  if (e.target.id === 'bReset') { CF.bEdit = {}; renderBases(); return; }
  if (e.target.id === 'bSave') {
    const edits = { ...CF.bEdit }, locs = [...CF.bLocs];
    const ok = await cfgRun(() => FB.ops.updateConfig(uid(), ['locationItems'], l => {
      locs.forEach(loc => {
        const m = l.locationItems[loc] = l.locationItems[loc] || {};
        Object.entries(edits).forEach(([code, base]) => {
          if (!m[code] && !base) return;   // 原本沒設定、又設成 0：不用寫
          m[code] = { position: '', zone: '', inUse: '', ...(m[code] || {}), base };
        });
      });
    }), `已儲存 ${locs.map(storeName).join('、')}：${Object.keys(edits).length} 項基準量`);
    if (ok) { CF.bEdit = {}; renderBases(); }
  }
}, true);
$('#cfgBody').addEventListener('change', e => {
  const inp = e.target.closest('[data-bcode]');
  if (!inp || CF.kind !== 'bases') return;
  if (inp.value === '' && baseOf(inp.dataset.bcode) === null) return;   // 不一致、沒填 → 不動
  const v = Number(inp.value);
  if (inp.value === '' || !Number.isInteger(v) || v < 0) { toast('基準量要是 0 以上的整數', 'err'); inp.value = baseOf(inp.dataset.bcode) ?? ''; return; }
  setBase(inp.dataset.bcode, v);
  renderBases();
});

function renderCfgTools() {
  const search = ['items', 'devices'].includes(CF.kind);
  const off = CF.kind !== 'admins';
  $('#cfgTools').hidden = !search && !off;
  $('#cfgTools').innerHTML =
    (search ? `<input id="cfgQ" type="search" placeholder="搜尋名稱或代碼" value="${esc(CF.q)}" style="margin-bottom:8px">` : '') +
    (off ? `<label class="row small"><input type="checkbox" id="cfgOff" ${CF.showOff ? 'checked' : ''}> 顯示已停用</label>` : '') +
    (CF.kind === 'items' ? '<p class="muted small" style="margin:6px 0 0">品項代碼建立後不能改；不用的品項請停用。</p>' : '') +
    (CF.kind === 'devices' ? '<p class="muted small" style="margin:6px 0 0">換手機或手機遺失時按「重設綁定」，舊手機立刻失效，再用同一個裝置碼綁新手機。</p>' : '');
  $('#cfgQ')?.addEventListener('input', e => { CF.q = e.target.value.trim(); renderCfg(); });
  $('#cfgOff')?.addEventListener('change', e => { CF.showOff = e.target.checked; renderCfg(); });
}

async function loadCfgRemote() {
  try {
    if (CF.kind === 'devices') {
      const qs = await F.getDocs(F.collection(FB.db, 'devices'));
      CF.devices = qs.docs.map(d => ({ code: d.id, ...d.data() })).sort((a, b) => a.code.localeCompare(b.code));
      // 切換成 App 管理前的裝置資料裡還有 key 欄位：清掉（密鑰已經搬到 deviceKeys）
      for (const d of CF.devices.filter(x => 'key' in x)) {
        await FB.ops.saveDevice(uid(), d.code, { loc: d.loc || '', name: d.name || d.code, role: d.role === '管理' ? '管理' : '門市', active: d.active !== false }, false)
          .catch(e => console.warn('清除舊欄位失敗', d.code, e));
        delete d.key;
      }
    } else {
      const [a, r] = await Promise.all([F.getDocs(F.collection(FB.db, 'admins')), F.getDocs(F.collection(FB.db, 'adminRequests'))]);
      CF.admins = a.docs.map(d => ({ uid: d.id, ...d.data() }));
      CF.reqs = r.docs.map(d => ({ uid: d.id, ...d.data() }));
    }
  } catch (e) { toast(fbErr(e).message, 'err'); }
  if (S.view === 'cfg') renderCfg();
}

const offTag = on => on === false ? '<span class="tag done">停用</span>' : '';
const match = (q, ...xs) => !q || xs.some(x => String(x || '').toUpperCase().includes(q.toUpperCase()));

function renderCfg() {
  const box = $('#cfgBody');
  const k = CF.kind;
  if (k === 'bases') { renderBases(); return; }
  if (k === 'items') {
    const items = (S.data?.items || []).filter(i => (CF.showOff || i.active) && match(CF.q, i.name, i.code));
    box.innerHTML = sortedCategories(items).map(cat => `<div class="card"><h3>${esc(cat)}</h3><ul class="list">` +
      items.filter(i => i.category === cat).map(i => {
        const where = storeCodes().map(l => { const c = locConf(l, i.code); return c?.position ? `${storeName(l)} ${c.position}${c.base ? '・' + c.base : ''}` : ''; })
          .filter(Boolean).join('　');
        return `<li class="cfgrow" data-edit="${esc(i.code)}"><div class="grow"><b>${esc(i.name)}</b> ${offTag(i.active)}
          <div class="muted small">${esc(i.code)}${where ? '　' + esc(where) : ''}</div></div><span class="muted">›</span></li>`;
      }).join('') + '</ul></div>').join('') || '<div class="empty">沒有品項</div>';
  } else if (k === 'locs') {
    const ls = locations().filter(l => CF.showOff || l.active !== false);
    box.innerHTML = '<div class="card"><ul class="list">' + ls.map(l => `
      <li class="cfgrow" data-edit="${esc(l.code)}"><div class="grow"><b>${esc(l.name)}</b> ${offTag(l.active)}
        <div class="muted small">${esc(l.code)}・${esc(l.type)}${l.type === '子倉庫' && l.store ? '（' + esc(storeName(l.store)) + '）' : ''}${l.note ? '・' + esc(l.note) : ''}</div></div><span class="muted">›</span></li>`).join('') +
      '</ul></div><p class="muted small">地點代碼建立後不能改。新增門市後，到「裝置管理」幫那家店的手機建立裝置碼。</p>';
  } else if (k === 'staff') {
    const st = (S.data?.staff || []).filter(s => CF.showOff || s.active);
    box.innerHTML = '<div class="card"><ul class="list">' + st.map(s => `
      <li class="cfgrow" data-edit="${esc(s.code)}"><div class="q">${esc(s.code)}</div><div class="grow"><b>${esc(s.name)}</b> ${offTag(s.active)}</div><span class="muted">›</span></li>`).join('') +
      '</ul></div><p class="muted small">人員代碼是一個英文字母，建立後不能改；離職請停用。</p>';
  } else if (k === 'devices') {
    if (!CF.devices) { box.innerHTML = '<div class="empty">讀取中…</div>'; return; }
    const ds = CF.devices.filter(d => (CF.showOff || d.active !== false) && match(CF.q, d.code, d.name, storeName(d.loc)));
    box.innerHTML = '<div class="card"><ul class="list">' + ds.map(d => {
      const bound = d.boundAt?.toDate ? '已綁定 ' + fmtTime(d.boundAt.toDate()).slice(5) : '未綁定';
      return `<li class="cfgrow" data-edit="${esc(d.code)}"><div class="grow"><b>${esc(d.code)}</b>　${esc(d.name)} ${offTag(d.active)}
        <div class="muted small">${esc(d.loc ? storeName(d.loc) : '不指定地點')}・${esc(d.role)}・${esc(bound)}</div></div><span class="muted">›</span></li>`;
    }).join('') + '</ul></div>';
  } else if (k === 'admins') {
    if (!CF.admins) { box.innerHTML = '<div class="empty">讀取中…</div>'; return; }
    box.innerHTML = (CF.reqs.length ? '<div class="card"><h3>等待核准</h3><ul class="list">' + CF.reqs.map(r => `
        <li><div class="grow"><b>${esc(r.email)}</b><div class="muted small">${r.at?.toDate ? esc(fmtTime(r.at.toDate())) : ''} 申請</div></div>
          <button class="btn ghost" data-reject="${esc(r.uid)}" style="margin:0">拒絕</button>
          <button class="btn" data-approve="${esc(r.uid)}" style="margin:0">核准</button></li>`).join('') + '</ul></div>' : '') +
      '<div class="card"><h3>管理者</h3><ul class="list">' + CF.admins.map(a => `
        <li class="cfgrow" data-edit="${esc(a.uid)}"><div class="grow"><b>${esc(a.name)}</b>${a.uid === S.admin?.uid ? ' <span class="tag">我</span>' : ''}
          <div class="muted small">${a.email ? esc(a.email) : 'Email 還沒記錄（本人登入一次就會補上）'}${a.staff ? '・人員 ' + esc(a.staff) : ''}</div></div><span class="muted">›</span></li>`).join('') + '</ul></div>' +
      '<p class="muted small">新增管理者：先由老闆在 Firebase 主控台（Authentication）建立 Email 帳號，對方在任何一台已綁定的手機按「管理登入」，這裡就會出現申請，按「核准」即可。</p>';
  }
}

$('#cfgBody').addEventListener('click', async e => {
  const ap = e.target.closest('[data-approve]');
  if (ap) { openAdminForm(CF.reqs.find(r => r.uid === ap.dataset.approve), true); return; }
  const rj = e.target.closest('[data-reject]');
  if (rj) {
    if (!await confirmBox('拒絕這個管理者申請？', '拒絕', true)) return;
    await cfgRun(() => FB.ops.rejectAdmin(rj.dataset.reject), '已拒絕');
    loadCfgRemote();
    return;
  }
  const ed = e.target.closest('[data-edit]');
  if (!ed || CF.kind === 'bases') return;
  const id = ed.dataset.edit;
  ({ items: openItemForm, locs: openLocForm, staff: openStaffForm, devices: openDeviceForm,
     admins: uid => openAdminForm(CF.admins.find(a => a.uid === uid), false) })[CF.kind](id);
});
$('#cfgAdd').addEventListener('click', () => ({ items: openItemForm, locs: openLocForm, staff: openStaffForm, devices: openDeviceForm })[CF.kind]?.(null));

// 執行一個寫入，處理忙碌、錯誤訊息
async function cfgRun(fn, okMsg) {
  const done = busy('儲存中…');
  try {
    await fn();
    touchAdmin();
    if (okMsg) toast(okMsg, 'ok');
    return true;
  } catch (e) {
    toast(e instanceof AppError || !e.code ? e.message : fbErr(e).message, 'err');
    return false;
  } finally { done(); }
}

// ── 共用表單畫面 ──
function openForm({ title, html, onSave, extra = '', hint = '' }) {
  CF.form = { onSave };
  show('cfgForm');
  $('#cfTitle').textContent = title;
  $('#cfBody').innerHTML = html;
  $('#cfExtra').innerHTML = extra;
  $('#cfHint').textContent = hint;
  $('#cfSave').textContent = '儲存';
}
ENTER.cfgForm = () => { if (!CF.form) show('cfg', { push: false }); };
$('#cfSave').addEventListener('click', async () => {
  if (!CF.form) return;
  if (await CF.form.onSave()) { CF.form = null; history.back(); }
});
const fv = id => $('#' + id)?.value.trim() ?? '';
const fc = id => !!$('#' + id)?.checked;
const field = (label, inner) => `<label class="field"><span>${label}</span>${inner}</label>`;
const opt = (v, t, cur) => `<option value="${esc(v)}" ${v === cur ? 'selected' : ''}>${esc(t)}</option>`;
const fail = msg => { toast(msg, 'err'); return false; };

// ── 品項 ──
function suggestCode(cat) {
  const items = S.data?.items || [];
  const same = items.filter(i => i.category === cat).map(i => i.code);
  const cnt = {};
  same.forEach(c => { const p = c.replace(/\d+$/, ''); cnt[p] = (cnt[p] || 0) + 1; });
  const prefix = Object.keys(cnt).sort((a, b) => cnt[b] - cnt[a])[0];
  if (!prefix) return '';
  let n = 0;
  items.forEach(i => { const m = i.code.match(new RegExp('^' + prefix + '(\\d+)$')); if (m) n = Math.max(n, +m[1]); });
  return prefix + String(n + 1).padStart(2, '0');
}

function openItemForm(code) {
  const it = code ? itemMap()[code] : null;
  const cats = sortedCategories(S.data?.items || []);
  const cat0 = it?.category || cats[0] || '';
  const rows = activeLocations().map(l => {
    const c = locConf(l.code, code) || {};
    return `<tr data-loc="${esc(l.code)}"><td><b>${esc(l.name)}</b></td>
      <td><select data-f="position">${POSITIONS.map(p => opt(p, p || '—', c.position || '')).join('')}</select></td>
      <td><input data-f="base" type="number" min="0" step="1" inputmode="numeric" value="${Number(c.base) || 0}"></td>
      <td><input data-f="inUse" type="text" value="${esc(c.inUse || '')}" placeholder="使用中位置"></td></tr>`;
  }).join('');
  openForm({
    title: it ? '修改品項' : '新增品項',
    html: (it ? field('品項代碼', `<div class="ro">${esc(code)}</div>`) : '') +
      field('名稱', `<input id="fName" type="text" maxlength="30" value="${esc(it?.name || '')}">`) +
      field('類別', `<select id="fCat">${cats.map(c => opt(c, c, cat0)).join('')}${opt('__new', '＋新類別…', '')}</select>
        <input id="fCatNew" type="text" maxlength="10" placeholder="新類別名稱" hidden style="margin-top:6px">`) +
      (it ? '' : field('品項代碼（建立後不能改）', `<input id="fCode" type="text" autocapitalize="characters" maxlength="6" value="${esc(suggestCode(cat0))}">`)) +
      `<label class="row"><input type="checkbox" id="fActive" ${it?.active === false ? '' : 'checked'}> 啟用</label>`,
    extra: `<div class="card"><h3>各地點設定</h3>
      <p class="muted small" style="margin:0 0 8px">位置：A01～A06＝A 箱裡第幾包（大夾鏈袋）、A0＝A 箱、B＝B 箱、X＝不在箱內。基準量 0＝不列入待補。</p>
      <div class="tblwrap"><table class="cfgtbl"><thead><tr><th>地點</th><th>位置</th><th>基準量</th><th>使用中位置</th></tr></thead><tbody>${rows}</tbody></table></div></div>` +
      (it ? `<button class="btn ghost block" id="fPrint">🏷️ 列印這個品項的標籤</button>` : ''),
    onSave: () => saveItem(code)
  });
  $('#fCat').addEventListener('change', e => {
    $('#fCatNew').hidden = e.target.value !== '__new';
    if (!it && e.target.value !== '__new') $('#fCode').value = suggestCode(e.target.value);
  });
  $('#fPrint')?.addEventListener('click', () => show('labels', { code }));
}

async function saveItem(code) {
  const name = fv('fName');
  let category = fv('fCat');
  if (category === '__new') category = fv('fCatNew');
  const newCode = code || fv('fCode').toUpperCase();
  if (!name) return fail('請輸入名稱');
  if (!category) return fail('請選擇或輸入類別');
  if (!/^[A-Z][A-Z0-9]{1,5}$/.test(newCode)) return fail('品項代碼要用英文字母開頭，2～6 碼英數字（例如 C10）');
  if (!code && itemMap()[newCode]) return fail(`品項代碼「${newCode}」已經有了`);
  const per = {};
  for (const tr of $$('#cfExtra tr[data-loc]')) {
    const g = f => tr.querySelector(`[data-f="${f}"]`).value.trim();
    const base = Number(g('base') || 0);
    if (!Number.isInteger(base) || base < 0) return fail('基準量要是 0 以上的整數');
    per[tr.dataset.loc] = { position: g('position'), zone: zoneOf(g('position')), inUse: g('inUse'), base };
  }
  return cfgRun(() => FB.ops.updateConfig(uid(), ['items', 'locationItems'], l => {
    if (!code && l.items[newCode]) throw new Error(`品項代碼「${newCode}」已經有了`);
    l.items[newCode] = { ...(l.items[newCode] || {}), name, category, active: fc('fActive') };
    Object.entries(per).forEach(([loc, v]) => {
      const had = l.locationItems[loc]?.[newCode];
      if (!had && !v.position && !v.base && !v.inUse) return;   // 沒設定的地點不用寫
      (l.locationItems[loc] = l.locationItems[loc] || {})[newCode] = v;
    });
  }), code ? '已儲存' : `已新增「${name}」（${newCode}）`);
}

// ── 地點 ──
function openLocForm(code) {
  const l = code ? locations().find(x => x.code === code) : null;
  const stores = storeCodes();
  openForm({
    title: l ? '修改地點' : '新增地點',
    html: (l ? field('地點代碼', `<div class="ro">${esc(code)}</div>`)
             : field('地點代碼（建立後不能改，1～3 個英文字母）', '<input id="fCode" type="text" autocapitalize="characters" maxlength="3">')) +
      field('名稱', `<input id="fName" type="text" maxlength="20" value="${esc(l?.name || '')}">`) +
      field('類型', `<select id="fType">${LOC_TYPES.map(t => opt(t, t, l?.type || '門市')).join('')}</select>`) +
      `<div id="fStoreBox">${field('在哪一家店內', `<select id="fStore">${opt('', '—', l?.store || '')}${stores.map(s => opt(s, storeName(s), l?.store || '')).join('')}</select>`)}</div>` +
      field('備註', `<input id="fNote" type="text" maxlength="30" value="${esc(l?.note || '')}">`) +
      `<label class="row"><input type="checkbox" id="fActive" ${l?.active === false ? '' : 'checked'}> 啟用</label>`,
    hint: '停用的地點不會出現在選單裡，歷史紀錄照樣查得到',
    onSave: () => saveLoc(code)
  });
  const sync = () => { $('#fStoreBox').hidden = fv('fType') !== '子倉庫'; };
  $('#fType').addEventListener('change', sync);
  sync();
}

async function saveLoc(code) {
  const c = code || fv('fCode').toUpperCase();
  const name = fv('fName'), type = fv('fType');
  if (!/^[A-Z]{1,3}$/.test(c)) return fail('地點代碼要是 1～3 個英文字母');
  if (!code && locations().some(x => x.code === c)) return fail(`地點代碼「${c}」已經有了`);
  if (!name) return fail('請輸入名稱');
  const store = type === '門市' ? c : type === '子倉庫' ? fv('fStore') : '';
  if (type === '子倉庫' && !store) return fail('子倉庫請選擇在哪一家店內');
  return cfgRun(() => FB.ops.updateConfig(uid(), ['locations'], l => {
    if (!code && l.locations[c]) throw new Error(`地點代碼「${c}」已經有了`);
    const order = l.locations[c]?.order ?? Math.max(-1, ...Object.values(l.locations).map(x => x.order ?? 0)) + 1;
    l.locations[c] = { ...(l.locations[c] || {}), name, type, store, note: fv('fNote'), active: fc('fActive'), order };
  }), code ? '已儲存' : `已新增地點「${name}」`);
}

// ── 人員 ──
function openStaffForm(code) {
  const s = code ? (S.data?.staff || []).find(x => x.code === code) : null;
  openForm({
    title: s ? '修改人員' : '新增人員',
    html: (s ? field('人員代碼', `<div class="ro">${esc(code)}</div>`)
             : field('人員代碼（一個英文字母，建立後不能改）', '<input id="fCode" type="text" autocapitalize="characters" maxlength="1">')) +
      field('姓名', `<input id="fName" type="text" maxlength="10" value="${esc(s?.name || '')}">`) +
      `<label class="row"><input type="checkbox" id="fActive" ${s?.active === false ? '' : 'checked'}> 啟用（離職請取消勾選）</label>`,
    onSave: async () => {
      const c = code || fv('fCode').toUpperCase(), name = fv('fName');
      if (!/^[A-Z]$/.test(c)) return fail('人員代碼要是一個英文字母');
      if (!code && (S.data?.staff || []).some(x => x.code === c)) return fail(`人員代碼「${c}」已經有人用了（含已停用）`);
      if (!name) return fail('請輸入姓名');
      return cfgRun(() => FB.ops.updateConfig(uid(), ['staff'], l => {
        if (!code && l.staff[c]) throw new Error(`人員代碼「${c}」已經有人用了`);
        l.staff[c] = { name, active: fc('fActive') };
      }), code ? '已儲存' : `已新增人員 ${c} ${name}`);
    }
  });
}

// ── 裝置 ──
function openDeviceForm(code) {
  const d = code ? CF.devices?.find(x => x.code === code) : null;
  const locs = activeLocations();
  openForm({
    title: d ? '修改裝置' : '新增裝置',
    html: (d ? field('裝置碼', `<div class="ro">${esc(code)}</div>`)
             : field('裝置碼（2～10 碼英數字，例如 TD03）', '<input id="fCode" type="text" autocapitalize="characters" maxlength="10">')) +
      field('裝置名稱', `<input id="fName" type="text" maxlength="30" value="${esc(d?.name || '')}" placeholder="例如 北屯櫃台手機">`) +
      field('角色', `<select id="fRole">${opt('門市', '門市（店員用）', d?.role || '門市')}${opt('管理', '管理（老闆、店長的手機）', d?.role || '')}</select>`) +
      field('地點', `<select id="fLoc">${opt('', '不指定', d?.loc || '')}${locs.filter(l => l.type === '門市').map(l => opt(l.code, l.name, d?.loc || '')).join('')}</select>`) +
      `<label class="row"><input type="checkbox" id="fActive" ${d?.active === false ? '' : 'checked'}> 啟用（停用會同時讓這台手機失效）</label>`,
    extra: d ? `<div class="card"><h3>綁定</h3><p class="small">${d.boundAt?.toDate ? '已綁定（' + esc(fmtTime(d.boundAt.toDate())) + '）' : '還沒有綁定手機'}</p>
      <button class="btn ghost block danger-text" id="fReset">重設綁定</button>
      <p class="muted small">換手機或手機遺失時使用：舊手機立刻失效，再用這個裝置碼綁新手機。</p></div>` : '',
    onSave: () => saveDevice(code, d)
  });
  $('#fReset')?.addEventListener('click', async () => {
    if (!await confirmBox(`重設「${code} ${d.name}」的綁定？\n目前綁定的手機會立刻失效，需要重新輸入裝置碼。`, '重設綁定', true)) return;
    if (await cfgRun(() => FB.ops.resetDeviceBinding(uid(), code), '已重設綁定')) { CF.form = null; history.back(); loadCfgRemote(); }
  });
}

async function saveDevice(code, d) {
  const c = code || fv('fCode').toUpperCase();
  const name = fv('fName'), role = fv('fRole'), loc = fv('fLoc'), active = fc('fActive');
  if (!/^[A-Z0-9]{2,10}$/.test(c)) return fail('裝置碼要是 2～10 碼英文字母或數字');
  if (!code && CF.devices?.some(x => x.code === c)) return fail(`裝置碼「${c}」已經有了`);
  if (!name) return fail('請輸入裝置名稱');
  if (role === '門市' && !loc) return fail('門市裝置請選擇地點');
  if (code === S.device?.code && !active) return fail('不能停用目前正在使用的這台裝置');
  const ok = await cfgRun(async () => {
    await FB.ops.saveDevice(uid(), c, { loc, name, role, active }, !code);   // 停用時同一次會清掉綁定
  }, code ? '已儲存' : `已新增裝置 ${c}，請在那台手機輸入這個裝置碼綁定`);
  if (ok) loadCfgRemote();
  return ok;
}

// ── 管理者 ──
function openAdminForm(a, isReq) {
  if (!a) return;
  const self = a.uid === S.admin?.uid;
  const staff = (S.data?.staff || []).filter(s => s.active);
  openForm({
    title: isReq ? '核准管理者' : '修改管理者',
    html: field('Email', `<div class="ro">${esc(a.email || '還沒記錄（本人登入一次就會補上）')}</div>`) +
      field('顯示名稱', `<input id="fName" type="text" maxlength="20" value="${esc(a.name || '')}" placeholder="例如 店長">`) +
      field('對應的人員代碼（操作紀錄記在這個人名下）', `<select id="fStaff">${opt('', '請選擇…', a.staff || '')}${staff.map(s => opt(s.code, s.code + ' ' + s.name, a.staff || '')).join('')}</select>`),
    extra: !isReq && !self ? '<button class="btn ghost block danger-text" id="fRemove">取消這位的管理者資格</button>' : '',
    hint: isReq ? '核准後對方重新登入就能使用管理功能' : '',
    onSave: async () => {
      const v = { name: fv('fName'), staff: fv('fStaff'), email: a.email || '' };
      if (!v.name) return fail('請輸入顯示名稱');
      if (!v.staff) return fail('請選擇對應的人員代碼（每筆紀錄都要記在某個人名下）');
      const ok = await cfgRun(() => isReq ? FB.ops.approveAdmin(uid(), a.uid, v) : FB.ops.updateAdmin(uid(), a.uid, v),
        isReq ? `已核准 ${v.name}` : '已儲存');
      if (ok) {
        if (self) setAdmin({ ...S.admin, name: v.name, staff: v.staff });
        loadCfgRemote();
      }
      return ok;
    }
  });
  $('#cfSave').textContent = isReq ? '核准' : '儲存';
  $('#fRemove')?.addEventListener('click', async () => {
    if (!await confirmBox(`取消「${a.name}」的管理者資格？`, '取消資格', true)) return;
    if (await cfgRun(() => FB.ops.removeAdmin(a.uid), '已取消')) { CF.form = null; history.back(); loadCfgRemote(); }
  });
}

async function init() {
  const banner = $('#mockBanner');
  if (EMU) banner.textContent = '本機模擬器：資料只在這台電腦';
  else if (CFG.env === 'test') banner.textContent = '新版測試環境（Firebase）：不影響正式資料';
  banner.hidden = !EMU && CFG.env !== 'test';
  renderNet();
  S.device = load(KEY.device);
  S.data = load(KEY.data);
  S.opening = load('sup_opening', {});
  S.admin = load(KEY.admin);
  restoreStaff();
  renderTopbar();
  history.replaceState({ view: 'home' }, '', '');
  initFirebase();
  if (!S.device?.key) {
    S.device = null;
    show('bind', { push: false });
    return;
  }
  show('home', { push: false });
  try {
    await FB.auth.authStateReady();
    const u = FB.auth.currentUser;
    const adminOk = S.admin && u && !u.isAnonymous && u.uid === S.admin.uid && Date.now() - (S.admin.last || 0) <= ADMIN_IDLE_MS;
    if (!adminOk) {
      if (S.admin) setAdmin(null);
      if (!u || !u.isAnonymous) {
        if (u) await signOut(FB.auth);
        await signInAnonymously(FB.auth);
      }
    }
    await ensureBinding();
    startListeners();
    S.lastRefresh = Date.now();
    await refreshDevice();
  } catch (e) {
    const er = fbErr(e);
    if (er.code !== 'reset') toast(er.message, 'err');
  }
}

if ('serviceWorker' in navigator && !EMU) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
init();
