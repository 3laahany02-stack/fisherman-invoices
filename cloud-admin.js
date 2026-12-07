// Firebase Real-Time Sync + Admin Control Panel for Sayyad Invoices
// Loaded as ES module; fails gracefully when offline so core app is never affected.

import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import {
  getFirestore,
  doc,
  setDoc,
  addDoc,
  updateDoc,
  collection,
  query,
  where,
  orderBy,
  limit,
  onSnapshot,
  serverTimestamp,
  getDoc,
  getDocs
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

const firebaseConfig = {
  apiKey: "AIzaSyA_gTh__ziNZCGmgOZ3T4BdgREPSumfuoU",
  authDomain: "sayyad-invoices-f13a5.firebaseapp.com",
  projectId: "sayyad-invoices-f13a5",
  storageBucket: "sayyad-invoices-f13a5.firebasestorage.app",
  messagingSenderId: "899461469736",
  appId: "1:899461469736:web:65014c4ae4e66583ea071d",
  measurementId: "G-S6MGWF2QPF"
};

const DEFAULT_ADMIN_PIN = "752022";
const IMP_ID_KEY = "__IMPERSONATING_DEVICE_ID__";
const IMP_NAME_KEY = "__IMPERSONATING_NAME__";
const IMP_BACKUP_KEY = "__ADMIN_ORIGINAL_BACKUP__";

let db = null;
let myDeviceId = null;
let syncTimer = null;
let unsubPending = null;
let unsubDevices = null;
let unsubUserPushes = null;
let allDevicesCache = [];
let selectedDeviceId = null;
let adminUnlocked = false;
let pendingDraftItems = []; // [{name, qty}]

function getImpersonatedId() {
  return sessionStorage.getItem(IMP_ID_KEY) || null;
}

function getImpersonatedName() {
  return sessionStorage.getItem(IMP_NAME_KEY) || "";
}

function enterImpersonation(user) {
  if (!user || !user.deviceId) return;
  if (user.deviceId === myDeviceId && !getImpersonatedId()) {
    getBridge()?.showToast("أنت بالفعل داخل حساب جهازك!");
    return;
  }

  // Backup admin's own localStorage once before impersonating
  if (!sessionStorage.getItem(IMP_BACKUP_KEY)) {
    const backup = {};
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k !== "theme") backup[k] = localStorage.getItem(k);
    }
    sessionStorage.setItem(IMP_BACKUP_KEY, JSON.stringify(backup));
  }

  // Clear current app keys from localStorage (keep theme & admin's own device id reference in backup)
  const keysToClear = [];
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k && k !== "theme" && (k.startsWith("local:") || k.startsWith("fisherman_") || k.startsWith("vfcash:"))) {
      keysToClear.push(k);
    }
  }
  keysToClear.forEach((k) => localStorage.removeItem(k));

  // Hydrate target user's exact state into localStorage
  const devName = user.deviceName || "مندوب";
  const invName = user.inventory || "مخزون رئيسي";
  localStorage.setItem("fisherman_device_id", user.deviceId);
  localStorage.setItem("fisherman_device_name", devName);
  localStorage.setItem("fisherman_user_inventory", invName);
  localStorage.setItem("local:device-settings", JSON.stringify({ deviceName: devName, inventory: invName }));
  localStorage.setItem("local:stock:balances", JSON.stringify(user.stockBalances || {}));
  localStorage.setItem("local:stock:opening_balances", JSON.stringify(user.openingBalances || {}));

  if (Array.isArray(user.recentInvoices)) {
    for (const inv of user.recentInvoices) {
      if (inv && inv.id) localStorage.setItem("local:invoice:" + inv.id, JSON.stringify(inv));
    }
  }
  if (Array.isArray(user.recentPayments)) {
    for (const pay of user.recentPayments) {
      if (pay && pay.id) localStorage.setItem("local:payment:" + pay.id, JSON.stringify(pay));
    }
  }
  if (user.vfCashOpeningSet) {
    localStorage.setItem("vfcash:opening_balance", String(user.vfCashOpening ?? 0));
    localStorage.setItem("vfcash:opening_set", "1");
  }
  if (Array.isArray(user.vfCashTransactions)) {
    localStorage.setItem("vfcash:transactions", JSON.stringify(user.vfCashTransactions));
  }

  sessionStorage.setItem(IMP_ID_KEY, user.deviceId);
  sessionStorage.setItem(IMP_NAME_KEY, devName);
  location.reload();
}

function exitImpersonation() {
  const raw = sessionStorage.getItem(IMP_BACKUP_KEY);
  const keysToClear = [];
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k && k !== "theme") keysToClear.push(k);
  }
  keysToClear.forEach((k) => localStorage.removeItem(k));

  if (raw) {
    try {
      const backup = JSON.parse(raw);
      for (const [k, v] of Object.entries(backup)) {
        localStorage.setItem(k, v);
      }
    } catch (e) {}
  }
  sessionStorage.removeItem(IMP_BACKUP_KEY);
  sessionStorage.removeItem(IMP_ID_KEY);
  sessionStorage.removeItem(IMP_NAME_KEY);
  location.reload();
}

