// Firebase Real-Time Sync + Secure Admin Control Panel (Firebase Auth + Delta Impersonation)
// Loaded as ES module; fails gracefully when offline so core app is never affected.

import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import {
  getAuth,
  signInAnonymously,
  signInWithEmailAndPassword,
  signOut,
  onAuthStateChanged
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  getFirestore,
  doc,
  setDoc,
  addDoc,
  updateDoc,
  deleteDoc,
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

// Persisted in localStorage (NOT sessionStorage) so closing the tab NEVER loses admin's own data!
const IMP_ID_KEY = "__IMPERSONATING_DEVICE_ID__";
const IMP_NAME_KEY = "__IMPERSONATING_NAME__";
const IMP_BACKUP_KEY = "__ADMIN_ORIGINAL_BACKUP__";
const IMP_INITIAL_STOCK_KEY = "__IMP_INITIAL_STOCK__";
const IMP_INITIAL_PRICES_KEY = "__IMP_INITIAL_PRICES__";

let db = null;
let auth = null;
let myDeviceId = null;
let isAdminUser = false;
let syncTimer = null;
let unsubPending = null;
let unsubDevices = null;
let unsubUserPushes = null;
let allDevicesCache = [];
let selectedDeviceId = null;
let pendingDraftItems = []; // [{name, qty}]

export function escHtml(str) {
  return String(str == null ? "" : str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function isAppStorageKey(k) {
  return !!(k && (
    k.startsWith("local:") ||
    k.startsWith("fisherman_") ||
    k.startsWith("vfcash:") ||
    k.startsWith("cashwallet:") ||
    k.startsWith("customers:") ||
    k === "customer_phones"
  ));
}

function getBridge() {
  return window.__SAYYAD_BRIDGE__ || null;
}

function getImpersonatedId() {
  return localStorage.getItem(IMP_ID_KEY) || null;
}

function getImpersonatedName() {
  return localStorage.getItem(IMP_NAME_KEY) || "";
}

function computeStockDelta(initialStock, currentStock) {
  const delta = {};
  const keys = new Set([
    ...Object.keys(initialStock || {}),
    ...Object.keys(currentStock || {})
  ]);
  for (const k of keys) {
    const oldVal = parseFloat(initialStock?.[k]) || 0;
    const newVal = parseFloat(currentStock?.[k]) || 0;
    const diff = Math.round((newVal - oldVal) * 1000) / 1000;
    if (diff !== 0) delta[k] = diff;
  }
  return delta;
}

function buildPricesMap(products) {
  const map = {};
  if (!Array.isArray(products)) return map;
  products.forEach((p) => {
    const name = String(p && p.name || "").trim();
    if (!name) return;
    map[name] = Math.round((Number(p.price) || 0) * 100) / 100;
  });
  return map;
}

function computePriceDelta(initialPrices, currentPrices) {
  const delta = {};
  const initObj = initialPrices || {};
  const curObj = currentPrices || {};
  for (const [name, rawVal] of Object.entries(curObj)) {
    const curVal = Math.round((Number(rawVal) || 0) * 100) / 100;
    const isNew = !(name in initObj);
    const oldVal = Math.round((Number(initObj[name]) || 0) * 100) / 100;
    if (isNew || (curVal > 0 && Math.abs(curVal - oldVal) > 0.001)) {
      delta[name] = curVal;
    }
  }
  return delta;
}

function enterImpersonation(user) {
  if (!user || !user.deviceId) return;
  if (user.deviceId === myDeviceId && !getImpersonatedId()) {
    getBridge()?.showToast("أنت بالفعل داخل حساب جهازك!");
    return;
  }

  // Backup admin's own localStorage in localStorage (survives tab close / browser restart!)
  if (!localStorage.getItem(IMP_BACKUP_KEY)) {
    const backup = {};
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k !== "theme" && !k.startsWith("__IMP") && k !== IMP_BACKUP_KEY) {
        backup[k] = localStorage.getItem(k);
      }
    }
    localStorage.setItem(IMP_BACKUP_KEY, JSON.stringify(backup));
  }

  // Clear only app data keys (preserve backup & impersonation keys & theme)
  const keysToClear = [];
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k && (k.startsWith("local:") || k.startsWith("fisherman_") || k.startsWith("vfcash:") || k.startsWith("cashwallet:"))) {
      keysToClear.push(k);
    }
  }
  keysToClear.forEach((k) => localStorage.removeItem(k));

  const devName = user.deviceName || "مندوب";
  const invName = user.inventory || "مخزون رئيسي";
  const stockCopy = user.stockBalances || {};

  localStorage.setItem("fisherman_device_name", devName);
  localStorage.setItem("fisherman_user_inventory", invName);
  localStorage.setItem("local:device-settings", JSON.stringify({ deviceName: devName, inventory: invName }));
  localStorage.setItem("local:stock:balances", JSON.stringify(stockCopy));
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
  if (user.cashWalletOpeningSet) {
    localStorage.setItem("cashwallet:opening_balance", String(user.cashWalletOpening ?? 0));
    localStorage.setItem("cashwallet:opening_set", "1");
  }
  if (Array.isArray(user.cashWalletTransactions)) {
    localStorage.setItem("cashwallet:transactions", JSON.stringify(user.cashWalletTransactions));
  }

  localStorage.setItem(IMP_ID_KEY, user.deviceId);
  localStorage.setItem(IMP_NAME_KEY, devName);
  localStorage.setItem(IMP_INITIAL_STOCK_KEY, JSON.stringify(stockCopy));
  if (user.productPrices && typeof user.productPrices === "object") {
    localStorage.setItem(IMP_INITIAL_PRICES_KEY, JSON.stringify(user.productPrices));
  } else {
    localStorage.removeItem(IMP_INITIAL_PRICES_KEY);
  }
  location.reload();
}

