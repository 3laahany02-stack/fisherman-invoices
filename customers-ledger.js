// Customers & Debts Accounting Module (العملاء والمديونيات وكشف الحساب)
// Double-entry rules:
// - Debit (مدين +): Opening debt + Sale invoices total
// - Credit (دائن -): Return invoices + Invoice payments (cash/vodafone/instapay)
//                    + Standalone Credit Payments + Cash Wallet RECEIVE (linked to customer)
//                    + Vodafone Cash RECEIVE ONLY (linked to customer; SEND never affects debt!)
// - Auto-posted wallet entries (sourceInvoiceId / sourcePaymentId) are skipped in ledger to avoid double-counting.
(function () {
  const CUSTOMERS_KEY = "customers:master";
  let masterCustomers = [];
  let currentFilter = "all"; // 'all' | 'debt' | 'clear'
  let searchQuery = "";
  let cachedLedgers = [];
  let ledgersDirty = true;

  function escHtml(str) {
    return String(str == null ? "" : str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function normAr(str) {
    if (!str) return "";
    return String(str)
      .replace(/[أإآ]/g, "ا")
      .replace(/ة/g, "ه")
      .replace(/ى/g, "ي")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
  }

  function fmtNum(n) {
    const v = Math.round((Number(n) || 0) * 100) / 100;
    return v.toLocaleString("en-US", { maximumFractionDigits: 2 });
  }

  function loadMasterCustomers() {
    try {
      const raw = localStorage.getItem(CUSTOMERS_KEY);
      masterCustomers = raw ? JSON.parse(raw) : [];
      if (!Array.isArray(masterCustomers)) masterCustomers = [];
    } catch (e) {
      masterCustomers = [];
    }
    return masterCustomers;
  }

  function saveMasterCustomers() {
    try {
      localStorage.setItem(CUSTOMERS_KEY, JSON.stringify(masterCustomers));
    } catch (e) {}
    ledgersDirty = true;
    if (isAdmin() && typeof window.__SAYYAD_SYNC_CUSTOMERS__ === "function") {
      window.__SAYYAD_SYNC_CUSTOMERS__(masterCustomers);
    }
    if (window.__SAYYAD_CLOUD_SYNC__) window.__SAYYAD_CLOUD_SYNC__();
  }

  function isAdmin() {
    return typeof window.__SAYYAD_IS_ADMIN__ === "function" && !!window.__SAYYAD_IS_ADMIN__();
  }

  function upsertMasterCustomer({ name, area, code, phone, openingDebt, silentSave = false, forceResetCutoff = false } = {}) {
    loadMasterCustomers();
    const cleanName = String(name || "").replace(/\s+/g, " ").trim();
    if (!cleanName) return null;
    const key = normAr(cleanName);
    const cleanCode = code !== undefined ? String(code || "").trim() : "";
    const admin = isAdmin();
    const hasExplicitDebt = openingDebt !== undefined && openingDebt !== null && String(openingDebt).trim() !== "";
    const parsedDebt = hasExplicitDebt ? parseFloat(String(openingDebt).replace(/,/g, "")) : NaN;
    const validExplicitDebt = admin && hasExplicitDebt && !isNaN(parsedDebt);
    const nextDebt = validExplicitDebt ? Math.round(parsedDebt * 100) / 100 : 0;
    const cutoffNowMs = Date.now() - 2 * 60 * 1000; // 2-minute clock-skew margin

    let existing = masterCustomers.find((c) =>
      (cleanCode && c.code && String(c.code).trim() === cleanCode) || normAr(c.name) === key
    );
    if (existing) {
      existing.name = cleanName;
      if (area !== undefined && String(area).trim() !== "") existing.area = String(area).trim();
      if (cleanCode !== "") existing.code = cleanCode;
      if (phone !== undefined && String(phone).trim() !== "") existing.phone = String(phone).trim();
      // Only Admin with an EXPLICIT value can modify opening debt — saving a phone/area NEVER zeroes it!
      // Advance openingAsOfMs when openingDebt changed, was never set, or Admin explicitly edited a single customer (forceResetCutoff).
      if (validExplicitDebt) {
        const prevDebt = Math.round((Number(existing.openingDebt) || 0) * 100) / 100;
        if (forceResetCutoff || prevDebt !== nextDebt || !existing.openingAsOfMs) {
          existing.openingDebt = nextDebt;
          existing.openingAsOfMs = cutoffNowMs;
        }
      }
      existing.updatedAt = Date.now();
    } else {
      const nowMs = Date.now();
      existing = {
        id: "cust_" + nowMs.toString(36) + "_" + Math.random().toString(36).slice(2, 6),
        name: cleanName,
        area: String(area || "").trim(),
        code: cleanCode,
        phone: String(phone || "").trim(),
        openingDebt: validExplicitDebt ? nextDebt : 0,
        openingAsOfMs: validExplicitDebt ? cutoffNowMs : 0,
        createdAt: nowMs
      };
      masterCustomers.push(existing);
    }
    if (!silentSave) saveMasterCustomers();
    return existing;
  }

  function deleteMasterCustomer(normKey) {
    loadMasterCustomers();
    masterCustomers = masterCustomers.filter((c) => normAr(c.name) !== normKey);
    saveMasterCustomers();
  }

  async function computeAllLedgers() {
    loadMasterCustomers();
    const b = window.__SAYYAD_BRIDGE__;
    const invoices = b && typeof b.listInvoices === "function" ? await b.listInvoices() : [];
    const payments = b && typeof b.listPayments === "function" ? await b.listPayments() : [];
    const cashTxs = window.__SAYYAD_CASH__ ? (window.__SAYYAD_CASH__.getTransactions() || []) : [];
    const vfTxs = window.__SAYYAD_VFCASH__ ? (window.__SAYYAD_VFCASH__.getTransactions() || []) : [];

    const map = new Map();
    const ensure = (rawName, meta = {}) => {
      const clean = String(rawName || "").replace(/\s+/g, " ").trim();
      if (!clean) return null;
      const key = normAr(clean);
      if (!map.has(key)) {
        map.set(key, {
          key,
          name: clean,
          area: meta.area || "",
          code: meta.code || "",
          phone: meta.phone || "",
          openingDebt: Number(meta.openingDebt) || 0,
          openingAsOfMs: Number(meta.openingAsOfMs) || 0,
          isMaster: !!meta.isMaster,
          salesTotal: 0,
          returnsTotal: 0,
          invoicePaidTotal: 0,
          paymentsTotal: 0,
          walletCashIn: 0,
          walletVfIn: 0,
          invoicesCount: 0,
          events: []
        });
      } else {
        const rec = map.get(key);
        if (meta.isMaster) {
          rec.isMaster = true;
          rec.name = clean;
          rec.openingDebt = Number(meta.openingDebt) || 0;
          rec.openingAsOfMs = Number(meta.openingAsOfMs) || 0;
        }
        if (!rec.area && meta.area) rec.area = meta.area;
        if (!rec.code && meta.code) rec.code = meta.code;
        if (!rec.phone && meta.phone) rec.phone = meta.phone;
      }
      return map.get(key);
    };

    // 1) Master customers
    for (const c of masterCustomers) {
      const rec = ensure(c.name, {
        area: c.area,
        code: c.code,
        phone: c.phone,
        openingDebt: c.openingDebt,
        openingAsOfMs: c.openingAsOfMs || 0,
        isMaster: true
      });
      if (rec && rec.openingDebt !== 0) {
        rec.events.push({
          ts: rec.openingAsOfMs || c.createdAt || 0,
          date: rec.openingAsOfMs ? new Date(rec.openingAsOfMs).toLocaleDateString("ar-EG") : "رصيد افتتاحي",
          dateIso: rec.openingAsOfMs ? new Date(rec.openingAsOfMs).toLocaleDateString("en-CA") : "",
          ref: "افتتاحي",
          op: "رصيد سابق",
          note: rec.openingAsOfMs ? "مديونية سابقة / رصيد افتتاحي (تُحسب الحركات التالية فقط)" : "مديونية سابقة / رصيد افتتاحي",
          debit: rec.openingDebt > 0 ? rec.openingDebt : 0,
          credit: rec.openingDebt < 0 ? Math.abs(rec.openingDebt) : 0
        });
      }
    }

    // 2) Invoices (sale = Debit, return = Credit, paid inside invoice = Credit)
    for (const inv of invoices) {
      if (!inv || inv.type === "transfer" || inv.type === "purchase") continue;
      const rec = ensure(inv.party, { area: inv.area || "" });
      if (!rec) continue;
      const tot = Number(inv.total) || 0;
      const dLabel = inv.date || (inv.createdAt ? new Date(inv.createdAt).toLocaleDateString("ar-EG") : "");
      const dIso = inv.dateIso || (inv.createdAt ? new Date(inv.createdAt).toLocaleDateString("en-CA") : "");
      const ts = inv.createdAt || 0;
      // Skip historical invoices created BEFORE the Admin uploaded this customer's opening balance
      if (rec.openingAsOfMs > 0 && ts < rec.openingAsOfMs) continue;

      if (inv.type === "return") {
        rec.returnsTotal += tot;
        rec.invoicesCount += 1;
        rec.events.push({
          ts,
          date: dLabel,
          dateIso: dIso,
          ref: inv.number || "مرتجع",
          op: "مرتجع",
          note: `فاتورة مرتجع ${inv.number || ""}`,
          debit: 0,
          credit: tot
        });
        // If cash/vodafone/instapay was refunded to the customer on return, record as Debit (+) so only the credit portion reduces debt!
        const rPay = inv.pay || {};
        const rCash = Number(rPay.cash) || 0;
        const rVf = Number(rPay.vodafone) || 0;
        const rInsta = Number(rPay.instapay) || 0;
        if (rCash > 0) {
          rec.salesTotal += rCash;
          rec.events.push({
            ts: ts + 1,
            date: dLabel,
            dateIso: dIso,
            ref: inv.number || "",
            op: "رد نقدي مرتجع",
            note: `رد مبلغ نقدي للعميل — مرتجع ${inv.number || ""}`,
            debit: rCash,
            credit: 0
          });
        }
        if (rVf > 0) {
          rec.salesTotal += rVf;
          rec.events.push({
            ts: ts + 2,
            date: dLabel,
            dateIso: dIso,
            ref: inv.number || "",
            op: "رد فودافون مرتجع",
            note: `رد مبلغ فودافون كاش — مرتجع ${inv.number || ""}`,
            debit: rVf,
            credit: 0
          });
        }
        if (rInsta > 0) {
          rec.salesTotal += rInsta;
          rec.events.push({
            ts: ts + 3,
            date: dLabel,
            dateIso: dIso,
            ref: inv.number || "",
            op: "رد انستاباي مرتجع",
            note: `رد مبلغ انستاباي — مرتجع ${inv.number || ""}`,
            debit: rInsta,
            credit: 0
          });
        }
      } else {
        // sale
        rec.salesTotal += tot;
        rec.invoicesCount += 1;
        rec.events.push({
          ts,
          date: dLabel,
          dateIso: dIso,
          ref: inv.number || "بيع",
          op: "بيع",
          note: `فاتورة بيع ${inv.number || ""} (${(inv.items || []).length} صنف)`,
          debit: tot,
          credit: 0
        });
        const pay = inv.pay || {};
        const cash = Number(pay.cash) || 0;
        const vf = Number(pay.vodafone) || 0;
        const insta = Number(pay.instapay) || 0;
        if (cash > 0) {
          rec.invoicePaidTotal += cash;
          rec.events.push({
            ts: ts + 1,
            date: dLabel,
            dateIso: dIso,
            ref: inv.number || "",
            op: "سداد نقدي",
            note: `نقدي — فاتورة ${inv.number || ""}`,
            debit: 0,
            credit: cash
          });
        }
        if (vf > 0) {
          rec.invoicePaidTotal += vf;
          rec.events.push({
            ts: ts + 2,
            date: dLabel,
            dateIso: dIso,
            ref: inv.number || "",
            op: "سداد فودافون كاش",
            note: `فودافون كاش — فاتورة ${inv.number || ""}`,
            debit: 0,
            credit: vf
          });
        }
        if (insta > 0) {
          rec.invoicePaidTotal += insta;
          rec.events.push({
            ts: ts + 3,
            date: dLabel,
            dateIso: dIso,
            ref: inv.number || "",
            op: "سداد انستاباي",
            note: `انستاباي — فاتورة ${inv.number || ""}`,
            debit: 0,
            credit: insta
          });
        }
      }
    }

    // 3) Standalone Credit Payments (شاشة السدادات)
    for (const p of payments) {
      if (!p) continue;
      const rec = ensure(p.party);
      if (!rec) continue;
      const ts = p.createdAt || 0;
      if (rec.openingAsOfMs > 0 && ts < rec.openingAsOfMs) continue;
      const amt = Number(p.amount || p.total) || 0;
      if (amt <= 0) continue;
      rec.paymentsTotal += amt;
      rec.events.push({
        ts,
        date: p.date || "",
        dateIso: p.dateIso || (p.createdAt ? new Date(p.createdAt).toLocaleDateString("en-CA") : ""),
        ref: p.number || "سداد",
        op: `سداد (${p.method || "آجل"})`,
        note: p.note || `سداد آجل (${p.method || ""})`,
        debit: 0,
        credit: amt
      });
    }

    // 4) Cash Wallet standalone RECEIVE transactions linked to a customer (SEND ignored; auto-posted skipped)
    for (const tx of cashTxs) {
      if (!tx || tx.type !== "receive") continue;
      if (tx.sourceInvoiceId || tx.sourcePaymentId) continue; // already counted above!
      if (!tx.customer || !String(tx.customer).trim()) continue;
      const rec = ensure(tx.customer);
      if (!rec) continue;
      const ts = tx.createdAt || 0;
      if (rec.openingAsOfMs > 0 && ts < rec.openingAsOfMs) continue;
      const amt = parseFloat(tx.amount) || 0;
      if (amt <= 0) continue;
      rec.walletCashIn += amt;
      rec.events.push({
        ts,
        date: tx.dateStr || "",
        dateIso: tx.dateStr || "",
        ref: "نقدي",
        op: "سداد نقدي",
        note: `استلام نقدي: ${tx.note || ""}`,
        debit: 0,
        credit: amt
      });
    }

    // 5) Vodafone Cash standalone RECEIVE ONLY linked to a customer (SEND NEVER affects debt!)
    for (const tx of vfTxs) {
      if (!tx || tx.type !== "receive") continue;
      if (tx.sourceInvoiceId || tx.sourcePaymentId) continue; // already counted above!
      if (!tx.customer || !String(tx.customer).trim()) continue;
      const rec = ensure(tx.customer);
      if (!rec) continue;
      const ts = tx.createdAt || 0;
      if (rec.openingAsOfMs > 0 && ts < rec.openingAsOfMs) continue;
      const amt = parseFloat(tx.amount) || 0;
      if (amt <= 0) continue;
      rec.walletVfIn += amt;
      rec.events.push({
        ts: tx.createdAt || 0,
        date: tx.dateStr || "",
        dateIso: tx.dateStr || "",
        ref: "فودافون",
        op: "سداد فودافون كاش",
        note: `استلام فودافون كاش: ${tx.note || ""}`,
        debit: 0,
        credit: amt
      });
    }

    // Compute totals & running balance per customer
    const out = [];
    for (const rec of map.values()) {
      const openingDebit = rec.openingDebt > 0 ? rec.openingDebt : 0;
      const openingCredit = rec.openingDebt < 0 ? Math.abs(rec.openingDebt) : 0;
      rec.totalDebit = Math.round((openingDebit + rec.salesTotal) * 100) / 100;
      rec.totalCredit = Math.round((openingCredit + rec.returnsTotal + rec.invoicePaidTotal + rec.paymentsTotal + rec.walletCashIn + rec.walletVfIn) * 100) / 100;
      rec.balance = Math.round((rec.totalDebit - rec.totalCredit) * 100) / 100;

      // Sort chronologically for running balance
      rec.events.sort((a, b) => (a.ts || 0) - (b.ts || 0));
      let running = 0;
      for (const ev of rec.events) {
        running = Math.round((running + (ev.debit || 0) - (ev.credit || 0)) * 100) / 100;
        ev.running = running;
      }
      out.push(rec);
    }

    out.sort((a, b) => b.balance - a.balance);
    cachedLedgers = out;
    ledgersDirty = false;
    return out;
  }

  function getAllCustomerNames() {
    loadMasterCustomers();
    const set = new Map();
    const add = (n) => {
      const clean = String(n || "").replace(/\s+/g, " ").trim();
      if (!clean) return;
      const k = normAr(clean);
      if (!set.has(k)) set.set(k, clean);
    };
    masterCustomers.forEach((c) => add(c.name));
    cachedLedgers.forEach((l) => add(l.name));
    if (Array.isArray(window.CUSTOMERS)) window.CUSTOMERS.forEach(add);
    return Array.from(set.values()).sort((a, b) => a.localeCompare(b, "ar"));
  }

  function injectStyles() {
    if (document.getElementById("custLedgerStyles")) return;
    const style = document.createElement("style");
    style.id = "custLedgerStyles";
    style.textContent = `
      .cl-hero {
        background: linear-gradient(135deg, #1e3a8a 0%, #0f766e 100%);
        color: #fff; border-radius: 16px; padding: 16px 18px; margin-bottom: 14px;
        box-shadow: 0 8px 24px rgba(15, 118, 110, 0.22);
      }
      .cl-hero-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; margin-top: 10px; }
      .cl-mini { background: rgba(255,255,255,0.14); border-radius: 10px; padding: 8px; text-align: center; font-size: 11px; }
      .cl-mini strong { display: block; font-size: 15px; font-weight: 900; margin-top: 2px; }
      .cl-card {
        background: var(--surface); border: 1px solid var(--line); border-radius: 12px;
        padding: 12px 14px; margin-bottom: 8px; cursor: pointer;
        display: flex; align-items: center; justify-content: space-between; gap: 10px;
        transition: border-color 0.15s ease, transform 0.1s ease;
      }
      .cl-card:hover { border-color: var(--brand); }
      .cl-bal-pos { color: #dc2626; font-weight: 900; font-size: 16px; }
      .cl-bal-zero { color: #15803d; font-weight: 900; font-size: 15px; }
      .cl-bal-neg { color: #0369a1; font-weight: 900; font-size: 15px; }
      .cl-chip {
        background: var(--surface); border: 1px solid var(--line); border-radius: 999px;
        padding: 5px 12px; font-size: 12px; font-weight: 700; cursor: pointer; color: var(--ink-soft);
      }
      .cl-chip.active { background: var(--brand); color: #fff; border-color: var(--brand); }
    `;
    document.head.appendChild(style);
  }

  function updateAdminControlsVisibility() {
    const admin = isAdmin();
    const impBtn = document.getElementById("clImportExcelBtn");
    const tplBtn = document.getElementById("clTemplateExcelBtn");
    const debtInp = document.getElementById("clNewDebt");
    if (impBtn) impBtn.style.display = admin ? "" : "none";
    if (tplBtn) tplBtn.style.display = admin ? "" : "none";
    if (debtInp) {
      debtInp.disabled = !admin;
      debtInp.placeholder = admin ? "المديونية الافتتاحية (0)" : "🔒 الافتتاحي للأدمن فقط";
      if (!admin) debtInp.value = "";
    }
  }

  async function renderCustomersScreen() {
    updateAdminControlsVisibility();
    const ledgers = await computeAllLedgers();

    const totalDebt = ledgers.reduce((s, c) => s + (c.balance > 0 ? c.balance : 0), 0);
    const indebtedCount = ledgers.filter((c) => c.balance > 0).length;
    const totalSales = ledgers.reduce((s, c) => s + c.salesTotal, 0);
    const totalCollected = ledgers.reduce((s, c) => s + c.totalCredit, 0);

    const elTotal = document.getElementById("clTotalDebtVal");
    const elCount = document.getElementById("clIndebtedCountVal");
    const elSales = document.getElementById("clTotalSalesVal");
    const elColl = document.getElementById("clTotalCollectedVal");
    if (elTotal) elTotal.textContent = fmtNum(totalDebt) + " ج.م";
    if (elCount) elCount.textContent = `${indebtedCount} / ${ledgers.length}`;
    if (elSales) elSales.textContent = fmtNum(totalSales);
    if (elColl) elColl.textContent = fmtNum(totalCollected);

    let list = ledgers;
    if (currentFilter === "debt") list = list.filter((c) => c.balance > 0);
    else if (currentFilter === "clear") list = list.filter((c) => c.balance <= 0);

    if (searchQuery.trim()) {
      const nq = normAr(searchQuery);
      list = list.filter((c) =>
        c.key.includes(nq) ||
        normAr(c.area).includes(nq) ||
        normAr(c.code).includes(nq)
      );
    }

    const wrap = document.getElementById("clCustomersList");
    if (!wrap) return;
    if (!list.length) {
      wrap.innerHTML = `<div class="empty-state">لا يوجد عملاء مطابقون — يمكنك إضافة عميل أو رفع شيت إكسيل</div>`;
      return;
    }

    wrap.innerHTML = list.map((c) => {
      const balCls = c.balance > 0 ? "cl-bal-pos" : (c.balance < 0 ? "cl-bal-neg" : "cl-bal-zero");
      const balLbl = c.balance > 0 ? `عليه ${fmtNum(c.balance)} ج` : (c.balance < 0 ? `له ${fmtNum(Math.abs(c.balance))} ج` : "متزن ✓ (0 ج)");
      const metaBadges = [
        c.code ? `كود: ${escHtml(c.code)}` : "",
        c.area ? escHtml(c.area) : "",
        c.openingDebt ? `افتتاحي: ${fmtNum(c.openingDebt)}` : "",
        `${c.invoicesCount} فاتورة`
      ].filter(Boolean).join(" · ");

      return `
        <div class="cl-card" data-ckey="${escHtml(c.key)}">
          <div style="flex:1;min-width:0;">
            <div style="font-size:15px;font-weight:900;color:var(--ink);">${escHtml(c.name)}</div>
            <div style="font-size:11.5px;color:var(--ink-soft);margin-top:3px;">${metaBadges}</div>
            <div style="font-size:11px;color:var(--ink-soft);margin-top:2px;">
              مدين: <b style="color:#b91c1c;">${fmtNum(c.totalDebit)}</b> &nbsp;|&nbsp; دائن: <b style="color:#15803d;">${fmtNum(c.totalCredit)}</b>
            </div>
          </div>
          <div style="text-align:left;flex-shrink:0;">
            <div class="${balCls}">${balLbl}</div>
            <div style="font-size:11px;color:var(--brand);font-weight:700;margin-top:2px;">كشف الحساب ◀</div>
          </div>
        </div>
      `;
    }).join("");

    wrap.querySelectorAll(".cl-card[data-ckey]").forEach((card) => {
      card.onclick = () => {
        const key = card.dataset.ckey;
        const cust = cachedLedgers.find((x) => x.key === key);
        if (cust) openCustomerLedgerModal(cust);
      };
    });
  }

  function openCustomerLedgerModal(cust) {
    const modal = document.getElementById("clStatementModal");
    const box = document.getElementById("clStatementCapture");
    const editBtn = document.getElementById("clEditOpeningBtn");
    const expBtn = document.getElementById("clExportSingleExcelBtn");
    if (!modal || !box) return;

    const repName = (window.__SAYYAD_BRIDGE__?.getDeviceName() || localStorage.getItem("fisherman_device_name") || "").trim();
    const todayAr = new Date().toLocaleDateString("ar-EG");

    const rowsHtml = cust.events.length
      ? cust.events.map((ev) => `
          <tr style="border-bottom:1px solid #e5e7eb;">
            <td style="padding:6px 5px;font-size:11px;white-space:nowrap;">${escHtml(ev.date)}</td>
            <td style="padding:6px 5px;font-size:11.5px;font-weight:700;">${escHtml(ev.op)}</td>
            <td style="padding:6px 5px;font-size:11px;color:#475569;">${escHtml(ev.note)}</td>
            <td style="padding:6px 5px;font-size:11.5px;text-align:center;font-weight:800;color:#b91c1c;">${ev.debit > 0 ? fmtNum(ev.debit) : "0"}</td>
            <td style="padding:6px 5px;font-size:11.5px;text-align:center;font-weight:800;color:#15803d;">${ev.credit > 0 ? fmtNum(ev.credit) : "0"}</td>
            <td style="padding:6px 5px;font-size:11.5px;text-align:center;font-weight:900;background:#f8fafc;">${fmtNum(ev.running)}</td>
          </tr>
        `).join("")
      : `<tr><td colspan="6" style="padding:14px;text-align:center;color:#64748b;">لا توجد حركات مسجلة</td></tr>`;

    box.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;border-bottom:2.5px solid #0E6B5C;padding-bottom:10px;margin-bottom:12px;">
        <div style="display:flex;align-items:center;gap:10px;">
          <img src="./sayyad-logo.png" alt="الصياد" style="width:46px;height:46px;border-radius:10px;object-fit:contain;border:1px solid #cbd5e1;padding:2px;">
          <div>
            <div style="font-size:17px;font-weight:900;color:#0E6B5C;">كشف حساب عميل — الصياد</div>
            <div style="font-size:14px;font-weight:800;color:#0f172a;margin-top:2px;">${escHtml(cust.name)}${cust.code ? ` (كود: ${escHtml(cust.code)})` : ""}</div>
            <div style="font-size:11px;color:#64748b;">${cust.area ? `المنطقة: ${escHtml(cust.area)} · ` : ""}${repName ? `المندوب: ${escHtml(repName)} · ` : ""}${escHtml(todayAr)}</div>
          </div>
        </div>
      </div>

      <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin-bottom:12px;">
        <div style="background:#fef2f2;border:1px solid #fecaca;border-radius:10px;padding:8px;text-align:center;">
          <div style="font-size:11px;color:#991b1b;font-weight:800;">إجمالي المدين (عليه)</div>
          <div style="font-size:16px;font-weight:900;color:#b91c1c;">${fmtNum(cust.totalDebit)} ج</div>
        </div>
        <div style="background:#f0fdf4;border:1px solid #bbf7d0;border-radius:10px;padding:8px;text-align:center;">
          <div style="font-size:11px;color:#166534;font-weight:800;">إجمالي الدائن (سداد/مرتجع)</div>
          <div style="font-size:16px;font-weight:900;color:#15803d;">${fmtNum(cust.totalCredit)} ج</div>
        </div>
        <div style="background:${cust.balance > 0 ? "#fef2f2" : "#ecfdf5"};border:1.5px solid ${cust.balance > 0 ? "#dc2626" : "#10b981"};border-radius:10px;padding:8px;text-align:center;">
          <div style="font-size:11px;color:${cust.balance > 0 ? "#991b1b" : "#065f46"};font-weight:800;">الرصيد المتبقي</div>
          <div style="font-size:17px;font-weight:900;color:${cust.balance > 0 ? "#b91c1c" : "#047857"};">${fmtNum(cust.balance)} ج</div>
        </div>
      </div>

      <table style="width:100%;border-collapse:collapse;">
        <thead>
          <tr style="background:#1e293b;color:#fff;">
            <th style="padding:6px 5px;font-size:11px;text-align:right;">التاريخ</th>
            <th style="padding:6px 5px;font-size:11px;text-align:right;">العملية</th>
            <th style="padding:6px 5px;font-size:11px;text-align:right;">البيان</th>
            <th style="padding:6px 5px;font-size:11px;text-align:center;">مدين</th>
            <th style="padding:6px 5px;font-size:11px;text-align:center;">دائن</th>
            <th style="padding:6px 5px;font-size:11px;text-align:center;">الرصيد</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>
      <div style="text-align:center;font-size:11px;color:#94a3b8;margin-top:10px;">الصياد لملابس المحجبات — كشف حساب تفصيلي</div>
    `;

    if (editBtn) {
      const admin = isAdmin();
      editBtn.style.display = admin ? "" : "none";
      editBtn.onclick = () => {
        if (!isAdmin()) {
          window.__SAYYAD_BRIDGE__?.showToast("🔒 تعديل المديونية الافتتاحية متاح للإدارة فقط");
          return;
        }
        const val = prompt(`تعديل الرصيد الافتتاحي (المديونية السابقة) للعميل "${cust.name}":`, String(cust.openingDebt || 0));
        if (val === null) return;
        const num = parseFloat(String(val).replace(/,/g, ""));
        if (isNaN(num)) {
          window.__SAYYAD_BRIDGE__?.showToast("⚠️ يرجى إدخال رقم صحيح");
          return;
        }
        upsertMasterCustomer({ name: cust.name, area: cust.area, code: cust.code, phone: cust.phone, openingDebt: num, forceResetCutoff: true });
        renderCustomersScreen().then(() => {
          const updated = cachedLedgers.find((x) => x.key === cust.key);
          if (updated) openCustomerLedgerModal(updated);
        });
        window.__SAYYAD_BRIDGE__?.showToast("✅ تم تحديث الرصيد الافتتاحي للعميل");
      };
    }

    if (expBtn) {
      expBtn.onclick = () => exportSingleCustomerExcel(cust);
    }

    modal.style.display = "flex";
  }

  function exportSingleCustomerExcel(cust) {
    if (typeof window.XLSX === "undefined") return;
    const rows = cust.events.map((ev) => ({
      "العميل": cust.name,
      "التاريخ": ev.dateIso || ev.date,
      "Code": cust.code || "",
      "المرجع": ev.ref,
      "العملية": ev.op,
      "البيان": ev.note,
      "مدين": ev.debit || 0,
      "دائن": ev.credit || 0,
      "الرصيد": ev.running || 0
    }));
    rows.push({
      "العميل": "الإجمالي",
      "التاريخ": "",
      "Code": "",
      "المرجع": "",
      "العملية": "",
      "البيان": "",
      "مدين": cust.totalDebit,
      "دائن": cust.totalCredit,
      "الرصيد": cust.balance
    });
    const wb = window.XLSX.utils.book_new();
    wb.Workbook = { Views: [{ RTL: true }] };
    const ws = window.XLSX.utils.json_to_sheet(rows);
    ws["!cols"] = [22, 13, 10, 14, 16, 28, 13, 13, 14].map((w) => ({ wch: w }));
    ws["!views"] = [{ rightToLeft: true }];
    window.XLSX.utils.book_append_sheet(wb, ws, "كشف حساب");
    const safeName = cust.name.replace(/[\\\/\?\*\[\]\:]/g, "_").slice(0, 35);
    window.XLSX.writeFile(wb, `كشف_حساب_${safeName}.xlsx`);
    window.__SAYYAD_BRIDGE__?.showToast(`✅ تم تصدير كشف حساب "${cust.name}"`);
  }

  async function exportAllDebtsExcel() {
    if (typeof window.XLSX === "undefined") return;
    const ledgers = await computeAllLedgers();
    if (!ledgers.length) {
      window.__SAYYAD_BRIDGE__?.showToast("لا يوجد عملاء للتصدير");
      return;
    }
    const rows = ledgers.map((c) => ({
      "العميل": c.name,
      "الكود": c.code || "",
      "المنطقة": c.area || "",
      "الرصيد الافتتاحي": c.openingDebt || 0,
      "إجمالي المبيعات (مدين)": c.salesTotal,
      "إجمالي المرتجع (دائن)": c.returnsTotal,
      "سداد بالفواتير": c.invoicePaidTotal,
      "سدادات آجل": c.paymentsTotal,
      "استلام نقدي": c.walletCashIn,
      "استلام فودافون كاش": c.walletVfIn,
      "إجمالي المدين": c.totalDebit,
      "إجمالي الدائن": c.totalCredit,
      "المديونية المتبقية": c.balance
    }));
    const wb = window.XLSX.utils.book_new();
    wb.Workbook = { Views: [{ RTL: true }] };
    const ws = window.XLSX.utils.json_to_sheet(rows);
    ws["!cols"] = [24, 10, 14, 15, 16, 16, 14, 13, 13, 15, 14, 14, 16].map((w) => ({ wch: w }));
    ws["!views"] = [{ rightToLeft: true }];
    window.XLSX.utils.book_append_sheet(wb, ws, "المديونيات");
    const dateStr = new Date().toISOString().slice(0, 10);
    window.XLSX.writeFile(wb, `مديونيات_العملاء_${dateStr}.xlsx`);
    window.__SAYYAD_BRIDGE__?.showToast(`✅ تم تصدير مديونيات ${ledgers.length} عميل`);
  }

  function downloadCustomersTemplate() {
    if (typeof window.XLSX === "undefined") return;
    const rows = [
      { "اسم العميل": "عم حسين توزيع المنيا", "الكود": "36", "المنطقة": "المنيا", "المديونية الافتتاحية": 50000, "التليفون": "01000000000" },
      { "اسم العميل": "مثال عميل 2", "الكود": "37", "المنطقة": "أسيوط", "المديونية الافتتاحية": 0, "التليفون": "" }
    ];
    const wb = window.XLSX.utils.book_new();
    wb.Workbook = { Views: [{ RTL: true }] };
    const ws = window.XLSX.utils.json_to_sheet(rows);
    ws["!cols"] = [26, 10, 14, 20, 16].map((w) => ({ wch: w }));
    ws["!views"] = [{ rightToLeft: true }];
    window.XLSX.utils.book_append_sheet(wb, ws, "العملاء");
    window.XLSX.writeFile(wb, "نموذج_رفع_العملاء_والمديونيات.xlsx");
  }

  function handleImportCustomersExcel(file) {
    if (!isAdmin()) {
      window.__SAYYAD_BRIDGE__?.showToast("🔒 رفع شيت المديونيات متاح للإدارة فقط");
      return;
    }
    if (!file || typeof window.XLSX === "undefined") return;
    const reader = new FileReader();
    reader.onload = async (ev) => {
      try {
        const wb = window.XLSX.read(new Uint8Array(ev.target.result), { type: "array" });
        const ws = wb.Sheets[wb.SheetNames[0]];
        const rows = window.XLSX.utils.sheet_to_json(ws, { defval: "" });
        if (!rows.length) {
          window.__SAYYAD_BRIDGE__?.showToast("⚠️ الملف فارغ");
          return;
        }
        const pick = (obj, keys) => {
          for (const k of Object.keys(obj)) {
            const nk = normAr(k);
            if (keys.some((t) => nk.includes(t))) return obj[k];
          }
          return "";
        };

        let imported = 0;
        for (const r of rows) {
          const name = pick(r, ["عميل", "الاسم", "اسم", "name", "customer"]);
          if (!name || !String(name).trim()) continue;
          const debtRaw = pick(r, ["مديون", "رصيد", "افتتاح", "عليه", "balance", "debt", "opening"]);
          const area = pick(r, ["منطق", "محافظ", "area"]);
          const code = pick(r, ["كود", "code"]);
          const phone = pick(r, ["تليفون", "هاتف", "موبايل", "phone"]);
          const hasDebtCell = debtRaw !== "" && debtRaw !== null && debtRaw !== undefined && String(debtRaw).trim() !== "";
          const parsedDebtCell = hasDebtCell ? parseFloat(String(debtRaw).replace(/,/g, "")) : NaN;
          upsertMasterCustomer({
            name: String(name).trim(),
            area: String(area || "").trim(),
            code: String(code || "").trim(),
            phone: String(phone || "").trim(),
            openingDebt: (hasDebtCell && !isNaN(parsedDebtCell)) ? parsedDebtCell : undefined,
            silentSave: true
          });
          imported++;
        }
        // Single batched save & cloud sync for the entire Excel import (instead of 1 write per row)
        if (imported > 0) saveMasterCustomers();
        await renderCustomersScreen();
        window.__SAYYAD_BRIDGE__?.showToast(`✅ تم استيراد وتحديث ${imported} عميل بنجاح`);
      } catch (e) {
        console.error(e);
        window.__SAYYAD_BRIDGE__?.showToast("❌ تعذّر قراءة ملف الإكسيل");
      }
    };
    reader.readAsArrayBuffer(file);
  }

  function initCustomersLedger() {
    injectStyles();
    loadMasterCustomers();

    const navBtn = document.getElementById("navCustomersBtn");
    if (navBtn) {
      navBtn.addEventListener("click", () => {
        if (typeof window.showScreen === "function") window.showScreen("customers");
        renderCustomersScreen();
      });
    }

    const backBtn = document.getElementById("backFromCustomersBtn");
    if (backBtn) {
      backBtn.addEventListener("click", () => {
        if (typeof window.showScreen === "function") window.showScreen("new");
      });
    }

    const searchInp = document.getElementById("clSearchInput");
    if (searchInp) {
      searchInp.addEventListener("input", (e) => {
        searchQuery = e.target.value;
        renderCustomersScreen();
      });
    }

    document.querySelectorAll(".cl-chip[data-clfilter]").forEach((chip) => {
      chip.addEventListener("click", () => {
        document.querySelectorAll(".cl-chip[data-clfilter]").forEach((c) => c.classList.remove("active"));
        chip.classList.add("active");
        currentFilter = chip.dataset.clfilter;
        renderCustomersScreen();
      });
    });

    const addBtn = document.getElementById("clAddCustomerBtn");
    if (addBtn) {
      addBtn.addEventListener("click", async () => {
        const name = (document.getElementById("clNewName")?.value || "").trim();
        const area = (document.getElementById("clNewArea")?.value || "").trim();
        const code = (document.getElementById("clNewCode")?.value || "").trim();
        const debtRaw = (document.getElementById("clNewDebt")?.value || "").trim();
        if (!name) {
          window.__SAYYAD_BRIDGE__?.showToast("⚠️ أدخل اسم العميل أولاً");
          document.getElementById("clNewName")?.focus();
          return;
        }
        upsertMasterCustomer({
          name,
          area,
          code,
          openingDebt: debtRaw === "" ? undefined : parseFloat(debtRaw.replace(/,/g, "")),
          forceResetCutoff: debtRaw !== ""
        });
        document.getElementById("clNewName").value = "";
        document.getElementById("clNewArea").value = "";
        document.getElementById("clNewCode").value = "";
        document.getElementById("clNewDebt").value = "";
        await renderCustomersScreen();
        window.__SAYYAD_BRIDGE__?.showToast(`✅ تم حفظ العميل "${name}"`);
      });
    }

    const impBtn = document.getElementById("clImportExcelBtn");
    const impInput = document.getElementById("clExcelFileInput");
    if (impBtn && impInput) {
      impBtn.addEventListener("click", () => impInput.click());
      impInput.addEventListener("change", (e) => {
        if (e.target.files && e.target.files[0]) {
          handleImportCustomersExcel(e.target.files[0]);
          e.target.value = "";
        }
      });
    }

    const expAllBtn = document.getElementById("clExportExcelBtn");
    if (expAllBtn) expAllBtn.addEventListener("click", exportAllDebtsExcel);

    const tplBtn = document.getElementById("clTemplateExcelBtn");
    if (tplBtn) tplBtn.addEventListener("click", downloadCustomersTemplate);

    const modal = document.getElementById("clStatementModal");
    const closeBtn = document.getElementById("clCloseStatementBtn");
    const shareBtn = document.getElementById("clShareStatementImgBtn");
    if (closeBtn && modal) closeBtn.addEventListener("click", () => { modal.style.display = "none"; });
    if (modal) modal.addEventListener("click", (e) => { if (e.target === modal) modal.style.display = "none"; });
    if (shareBtn) {
      shareBtn.addEventListener("click", function () {
        if (typeof window.shareElementAsImage === "function") {
          window.shareElementAsImage(document.getElementById("clStatementCapture"), "customer-ledger", "كشف حساب عميل - الصياد", this);
        }
      });
    }

    window.__SAYYAD_CUSTOMERS__ = {
      getAllNames: getAllCustomerNames,
      getMasterCustomers: () => { loadMasterCustomers(); return masterCustomers; },
      upsertCustomer: upsertMasterCustomer,
      deleteCustomer: deleteMasterCustomer,
      computeAllLedgers,
      invalidateCache: () => { ledgersDirty = true; },
      getCustomerBalance: async (name) => {
        const key = normAr(name);
        if (!key) return 0;
        const ledgers = ledgersDirty ? await computeAllLedgers() : cachedLedgers;
        const found = ledgers.find((c) => c.key === key);
        return found ? found.balance : 0;
      },
      getCustomerPhone: (name) => {
        const key = normAr(name);
        if (!key) return "";
        loadMasterCustomers();
        const found = masterCustomers.find((c) => normAr(c.name) === key);
        return found && found.phone ? String(found.phone).trim() : "";
      },
      saveCustomerPhone: (name, phone) => {
        const cleanName = String(name || "").trim();
        const cleanPhone = String(phone || "").trim();
        if (!cleanName || !cleanPhone) return;
        upsertMasterCustomer({ name: cleanName, phone: cleanPhone });
      },
      refreshUI: () => {
        ledgersDirty = true;
        const scr = document.getElementById("screenCustomers");
        if (scr && !scr.classList.contains("hidden")) {
          renderCustomersScreen();
        }
      }
    };
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initCustomersLedger);
  } else {
    initCustomersLedger();
  }
})();

