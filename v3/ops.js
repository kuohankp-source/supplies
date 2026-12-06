// 備品管理系統 v3：前端寫入 Firestore 的共用邏輯（網頁與自動測試共用）。
// Firestore 函式由呼叫端傳入（網頁用 CDN 版、測試用 npm 版），這個檔案本身不 import firebase。
//
// 所有「寫紀錄＋改庫存」都在同一個 transaction 內完成；批次ID＝batches 文件ID，重送不會重複寫入。

export function makeOps(F, db) {
  const { doc, getDoc, runTransaction, writeBatch, serverTimestamp } = F;

  // 台北時間的日期數字，例如 20261206（和安全規則的 ymd() 一致）
  function ymd(date = new Date()) {
    const t = new Date(date.getTime() + 8 * 3600 * 1000);
    return t.getUTCFullYear() * 10000 + (t.getUTCMonth() + 1) * 100 + t.getUTCDate();
  }

  function newKey() {
    const a = new Uint8Array(16);
    crypto.getRandomValues(a);
    return Array.from(a, x => x.toString(16).padStart(2, '0')).join('');
  }

  // 第一次綁定：寫入裝置密鑰＋自己的綁定紀錄（同一批）。裝置碼不存在或已被綁定時會被規則拒絕。
  async function bindNew(uid, code) {
    const key = newKey();
    const wb = writeBatch(db);
    wb.update(doc(db, 'devices', code), { key, boundAt: serverTimestamp(), boundUid: uid });
    wb.set(doc(db, 'bindings', uid), { code, key, at: serverTimestamp() });
    await wb.commit();
    return { code, key };
  }

  // 重新登入後（例如管理者登出、換成匿名身分），用手機上保存的裝置碼＋密鑰重新綁定
  async function rebind(uid, code, key) {
    const wb = writeBatch(db);
    wb.set(doc(db, 'bindings', uid), { code, key, at: serverTimestamp() });
    await wb.commit();
  }

  // 讀自己的裝置資料（地點、名稱、角色）
  async function myDevice(code) {
    const s = await getDoc(doc(db, 'devices', code));
    const d = s.data();
    return { code, loc: d.loc || '', name: d.name, role: d.role };
  }

  // 整批寫入：入庫（期初）、取用、進貨……
  // lines：[{ code, qty }]，同一品項請先合併；qty 帶正負號
  async function submit({ uid, device, batchId, loc, staff, type, lines, note = '' }) {
    if (!lines.length) throw new Error('沒有品項');
    return runTransaction(db, async tx => {
      const bRef = doc(db, 'batches', batchId);
      const sRef = doc(db, 'stock', loc);
      const bSnap = await tx.get(bRef);
      if (bSnap.exists()) return { dup: true };
      await tx.get(sRef);   // 讓交易監看庫存文件
      const at = serverTimestamp();
      const day = ymd();
      tx.set(bRef, { loc, type, n: lines.length, by: uid, at });
      const q = {}, t = {};
      lines.forEach(l => {
        tx.set(doc(db, 'records', `${batchId}-${l.code}`), {
          batch: batchId, at, ymd: day, loc, device: device.code, devName: device.name, staff,
          code: l.code, qty: l.qty, type, resp: null, ref: null, ship: null,
          check: type === '取用' ? '未核對' : null, checkBatch: null, note, reversedBy: null, by: uid
        });
        q[l.code] = F.increment(l.qty);
        t[l.code] = at;
      });
      tx.set(sRef, { q, t, lastBatch: batchId }, { merge: true });
      return { dup: false, ids: lines.map(l => `${batchId}-${l.code}`) };
    });
  }

  // 沖銷一筆紀錄：新增數量相反的「沖銷」，原紀錄標上 reversedBy，庫存加回
  async function reverse({ uid, device, batchId, recordId, staff, note = '' }) {
    return runTransaction(db, async tx => {
      const bRef = doc(db, 'batches', batchId);
      const oRef = doc(db, 'records', recordId);
      const [bSnap, oSnap] = [await tx.get(bRef), await tx.get(oRef)];
      if (bSnap.exists()) return { dup: true };
      const o = oSnap.data();
      if (!o) throw new Error('找不到這筆紀錄');
      if (o.reversedBy) throw new Error('這筆已經沖銷過了');
      const sRef = doc(db, 'stock', o.loc);
      await tx.get(sRef);
      const id = `${batchId}-${o.code}`;
      const at = serverTimestamp();
      tx.set(bRef, { loc: o.loc, type: '沖銷', n: 1, by: uid, at });
      tx.set(doc(db, 'records', id), {
        batch: batchId, at, ymd: ymd(), loc: o.loc, device: device.code, devName: device.name, staff,
        code: o.code, qty: -o.qty, type: '沖銷', resp: o.staff ?? null, ref: recordId, ship: null,
        check: null, checkBatch: null, note, reversedBy: null, by: uid
      });
      tx.update(oRef, { reversedBy: id });
      tx.set(sRef, { q: { [o.code]: F.increment(-o.qty) }, t: { [o.code]: at }, lastBatch: batchId }, { merge: true });
      return { dup: false, id };
    });
  }

  // 回收桶核對：一次寫入（同一個批次ID＝核對批次ID）
  //   plan 由 matchTags() 的結果加上核對人的選擇組成：
  //   checks:    [{ id, status: '已核對'|'核對異常', reversed }]   要標記的未核對取用（含已被沖銷的）
  //   reversals: [{ ref, code, qty }]        「多掃了」→ 對原取用沖銷 qty 件（正數）
  //   cases:     [{ ref, code, qty, staff }] 「袋子不見了」→ 開差異案件
  //   extra:     [{ code, qty }]             有袋沒掃 → 補登 qty 件（正數，寫入時變負）
  //   resp, respCands, summary, notify（通報文字，沒有就 null）
  async function reconcile({ uid, device, batchId, loc, staff, plan }) {
    return runTransaction(db, async tx => {
      const bRef = doc(db, 'batches', batchId);
      if ((await tx.get(bRef)).exists()) return { dup: true };
      // 確認這些取用在比對之後沒有被別人核對或沖銷
      for (const c of plan.checks) {
        const s = await tx.get(doc(db, 'records', c.id));
        const d = s.data();
        if (!d || d.check !== '未核對' || !!d.reversedBy !== !!c.reversed) {
          throw Object.assign(new Error('紀錄在比對後有變動（可能有人剛沖銷或核對），請重新按「比對」'), { code: 'changed' });
        }
      }
      const sRef = doc(db, 'stock', loc);
      await tx.get(sRef);
      const at = serverTimestamp();
      const day = ymd();
      const base = { batch: batchId, at, ymd: day, loc, device: device.code, devName: device.name, ship: null, reversedBy: null, by: uid };
      tx.set(bRef, { loc, type: '核對', n: plan.checks.length, by: uid, at });
      tx.set(doc(db, 'reconciliations', batchId), {
        loc, staff, device: device.code, by: uid, at, ymd: day,
        ...plan.summary, resp: plan.resp ?? null, respCands: plan.respCands || []
      });
      plan.checks.forEach(c => tx.update(doc(db, 'records', c.id), { check: c.status, checkBatch: batchId }));
      const q = {}, t = {};
      const bump = (code, n) => { q[code] = (q[code] || 0) + n; t[code] = at; };
      plan.extra.forEach(e => {
        tx.set(doc(db, 'records', `${batchId}-${e.code}`), {
          ...base, staff, code: e.code, qty: -e.qty, type: '補登', resp: plan.resp ?? null, respCands: plan.respCands || [],
          ref: null, check: '已核對', checkBatch: batchId, note: '回收桶核對：有袋沒掃'
        });
        bump(e.code, -e.qty);
      });
      plan.reversals.forEach((r, i) => {
        tx.set(doc(db, 'records', `${batchId}-R${i + 1}`), {
          ...base, staff, code: r.code, qty: r.qty, type: '沖銷', resp: r.staff ?? null, ref: r.ref,
          check: null, checkBatch: batchId, note: '回收桶核對：多掃了'
        });
        bump(r.code, r.qty);
      });
      plan.cases.forEach((c, i) => {
        tx.set(doc(db, 'cases', `${batchId}-C${i + 1}`), {
          source: '袋子不見', loc, code: c.code, qty: c.qty, ref: c.ref, refStaff: c.staff || null,
          checkBatch: batchId, staff, status: '未結案', by: uid, at
        });
      });
      if (plan.notify) {
        tx.set(doc(db, 'notifications', batchId), { kind: '回收桶核對', channel: 'manager', loc, text: plan.notify, at, by: uid, sent: false });
      }
      const qq = {};
      Object.keys(q).forEach(k => { if (q[k]) qq[k] = F.increment(q[k]); });
      if (Object.keys(qq).length) tx.set(sRef, { q: qq, t, lastBatch: batchId }, { merge: true });
      return { dup: false };
    });
  }

  // 管理者指定補登的責任人
  async function setResp(recordId, resp) {
    await F.updateDoc(doc(db, 'records', recordId), { resp });
  }

  return { ymd, newKey, bindNew, rebind, myDevice, submit, reverse, reconcile, setResp };
}

