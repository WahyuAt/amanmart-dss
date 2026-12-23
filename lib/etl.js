/**
 * POS CSV & Excel (.xlsx) ETL Processor for Amanmart DSS (Firestore Edition).
 * Implements FR-04, FR-05, FR-06: auto column mapping, void/return separation,
 * HPP missing warning flags, unit conversion, idempotent deduplication, and error CSV reports.
 */
import AdmZip from 'adm-zip';
import { db } from './firebase-admin.js';
import { runFullAnalytics } from './dss-engine.js';

const COLUMN_ALIASES = {
  receipt_no: ['receipt_no', 'source_receipt_no', 'no_struk', 'nomor_struk', 'invoice_no', 'struk'],
  transaction_datetime: ['transaction_datetime', 'transaction_at', 'tanggal', 'tgl_transaksi', 'datetime', 'date'],
  sku: ['sku', 'kode_produk', 'kode_barang', 'product_code', 'item_code'],
  product_name: ['product_name', 'nama_produk', 'nama_barang', 'product', 'name'],
  qty: ['qty', 'quantity', 'jumlah', 'jumlah_jual'],
  unit_price: ['unit_price', 'harga_satuan', 'harga_jual', 'price'],
  discount_amount: ['discount_amount', 'discount', 'diskon', 'potongan'],
  unit_cost: ['unit_cost', 'hpp', 'harga_modal', 'cost'],
  line_total: ['line_total', 'subtotal', 'total', 'total_baris'],
  status: ['status', 'status_transaksi'],
  line_index: ['line_index', 'no_baris', 'line_no'],
  unit_factor: ['unit_factor', 'konversi_satuan', 'pack_size'],
};

const REQUIRED_FIELDS = ['receipt_no', 'transaction_datetime', 'sku', 'qty', 'unit_price'];

function normalizeHeader(h) {
  return String(h || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
}

function mapHeaders(headers) {
  const norm = new Map(headers.map((h) => [normalizeHeader(h), h]));
  const mapping = {};
  for (const [canon, aliases] of Object.entries(COLUMN_ALIASES)) {
    for (const a of aliases) {
      if (norm.has(a)) {
        mapping[canon] = norm.get(a);
        break;
      }
    }
  }
  return mapping;
}

function parseCsvLine(line, delimiter) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === delimiter && !inQuotes) {
      out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

function parseCsvBuffer(buf) {
  const text = buf.toString('utf-8').replace(/^\uFEFF/, '');
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== '');
  if (!lines.length) return { headers: [], records: [] };
  const delimiter = (lines[0].match(/;/g) || []).length > (lines[0].match(/,/g) || []).length ? ';' : ',';
  const headers = parseCsvLine(lines[0], delimiter);
  const records = [];
  for (let i = 1; i < lines.length; i++) {
    const vals = parseCsvLine(lines[i], delimiter);
    if (vals.every((v) => v === '')) continue;
    const obj = {};
    headers.forEach((h, idx) => {
      if (h) obj[h] = vals[idx] ?? '';
    });
    records.push(obj);
  }
  return { headers, records };
}

