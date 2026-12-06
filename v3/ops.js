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
        code: o.code, qty: -o.qty, type: '沖銷', resp: null, ref: recordId, ship: null,
        check: null, checkBatch: null, note, reversedBy: null, by: uid
      });
      tx.update(oRef, { reversedBy: id });
      tx.set(sRef, { q: { [o.code]: F.increment(-o.qty) }, t: { [o.code]: at }, lastBatch: batchId }, { merge: true });
      return { dup: false, id };
    });
  }

  return { ymd, newKey, bindNew, rebind, myDevice, submit, reverse };
}
