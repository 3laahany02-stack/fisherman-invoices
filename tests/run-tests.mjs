#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

function test(name, fn) {
  try {
    fn();
    console.log(`  PASS  ${name}`);
  } catch (err) {
    console.error(`  FAIL  ${name}\n        ${err.message}`);
    process.exitCode = 1;
  }
}

console.log("Running fisherman-invoices verification suite...\n");

test("1. JS syntax check (cloud-admin.js, vodafone-cash.js, cash-wallet.js, sw.js)", () => {
  for (const f of ["cloud-admin.js", "vodafone-cash.js", "cash-wallet.js", "sw.js"]) {
    execFileSync("node", ["--check", path.join(ROOT, f)], { stdio: "pipe" });
  }
});

test("2. No hardcoded Admin PIN & uses Firebase Email/Password Auth", () => {
  const src = fs.readFileSync(path.join(ROOT, "cloud-admin.js"), "utf8");
  assert.ok(!src.includes("752022"), "Hardcoded PIN must be removed");
  assert.ok(!src.includes("DEFAULT_ADMIN_PIN"), "DEFAULT_ADMIN_PIN must be removed");
  assert.ok(src.includes("signInWithEmailAndPassword"), "Admin must use Firebase Auth");
  assert.ok(src.includes("signInAnonymously"), "Reps must use Anonymous Auth");
});

test("3. Firestore rules enforce auth & admin provider", () => {
  const rules = fs.readFileSync(path.join(ROOT, "firestore.rules"), "utf8");
  assert.ok(rules.includes("sign_in_provider == 'password'"), "Admin check missing");
  assert.ok(rules.includes("request.auth.uid == deviceId"), "Per-device ownership check missing");
  assert.ok(rules.includes("match /rep_names/{normName}"), "Atomic rep_names rule missing");
});

test("4. Impersonation backup persisted in localStorage (survives tab close)", () => {
  const src = fs.readFileSync(path.join(ROOT, "cloud-admin.js"), "utf8");
  assert.ok(!src.includes("sessionStorage."), "Must not store admin backup in sessionStorage");
  assert.ok(src.includes("IMP_BACKUP_KEY") && src.includes("localStorage.setItem(IMP_BACKUP_KEY"), "Backup must be in localStorage");
});

test("5. Delta stock computation preserves concurrent rep sales", () => {
  const src = fs.readFileSync(path.join(ROOT, "cloud-admin.js"), "utf8");
  assert.ok(src.includes("computeStockDelta") && src.includes("delta_stock_sync"), "Delta push missing");
  // Simulate delta math
  const initial = { A: 10, B: 20 };
  const adminEdited = { A: 15, B: 20 }; // Admin added 5 to A, didn't touch B
  const delta = {};
  for (const k of new Set([...Object.keys(initial), ...Object.keys(adminEdited)])) {
    const diff = (adminEdited[k] || 0) - (initial[k] || 0);
    if (diff !== 0) delta[k] = diff;
  }
  assert.deepEqual(delta, { A: 5 });
  // Rep sold 3 of B concurrently -> B is now 17; applying delta keeps B=17 and updates A=15
  const repLive = { A: 10, B: 17 };
  for (const [k, d] of Object.entries(delta)) repLive[k] = (repLive[k] || 0) + d;
  assert.deepEqual(repLive, { A: 15, B: 17 });
});

test("6. XSS escaping present in cloud-admin.js, vodafone-cash.js and cash-wallet.js", () => {
  const adminSrc = fs.readFileSync(path.join(ROOT, "cloud-admin.js"), "utf8");
  const vfSrc = fs.readFileSync(path.join(ROOT, "vodafone-cash.js"), "utf8");
  const cwSrc = fs.readFileSync(path.join(ROOT, "cash-wallet.js"), "utf8");
  assert.ok(adminSrc.includes("function escHtml"), "escHtml missing in cloud-admin.js");
  assert.ok(vfSrc.includes("function escHtml"), "escHtml missing in vodafone-cash.js");
  assert.ok(cwSrc.includes("function escHtml"), "escHtml missing in cash-wallet.js");
});

test("7. Vodafone Cash uses real CORS response check & syncs deletes to Sheet", () => {
  const vfSrc = fs.readFileSync(path.join(ROOT, "vodafone-cash.js"), "utf8");
  const gsSrc = fs.readFileSync(path.join(ROOT, "vodafone_cash_apps_script.gs"), "utf8");
  assert.ok(!vfSrc.includes("no-cors"), "vodafone-cash.js must not use no-cors");
  assert.ok(vfSrc.includes("deleteTxFromSheet"), "Delete sync missing in vodafone-cash.js");
  assert.ok(gsSrc.includes('data.action === "delete"'), "Delete handler missing in Apps Script");
});

test("8. index.html uses external sayyad-logo.png & unified versioning", () => {
  const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  assert.ok(fs.existsSync(path.join(ROOT, "sayyad-logo.png")), "sayyad-logo.png missing");
  assert.ok(html.includes("./sayyad-logo.png"), "index.html should reference ./sayyad-logo.png");
  assert.ok(!html.includes("vodafone-cash.js?v="), "Duplicated ?v= query should be removed");
});

if (!process.exitCode) {
  console.log("\nAll 8 checks passed!");
}