function parseXlsxBuffer(buf) {
  const zip = new AdmZip(buf);
  const sharedStrings = [];
  const ssEntry = zip.getEntry('xl/sharedStrings.xml');
  if (ssEntry) {
    const xml = ssEntry.getData().toString('utf-8');
    const siMatches = xml.match(/<si[\s\S]*?<\/si>/g) || [];
    for (const si of siMatches) {
      const texts = [...si.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((m) => m[1]);
      sharedStrings.push(texts.join('').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>'));
    }
  }
  const sheetEntry =
    zip.getEntry('xl/worksheets/sheet1.xml') ||
    zip.getEntries().find((e) => e.entryName.startsWith('xl/worksheets/sheet') && e.entryName.endsWith('.xml'));
  if (!sheetEntry) throw new Error('Worksheet Excel tidak ditemukan.');

  const sheetXml = sheetEntry.getData().toString('utf-8');
  const rowMatches = sheetXml.match(/<row[\s\S]*?<\/row>/g) || [];
  const rowsRaw = [];
  for (const rowXml of rowMatches) {
    const cells = [...rowXml.matchAll(/<c([^>]*)>([\s\S]*?)<\/c>/g)];
    const rowVals = [];
    for (const [, attrs, inner] of cells) {
      const refM = attrs.match(/r="([A-Z]+)\d+"/);
      let colIdx = rowVals.length;
      if (refM) {
        colIdx = 0;
        for (const ch of refM[1]) colIdx = colIdx * 26 + (ch.charCodeAt(0) - 64);
        colIdx -= 1;
      }
      const isShared = /t="s"/.test(attrs);
      const vM = inner.match(/<v>([\s\S]*?)<\/v>/);
      const tM = inner.match(/<t[^>]*>([\s\S]*?)<\/t>/);
      let val = '';
      if (isShared && vM) val = sharedStrings[Number(vM[1])] ?? '';
      else if (tM) val = tM[1];
      else if (vM) val = vM[1];
      rowVals[colIdx] = String(val).trim();
    }
    if (rowVals.some((v) => v && v.trim() !== '')) rowsRaw.push(rowVals);
  }
  if (!rowsRaw.length) return { headers: [], records: [] };
  const headers = rowsRaw[0].map((h) => String(h || '').trim());
  const records = rowsRaw.slice(1).map((r) => {
    const obj = {};
    headers.forEach((h, idx) => {
      if (h) obj[h] = r[idx] ?? '';
    });
    return obj;
  });
  return { headers, records };
}

function parseDatetime(raw) {
  const s = String(raw || '').trim();
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?/);
  if (iso) {
    return `${iso[1]}-${iso[2]}-${iso[3]} ${iso[4] || '12'}:${iso[5] || '00'}:${iso[6] || '00'}`;
  }
  const dmy = s.match(/^(\d{2})[/-](\d{2})[/-](\d{4})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?/);
  if (dmy) {
    return `${dmy[3]}-${dmy[2]}-${dmy[1]} ${dmy[4] || '12'}:${dmy[5] || '00'}:${dmy[6] || '00'}`;
  }
  return null;
}

function parseFloatVal(raw, fallback = null) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  let s = String(raw).trim().replace(/Rp/gi, '').replace(/\s+/g, '');
  if (s.includes(',') && s.includes('.')) {
    s = s.lastIndexOf(',') > s.lastIndexOf('.') ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  } else if (s.includes(',') && s.split(',').length === 2 && s.split(',')[1].length <= 2) {
    s = s.replace(',', '.');
  }
  const n = Number(s);
  return Number.isFinite(n) ? n : fallback;
}