function renderImpersonationBanner() {
  const impId = getImpersonatedId();
  if (!impId || document.getElementById("caImpBanner")) return;
  const banner = document.createElement("div");
  banner.id = "caImpBanner";
  banner.style.cssText = [
    "position:sticky;top:0;z-index:9997;width:100%;",
    "background:linear-gradient(135deg,#991b1b,#b45309);color:#fff;",
    "padding:8px 14px;display:flex;align-items:center;justify-content:space-between;",
    "gap:8px;flex-wrap:wrap;font-size:13px;font-weight:800;box-shadow:0 4px 14px rgba(0,0,0,0.35);"
  ].join("");
  banner.innerHTML = `
    <div>🎭 أنت الآن داخل حساب: <span style="text-decoration:underline;">${getImpersonatedName()}</span> — أي تعديل تعمله هنا بيتبعت لموبايله لايف!</div>
    <div style="display:flex;gap:6px;flex-wrap:wrap;">
      <button type="button" id="caImpPushNowBtn" style="background:#16a34a;color:#fff;border:none;border-radius:8px;padding:6px 12px;font-weight:800;cursor:pointer;font-size:12px;">🚀 إرسال التعديلات لموبايله الآن</button>
      <button type="button" id="caImpExitBtn" style="background:#fff;color:#991b1b;border:none;border-radius:8px;padding:6px 12px;font-weight:800;cursor:pointer;font-size:12px;">↩️ خروج والرجوع لحسابي</button>
    </div>
  `;
  document.body.prepend(banner);
  document.getElementById("caImpExitBtn").onclick = exitImpersonation;
  document.getElementById("caImpPushNowBtn").onclick = async () => {
    await pushImpersonatedStateToUser();
    getBridge()?.showToast("🚀 تم إرسال كل التعديلات لموبايل المندوب بنجاح!");
  };
}

async function pushImpersonatedStateToUser() {
  const impId = getImpersonatedId();
  const b = getBridge();
  if (!db || !impId || !b) return;
  try {
    const stockBalances = { ...(b.getStockBalances() || {}) };
    const openingBalances = { ...(b.getOpeningBalances() || {}) };
    const vfOpeningSet = localStorage.getItem("vfcash:opening_set") === "1";
    const vfOpening = window.__SAYYAD_VFCASH__ ? window.__SAYYAD_VFCASH__.getOpening() : 0;
    const vfTxs = window.__SAYYAD_VFCASH__ ? window.__SAYYAD_VFCASH__.getTransactions() : [];

    await addDoc(collection(db, "devices", impId, "stock_pushes"), {
      kind: "full_state_sync",
      mode: "set",
      items: stockBalances,
      openingBalances,
      vfCashOpeningSet: vfOpeningSet,
      vfCashOpening: vfOpening,
      vfCashTransactions: vfTxs.slice(0, 60),
      note: "تحديث مباشر من لوحة الإدارة",
      status: "pending",
      createdAt: serverTimestamp(),
      createdAtMs: Date.now()
    });
    await syncMySnapshotNow();
  } catch (e) {
    console.warn("[CloudSync] Impersonation push error:", e);
  }
}

function getBridge() {
  return window.__SAYYAD_BRIDGE__ || null;
}

function getOrCreateDeviceId() {
  let id = localStorage.getItem("fisherman_device_id");
  if (!id) {
    id = "dev_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 8);
    try { localStorage.setItem("fisherman_device_id", id); } catch (e) {}
  }
  return id;
}

function stripHeavyFields(arr, maxCount) {
  if (!Array.isArray(arr)) return [];
  return arr.slice(0, maxCount).map((obj) => {
    const copy = { ...obj };
    // Avoid huge base64 images inside Firestore snapshots
    if (copy.receiptImage && copy.receiptImage.length > 500) copy.receiptImage = "[image]";
    if (copy.image && copy.image.length > 500) copy.image = "[image]";
    return copy;
  });
}

async function syncMySnapshotNow() {
  const b = getBridge();
  if (!db || !myDeviceId || !b) return;
  try {
    const deviceName = b.getDeviceName() || "جهاز بدون اسم";
    const inventory = b.getUserInventory() || "مخزون رئيسي";
    const stockBalances = { ...(b.getStockBalances() || {}) };
    const openingBalances = { ...(b.getOpeningBalances() || {}) };
    const invoices = await b.listInvoices();
    const payments = await b.listPayments();

    let totalDozens = 0;
    for (const v of Object.values(stockBalances)) {
      const n = parseFloat(v);
      if (!isNaN(n)) totalDozens += n;
    }

    const ref = doc(db, "devices", myDeviceId);
    await setDoc(ref, {
      deviceId: myDeviceId,
      deviceName,
      inventory,
      stockBalances,
      openingBalances,
      totalDozens: Math.round(totalDozens * 100) / 100,
      invoicesCount: invoices.length,
      recentInvoices: stripHeavyFields(invoices, 35),
      paymentsCount: payments.length,
      recentPayments: stripHeavyFields(payments, 25),
      vfCashDebt: window.__SAYYAD_VFCASH__ ? window.__SAYYAD_VFCASH__.getDebt() : 0,
      vfCashCount: window.__SAYYAD_VFCASH__ ? window.__SAYYAD_VFCASH__.getTransactions().length : 0,
      vfCashOpeningSet: localStorage.getItem("vfcash:opening_set") === "1",
      vfCashOpening: window.__SAYYAD_VFCASH__ ? window.__SAYYAD_VFCASH__.getOpening() : 0,
      vfCashTransactions: window.__SAYYAD_VFCASH__ ? window.__SAYYAD_VFCASH__.getTransactions().slice(0, 60) : [],
      lastSeen: serverTimestamp(),
      lastSeenMs: Date.now()
    }, { merge: true });
  } catch (e) {
    console.warn("[CloudSync] Snapshot sync skipped:", e.message || e);
  }
}