// 回收桶核對的配對（純計算，不碰資料庫）：
//   records：這家店所有「未核對」的取用 [{ id, code, qty(負數), at(毫秒), staff, reversed }]
//   tags：掃到的標籤 { 品項代碼: 件數 }
// 同一品項由最早的未核對取用開始配對。已被沖銷的取用不需要標籤，直接標成已核對。
export function matchTags(records, tags) {
  const rows = [];
  const reversed = [];
  const byCode = {};
  records.forEach(r => {
    if (r.reversed) { reversed.push(r); return; }
    (byCode[r.code] = byCode[r.code] || []).push(r);
  });
  const extra = {};
  let matchedTotal = 0;
  const codes = new Set([...Object.keys(byCode), ...Object.keys(tags)]);
  codes.forEach(code => {
    let left = tags[code] || 0;
    (byCode[code] || []).sort((a, b) => a.at - b.at).forEach(r => {
      const units = -r.qty;
      const use = Math.min(units, left);
      left -= use;
      matchedTotal += use;
      rows.push({ id: r.id, code, staff: r.staff, at: r.at, units, matched: use, missing: units - use });
    });
    if (left > 0) extra[code] = left;
  });
  rows.sort((a, b) => a.at - b.at);
  return { rows, reversed, extra, matchedTotal };
}

