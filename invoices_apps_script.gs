/**
 * =========================================================================
 * Google Apps Script — ترحيل الفواتير والسدادات بدون فقدان أو تكرار (الصياد)
 * =========================================================================
 * أضف LockService + فحص invoice.id لمنع التكرار والكتابة المتزامنة:
 * 1. افتح محرر Apps Script الخاص بشيت الفواتير.
 * 2. استخدم الدوال المساعدة بالأسفل داخل doPost(e) (أو استبدل doPost بالكامل).
 * 3. اعمل Deploy > Manage deployments > New version > Deploy (Access: Anyone).
 */

function doPost(e) {
  var lock = LockService.getScriptLock();
  try {
    // انتظار حتى 20 ثانية لمنع تداخل الكتابة بين مندوبين في نفس الثانية
    lock.waitLock(20000);

    var raw = (e && e.postData && e.postData.contents) ? e.postData.contents : "{}";
    var data = JSON.parse(raw);
    var recId = String(data.id || "");
    if (!recId) {
      return jsonOut({ ok: false, error: "missing id" });
    }

    var ss = SpreadsheetApp.getActiveSpreadsheet();

    // 1) منع التكرار: تسجيل كل ID اترحّل في شيت مخفي اسمه _synced_ids
    var logSheet = ss.getSheetByName("_synced_ids");
    if (!logSheet) {
      logSheet = ss.insertSheet("_synced_ids");
      logSheet.appendRow(["id", "number", "type", "deviceName", "syncedAt"]);
      logSheet.hideSheet();
    }
    var lastLogRow = logSheet.getLastRow();
    if (lastLogRow > 1) {
      var existingIds = logSheet.getRange(2, 1, lastLogRow - 1, 1).getValues();
      for (var i = 0; i < existingIds.length; i++) {
        if (String(existingIds[i][0]) === recId) {
          // الفاتورة اترحّلت قبل كده — نرجّع ok:true عشان التطبيق يشيلها من الطابور بدون تكرار
          return jsonOut({ ok: true, id: recId, duplicate: true });
        }
      }
    }

    // 2) ترحيل السدادات أو الفواتير
    if (data.type === "payment") {
      var paySheet = ss.getSheetByName("السدادات") || ss.insertSheet("السدادات");
      if (paySheet.getLastRow() === 0) {
        paySheet.appendRow(["ID", "الرقم", "التاريخ", "المندوب", "العميل", "المبلغ", "طريقة الدفع", "ملاحظات"]);
      }
      paySheet.appendRow([
        recId,
        data.number || "",
        data.date || "",
        data.deviceName || "",
        data.party || "",
        Number(data.amount || data.total || 0),
        data.method || "",
        data.note || ""
      ]);
    } else {
      var invSheet = ss.getSheetByName("الفواتير") || ss.getSheets()[0];
      if (invSheet.getLastRow() === 0) {
        invSheet.appendRow([
          "ID", "رقم الفاتورة", "التاريخ", "النوع", "المندوب", "العميل / الطرف",
          "المنطقة", "المخزن", "الصنف", "الوحدة", "الكمية", "السعر", "إجمالي الصنف",
          "إجمالي الفاتورة", "نقدي", "فودافون كاش", "انستاباي", "آجل", "ملاحظات"
        ]);
      }
      var items = Array.isArray(data.items) && data.items.length ? data.items : [{}];
      var pay = data.pay || {};
      var party = data.type === "transfer"
        ? ((data.fromStore || "") + " -> " + (data.toStore || ""))
        : (data.party || "");
      var rows = items.map(function (it, idx) {
        return [
          recId,
          data.number || "",
          data.date || "",
          data.type || "",
          data.deviceName || "",
          party,
          data.area || "",
          data.store || "",
          it.name || "",
          it.unit || "",
          Number(it.qty || 0),
          Number(it.price || 0),
          Number(it.total || 0),
          idx === 0 ? Number(data.total || 0) : "",
          idx === 0 ? Number(pay.cash || 0) : "",
          idx === 0 ? Number(pay.vodafone || 0) : "",
          idx === 0 ? Number(pay.instapay || 0) : "",
          idx === 0 ? Number(pay.credit || 0) : "",
          idx === 0 ? (data.note || "") : ""
        ];
      });
      invSheet.getRange(invSheet.getLastRow() + 1, 1, rows.length, rows[0].length).setValues(rows);
    }

    // 3) حفظ الـ ID في سجل المنع بعد نجاح الكتابة
    logSheet.appendRow([recId, data.number || "", data.type || "", data.deviceName || "", new Date()]);
    return jsonOut({ ok: true, id: recId });
  } catch (err) {
    return jsonOut({ ok: false, error: String(err && err.message ? err.message : err) });
  } finally {
    try { lock.releaseLock(); } catch (_) {}
  }
}

function jsonOut(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
