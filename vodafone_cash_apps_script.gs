// Google Apps Script — محفظة فودافون كاش
// شيت مستقل لكل مندوب + منع التكرار تماماً + دعم حذف الحركة من الشيت عند حذفها من التطبيق

function sanitizeSheetName_(name) {
  var clean = String(name || "").replace(/[\\\/\?\*\[\]\:]/g, " ").replace(/\s+/g, " ").trim();
  if (!clean) clean = "بدون اسم";
  return clean.substring(0, 95);
}

function getOrCreateRepSheet_(ss, sheetName) {
  var sheet = ss.getSheetByName(sheetName);
  if (!sheet) {
    sheet = ss.insertSheet(sheetName);
    sheet.setRightToLeft(true);
    sheet.appendRow([
      "التاريخ",
      "الوقت",
      "المندوب",
      "المخزن",
      "نوع الحركة",
      "المبلغ",
      "البيان",
      "المديونية بعد الحركة",
      "المعرّف"
    ]);
    sheet.getRange(1, 1, 1, 9)
      .setFontWeight("bold")
      .setBackground("#d93025")
      .setFontColor("#ffffff")
      .setHorizontalAlignment("center");
    sheet.setFrozenRows(1);
  }
  return sheet;
}

function findRowByTxId_(sheet, txId) {
  if (!txId || sheet.getLastRow() <= 1) return -1;
  var existingIds = sheet.getRange(2, 9, sheet.getLastRow() - 1, 1).getValues();
  for (var i = 0; i < existingIds.length; i++) {
    if (String(existingIds[i][0]).trim() === txId) {
      return i + 2; // 1-indexed sheet row
    }
  }
  return -1;
}

function doPost(e) {
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(10000);
    var data = JSON.parse(e.postData.contents);
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var repSheetName = sanitizeSheetName_(data.deviceName);
    var txId = String(data.id || "").trim();

    // Handle delete action so sheet stays in sync when a rep deletes a row
    if (data.action === "delete") {
      var targetSheet = ss.getSheetByName(repSheetName);
      if (targetSheet) {
        var rowIdx = findRowByTxId_(targetSheet, txId);
        if (rowIdx > 1) {
          targetSheet.deleteRow(rowIdx);
          return ContentService
            .createTextOutput(JSON.stringify({ ok: true, deleted: true, sheet: repSheetName }))
            .setMimeType(ContentService.MimeType.JSON);
        }
      }
      return ContentService
        .createTextOutput(JSON.stringify({ ok: true, deleted: false, sheet: repSheetName }))
        .setMimeType(ContentService.MimeType.JSON);
    }

    var sheet = getOrCreateRepSheet_(ss, repSheetName);

    // Prevent duplicates by transaction ID (column 9)
    if (findRowByTxId_(sheet, txId) > 1) {
      return ContentService
        .createTextOutput(JSON.stringify({ ok: true, duplicate: true, sheet: repSheetName }))
        .setMimeType(ContentService.MimeType.JSON);
    }

    var typeAr = data.type === "receive" ? "استلام (+)" : "إرسال (-)";
    var signedAmount = data.type === "receive" ? Number(data.amount) : -Number(data.amount);

    sheet.appendRow([
      data.dateStr || "",
      data.timeStr || "",
      data.deviceName || "",
      data.inventory || "",
      typeAr,
      signedAmount,
      data.note || "",
      Number(data.balanceAfter || 0),
      txId
    ]);

    return ContentService
      .createTextOutput(JSON.stringify({ ok: true, sheet: repSheetName }))
      .setMimeType(ContentService.MimeType.JSON);
  } catch (err) {
    return ContentService
      .createTextOutput(JSON.stringify({ ok: false, error: String(err) }))
      .setMimeType(ContentService.MimeType.JSON);
  } finally {
    try { lock.releaseLock(); } catch (_) {}
  }
}

function doGet() {
  return ContentService
    .createTextOutput(JSON.stringify({ ok: true, service: "Vodafone Cash Wallet Sync (Per-Rep + Delete)" }))
    .setMimeType(ContentService.MimeType.JSON);
}