function scheduleSync() {
  if (!db) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => {
    if (getImpersonatedId()) pushImpersonatedStateToUser();
    else syncMySnapshotNow();
  }, 1200);
}

function listenForIncomingStockPushes() {
  // Never consume pending pushes meant for the real user while admin is impersonating them!
  if (!db || !myDeviceId || getImpersonatedId()) return;
  if (unsubPending) { unsubPending(); unsubPending = null; }
  const pushesRef = collection(db, "devices", myDeviceId, "stock_pushes");
  const q = query(pushesRef, where("status", "==", "pending"));

  unsubPending = onSnapshot(q, async (snap) => {
    const b = getBridge();
    if (!b || snap.empty) return;

    let appliedAny = false;
    let totalItemsApplied = 0;
    let lastNote = "";

    for (const docSnap of snap.docs) {
      const data = docSnap.data();
      if (!data || data.status !== "pending") continue;

      if (data.items) {
        const mode = data.mode === "set" ? "set" : "add";
        const balances = b.getStockBalances();
        const catalog = b.getProducts();
        const normMap = new Map();
        catalog.forEach((p) => normMap.set(b.normAr(p.name), p.name));

        for (const [rawName, rawQty] of Object.entries(data.items)) {
          const qty = parseFloat(rawQty);
          if (isNaN(qty)) continue;
          const matchedName = balances[rawName] !== undefined
            ? rawName
            : (normMap.get(b.normAr(rawName)) || rawName);
          const cur = parseFloat(balances[matchedName]) || 0;
          const nextVal = mode === "set" ? qty : Math.round((cur + qty) * 1000) / 1000;
          b.setStockBalance(matchedName, nextVal);
          totalItemsApplied++;
        }
      }

      if (data.kind === "full_state_sync") {
        if (data.vfCashOpeningSet) {
          localStorage.setItem("vfcash:opening_balance", String(data.vfCashOpening ?? 0));
          localStorage.setItem("vfcash:opening_set", "1");
        }
        if (Array.isArray(data.vfCashTransactions)) {
          localStorage.setItem("vfcash:transactions", JSON.stringify(data.vfCashTransactions));
        }
      }

      if (data.note) lastNote = data.note;
      appliedAny = true;

      try {
        await updateDoc(docSnap.ref, {
          status: "applied",
          appliedAt: serverTimestamp(),
          appliedAtMs: Date.now()
        });
      } catch (err) {
        console.warn("[CloudSync] Failed to mark push applied:", err);
      }
    }

    if (appliedAny) {
      await b.saveStockBalances();
      b.refreshStockUI();
      b.showToast(`📦 تم تحديث بياناتك من الإدارة${lastNote ? " (" + lastNote + ")" : ""} ✅`);
      syncMySnapshotNow();
    }
  }, (err) => {
    console.warn("[CloudSync] Incoming listener error:", err.message || err);
  });
}