export async function ingestPosFile({ fileName, buffer, user }) {
  const logId = `etl_${Date.now()}`;
  const startedAt = new Date().toISOString().slice(0, 19).replace('T', ' ');

  let headers = [];
  let records = [];
  try {
    const parsed = fileName.toLowerCase().endsWith('.xlsx') ? parseXlsxBuffer(buffer) : parseCsvBuffer(buffer);
    headers = parsed.headers;
    records = parsed.records;
  } catch (err) {
    const finishedAt = new Date().toISOString().slice(0, 19).replace('T', ' ');
    const errorSummary = { fatal: `Gagal membaca file: ${err.message}`, errors: [], warnings: [] };
    await db.collection('etl_sync_logs').doc(logId).set({
      id: logId,
      sourceType: 'csv_upload',
      fileName,
      triggeredBy: user.id,
      triggeredByName: user.full_name,
      rowsTotal: 0,
      rowsSuccess: 0,
      rowsFailed: 0,
      status: 'failed',
      errorSummary,
      startedAt,
      finishedAt,
    });
    return { log_id: logId, status: 'failed', rows_total: 0, rows_success: 0, rows_skipped: 0, rows_failed: 0, error_summary: errorSummary };
  }

  const colMap = mapHeaders(headers);
  const missingCols = REQUIRED_FIELDS.filter((c) => !colMap[c]);
  if (missingCols.length) {
    const finishedAt = new Date().toISOString().slice(0, 19).replace('T', ' ');
    const errorSummary = {
      fatal: `Kolom wajib tidak ditemukan: ${missingCols.join(', ')}`,
      errors: [{ row: 1, field: 'header', message: `Kolom wajib hilang: ${missingCols.join(', ')}` }],
      warnings: [],
    };
    await db.collection('etl_sync_logs').doc(logId).set({
      id: logId,
      sourceType: 'csv_upload',
      fileName,
      triggeredBy: user.id,
      triggeredByName: user.full_name,
      rowsTotal: records.length,
      rowsSuccess: 0,
      rowsFailed: records.length,
      status: 'failed',
      errorSummary,
      startedAt,
      finishedAt,
    });
    return { log_id: logId, status: 'failed', rows_total: records.length, rows_success: 0, rows_skipped: 0, rows_failed: records.length, error_summary: errorSummary };
  }

  // Load products & existing transaction keys for idempotency
  const [prodSnap, txSnap] = await Promise.all([db.collection('products').get(), db.collection('sales_transactions').get()]);
  const skuMap = new Map();
  prodSnap.forEach((d) => {
    const p = { id: d.id, ...d.data() };
    skuMap.set(String(p.sku).toUpperCase(), p);
  });
  const existingLineKeys = new Set();
  txSnap.forEach((d) => {
    const t = d.data();
    for (const k of t.lineKeys || []) existingLineKeys.add(k);
  });

  const errors = [];
  const warnings = [];
  const validByReceipt = new Map();
  const lineCounter = new Map();
  const seenInFile = new Set();
  let rowsSkipped = 0;
  let voidCount = 0;
  let returnedCount = 0;

  records.forEach((rec, i) => {
    const rowNum = i + 2;
    const receiptNo = String(rec[colMap.receipt_no] || '').trim();
    const dtRaw = String(rec[colMap.transaction_datetime] || '').trim();
    const sku = String(rec[colMap.sku] || '').trim().toUpperCase();
    const productName = colMap.product_name ? String(rec[colMap.product_name] || '').trim() || sku : sku;
    const qty = parseFloatVal(rec[colMap.qty]);
    const unitPrice = parseFloatVal(rec[colMap.unit_price]);
    const discountAmount = colMap.discount_amount ? parseFloatVal(rec[colMap.discount_amount], 0) : 0;
    const unitCost = colMap.unit_cost ? parseFloatVal(rec[colMap.unit_cost]) : null;
    const lineTotalRaw = colMap.line_total ? parseFloatVal(rec[colMap.line_total]) : null;
    const unitFactor = colMap.unit_factor ? parseFloatVal(rec[colMap.unit_factor], 1) : 1;
    const statusRaw = colMap.status ? String(rec[colMap.status] || 'completed').trim().toLowerCase() : 'completed';

    let statusVal = 'completed';
    if (['', 'completed', 'selesai', 'paid', 'ok'].includes(statusRaw)) statusVal = 'completed';
    else if (['void', 'batal', 'cancelled'].includes(statusRaw)) statusVal = 'void';
    else if (['returned', 'retur', 'refund'].includes(statusRaw)) statusVal = 'returned';
    else {
      errors.push({ row: rowNum, receipt_no: receiptNo, sku, message: `Status tidak valid: '${statusRaw}'.` });
      return;
    }

    if (!receiptNo) return errors.push({ row: rowNum, receipt_no: '', sku, message: 'Nomor struk (receipt_no) kosong.' });
    const parsedDt = parseDatetime(dtRaw);
    if (!parsedDt) return errors.push({ row: rowNum, receipt_no: receiptNo, sku, message: `Format tanggal tidak valid: '${dtRaw}'.` });
    if (!sku) return errors.push({ row: rowNum, receipt_no: receiptNo, sku: '', message: 'Kode SKU kosong.' });
    if (qty === null || (statusVal === 'completed' && qty <= 0) || (statusVal !== 'returned' && qty < 0)) {
      return errors.push({ row: rowNum, receipt_no: receiptNo, sku, message: `Kuantitas tidak wajar: '${rec[colMap.qty]}'.` });
    }
    if (unitPrice === null || unitPrice < 0) {
      return errors.push({ row: rowNum, receipt_no: receiptNo, sku, message: `Harga satuan tidak valid: '${rec[colMap.unit_price]}'.` });
    }
    if (discountAmount === null || discountAmount < 0) {
      return errors.push({ row: rowNum, receipt_no: receiptNo, sku, message: 'Nilai diskon negatif tidak wajar.' });
    }

    const factor = unitFactor && unitFactor > 0 ? unitFactor : 1;
    const normQty = Number((qty * factor).toFixed(3));
    const normPrice = Number((unitPrice / factor).toFixed(2));
    let normCost = unitCost !== null && unitCost > 0 ? Number((unitCost / factor).toFixed(2)) : null;
    const lineTotal = lineTotalRaw !== null ? lineTotalRaw : Math.max(0, Number((qty * unitPrice - discountAmount).toFixed(2)));

    if (normCost === null) {
      const ex = skuMap.get(sku);
      if (ex && ex.defaultCost > 0) {
        normCost = ex.defaultCost;
        warnings.push({
          row: rowNum,
          receipt_no: receiptNo,
          sku,
          message: `HPP kosong di file POS; sementara memakai HPP master (Rp ${normCost.toLocaleString('id-ID')}).`,
        });
      } else {
        warnings.push({
          row: rowNum,
          receipt_no: receiptNo,
          sku,
          message: 'HPP (unit_cost) kosong dan belum ada di master produk — harap lengkapi agar margin akurat.',
        });
      }
    }

    const nextIdx = (lineCounter.get(receiptNo) || 0) + 1;
    lineCounter.set(receiptNo, nextIdx);
    const lineIdx = colMap.line_index && rec[colMap.line_index] ? Number(rec[colMap.line_index]) || nextIdx : nextIdx;
    const dedupKey = `${receiptNo}|${sku}|${lineIdx}`;

    if (seenInFile.has(dedupKey) || existingLineKeys.has(dedupKey)) {
      rowsSkipped += 1;
      warnings.push({ row: rowNum, receipt_no: receiptNo, sku, message: 'Baris duplikat dilewati (idempotent).' });
      return;
    }
    seenInFile.add(dedupKey);

    if (statusVal === 'void') voidCount += 1;
    else if (statusVal === 'returned') returnedCount += 1;

    if (!validByReceipt.has(receiptNo)) validByReceipt.set(receiptNo, []);
    validByReceipt.get(receiptNo).push({
      receiptNo,
      transactionAt: parsedDt,
      saleDate: parsedDt.slice(0, 10),
      hour: parsedDt.slice(11, 13),
      sku,
      productName,
      lineIdx,
      dedupKey,
      qty: normQty,
      unitPrice: normPrice,
      unitCost: normCost,
      discountAmount,
      lineTotal,
      status: statusVal,
    });
  });

  // Persist new products, sales_transactions, and update daily_sales_summary
  let rowsSuccess = 0;
  const affectedDates = new Set();
  const dailyDeltas = new Map();

  for (const [receiptNo, items] of validByReceipt.entries()) {
    const first = items[0];
    const netTotal = items.reduce((a, x) => a + x.lineTotal, 0);
    const txDocId = receiptNo.replace(/[^a-zA-Z0-9_-]/g, '_');

    await db.collection('sales_transactions').doc(txDocId).set(
      {
        sourceReceiptNo: receiptNo,
        transactionAt: first.transactionAt,
        status: first.status,
        netTotal,
        lineKeys: items.map((x) => x.dedupKey),
        createdAt: new Date().toISOString(),
      },
      { merge: true }
    );

    for (const item of items) {
      if (!skuMap.has(item.sku)) {
        const pid = `prod_${item.sku.toLowerCase().replace(/[^a-z0-9]/g, '_')}`;
        const newProd = {
          id: pid,
          sku: item.sku,
          barcode: null,
          name: item.productName,
          categoryId: 'cat_sembako',
          supplierId: 'sup_001',
          unitName: 'pcs',
          defaultCost: item.unitCost || 0,
          defaultPrice: item.unitPrice,
          moq: 12,
          isPerishable: false,
          abcClass: null,
          xyzClass: null,
          stockOnHand: 0,
          nearestExpiryDate: null,
          daysSinceLastSale: 0,
          isActive: true,
          updatedAt: new Date().toISOString(),
        };
        await db.collection('products').doc(pid).set(newProd);
        skuMap.set(item.sku, newProd);
      }
      rowsSuccess += 1;
    }

    if (first.status === 'completed') {
      const sd = first.saleDate;
      affectedDates.add(sd);
      if (!dailyDeltas.has(sd)) dailyDeltas.set(sd, []);
      dailyDeltas.get(sd).push({ hour: first.hour, items, netTotal });
    }
  }

  for (const saleDate of affectedDates) {
    const ref = db.collection('daily_sales_summary').doc(saleDate);
    const snap = await ref.get();
    const cur = snap.exists
      ? snap.data()
      : { saleDate, totalRevenue: 0, totalGrossProfit: 0, totalReceipts: 0, totalUnits: 0, hourlyBuckets: {}, byProduct: {}, pairCounts: {} };

    for (const tx of dailyDeltas.get(saleDate)) {
      cur.totalReceipts += 1;
      cur.totalRevenue += tx.netTotal;
      if (!cur.hourlyBuckets[tx.hour]) cur.hourlyBuckets[tx.hour] = { receipts: 0, revenue: 0 };
      cur.hourlyBuckets[tx.hour].receipts += 1;
      cur.hourlyBuckets[tx.hour].revenue += tx.netTotal;

      const skusInTx = new Set();
      for (const it of tx.items) {
        const cost = it.unitCost ?? skuMap.get(it.sku)?.defaultCost ?? 0;
        const prof = Math.round(it.lineTotal - it.qty * cost);
        cur.totalGrossProfit += prof;
        cur.totalUnits += it.qty;
        if (!cur.byProduct[it.sku]) cur.byProduct[it.sku] = { qtySold: 0, receiptCount: 0, revenueNet: 0, grossProfit: 0 };
        cur.byProduct[it.sku].qtySold += it.qty;
        cur.byProduct[it.sku].revenueNet += it.lineTotal;
        cur.byProduct[it.sku].grossProfit += prof;
        if (!skusInTx.has(it.sku)) {
          cur.byProduct[it.sku].receiptCount += 1;
          skusInTx.add(it.sku);
        }
      }
      const arr = [...skusInTx].sort();
      for (let i = 0; i < arr.length; i++) {
        for (let j = i + 1; j < arr.length; j++) {
          const pk = `${arr[i]}|${arr[j]}`;
          cur.pairCounts[pk] = (cur.pairCounts[pk] || 0) + 1;
        }
      }
    }
    await ref.set(cur);
  }

  const rowsFailed = errors.length;
  const finalStatus = rowsFailed === 0 ? 'success' : rowsSuccess > 0 || rowsSkipped > 0 ? 'partial' : 'failed';
  const analytics = rowsSuccess > 0 ? await runFullAnalytics() : null;
  const errorSummary = {
    rows_skipped: rowsSkipped,
    void_rows: voidCount,
    returned_rows: returnedCount,
    warnings_count: warnings.length,
    warnings: warnings.slice(0, 50),
    errors: errors.slice(0, 200),
  };
  const finishedAt = new Date().toISOString().slice(0, 19).replace('T', ' ');

  await db.collection('etl_sync_logs').doc(logId).set({
    id: logId,
    sourceType: 'csv_upload',
    fileName,
    triggeredBy: user.id,
    triggeredByName: user.full_name,
    rowsTotal: records.length,
    rowsSuccess,
    rowsFailed,
    status: finalStatus,
    errorSummary,
    startedAt,
    finishedAt,
  });

  return {
    log_id: logId,
    status: finalStatus,
    rows_total: records.length,
    rows_success: rowsSuccess,
    rows_skipped: rowsSkipped,
    rows_failed: rowsFailed,
    void_rows: voidCount,
    returned_rows: returnedCount,
    warnings_count: warnings.length,
    error_summary: errorSummary,
    analytics,
  };
}
