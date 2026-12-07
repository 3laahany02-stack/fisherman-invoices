// Google Apps Script for the dedicated Vodafone Cash Wallet Google Sheet
// Deduplicated by transaction ID (column 9) with LockService so rows NEVER repeat!

function doPost(e) {
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(10000);
    var data = JSON.parse(e.postData.contents);
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var sheetName = "محفظة فودافون كاش";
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
      sheet.getRange(1, 1, 1, 9).setFontWeight("bold").setBackground("#d93025").setFontColor("#ffffff");
    }

    // Prevent duplicates: check if data.id already exists in column 9 (المعرّف)
    var txId = String(data.id || "").trim();
    if (txId && sheet.getLastRow() > 1) {
      var existingIds = sheet.getRange(2, 9, sheet.getLastRow() - 1, 1).getValues();
      for (var i = 0; i < existingIds.length; i++) {
        if (String(existingIds[i][0]).trim() === txId) {
          return ContentService
            .createTextOutput(JSON.stringify({ ok: true, duplicate: true }))
            .setMimeType(ContentService.MimeType.JSON);
        }
      }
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
      .createTextOutput(JSON.stringify({ ok: true }))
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
    .createTextOutput(JSON.stringify({ ok: true, service: "Vodafone Cash Wallet Sync" }))
    .setMimeType(ContentService.MimeType.JSON);
}
