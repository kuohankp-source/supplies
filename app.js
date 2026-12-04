/* 備品管理系統：前端 */
'use strict';

const CFG = window.SUPPLIES_CONFIG || {};
const IS_LOCAL = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
const LABELTEST = new URLSearchParams(location.search).has('labeltest');   // 試印模式：只開列印條碼，不連後台
const TEST = !LABELTEST && new URLSearchParams(location.search).has('test');   // 測試環境：網址加 ?test，連測試後台
const API_URL = TEST ? CFG.testApiUrl : CFG.apiUrl;
const MOCK = !LABELTEST && (new URLSearchParams(location.search).has('mock') || (!API_URL && IS_LOCAL));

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
const CATEGORY_ORDER = ['零配件', '文具', '消耗品', '營業用品', '紙本', '貼紙', '環境清潔', '急救用品'];

const S = {
  device: null,      // { token, code, store, name, role }
  data: null,        // { version, items, storeItems, staff, stores }
  opening: {},
  staff: null,       // { code, name, date }
  admin: null,       // { session, code, name, last }
  view: '',
  scan: null,
  rec: { mode: 'mine', records: [] }
};

// ───────────────────────── 小工具 ─────────────────────────

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => Array.from(el.querySelectorAll(s));
const sleep = ms => new Promise(r => setTimeout(r, ms));

// 測試環境的資料另外存（supt_ 開頭），和正式版互不干擾
function sk(k) { return TEST ? k.replace(/^sup_/, 'supt_') : k; }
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
function storeName(code) { return (S.data?.stores || []).concat(mgrLocs()).find(s => s.code === code)?.name || code || ''; }
// 店長庫存位置（只有管理者會用到；名稱以後台「設定」為準）
const MGR_DEFAULT = [
  { code: 'V', name: '店長庫存' }, { code: 'VD', name: '北屯倉庫（店長）' },
  { code: 'VS', name: '中友倉庫（店長）' }, { code: 'VM', name: '松竹倉庫（店長）' }
];
function mgrLocs() { return (typeof OV !== 'undefined' && OV.data?.mgrLocs) || MGR_DEFAULT; }
function isMgrLoc(code) { return MGR_DEFAULT.some(m => m.code === code); }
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

// ───────────────────────── 後端呼叫 ─────────────────────────

class ApiError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

let mockGas = null;
async function getMock() {
  if (mockGas) return mockGas;
  const [shim, seed, code] = await Promise.all(
    ['../dev/gas-shim.js', '../gas/Seed.gs', '../gas/Code.gs'].map(u => fetch(u).then(r => {
      if (!r.ok) throw new Error('模擬模式載入失敗：' + u);
      return r.text();
    }))
  );
  new Function(shim)();
  const saved = localStorage.getItem('mock_ss');
  const ss = saved ? window.GasShim.Spreadsheet.fromJSON(JSON.parse(saved)) : undefined;
  mockGas = window.GasShim.createGas([seed, code], ss);
  if (!saved) mockGas.api.setup();
  window.mockGas = mockGas;
  return mockGas;
}

async function api(action, payload = {}, opt = {}) {
  const body = Object.assign({ action, token: S.device?.token }, payload);
  if (isMgrDevice() && ['submit', 'records', 'reverse'].includes(action) && !body.store) body.store = curStore();
  if (opt.admin) body.session = S.admin?.session;
  let res;
  try {
    if (MOCK) {
      const g = await getMock();
      await sleep(200);
      res = g.call(body);
      localStorage.setItem('mock_ss', JSON.stringify(g.ss.toJSON()));
    } else {
      const r = await fetch(API_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify(body),
        redirect: 'follow'
      });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      res = await r.json();
    }
  } catch (e) {
    console.error(e);
    throw new ApiError('network', '連線失敗，請確認網路後再試一次');
  }
  if (!res.ok) {
    if (res.error === 'device_invalid' || res.error === 'device_required') {
      resetDevice();
    } else if (res.error === 'admin_expired') {
      setAdmin(null);
      if (isAdminView(S.view)) show('adminLogin');
    }
    throw new ApiError(res.error, res.message || '發生錯誤');
  }
  if (opt.admin) touchAdmin();
  return res;
}

// ───────────────────────── 畫面切換 ─────────────────────────

const ADMIN_VIEWS = ['admin', 'overview', 'history', 'opening', 'labels', 'mgr'];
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
  const v = e.state?.view;
  if (S.view === 'bind') { history.pushState({ view: 'bind' }, '', ''); return; }
  show(v && v !== 'done' ? v : 'home', { push: false });
});