// =========================================================================
// ADMIN PANEL UI
// =========================================================================
function injectAdminModal() {
  if (document.getElementById("cloudAdminModal")) return;

  const style = document.createElement("style");
  style.textContent = `
    #cloudAdminModal {
      display: none; position: fixed; inset: 0; z-index: 9998;
      background: rgba(10, 14, 24, 0.78); backdrop-filter: blur(4px);
      align-items: center; justify-content: center; padding: 12px;
    }
    #cloudAdminModal.open { display: flex; }
    .ca-box {
      background: var(--surface, #fff); color: var(--ink, #111);
      border: 1px solid var(--line, #cbd5e1); border-radius: 16px;
      width: 100%; max-width: 920px; max-height: 92vh;
      display: flex; flex-direction: column; overflow: hidden;
      box-shadow: 0 20px 50px rgba(0,0,0,0.45);
    }
    .ca-head {
      display: flex; align-items: center; justify-content: space-between;
      padding: 14px 18px; border-bottom: 1px solid var(--line, #e2e8f0);
      background: var(--surface-alt, rgba(14,107,92,0.08));
    }
    .ca-head h3 { margin: 0; font-size: 16px; font-weight: 800; }
    .ca-body { padding: 16px; overflow-y: auto; flex: 1; }
    .ca-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(250px, 1fr)); gap: 10px; }
    .ca-card {
      border: 1px solid var(--line, #cbd5e1); border-radius: 12px;
      padding: 12px; cursor: pointer; background: var(--surface, #fff);
      transition: border-color 0.15s, transform 0.12s;
    }
    .ca-card:hover { border-color: var(--brand, #0E6B5C); transform: translateY(-2px); }
    .ca-dot { display: inline-block; width: 9px; height: 9px; border-radius: 50%; margin-left: 6px; }
    .ca-dot.on { background: #22c55e; box-shadow: 0 0 6px #22c55e; }
    .ca-dot.off { background: #94a3b8; }
    .ca-tabs { display: flex; gap: 6px; flex-wrap: wrap; margin: 10px 0 14px; }
    .ca-tab {
      padding: 7px 14px; border-radius: 9px; border: 1px solid var(--line, #cbd5e1);
      background: transparent; color: var(--ink, #111); cursor: pointer; font-weight: 700; font-size: 13px;
    }
    .ca-tab.active { background: var(--brand, #0E6B5C); color: #fff; border-color: var(--brand, #0E6B5C); }
    .ca-table { width: 100%; border-collapse: collapse; font-size: 13px; margin-top: 8px; }
    .ca-table th, .ca-table td {
      padding: 7px 8px; border-bottom: 1px solid var(--line-subtle, #e2e8f0); text-align: right;
    }
    .ca-table th { background: var(--surface-alt, rgba(0,0,0,0.04)); font-weight: 800; }
    .ca-btn {
      padding: 8px 14px; border-radius: 9px; border: 1px solid var(--line, #cbd5e1);
      background: var(--surface, #fff); color: var(--ink, #111); cursor: pointer; font-weight: 700; font-size: 13px;
    }
    .ca-btn.primary { background: var(--brand, #0E6B5C); color: #fff; border: none; }
    .ca-btn.danger { background: #ef4444; color: #fff; border: none; }
    .ca-input {
      padding: 8px 10px; border-radius: 8px; border: 1px solid var(--line, #cbd5e1);
      background: var(--surface, #fff); color: var(--ink, #111); font-size: 13px;
    }
    .ca-badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 700; }
    .ca-badge.pending { background: rgba(245,158,11,0.18); color: #d97706; }
    .ca-badge.applied { background: rgba(34,197,94,0.18); color: #16a34a; }
    .ca-row { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin-bottom: 10px; }
  `;
  document.head.appendChild(style);

  const modal = document.createElement("div");
  modal.id = "cloudAdminModal";
  modal.innerHTML = `
    <div class="ca-box">
      <div class="ca-head">
        <h3>👑 لوحة الإدارة ومتابعة المندوبين (لايف)</h3>
        <div style="display:flex;gap:8px;align-items:center;">
          <button type="button" class="ca-btn" id="caSyncNowBtn" title="تحديث بيانات هذا الجهاز للسحابة">🔄 مزامنة جهازي</button>
          <button type="button" class="ca-btn" id="caCloseBtn">✕ إغلاق</button>
        </div>
      </div>
      <div class="ca-body" id="caBody"></div>
    </div>
  `;
  document.body.appendChild(modal);

  document.getElementById("caCloseBtn").onclick = closeAdminModal;
  document.getElementById("caSyncNowBtn").onclick = async () => {
    await syncMySnapshotNow();
    getBridge()?.showToast("تمت مزامنة بيانات جهازك مع السحابة ✅");
  };
  modal.addEventListener("click", (e) => { if (e.target === modal) closeAdminModal(); });
}

function openAdminModal() {
  injectAdminModal();
  document.getElementById("cloudAdminModal").classList.add("open");
  if (!db) {
    document.getElementById("caBody").innerHTML = `<p style="color:#ef4444;font-weight:700;">⚠️ تعذّر الاتصال بـ Firebase — تأكد من وجود اتصال بالإنترنت.</p>`;
    return;
  }
  if (!adminUnlocked) {
    renderPinScreen();
  } else {
    startDevicesListener();
    renderDevicesList();
  }
}

function closeAdminModal() {
  const m = document.getElementById("cloudAdminModal");
  if (m) m.classList.remove("open");
  if (unsubUserPushes) { unsubUserPushes(); unsubUserPushes = null; }
}

async function getAdminPin() {
  try {
    const snap = await getDoc(doc(db, "config", "admin"));
    if (snap.exists() && snap.data().pin) return String(snap.data().pin);
  } catch (e) {}
  return DEFAULT_ADMIN_PIN;
}