function exitImpersonation() {
  const raw = localStorage.getItem(IMP_BACKUP_KEY);
  const keysToClear = [];
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k && (k.startsWith("local:") || k.startsWith("fisherman_") || k.startsWith("vfcash:") || k.startsWith("cashwallet:"))) {
      keysToClear.push(k);
    }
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
  localStorage.removeItem(IMP_BACKUP_KEY);
  localStorage.removeItem(IMP_ID_KEY);
  localStorage.removeItem(IMP_NAME_KEY);
  localStorage.removeItem(IMP_INITIAL_STOCK_KEY);
  localStorage.removeItem(IMP_INITIAL_PRICES_KEY);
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
    <div>🎭 أنت داخل حساب: <span style="text-decoration:underline;">${escHtml(getImpersonatedName())}</span> — التعديلات تُرسل كفرق (Delta) فقط بدون مسح مبيعاته!</div>
    <div style="display:flex;gap:6px;flex-wrap:wrap;">
      <button type="button" id="caImpPushNowBtn" style="background:#16a34a;color:#fff;border:none;border-radius:8px;padding:6px 12px;font-weight:800;cursor:pointer;font-size:12px;">🚀 إرسال التعديلات لموبايله الآن</button>
      <button type="button" id="caImpExitBtn" style="background:#fff;color:#991b1b;border:none;border-radius:8px;padding:6px 12px;font-weight:800;cursor:pointer;font-size:12px;">↩️ خروج والرجوع لحسابي</button>
    </div>
  `;
  document.body.prepend(banner);
  document.getElementById("caImpExitBtn").onclick = exitImpersonation;
  document.getElementById("caImpPushNowBtn").onclick = async () => {
    const sent = await pushImpersonatedDeltaToUser({ showAutoToast: false });
    if (sent) getBridge()?.showToast("🚀 تم إرسال فروق المخزون والأسعار لموبايل المندوب بأمان!");
    else getBridge()?.showToast("لا توجد تعديلات جديدة في المخزون أو الأسعار لإرسالها (كل التعديلات اتبعتت بالفعل ✅)");
  };

  // Capture initial prices baseline on first load if rep doc didn't have productPrices yet
  if (!localStorage.getItem(IMP_INITIAL_PRICES_KEY)) {
    const b = getBridge();
    if (b && typeof b.getProducts === "function") {
      localStorage.setItem(IMP_INITIAL_PRICES_KEY, JSON.stringify(buildPricesMap(b.getProducts())));
    }
  }
}

async function pushImpersonatedDeltaToUser({ showAutoToast = false } = {}) {
  const impId = getImpersonatedId();
  const b = getBridge();
  if (!db || !impId || !b || !isAdminUser) return false;
  try {
    const currentStock = { ...(b.getStockBalances() || {}) };
    let initialStock = {};
    try { initialStock = JSON.parse(localStorage.getItem(IMP_INITIAL_STOCK_KEY) || "{}"); } catch (e) {}

    const currentPrices = buildPricesMap(b.getProducts());
    let initialPrices = null;
    try {
      const rawP = localStorage.getItem(IMP_INITIAL_PRICES_KEY);
      if (rawP) initialPrices = JSON.parse(rawP);
    } catch (e) {}
    if (!initialPrices) {
      initialPrices = { ...currentPrices };
      localStorage.setItem(IMP_INITIAL_PRICES_KEY, JSON.stringify(initialPrices));
    }

    const stockDelta = computeStockDelta(initialStock, currentStock);
    const priceDelta = computePriceDelta(initialPrices, currentPrices);
    const hasStockDelta = Object.keys(stockDelta).length > 0;
    const hasPriceDelta = Object.keys(priceDelta).length > 0;
    if (!hasStockDelta && !hasPriceDelta) return false;

    await addDoc(collection(db, "devices", impId, "stock_pushes"), {
      kind: "delta_stock_sync",
      mode: "add",
      items: stockDelta,
      prices: priceDelta,
      note: hasStockDelta && hasPriceDelta
        ? "تعديل مخزون وأسعار من الإدارة"
        : (hasPriceDelta ? "تحديث أسعار وأصناف من الإدارة" : "تعديل مخزون من الإدارة"),
      status: "pending",
      createdAt: serverTimestamp(),
      createdAtMs: Date.now()
    });

    // Advance baselines so we never re-send the same delta twice
    localStorage.setItem(IMP_INITIAL_STOCK_KEY, JSON.stringify(currentStock));
    localStorage.setItem(IMP_INITIAL_PRICES_KEY, JSON.stringify(currentPrices));
    if (showAutoToast) {
      b.showToast("🚀 تم إرسال تعديلات المخزون والأسعار لموبايل المندوب تلقائياً!");
    }
    return true;
  } catch (e) {
    console.warn("[CloudSync] Delta push error:", e);
    return false;
  }
}

const utf8Encoder = typeof TextEncoder !== "undefined" ? new TextEncoder() : null;
function utf8ByteLength(str) {
  if (!str) return 0;
  if (utf8Encoder) return utf8Encoder.encode(str).length;
  return str.length * 2;
}

function stripHeavyFields(arr, maxCount, maxBytes = 400000) {
  if (!Array.isArray(arr)) return [];
  const out = [];
  let totalBytes = 2;
  const limit = Math.min(arr.length, maxCount);
  for (let i = 0; i < limit; i++) {
    const copy = { ...arr[i] };
    if (copy.receiptImage && copy.receiptImage.length > 500) copy.receiptImage = "[image]";
    if (copy.image && copy.image.length > 500) copy.image = "[image]";
    // Measure real UTF-8 bytes + Firestore map overhead so Arabic docs never exceed 1MB
    const size = utf8ByteLength(JSON.stringify(copy)) + 160;
    if (out.length > 0 && totalBytes + size > maxBytes) break;
    out.push(copy);
    totalBytes += size;
  }
  return out;
}

function packWalletTransactions(allTx, rawOpening, maxCount = 500, maxBytes = 85000) {
  const list = Array.isArray(allTx) ? allTx : [];
  const kept = stripHeavyFields(list, maxCount, maxBytes);
  let effectiveOpening = parseFloat(rawOpening) || 0;
  if (kept.length < list.length) {
    for (let i = kept.length; i < list.length; i++) {
      const tx = list[i];
      const amt = parseFloat(tx && tx.amount) || 0;
      if (tx && tx.type === "receive") effectiveOpening += amt;
      else effectiveOpening -= amt;
    }
  }
  return {
    transactions: kept,
    opening: Math.round(effectiveOpening * 100) / 100
  };
}

let lastDailyBackupMs = 0;

function isLocalDeviceEmpty(b, invoices, payments, vfAll, cwAll) {
  const savedName = (localStorage.getItem("fisherman_device_name") || "").trim();
  if (savedName) return false;
  if (Array.isArray(invoices) && invoices.length > 0) return false;
  if (Array.isArray(payments) && payments.length > 0) return false;
  if (Array.isArray(vfAll) && vfAll.length > 0) return false;
  if (Array.isArray(cwAll) && cwAll.length > 0) return false;
  if (localStorage.getItem("vfcash:opening_set") === "1") return false;
  if (localStorage.getItem("cashwallet:opening_set") === "1") return false;
  const stockBalances = b.getStockBalances() || {};
  for (const v of Object.values(stockBalances)) {
    if (parseFloat(v)) return false;
  }
  const openingBalances = b.getOpeningBalances() || {};
  for (const v of Object.values(openingBalances)) {
    if (parseFloat(v)) return false;
  }
  return true;
}

function hasMeaningfulCloudData(data) {
  if (!data || typeof data !== "object") return false;
  if (data.deviceName && data.deviceName !== "جهاز بدون اسم") return true;
  if ((data.invoicesCount || 0) > 0) return true;
  if ((data.totalDozens || 0) !== 0) return true;
  if ((data.vfCashCount || 0) > 0 || data.vfCashOpeningSet) return true;
  if ((data.cashWalletCount || 0) > 0 || data.cashWalletOpeningSet) return true;
  return false;
}

function applySnapshotToLocalStorage(snapData) {
  const keysToClear = [];
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k && (k.startsWith("local:") || k.startsWith("fisherman_") || k.startsWith("vfcash:") || k.startsWith("cashwallet:"))) {
      keysToClear.push(k);
    }
  }
  keysToClear.forEach((k) => localStorage.removeItem(k));

  const devName = snapData.deviceName || "مندوب";
  const invName = snapData.inventory || "مخزون رئيسي";
  localStorage.setItem("fisherman_device_name", devName);
  localStorage.setItem("fisherman_user_inventory", invName);
  localStorage.setItem("local:device-settings", JSON.stringify({ deviceName: devName, inventory: invName }));
  localStorage.setItem("local:stock:balances", JSON.stringify(snapData.stockBalances || {}));
  localStorage.setItem("local:stock:opening_balances", JSON.stringify(snapData.openingBalances || {}));

  const counters = { sale: 0, purchase: 0, transfer: 0, return: 0 };
  if (Array.isArray(snapData.recentInvoices)) {
    for (const inv of snapData.recentInvoices) {
      if (inv && inv.id) {
        localStorage.setItem("local:invoice:" + inv.id, JSON.stringify(inv));
        const m = String(inv.number || "").match(/(\d+)$/);
        if (m && inv.type && counters[inv.type] !== undefined) {
          counters[inv.type] = Math.max(counters[inv.type], parseInt(m[1], 10) || 0);
        }
      }
    }
  }
  localStorage.setItem("local:invoice-counter", JSON.stringify(counters));

  if (Array.isArray(snapData.recentPayments)) {
    for (const pay of snapData.recentPayments) {
      if (pay && pay.id) localStorage.setItem("local:payment:" + pay.id, JSON.stringify(pay));
    }
  }
  if (snapData.vfCashOpeningSet) {
    localStorage.setItem("vfcash:opening_balance", String(snapData.vfCashOpening ?? 0));
    localStorage.setItem("vfcash:opening_set", "1");
  }
  if (Array.isArray(snapData.vfCashTransactions)) {
    localStorage.setItem("vfcash:transactions", JSON.stringify(snapData.vfCashTransactions));
  }
  if (snapData.cashWalletOpeningSet) {
    localStorage.setItem("cashwallet:opening_balance", String(snapData.cashWalletOpening ?? 0));
    localStorage.setItem("cashwallet:opening_set", "1");
  }
  if (Array.isArray(snapData.cashWalletTransactions)) {
    localStorage.setItem("cashwallet:transactions", JSON.stringify(snapData.cashWalletTransactions));
  }
}

async function maybeSaveDailyBackup(payload) {
  if (!db || !myDeviceId || !hasMeaningfulCloudData(payload)) return;
  const now = Date.now();
  // Throttle daily backup writes to once every 30 minutes per session
  if (now - lastDailyBackupMs < 30 * 60 * 1000) return;
  try {
    const dateKey = new Date().toLocaleDateString("en-CA"); // YYYY-MM-DD
    const backupRef = doc(db, "devices", myDeviceId, "daily_backups", dateKey);
    await setDoc(backupRef, {
      ...payload,
      backupDate: dateKey,
      savedAtMs: now
    });
    lastDailyBackupMs = now;

    // Once per day, prune daily backups older than the latest 7 days
    if (localStorage.getItem("__SAYYAD_PRUNED_DAY__") !== dateKey) {
      localStorage.setItem("__SAYYAD_PRUNED_DAY__", dateKey);
      const snap = await getDocs(collection(db, "devices", myDeviceId, "daily_backups"));
      const ids = snap.docs.map((d) => d.id).sort().reverse();
      if (ids.length > 7) {
        for (const oldId of ids.slice(7)) {
          deleteDoc(doc(db, "devices", myDeviceId, "daily_backups", oldId)).catch(() => {});
        }
      }
    }
  } catch (e) {
    // Fails silently if daily_backups rule isn't published yet — never disrupts core sync
    console.warn("[CloudSync] Daily backup skipped:", e.message || e);
  }
}

async function syncMySnapshotNow() {
  const b = getBridge();
  if (!db || !myDeviceId || !b || getImpersonatedId()) return;
  try {
    const invoices = await b.listInvoices();
    const payments = await b.listPayments();
    const vfAll = window.__SAYYAD_VFCASH__ ? window.__SAYYAD_VFCASH__.getTransactions() : [];
    const cwAll = window.__SAYYAD_CASH__ ? window.__SAYYAD_CASH__.getTransactions() : [];
    const devRef = doc(db, "devices", myDeviceId);

    // SHIELD 1: Never overwrite a populated cloud backup if localStorage was unexpectedly wiped!
    if (isLocalDeviceEmpty(b, invoices, payments, vfAll, cwAll)) {
      try {
        const existing = await getDoc(devRef);
        if (existing.exists() && hasMeaningfulCloudData(existing.data())) {
          applySnapshotToLocalStorage(existing.data());
          b.showToast("🛡️ تم اكتشاف مسح بيانات الجهاز واسترجاعها تلقائياً من السحابة! جاري التحديث...");
          setTimeout(() => location.reload(), 900);
          return;
        }
      } catch (guardErr) {
        console.warn("[CloudSync] Empty-local guard check skipped:", guardErr.message || guardErr);
      }
      // Brand new device with nothing yet — wait until rep enters their name/data before writing
      return;
    }

    const deviceName = b.getDeviceName() || "جهاز بدون اسم";
    const inventory = b.getUserInventory() || "مخزون رئيسي";
    const stockBalances = { ...(b.getStockBalances() || {}) };
    const openingBalances = { ...(b.getOpeningBalances() || {}) };

    let totalDozens = 0;
    for (const v of Object.values(stockBalances)) {
      const n = parseFloat(v);
      if (!isNaN(n)) totalDozens += n;
    }

    const vfRawOpening = window.__SAYYAD_VFCASH__ ? window.__SAYYAD_VFCASH__.getOpening() : 0;
    const cwRawOpening = window.__SAYYAD_CASH__ ? window.__SAYYAD_CASH__.getOpening() : 0;

    const buildPayload = (invBytes, payBytes, walletMax, walletBytes) => {
      const vfPack = packWalletTransactions(vfAll, vfRawOpening, walletMax, walletBytes);
      const cwPack = packWalletTransactions(cwAll, cwRawOpening, walletMax, walletBytes);
      return {
        deviceId: myDeviceId,
        deviceName,
        inventory,
        stockBalances,
        openingBalances,
        productPrices: buildPricesMap(b.getProducts()),
        totalDozens: Math.round(totalDozens * 100) / 100,
        invoicesCount: invoices.length,
        recentInvoices: stripHeavyFields(invoices, 1500, invBytes),
        paymentsCount: payments.length,
        recentPayments: stripHeavyFields(payments, 500, payBytes),
        vfCashDebt: window.__SAYYAD_VFCASH__ ? window.__SAYYAD_VFCASH__.getDebt() : 0,
        vfCashCount: vfAll.length,
        vfCashOpeningSet: localStorage.getItem("vfcash:opening_set") === "1",
        vfCashOpening: vfPack.opening,
        vfCashTransactions: vfPack.transactions,
        cashWalletDebt: window.__SAYYAD_CASH__ ? window.__SAYYAD_CASH__.getDebt() : 0,
        cashWalletCount: cwAll.length,
        cashWalletOpeningSet: localStorage.getItem("cashwallet:opening_set") === "1",
        cashWalletOpening: cwPack.opening,
        cashWalletTransactions: cwPack.transactions,
        lastSeen: serverTimestamp(),
        lastSeenMs: Date.now()
      };
    };

    let savedPayload = buildPayload(400000, 75000, 500, 85000);
    try {
      await setDoc(devRef, savedPayload);
    } catch (firstErr) {
      console.warn("[CloudSync] Full snapshot failed, retrying compact payload:", firstErr.message || firstErr);
      savedPayload = buildPayload(140000, 25000, 120, 35000);
      await setDoc(devRef, savedPayload);
    }

    // SHIELD 2: Automatic daily cloud backup (keeps last 7 days per device)
    maybeSaveDailyBackup(savedPayload);
  } catch (e) {
    console.warn("[CloudSync] Snapshot sync skipped:", e.message || e);
  }
}

function scheduleSync() {
  if (!db) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => {
    if (getImpersonatedId()) pushImpersonatedDeltaToUser({ showAutoToast: true });
    else syncMySnapshotNow();
  }, 1200);
}

function listenForIncomingStockPushes() {
  if (!db || !myDeviceId || getImpersonatedId()) return;
  if (unsubPending) { unsubPending(); unsubPending = null; }
  const pushesRef = collection(db, "devices", myDeviceId, "stock_pushes");
  const q = query(pushesRef, where("status", "==", "pending"));

  unsubPending = onSnapshot(q, async (snap) => {
    const b = getBridge();
    if (!b || snap.empty) return;

    let appliedAny = false;
    let totalItemsApplied = 0;
    let catalogChanged = false;
    let lastNote = "";

    for (const docSnap of snap.docs) {
      const data = docSnap.data();
      if (!data || data.status !== "pending") continue;

      if (data.mode === "full_restore" && data.snapshot) {
        applySnapshotToLocalStorage(data.snapshot);

        try {
          await updateDoc(docSnap.ref, {
            status: "applied",
            appliedAt: serverTimestamp(),
            appliedAtMs: Date.now()
          });
        } catch (err) {
          console.warn("[CloudSync] Failed to mark restore applied:", err);
        }

        b.showToast("♻️ تم استرجاع جميع بياناتك من السحابة بنجاح! جاري تحديث الصفحة...");
        setTimeout(() => location.reload(), 900);
        return;
      }

      if (data.prices && typeof data.prices === "object") {
        for (const [rawName, rawPrice] of Object.entries(data.prices)) {
          const priceNum = parseFloat(rawPrice);
          if (typeof b.upsertProduct === "function") {
            b.upsertProduct(rawName, isNaN(priceNum) ? 0 : priceNum);
            catalogChanged = true;
            if (!data.items || !(rawName in data.items)) totalItemsApplied++;
          }
        }
      }

      if (data.items) {
        const mode = data.mode === "set" ? "set" : "add";
        const balances = b.getStockBalances();
        const catalog = b.getProducts();
        const normMap = new Map();
        catalog.forEach((p) => normMap.set(b.normAr(p.name), p.name));

        for (const [rawName, rawQty] of Object.entries(data.items)) {
          const qty = parseFloat(rawQty);
          if (isNaN(qty)) continue;
          let matchedName = balances[rawName] !== undefined
            ? rawName
            : (normMap.get(b.normAr(rawName)) || rawName);
          if (!normMap.has(b.normAr(matchedName)) && typeof b.upsertProduct === "function") {
            const pVal = data.prices && data.prices[rawName] != null ? parseFloat(data.prices[rawName]) : 0;
            matchedName = b.upsertProduct(rawName, isNaN(pVal) ? 0 : pVal) || rawName;
            normMap.set(b.normAr(matchedName), matchedName);
            catalogChanged = true;
          }
          const cur = parseFloat(balances[matchedName]) || 0;
          const nextVal = mode === "set" ? qty : Math.round((cur + qty) * 1000) / 1000;
          b.setStockBalance(matchedName, nextVal);
          totalItemsApplied++;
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
      if (catalogChanged && typeof b.saveProductsCatalog === "function") {
        await b.saveProductsCatalog();
      }
      await b.saveStockBalances();
      b.refreshStockUI();
      b.showToast(`📦 تم تحديث ${totalItemsApplied} صنف من الإدارة${lastNote ? " (" + lastNote + ")" : ""} ✅`);
      syncMySnapshotNow();
    }
  }, (err) => {
    console.warn("[CloudSync] Incoming listener error:", err.message || err);
  });
}

// =========================================================================
// ATOMIC UNIQUE REP NAME CHECK & RESERVATION (rep_names/{normName})
// =========================================================================
async function checkAndReserveRepName(candidateName) {
  const b = getBridge();
  if (!db || !b || !myDeviceId) return { taken: false, offline: true };
  try {
    const norm = b.normAr(candidateName).replace(/[\/\.#$\[\]]/g, "_");
    if (!norm) return { taken: false };
    const ref = doc(db, "rep_names", norm);
    const snap = await getDoc(ref);
    if (snap.exists()) {
      const ownerUid = snap.data().ownerUid;
      if (ownerUid && ownerUid !== myDeviceId) {
        return { taken: true, existingName: snap.data().deviceName || candidateName };
      }
    }
    // Release previous name if this device changed its name
    const prevName = b.getDeviceName();
    if (prevName) {
      const prevNorm = b.normAr(prevName).replace(/[\/\.#$\[\]]/g, "_");
      if (prevNorm && prevNorm !== norm) {
        deleteDoc(doc(db, "rep_names", prevNorm)).catch(() => {});
      }
    }
    await setDoc(ref, {
      ownerUid: myDeviceId,
      deviceName: candidateName,
      updatedAt: serverTimestamp()
    }, { merge: true });
    return { taken: false };
  } catch (e) {
    // If permission denied on create, another user already owns that doc
    if (e && String(e.code || "").includes("permission-denied")) {
      return { taken: true, existingName: candidateName };
    }
    return { taken: false, offline: true };
  }
}

// =========================================================================
// FULL LOCAL JSON BACKUP & RESTORE (protects reps if browser cache clears)
// =========================================================================
function exportFullLocalBackup() {
  const dump = { exportedAt: new Date().toISOString(), app: "fisherman-invoices", data: {} };
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (isAppStorageKey(k)) {
      dump.data[k] = localStorage.getItem(k);
    }
  }
  const blob = new Blob([JSON.stringify(dump, null, 2)], { type: "application/json;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `sayyad_backup_${new Date().toLocaleDateString("en-CA")}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
  getBridge()?.showToast("تم تنزيل نسخة احتياطية كاملة من بياناتك ✅");
}

