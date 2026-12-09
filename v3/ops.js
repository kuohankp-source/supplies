// 備品管理系統 v3：前端寫入 Firestore 的共用邏輯（網頁與自動測試共用）。
// Firestore 函式由呼叫端傳入（網頁用 CDN 版、測試用 npm 版），這個檔案本身不 import firebase。
//
// 所有「寫紀錄＋改庫存」都在同一個 transaction 內完成；批次ID＝batches 文件ID，重送不會重複寫入。

export function makeOps(F, db, opts = {}) {
  const { doc, getDoc, runTransaction, serverTimestamp } = F;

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

  // 第一次綁定：寫入裝置密鑰（deviceKeys，任何人都讀不到）＋綁定時間＋自己的綁定紀錄（同一批）。
  // 裝置碼不存在、已停用或已被綁定時會被規則拒絕。
  //   key 可由呼叫端先產生並存在手機上：逾時後其實已綁成功時，重試可以用同一把密鑰 rebind。
  // 這類「只寫不讀」的寫入一律用 transaction：離線時會直接失敗，不會排進離線佇列、事後偷偷送出。
  function writeOnly(fn) { return runTransaction(db, async tx => { fn(tx); }); }
  async function bindNew(uid, code, key = newKey()) {
    await writeOnly(tx => {
      tx.set(doc(db, 'deviceKeys', code), { key });
      tx.update(doc(db, 'devices', code), { boundAt: serverTimestamp(), boundUid: uid });
      tx.set(doc(db, 'bindings', uid), { code, key, at: serverTimestamp() });
    });
    return { code, key };
  }

  // 重新登入後（例如管理者登出、換成匿名身分），用手機上保存的裝置碼＋密鑰重新綁定
  async function rebind(uid, code, key) {
    await writeOnly(tx => tx.set(doc(db, 'bindings', uid), { code, key, at: serverTimestamp() }));
  }

  // 讀自己的裝置資料（地點、名稱、角色）
  async function myDevice(code) {
    const s = await getDoc(doc(db, 'devices', code));
    const d = s.data();
    return { code, loc: d.loc || '', name: d.name, role: d.role, active: d.active !== false };
  }

  // ───── 管理者：設定（品項、地點、各地點品項、人員）─────
  // docs：要改的設定文件名稱，例如 ['items', 'locationItems']；mutate(lists) 直接修改 lists[文件名]。
  // 在交易裡讀最新的設定再改（兩位管理者同時改也不會互相蓋掉），同一次更新 config/meta 版本號。
  async function updateConfig(uid, docs, mutate) {
    return runTransaction(db, async tx => {
      const lists = {};
      for (const d of docs) {
        const s = await tx.get(doc(db, 'config', d));
        lists[d] = JSON.parse(JSON.stringify(s.data()?.list || {}));
      }
      const r = mutate(lists);
      const at = serverTimestamp();
      for (const d of docs) tx.set(doc(db, 'config', d), { list: lists[d], at, by: uid });
      tx.set(doc(db, 'config', 'meta'), { version: Date.now(), at, by: uid });
      return r;
    });
  }

  // ───── 管理者：裝置 ─────
  // prev：修改時傳入目前的裝置資料（保留綁定時間與身分）。整份覆寫，順便清掉舊版留下的 key 欄位。
  // 用交易讀最新的那一筆：避免剛好有人綁定時，把綁定時間蓋回空白；兩位管理者同時新增同一碼也不會互相覆蓋
  async function saveDevice(uid, code, { loc, name, role, active }, isNew) {
    const ref = doc(db, 'devices', code);
    const data = { loc, name, role, active, at: serverTimestamp(), by: uid };
    await runTransaction(db, async tx => {
      const cur = (await tx.get(ref)).data();
      if (isNew && cur) throw new Error(`裝置碼「${code}」已經存在`);
      if (!isNew && !cur) throw new Error(`找不到裝置碼「${code}」`);
      if (active) {
        tx.set(ref, { ...data, boundAt: cur?.boundAt ?? null, boundUid: cur?.boundUid ?? null });
      } else {
        // 停用＝同時清空密鑰，舊綁定立即失效（安全規則要求）；之後重新啟用要重新輸入裝置碼
        tx.set(ref, { ...data, boundAt: null, boundUid: null });
        if (!isNew) tx.set(doc(db, 'deviceKeys', code), { key: '' });
      }
    });
  }
  // 重設綁定：密鑰清空（舊的綁定立即失效），這個裝置碼可以重新綁到另一台
  async function resetDeviceBinding(uid, code) {
    await writeOnly(tx => {
      tx.set(doc(db, 'deviceKeys', code), { key: '' });
      tx.update(doc(db, 'devices', code), { boundAt: null, boundUid: null, at: serverTimestamp(), by: uid });
    });
  }

  // ───── 管理者名單 ─────
  // Email 帳號在已綁定的裝置登入、但還不是管理者：送出申請，等現有管理者核准
  async function requestAdmin(uid, email) {
    await writeOnly(tx => tx.set(doc(db, 'adminRequests', uid), { email, at: serverTimestamp() }));
  }
  // 管理者一定要對應一位人員：所有紀錄都記在人員名下，沒有人員代碼的管理者每個操作都會被規則擋下
  function needStaff(staff) { if (!staff) throw new Error('請選擇這位管理者對應的人員代碼'); }
  async function approveAdmin(byUid, uid, { name, staff, email }) {
    needStaff(staff);
    await writeOnly(tx => {
      tx.set(doc(db, 'admins', uid), { name, staff, email, at: serverTimestamp(), by: byUid });
      tx.delete(doc(db, 'adminRequests', uid));
    });
  }
  async function rejectAdmin(uid) { await writeOnly(tx => tx.delete(doc(db, 'adminRequests', uid))); }
  async function updateAdmin(byUid, uid, { name, staff, email }) {
    needStaff(staff);
    await writeOnly(tx => tx.set(doc(db, 'admins', uid), { name, staff, email: email || '', at: serverTimestamp(), by: byUid }));
  }
  async function removeAdmin(uid) { await writeOnly(tx => tx.delete(doc(db, 'admins', uid))); }
  // 期初模式開關（各地點）
  async function setOpening(loc, on, byName) {
    await writeOnly(tx => tx.set(doc(db, 'settings', loc), { opening: on, by: byName, at: serverTimestamp() }));
  }

  // 整批寫入：入庫（期初）、取用、進貨……
  // lines：[{ code, qty }]，同一品項請先合併；qty 帶正負號
  async function submit({ uid, device, batchId, loc, staff, type, lines: raw, note = '' }) {
    const m = {};
    raw.forEach(l => { m[l.code] = (m[l.code] || 0) + l.qty; });
    const lines = Object.entries(m).filter(([, q]) => q).map(([code, qty]) => ({ code, qty }));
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
      if (o.type === '取用' && (o.check === '已核對' || o.check === '核對異常')) {
        throw Object.assign(new Error('這筆取用已經做過回收桶核對，不能沖銷；數量有誤請用盤點校正'), { code: 'changed' });
      }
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
    if (plan.reversals.length + plan.cases.length > RECON_MAX_ISSUES) {
      throw new Error(`「多掃了」和「袋子不見」合計超過 ${RECON_MAX_ISSUES} 筆，一次送不出去。請先把桶內標籤重新掃一次；確定沒錯的話請聯絡店長處理。`);
    }
    if (plan.reversals.length > RECON_MAX_OVER) {
      throw new Error(`「多掃了」一次最多 ${RECON_MAX_OVER} 筆，請把多的改到下次核對。`);
    }
    return runTransaction(db, async tx => {
      const bRef = doc(db, 'batches', batchId);
      if ((await tx.get(bRef)).exists()) return { dup: true };
      // 確認這些取用在比對之後沒有被別人核對或沖銷（平行讀取，少一點往返）
      const snaps = await Promise.all(plan.checks.map(c => tx.get(doc(db, 'records', c.id))));
      plan.checks.forEach((c, i) => {
        const d = snaps[i].data();
        if (!d || d.check !== '未核對' || !!d.reversedBy !== !!c.reversed) {
          throw Object.assign(new Error('紀錄在比對後有變動（可能有人剛沖銷或核對），請重新按「比對」'), { code: 'changed' });
        }
      });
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
      plan.reversals.forEach(r => {
        tx.set(doc(db, 'records', `${batchId}-R-${r.ref}`), {
          ...base, staff, code: r.code, qty: r.qty, type: '沖銷', resp: r.staff ?? null, ref: r.ref,
          check: null, checkBatch: batchId, note: '回收桶核對：多掃了'
        });
        bump(r.code, r.qty);
      });
      plan.cases.forEach(c => {
        tx.set(doc(db, 'cases', `${batchId}-L-${c.ref}`), {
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
    await writeOnly(tx => tx.update(doc(db, 'records', recordId), { resp }));
  }

  // ───── 調撥（C 階段）─────
  // 出貨：扣出貨方庫存（類型「出貨」），建立出貨單（在途）。出貨單ID＝批次ID，重送不會重複。
  //   from＝'VENDOR' 代表廠商直送門市：只建出貨單，不扣任何庫存。
  //   lines：[{ code, qty }]，qty 是正數（出貨件數）
  async function ship({ uid, device, batchId, from, to, staff, lines, note = '' }) {
    if (!lines.length) throw new Error('沒有品項');
    if (lines.some(l => !Number.isInteger(l.qty) || l.qty <= 0)) throw new Error('出貨件數要是正整數');
    return runTransaction(db, async tx => {
      const shRef = doc(db, 'shipments', batchId);
      const vendor = from === 'VENDOR';
      const bRef = doc(db, 'batches', batchId);
      const map = {};
      lines.forEach(l => { map[l.code] = (map[l.code] || 0) + l.qty; });
      if (vendor) { if ((await tx.get(shRef)).exists()) return { dup: true }; }
      else if ((await tx.get(bRef)).exists()) return { dup: true };
      const sRef = vendor ? null : doc(db, 'stock', from);
      if (sRef) await tx.get(sRef);
      const at = serverTimestamp();
      const day = ymd();
      if (!vendor) {
        tx.set(bRef, { loc: from, type: '出貨', n: Object.keys(map).length, by: uid, at });
        const q = {}, t = {};
        Object.entries(map).forEach(([code, n]) => {
          tx.set(doc(db, 'records', `${batchId}-${code}`), {
            batch: batchId, at, ymd: day, loc: from, device: device.code, devName: device.name, staff,
            code, qty: -n, type: '出貨', resp: null, ref: null, ship: batchId,
            check: null, checkBatch: null, note, reversedBy: null, by: uid
          });
          q[code] = F.increment(-n);
          t[code] = at;
        });
        tx.set(sRef, { q, t, lastBatch: batchId }, { merge: true });
      }
      tx.set(shRef, {
        from, to, status: '在途', lines: map, n: Object.values(map).reduce((a, b) => a + b, 0), note,
        by: uid, staff, at, ymd: day,
        recv: null, recvAt: null, recvBy: null, recvStaff: null, recvDevice: null, recvBatch: null,
        cancelAt: null, cancelBy: null, cancelBatch: null
      });
      return { dup: false };
    });
  }

  // 比對出貨與實收：回傳 [{ code, source: '短收'|'多收', qty }]
  function shipDiffs(lines, recv) {
    const out = [];
    new Set([...Object.keys(lines), ...Object.keys(recv)]).forEach(code => {
      const d = (recv[code] || 0) - (lines[code] || 0);
      if (d) out.push({ code, source: d < 0 ? '短收' : '多收', qty: Math.abs(d) });
    });
    return out;
  }

  // 收貨：以現貨為準，實收幾件就入帳幾件（類型「調撥入庫」）。和出貨單不同時，每個品項開一筆差異案件，
  // 並寫一筆通報（晚上彙整給店長）。出貨單在這段時間被撤銷或已被收貨時會失敗（code: 'changed'）。
  //   recv：{ 品項代碼: 實收件數 }（0 件的不用放）
  async function receive({ uid, device, batchId, shipId, staff, recv, notify = null, note = '' }) {
    return runTransaction(db, async tx => {
      const bRef = doc(db, 'batches', batchId);
      if ((await tx.get(bRef)).exists()) return { dup: true };
      const shRef = doc(db, 'shipments', shipId);
      const sh = (await tx.get(shRef)).data();
      if (!sh || sh.status !== '在途') {
        throw Object.assign(new Error(sh?.status === '已撤銷' ? '這張出貨單已被管理者撤銷' : '這張出貨單已經收貨了'), { code: 'changed' });
      }
      const loc = sh.to;
      const sRef = doc(db, 'stock', loc);
      await tx.get(sRef);
      const at = serverTimestamp();
      const day = ymd();
      const r = {};
      Object.entries(recv).forEach(([c, n]) => { if (n > 0) r[c] = n; });
      const diffs = shipDiffs(sh.lines, r);
      tx.set(bRef, { loc, type: '調撥入庫', n: Object.keys(r).length, by: uid, at });
      const q = {}, t = {};
      Object.entries(r).forEach(([code, n]) => {
        tx.set(doc(db, 'records', `${batchId}-${code}`), {
          batch: batchId, at, ymd: day, loc, device: device.code, devName: device.name, staff,
          code, qty: n, type: '調撥入庫', resp: null, ref: null, ship: shipId,
          check: null, checkBatch: null, note, reversedBy: null, by: uid
        });
        q[code] = F.increment(n);
        t[code] = at;
      });
      if (Object.keys(q).length) tx.set(sRef, { q, t, lastBatch: batchId }, { merge: true });
      tx.update(shRef, {
        status: diffs.length ? '有差異' : '已收貨', recv: r,
        recvAt: at, recvBy: uid, recvStaff: staff, recvDevice: device.code, recvBatch: batchId
      });
      diffs.forEach(d => {
        tx.set(doc(db, 'cases', `${batchId}-C-${d.code}`), {
          source: d.source, loc, code: d.code, qty: d.qty, ship: shipId, from: sh.from, batch: batchId,
          staff, status: '未結案', by: uid, at
        });
      });
      if (diffs.length && notify) {
        tx.set(doc(db, 'notifications', batchId), { kind: '收貨差異', channel: 'manager', loc, text: notify(diffs, sh), at, by: uid, sent: false });
      }
      return { dup: false, diffs, shipment: sh };
    });
  }

  // 撤銷出貨單（管理者，限在途）：每個品項寫一筆沖銷、庫存加回出貨方
  async function cancelShipment({ uid, device, batchId, shipId, staff }) {
    return runTransaction(db, async tx => {
      const shRef = doc(db, 'shipments', shipId);
      const sh = (await tx.get(shRef)).data();
      if (!sh) throw new Error('找不到這張出貨單');
      if (sh.status === '已撤銷' && sh.cancelBatch === batchId) return { dup: true };   // 重送：上次其實已經成功
      if (sh.status !== '在途') throw Object.assign(new Error('這張出貨單已經收貨或撤銷了'), { code: 'changed' });
      const at = serverTimestamp();
      const day = ymd();
      if (sh.from !== 'VENDOR') {
        // 每個品項一筆沖銷（對照出貨單；出貨紀錄本身不標 reversedBy）
        const bRef = doc(db, 'batches', batchId);
        if ((await tx.get(bRef)).exists()) return { dup: true };
        const sRef = doc(db, 'stock', sh.from);
        await tx.get(sRef);
        const codes = Object.keys(sh.lines);
        tx.set(bRef, { loc: sh.from, type: '沖銷', n: codes.length, by: uid, at });
        const q = {}, t = {};
        codes.forEach(code => {
          const n = sh.lines[code];
          tx.set(doc(db, 'records', `${batchId}-${code}`), {
            batch: batchId, at, ymd: day, loc: sh.from, device: device.code, devName: device.name, staff,
            code, qty: n, type: '沖銷', resp: sh.staff ?? null, ref: `${shipId}-${code}`, ship: shipId,
            check: null, checkBatch: null, note: '撤銷出貨單', reversedBy: null, by: uid
          });
          q[code] = F.increment(n);
          t[code] = at;
        });
        tx.set(sRef, { q, t, lastBatch: batchId }, { merge: true });
      }
      tx.update(shRef, { status: '已撤銷', cancelAt: at, cancelBy: uid, cancelBatch: batchId });
      return { dup: false };
    });
  }

  // 差異案件結案（管理者）：
  //   沖銷  ＝出貨時就多記了 → 對出貨方的出貨紀錄沖銷 qty 件，出貨方庫存加回（只限短收、出貨方不是廠商）
  //   校正  ＝在 loc 寫一筆校正 qty（可正可負）
  //   遺失  ＝寫一筆數量 0 的「遺失」，只留紀錄
  //   不調整＝不寫異動紀錄，只結案（例如廠商多送）
  async function closeCase({ uid, device, batchId, caseId, method, loc, qty, staff, note = '' }) {
    return runTransaction(db, async tx => {
      const bRef = doc(db, 'batches', batchId);
      if ((await tx.get(bRef)).exists()) return { dup: true };
      const cRef = doc(db, 'cases', caseId);
      const c = (await tx.get(cRef)).data();
      if (!c) throw new Error('找不到這個案件');
      if (c.status !== '未結案') throw Object.assign(new Error('這個案件已經結案了'), { code: 'changed' });
      let rec = null;
      if (method === '沖銷') {
        if (c.source !== '短收' || !c.ship || c.from === 'VENDOR') throw new Error('這個案件不能用沖銷結案');
        const oid = `${c.ship}-${c.code}`;
        const o = (await tx.get(doc(db, 'records', oid))).data();
        if (!o || o.type !== '出貨') throw new Error('找不到原本的出貨紀錄');
        if (!Number.isInteger(qty) || qty <= 0 || qty > -o.qty || qty > c.qty) throw new Error('沖銷件數不對');
        rec = { loc: o.loc, qty, type: '沖銷', ref: oid, ship: c.ship, resp: o.staff ?? null };
      } else if (method === '校正') {
        if (!Number.isInteger(qty) || !qty) throw new Error('校正數量不能是 0');
        rec = { loc, qty, type: '校正', ref: null, ship: c.ship || null, resp: null };
      } else if (method === '遺失') {
        rec = { loc: c.loc, qty: 0, type: '遺失', ref: c.ref || null, ship: c.ship || null, resp: c.refStaff || null };
      } else if (method !== '不調整') throw new Error('結案方式不對');
      const bLoc = rec ? rec.loc : c.loc;
      const sRef = rec?.qty ? doc(db, 'stock', rec.loc) : null;
      if (sRef) await tx.get(sRef);
      const at = serverTimestamp();
      tx.set(bRef, { loc: bLoc, type: '結案', n: rec ? 1 : 0, by: uid, at });
      if (rec) {
        tx.set(doc(db, 'records', `${batchId}-${c.code}`), {
          batch: batchId, at, ymd: ymd(), loc: rec.loc, device: device.code, devName: device.name, staff,
          code: c.code, qty: rec.qty, type: rec.type, resp: rec.resp, ref: rec.ref, ship: rec.ship,
          check: null, checkBatch: null, note: `差異案件結案（${c.source}）${note ? '：' + note : ''}`, reversedBy: null, by: uid, caseId
        });
      }
      if (sRef) tx.set(sRef, { q: { [c.code]: F.increment(rec.qty) }, t: { [c.code]: at }, lastBatch: batchId }, { merge: true });
      tx.update(cRef, {
        status: '已結案', closeMethod: method, closeNote: note, closeBy: uid, closeStaff: staff,
        closeAt: at, closeBatch: batchId, closeLoc: bLoc, closeQty: rec ? rec.qty : 0
      });
      return { dup: false };
    });
  }

  // ───── 盤點（D 階段）─────
  // 盤點單 counts/{盤點ID}：
  //   pos    { 格子編號('0','1'…): 位置名稱 }      要盤的位置（建立時由盤點區展開）
  //   expect { 格子編號: [品項代碼…] }            建立當下「備品位置」在這一格的品項
  //   done   { 格子編號: { staff, device, by, at } } 已完成的格子
  //   status 進行中 → 待確認（全部格子完成）→ 已確認／已撤銷
  // 每一格的結果 counts/{盤點ID}/cells/{格子編號}：got 實盤件數、sys 送出當下系統數量（盲盤：只有管理者讀得到）。
  //   countId 由呼叫端保留：逾時重按用同一個ID，不會開出兩張。
  async function createCount({ uid, countId, loc, scope, pos, expect, staff }) {
    const ref = doc(db, 'counts', countId);
    // 在同一個 transaction 裡先看這個ID是否已存在（上次逾時其實已建好）：已存在就回傳它目前的狀態，不覆寫
    return runTransaction(db, async tx => {
      const s = await tx.get(ref);
      if (s.exists()) return { dup: true, status: s.data().status };
      tx.set(ref, {
        loc, scope, pos, expect, done: {}, lastCell: null, status: '進行中',
        by: uid, staff: staff || '', at: serverTimestamp(), ymd: ymd(),
        closeAt: null, closeBy: null, closeStaff: null, closeBatch: null, adj: null
      });
      return { dup: false };
    });
  }

  // 送出一格：got＝{ 品項代碼: 實盤件數 }（掃到的才放）。
  //   sys 記下這一格「應有品項」與掃到品項在送出當下的系統數量。全部格子完成時狀態改為「待確認」。
  async function submitCell({ uid, device, countId, key, staff, got }) {
    return runTransaction(db, async tx => {
      const cRef = doc(db, 'counts', countId);
      const c = (await tx.get(cRef)).data();
      if (!c) throw new Error('找不到這張盤點單');
      //   reason：closed＝盤點單已撤銷或結束；done＝這一格已完成（doneBy 是誰完成的，前端用來判斷是不是自己剛才送出成功）
      //   順序：先看撤銷 → 再看這一格是否已完成（最後一格完成時盤點單會同時變成「待確認」，
      //   逾時重送要能認出是自己剛才送成功的）→ 最後才擋其他非進行中狀態。
      if (c.status === '已撤銷') {
        throw Object.assign(new Error('這張盤點單已被撤銷，剛才掃的結果沒有送出'), { code: 'changed', reason: 'closed' });
      }
      if (!(key in c.pos)) throw new Error('沒有這個位置');
      if (c.done?.[key]) throw Object.assign(new Error('這個位置已經有人盤點完成了'), { code: 'changed', reason: 'done', doneBy: c.done[key], all: c.status !== '進行中' });
      if (c.status !== '進行中') {
        throw Object.assign(new Error('這張盤點單已經結束了，剛才掃的結果沒有送出'), { code: 'changed', reason: 'closed' });
      }
      // sys＝送出當下整份系統庫存（安全規則直接比對，不能竄改）
      const sys = (await tx.get(doc(db, 'stock', c.loc))).data()?.q || {};
      const g = {};
      Object.entries(got).forEach(([code, n]) => { if (Number.isInteger(n) && n > 0) g[code] = n; });
      const extra = Object.keys(g).filter(code => !(c.expect[key] || []).includes(code)).sort();
      const at = serverTimestamp();
      tx.set(doc(db, 'counts', countId, 'cells', key), {
        pos: c.pos[key], got: g, sys, extra, staff, device: device.code, by: uid, at
      });
      const all = Object.keys(c.done || {}).length + 1 === Object.keys(c.pos).length;
      tx.update(cRef, {
        [`done.${key}`]: { staff, device: device.code, by: uid, at },
        lastCell: key,
        status: all ? '待確認' : '進行中'
      });
      return { all };
    });
  }

  // 依各格結果算差異（純計算）：
  //   每個「範圍內」品項（建立時備品位置在要盤的格子裡）：實盤＝所有格子掃到的合計（含放錯位置的），
  //   系統＝它自己那一格送出當下的系統數量，差異＝實盤 − 系統。
  //   範圍外的品項（被放到這次要盤的格子裡）只列出，不校正。
  function countResult(c, cells) {
    const home = {};
    Object.entries(c.expect || {}).forEach(([k, codes]) => codes.forEach(code => { home[code] = k; }));
    const counted = {}, foundAt = {};
    Object.entries(cells).forEach(([k, cell]) => {
      Object.entries(cell?.got || {}).forEach(([code, n]) => {
        if (!Number.isInteger(n) || n <= 0) return;
        counted[code] = (counted[code] || 0) + n;
        if (home[code] !== k) (foundAt[code] = foundAt[code] || []).push({ key: k, pos: c.pos[k], n });
      });
    });
    const rows = Object.keys(home).map(code => {
      const sys = cells[home[code]]?.sys?.[code] ?? 0;
      const n = counted[code] || 0;
      return { code, home: c.pos[home[code]], sys, counted: n, diff: n - sys, misplaced: foundAt[code] || [] };
    });
    const outside = Object.keys(counted).filter(code => !(code in home))
      .map(code => ({ code, counted: counted[code], foundAt: foundAt[code] || [] }));
    return { rows, outside };
  }

  // 管理者確認：每個有差異的品項寫一筆「校正」（數量＝實盤 − 送出當下系統數量，用差額不覆蓋，盤點期間的取用不會被吃掉）
  async function confirmCount({ uid, device, batchId, countId, staff }) {
    return runTransaction(db, async tx => {
      const bRef = doc(db, 'batches', batchId);
      if ((await tx.get(bRef)).exists()) return { dup: true };
      const cRef = doc(db, 'counts', countId);
      const c = (await tx.get(cRef)).data();
      if (!c) throw new Error('找不到這張盤點單');
      if (c.status !== '待確認') throw Object.assign(new Error('這張盤點單不是「待確認」狀態'), { code: 'changed' });
      const keys = Object.keys(c.pos);
      const snaps = await Promise.all(keys.map(k => tx.get(doc(db, 'counts', countId, 'cells', k))));
      const cells = {};
      keys.forEach((k, i) => { cells[k] = snaps[i].data(); });
      const { rows } = countResult(c, cells);
      const adj = {};
      rows.forEach(r => { if (r.diff) adj[r.code] = r.diff; });
      const sRef = doc(db, 'stock', c.loc);
      await tx.get(sRef);
      const at = serverTimestamp();
      const day = ymd();
      tx.set(bRef, { loc: c.loc, type: '校正', n: Object.keys(adj).length, by: uid, at });
      const q = {}, t = {};
      Object.entries(adj).forEach(([code, n]) => {
        tx.set(doc(db, 'records', `${batchId}-${code}`), {
          batch: batchId, at, ymd: day, loc: c.loc, device: device.code, devName: device.name, staff,
          code, qty: n, type: '校正', resp: null, ref: null, ship: null,
          check: null, checkBatch: null, note: '盤點校正', reversedBy: null, by: uid, count: countId
        });
        q[code] = F.increment(n);
        t[code] = at;
      });
      if (Object.keys(q).length) tx.set(sRef, { q, t, lastBatch: batchId }, { merge: true });
      tx.update(cRef, { status: '已確認', closeAt: at, closeBy: uid, closeStaff: staff, closeBatch: batchId, adj });
      return { dup: false, adj };
    });
  }

  // 撤銷盤點（進行中或待確認）：不動庫存
  async function cancelCount({ uid, countId, staff }) {
    return runTransaction(db, async tx => {
      const cRef = doc(db, 'counts', countId);
      const c = (await tx.get(cRef)).data();
      if (!c) throw new Error('找不到這張盤點單');
      if (!['進行中', '待確認'].includes(c.status)) throw Object.assign(new Error('這張盤點單已經結束了'), { code: 'changed' });
      tx.update(cRef, { status: '已撤銷', closeAt: serverTimestamp(), closeBy: uid, closeStaff: staff });
    });
  }

  // 寫入前先擋離線、並加逾時：開了離線暫存後，setDoc／writeBatch 斷網時不會報錯而是一直等，
  //   畫面會卡在「處理中」。transaction 離線也會重試很久。批次ID防重送，逾時後重送是安全的。
  const WRITE_TIMEOUT = opts.timeout || 20000;
  //   read＝true 用在純讀取：提示文字改成讀取失敗，不提「有沒有送出」。
  function net(fn, { read = false } = {}) {
    return async (...args) => {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        throw Object.assign(new Error(read ? '目前沒有網路，讀不到資料。請連上網路（Wi-Fi 或手機熱點）後再試一次。'
          : '目前沒有網路，這筆還沒送出。請連上網路（Wi-Fi 或手機熱點）後再按一次。'), { code: 'offline' });
      }
      let timer;
      const t = new Promise((_, rej) => {
        timer = setTimeout(() => rej(Object.assign(new Error(read ? '網路回應太久，讀取失敗。請確認網路後再試一次。'
          : '網路回應太久，不確定有沒有送出。請確認網路後重新整理畫面，看紀錄有沒有出現；沒有再送一次（不會重複入帳）。'), { code: 'timeout' })), WRITE_TIMEOUT);
      });
      try {
        // fn 同步丟錯也包成 Promise，計時器一定會在 finally 清掉
        const p = Promise.resolve().then(() => fn(...args));
        p.catch(() => {});   // 逾時後原本的請求才失敗時，不要變成未處理的錯誤
        return await Promise.race([p, t]);
      } finally { clearTimeout(timer); t.catch(() => {}); }
    };
  }
  const W = { bindNew, rebind, submit, reverse, reconcile, setResp, setOpening, ship, receive, cancelShipment, closeCase,
    createCount, submitCell, confirmCount, cancelCount,
    updateConfig, saveDevice, resetDeviceBinding, requestAdmin, approveAdmin, rejectAdmin, updateAdmin, removeAdmin };
  Object.keys(W).forEach(k => { W[k] = net(W[k]); });
  return { ymd, newKey, myDevice, shipDiffs, countResult, net, ...W };
}

// 回收桶核對的配對（純計算，不碰資料庫）：
//   records：這家店所有「未核對」的取用 [{ id, code, qty(負數), at(毫秒), staff, reversed }]
//   tags：掃到的標籤 { 品項代碼: 件數 }
// 同一品項由最早的未核對取用開始配對。已被沖銷的取用不需要標籤，直接標成已核對。
// 安全規則每次寫入能查的文件有上限：「多掃了＋袋子不見」一次最多 12 筆（實測）。
//   超過時畫面上選滿 12 筆就不能再選，其餘完全沒對到袋子的取用留到下次核對（buildPlan 的 defer）。
export const RECON_MAX_ISSUES = 12;
// 「多掃了」每一筆要多查 2 次原紀錄，比「袋子不見」耗規則讀取次數：模擬器實測全選多掃了最多 9 筆（10 筆就被拒），
//   9 筆多掃了＋3 筆袋子不見可以（2026-12-09）。
export const RECON_MAX_OVER = 9;

// 回收桶核對「選擇處理方式」畫面的狀態（純計算，畫面和測試共用）
//   rows：matchTags() 的 rows 裡 missing > 0 的；unit：{ '紀錄ID|第幾件': 'over'|'lost' }
//   筆數算法和規則一致：一筆取用選了「多掃了」算 1，選了「袋子不見」再算 1。
//   「部分對到袋子」的取用（matched > 0）一定要這次處理，所以先替它們保留額度（每筆至少 1）。
//   額度用完時，還沒選、完全沒對到袋子的取用 → 留到下次核對。
export function reconState(rows, unit, max = RECON_MAX_ISSUES, maxOver = RECON_MAX_OVER) {
  const pick = (r, un = unit) => {
    let over = 0, lost = 0;
    for (let u = 0; u < r.missing; u++) {
      const v = un[r.id + '|' + u];
      if (v === 'over') over++; else if (v === 'lost') lost++;
    }
    return { over, lost, any: over + lost > 0 };
  };
  const count = un => {
    let issues = 0, mustLeft = 0, overRows = 0;
    rows.forEach(r => {
      const p = pick(r, un);
      issues += (p.over ? 1 : 0) + (p.lost ? 1 : 0);
      if (p.over) overRows++;
      if (r.matched && !p.any) mustLeft++;
    });
    return { issues, mustLeft, overRows };
  };
  const { issues, mustLeft, overRows } = count(unit);
  const full = issues + mustLeft >= max;
  // 合計滿了、或「多掃了」滿了：還沒選、完全沒對到袋子的可以留到下次（多掃了滿了時，也還可以改選「袋子不見」）
  const overFull = overRows >= maxOver;
  const deferred = (full || overFull) ? rows.filter(r => !r.matched && !pick(r).any).map(r => r.id) : [];
  let pending = 0;
  rows.forEach(r => {
    if (deferred.includes(r.id)) return;
    for (let u = 0; u < r.missing; u++) if (!unit[r.id + '|' + u]) pending++;
  });
  // 按下某個選項後會不會超過上限（再按一次同一個＝取消，一定可以）
  const canPick = (r, u, v) => {
    const k = r.id + '|' + u;
    if (unit[k] === v) return true;
    const c = count({ ...unit, [k]: v });
    return c.issues + c.mustLeft <= max && c.overRows <= maxOver;
  };
  return {
    issues, mustLeft, overRows, full, overFull, deferred, pending, canPick, pick,
    stuck: rows.filter(r => r.matched).length > max   // 部分對到袋子的取用本身就超過上限
  };
}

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
//   defer：這次先不處理的取用紀錄ID（只能是完全沒對到袋子的），維持「未核對」留到下次
export function buildPlan(match, tags, choices = {}, resp = null, respCands = [], defer = []) {
  const checks = [], reversals = [], cases = [];
  let over = 0, lost = 0, deferred = 0;
  match.rows.forEach(r => {
    if (defer.includes(r.id)) {
      if (r.matched) throw new Error('有對到袋子的取用不能留到下次');
      deferred += r.missing;
      return;
    }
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
    summary: { matched: match.matchedTotal, added, over, lost, tags: tagTotal, deferred },
    notify: null
  };
}