function renderPinScreen() {
  const body = document.getElementById("caBody");
  body.innerHTML = `
    <div style="max-width:340px;margin:28px auto;text-align:center;">
      <div style="font-size:38px;margin-bottom:8px;">🔐</div>
      <h4 style="margin:0 0 12px;">أدخل رمز الإدارة (PIN)</h4>
      <input type="password" id="caPinInput" class="ca-input" placeholder="أدخل الرمز..." style="width:100%;text-align:center;font-size:18px;margin-bottom:10px;" />
      <button type="button" class="ca-btn primary" id="caPinSubmit" style="width:100%;">دخول لوحة الإدارة</button>
      <div id="caPinErr" style="color:#ef4444;font-size:12px;margin-top:8px;"></div>
    </div>
  `;
  const inp = document.getElementById("caPinInput");
  setTimeout(() => inp.focus(), 60);
  const submit = async () => {
    const expected = await getAdminPin();
    if (inp.value.trim() === expected) {
      adminUnlocked = true;
      startDevicesListener();
      renderDevicesList();
    } else {
      document.getElementById("caPinErr").textContent = "❌ الرمز غير صحيح";
    }
  };
  document.getElementById("caPinSubmit").onclick = submit;
  inp.onkeydown = (e) => { if (e.key === "Enter") submit(); };
}

function startDevicesListener() {
  if (unsubDevices) return;
  unsubDevices = onSnapshot(collection(db, "devices"), (snap) => {
    allDevicesCache = snap.docs.map((d) => d.data());
    allDevicesCache.sort((a, b) => (b.lastSeenMs || 0) - (a.lastSeenMs || 0));
    if (document.getElementById("cloudAdminModal")?.classList.contains("open") && adminUnlocked) {
      if (selectedDeviceId) {
        renderUserDetail(selectedDeviceId, window.__CA_ACTIVE_TAB__ || "stock");
      } else {
        renderDevicesList();
      }
    }
  });
}

function fmtAgo(ms) {
  if (!ms) return "غير معروف";
  const sec = Math.floor((Date.now() - ms) / 1000);
  if (sec < 60) return "الآن";
  if (sec < 3600) return `منذ ${Math.floor(sec / 60)} دقيقة`;
  if (sec < 86400) return `منذ ${Math.floor(sec / 3600)} ساعة`;
  return new Date(ms).toLocaleDateString("ar-EG");
}

function renderDevicesList() {
  selectedDeviceId = null;
  if (unsubUserPushes) { unsubUserPushes(); unsubUserPushes = null; }
  const body = document.getElementById("caBody");

  const cards = allDevicesCache.map((d) => {
    const online = d.lastSeenMs && (Date.now() - d.lastSeenMs) < 5 * 60 * 1000;
    const isMe = d.deviceId === myDeviceId;
    return `
      <div class="ca-card" data-dev="${d.deviceId}">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
          <strong style="font-size:15px;">
            <span class="ca-dot ${online ? "on" : "off"}"></span>${d.deviceName || "بدون اسم"} ${isMe ? "(جهازك)" : ""}
          </strong>
          <span style="font-size:11px;opacity:0.7;">${fmtAgo(d.lastSeenMs)}</span>
        </div>
        <div style="font-size:12px;opacity:0.85;margin-bottom:6px;">🏪 ${d.inventory || "مخزون رئيسي"}</div>
        <div style="display:flex;gap:12px;font-size:12px;flex-wrap:wrap;">
          <span>📦 الرصيد: <b>${d.totalDozens ?? 0}</b> دستة</span>
          <span>📋 الفواتير: <b>${d.invoicesCount ?? 0}</b></span>
          <span>📱 كاش: <b>${d.vfCashDebt ?? 0}</b> ج.م</span>
        </div>
      </div>
    `;
  }).join("");

  body.innerHTML = `
    <div class="ca-row" style="justify-content:space-between;">
      <div><strong>المندوبون والأجهزة المتصلة (${allDevicesCache.length})</strong> — اضغط على أي يوزر لعرض شاشته أو رفع كميات له:</div>
      <button type="button" class="ca-btn" id="caChangePinBtn" style="font-size:12px;">🔑 تغيير رمز الإدارة</button>
    </div>
    <div class="ca-grid">${cards || '<p style="opacity:0.7;">جاري تحميل الأجهزة... (أو اضغط "مزامنة جهازي" فوق للتجربة)</p>'}</div>
  `;

  body.querySelectorAll(".ca-card").forEach((el) => {
    el.onclick = () => {
      pendingDraftItems = [];
      renderUserDetail(el.dataset.dev, "stock");
    };
  });

  document.getElementById("caChangePinBtn").onclick = async () => {
    const newPin = prompt("أدخل رمز الإدارة الجديد (4 أرقام أو أكثر):");
    if (!newPin || newPin.trim().length < 4) return;
    await setDoc(doc(db, "config", "admin"), { pin: newPin.trim(), updatedAt: serverTimestamp() }, { merge: true });
    getBridge()?.showToast("تم تغيير رمز الإدارة بنجاح ✅");
  };
}