document.addEventListener('click', e => {
  const go = e.target.closest('[data-go]');
  if (go) {
    const [v, arg] = go.dataset.go.split(':');
    if (go.hasAttribute('data-needstaff') && !S.staff) { toast('請先輸入人員代碼', 'err'); $('#staffInput')?.focus(); return; }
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

// ───────────────────────── 裝置綁定 ─────────────────────────

function resetDevice() {
  S.device = null;
  save(KEY.device, null);
  setAdmin(null);
  renderTopbar();
  show('bind');
  toast('這台裝置需要重新綁定', 'err');
}

$('#bindBtn').addEventListener('click', async () => {
  const code = $('#bindCode').value.trim().toUpperCase();
  if (!code) return toast('請輸入裝置碼', 'err');
  const done = busy('綁定中…');
  try {
    S.device = null;
    const r = await api('bind', { deviceCode: code });
    S.device = Object.assign({ token: r.token }, r.device);
    save(KEY.device, S.device);
    await refreshData(true);
    toast('綁定完成', 'ok');
    show('home');
  } catch (e) {
    toast(e.message, 'err');
  } finally { done(); }
});

async function refreshData(force) {
  const r = await api('bootstrap', { version: !force && S.data ? S.data.version : undefined });
  S.device = Object.assign({}, S.device, r.device);
  save(KEY.device, S.device);
  S.opening = r.opening || {};
  if (r.unchanged && S.data) {
    S.data.stores = r.stores;
  } else {
    S.data = { version: r.version, items: r.items, storeItems: r.storeItems, staff: r.staff, stores: r.stores };
  }
  S.data.opening = S.opening;
  save(KEY.data, S.data);
  renderTopbar();
  if (S.view === 'home') renderHome();
}

// ───────────────────────── 首頁 ─────────────────────────

// 目前做門市操作的店別：門市裝置固定本店；管理裝置可以自己選（存在這台裝置）
function isMgrDevice() { return S.device?.role === '管理'; }
function curStore() {
  if (isMgrDevice()) {
    const s = load('sup_opstore') || S.device?.store;
    return ['D', 'S', 'M'].includes(s) ? s : '';
  }
  return S.device?.store || '';
}
function hasStore() { return ['D', 'S', 'M'].includes(curStore()); }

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
    const kind = k.slice(pre.length).split('_')[0];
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
  const pend = pendingCarts();
  $('#homePending').innerHTML = pend.length
    ? '<div class="banner warn">還沒送出：' + pend.map(p => `${esc(staffName(p.staff))} ${esc(p.kind)} ${p.n} 件`).join('、') +
      '<div class="small" style="font-weight:400;margin-top:4px">輸入該人員代碼，再按入庫或取用就能接著掃、送出。</div></div>'
    : '';
  $('#homeOpening').innerHTML = S.opening[curStore()]
    ? '<div class="banner warn">期初模式開啟中：入庫會記為「期初」</div>' : '';
}

ENTER.home = () => {
  renderHome();
  renderTopbar();
  // 回首頁時順便確認資料版本與期初模式（最多每分鐘一次）
  if (S.device && Date.now() - (S.lastRefresh || 0) > 60 * 1000) {
    S.lastRefresh = Date.now();
    refreshData(false).catch(() => {});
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
  renderHome();
  renderTopbar();
});
$('#btnRecycle').addEventListener('click', () => toast('回收盒異常回報會在第二階段開放'));

// ───────────────────────── 入庫／取用 ─────────────────────────

// 未送出的清單：門市依「店別＋類型＋人員」分開存，換人掃描不會蓋掉別人的
function cartKey(kind, mgr, staff, store = curStore()) {
  return mgr ? `${KEY.cart}_mgr_${mgr.loc}_${mgr.kind}_${mgr.to || ''}` : `${KEY.cart}_${store}_${kind}_${staff}`;
}

function saveCart() {
  const sc = S.scan;
  if (!sc) return;
  const k = cartKey(sc.kind, sc.mgr, sc.staff, sc.store);
  if (sc.lines.length) save(k, { batchId: sc.batchId, lines: sc.lines, staff: sc.staff, last: sc.last });
  else save(k, null);
}

function mgrTitle(m) {
  if (m.kind === '進貨') return `${storeName(m.loc)}・進貨`;
  if (m.kind === '出貨') return `${storeName(m.loc)} → ${storeName(m.to)} 出貨`;
  return `${storeName(m.loc)} → ${storeName(m.to)} 調撥`;
}

ENTER.scan = opts => {
  // 店長庫存模式：opts.mgr = { loc, kind: 進貨／出貨／調撥, to }
  const mgr = opts.mgr || (opts.arg ? null : S.scan?.mgr) || null;
  if (mgr && !S.admin) { show('adminLogin', { push: false }); return; }
  const kind = mgr ? mgr.kind : (opts.arg === '取用' ? '取用' : (opts.arg === '入庫' ? '入庫' : S.scan?.kind || '入庫'));
  if (!mgr && !S.staff) { show('home', { push: false }); return; }
  const who = mgr ? { code: S.admin.code, name: S.admin.name } : S.staff;
  const saved = load(cartKey(kind, mgr, who.code));
  S.scan = {
    kind,
    mgr,
    store: curStore(),
    staff: who.code,
    batchId: newBatchId(),
    lines: [],
    last: null,
    state: 'scanning',
    card: null,
    cooldownUntil: 0
  };
  if (saved && saved.lines?.length) {
    Object.assign(S.scan, { batchId: saved.batchId, lines: saved.lines, last: saved.last });
    toast(`已恢復上次未送出的 ${saved.lines.length} 件`);
  }
  const plus = kind === '入庫' || kind === '進貨';
  $('#scanHead').className = 'viewhead scanhead ' + (plus ? 'in' : 'out');
  $('#scanTitle').textContent = mgr ? mgrTitle(mgr) : kind;
  $('#scanStaff').textContent = who.name;
  const opening = mgr
    ? kind === '進貨' && mgrOpening()[mgr.loc]
    : kind === '入庫' && S.opening[curStore()];
  $('#scanOpening').innerHTML = (opening ? '<div class="banner warn">期初模式：這批會記為「期初」</div>' : '') +
    (mgr && kind === '出貨' ? '<div class="banner info">只扣店長庫存。送到店後，請店員在店裡另外掃「入庫」。</div>' : '');
  $('#scanSubmit').className = 'btn ' + (plus ? 'in' : 'out');
  $('#scanPick').hidden = !mgr;
  $('#scanListTitle').textContent = mgr ? '已加入' : '已掃描';
  if (mgr) {
    $('#pickHint').textContent = kind === '進貨'
      ? '選類別後按＋加入；也可以直接掃條碼。'
      : `只列出「${storeName(mgr.loc)}」目前有庫存的品項，按＋加入要移出的袋數；也可以直接掃條碼。`;
    const cats = sortedCategories(pickSource());
    $('#pickCat').innerHTML = (kind === '進貨' ? '' : '<option value="">全部類別</option>') +
      cats.map(c => `<option>${esc(c)}</option>`).join('');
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
  box.innerHTML = `
    <div class="scancard ${c.dupe ? 'dupe' : 'ok'}">
      <div class="nm">${esc(c.item.name)}</div>
      <div class="cd">${esc(c.item.code)}・${esc(c.item.category)}　已加入 1 件</div>
      ${c.dupe ? '<div class="msg">⚠ 連續掃到相同品項，請確認</div>' : ''}
      ${S.scan.state === 'confirm' ? '<button class="btn block" id="scanNext">下一筆</button>' : ''}
    </div>`;
  $('#scanNext')?.addEventListener('click', nextScan);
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

function renderScanList() {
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
  $('#scanSubmit').disabled = !S.scan.lines.length;
  if (S.scan.mgr) renderPick();
}

// 店長庫存：清單挑選（進貨列出全部品項；出貨／調撥只列出該位置有庫存的品項）
function mgrStock(loc) {
  const m = {};
  (OV.data?.stock || []).forEach(s => { if (s.store === loc) m[s.code] = s.qty; });
  return m;
}
function pickSource() {
  const mg = S.scan.mgr;
  const items = (S.data?.items || []).filter(i => i.active);
  if (mg.kind === '進貨') return items;
  const st = mgrStock(mg.loc);
  return items.filter(i => (st[i.code] || 0) > 0);
}
function renderPick() {
  const mg = S.scan.mgr;
  const cat = $('#pickCat').value;
  const st = mgrStock(mg.loc);
  const cnt = {};
  S.scan.lines.forEach(l => { cnt[l.code] = (cnt[l.code] || 0) + 1; });
  const list = pickSource().filter(i => !cat || i.category === cat);
  $('#pickList').innerHTML = list.map(i => {
    const n = cnt[i.code] || 0;
    const have = st[i.code] || 0;
    const full = mg.kind !== '進貨' && n >= have;
    return `
      <div class="pickitem ${n ? 'on' : ''}" data-pick="${esc(i.code)}">
        <div class="nm"><b>${esc(i.name)}</b><small>${esc(i.code)}${mg.kind === '進貨' ? (have ? `・現有 ${have}` : '') : `・現有 ${have}`}</small></div>
        <button class="iconbtn" data-pstep="-1" ${n ? '' : 'disabled'}>−</button>
        <div class="n">${n}</div>
        <button class="iconbtn" data-pstep="1" ${full ? 'disabled' : ''}>＋</button>
      </div>`;
  }).join('') || `<div class="empty">${mg.kind === '進貨' ? '沒有品項' : '這個位置目前沒有庫存'}</div>`;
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
  if (S.view !== 'scan' || !S.scan) return;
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
  if (S.view !== 'scan') return;
  const tag = (e.target.tagName || '').toLowerCase();
  if (tag === 'input' || tag === 'select' || tag === 'textarea') return;
  const now = Date.now();
  if (now - kb.at > 300) kb.buf = '';
  kb.at = now;
  if (e.key === 'Enter') {
    if (kb.buf.length >= 2) { e.preventDefault(); handleCode(kb.buf, 'gun'); }
    else if (S.scan?.state === 'confirm' && !kb.buf) { e.preventDefault(); nextScan(); }
    kb.buf = '';
  } else if (e.key.length === 1) {
    kb.buf += e.key;
  }
});

$('#scanSubmit').addEventListener('click', async () => {
  const sc = S.scan;
  if (!sc.lines.length) return;
  const lines = groupLines(sc.lines);
  const total = sc.lines.length;
  const label = sc.mgr ? mgrTitle(sc.mgr) : sc.kind;
  const ok = await confirmBox(`確定送出「${label}」共 ${total} 件？\n\n` +
    lines.map(l => `${itemName(l.code)} × ${l.qty}`).join('\n'), '送出');
  if (!ok) return;
  const done = busy('送出中…');
  try {
    const r = sc.mgr
      ? await api('mgrSubmit', { loc: sc.mgr.loc, kind: sc.mgr.kind, to: sc.mgr.to, batchId: sc.batchId, lines }, { admin: true })
      : await api('submit', { staff: sc.staff, kind: sc.kind, batchId: sc.batchId, lines });
    sc.lines = [];
    sc.last = null;
    save(cartKey(sc.kind, sc.mgr, sc.staff, sc.store), null);
    SND.done();
    const type = sc.mgr ? (r.records[0]?.type === '期初' ? '期初' : sc.kind) : (r.type || sc.kind);
    $('#doneTitle').textContent = `${type}完成，共 ${total} 件` + (r.duplicate ? '（先前已送出）' : '');
    const shown = sc.mgr && sc.kind === '調撥' ? r.records.filter(x => x.qty < 0) : r.records;
    $('#doneList').innerHTML = shown.map(x =>
      `<li><div class="q">${Math.abs(x.qty)}</div><div class="nm"><b>${esc(itemName(x.code))}</b><small>${esc(x.code)}</small></div></li>`).join('');
    S.lastKind = sc.kind;
    S.lastMgr = sc.mgr;
    if (sc.mgr && OV.data) loadOverview(true);
    $('#doneHome').dataset.go = sc.mgr ? 'mgr' : 'home';
    $('#doneHome').textContent = sc.mgr ? '回店長庫存' : '回首頁';
    show('done', { push: false });
    history.replaceState({ view: sc.mgr ? 'mgr' : 'home' }, '', '');
  } catch (e) {
    toast(e.code === 'network' ? '送出失敗，資料還在，請再按一次「送出」' : e.message, 'err');
  } finally { done(); }
});

$('#doneAgain').addEventListener('click', () => show('scan', S.lastMgr ? { mgr: S.lastMgr } : { arg: S.lastKind }));

// 鏡頭
const cam = { stream: null, detect: null, timer: null, running: false };

async function getDetector() {
  if ('BarcodeDetector' in window) {
    try {
      const formats = await window.BarcodeDetector.getSupportedFormats();
      if (formats.includes('code_128')) {
        const d = new window.BarcodeDetector({ formats: ['code_128'] });
        return async v => { const r = await d.detect(v); return r[0]?.rawValue || null; };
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
  const c = document.createElement('canvas');
  const ctx = c.getContext('2d', { willReadFrequently: true });
  return async v => {
    const w = v.videoWidth, h = v.videoHeight;
    if (!w) return null;
    const ch = Math.round(h * 0.5);
    c.width = w; c.height = ch;
    ctx.drawImage(v, 0, (h - ch) / 2, w, ch, 0, 0, w, ch);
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

// ───────────────────────── 記錄 ─────────────────────────

ENTER.records = () => {
  S.rec.mode = S.rec.mode || 'mine';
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

async function loadRecords() {
  $('#recList').innerHTML = '<div class="empty">載入中…</div>';
  try {
    const r = await api('records');
    S.rec.records = r.records;
    renderRecords();
  } catch (e) {
    $('#recList').innerHTML = `<div class="empty">${esc(e.message)}</div>`;
  }
}

function canReverse(x) {
  if (x.type === '沖銷' || x.reversed) return false;
  if (S.admin) return true;
  return S.staff && x.staff === S.staff.code;
}

function recRow(x, opts = {}) {
  const t = x.time.slice(opts.full ? 5 : 11, 16);
  const sign = x.qty > 0 ? '+' : '';
  const who = staffName(x.staff) + (x.resp ? `（責任：${staffName(x.resp)}）` : '');
  const status = x.reversed ? '<span class="tag done">已沖銷</span>' : '';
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
  let list = all;
  if (S.rec.mode === 'mine') list = all.filter(x => x.staff === me);
  if (S.rec.mode === 'shift') list = all.filter(x => x.staff === me && x.type === '取用' && !x.reversed);
  const sum = $('#recSummary');
  if (S.rec.mode === 'shift') {
    const g = {};
    list.forEach(x => { g[x.code] = (g[x.code] || 0) + Math.abs(x.qty); });
    const hasBag = k => itemMap()[k]?.bag !== false;   // 舊資料沒有這個欄位時視為有袋子
    const bagKeys = Object.keys(g).filter(hasBag);
    const noBagKeys = Object.keys(g).filter(k => !hasBag(k));
    const total = bagKeys.reduce((a, k) => a + g[k], 0);
    const grid = keys => '<div class="sumgrid">' + keys.map(k => `<div>${esc(itemName(k))}</div><div class="n">${g[k]}</div>`).join('') + '</div>';
    sum.innerHTML = `<div class="card"><h3>下班核對：回收盒應有 ${total} 個袋子</h3>` +
      (bagKeys.length ? grid(bagKeys) : '<div class="muted">今天沒有需要核對袋子的取用</div>') +
      '<p class="muted small">數量和回收盒裡的袋子一致，就把袋子倒進循環箱。</p>' +
      (noBagKeys.length ? '<h3 style="margin-top:14px">沒有袋子的品項（不用核對回收盒）</h3>' + grid(noBagKeys) : '') +
      '</div>';
  } else {
    sum.innerHTML = '';
  }
  $('#recList').innerHTML = list.length ? list.map(x => recRow(x)).join('') : '<div class="empty">沒有紀錄</div>';
}

async function doReverse(id, list, after) {
  const x = list.find(r => r.id === id);
  if (!x) return;
  const ok = await confirmBox(`沖銷這一筆？\n\n${itemName(x.code)}　${x.type} ${x.qty > 0 ? '+' : ''}${x.qty}\n${x.time}\n\n會新增一筆數量相反的「沖銷」紀錄。`, '沖銷', true);
  if (!ok) return;
  const done = busy('沖銷中…');
  try {
    const payload = { recordId: id };
    if (!S.admin) payload.staff = S.staff?.code;
    await api('reverse', payload, { admin: !!S.admin });
    toast('已沖銷', 'ok');
    await after();
  } catch (e) {
    toast(e.message, 'err');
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
function checkAdminIdle() {
  if (S.admin && Date.now() - (S.admin.last || 0) > ADMIN_IDLE_MS) {
    setAdmin(null);
    if (isAdminView(S.view)) { show('home'); }
    toast('管理者閒置 30 分鐘，已自動登出');
  }
}
setInterval(checkAdminIdle, 30 * 1000);
['pointerdown', 'keydown'].forEach(ev => document.addEventListener(ev, () => {
  if (S.admin && isAdminView(S.view)) {
    checkAdminIdle();
    if (S.admin && Date.now() - S.admin.last > 60 * 1000) touchAdmin();
  }
}, true));

ENTER.adminLogin = () => {
  if (S.admin) { show('admin', { push: false }); return; }
  $('#admPw').value = '';
  setTimeout(() => $('#admCode').focus(), 50);
};

$('#admLoginBtn').addEventListener('click', async () => {
  const code = $('#admCode').value.trim().toUpperCase();
  const password = $('#admPw').value;
  if (!code || !password) return toast('請輸入代碼和密碼', 'err');
  const done = busy('登入中…');
  try {
    const r = await api('adminLogin', { code, password });
    setAdmin({ session: r.session, code: r.admin.code, name: r.admin.name, last: Date.now() });
    $('#admPw').value = '';
    history.replaceState({ view: 'admin' }, '', '');
    show('admin', { push: false });
  } catch (e) {
    toast(e.message, 'err');
  } finally { done(); }
});
$('#admPw').addEventListener('keydown', e => { if (e.key === 'Enter') $('#admLoginBtn').click(); });

ENTER.admin = () => {
  $('#admTitle').textContent = '管理（' + S.admin.name + '）';
};

$('#admLogout').addEventListener('click', async () => {
  const s = S.admin;
  setAdmin(null);
  show('home');
  try { await api('adminLogout', { session: s?.session }); } catch (e) { /* 忽略 */ }
  toast('已登出管理者');
});

// 三店庫存總覽
const OV = { data: null };

ENTER.overview = () => {
  if (!OV.data) loadOverview(); else renderOverview();
};
$('#ovReload').addEventListener('click', loadOverview);
$('#ovCat').addEventListener('change', renderOverview);
$('#ovShort').addEventListener('change', renderOverview);

async function loadOverview(quiet) {
  const done = quiet ? () => {} : busy('讀取庫存…');
  try {
    OV.data = await api('overview', {}, { admin: true });
    const cats = sortedCategories(OV.data.items);
    ['#ovCat', '#mgCat'].forEach(id => {
      const sel = $(id);
      const cur = sel.value;
      sel.innerHTML = '<option value="">全部類別</option>' + cats.map(c => `<option>${esc(c)}</option>`).join('');
      sel.value = cur;
    });
    if (S.view === 'overview') renderOverview();
    if (S.view === 'mgr') renderMgr();
    if (S.view === 'opening') renderOpening();
  } catch (e) {
    if (!quiet) toast(e.message, 'err');
  } finally { done(); }
}

function renderOverview() {
  const d = OV.data;
  if (!d) return;
  const stores = d.stores;
  const stock = {};
  d.stock.forEach(s => { stock[s.store + '|' + s.code] = s.qty; });
  const conf = {};
  d.storeItems.forEach(s => { conf[s.store + '|' + s.code] = s; });
  const cat = $('#ovCat').value;
  const onlyShort = $('#ovShort').checked;
  const lackTotal = {};
  stores.forEach(s => { lackTotal[s.code] = 0; });

  const items = d.items.filter(i => i.active && (!cat || i.category === cat));
  const cats = sortedCategories(items);
  let html = '<thead><tr><th style="text-align:left">品項</th>' +
    stores.map(s => `<th>${esc(s.name)}</th>`).join('') + '</tr></thead><tbody>';
  let shown = 0;
  cats.forEach(c => {
    const rows = [];
    items.filter(i => i.category === c).forEach(i => {
      let anyShort = false;
      const cells = stores.map(s => {
        const cf = conf[s.code + '|' + i.code];
        if (!cf) return '<td class="muted">—</td>';
        const q = stock[s.code + '|' + i.code] || 0;
        const lack = Math.max(0, cf.base - q);
        if (lack > 0) { anyShort = true; lackTotal[s.code] += lack; }
        return `<td class="${lack > 0 ? 'short' : ''}"><span class="qq">${q}</span><span class="bb"> / ${cf.base}</span>${lack > 0 ? `<span class="lack">缺 ${lack}</span>` : ''}</td>`;
      }).join('');
      if (onlyShort && !anyShort) return;
      rows.push(`<tr><td class="nm">${esc(i.name)}<small>${esc(i.code)}</small></td>${cells}</tr>`);
    });
    if (rows.length) {
      html += `<tr><td class="cat" colspan="${stores.length + 1}">${esc(c)}</td></tr>` + rows.join('');
      shown += rows.length;
    }
  });
  html += '</tbody>';
  $('#ovTable').innerHTML = shown ? html : '<tr><td class="empty">沒有符合的品項</td></tr>';
  $('#ovSummary').innerHTML = '格式：目前數量 / 基準量。待補件數：' +
    stores.map(s => `${esc(s.name)} <b>${lackTotal[s.code]}</b>`).join('　');
}

// 紀錄查詢
const HS = { records: [] };
const TYPES = ['入庫', '取用', '補登', '沖銷', '校正', '期初', '進貨', '出貨', '調撥'];

ENTER.history = () => {
  const stores = S.data?.stores || [];
  const fill = (sel, opts, all) => {
    const cur = sel.value;
    sel.innerHTML = `<option value="">${all}</option>` + opts.map(([v, t]) => `<option value="${esc(v)}">${esc(t)}</option>`).join('');
    sel.value = cur;
  };
  fill($('#hStore'), stores.concat(mgrLocs()).map(s => [s.code, s.name]), '全部');
  fill($('#hType'), TYPES.map(t => [t, t]), '全部');
  fill($('#hStaff'), (S.data?.staff || []).map(s => [s.code, `${s.code} ${s.name}`]), '全部');
  fill($('#hItem'), (S.data?.items || []).map(i => [i.code, `${i.code} ${i.name}`]), '全部品項');
  if (!$('#hFrom').value) $('#hFrom').value = dateAdd(todayStr(), -6);
  if (!$('#hTo').value) $('#hTo').value = todayStr();
};

async function searchHistory() {
  const filters = {
    store: $('#hStore').value, type: $('#hType').value, staff: $('#hStaff').value,
    code: $('#hItem').value, from: $('#hFrom').value, to: $('#hTo').value
  };
  const done = busy('查詢中…');
  try {
    const r = await api('history', { filters }, { admin: true });
    HS.records = r.records;
    $('#hSummary').textContent = `共 ${r.total} 筆` + (r.total > r.limit ? `，只顯示最新 ${r.limit} 筆` : '');
    $('#hList').innerHTML = r.records.length
      ? r.records.map(x => recRow(x, { full: true, showStore: !filters.store })).join('')
      : '<div class="empty">沒有符合的紀錄</div>';
  } catch (e) {
    toast(e.message, 'err');
  } finally { done(); }
}
$('#hSearch').addEventListener('click', searchHistory);
$('#hList').addEventListener('click', e => {
  const b = e.target.closest('[data-rev]');
  if (b) doReverse(b.dataset.rev, HS.records, searchHistory);
});

// 期初模式
ENTER.opening = () => {
  renderOpening();
  if (!OV.data) loadOverview(true);
};

function mgrOpening() { return Object.assign({}, OV.data?.opening, S.opening); }

function renderOpening() {
  const op = mgrOpening();
  const row = (s, on, what) => `
    <div class="toggle">
      <div><b>${esc(s.name)}</b><div class="muted small">${on ? '開啟中：' + what + '記為期初' : '關閉'}</div></div>
      <label class="switch"><input type="checkbox" data-store="${esc(s.code)}" ${on ? 'checked' : ''}><span></span></label>
    </div>`;
  $('#openingList').innerHTML = (S.data?.stores || []).map(s => row(s, op[s.code], '入庫')).join('') +
    '<h3 style="margin:16px 0 4px">店長庫存</h3>' +
    mgrLocs().map(s => row(s, op[s.code], '進貨')).join('');
}

$('#openingList').addEventListener('change', async e => {
  const cb = e.target.closest('input[data-store]');
  if (!cb) return;
  const store = cb.dataset.store;
  const on = cb.checked;
  const ok = await confirmBox(`${on ? '開啟' : '關閉'}「${storeName(store)}」的期初模式？`, on ? '開啟' : '關閉');
  if (!ok) { cb.checked = !on; return; }
  const done = busy('更新中…');
  try {
    const r = await api('setOpening', { store, on }, { admin: true });
    S.opening = r.opening;
    if (OV.data) OV.data.opening = r.opening;
    if (S.data) { S.data.opening = r.opening; save(KEY.data, S.data); }
    toast(`已${on ? '開啟' : '關閉'}期初模式`, 'ok');
  } catch (e) {
    cb.checked = !on;
    toast(e.message, 'err');
  } finally {
    done();
    renderOpening();
  }
});

// ───────────────────────── 店長庫存 ─────────────────────────

ENTER.mgr = () => {
  if (!OV.data) loadOverview(); else renderMgr();
};
$('#mgReload').addEventListener('click', () => loadOverview());
['#mgCat', '#mgHas', '#mgShort'].forEach(id => $(id).addEventListener('change', renderMgr));
$('#mgLoc').addEventListener('change', () => { save('sup_mgr_loc', $('#mgLoc').value); renderMgr(); });

function renderMgr() {
  const d = OV.data;
  if (!d) return;
  const locs = mgrLocs();
  const sel = $('#mgLoc');
  const cur = sel.value || load('sup_mgr_loc', 'V');
  sel.innerHTML = locs.map(l => `<option value="${esc(l.code)}">${esc(l.name)}</option>`).join('');
  sel.value = locs.some(l => l.code === cur) ? cur : 'V';
  const loc = sel.value;
  $('#mgOpening').innerHTML = mgrOpening()[loc] ? '<div class="banner warn">期初模式開啟中：進貨會記為「期初」</div>' : '';

  const stock = {};
  d.stock.forEach(s => { stock[s.store + '|' + s.code] = s.qty; });
  const base = {};
  d.storeItems.forEach(s => { if (isMgrLoc(s.store)) base[s.store + '|' + s.code] = s.base; });
  const cat = $('#mgCat').value;
  const onlyHas = $('#mgHas').checked;
  const onlyShort = $('#mgShort').checked;
  const sum = {};
  locs.forEach(l => { sum[l.code] = 0; });

  const items = d.items.filter(i => i.active && (!cat || i.category === cat));
  let html = '<thead><tr><th style="text-align:left">品項</th>' +
    locs.map(l => `<th class="${l.code === loc ? 'sel' : ''}">${esc(l.name.replace('（店長）', ''))}</th>`).join('') + '</tr></thead><tbody>';
  let shown = 0;
  sortedCategories(items).forEach(c => {
    const rows = [];
    items.filter(i => i.category === c).forEach(i => {
      let has = false, short = false;
      const cells = locs.map(l => {
        const k = l.code + '|' + i.code;
        const q = stock[k] || 0;
        const b = base[k];
        const lack = b > 0 ? Math.max(0, b - q) : 0;
        if (q) has = true;
        if (lack) short = true;
        sum[l.code] += q;
        const cls = [l.code === loc ? 'sel' : '', lack ? 'short' : ''].join(' ');
        return `<td class="${cls}"><span class="qq">${q || (b > 0 ? 0 : '·')}</span>${b > 0 ? `<span class="bb"> / ${b}</span>` : ''}${lack ? `<span class="lack">缺 ${lack}</span>` : ''}</td>`;
      }).join('');
      if (onlyHas && !has) return;
      if (onlyShort && !short) return;
      rows.push(`<tr><td class="nm">${esc(i.name)}<small>${esc(i.code)}</small></td>${cells}</tr>`);
    });
    if (rows.length) {
      html += `<tr><td class="cat" colspan="${locs.length + 1}">${esc(c)}</td></tr>` + rows.join('');
      shown += rows.length;
    }
  });
  html += '</tbody>';
  $('#mgTable').innerHTML = shown ? html : '<tr><td class="empty">沒有符合的品項</td></tr>';
  $('#mgSummary').innerHTML = '格式：數量 / 基準量（基準量在後台「各店品項設定」，店別填 V、VD、VS、VM）。合計件數：' +
    locs.map(l => `${esc(l.name)} <b>${sum[l.code]}</b>`).join('　');
}

$('#mgIn').addEventListener('click', () => show('scan', { mgr: { loc: $('#mgLoc').value, kind: '進貨' } }));
$('#mgOut').addEventListener('click', async () => {
  const loc = $('#mgLoc').value;
  const to = await chooseBox(`從「${storeName(loc)}」出貨到哪一家店？`,
    (S.data?.stores || []).map(s => ({ value: s.code, label: s.name })));
  if (to) show('scan', { mgr: { loc, kind: '出貨', to } });
});
$('#mgMove').addEventListener('click', async () => {
  const loc = $('#mgLoc').value;
  const to = await chooseBox(`從「${storeName(loc)}」移到哪裡？`,
    mgrLocs().filter(l => l.code !== loc).map(l => ({ value: l.code, label: l.name })));
  if (to) show('scan', { mgr: { loc, kind: '調撥', to } });
});

// ───────────────────────── 列印條碼（精臣 B21） ─────────────────────────

const LABEL = { w: 320, h: 240 };   // 40 × 30 mm，203 DPI（8 點／mm）
const LB = { cat: '', sel: {}, focus: null };
const PR = { client: null, info: '' };

function printSettings() {
  return Object.assign({ density: 3, dx: 0, dy: 0, rotate: false }, load(KEY.printer, {}));
}

ENTER.labels = () => {
  loadScript(LIB.jsbarcode).then(renderPreview).catch(e => toast(e.message, 'err'));
  loadScript(LIB.niim).catch(() => {});
  const ps = printSettings();
  $('#prDensity').innerHTML = [1, 2, 3, 4, 5].map(n => `<option>${n}</option>`).join('');
  $('#prDensity').value = ps.density;
  $('#prDx').value = ps.dx;
  $('#prDy').value = ps.dy;
  $('#prRotate').checked = ps.rotate;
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

// 位置代號：A01～A06（A 箱第幾格）、A0、B、X、急救包。舊格式「備品A-1」會自動換算。
function itemLoc(code) {
  const list = (S.data?.storeItems || []).filter(x => x.code === code);
  const raw = (list.find(x => x.store === curStore()) || list[0])?.location || '';
  return locCode(raw);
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

async function initLabelTest() {
  const banner = $('#mockBanner');
  banner.textContent = '試印模式：只能預覽與列印標籤，不連後台';
  banner.hidden = false;
  try {
    const d = await fetch('labeltest.json', { cache: 'no-cache' }).then(r => r.json());
    S.data = { items: d.items, storeItems: [], staff: [], stores: [] };
  } catch (e) {
    toast('品項清單載入失敗', 'err');
    return;
  }
  // 只放在記憶體，不存進瀏覽器，也不會被當成真的管理者登入
  S.admin = { session: '', code: '', name: '試印', last: Date.now() + 1e12 };
  $$('[data-view="labels"] .back').forEach(b => { b.hidden = true; });
  history.replaceState({ view: 'labels' }, '', '');
  show('labels', { push: false });
  window.addEventListener('popstate', () => show('labels', { push: false }));
}

// 正式版上線前，這台裝置存的都是測試後台的綁定與資料：搬到測試環境（?test）底下
function migrateToProd() {
  if (MOCK || TEST || localStorage.getItem('sup_env')) return;
  const keep = ['sup_printer', 'sup_cam_on'];
  const keys = [];
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k.startsWith('sup_')) keys.push(k);
  }
  keys.forEach(k => {
    const t = k.replace(/^sup_/, 'supt_');
    if (localStorage.getItem(t) === null) localStorage.setItem(t, localStorage.getItem(k));
    if (!keep.includes(k)) localStorage.removeItem(k);
  });
  localStorage.setItem('sup_env', 'prod');
}

async function init() {
  if (LABELTEST) return initLabelTest();
  migrateToProd();
  if (TEST && !MOCK) $('#mockBanner').textContent = '測試環境：資料寫入測試後台，不影響正式資料';
  $('#mockBanner').hidden = !MOCK && !TEST;
  S.device = load(KEY.device);
  S.data = load(KEY.data);
  S.opening = S.data?.opening || {};
  S.admin = load(KEY.admin);
  checkAdminIdle();
  restoreStaff();
  renderTopbar();
  history.replaceState({ view: 'home' }, '', '');
  if (!S.device) {
    show('bind', { push: false });
  } else {
    S.lastRefresh = Date.now();
    show('home', { push: false });
    refreshData(false).catch(e => {
      if (!S.data) toast(e.message, 'err');
    });
  }
  if ('serviceWorker' in navigator && !MOCK) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
}

init();
