// Google Apps Script for the dedicated Vodafone Cash Wallet Google Sheet
// 1. Open a new Google Sheet -> Extensions -> Apps Script
// 2. Paste this entire code -> Save
// 3. Deploy -> New deployment -> Web app -> Execute as: Me -> Who has access: Anyone
// 4. Copy the Web App URL and paste it in the app's Vodafone Cash sheet settings (or VFCASH_SHEET_URL)

function doPost(e) {
  try {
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
      data.id || ""
    ]);

    return ContentService
      .createTextOutput(JSON.stringify({ ok: true }))
      .setMimeType(ContentService.MimeType.JSON);
  } catch (err) {
    return ContentService
      .createTextOutput(JSON.stringify({ ok: false, error: String(err) }))
      .setMimeType(ContentService.MimeType.JSON);
  }
}

function doGet() {
  return ContentService
    .createTextOutput(JSON.stringify({ ok: true, service: "Vodafone Cash Wallet Sync" }))
    .setMimeType(ContentService.MimeType.JSON);
}