function renderUserDetail(deviceId, activeTab = "stock") {
  selectedDeviceId = deviceId;
  window.__CA_ACTIVE_TAB__ = activeTab;
  const user = allDevicesCache.find((d) => d.deviceId === deviceId);
  if (!user) { renderDevicesList(); return; }

  const body = document.getElementById("caBody");
  body.innerHTML = `
    <div class="ca-row" style="justify-content:space-between;">
      <div>
        <button type="button" class="ca-btn" id="caBackBtn">➡️ رجوع للقائمة</button>
        <strong style="margin-right:10px;font-size:15px;">👤 ${user.deviceName}</strong>
        <span style="font-size:12px;opacity:0.75;">(${user.inventory || "مخزون رئيسي"} · آخر ظهور: ${fmtAgo(user.lastSeenMs)})</span>
      </div>
      <button type="button" class="ca-btn primary" id="caImpersonateBtn" style="background:linear-gradient(135deg,#b91c1c,#d97706);">🎭 الدخول بحساب هذا المندوب</button>
    </div>
    <div class="ca-tabs">
      <button type="button" class="ca-tab ${activeTab === "stock" ? "active" : ""}" data-tab="stock">📦 مخزون اليوزر (لايف)</button>
      <button type="button" class="ca-tab ${activeTab === "invoices" ? "active" : ""}" data-tab="invoices">📋 فواتير اليوزر (${user.invoicesCount || 0})</button>
      <button type="button" class="ca-tab ${activeTab === "push" ? "active" : ""}" data-tab="push">🚀 رفع كميات لليوزر</button>
    </div>
    <div id="caTabContent"></div>
  `;

  document.getElementById("caBackBtn").onclick = renderDevicesList;
  document.getElementById("caImpersonateBtn").onclick = () => enterImpersonation(user);
  body.querySelectorAll(".ca-tab").forEach((btn) => {
    btn.onclick = () => renderUserDetail(deviceId, btn.dataset.tab);
  });

  if (activeTab === "stock") renderUserStockTab(user);
  else if (activeTab === "invoices") renderUserInvoicesTab(user);
  else renderUserPushTab(user);
}

function renderUserStockTab(user) {
  const wrap = document.getElementById("caTabContent");
  const balances = user.stockBalances || {};
  const entries = Object.entries(balances).sort((a, b) => (parseFloat(b[1]) || 0) - (parseFloat(a[1]) || 0));

  wrap.innerHTML = `
    <div class="ca-row">
      <input type="text" id="caStockSearch" class="ca-input" placeholder="🔍 بحث باسم الصنف..." style="flex:1;min-width:200px;" />
      <label style="font-size:12px;display:flex;align-items:center;gap:4px;">
        <input type="checkbox" id="caOnlyNonZero" checked /> إظهار الأصناف التي بها رصيد فقط
      </label>
    </div>
    <div id="caStockTableWrap"></div>
  `;

  const draw = () => {
    const q = (document.getElementById("caStockSearch").value || "").trim().toLowerCase();
    const onlyPos = document.getElementById("caOnlyNonZero").checked;
    const filtered = entries.filter(([name, qty]) => {
      if (onlyPos && !(parseFloat(qty) > 0)) return false;
      if (q && !name.toLowerCase().includes(q)) return false;
      return true;
    });
    const rows = filtered.map(([name, qty], i) => `
      <tr>
        <td>${i + 1}</td>
        <td><b>${name}</b></td>
        <td>${qty} دستة</td>
      </tr>
    `).join("");
    document.getElementById("caStockTableWrap").innerHTML = `
      <table class="ca-table">
        <thead><tr><th>#</th><th>الصنف</th><th>الرصيد عند اليوزر</th></tr></thead>
        <tbody>${rows || '<tr><td colspan="3" style="text-align:center;opacity:0.7;">لا توجد أصناف مطابقة</td></tr>'}</tbody>
      </table>
    `;
  };
  document.getElementById("caStockSearch").oninput = draw;
  document.getElementById("caOnlyNonZero").onchange = draw;
  draw();
}

function renderUserInvoicesTab(user) {
  const wrap = document.getElementById("caTabContent");
  const invs = user.recentInvoices || [];
  if (!invs.length) {
    wrap.innerHTML = `<p style="opacity:0.75;">لا توجد فواتير مسجلة لهذا اليوزر حتى الآن.</p>`;
    return;
  }
  const rows = invs.map((inv) => {
    const itemsTxt = (inv.items || []).map((it) => `${it.name || it.product || ""} (${it.qty || 0})`).join("، ");
    return `
      <tr>
        <td>#${inv.number || inv.id || ""}</td>
        <td>${inv.type || ""}</td>
        <td><b>${inv.customer || inv.party || "-"}</b></td>
        <td>${inv.grandTotal ?? inv.total ?? 0}</td>
        <td style="font-size:11px;max-width:280px;">${itemsTxt}</td>
      </tr>
    `;
  }).join("");
  wrap.innerHTML = `
    <table class="ca-table">
      <thead><tr><th>رقم</th><th>النوع</th><th>العميل</th><th>الإجمالي</th><th>الأصناف</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
  `;
}

