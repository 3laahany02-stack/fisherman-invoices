/**
 * كود Google Apps Script الموحد والمطوّر لتطبيق فواتير الصياد
 * - نفس الـ 20 عمود ونفس التبويب التلقائي لكل مندوب (بدون أي تغيير في ترتيب الأعمدة)
 * - كتابة كل أصناف الفاتورة بضربة واحدة setValues() بدل appendRow() (أسرع 100 مرة — يمنع الـ Timeout)
 * - LockService لمنع تداخل مندوبين في نفس الثانية
 * - منع التكرار تلقائياً بفحص معرّف الفاتورة (العمود 20)
 * - تنظيف اسم التبويب من الرموز الممنوعة في جوجل شيت (/ \ ? * [ ] :)
 */

function doGet(e) {
  return ContentService.createTextOutput("الرابط شغال وجاهز لاستقبال فواتير الصياد بنجاح! 🚀");
}

function doPost(e) {
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(25000);

    const rawData = (e && e.postData && e.postData.contents) ? e.postData.contents : "{}";
    const data = JSON.parse(rawData);

    // تنظيف اسم التبويب من أي رموز ممنوعة في Google Sheets
    const rawTab = (data.deviceName && String(data.deviceName).trim()) ? String(data.deviceName).trim() : "فواتير عامة";
    const tabName = rawTab.replace(/[\\\/\?\*\[\]\:]/g, "-").slice(0, 99) || "فواتير عامة";
    const sheet = getOrCreateSheet(tabName);

    const id = String(data.id || "").trim();

    // حذف صفوف فاتورة محذوفة من الموبايل بناءً على معرّف الفاتورة (العمود 20)
    if (data.action === "delete" && id) {
      let deletedRows = 0;
      const ss = SpreadsheetApp.getActiveSpreadsheet();
      const targetSheets = [];
      const exactSheet = ss.getSheetByName(tabName);
      if (exactSheet) targetSheets.push(exactSheet);
      else targetSheets.push.apply(targetSheets, ss.getSheets());

      for (let s = 0; s < targetSheets.length; s++) {
        const sh = targetSheets[s];
        const lr = sh.getLastRow();
        if (lr <= 1 || sh.getLastColumn() < 20) continue;
        const idsCol = sh.getRange(2, 20, lr - 1, 1).getValues();
        for (let i = idsCol.length - 1; i >= 0; i--) {
          if (String(idsCol[i][0]).trim() === id) {
            sh.deleteRow(i + 2);
            deletedRows++;
          }
        }
        if (deletedRows > 0) break;
      }
      return ContentService.createTextOutput(JSON.stringify({ ok: true, action: "delete", deleted: deletedRows }))
        .setMimeType(ContentService.MimeType.JSON);
    }

    // منع التكرار: لو معرّف الفاتورة (العمود 20) موجود بالفعل في نفس التبويب، نرجّع ok:true بدون تكرار
    if (id && sheet.getLastRow() > 1) {
      const lastRow = sheet.getLastRow();
      const idsCol = sheet.getRange(2, 20, lastRow - 1, 1).getValues();
      for (let i = idsCol.length - 1; i >= 0; i--) {
        if (String(idsCol[i][0]).trim() === id) {
          return ContentService.createTextOutput(JSON.stringify({ ok: true, tab: tabName, duplicate: true }))
            .setMimeType(ContentService.MimeType.JSON);
        }
      }
    }

    const date = data.date || new Date().toLocaleDateString('ar-EG');
    const timestamp = new Date(data.createdAt || Date.now()).toLocaleString('ar-EG');
    const number = data.number || '';
    const type = typeLabel(data.type);
    const shopName = data.shopName || 'الصياد';
    const party = data.party || '';
    const area = data.area || (data.fromStore ? (data.fromStore + ' ⬅️ ' + data.toStore) : '');
    const total = Number(data.total || data.amount || 0);
    const note = data.note || '';

    const cash = (data.pay && data.pay.cash) ? Number(data.pay.cash) : 0;
    const vodafone = (data.pay && data.pay.vodafone) ? Number(data.pay.vodafone) : 0;
    const instapay = (data.pay && data.pay.instapay) ? Number(data.pay.instapay) : 0;
    const credit = (data.pay && data.pay.credit) ? Number(data.pay.credit) : 0;

    // تجهيز كل الصفوف وكتابتها مرة واحدة بـ setValues (أسرع 100x ويمنع ضياع الصفوف)
    const rows = [];
    if (!data.items || data.items.length === 0) {
      rows.push([
        date, timestamp, number, rawTab, type, shopName, party, area,
        '', '', 0, 0, 0,
        total, cash, vodafone, instapay, credit, note, id
      ]);
    } else {
      data.items.forEach(it => {
        rows.push([
          date, timestamp, number, rawTab, type, shopName, party, area,
          it.name || '',
          unitLabel(it.unit),
          Number(it.qty || 0),
          Number(it.price || 0),
          Number(it.total || 0),
          total, cash, vodafone, instapay, credit, note, id
        ]);
      });
    }

    const startRow = sheet.getLastRow() + 1;
    sheet.getRange(startRow, 1, rows.length, rows[0].length).setValues(rows);

    return ContentService.createTextOutput(JSON.stringify({ ok: true, tab: tabName, rows: rows.length }))
      .setMimeType(ContentService.MimeType.JSON);

  } catch (err) {
    return ContentService.createTextOutput(JSON.stringify({ ok: false, error: String(err) }))
      .setMimeType(ContentService.MimeType.JSON);
  } finally {
    try { lock.releaseLock(); } catch (_) {}
  }
}

function getOrCreateSheet(sheetName) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(sheetName);

  if (!sheet) {
    sheet = ss.insertSheet(sheetName);
    sheet.setRightToLeft(true);
    const headers = [
      'التاريخ', 'وقت التسجيل', 'رقم الفاتورة', 'المندوب / الجهاز', 'نوع العملية', 'المحل',
      'العميل / الطرف', 'المنطقة / المسار',
      'اسم الصنف', 'الوحدة', 'الكمية', 'السعر (جنيه)', 'إجمالي الصنف',
      'إجمالي الفاتورة', 'نقدي', 'فودافون كاش', 'إنستاباي', 'آجل', 'ملاحظات', 'معرّف الفاتورة'
    ];
    sheet.getRange(1, 1, 1, headers.length).setValues([headers]);

    const headerRange = sheet.getRange(1, 1, 1, headers.length);
    headerRange.setFontWeight("bold");
    headerRange.setBackground("#1e293b");
    headerRange.setFontColor("#ffffff");
    headerRange.setHorizontalAlignment("center");
    sheet.setFrozenRows(1);
  }
  return sheet;
}

function typeLabel(t) {
  const map = { sale: 'بيع', purchase: 'شراء', transfer: 'تحويل', return: 'مرتجع', payment: 'سداد آجل' };
  return map[t] || t || '';
}

function unitLabel(u) {
  const map = { dozen: 'دستة', piece: 'قطعة' };
  return map[u] || u || '';
}