// 把配對結果＋核對人的選擇，組成 reconcile() 要的 plan
//   choices：{ 取用紀錄ID: { over: 多掃了幾件, lost: 袋子不見幾件 } }，加起來要等於該筆的 missing
export function buildPlan(match, tags, choices = {}, resp = null, respCands = []) {
  const checks = [], reversals = [], cases = [];
  let over = 0, lost = 0;
  match.rows.forEach(r => {
    const c = choices[r.id] || { over: 0, lost: 0 };
    if (r.missing && (c.over || 0) + (c.lost || 0) !== r.missing) throw new Error('還有「有掃沒袋」沒選處理方式');
    if (c.over) { reversals.push({ ref: r.id, code: r.code, qty: c.over, staff: r.staff }); over += c.over; }
    if (c.lost) { cases.push({ ref: r.id, code: r.code, qty: c.lost, staff: r.staff }); lost += c.lost; }
    checks.push({ id: r.id, status: c.lost ? '核對異常' : '已核對', reversed: false });
  });
  match.reversed.forEach(r => checks.push({ id: r.id, status: '已核對', reversed: true }));
  const extra = Object.entries(match.extra).map(([code, qty]) => ({ code, qty }));
  const added = extra.reduce((a, e) => a + e.qty, 0);
  const tagTotal = Object.values(tags).reduce((a, b) => a + b, 0);
  return {
    checks, reversals, cases, extra,
    resp: added ? resp : null, respCands: added ? respCands : [],
    summary: { matched: match.matchedTotal, added, over, lost, tags: tagTotal },
    notify: null
  };
}