function renderUserPushTab(user) {
  const wrap = document.getElementById("caTabContent");
  const b = getBridge();
  const catalogNames = (b?.getProducts() || []).map((p) => p.name);
  const optionsHtml = catalogNames.map((n) => `<option value="${n.replace(/"/g, "&quot;")}">`).join("");

  wrap.innerHTML = `
    <div style="border:1px solid var(--line,#cbd5e1);border-radius:12px;padding:12px;margin-bottom:14px;">
      <div class="ca-row">
        <label class="ca-btn" style="cursor:pointer;">
          📊 استيراد كميات من شيت إكسيل (.xlsx)
          <input type="file" id="caExcelFile" accept=".xlsx,.xls,.csv" style="display:none;" />
        </label>
        <span style="font-size:12px;opacity:0.75;">أو أضف أصناف يدوياً تحت:</span>
      </div>
      <div class="ca-row">
        <input list="caCatalogList" id="caAddName" class="ca-input" placeholder="اسم الصنف من الكتالوج..." style="flex:2;min-width:190px;" />
        <datalist id="caCatalogList">${optionsHtml}</datalist>
        <input type="number" step="any" id="caAddQty" class="ca-input" placeholder="الكمية (دستة)" style="width:120px;" />
        <button type="button" class="ca-btn" id="caAddItemBtn">+ إضافة للقائمة</button>
      </div>
      <div id="caDraftWrap"></div>
      <div class="ca-row" style="margin-top:10px;">
        <select id="caPushMode" class="ca-input">
          <option value="add">➕ إضافة الكميات على رصيد اليوزر الحالي</option>
          <option value="set">🔄 استبدال رصيد الأصناف بالكميات الجديدة</option>
        </select>
        <input type="text" id="caPushNote" class="ca-input" placeholder="ملاحظة لليوزر (مثلاً: بضاعة يوم 30/11)" style="flex:1;min-width:180px;" />
        <button type="button" class="ca-btn primary" id="caSendPushBtn">🚀 إرسال الكميات الآن</button>
      </div>
    </div>
    <h4 style="margin:0 0 6px;font-size:14px;">📜 سجل الكميات المرسلة لهذا اليوزر (مباشر)</h4>
    <div id="caPushHistoryWrap"><p style="opacity:0.7;font-size:12px;">جاري التحميل...</p></div>
  `;

  const drawDraft = () => {
    const dw = document.getElementById("caDraftWrap");
    if (!pendingDraftItems.length) {
      dw.innerHTML = `<div style="font-size:12px;opacity:0.7;padding:4px 0;">القائمة فارغة — ارفع شيت إكسيل أو أضف أصناف يدوياً.</div>`;
      return;
    }
    const rows = pendingDraftItems.map((it, idx) => `
      <tr>
        <td>${idx + 1}</td>
        <td><b>${it.name}</b></td>
        <td>${it.qty}</td>
        <td><button type="button" class="ca-btn" data-rm="${idx}" style="padding:2px 8px;">✕</button></td>
      </tr>
    `).join("");
    dw.innerHTML = `
      <table class="ca-table">
        <thead><tr><th>#</th><th>الصنف</th><th>الكمية</th><th>حذف</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    `;
    dw.querySelectorAll("button[data-rm]").forEach((btn) => {
      btn.onclick = () => {
        pendingDraftItems.splice(parseInt(btn.dataset.rm, 10), 1);
        drawDraft();
      };
    });
  };
  drawDraft();

  document.getElementById("caAddItemBtn").onclick = () => {
    const name = document.getElementById("caAddName").value.trim();
    const qty = parseFloat(document.getElementById("caAddQty").value);
    if (!name || isNaN(qty)) return;
    pendingDraftItems.push({ name, qty });
    document.getElementById("caAddName").value = "";
    document.getElementById("caAddQty").value = "";
    drawDraft();
  };

  document.getElementById("caExcelFile").onchange = async (e) => {
    const file = e.target.files?.[0];
    if (!file || typeof window.XLSX === "undefined") return;
    const buf = await file.arrayBuffer();
    const wb = window.XLSX.read(buf, { type: "array" });
    // Prefer aggregated sheet if present, else first sheet
    const sheetName = wb.SheetNames.find((s) => s.includes("ملخص") || s.includes("مجمع")) || wb.SheetNames[0];
    const rows = window.XLSX.utils.sheet_to_json(wb.Sheets[sheetName], { header: 1 });
    if (rows.length < 2) return;

    const header = rows[0].map((h) => String(h || "").trim());
    let nameCol = header.findIndex((h) => h.includes("صنف") || h.includes("منتج") || h.toLowerCase().includes("name"));
    let qtyCol = header.findIndex((h) => h.includes("إجمالي") || h.includes("اجمالي") || h.includes("كمي") || h.toLowerCase().includes("qty"));
    if (nameCol < 0) nameCol = 0;
    if (qtyCol < 0) qtyCol = 1;

    const normMap = new Map();
    catalogNames.forEach((n) => normMap.set(b.normAr(n), n));

    let added = 0;
    for (let r = 1; r < rows.length; r++) {
      const row = rows[r];
      if (!row) continue;
      const rawName = String(row[nameCol] || "").trim();
      const qty = parseFloat(row[qtyCol]);
      if (!rawName || rawName.includes("الإجمالي") || rawName.includes("اجمالي") || isNaN(qty) || qty === 0) continue;
      const matched = normMap.get(b.normAr(rawName)) || rawName;
      pendingDraftItems.push({ name: matched, qty });
      added++;
    }
    e.target.value = "";
    drawDraft();
    b?.showToast(`تم قراءة ${added} صنف من الإكسيل بنجاح ✅`);
  };

  document.getElementById("caSendPushBtn").onclick = async () => {
    if (!pendingDraftItems.length) {
      b?.showToast("أضف صنف واحد على الأقل قبل الإرسال");
      return;
    }
    const itemsObj = {};
    for (const it of pendingDraftItems) {
      itemsObj[it.name] = (itemsObj[it.name] || 0) + it.qty;
    }
    const mode = document.getElementById("caPushMode").value;
    const note = document.getElementById("caPushNote").value.trim();

    await addDoc(collection(db, "devices", user.deviceId, "stock_pushes"), {
      mode,
      items: itemsObj,
      note,
      status: "pending",
      createdAt: serverTimestamp(),
      createdAtMs: Date.now()
    });
    pendingDraftItems = [];
    drawDraft();
    document.getElementById("caPushNote").value = "";
    b?.showToast(`🚀 تم إرسال الكميات إلى ${user.deviceName} بنجاح!`);
  };

  // Live push history for this user
  if (unsubUserPushes) unsubUserPushes();
  const q = query(
    collection(db, "devices", user.deviceId, "stock_pushes"),
    orderBy("createdAtMs", "desc"),
    limit(15)
  );
  unsubUserPushes = onSnapshot(q, (snap) => {
    const hw = document.getElementById("caPushHistoryWrap");
    if (!hw) return;
    if (snap.empty) {
      hw.innerHTML = `<p style="opacity:0.7;font-size:12px;">لم يتم إرسال أي كميات لهذا اليوزر بعد.</p>`;
      return;
    }
    const rows = snap.docs.map((d) => {
      const p = d.data();
      const count = Object.keys(p.items || {}).length;
      const modeLbl = p.mode === "set" ? "استبدال (=)" : "إضافة (+)";
      const badge = p.status === "applied"
        ? `<span class="ca-badge applied">✅ تم الاستلام</span>`
        : `<span class="ca-badge pending">⏳ قيد الانتظار</span>`;
      return `
        <tr>
          <td>${fmtAgo(p.createdAtMs)}</td>
          <td>${modeLbl} · ${count} صنف</td>
          <td>${p.note || "-"}</td>
          <td>${badge}</td>
        </tr>
      `;
    }).join("");
    hw.innerHTML = `
      <table class="ca-table">
        <thead><tr><th>الوقت</th><th>التفاصيل</th><th>ملاحظة</th><th>الحالة</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    `;
  });
}

