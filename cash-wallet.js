// Cash Wallet Module (خزينة النقدي)
// Features: First-time opening balance, multi-row batch entry (+ إضافة بند),
// mandatory amount + note per row, live balance/debt tracking, Excel export & dedicated Google Sheet sync.
(function () {
  const STORAGE_KEY = "cashwallet:transactions";
  const OPENING_KEY = "cashwallet:opening_balance";
  const OPENING_SET_KEY = "cashwallet:opening_set";
  const DEFAULT_CASH_SHEET_URL = "";

  let cwTransactions = [];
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
    return DEFAULT_CASH_SHEET_URL;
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
      cwTransactions = raw ? JSON.parse(raw) : [];
      if (!Array.isArray(cwTransactions)) cwTransactions = [];
    } catch (e) {
      cwTransactions = [];
    }
    return cwTransactions;
  }

  function saveTransactions() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(cwTransactions));
    } catch (e) {}
    if (window.__SAYYAD_CLOUD_SYNC__) window.__SAYYAD_CLOUD_SYNC__();
  }

  function computeTotals() {
    const opening = getOpeningBalance();
    let totalIn = 0;
    let totalOut = 0;
    for (const tx of cwTransactions) {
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
      const found = cwTransactions.find((t) => t.id === tx.id);
      if (found) found.synced = true;
      saveTransactions();
      return { ok: true };
    } catch (e) {
      return { ok: false };
    } finally {
      syncingIds.delete(tx.id);
    }
  }

  async function retryUnsyncedCash() {
    const url = getSheetUrl();
    if (!url) return;
    let changed = false;
    for (const tx of cwTransactions) {
      if (!tx.synced) {
        const res = await syncTxToDedicatedSheet(tx);
        if (res.ok) changed = true;
      }
    }
    if (changed) renderCashWalletScreen();
  }

  function fmtNum(n) {
    return Number(n || 0).toLocaleString("en-US", { maximumFractionDigits: 2 });
  }

  function injectStyles() {
    if (document.getElementById("cashWalletStyles")) return;
    const style = document.createElement("style");
    style.id = "cashWalletStyles";
    style.textContent = `
      .cw-hero {
        background: linear-gradient(135deg, #065f46, #16a34a);
        color: #fff; border-radius: 16px; padding: 18px 16px;
        text-align: center; margin-bottom: 14px;
        box-shadow: 0 8px 24px rgba(22, 163, 74, 0.28);
      }
      .cw-hero-lbl { font-size: 13px; opacity: 0.9; font-weight: 700; }
      .cw-hero-val { font-size: 34px; font-weight: 900; margin: 4px 0 10px; direction: ltr; }
      .cw-mini-row { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; }
      .cw-mini-box {
        background: rgba(255,255,255,0.14); border-radius: 10px; padding: 7px 5px;
        font-size: 11px;
      }
      .cw-mini-box strong { display: block; font-size: 15px; margin-top: 2px; direction: ltr; }
      .cw-draft-row {
        border: 1px solid var(--line, #cbd5e1); border-radius: 12px;
        padding: 10px; margin-bottom: 10px; background: var(--surface-alt, rgba(0,0,0,0.02));
      }
      .cw-draft-head {
        display: flex; justify-content: space-between; align-items: center; gap: 6px; margin-bottom: 8px;
      }
      .cw-type-pills { display: flex; gap: 6px; flex: 1; }
      .cw-pill {
        flex: 1; padding: 7px 8px; border-radius: 9px; border: 1.5px solid var(--line, #cbd5e1);
        background: var(--surface, #fff); color: var(--ink, #111);
        font-weight: 800; font-size: 13px; cursor: pointer;
      }
      .cw-pill.active-receive { border-color: #16a34a; background: rgba(22,163,74,0.15); color: #16a34a; }
      .cw-pill.active-send { border-color: #dc2626; background: rgba(220,38,38,0.15); color: #dc2626; }
      .cw-inputs-grid { display: grid; grid-template-columns: 120px 1fr; gap: 8px; }
      @media (max-width: 480px) { .cw-inputs-grid { grid-template-columns: 1fr; } }
      .cw-inputs-grid input, .cw-field input {
        width: 100%; padding: 10px 11px; border-radius: 9px;
        border: 1px solid var(--line, #cbd5e1); background: var(--surface, #fff);
        color: var(--ink, #111); font-size: 14px; font-family: inherit;
      }
      .cw-field { margin-bottom: 10px; }
      .cw-field label { display: block; font-size: 13px; font-weight: 700; margin-bottom: 5px; }
      .cw-tx-item {
        display: flex; justify-content: space-between; align-items: center; gap: 10px;
        padding: 11px 12px; border-radius: 12px;
        border: 1px solid var(--line-subtle, #e2e8f0);
        background: var(--surface, #fff); margin-bottom: 8px;
      }
      .cw-tx-badge {
        display: inline-block; padding: 2px 8px; border-radius: 999px;
        font-size: 11px; font-weight: 800;
      }
      .cw-tx-badge.receive { background: rgba(22,163,74,0.16); color: #16a34a; }
      .cw-tx-badge.send { background: rgba(220,38,38,0.16); color: #dc2626; }
      .cw-tx-amt { font-size: 16px; font-weight: 900; direction: ltr; }
      .cw-tx-amt.receive { color: #16a34a; }
      .cw-tx-amt.send { color: #dc2626; }
      .cw-save-btn {
        width: 100%; padding: 13px 18px; border-radius: 12px; border: none;
        background: linear-gradient(135deg, #065f46, #16a34a); color: #fff;
        font-size: 15px; font-weight: 800; font-family: inherit; cursor: pointer;
        box-shadow: 0 4px 12px rgba(22, 163, 74, 0.25); transition: transform 0.1s, filter 0.15s;
      }
      .cw-save-btn:hover { filter: brightness(1.06); }
      .cw-save-btn:active { transform: scale(0.99); }
    `;
    document.head.appendChild(style);
  }

  function updateBatchPreview() {
    const el = document.getElementById("cwBatchPreview");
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
    let dl = document.getElementById("cwCustomerDatalist");
    if (!dl) {
      dl = document.createElement("datalist");
      dl.id = "cwCustomerDatalist";
      document.body.appendChild(dl);
    }
    const names = window.__SAYYAD_CUSTOMERS__ ? window.__SAYYAD_CUSTOMERS__.getAllNames() : [];
    dl.innerHTML = names.map((n) => `<option value="${escHtml(n)}"></option>`).join("");
  }

  function renderDraftRows() {
    const wrap = document.getElementById("cwDraftRows");
    if (!wrap) return;
    refreshCustomerDatalist();
    wrap.innerHTML = draftRows.map((row, idx) => `
      <div class="cw-draft-row" data-rid="${row.id}">
        <div class="cw-draft-head">
          <span style="font-size:12px;font-weight:800;opacity:0.7;">بند #${idx + 1}</span>
          <div class="cw-type-pills">
            <button type="button" class="cw-pill ${row.type === "receive" ? "active-receive" : ""}" data-act="receive">📥 استلام (+)</button>
            <button type="button" class="cw-pill ${row.type === "send" ? "active-send" : ""}" data-act="send">📤 تسليم (-)</button>
          </div>
          ${draftRows.length > 1 ? `<button type="button" class="icon-btn" data-act="remove" title="حذف البند" style="padding:4px 8px;font-size:12px;color:#dc2626;">✕</button>` : ""}
        </div>
        <div class="cw-inputs-grid">
          <input type="number" step="any" min="0.01" data-field="amount" placeholder="المبلغ *" value="${row.amount}" />
          <input type="text" data-field="note" placeholder="البيان (إجباري) *" value="${String(row.note || "").replace(/"/g, "&quot;")}" />
        </div>
        ${row.type === "receive" ? `
        <div style="margin-top:6px;">
          <input type="text" list="cwCustomerDatalist" data-field="customer" placeholder="👤 العميل (اختياري — يُخصم من مديونيته)" value="${escHtml(row.customer || "")}" style="width:100%;padding:8px 10px;border:1px solid var(--line,#cbd5e1);border-radius:8px;font-size:12.5px;background:var(--input-bg,#fff);color:var(--ink,#0f172a);box-sizing:border-box;" />
        </div>` : ""}
      </div>
    `).join("");

    wrap.querySelectorAll(".cw-draft-row").forEach((box) => {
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

  function renderCashWalletScreen() {
    loadTransactions();
    const { opening, totalIn, totalOut, debt } = computeTotals();

    const debtEl = document.getElementById("cwDebtVal");
    const openEl = document.getElementById("cwOpeningVal");
    const inEl = document.getElementById("cwTotalInVal");
    const outEl = document.getElementById("cwTotalOutVal");
    if (debtEl) debtEl.textContent = fmtNum(debt) + " ج.م";
    if (openEl) openEl.textContent = fmtNum(opening);
    if (inEl) inEl.textContent = "+ " + fmtNum(totalIn);
    if (outEl) outEl.textContent = "- " + fmtNum(totalOut);

    const openCard = document.getElementById("cwOpeningSetupCard");
    const entryCard = document.getElementById("cwEntryCard");
    if (!isOpeningSet()) {
      if (openCard) openCard.style.display = "block";
      if (entryCard) entryCard.style.display = "none";
    } else {
      if (openCard) openCard.style.display = "none";
      if (entryCard) entryCard.style.display = "block";
    }

    const sheetStatus = document.getElementById("cwSheetStatus");
    if (sheetStatus) {
      const url = getSheetUrl();
      sheetStatus.textContent = url ? "🟢 مربوط بجوجل شيت النقدي" : "☁️ محفوظ على السحابة (بدون شيت جوجل حالياً)";
    }

    renderDraftRows();

    const listEl = document.getElementById("cwTxList");
    if (!listEl) return;
    if (!cwTransactions.length) {
      listEl.innerHTML = `<div style="text-align:center;opacity:0.7;padding:18px;font-size:13px;">لا توجد حركات نقدي مسجلة حتى الآن</div>`;
      return;
    }

    const hasSheet = !!getSheetUrl();
    listEl.innerHTML = cwTransactions.map((tx) => {
      const isRec = tx.type === "receive";
      const syncTxt = hasSheet ? (tx.synced ? " · ✅ مرحّل للشيت" : " · ⏳ لم يُرحّل بعد") : "";
      return `
        <div class="cw-tx-item">
          <div style="flex:1;min-width:0;">
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:4px;">
              <span class="cw-tx-badge ${isRec ? "receive" : "send"}">${isRec ? "📥 استلام" : "📤 تسليم"}</span>
              ${tx.customer ? `<span style="font-size:11px;background:#ecfdf5;color:#065f46;border:1px solid #a7f3d0;padding:1px 7px;border-radius:999px;font-weight:800;">👤 ${escHtml(tx.customer)}</span>` : ""}
              <strong style="font-size:14px;">${escHtml(tx.note)}</strong>
            </div>
            <div style="font-size:11px;opacity:0.72;">
              ${escHtml(tx.dateStr)} · ${escHtml(tx.timeStr)}${syncTxt}
            </div>
          </div>
          <div style="text-align:left;display:flex;align-items:center;gap:8px;">
            <div class="cw-tx-amt ${isRec ? "receive" : "send"}">${isRec ? "+" : "-"}${fmtNum(tx.amount)}</div>
            ${(tx.sourceInvoiceId || tx.sourcePaymentId)
              ? `<span title="حركة مرتبطة تلقائياً بفاتورة أو سداد — تُحذف تلقائياً عند حذف الفاتورة" style="font-size:10.5px;background:var(--surface-subtle,#f1f5f9);color:var(--ink-soft,#64748b);border:1px solid var(--line,#cbd5e1);padding:2px 6px;border-radius:6px;font-weight:700;">🔗 تلقائي</span>`
              : `<button type="button" class="icon-btn cw-del-btn" data-id="${escHtml(tx.id)}" title="حذف الحركة" style="padding:4px 8px;font-size:12px;">🗑️</button>`}
          </div>
        </div>
      `;
    }).join("");

    listEl.querySelectorAll(".cw-del-btn").forEach((btn) => {
      btn.onclick = () => {
        const targetTx = cwTransactions.find((t) => t.id === btn.dataset.id);
        if (targetTx && (targetTx.sourceInvoiceId || targetTx.sourcePaymentId)) {
          window.__SAYYAD_BRIDGE__?.showToast("🔒 هذه الحركة مرتبطة بفاتورة/سداد — احذف الفاتورة الأصلية لحذفها");
          return;
        }
        if (!confirm("هل تريد حذف هذه الحركة من خزينة النقدي؟")) return;
        cwTransactions = cwTransactions.filter((t) => t.id !== btn.dataset.id);
        saveTransactions();
        renderCashWalletScreen();
        if (window.__SAYYAD_CUSTOMERS__) window.__SAYYAD_CUSTOMERS__.refreshUI();
        window.__SAYYAD_BRIDGE__?.showToast("تم حذف الحركة ✅");
      };
    });
  }

  function exportCashWalletExcel() {
    if (typeof window.XLSX === "undefined") return;
    loadTransactions();
    const { opening, debt } = computeTotals();
    const rows = [
      ["التاريخ", "الوقت", "النوع", "المبلغ", "البيان", "المندوب"],
      ["", "", "الرصيد الافتتاحي", opening, "رصيد بداية الخزينة النقدية", window.__SAYYAD_BRIDGE__?.getDeviceName() || ""]
    ];
    for (const tx of cwTransactions) {
      rows.push([
        tx.dateStr,
        tx.timeStr,
        tx.type === "receive" ? "استلام (+)" : "تسليم (-)",
        tx.type === "receive" ? tx.amount : -tx.amount,
        tx.note,
        tx.deviceName || ""
      ]);
    }
    rows.push(["", "", "المديونية الحالية", debt, "", ""]);
    const wb = window.XLSX.utils.book_new();
    const ws = window.XLSX.utils.aoa_to_sheet(rows);
    window.XLSX.utils.book_append_sheet(wb, ws, "خزينة النقدي");
    window.XLSX.writeFile(wb, "خزينة_النقدي.xlsx");
  }

  function initCashWallet() {
    injectStyles();
    loadTransactions();

    const navBtn = document.getElementById("navCashWalletBtn");
    if (navBtn) {
      navBtn.addEventListener("click", () => {
        if (typeof window.showScreen === "function") window.showScreen("cashwallet");
        renderCashWalletScreen();
        retryUnsyncedCash();
      });
    }

    const backBtn = document.getElementById("backFromCashWalletBtn");
    if (backBtn) {
      backBtn.addEventListener("click", () => {
        if (typeof window.showScreen === "function") window.showScreen("new");
      });
    }

    // First-time opening balance save
    const saveOpenBtn = document.getElementById("cwSaveOpeningBtn");
    if (saveOpenBtn) {
      saveOpenBtn.onclick = () => {
        const inp = document.getElementById("cwOpeningInput");
        const err = document.getElementById("cwOpeningErr");
        if (inp.value.trim() === "" || isNaN(parseFloat(inp.value))) {
          err.textContent = "⚠️ أدخل رقم الرصيد الحالي (أو 0)";
          inp.focus();
          return;
        }
        err.textContent = "";
        setOpeningBalance(parseFloat(inp.value));
        renderCashWalletScreen();
        window.__SAYYAD_BRIDGE__?.showToast("تم حفظ الرصيد الافتتاحي لخزينة النقدي ✅");
      };
    }

    // Add another row (+ إضافة بند)
    const addRowBtn = document.getElementById("cwAddRowBtn");
    if (addRowBtn) {
      addRowBtn.onclick = () => {
        const lastType = draftRows.length ? draftRows[draftRows.length - 1].type : "receive";
        draftRows.push({ id: draftSeq++, type: lastType, amount: "", note: "" });
        renderDraftRows();
      };
    }

    // Save & sync all rows in batch
    const saveBtn = document.getElementById("cwSaveTxBtn");
    if (saveBtn) {
      saveBtn.onclick = async () => {
        if (isSavingBatch) return;
        const errEl = document.getElementById("cwFormErr");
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
              id: "cw_" + Date.now() + "_" + i + "_" + Math.random().toString(36).slice(2, 5),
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

          for (const tx of newTxs) {
            cwTransactions.unshift(tx);
          }
          saveTransactions();

          draftRows = [{ id: draftSeq++, type: "receive", amount: "", note: "", customer: "" }];
          renderCashWalletScreen();
          if (window.__SAYYAD_CUSTOMERS__) window.__SAYYAD_CUSTOMERS__.refreshUI();

          const url = getSheetUrl();
          if (url) {
            let syncedCount = 0;
            for (const tx of newTxs) {
              const res = await syncTxToDedicatedSheet(tx);
              if (res.ok) syncedCount++;
            }
            renderCashWalletScreen();
            if (syncedCount === newTxs.length) {
              b?.showToast(`تم حفظ وترحيل ${newTxs.length} بند لشيت النقدي ✅`);
            } else {
              b?.showToast(`تم حفظ ${newTxs.length} بند محلياً (ترحّل ${syncedCount}) ✅`);
            }
          } else {
            b?.showToast(`تم حفظ ${newTxs.length} بند في خزينة النقدي ✅`);
          }
        } finally {
          isSavingBatch = false;
          saveBtn.disabled = false;
        }
      };
    }

    const expBtn = document.getElementById("cwExportExcelBtn");
    if (expBtn) expBtn.onclick = exportCashWalletExcel;

    window.__SAYYAD_CASH__ = {
      getDebt: () => { loadTransactions(); return computeTotals().debt; },
      getOpening: () => getOpeningBalance(),
      getTransactions: () => { loadTransactions(); return cwTransactions; },
      recordAutoReceive: ({ amount, customer = "", note = "", sourceInvoiceId = "", sourcePaymentId = "" }) => {
        const amt = parseFloat(amount);
        if (!amt || isNaN(amt) || amt <= 0) return;
        loadTransactions();
        if (sourceInvoiceId && cwTransactions.some((t) => t.sourceInvoiceId === sourceInvoiceId)) return;
        if (sourcePaymentId && cwTransactions.some((t) => t.sourcePaymentId === sourcePaymentId)) return;
        const b = window.__SAYYAD_BRIDGE__;
        const now = new Date();
        const nextDebt = Math.round((computeTotals().debt + amt) * 100) / 100;
        const tx = {
          id: "cw_auto_" + Date.now() + "_" + Math.random().toString(36).slice(2, 5),
          type: "receive",
          amount: amt,
          note: note || `استلام نقدي${customer ? " - " + customer : ""}`,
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
        cwTransactions.unshift(tx);
        saveTransactions();
        renderCashWalletScreen();
        if (getSheetUrl()) syncTxToDedicatedSheet(tx).catch(() => {});
      },
      recordAutoSend: ({ amount, customer = "", note = "", sourceInvoiceId = "", sourcePaymentId = "" }) => {
        const amt = parseFloat(amount);
        if (!amt || isNaN(amt) || amt <= 0) return;
        loadTransactions();
        if (sourceInvoiceId && cwTransactions.some((t) => t.sourceInvoiceId === sourceInvoiceId && t.type === "send")) return;
        const b = window.__SAYYAD_BRIDGE__;
        const now = new Date();
        const nextDebt = Math.round((computeTotals().debt - amt) * 100) / 100;
        const tx = {
          id: "cw_autosend_" + Date.now() + "_" + Math.random().toString(36).slice(2, 5),
          type: "send",
          amount: amt,
          note: note || `رد نقدي مرتجع${customer ? " - " + customer : ""}`,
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
        cwTransactions.unshift(tx);
        saveTransactions();
        renderCashWalletScreen();
        if (getSheetUrl()) syncTxToDedicatedSheet(tx).catch(() => {});
      },
      removeBySource: ({ sourceInvoiceId = "", sourcePaymentId = "" }) => {
        loadTransactions();
        const before = cwTransactions.length;
        cwTransactions = cwTransactions.filter((t) => {
          if (sourceInvoiceId && t.sourceInvoiceId === sourceInvoiceId) return false;
          if (sourcePaymentId && t.sourcePaymentId === sourcePaymentId) return false;
          return true;
        });
        if (cwTransactions.length !== before) {
          saveTransactions();
          renderCashWalletScreen();
        }
      }
    };
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initCashWallet);
  } else {
    initCashWallet();
  }
})();