async function importFullLocalBackup(file) {
  if (!file) return;
  try {
    const txt = await file.text();
    const parsed = JSON.parse(txt);
    if (!parsed || parsed.app !== "fisherman-invoices" || typeof parsed.data !== "object") {
      getBridge()?.showToast("⚠️ ملف النسخة الاحتياطية غير صالح");
      return;
    }
    if (!confirm("سيتم استعادة جميع الفواتير والمخزون وفودافون كاش من هذا الملف. متأكد؟")) return;
    for (const [k, v] of Object.entries(parsed.data)) {
      if (isAppStorageKey(k)) {
        localStorage.setItem(k, v);
      }
    }
    location.reload();
  } catch (e) {
    getBridge()?.showToast("⚠️ تعذّر قراءة ملف النسخة الاحتياطية");
  }
}

// =========================================================================
// ADMIN PANEL UI (Firebase Email/Password Auth + XSS-Safe Rendering)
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
        <h3>👑 لوحة الإدارة ومتابعة المندوبين</h3>
        <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">
          <button type="button" class="ca-btn" id="caBackupBtn" title="تنزيل نسخة احتياطية كاملة JSON">💾 نسخة احتياطية</button>
          <label class="ca-btn" style="cursor:pointer;" title="استعادة نسخة احتياطية JSON">
            📂 استعادة
            <input type="file" id="caRestoreInput" accept=".json" style="display:none;" />
          </label>
          <button type="button" class="ca-btn" id="caSyncNowBtn">🔄 مزامنة</button>
          <button type="button" class="ca-btn" id="caCloseBtn">✕ إغلاق</button>
        </div>
      </div>
      <div class="ca-body" id="caBody"></div>
    </div>
  `;
  document.body.appendChild(modal);

  document.getElementById("caCloseBtn").onclick = closeAdminModal;
  document.getElementById("caBackupBtn").onclick = exportFullLocalBackup;
  document.getElementById("caRestoreInput").onchange = (e) => importFullLocalBackup(e.target.files?.[0]);
  document.getElementById("caSyncNowBtn").onclick = async () => {
    await syncMySnapshotNow();
    getBridge()?.showToast("تمت مزامنة بيانات جهازك ✅");
  };
  modal.addEventListener("click", (e) => { if (e.target === modal) closeAdminModal(); });
}

function openAdminModal() {
  injectAdminModal();
  document.getElementById("cloudAdminModal").classList.add("open");
  if (!db || !auth) {
    document.getElementById("caBody").innerHTML = `<p style="color:#ef4444;font-weight:700;">⚠️ تعذّر الاتصال بـ Firebase — تأكد من الاتصال بالإنترنت.</p>`;
    return;
  }
  if (!isAdminUser) {
    renderAdminLoginScreen();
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

function renderAdminLoginScreen() {
  const body = document.getElementById("caBody");
  body.innerHTML = `
    <div style="max-width:360px;margin:24px auto;text-align:center;">
      <div style="font-size:38px;margin-bottom:8px;">🔐</div>
      <h4 style="margin:0 0 6px;">تسجيل دخول الإدارة (Firebase Auth)</h4>
      <p style="font-size:12px;opacity:0.75;margin:0 0 14px;">دخول آمن بحساب الأدمن الخاص بك</p>
      <input type="email" id="caEmailInput" class="ca-input" placeholder="الإيميل..." style="width:100%;margin-bottom:8px;direction:ltr;" />
      <input type="password" id="caPassInput" class="ca-input" placeholder="كلمة المرور..." style="width:100%;margin-bottom:10px;direction:ltr;" />
      <button type="button" class="ca-btn primary" id="caLoginBtn" style="width:100%;">دخول لوحة الإدارة</button>
      <div id="caLoginErr" style="color:#ef4444;font-size:12px;margin-top:8px;"></div>
    </div>
  `;
  const emailEl = document.getElementById("caEmailInput");
  const passEl = document.getElementById("caPassInput");
  setTimeout(() => emailEl.focus(), 60);

  const doLogin = async () => {
    const email = emailEl.value.trim();
    const pass = passEl.value;
    const errEl = document.getElementById("caLoginErr");
    if (!email || !pass) {
      errEl.textContent = "⚠️ أدخل الإيميل وكلمة المرور";
      return;
    }
    errEl.textContent = "جاري التحقق...";
    try {
      await signInWithEmailAndPassword(auth, email, pass);
      isAdminUser = true;
      startDevicesListener();
      renderDevicesList();
    } catch (e) {
      errEl.textContent = "❌ بيانات الدخول غير صحيحة (تأكد من تفعيل Email/Password وإضافة حسابك في Firebase Auth)";
    }
  };
  document.getElementById("caLoginBtn").onclick = doLogin;
  passEl.onkeydown = (e) => { if (e.key === "Enter") doLogin(); };
}

function startDevicesListener() {
  if (unsubDevices) return;
  unsubDevices = onSnapshot(collection(db, "devices"), (snap) => {
    allDevicesCache = snap.docs.map((d) => d.data());
    allDevicesCache.sort((a, b) => (b.lastSeenMs || 0) - (a.lastSeenMs || 0));
    if (document.getElementById("cloudAdminModal")?.classList.contains("open") && isAdminUser) {
      if (selectedDeviceId) {
        renderUserDetail(selectedDeviceId, window.__CA_ACTIVE_TAB__ || "stock");
      } else {
        renderDevicesList();
      }
    }
  }, (err) => {
    console.warn("[CloudSync] Admin devices listener error:", err.message || err);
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
      <div class="ca-card" data-dev="${escHtml(d.deviceId)}">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
          <strong style="font-size:15px;">
            <span class="ca-dot ${online ? "on" : "off"}"></span>${escHtml(d.deviceName || "بدون اسم")} ${isMe ? "(جهازك)" : ""}
          </strong>
          <span style="font-size:11px;opacity:0.7;">${escHtml(fmtAgo(d.lastSeenMs))}</span>
        </div>
        <div style="font-size:12px;opacity:0.85;margin-bottom:6px;">🏪 ${escHtml(d.inventory || "مخزون رئيسي")}</div>
        <div style="display:flex;gap:12px;font-size:12px;flex-wrap:wrap;">
          <span>📦 الرصيد: <b>${escHtml(d.totalDozens ?? 0)}</b> دستة</span>
          <span>📋 الفواتير: <b>${escHtml(d.invoicesCount ?? 0)}</b></span>
          <span>📱 كاش: <b>${escHtml(d.vfCashDebt ?? 0)}</b> ج.م</span>
          <span>💰 نقدي: <b>${escHtml(d.cashWalletDebt ?? 0)}</b> ج.م</span>
        </div>
      </div>
    `;
  }).join("");

  body.innerHTML = `
    <div class="ca-row" style="justify-content:space-between;">
      <div><strong>المندوبون والأجهزة المتصلة (${allDevicesCache.length})</strong> — اضغط على أي يوزر لعرض شاشته أو الدخول بحسابه:</div>
      <div style="display:flex;gap:6px;flex-wrap:wrap;">
        <button type="button" class="ca-btn primary" id="caFleetBackupBtn" style="font-size:12px;">💾 باك أب لكل المندوبين</button>
        <button type="button" class="ca-btn" id="caLogoutBtn" style="font-size:12px;color:#dc2626;">🚪 تسجيل خروج الإدارة</button>
      </div>
    </div>
    <div class="ca-grid">${cards || '<p style="opacity:0.7;">جاري تحميل الأجهزة...</p>'}</div>
  `;

  body.querySelectorAll(".ca-card").forEach((el) => {
    el.onclick = () => {
      pendingDraftItems = [];
      renderUserDetail(el.dataset.dev, "stock");
    };
  });

  document.getElementById("caFleetBackupBtn").onclick = () => {
    if (!allDevicesCache.length) {
      getBridge()?.showToast("لا توجد أجهزة لتحميل نسخة احتياطية منها");
      return;
    }
    const dump = {
      exportedAt: new Date().toISOString(),
      app: "fisherman-invoices-fleet-backup",
      devicesCount: allDevicesCache.length,
      devices: allDevicesCache
    };
    const blob = new Blob([JSON.stringify(dump, null, 2)], { type: "application/json;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `sayyad_ALL_REPS_backup_${new Date().toLocaleDateString("en-CA")}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
    getBridge()?.showToast(`💾 تم تنزيل باك أب شامل لـ ${allDevicesCache.length} مندوب/جهاز ✅`);
  };

  document.getElementById("caLogoutBtn").onclick = async () => {
    if (unsubDevices) { unsubDevices(); unsubDevices = null; }
    isAdminUser = false;
    await signOut(auth);
    await signInAnonymously(auth).catch(() => {});
    renderAdminLoginScreen();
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
        <strong style="margin-right:10px;font-size:15px;">👤 ${escHtml(user.deviceName)}</strong>
        <span style="font-size:12px;opacity:0.75;">(${escHtml(user.inventory || "مخزون رئيسي")} · آخر ظهور: ${escHtml(fmtAgo(user.lastSeenMs))})</span>
      </div>
      <button type="button" class="ca-btn primary" id="caImpersonateBtn" style="background:linear-gradient(135deg,#b91c1c,#d97706);">🎭 الدخول بحساب هذا المندوب</button>
    </div>
    <div class="ca-tabs">
      <button type="button" class="ca-tab ${activeTab === "stock" ? "active" : ""}" data-tab="stock">📦 مخزون اليوزر (لايف)</button>
      <button type="button" class="ca-tab ${activeTab === "invoices" ? "active" : ""}" data-tab="invoices">📋 فواتير اليوزر (${escHtml(user.invoicesCount || 0)})</button>
      <button type="button" class="ca-tab ${activeTab === "push" ? "active" : ""}" data-tab="push">🚀 رفع كميات لليوزر</button>
      <button type="button" class="ca-tab ${activeTab === "restore" ? "active" : ""}" data-tab="restore">♻️ استرجاع لجهاز جديد</button>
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
  else if (activeTab === "restore") renderUserRestoreTab(user);
  else renderUserPushTab(user);
}

function renderUserRestoreTab(sourceUser) {
  const wrap = document.getElementById("caTabContent");
  // Allow restoring to the SAME device (e.g. from yesterday's daily backup) OR any other device
  const targets = [...allDevicesCache].sort((a, b) => {
    if (a.deviceId === sourceUser.deviceId) return -1;
    if (b.deviceId === sourceUser.deviceId) return 1;
    return (b.lastSeenMs || 0) - (a.lastSeenMs || 0);
  });

  const optionsHtml = targets.length
    ? targets.map((d) => {
        const isSame = d.deviceId === sourceUser.deviceId;
        return `<option value="${escHtml(d.deviceId)}">${isSame ? "📱 نفس الجهاز: " : ""}${escHtml(d.deviceName || "جهاز بدون اسم")} — (${escHtml(d.invoicesCount || 0)} فاتورة · آخر ظهور: ${escHtml(fmtAgo(d.lastSeenMs))})</option>`;
      }).join("")
    : `<option value="">لا توجد أجهزة متصلة حالياً</option>`;

  const backupMap = { live: sourceUser };

  wrap.innerHTML = `
    <div style="border:1px solid var(--line,#cbd5e1);border-radius:12px;padding:14px;">
      <h4 style="margin:0 0 8px;font-size:15px;">♻️ استرجاع بيانات "${escHtml(sourceUser.deviceName)}" (النسخة الحية أو باك أب يومي)</h4>
      <p style="font-size:12.5px;opacity:0.85;line-height:1.6;margin:0 0 12px;">
        • لو بيانات المندوب اتمسحت أو غيّر موبايله: خليه يفتح التطبيق بأي اسم مؤقت واختار جهازه الجديد تحت.<br>
        • لو مسح أو صفّر بياناته بالغلط النهاردة: اختار <b>باك أب يوم سابق</b> ورجّعه على <b>نفس الجهاز</b>!
      </p>
      <div class="ca-row" style="margin-bottom:8px;">
        <label style="font-size:12px;font-weight:700;min-width:110px;">📦 اختر النسخة:</label>
        <select id="caRestoreSourceSelect" class="ca-input" style="flex:1;min-width:220px;">
          <option value="live">🟢 النسخة الحالية (لايف) — ${escHtml((sourceUser.recentInvoices || []).length)} فاتورة · ${escHtml(sourceUser.totalDozens ?? 0)} دستة</option>
        </select>
      </div>
      <div class="ca-row" style="margin-bottom:10px;">
        <label style="font-size:12px;font-weight:700;min-width:110px;">📱 الجهاز المستهدف:</label>
        <select id="caRestoreTargetSelect" class="ca-input" style="flex:1;min-width:220px;">
          ${optionsHtml}
        </select>
        <button type="button" class="ca-btn primary" id="caSendRestoreBtn" ${targets.length ? "" : "disabled"}>♻️ استرجاع البيانات الآن</button>
      </div>
      <div id="caDailyBackupStatus" style="font-size:11.5px;opacity:0.75;">⏳ جاري فحص النسخ الاحتياطية اليومية...</div>
    </div>
  `;

  // Load daily_backups subcollection (last 7 days)
  getDocs(collection(db, "devices", sourceUser.deviceId, "daily_backups"))
    .then((snap) => {
      const sel = document.getElementById("caRestoreSourceSelect");
      const st = document.getElementById("caDailyBackupStatus");
      if (!sel || !st) return;
      const docs = snap.docs
        .map((d) => ({ id: d.id, data: d.data() }))
        .sort((a, b) => b.id.localeCompare(a.id));
      if (!docs.length) {
        st.textContent = "ℹ️ لا توجد نسخ يومية محفوظة بعد لهذا الجهاز (تُحفظ تلقائياً عند اتصال المندوب بالإنترنت).";
        return;
      }
      docs.forEach((item) => {
        backupMap[item.id] = item.data;
        const opt = document.createElement("option");
        opt.value = item.id;
        opt.textContent = `📅 باك أب يوم ${item.id} — ${(item.data.recentInvoices || []).length} فاتورة · ${item.data.totalDozens ?? 0} دستة · كاش ${item.data.vfCashDebt ?? 0}`;
        sel.appendChild(opt);
      });
      st.textContent = `✅ متاح ${docs.length} نسخة يومية محمية لهذا المندوب.`;
    })
    .catch(() => {
      const st = document.getElementById("caDailyBackupStatus");
      if (st) st.textContent = "ℹ️ فعّل قاعدة daily_backups في Firestore Rules لتفعيل النسخ اليومية.";
    });

  const btn = document.getElementById("caSendRestoreBtn");
  if (btn) {
    btn.onclick = async () => {
      const targetId = document.getElementById("caRestoreTargetSelect")?.value;
      const sourceKey = document.getElementById("caRestoreSourceSelect")?.value || "live";
      const chosenSnap = backupMap[sourceKey] || sourceUser;
      if (!targetId) return;
      const targetUser = allDevicesCache.find((d) => d.deviceId === targetId);
      const srcLabel = sourceKey === "live" ? "النسخة الحالية" : `باك أب يوم ${sourceKey}`;
      const ok = confirm(`هل أنت متأكد من استرجاع (${srcLabel}) لـ "${chosenSnap.deviceName || sourceUser.deviceName}" إلى الجهاز "${targetUser?.deviceName || targetId}"؟\nسيتم استبدال البيانات الحالية على الجهاز المستهدف.`);
      if (!ok) return;

      btn.disabled = true;
      btn.textContent = "جاري إرسال الاسترجاع...";
      try {
        const vfPack = packWalletTransactions(chosenSnap.vfCashTransactions || [], chosenSnap.vfCashOpening ?? 0, 500, 80000);
        const cwPack = packWalletTransactions(chosenSnap.cashWalletTransactions || [], chosenSnap.cashWalletOpening ?? 0, 500, 80000);
        const snapshot = {
          deviceName: chosenSnap.deviceName || sourceUser.deviceName || "مندوب",
          inventory: chosenSnap.inventory || "مخزون رئيسي",
          stockBalances: chosenSnap.stockBalances || {},
          openingBalances: chosenSnap.openingBalances || {},
          recentInvoices: stripHeavyFields(chosenSnap.recentInvoices || [], 1500, 380000),
          recentPayments: stripHeavyFields(chosenSnap.recentPayments || [], 400, 70000),
          vfCashOpeningSet: !!chosenSnap.vfCashOpeningSet,
          vfCashOpening: vfPack.opening,
          vfCashTransactions: vfPack.transactions,
          cashWalletOpeningSet: !!chosenSnap.cashWalletOpeningSet,
          cashWalletOpening: cwPack.opening,
          cashWalletTransactions: cwPack.transactions
        };

        await addDoc(collection(db, "devices", targetId, "stock_pushes"), {
          mode: "full_restore",
          snapshot,
          note: `استرجاع (${srcLabel}) — ${snapshot.deviceName}`,
          status: "pending",
          createdAt: serverTimestamp(),
          createdAtMs: Date.now()
        });

        // Transfer rep_names ownership to the restored target device so the name stays reserved for them
        const b = getBridge();
        if (b && snapshot.deviceName) {
          const norm = b.normAr(snapshot.deviceName).replace(/[\/\.#$\[\]]/g, "_");
          if (norm) {
            await setDoc(doc(db, "rep_names", norm), {
              ownerUid: targetId,
              deviceName: snapshot.deviceName,
              updatedAt: serverTimestamp()
            }, { merge: true }).catch(() => {});
          }
        }

        getBridge()?.showToast(`✅ تم إرسال استرجاع كامل (${srcLabel}) لبيانات "${snapshot.deviceName}" بنجاح!`);
      } catch (e) {
        console.error("[CloudAdmin] Restore push failed:", e);
        alert("تعذر إرسال الاسترجاع: " + (e.message || e));
      } finally {
        btn.disabled = false;
        btn.textContent = "♻️ استرجاع البيانات الآن";
      }
    };
  }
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
        <td><b>${escHtml(name)}</b></td>
        <td>${escHtml(qty)} دستة</td>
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
        <td>#${escHtml(inv.number || inv.id || "")}</td>
        <td>${escHtml(inv.type || "")}</td>
        <td><b>${escHtml(inv.customer || inv.party || "-")}</b></td>
        <td>${escHtml(inv.grandTotal ?? inv.total ?? 0)}</td>
        <td style="font-size:11px;max-width:280px;">${escHtml(itemsTxt)}</td>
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
  const optionsHtml = catalogNames.map((n) => `<option value="${escHtml(n)}">`).join("");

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
        <td><b>${escHtml(it.name)}</b></td>
        <td>${escHtml(it.qty)}</td>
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
    const sheetName = wb.SheetNames.find((s) => s.includes("ملخص") || s.includes("مجمع")) || wb.SheetNames[0];
    const rows = window.XLSX.utils.sheet_to_json(wb.Sheets[sheetName], { header: 1 });
    if (rows.length < 2) return;

    const header = rows[0].map((h) => String(h || "").trim());
    let nameCol = header.findIndex((h) => h.includes("صنف") || h.includes("منتج") || h.toLowerCase().includes("name"));
    let qtyCol = header.findIndex((h) => h.includes("رصيد") || h.includes("دست") || h.includes("إجمالي") || h.includes("اجمالي") || h.includes("كمي") || h.toLowerCase().includes("qty"));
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
      kind: "admin_push",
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
        : `<span class="ca-badge pending">⏳ قيد الانتظار</span> <button type="button" class="ca-btn ca-cancel-push" data-pid="${escHtml(d.id)}" style="padding:2px 6px;font-size:11px;color:#dc2626;" title="إلغاء هذا الإرسال">✕</button>`;
      return `
        <tr>
          <td>${escHtml(fmtAgo(p.createdAtMs))}</td>
          <td>${escHtml(modeLbl)} · ${count} صنف</td>
          <td>${escHtml(p.note || "-")}</td>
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
    hw.querySelectorAll(".ca-cancel-push").forEach((btn) => {
      btn.onclick = async () => {
        if (!confirm("إلغاء هذا الإرسال قبل استلام المندوب؟")) return;
        await deleteDoc(doc(db, "devices", user.deviceId, "stock_pushes", btn.dataset.pid));
        b?.showToast("تم إلغاء الإرسال ✅");
      };
    });
  });
}

// =========================================================================
// SHARED CUSTOMERS MASTER SYNC (customers_master/shared — Admin writes, Reps read)
// =========================================================================
async function syncSharedCustomersMaster(customersArr) {
  if (!db || !isAdminUser || !Array.isArray(customersArr)) return false;
  try {
    await setDoc(doc(db, "customers_master", "shared"), {
      customers: customersArr,
      updatedAt: serverTimestamp(),
      updatedAtMs: Date.now()
    }, { merge: true });
    return true;
  } catch (e) {
    console.warn("[CloudSync] Shared customers sync failed:", e.message || e);
    return false;
  }
}

function listenForSharedCustomersMaster() {
  if (!db) return;
  onSnapshot(doc(db, "customers_master", "shared"), (snap) => {
    if (!snap.exists()) return;
    const data = snap.data();
    if (data && Array.isArray(data.customers)) {
      try {
        const b = getBridge();
        const normKey = (n) => (b && typeof b.normAr === "function")
          ? b.normAr(n)
          : String(n || "").replace(/\s+/g, " ").trim().toLowerCase();

        // Smart merge: Admin's openingDebt/code/area/phone always win,
        // while rep's locally auto-saved phones are preserved when Admin's phone is empty.
        let localList = [];
        try {
          const parsed = JSON.parse(localStorage.getItem("customers:master") || "[]");
          if (Array.isArray(parsed)) localList = parsed;
        } catch (_) {}
        let phoneMap = {};
        try {
          phoneMap = JSON.parse(localStorage.getItem("customer_phones") || "{}") || {};
        } catch (_) {}

        const localByKey = new Map();
        for (const lc of localList) {
          if (lc && lc.name) localByKey.set(normKey(lc.name), lc);
        }

        const merged = [];
        const seenKeys = new Set();
        for (const cc of data.customers) {
          if (!cc || !cc.name) continue;
          const k = normKey(cc.name);
          seenKeys.add(k);
          const localMatch = localByKey.get(k);
          const cloudPhone = String(cc.phone || "").trim();
          const preservedPhone = cloudPhone || String(localMatch?.phone || phoneMap[k] || "").trim();
          merged.push({ ...cc, phone: preservedPhone });
        }
        // Keep local-only rep customers (with phone/area) not yet in Admin's master list
        for (const lc of localList) {
          if (!lc || !lc.name) continue;
          const k = normKey(lc.name);
          if (!seenKeys.has(k) && (String(lc.phone || "").trim() || String(lc.area || "").trim())) {
            merged.push({ ...lc, openingDebt: 0 });
          }
        }

        localStorage.setItem("customers:master", JSON.stringify(merged));
        window.__SAYYAD_CUSTOMERS__?.invalidateCache?.();
        window.__SAYYAD_CUSTOMERS__?.refreshUI?.();
      } catch (e) {}
    }
  }, (err) => {
    console.warn("[CloudSync] Shared customers listener error:", err.message || err);
  });
}

// =========================================================================
// BOOTSTRAP (Anonymous Auth for Reps + Email/Password Auth for Admin)
// =========================================================================
function initCloudAdmin() {
  if (navigator.storage && typeof navigator.storage.persist === "function") {
    navigator.storage.persist().catch(() => {});
  }
  renderImpersonationBanner();
  window.__SAYYAD_IS_ADMIN__ = () => !!isAdminUser;
  window.__SAYYAD_SYNC_CUSTOMERS__ = syncSharedCustomersMaster;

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
    auth = getAuth(app);
    db = getFirestore(app);
    window.__SAYYAD_CLOUD_SYNC__ = scheduleSync;
    window.__SAYYAD_CHECK_REP_NAME__ = checkAndReserveRepName;

    onAuthStateChanged(auth, async (fbUser) => {
      if (!fbUser) {
        try {
          await signInAnonymously(auth);
        } catch (e) {
          console.warn("[CloudSync] Anonymous auth skipped (enable Anonymous sign-in in Firebase Auth):", e.message || e);
        }
        return;
      }

      myDeviceId = fbUser.uid;
      isAdminUser = !fbUser.isAnonymous;
      window.__SAYYAD_CUSTOMERS__?.refreshUI?.();
      listenForSharedCustomersMaster();

      if (!getImpersonatedId()) {
        setTimeout(() => {
          syncMySnapshotNow();
          listenForIncomingStockPushes();
        }, 1200);
      }
    });

    setInterval(() => {
      if (document.visibilityState === "visible" && myDeviceId && !getImpersonatedId()) {
        syncMySnapshotNow();
      }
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