// =========================================================================
// BOOTSTRAP
// =========================================================================
function initCloudAdmin() {
  myDeviceId = getOrCreateDeviceId();
  renderImpersonationBanner();

  // Secret trigger: tap/click the Sayyad logo 5 times within 2.5s to open Admin Panel
  const logoTrigger = document.querySelector(".topbar-logo") || document.querySelector(".topbar-brand");
  if (logoTrigger) {
    let tapCount = 0;
    let tapTimer = null;
    logoTrigger.addEventListener("click", () => {
      tapCount++;
      clearTimeout(tapTimer);
      if (tapCount >= 5) {
        tapCount = 0;
        openAdminModal();
      } else {
        tapTimer = setTimeout(() => { tapCount = 0; }, 2500);
      }
    });
  }

  try {
    const app = initializeApp(firebaseConfig);
    db = getFirestore(app);
    window.__SAYYAD_CLOUD_SYNC__ = scheduleSync;
    window.__SAYYAD_CHECK_REP_NAME__ = async (candidateName) => {
      const b = getBridge();
      if (!db || !b) return { taken: false, offline: true };
      try {
        const targetNorm = b.normAr(candidateName);
        if (!targetNorm) return { taken: false };
        const snap = await getDocs(collection(db, "devices"));
        for (const d of snap.docs) {
          const data = d.data();
          if (!data || d.id === myDeviceId) continue;
          if (b.normAr(data.deviceName || "") === targetNorm) {
            return { taken: true, existingName: data.deviceName };
          }
        }
        return { taken: false };
      } catch (e) {
        return { taken: false, offline: true };
      }
    };

    // Initial snapshot + live listener for incoming stock pushes
    setTimeout(() => {
      syncMySnapshotNow();
      listenForIncomingStockPushes();
    }, 1500);

    // Periodic heartbeat every 90s while tab is active
    setInterval(() => {
      if (document.visibilityState === "visible") syncMySnapshotNow();
    }, 90000);
  } catch (e) {
    console.warn("[CloudSync] Firebase init failed (offline?):", e);
  }
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", initCloudAdmin);
} else {
  initCloudAdmin();
}

