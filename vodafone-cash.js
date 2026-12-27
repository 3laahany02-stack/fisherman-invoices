// Vodafone Cash Wallet Module
// Features: First-time opening balance, multi-row batch entry (+ إضافة بند),
// mandatory amount + note per row, live debt tracking, Excel export & dedicated Google Sheet sync.
(function () {
  const STORAGE_KEY = "vfcash:transactions";
  const OPENING_KEY = "vfcash:opening_balance";
  const OPENING_SET_KEY = "vfcash:opening_set";
  const URL_KEY = "vfcash:sheet_url";
  const DEFAULT_VFCASH_SHEET_URL = "https://script.google.com/macros/s/AKfycby4lFlcnzOqdIG-wtsRCxv0D75UZq25wbX1IMcu9mxyuc5dlayNer_ruui_N8QFzOs0xA/exec";

  let vfTransactions = [];
  let draftRows = [{ id: 1, type: "receive", amount: "", note: "", customer: "" }];
  let draftSeq = 2;
  const syncingIds = new Set();
  let isSavingBatch = false;

  function escHtml(str) {
    return String(str == null ? "" : str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function getSheetUrl() {
    return DEFAULT_VFCASH_SHEET_URL;
  }

  function isOpeningSet() {
    return localStorage.getItem(OPENING_SET_KEY) === "1";
  }

  function getOpeningBalance() {
    const raw = parseFloat(localStorage.getItem(OPENING_KEY));
    return isNaN(raw) ? 0 : raw;
  }

  function setOpeningBalance(val) {
    localStorage.setItem(OPENING_KEY, String(val));
    localStorage.setItem(OPENING_SET_KEY, "1");
    if (window.__SAYYAD_CLOUD_SYNC__) window.__SAYYAD_CLOUD_SYNC__();
  }

  function loadTransactions() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      vfTransactions = raw ? JSON.parse(raw) : [];
      if (!Array.isArray(vfTransactions)) vfTransactions = [];
    } catch (e) {
      vfTransactions = [];
    }
    return vfTransactions;
  }

  function saveTransactions() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(vfTransactions));
    } catch (e) {}
    if (window.__SAYYAD_CLOUD_SYNC__) window.__SAYYAD_CLOUD_SYNC__();
  }

  function computeTotals() {
    const opening = getOpeningBalance();
    let totalIn = 0;
    let totalOut = 0;
    for (const tx of vfTransactions) {
      const amt = parseFloat(tx.amount) || 0;
      if (tx.type === "receive") totalIn += amt;
      else totalOut += amt;
    }
    const debt = Math.round((opening + totalIn - totalOut) * 100) / 100;
    return {
      opening: Math.round(opening * 100) / 100,
      totalIn: Math.round(totalIn * 100) / 100,
      totalOut: Math.round(totalOut * 100) / 100,
      debt
    };
  }

  async function syncTxToDedicatedSheet(tx) {
    const url = getSheetUrl();
    if (!url) return { ok: false, noUrl: true };
    if (tx.synced || syncingIds.has(tx.id)) return { ok: true };
    syncingIds.add(tx.id);
    try {
      const resp = await fetch(url, {
        method: "POST",
        redirect: "follow",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify(tx)
      });
      if (!resp.ok) return { ok: false };
      let data = null;
      try { data = await resp.json(); } catch (_) {}
      if (!data || data.ok !== true) return { ok: false };

      tx.synced = true;
      const found = vfTransactions.find((t) => t.id === tx.id);
      if (found) found.synced = true;
      saveTransactions();
      return { ok: true };
    } catch (e) {
      return { ok: false };
    } finally {
      syncingIds.delete(tx.id);
    }
  }

  async function deleteTxFromSheet(tx) {
    const url = getSheetUrl();
    if (!url || !tx || !tx.id) return false;
    try {
      const resp = await fetch(url, {
        method: "POST",
        redirect: "follow",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify({
          action: "delete",
          id: tx.id,
          deviceName: tx.deviceName || window.__SAYYAD_BRIDGE__?.getDeviceName() || ""
        })
      });
      if (!resp.ok) return false;
      const data = await resp.json().catch(() => null);
      return !!(data && data.ok);
    } catch (e) {
      return false;
    }
  }

  async function retryUnsyncedVfCash() {
    const url = getSheetUrl();
    if (!url) return;
    let changed = false;
    for (const tx of vfTransactions) {
      if (!tx.synced) {
        const res = await syncTxToDedicatedSheet(tx);
        if (res.ok) changed = true;
      }
    }
    if (changed) renderVfCashScreen();
  }

  function fmtNum(n) {
    return Number(n || 0).toLocaleString("en-US", { maximumFractionDigits: 2 });
  }

  function injectStyles() {
    if (document.getElementById("vfCashStyles")) return;
    const style = document.createElement("style");
    style.id = "vfCashStyles";
    style.textContent = `
      .vf-hero {
        background: linear-gradient(135deg, #b91c1c, #dc2626);
        color: #fff; border-radius: 16px; padding: 18px 16px;
        text-align: center; margin-bottom: 14px;
        box-shadow: 0 8px 24px rgba(220, 38, 38, 0.28);
      }
      .vf-hero-lbl { font-size: 13px; opacity: 0.9; font-weight: 700; }
      .vf-hero-val { font-size: 34px; font-weight: 900; margin: 4px 0 10px; direction: ltr; }
      .vf-mini-row { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; }
      .vf-mini-box {
        background: rgba(255,255,255,0.14); border-radius: 10px; padding: 7px 5px;
        font-size: 11px;
      }
      .vf-mini-box strong { display: block; font-size: 15px; margin-top: 2px; direction: ltr; }
      .vf-draft-row {
        border: 1px solid var(--line, #cbd5e1); border-radius: 12px;
        padding: 10px; margin-bottom: 10px; background: var(--surface-alt, rgba(0,0,0,0.02));
      }
      .vf-draft-head {
        display: flex; justify-content: space-between; align-items: center; gap: 6px; margin-bottom: 8px;
      }
      .vf-type-pills { display: flex; gap: 6px; flex: 1; }
      .vf-pill {
        flex: 1; padding: 7px 8px; border-radius: 9px; border: 1.5px solid var(--line, #cbd5e1);
        background: var(--surface, #fff); color: var(--ink, #111);
        font-weight: 800; font-size: 13px; cursor: pointer;
      }
      .vf-pill.active-receive { border-color: #16a34a; background: rgba(22,163,74,0.15); color: #16a34a; }
      .vf-pill.active-send { border-color: #dc2626; background: rgba(220,38,38,0.15); color: #dc2626; }
      .vf-inputs-grid { display: grid; grid-template-columns: 120px 1fr; gap: 8px; }
      @media (max-width: 480px) { .vf-inputs-grid { grid-template-columns: 1fr; } }
      .vf-inputs-grid input, .vf-field input {
        width: 100%; padding: 10px 11px; border-radius: 9px;
        border: 1px solid var(--line, #cbd5e1); background: var(--surface, #fff);
        color: var(--ink, #111); font-size: 14px; font-family: inherit;
      }
      .vf-field { margin-bottom: 10px; }
      .vf-field label { display: block; font-size: 13px; font-weight: 700; margin-bottom: 5px; }
      .vf-tx-item {
        display: flex; justify-content: space-between; align-items: center; gap: 10px;
        padding: 11px 12px; border-radius: 12px;
        border: 1px solid var(--line-subtle, #e2e8f0);
        background: var(--surface, #fff); margin-bottom: 8px;
      }
      .vf-tx-badge {
        display: inline-block; padding: 2px 8px; border-radius: 999px;
        font-size: 11px; font-weight: 800;
      }
      .vf-tx-badge.receive { background: rgba(22,163,74,0.16); color: #16a34a; }
      .vf-tx-badge.send { background: rgba(220,38,38,0.16); color: #dc2626; }
      .vf-tx-amt { font-size: 16px; font-weight: 900; direction: ltr; }
      .vf-tx-amt.receive { color: #16a34a; }
      .vf-tx-amt.send { color: #dc2626; }
      .vf-save-btn {
        width: 100%; padding: 13px 18px; border-radius: 12px; border: none;
        background: linear-gradient(135deg, #0E6B5C, #148A77); color: #fff;
        font-size: 15px; font-weight: 800; font-family: inherit; cursor: pointer;
        box-shadow: 0 4px 12px rgba(14, 107, 92, 0.25); transition: transform 0.1s, filter 0.15s;
      }
      .vf-save-btn:hover { filter: brightness(1.06); }
      .vf-save-btn:active { transform: scale(0.99); }
    `;
    document.head.appendChild(style);
  }

  function updateBatchPreview() {
    const el = document.getElementById("vfBatchPreview");
    if (!el) return;
    let net = 0;
    let validCount = 0;
    for (const r of draftRows) {
      const a = parseFloat(r.amount);
      if (!isNaN(a) && a > 0) {
        net += r.type === "receive" ? a : -a;
        validCount++;
      }
    }
    if (!validCount) {
      el.textContent = `${draftRows.length} بند`;
      return;
    }
    const sign = net >= 0 ? "+" : "";
    el.textContent = `${validCount} بند · الصافي: ${sign}${fmtNum(net)} ج.م`;
  }

  function refreshCustomerDatalist() {
    let dl = document.getElementById("vfCustomerDatalist");
    if (!dl) {
      dl = document.createElement("datalist");
      dl.id = "vfCustomerDatalist";
      document.body.appendChild(dl);
    }
    const names = window.__SAYYAD_CUSTOMERS__ ? window.__SAYYAD_CUSTOMERS__.getAllNames() : [];
    dl.innerHTML = names.map((n) => `<option value="${escHtml(n)}"></option>`).join("");
  }

  function renderDraftRows() {
    const wrap = document.getElementById("vfDraftRows");
    if (!wrap) return;
    refreshCustomerDatalist();
    wrap.innerHTML = draftRows.map((row, idx) => `
      <div class="vf-draft-row" data-rid="${row.id}">
        <div class="vf-draft-head">
          <span style="font-size:12px;font-weight:800;opacity:0.7;">بند #${idx + 1}</span>
          <div class="vf-type-pills">
            <button type="button" class="vf-pill ${row.type === "receive" ? "active-receive" : ""}" data-act="receive">📥 استلام (+)</button>
            <button type="button" class="vf-pill ${row.type === "send" ? "active-send" : ""}" data-act="send">📤 إرسال (-)</button>
          </div>
          ${draftRows.length > 1 ? `<button type="button" class="icon-btn" data-act="remove" title="حذف البند" style="padding:4px 8px;font-size:12px;color:#dc2626;">✕</button>` : ""}
        </div>
        <div class="vf-inputs-grid">
          <input type="number" step="any" min="0.01" data-field="amount" placeholder="المبلغ *" value="${row.amount}" />
          <input type="text" data-field="note" placeholder="البيان (إجباري) *" value="${String(row.note || "").replace(/"/g, "&quot;")}" />
        </div>
        ${row.type === "receive" ? `
        <div style="margin-top:6px;">
          <input type="text" list="vfCustomerDatalist" data-field="customer" placeholder="👤 العميل (اختياري — استلام فقط يُخصم من المديونية)" value="${escHtml(row.customer || "")}" style="width:100%;padding:8px 10px;border:1px solid var(--line,#cbd5e1);border-radius:8px;font-size:12.5px;background:var(--input-bg,#fff);color:var(--ink,#0f172a);box-sizing:border-box;" />
        </div>` : ""}
      </div>
    `).join("");

    wrap.querySelectorAll(".vf-draft-row").forEach((box) => {
      const rid = parseInt(box.dataset.rid, 10);
      const row = draftRows.find((r) => r.id === rid);
      if (!row) return;

      box.querySelectorAll("button[data-act]").forEach((btn) => {
        btn.onclick = () => {
          const act = btn.dataset.act;
          if (act === "remove") {
            draftRows = draftRows.filter((r) => r.id !== rid);
            renderDraftRows();
          } else {
            row.type = act;
            if (act === "send") row.customer = "";
            renderDraftRows();
          }
        };
      });

      const amtEl = box.querySelector('input[data-field="amount"]');
      const noteEl = box.querySelector('input[data-field="note"]');
      const custEl = box.querySelector('input[data-field="customer"]');
      amtEl.oninput = () => { row.amount = amtEl.value; updateBatchPreview(); };
      noteEl.oninput = () => { row.note = noteEl.value; };
      if (custEl) custEl.oninput = () => { row.customer = custEl.value; };
    });

    updateBatchPreview();
  }

  function renderVfCashScreen() {
    loadTransactions();
    const { opening, totalIn, totalOut, debt } = computeTotals();

    const debtEl = document.getElementById("vfDebtVal");
    const openEl = document.getElementById("vfOpeningVal");
    const inEl = document.getElementById("vfTotalInVal");
    const outEl = document.getElementById("vfTotalOutVal");
    if (debtEl) debtEl.textContent = fmtNum(debt) + " ج.م";
    if (openEl) openEl.textContent = fmtNum(opening);
    if (inEl) inEl.textContent = "+ " + fmtNum(totalIn);
    if (outEl) outEl.textContent = "- " + fmtNum(totalOut);

    const openCard = document.getElementById("vfOpeningSetupCard");
    const entryCard = document.getElementById("vfEntryCard");
    if (!isOpeningSet()) {
      if (openCard) openCard.style.display = "block";
      if (entryCard) entryCard.style.display = "none";
    } else {
      if (openCard) openCard.style.display = "none";
      if (entryCard) entryCard.style.display = "block";
    }

    const sheetStatus = document.getElementById("vfSheetStatus");
    if (sheetStatus) {
      const url = getSheetUrl();
      sheetStatus.textContent = url ? "🟢 مربوط بجوجل شيت فودافون كاش" : "⚪ لم يتم ربط شيت فودافون كاش بعد";
    }

    renderDraftRows();

    const listEl = document.getElementById("vfTxList");
    if (!listEl) return;
    if (!vfTransactions.length) {
      listEl.innerHTML = `<div style="text-align:center;opacity:0.7;padding:18px;font-size:13px;">لا توجد حركات فودافون كاش مسجلة حتى الآن</div>`;
      return;
    }

    listEl.innerHTML = vfTransactions.map((tx) => {
      const isRec = tx.type === "receive";
      return `
        <div class="vf-tx-item">
          <div style="flex:1;min-width:0;">
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:4px;">
              <span class="vf-tx-badge ${isRec ? "receive" : "send"}">${isRec ? "📥 استلام" : "📤 إرسال"}</span>
              ${tx.customer ? `<span style="font-size:11px;background:#ecfdf5;color:#065f46;border:1px solid #a7f3d0;padding:1px 7px;border-radius:999px;font-weight:800;">👤 ${escHtml(tx.customer)}</span>` : ""}
              <strong style="font-size:14px;">${escHtml(tx.note)}</strong>
            </div>
            <div style="font-size:11px;opacity:0.72;">
              ${escHtml(tx.dateStr)} · ${escHtml(tx.timeStr)} · ${tx.synced ? "✅ مرحّل للشيت" : "⏳ لم يُرحّل بعد"}
            </div>
          </div>
          <div style="text-align:left;display:flex;align-items:center;gap:8px;">
            <div class="vf-tx-amt ${isRec ? "receive" : "send"}">${isRec ? "+" : "-"}${fmtNum(tx.amount)}</div>
            ${(tx.sourceInvoiceId || tx.sourcePaymentId)
              ? `<span title="حركة مرتبطة تلقائياً بفاتورة أو سداد — تُحذف تلقائياً عند حذف الفاتورة" style="font-size:10.5px;background:var(--surface-subtle,#f1f5f9);color:var(--ink-soft,#64748b);border:1px solid var(--line,#cbd5e1);padding:2px 6px;border-radius:6px;font-weight:700;">🔗 تلقائي</span>`
              : `<button type="button" class="icon-btn vf-del-btn" data-id="${escHtml(tx.id)}" title="حذف الحركة" style="padding:4px 8px;font-size:12px;">🗑️</button>`}
          </div>
        </div>
      `;
    }).join("");

    listEl.querySelectorAll(".vf-del-btn").forEach((btn) => {
      btn.onclick = async () => {
        if (!confirm("هل تريد حذف هذه الحركة من المحفظة ومن شيت جوجل؟")) return;
        const targetTx = vfTransactions.find((t) => t.id === btn.dataset.id);
        if (targetTx && (targetTx.sourceInvoiceId || targetTx.sourcePaymentId)) {
          window.__SAYYAD_BRIDGE__?.showToast("🔒 هذه الحركة مرتبطة بفاتورة/سداد — احذف الفاتورة الأصلية لحذفها");
          return;
        }
        vfTransactions = vfTransactions.filter((t) => t.id !== btn.dataset.id);
        saveTransactions();
        renderVfCashScreen();
        if (window.__SAYYAD_CUSTOMERS__) window.__SAYYAD_CUSTOMERS__.refreshUI();
        if (targetTx && targetTx.synced) {
          const ok = await deleteTxFromSheet(targetTx);
          window.__SAYYAD_BRIDGE__?.showToast(ok ? "تم حذف الحركة من المحفظة والشيت ✅" : "تم الحذف محلياً (تعذّر الحذف من الشيت)");
        }
      };
    });
  }

  function exportVfCashExcel() {
    if (typeof window.XLSX === "undefined") return;
    loadTransactions();
    const { opening, debt } = computeTotals();
    const rows = [
      ["التاريخ", "الوقت", "النوع", "المبلغ", "البيان", "المندوب"],
      ["", "", "الرصيد الافتتاحي", opening, "رصيد بداية المحفظة", window.__SAYYAD_BRIDGE__?.getDeviceName() || ""]
    ];
    for (const tx of vfTransactions) {
      rows.push([
        tx.dateStr,
        tx.timeStr,
        tx.type === "receive" ? "استلام (+)" : "إرسال (-)",
        tx.type === "receive" ? tx.amount : -tx.amount,
        tx.note,
        tx.deviceName || ""
      ]);
    }
    rows.push(["", "", "المديونية الحالية", debt, "", ""]);
    const wb = window.XLSX.utils.book_new();
    const ws = window.XLSX.utils.aoa_to_sheet(rows);
    window.XLSX.utils.book_append_sheet(wb, ws, "فودافون كاش");
    window.XLSX.writeFile(wb, "محفظة_فودافون_كاش.xlsx");
  }

  function initVfCash() {
    injectStyles();
    loadTransactions();

    const navBtn = document.getElementById("navVfCashBtn");
    if (navBtn) {
      navBtn.addEventListener("click", () => {
        if (typeof window.showScreen === "function") window.showScreen("vfcash");
        renderVfCashScreen();
        retryUnsyncedVfCash();
      });
    }

    const backBtn = document.getElementById("backFromVfCashBtn");
    if (backBtn) {
      backBtn.addEventListener("click", () => {
        if (typeof window.showScreen === "function") window.showScreen("new");
      });
    }

    // First-time opening balance save
    const saveOpenBtn = document.getElementById("vfSaveOpeningBtn");
    if (saveOpenBtn) {
      saveOpenBtn.onclick = () => {
        const inp = document.getElementById("vfOpeningInput");
        const err = document.getElementById("vfOpeningErr");
        if (inp.value.trim() === "" || isNaN(parseFloat(inp.value))) {
          err.textContent = "⚠️ أدخل رقم الرصيد الحالي (أو 0)";
          inp.focus();
          return;
        }
        err.textContent = "";
        setOpeningBalance(parseFloat(inp.value));
        renderVfCashScreen();
        window.__SAYYAD_BRIDGE__?.showToast("تم حفظ الرصيد الافتتاحي للمحفظة ✅");
      };
    }

    // Add another row (+ إضافة بند)
    const addRowBtn = document.getElementById("vfAddRowBtn");
    if (addRowBtn) {
      addRowBtn.onclick = () => {
        const lastType = draftRows.length ? draftRows[draftRows.length - 1].type : "receive";
        draftRows.push({ id: draftSeq++, type: lastType, amount: "", note: "" });
        renderDraftRows();
      };
    }

    // Save & sync all rows in batch
    const saveBtn = document.getElementById("vfSaveTxBtn");
    if (saveBtn) {
      saveBtn.onclick = async () => {
        if (isSavingBatch) return;
        const errEl = document.getElementById("vfFormErr");
        // Validate every single row (both amount and note mandatory!)
        for (let i = 0; i < draftRows.length; i++) {
          const r = draftRows[i];
          const amt = parseFloat(r.amount);
          const note = (r.note || "").trim();
          if (!amt || isNaN(amt) || amt <= 0) {
            errEl.textContent = `⚠️ بند #${i + 1}: المبلغ إجباري ويجب أن يكون أكبر من 0`;
            return;
          }
          if (!note) {
            errEl.textContent = `⚠️ بند #${i + 1}: البيان إجباري`;
            return;
          }
        }
        errEl.textContent = "";
        isSavingBatch = true;
        saveBtn.disabled = true;
        try {

        const b = window.__SAYYAD_BRIDGE__;
        const now = new Date();
        const dateStr = now.toLocaleDateString("en-CA");
        const timeStr = now.toLocaleTimeString("ar-EG", { hour: "2-digit", minute: "2-digit" });
        let runningDebt = computeTotals().debt;
        const newTxs = [];

        for (let i = 0; i < draftRows.length; i++) {
          const r = draftRows[i];
          const amount = parseFloat(r.amount);
          const note = r.note.trim();
          runningDebt = Math.round((r.type === "receive" ? runningDebt + amount : runningDebt - amount) * 100) / 100;

          const tx = {
            id: "vfc_" + Date.now() + "_" + i + "_" + Math.random().toString(36).slice(2, 5),
            type: r.type,
            amount,
            note,
            customer: r.type === "receive" ? String(r.customer || "").trim() : "",
            balanceAfter: runningDebt,
            deviceName: b?.getDeviceName() || "",
            inventory: b?.getUserInventory() || "",
            dateStr,
            timeStr,
            createdAt: Date.now() + i,
            synced: false
          };
          newTxs.push(tx);
        }

        // Prepend newest first
        for (const tx of newTxs) {
          vfTransactions.unshift(tx);
        }
        saveTransactions();

        // Reset draft to 1 clean row
        draftRows = [{ id: draftSeq++, type: "receive", amount: "", note: "", customer: "" }];
        renderVfCashScreen();
        if (window.__SAYYAD_CUSTOMERS__) window.__SAYYAD_CUSTOMERS__.refreshUI();

        // Sync all rows to dedicated Vodafone Cash Google Sheet
        let syncedCount = 0;
        for (const tx of newTxs) {
          const res = await syncTxToDedicatedSheet(tx);
          if (res.ok) syncedCount++;
        }
        renderVfCashScreen();

        if (syncedCount === newTxs.length) {
          b?.showToast(`تم حفظ وترحيل ${newTxs.length} بند لشيت فودافون كاش ✅`);
        } else {
          b?.showToast(`تم حفظ ${newTxs.length} بند محلياً (ترحّل ${syncedCount}) ✅`);
        }
        } finally {
          isSavingBatch = false;
          saveBtn.disabled = false;
        }
      };
    }

    const expBtn = document.getElementById("vfExportExcelBtn");
    if (expBtn) expBtn.onclick = exportVfCashExcel;

    window.__SAYYAD_VFCASH__ = {
      getDebt: () => { loadTransactions(); return computeTotals().debt; },
      getOpening: () => getOpeningBalance(),
      getTransactions: () => { loadTransactions(); return vfTransactions; },
      recordAutoReceive: ({ amount, customer = "", note = "", sourceInvoiceId = "", sourcePaymentId = "" }) => {
        const amt = parseFloat(amount);
        if (!amt || isNaN(amt) || amt <= 0) return;
        loadTransactions();
        if (sourceInvoiceId && vfTransactions.some((t) => t.sourceInvoiceId === sourceInvoiceId)) return;
        if (sourcePaymentId && vfTransactions.some((t) => t.sourcePaymentId === sourcePaymentId)) return;
        const b = window.__SAYYAD_BRIDGE__;
        const now = new Date();
        const nextDebt = Math.round((computeTotals().debt + amt) * 100) / 100;
        const tx = {
          id: "vfc_auto_" + Date.now() + "_" + Math.random().toString(36).slice(2, 5),
          type: "receive",
          amount: amt,
          note: note || `استلام فودافون كاش${customer ? " - " + customer : ""}`,
          customer: String(customer || "").trim(),
          sourceInvoiceId: sourceInvoiceId || "",
          sourcePaymentId: sourcePaymentId || "",
          balanceAfter: nextDebt,
          deviceName: b?.getDeviceName() || "",
          inventory: b?.getUserInventory() || "",
          dateStr: now.toLocaleDateString("en-CA"),
          timeStr: now.toLocaleTimeString("ar-EG", { hour: "2-digit", minute: "2-digit" }),
          createdAt: Date.now(),
          synced: false
        };
        vfTransactions.unshift(tx);
        saveTransactions();
        renderVfCashScreen();
        syncTxToDedicatedSheet(tx).catch(() => {});
      },
      recordAutoSend: ({ amount, customer = "", note = "", sourceInvoiceId = "", sourcePaymentId = "" }) => {
        const amt = parseFloat(amount);
        if (!amt || isNaN(amt) || amt <= 0) return;
        loadTransactions();
        if (sourceInvoiceId && vfTransactions.some((t) => t.sourceInvoiceId === sourceInvoiceId && t.type === "send")) return;
        const b = window.__SAYYAD_BRIDGE__;
        const now = new Date();
        const nextDebt = Math.round((computeTotals().debt - amt) * 100) / 100;
        const tx = {
          id: "vfc_autosend_" + Date.now() + "_" + Math.random().toString(36).slice(2, 5),
          type: "send",
          amount: amt,
          note: note || `رد فودافون مرتجع${customer ? " - " + customer : ""}`,
          customer: "",
          sourceInvoiceId: sourceInvoiceId || "",
          sourcePaymentId: sourcePaymentId || "",
          balanceAfter: nextDebt,
          deviceName: b?.getDeviceName() || "",
          inventory: b?.getUserInventory() || "",
          dateStr: now.toLocaleDateString("en-CA"),
          timeStr: now.toLocaleTimeString("ar-EG", { hour: "2-digit", minute: "2-digit" }),
          createdAt: Date.now(),
          synced: false
        };
        vfTransactions.unshift(tx);
        saveTransactions();
        renderVfCashScreen();
        syncTxToDedicatedSheet(tx).catch(() => {});
      },
      removeBySource: ({ sourceInvoiceId = "", sourcePaymentId = "" }) => {
        loadTransactions();
        const removed = [];
        const kept = [];
        for (const t of vfTransactions) {
          const matchInv = sourceInvoiceId && t.sourceInvoiceId === sourceInvoiceId;
          const matchPay = sourcePaymentId && t.sourcePaymentId === sourcePaymentId;
          if (matchInv || matchPay) removed.push(t);
          else kept.push(t);
        }
        if (removed.length > 0) {
          vfTransactions = kept;
          saveTransactions();
          renderVfCashScreen();
          // Also remove deleted auto-posted entries from dedicated Vodafone Cash Google Sheet
          for (const tx of removed) {
            if (tx && tx.synced) {
              deleteTxFromDedicatedSheet(tx).catch(() => {});
            }
          }
        }
      }
    };

    // Auto-retry unsynced Vodafone Cash entries when online / app opens / returns to tab
    window.addEventListener("online", () => retryUnsyncedVfCash());
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible" && navigator.onLine) retryUnsyncedVfCash();
    });
    setTimeout(() => {
      if (navigator.onLine) retryUnsyncedVfCash();
    }, 5000);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initVfCash);
  } else {
    initVfCash();
  }
})();
