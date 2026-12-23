/**
 * Amanmart DSS Retail MVP — Cloud-Native Express Server
 * Backed by Firestore Enterprise (amanmart-dss-db) & Firebase Auth (Google Sign-In).
 */
import express from 'express';
import multer from 'multer';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  db,
  getAllParameters,
  logAudit,
  requireAuth,
  requireRoles,
  ROLE_NAMES,
} from './lib/firebase-admin.js';
import {
  computeColdStartStatus,
  evaluatePromoFromData,
  getReferenceDateFromSummaries,
  loadCollectionMap,
  runFullAnalytics,
} from './lib/dss-engine.js';
import { ensureFirestoreSeeded } from './lib/seed.js';
import { ingestPosFile } from './lib/etl.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND_DIR = path.join(__dirname, 'frontend');

const app = express();
app.use(express.json({ limit: '4mb' }));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
});

function isoDaysAgo(refIso, offsetDays) {
  const d = new Date(`${refIso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - offsetDays);
  return d.toISOString().slice(0, 10);
}

function csvEscape(v) {
  const s = String(v ?? '');
  if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function toCsv(headers, rows) {
  return [headers.map(csvEscape).join(','), ...rows.map((r) => r.map(csvEscape).join(','))].join('\n');
}

// Health check
app.get('/healthz', (_req, res) => res.json({ ok: true }));

// Ensure initial Amanmart dataset is seeded in Firestore before API reads
app.use('/api/v1', async (_req, res, next) => {
  try {
    await ensureFirestoreSeeded();
    next();
  } catch (err) {
    console.error('Seed error:', err);
    res.status(500).json({ detail: 'Gagal menyiapkan database awal.' });
  }
});

// =============================================================================
// 1. Auth Session
// =============================================================================

app.get('/api/v1/auth/me', requireAuth, async (req, res) => {
  res.json({ user: req.user });
});

// =============================================================================
// 2. Dashboard KPI & Peak Hours (FR-14)
// =============================================================================

app.get('/api/v1/dashboard/summary', requireAuth, async (req, res) => {
  try {
    const days = Math.min(90, Math.max(1, Number(req.query.days || 7)));
    const [params, { list: summaries }, { list: products, map: prodMap }, { list: categories }, { list: recs }, { list: notifs }] =
      await Promise.all([
        getAllParameters(),
        loadCollectionMap('daily_sales_summary'),
        loadCollectionMap('products'),
        loadCollectionMap('categories'),
        loadCollectionMap('recommendations'),
        loadCollectionMap('notifications'),
      ]);

    const refDate = getReferenceDateFromSummaries(summaries);
    const curStart = isoDaysAgo(refDate, days - 1);
    const prevEnd = isoDaysAgo(curStart, 1);
    const prevStart = isoDaysAgo(prevEnd, days - 1);

    const kpiWindow = (d1, d2) => {
      let revenue = 0;
      let grossProfit = 0;
      let receipts = 0;
      let unitsSold = 0;
      for (const s of summaries) {
        if (s.saleDate < d1 || s.saleDate > d2) continue;
        revenue += Number(s.totalRevenue || 0);
        grossProfit += Number(s.totalGrossProfit || 0);
        receipts += Number(s.totalReceipts || 0);
        unitsSold += Number(s.totalUnits || 0);
      }
      const abv = receipts > 0 ? revenue / receipts : 0;
      const marginPct = revenue > 0 ? (grossProfit / revenue) * 100 : 0;
      return {
        revenue: Math.round(revenue),
        receipts,
        abv: Math.round(abv),
        gross_profit: Math.round(grossProfit),
        margin_pct: Number(marginPct.toFixed(2)),
        units_sold: Math.round(unitsSold),
      };
    };

    const current = kpiWindow(curStart, refDate);
    const previous = kpiWindow(prevStart, prevEnd);
    const pctDelta = (c, p) => (p === 0 ? 0 : Number((((c - p) / Math.abs(p)) * 100).toFixed(1)));

    const activeProducts = products.filter((p) => p.isActive !== false);
    const deadThresh = Number(params.dead_stock_days ?? 45);
    const minMarginTarget = Number(params.min_margin_pct ?? 15.0);

    const classA = activeProducts.filter((p) => p.abcClass === 'A');
    const zeroClassA = classA.filter((p) => Number(p.stockOnHand ?? 0) <= 0).length;
    const stockoutRiskRate = classA.length > 0 ? Number(((zeroClassA / classA.length) * 100).toFixed(1)) : 0;

    let deadCount = 0;
    let deadValue = 0;
    for (const p of activeProducts) {
      if (Number(p.stockOnHand ?? 0) > 0 && Number(p.daysSinceLastSale ?? 0) >= deadThresh) {
        deadCount += 1;
        deadValue += Number(p.stockOnHand) * Number(p.defaultCost || 0);
      }
    }

    // Daily trend (last max(days, 14) days)
    const trendStart = isoDaysAgo(refDate, Math.max(days, 14) - 1);
    const dailyTrend = summaries
      .filter((s) => s.saleDate >= trendStart && s.saleDate <= refDate)
      .sort((a, b) => a.saleDate.localeCompare(b.saleDate))
      .map((s) => ({
        sale_date: s.saleDate,
        revenue: Number(s.totalRevenue || 0),
        gross_profit: Number(s.totalGrossProfit || 0),
        qty_sold: Number(s.totalUnits || 0),
      }));

    // Peak hours
    const hourAgg = new Map();
    for (const s of summaries) {
      if (s.saleDate < curStart || s.saleDate > refDate) continue;
      for (const [hr, b] of Object.entries(s.hourlyBuckets || {})) {
        const hNum = Number(hr);
        const cur = hourAgg.get(hNum) || { hour: hNum, receipts: 0, revenue: 0 };
        cur.receipts += Number(b.receipts || 0);
        cur.revenue += Number(b.revenue || 0);
        hourAgg.set(hNum, cur);
      }
    }
    const peakHours = [...hourAgg.values()].sort((a, b) => a.hour - b.hour);

    // ABC-XYZ Matrix
    const matrixMap = new Map();
    for (const p of activeProducts) {
      const k = `${p.abcClass || 'C'}|${p.xyzClass || 'Z'}`;
      matrixMap.set(k, (matrixMap.get(k) || 0) + 1);
    }
    const abcXyzMatrix = [...matrixMap.entries()].map(([k, sku_count]) => {
      const [abc_class, xyz_class] = k.split('|');
      return { abc_class, xyz_class, sku_count };
    });

    // Category performance
    const skuToCat = new Map(activeProducts.map((p) => [p.sku, p.categoryId]));
    const catTotals = new Map(categories.map((c) => [c.id, { revenue: 0, gross_profit: 0 }]));
    for (const s of summaries) {
      if (s.saleDate < curStart || s.saleDate > refDate) continue;
      for (const [sku, entry] of Object.entries(s.byProduct || {})) {
        const cid = skuToCat.get(sku);
        const bucket = catTotals.get(cid);
        if (bucket) {
          bucket.revenue += Number(entry.revenueNet || 0);
          bucket.gross_profit += Number(entry.grossProfit || 0);
        }
      }
    }
    const catPerf = categories
      .map((c) => {
        const t = catTotals.get(c.id) || { revenue: 0, gross_profit: 0 };
        return {
          category_name: c.name,
          target_margin_pct: c.targetMarginPct,
          revenue: Math.round(t.revenue),
          gross_profit: Math.round(t.gross_profit),
          margin_pct: t.revenue > 0 ? Number(((t.gross_profit / t.revenue) * 100).toFixed(2)) : 0,
        };
      })
      .sort((a, b) => b.revenue - a.revenue);

    const pendingRecs = recs.filter((r) => r.status === 'pending');
    const pendingByType = {};
    for (const r of pendingRecs) pendingByType[r.recType] = (pendingByType[r.recType] || 0) + 1;

    const prioRank = { high: 1, medium: 2, low: 3 };
    const topRecs = [...pendingRecs]
      .sort((a, b) => (prioRank[a.priority] || 9) - (prioRank[b.priority] || 9) || Number(b.expectedImpact || 0) - Number(a.expectedImpact || 0))
      .slice(0, 6)
      .map((r) => {
        const p = prodMap.get(r.productId) || {};
        const rp = r.relatedProductId ? prodMap.get(r.relatedProductId) : null;
        return {
          id: r.id,
          rec_type: r.recType,
          priority: r.priority,
          status: r.status,
          sku: p.sku || '-',
          product_name: p.name || '-',
          unit_name: p.unitName || 'pcs',
          related_product_name: rp?.name || null,
          expected_impact: r.expectedImpact,
          rationale: r.rationale || {},
        };
      });

    res.json({
      store_name: params.store_name || 'Amanmart',
      store_tagline: params.store_tagline || 'Halal Terjangkau',
      ref_date: refDate,
      period_days: days,
      period_range: { start: curStart, end: refDate },
      cold_start: computeColdStartStatus(summaries, params),
      kpis: {
        revenue: { value: current.revenue, previous: previous.revenue, delta_pct: pctDelta(current.revenue, previous.revenue) },
        receipts: { value: current.receipts, previous: previous.receipts, delta_pct: pctDelta(current.receipts, previous.receipts) },
        abv: { value: current.abv, previous: previous.abv, delta_pct: pctDelta(current.abv, previous.abv) },
        gross_margin_pct: {
          value: current.margin_pct,
          previous: previous.margin_pct,
          delta_pct: Number((current.margin_pct - previous.margin_pct).toFixed(2)),
          target_pct: minMarginTarget,
          is_below_target: current.margin_pct < minMarginTarget,
        },
        stockout_risk_rate: { value: stockoutRiskRate, zero_class_a: zeroClassA, total_class_a: classA.length },
        dead_stock_value: { value: Math.round(deadValue), sku_count: deadCount, threshold_days: deadThresh },
      },
      daily_trend: dailyTrend,
      peak_hours: peakHours,
      abc_xyz_matrix: abcXyzMatrix,
      categories: catPerf,
      pending_by_type: pendingByType,
      top_recommendations: topRecs,
      notifications: notifs,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ detail: 'Gagal memuat ringkasan dashboard.' });
  }
});

// =============================================================================
// 3. ETL Ingestion, Sync & Error Logs (FR-04, FR-05, FR-06)
// =============================================================================

app.post('/api/v1/etl/upload', ...requireRoles(['owner_admin', 'purchasing_staff']), upload.single('file'), async (req, res) => {
  try {
    if (!req.file || !req.file.buffer?.length) {
      return res.status(400).json({ detail: 'File yang diunggah kosong.' });
    }
    const fileName = req.file.originalname || 'upload.csv';
    if (!/\.(csv|xlsx)$/i.test(fileName)) {
      return res.status(400).json({ detail: 'Format file harus CSV (.csv) atau Excel (.xlsx).' });
    }
    const result = await ingestPosFile({ fileName, buffer: req.file.buffer, user: req.user });
    await logAudit(req.user.id, req.user.full_name, req.user.email, 'etl_upload', {
      file_name: fileName,
      status: result.status,
      rows_success: result.rows_success,
    });
    res.json(result);
  } catch (err) {
    console.error(err);
    res.status(500).json({ detail: `Gagal memproses file POS: ${err.message}` });
  }
});

app.post('/api/v1/etl/sync', ...requireRoles(['owner_admin', 'purchasing_staff']), async (req, res) => {
  try {
    const startedAt = new Date().toISOString().slice(0, 19).replace('T', ' ');
    const analytics = await runFullAnalytics();
    const finishedAt = new Date().toISOString().slice(0, 19).replace('T', ' ');
    const logId = `etl_sync_${Date.now()}`;
    await db.collection('etl_sync_logs').doc(logId).set({
      id: logId,
      sourceType: 'api_pull',
      fileName: 'pos_api_incremental_sync',
      triggeredBy: req.user.id,
      triggeredByName: req.user.full_name,
      rowsTotal: analytics.daily_summary_rows,
      rowsSuccess: analytics.daily_summary_rows,
      rowsFailed: 0,
      status: 'success',
      errorSummary: { mode: 'api_pull_and_recalculate', new_recommendations: analytics.total_created, errors: [], warnings: [] },
      startedAt,
      finishedAt,
    });
    await logAudit(req.user.id, req.user.full_name, req.user.email, 'etl_sync', { log_id: logId, new_recs: analytics.total_created });
    res.json({ log_id: logId, status: 'success', analytics });
  } catch (err) {
    console.error(err);
    res.status(500).json({ detail: 'Gagal menjalankan sinkronisasi analitik.' });
  }
});

app.get('/api/v1/etl/logs', ...requireRoles(['owner_admin', 'purchasing_staff']), async (_req, res) => {
  const { list } = await loadCollectionMap('etl_sync_logs');
  list.sort((a, b) => String(b.startedAt || '').localeCompare(String(a.startedAt || '')));
  res.json({
    logs: list.slice(0, 50).map((l) => ({
      id: l.id,
      source_type: l.sourceType,
      file_name: l.fileName,
      triggered_by_name: l.triggeredByName || 'Scheduler',
      rows_total: l.rowsTotal || 0,
      rows_success: l.rowsSuccess || 0,
      rows_failed: l.rowsFailed || 0,
      status: l.status,
      error_summary: l.errorSummary || {},
      started_at: l.startedAt,
      finished_at: l.finishedAt,
    })),
  });
});

app.get('/api/v1/etl/logs/:logId/errors.csv', ...requireRoles(['owner_admin', 'purchasing_staff']), async (req, res) => {
  const snap = await db.collection('etl_sync_logs').doc(req.params.logId).get();
  if (!snap.exists) return res.status(404).json({ detail: 'Log ETL tidak ditemukan.' });
  const summary = snap.data().errorSummary || {};
  const rows = [];
  for (const e of summary.errors || []) rows.push(['ERROR', e.row || '', e.receipt_no || '', e.sku || '', e.message || '']);
  for (const w of summary.warnings || []) rows.push(['WARNING', w.row || '', w.receipt_no || '', w.sku || '', w.message || '']);
  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', `attachment; filename="etl_error_report_${req.params.logId}.csv"`);
  res.send(toCsv(['severity', 'row_number', 'receipt_no', 'sku', 'message'], rows));
});

app.get('/api/v1/etl/template.csv', (req, res) => {
  const withErrors = req.query.sample_with_errors === 'true';
  const todayStr = new Date().toISOString().slice(0, 10);
  const headers = ['receipt_no', 'transaction_datetime', 'sku', 'product_name', 'qty', 'unit_price', 'discount_amount', 'unit_cost', 'line_total', 'status'];
  const rows = [
    [`AM-TEST-${todayStr}-001`, `${todayStr} 09:15:20`, 'AM-SMB-001', 'Beras Premium Pandan Wangi 5kg', 2, 74000, 0, 64500, 148000, 'completed'],
    [`AM-TEST-${todayStr}-001`, `${todayStr} 09:15:20`, 'AM-MNY-001', 'Minyak Goreng Sawit Halal 2L', 1, 36500, 0, 31500, 36500, 'completed'],
    [`AM-TEST-${todayStr}-002`, `${todayStr} 17:42:10`, 'AM-MNM-001', 'Susu UHT Full Cream Halal 1L', 3, 19000, 3000, 15200, 54000, 'completed'],
    [`AM-TEST-${todayStr}-003`, `${todayStr} 18:05:00`, 'AM-SNK-001', 'Biskuit Marie Susu Keluarga 250g', 1, 13900, 0, 9800, 13900, 'void'],
  ];
  if (withErrors) {
    rows.push([`AM-TEST-${todayStr}-004`, `${todayStr} 18:20:00`, 'AM-MNM-004', 'Teh Celup Melati Isi 50', 2, 13800, 0, '', 27600, 'completed']);
    rows.push([`AM-TEST-${todayStr}-005`, 'tanggal-rusak', 'AM-SMB-002', 'Gula Pasir Kristal Putih 1kg', 1, 17500, 0, 14800, 17500, 'completed']);
    rows.push([`AM-TEST-${todayStr}-006`, `${todayStr} 19:00:00`, 'AM-MNM-003', 'Kopi Bubuk Robusta Asli 200g', -2, 21500, 0, 16000, -43000, 'completed']);
  }
  const fname = withErrors ? 'contoh_pos_dengan_error.csv' : 'template_pos_amanmart.csv';
  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', `attachment; filename="${fname}"`);
  res.send(toCsv(headers, rows));
});

// =============================================================================
// 4. Recommendations & Decision Workflow (FR-08 to FR-13, FR-15)
// =============================================================================

app.get('/api/v1/recommendations', requireAuth, async (req, res) => {
  const [{ list: recs }, { map: prodMap }, { map: catMap }, { map: supMap }, { list: logs }] = await Promise.all([
    loadCollectionMap('recommendations'),
    loadCollectionMap('products'),
    loadCollectionMap('categories'),
    loadCollectionMap('suppliers'),
    loadCollectionMap('decision_logs'),
  ]);

  const latestLogByRec = new Map();
  logs
    .sort((a, b) => String(b.decidedAt || '').localeCompare(String(a.decidedAt || '')))
    .forEach((l) => {
      if (!latestLogByRec.has(l.recommendationId)) latestLogByRec.set(l.recommendationId, l);
    });

  const summaryByStatus = {};
  for (const r of recs) summaryByStatus[r.status] = (summaryByStatus[r.status] || 0) + 1;

  const { rec_type, priority, status, search, morning_cap } = req.query;
  const q = String(search || '').trim().toLowerCase();

  let items = recs.map((r) => {
    const p = prodMap.get(r.productId) || {};
    const rp = r.relatedProductId ? prodMap.get(r.relatedProductId) : null;
    const c = catMap.get(p.categoryId) || {};
    const s = supMap.get(p.supplierId) || {};
    const lastLog = latestLogByRec.get(r.id);
    return {
      id: r.id,
      rec_date: r.recDate,
      rec_type: r.recType,
      product_id: r.productId,
      related_product_id: r.relatedProductId,
      priority: r.priority,
      status: r.status,
      recommended_qty: r.recommendedQty,
      expected_impact: r.expectedImpact,
      cooldown_until: r.cooldownUntil,
      rationale: r.rationale || {},
      sku: p.sku || '-',
      product_name: p.name || '-',
      unit_name: p.unitName || 'pcs',
      default_cost: p.defaultCost || 0,
      default_price: p.defaultPrice || 0,
      abc_class: p.abcClass,
      xyz_class: p.xyzClass,
      category_name: c.name || '-',
      supplier_name: s.name || '-',
      related_sku: rp?.sku || null,
      related_product_name: rp?.name || null,
      final_qty: lastLog?.finalQty ?? null,
      last_reason: lastLog?.reason ?? null,
      decided_by_name: lastLog?.decidedByName ?? null,
      decided_at: lastLog?.decidedAt ?? null,
    };
  });

  if (rec_type && rec_type !== 'all') items = items.filter((i) => i.rec_type === rec_type);
  if (priority && priority !== 'all') items = items.filter((i) => i.priority === priority);
  if (status && status !== 'all') items = items.filter((i) => i.status === status);
  if (q) {
    items = items.filter(
      (i) =>
        i.product_name.toLowerCase().includes(q) ||
        i.sku.toLowerCase().includes(q) ||
        i.supplier_name.toLowerCase().includes(q)
    );
  }

  const stRank = { pending: 1, approved: 2, modified: 3, executed: 4, rejected: 5 };
  const prRank = { high: 1, medium: 2, low: 3 };
  items.sort(
    (a, b) =>
      (stRank[a.status] || 9) - (stRank[b.status] || 9) ||
      (prRank[a.priority] || 9) - (prRank[b.priority] || 9) ||
      Number(b.expected_impact || 0) - Number(a.expected_impact || 0)
  );

  if (morning_cap === 'true') {
    const capCount = {};
    items = items.filter((i) => {
      capCount[i.rec_type] = (capCount[i.rec_type] || 0) + 1;
      return capCount[i.rec_type] <= 10;
    });
  }

  res.json({ recommendations: items, summary_by_status: summaryByStatus });
});

app.get('/api/v1/recommendations/:recId', requireAuth, async (req, res) => {
  const snap = await db.collection('recommendations').doc(req.params.recId).get();
  if (!snap.exists) return res.status(404).json({ detail: 'Rekomendasi tidak ditemukan.' });
  const r = { id: snap.id, ...snap.data() };
  const [{ map: prodMap }, { map: supMap }, logsSnap] = await Promise.all([
    loadCollectionMap('products'),
    loadCollectionMap('suppliers'),
    db.collection('decision_logs').where('recommendationId', '==', r.id).get(),
  ]);
  const p = prodMap.get(r.productId) || {};
  const rp = r.relatedProductId ? prodMap.get(r.relatedProductId) : null;
  const s = supMap.get(p.supplierId) || {};
  const decisionLogs = [];
  logsSnap.forEach((d) => {
    const x = d.data();
    decisionLogs.push({
      id: d.id,
      action: x.action,
      final_qty: x.finalQty,
      reason: x.reason,
      decided_by_name: x.decidedByName,
      role_name: x.roleName || '',
      decided_at: x.decidedAt,
    });
  });
  decisionLogs.sort((a, b) => String(b.decided_at || '').localeCompare(String(a.decided_at || '')));

  res.json({
    recommendation: {
      id: r.id,
      rec_type: r.recType,
      priority: r.priority,
      status: r.status,
      recommended_qty: r.recommendedQty,
      expected_impact: r.expectedImpact,
      rationale: r.rationale || {},
      sku: p.sku,
      product_name: p.name,
      unit_name: p.unitName || 'pcs',
      abc_class: p.abcClass,
      xyz_class: p.xyzClass,
      supplier_name: s.name || '-',
      related_product_name: rp?.name || null,
    },
    decision_logs: decisionLogs,
  });
});

app.patch('/api/v1/recommendations/:recId/decide', ...requireRoles(['owner_admin', 'store_manager']), async (req, res) => {
  const { action, final_qty, reason = '' } = req.body || {};
  if (!['approved', 'modified', 'rejected', 'executed'].includes(action)) {
    return res.status(400).json({ detail: 'Aksi keputusan tidak valid.' });
  }
  const cleanReason = String(reason || '').trim();
  if ((action === 'modified' || action === 'rejected') && cleanReason.length < 3) {
    return res.status(400).json({ detail: 'Catatan alasan wajib diisi saat mengubah nilai atau menolak rekomendasi.' });
  }
  const ref = db.collection('recommendations').doc(req.params.recId);
  const snap = await ref.get();
  if (!snap.exists) return res.status(404).json({ detail: 'Rekomendasi tidak ditemukan.' });
  const rec = snap.data();

  const finalQty = final_qty !== undefined && final_qty !== null ? Number(final_qty) : rec.recommendedQty;
  if (action === 'modified' && (!Number.isFinite(finalQty) || finalQty <= 0)) {
    return res.status(400).json({ detail: 'Kuantitas final harus lebih besar dari 0 untuk status Ubah Nilai.' });
  }

  const params = await getAllParameters();
  const cooldownDays = Number(params.reject_cooldown_days ?? 7);
  const today = new Date().toISOString().slice(0, 10);
  const cooldownUntil = action === 'rejected' ? isoDaysAgo(today, -cooldownDays) : null;

  await ref.update({ status: action, cooldownUntil });
  const logId = `dec_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  await db.collection('decision_logs').doc(logId).set({
    id: logId,
    recommendationId: req.params.recId,
    decidedBy: req.user.id,
    decidedByName: req.user.full_name,
    roleName: req.user.role_name,
    action,
    finalQty,
    reason: cleanReason || 'Disetujui sesuai rekomendasi DSS.',
    decidedAt: new Date().toISOString().slice(0, 19).replace('T', ' '),
  });
  await logAudit(req.user.id, req.user.full_name, req.user.email, 'recommendation_decision', {
    recommendation_id: req.params.recId,
    action,
    final_qty: finalQty,
    cooldown_until: cooldownUntil,
  });

  res.json({
    id: req.params.recId,
    status: action,
    final_qty: finalQty,
    cooldown_until: cooldownUntil,
    message: `Keputusan '${action}' berhasil disimpan secara permanen.`,
  });
});

app.post('/api/v1/recommendations/:recId/create-promo', ...requireRoles(['owner_admin', 'store_manager']), async (req, res) => {
  const ref = db.collection('recommendations').doc(req.params.recId);
  const snap = await ref.get();
  if (!snap.exists) return res.status(404).json({ detail: 'Rekomendasi tidak ditemukan.' });
  const rec = snap.data();
  const { map: prodMap } = await loadCollectionMap('products');
  const p1 = prodMap.get(rec.productId);
  const p2 = rec.relatedProductId ? prodMap.get(rec.relatedProductId) : null;
  if (!p1) return res.status(404).json({ detail: 'Produk rekomendasi tidak ditemukan.' });

  const today = new Date().toISOString().slice(0, 10);
  const endDate = isoDaysAgo(today, -14);
  const rat = rec.rationale || {};
  let promoType = 'discount';
  let disc = 10;
  let name = `Promo Hero ${p1.name}`.slice(0, 150);
  let targetMargin = 14;

  if (rec.recType === 'bundling') {
    promoType = 'bundle';
    disc = Number(rat.suggested_discount_pct || 8);
    name = `Bundling ${p1.name}${p2 ? ` + ${p2.name}` : ''}`.slice(0, 150);
    targetMargin = Number(rat.projected_bundle_margin_pct || 15);
  } else if (['near_expire', 'dead_stock', 'delist_review'].includes(rec.recType)) {
    promoType = 'clearance';
    disc = Number(rat.suggested_discount_pct || 25);
    name = `Clearance ${p1.name}`.slice(0, 150);
    targetMargin = 5;
  }

  const items = [
    { productId: p1.id, sku: p1.sku, promoPrice: Math.max(100, Math.round((p1.defaultPrice * (1 - disc / 100)) / 100) * 100), discountPct: disc },
  ];
  if (p2) {
    items.push({ productId: p2.id, sku: p2.sku, promoPrice: Math.max(100, Math.round((p2.defaultPrice * (1 - disc / 100)) / 100) * 100), discountPct: disc });
  }

  const promoId = `promo_${Date.now()}`;
  await db.collection('promos').doc(promoId).set({
    id: promoId,
    name,
    promoType,
    startDate: today,
    endDate,
    status: 'draft',
    targetMarginPct: targetMargin,
    createdBy: req.user.id,
    createdByName: req.user.full_name,
    createdAt: new Date().toISOString(),
    items,
  });

  await ref.update({ status: 'executed' });
  const logId = `dec_${Date.now()}`;
  await db.collection('decision_logs').doc(logId).set({
    id: logId,
    recommendationId: req.params.recId,
    decidedBy: req.user.id,
    decidedByName: req.user.full_name,
    roleName: req.user.role_name,
    action: 'executed',
    finalQty: rec.recommendedQty,
    reason: `Dikonversi menjadi draf eksperimen promo (${name}).`,
    decidedAt: new Date().toISOString().slice(0, 19).replace('T', ' '),
  });

  res.json({ promo_id: promoId, name, message: 'Draf eksperimen promo berhasil dibuat dari rekomendasi.' });
});

// =============================================================================
// 5. Promo Experiments & Uplift Evaluation (FR-11, UC-08)
// =============================================================================

app.get('/api/v1/promos', requireAuth, async (_req, res) => {
  const [{ list: promos }, { map: prodMap }, { list: summaries }] = await Promise.all([
    loadCollectionMap('promos'),
    loadCollectionMap('products'),
    loadCollectionMap('daily_sales_summary'),
  ]);
  promos.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  const results = promos.map((pr) => {
    const ev = evaluatePromoFromData(pr, prodMap, summaries);
    return {
      id: pr.id,
      name: pr.name,
      promo_type: pr.promoType,
      start_date: pr.startDate,
      end_date: pr.endDate,
      status: pr.status,
      target_margin_pct: pr.targetMarginPct,
      created_by_name: pr.createdByName || 'Manajer Toko',
      item_count: ev.items.length,
      uplift_pct: ev.uplift_pct,
      profit_delta: ev.profit_delta,
      promo_margin_pct: ev.promo_margin_pct,
      verdict: ev.verdict,
      verdict_code: ev.verdict_code,
      items: ev.items,
    };
  });
  res.json({ promos: results });
});

app.post('/api/v1/promos', ...requireRoles(['owner_admin', 'store_manager']), async (req, res) => {
  const { name, promo_type, start_date, end_date, status = 'active', target_margin_pct = 15, items = [] } = req.body || {};
  if (!name || String(name).trim().length < 2) return res.status(400).json({ detail: 'Nama promo wajib diisi.' });
  if (!start_date || !end_date || end_date < start_date) {
    return res.status(400).json({ detail: 'Tanggal akhir promo tidak boleh sebelum tanggal mulai.' });
  }
  if (!items.length) return res.status(400).json({ detail: 'Pilih minimal 1 SKU untuk promo.' });

  const { map: prodMap } = await loadCollectionMap('products');
  const promoId = `promo_${Date.now()}`;
  const cleanItems = items.map((it) => {
    const p = prodMap.get(String(it.product_id));
    return {
      productId: String(it.product_id),
      sku: p?.sku || '-',
      promoPrice: Number(it.promo_price),
      discountPct: Number(it.discount_pct || 0),
    };
  });

  await db.collection('promos').doc(promoId).set({
    id: promoId,
    name: String(name).trim(),
    promoType: promo_type || 'discount',
    startDate: start_date,
    endDate: end_date,
    status,
    targetMarginPct: Number(target_margin_pct),
    createdBy: req.user.id,
    createdByName: req.user.full_name,
    createdAt: new Date().toISOString(),
    items: cleanItems,
  });
  await logAudit(req.user.id, req.user.full_name, req.user.email, 'promo_create', { promo_id: promoId, name });
  res.json({ id: promoId, message: 'Eksperimen promo berhasil dibuat.' });
});

app.patch('/api/v1/promos/:promoId/status', ...requireRoles(['owner_admin', 'store_manager']), async (req, res) => {
  const { status } = req.body || {};
  if (!['draft', 'active', 'completed', 'cancelled'].includes(status)) {
    return res.status(400).json({ detail: 'Status promo tidak valid.' });
  }
  const ref = db.collection('promos').doc(req.params.promoId);
  const snap = await ref.get();
  if (!snap.exists) return res.status(404).json({ detail: 'Promo tidak ditemukan.' });
  await ref.update({ status });
  await logAudit(req.user.id, req.user.full_name, req.user.email, 'promo_status', { promo_id: req.params.promoId, status });
  res.json({ id: req.params.promoId, status });
});

app.get('/api/v1/promos/:promoId/evaluation', requireAuth, async (req, res) => {
  const snap = await db.collection('promos').doc(req.params.promoId).get();
  if (!snap.exists) return res.status(404).json({ detail: 'Promo tidak ditemukan.' });
  const [{ map: prodMap }, { list: summaries }] = await Promise.all([
    loadCollectionMap('products'),
    loadCollectionMap('daily_sales_summary'),
  ]);
  res.json(evaluatePromoFromData({ id: snap.id, ...snap.data() }, prodMap, summaries));
});

// =============================================================================
// 6. Master Products, Batch Inventory, Suppliers & Categories (FR-07, UC-06)
// =============================================================================

app.get('/api/v1/products', requireAuth, async (_req, res) => {
  const [{ list: products }, { map: catMap }, { map: supMap }, { list: summaries }] = await Promise.all([
    loadCollectionMap('products'),
    loadCollectionMap('categories'),
    loadCollectionMap('suppliers'),
    loadCollectionMap('daily_sales_summary'),
  ]);
  const refDate = getReferenceDateFromSummaries(summaries);
  const start30 = isoDaysAgo(refDate, 29);

  const sales30 = new Map();
  for (const s of summaries) {
    if (s.saleDate < start30 || s.saleDate > refDate) continue;
    for (const [sku, entry] of Object.entries(s.byProduct || {})) {
      const cur = sales30.get(sku) || { qty: 0, rev: 0 };
      cur.qty += Number(entry.qtySold || 0);
      cur.rev += Number(entry.revenueNet || 0);
      sales30.set(sku, cur);
    }
  }

  const out = products
    .map((p) => {
      const c = catMap.get(p.categoryId) || {};
      const s = supMap.get(p.supplierId) || {};
      const s30 = sales30.get(p.sku) || { qty: 0, rev: 0 };
      const marginPct = p.defaultPrice > 0 ? Number((((p.defaultPrice - p.defaultCost) / p.defaultPrice) * 100).toFixed(2)) : 0;
      return {
        id: p.id,
        sku: p.sku,
        barcode: p.barcode,
        name: p.name,
        category_id: p.categoryId,
        category_name: c.name || '-',
        target_margin_pct: c.targetMarginPct ?? 15,
        supplier_id: p.supplierId,
        supplier_name: s.name || '-',
        lead_time_days: s.leadTimeDays ?? 3,
        min_order_days: s.minOrderDays ?? 7,
        unit_name: p.unitName || 'pcs',
        default_cost: p.defaultCost,
        default_price: p.defaultPrice,
        moq: p.moq,
        is_perishable: Boolean(p.isPerishable),
        abc_class: p.abcClass,
        xyz_class: p.xyzClass,
        stock_on_hand: p.stockOnHand ?? 0,
        nearest_expiry_date: p.nearestExpiryDate || null,
        days_since_last_sale: p.daysSinceLastSale ?? 0,
        ads_30d: Number((s30.qty / 30).toFixed(2)),
        revenue_30d: Math.round(s30.rev),
        margin_pct: marginPct,
        is_active: p.isActive !== false,
      };
    })
    .sort((a, b) => b.revenue_30d - a.revenue_30d || a.sku.localeCompare(b.sku));

  res.json({ products: out, snapshot_date: refDate });
});

app.post('/api/v1/products', ...requireRoles(['owner_admin', 'purchasing_staff']), async (req, res) => {
  const b = req.body || {};
  const sku = String(b.sku || '').trim().toUpperCase();
  if (!sku || !b.name) return res.status(400).json({ detail: 'SKU dan nama produk wajib diisi.' });
  const id = `prod_${sku.toLowerCase().replace(/[^a-z0-9]/g, '_')}`;
  const ref = db.collection('products').doc(id);
  if ((await ref.get()).exists) return res.status(400).json({ detail: 'SKU sudah terdaftar.' });
  await ref.set({
    id,
    sku,
    barcode: b.barcode || null,
    name: String(b.name).trim(),
    categoryId: b.category_id || 'cat_sembako',
    supplierId: b.supplier_id || 'sup_001',
    unitName: b.unit_name || 'pcs',
    defaultCost: Number(b.default_cost || 0),
    defaultPrice: Number(b.default_price || 0),
    moq: Math.max(1, Number(b.moq || 1)),
    isPerishable: Boolean(b.is_perishable),
    abcClass: null,
    xyzClass: null,
    stockOnHand: 0,
    nearestExpiryDate: null,
    daysSinceLastSale: 0,
    isActive: true,
    updatedAt: new Date().toISOString(),
  });
  await logAudit(req.user.id, req.user.full_name, req.user.email, 'product_create', { id, sku });
  res.json({ id, message: 'Produk baru berhasil ditambahkan.' });
});

app.put('/api/v1/products/:productId', ...requireRoles(['owner_admin', 'purchasing_staff', 'store_manager']), async (req, res) => {
  const ref = db.collection('products').doc(req.params.productId);
  if (!(await ref.get()).exists) return res.status(404).json({ detail: 'Produk tidak ditemukan.' });
  const b = req.body || {};
  await ref.update({
    sku: String(b.sku || '').trim().toUpperCase(),
    barcode: b.barcode || null,
    name: String(b.name || '').trim(),
    categoryId: b.category_id,
    supplierId: b.supplier_id,
    unitName: b.unit_name || 'pcs',
    defaultCost: Number(b.default_cost || 0),
    defaultPrice: Number(b.default_price || 0),
    moq: Math.max(1, Number(b.moq || 1)),
    isPerishable: Boolean(b.is_perishable),
    isActive: b.is_active !== false,
    updatedAt: new Date().toISOString(),
  });
  await logAudit(req.user.id, req.user.full_name, req.user.email, 'product_update', { product_id: req.params.productId });
  res.json({ id: req.params.productId, message: 'Data produk berhasil diperbarui.' });
});

app.patch('/api/v1/products/:productId/inventory', ...requireRoles(['owner_admin', 'purchasing_staff', 'store_manager']), async (req, res) => {
  const ref = db.collection('products').doc(req.params.productId);
  const snap = await ref.get();
  if (!snap.exists) return res.status(404).json({ detail: 'Produk tidak ditemukan.' });
  const b = req.body || {};
  await ref.update({
    stockOnHand: Math.max(0, Number(b.stock_on_hand ?? 0)),
    nearestExpiryDate: b.nearest_expiry_date ? String(b.nearest_expiry_date).trim() : null,
    updatedAt: new Date().toISOString(),
  });
  await runFullAnalytics();
  await logAudit(req.user.id, req.user.full_name, req.user.email, 'inventory_update', {
    sku: snap.data().sku,
    stock_on_hand: b.stock_on_hand,
    nearest_expiry_date: b.nearest_expiry_date,
  });
  res.json({ message: 'Stok dan tanggal kedaluwarsa diperbarui, mesin rekomendasi telah dihitung ulang.' });
});

app.get('/api/v1/suppliers', requireAuth, async (_req, res) => {
  const [{ list: suppliers }, { list: products }] = await Promise.all([loadCollectionMap('suppliers'), loadCollectionMap('products')]);
  const counts = {};
  for (const p of products) if (p.isActive !== false) counts[p.supplierId] = (counts[p.supplierId] || 0) + 1;
  suppliers.sort((a, b) => String(a.code).localeCompare(String(b.code)));
  res.json({
    suppliers: suppliers.map((s) => ({
      id: s.id,
      code: s.code,
      name: s.name,
      contact_phone: s.contactPhone || '',
      lead_time_days: s.leadTimeDays,
      min_order_days: s.minOrderDays,
      product_count: counts[s.id] || 0,
    })),
  });
});

app.post('/api/v1/suppliers', ...requireRoles(['owner_admin', 'purchasing_staff']), async (req, res) => {
  const b = req.body || {};
  const code = String(b.code || '').trim().toUpperCase();
  if (!code || !b.name) return res.status(400).json({ detail: 'Kode dan nama supplier wajib diisi.' });
  const id = `sup_${code.toLowerCase().replace(/[^a-z0-9]/g, '_')}`;
  await db.collection('suppliers').doc(id).set({
    id,
    code,
    name: String(b.name).trim(),
    contactPhone: b.contact_phone || null,
    leadTimeDays: Math.max(0, Number(b.lead_time_days ?? 3)),
    minOrderDays: Math.max(1, Number(b.min_order_days ?? 7)),
  });
  await logAudit(req.user.id, req.user.full_name, req.user.email, 'supplier_create', { code, name: b.name });
  res.json({ id, message: 'Supplier berhasil ditambahkan.' });
});

app.put('/api/v1/suppliers/:supplierId', ...requireRoles(['owner_admin', 'purchasing_staff']), async (req, res) => {
  const ref = db.collection('suppliers').doc(req.params.supplierId);
  if (!(await ref.get()).exists) return res.status(404).json({ detail: 'Supplier tidak ditemukan.' });
  const b = req.body || {};
  await ref.update({
    code: String(b.code || '').trim().toUpperCase(),
    name: String(b.name || '').trim(),
    contactPhone: b.contact_phone || null,
    leadTimeDays: Math.max(0, Number(b.lead_time_days ?? 3)),
    minOrderDays: Math.max(1, Number(b.min_order_days ?? 7)),
  });
  await runFullAnalytics();
  await logAudit(req.user.id, req.user.full_name, req.user.email, 'supplier_update', { supplier_id: req.params.supplierId });
  res.json({ id: req.params.supplierId, message: 'Data supplier diperbarui & ROP telah dihitung ulang.' });
});

app.get('/api/v1/categories', requireAuth, async (_req, res) => {
  const [{ list: categories }, { list: products }] = await Promise.all([loadCollectionMap('categories'), loadCollectionMap('products')]);
  const counts = {};
  for (const p of products) if (p.isActive !== false) counts[p.categoryId] = (counts[p.categoryId] || 0) + 1;
  categories.sort((a, b) => String(a.name).localeCompare(String(b.name)));
  res.json({
    categories: categories.map((c) => ({
      id: c.id,
      name: c.name,
      target_margin_pct: c.targetMarginPct,
      product_count: counts[c.id] || 0,
    })),
  });
});

app.put('/api/v1/categories/:categoryId', ...requireRoles(['owner_admin', 'store_manager']), async (req, res) => {
  const ref = db.collection('categories').doc(req.params.categoryId);
  if (!(await ref.get()).exists) return res.status(404).json({ detail: 'Kategori tidak ditemukan.' });
  const b = req.body || {};
  await ref.update({ name: String(b.name || '').trim(), targetMarginPct: Number(b.target_margin_pct ?? 15) });
  await logAudit(req.user.id, req.user.full_name, req.user.email, 'category_update', { category_id: req.params.categoryId });
  res.json({ id: req.params.categoryId, message: 'Target margin kategori diperbarui.' });
});

// =============================================================================
// 7. Exports: Restock PO Draft & Promo Summary (CSV / Printable PDF) (FR-16)
// =============================================================================

async function fetchRestockDraft(includePending = false) {
  const allowed = includePending ? ['approved', 'modified', 'pending'] : ['approved', 'modified'];
  const [{ list: recs }, { map: prodMap }, { map: supMap }, { list: logs }] = await Promise.all([
    loadCollectionMap('recommendations'),
    loadCollectionMap('products'),
    loadCollectionMap('suppliers'),
    loadCollectionMap('decision_logs'),
  ]);
  const lastLogByRec = new Map();
  logs
    .sort((a, b) => String(b.decidedAt || '').localeCompare(String(a.decidedAt || '')))
    .forEach((l) => {
      if (!lastLogByRec.has(l.recommendationId)) lastLogByRec.set(l.recommendationId, l);
    });

  return recs
    .filter((r) => r.recType === 'restock' && allowed.includes(r.status))
    .map((r) => {
      const p = prodMap.get(r.productId) || {};
      const s = supMap.get(p.supplierId) || {};
      const log = lastLogByRec.get(r.id);
      const orderQty = Number(log?.finalQty ?? r.recommendedQty ?? 0);
      const defaultCost = Number(p.defaultCost || 0);
      return {
        recommendation_id: r.id,
        rec_date: r.recDate,
        priority: r.priority,
        status: r.status,
        order_qty: orderQty,
        decision_note: log?.reason || '-',
        approved_by: log?.decidedByName || '-',
        sku: p.sku || '-',
        product_name: p.name || '-',
        unit_name: p.unitName || 'pcs',
        default_cost: defaultCost,
        moq: p.moq || 1,
        abc_class: p.abcClass || '-',
        supplier_code: s.code || 'NON-SUP',
        supplier_name: s.name || 'Supplier Belum Ditentukan',
        supplier_phone: s.contactPhone || '-',
        lead_time_days: s.leadTimeDays ?? 3,
        est_line_cost: Math.round(orderQty * defaultCost),
      };
    })
    .sort((a, b) => a.supplier_name.localeCompare(b.supplier_name) || a.sku.localeCompare(b.sku));
}

app.get('/api/v1/exports/restock', requireAuth, async (req, res) => {
  const format = String(req.query.format || 'json');
  const includePending = req.query.include_pending === 'true';
  const [items, params] = await Promise.all([fetchRestockDraft(includePending), getAllParameters()]);
  const storeName = params.store_name || 'Amanmart';

  if (format === 'json') {
    const grouped = new Map();
    for (const item of items) {
      if (!grouped.has(item.supplier_code)) {
        grouped.set(item.supplier_code, {
          supplier_code: item.supplier_code,
          supplier_name: item.supplier_name,
          supplier_phone: item.supplier_phone,
          lead_time_days: item.lead_time_days,
          total_cost: 0,
          items: [],
        });
      }
      const g = grouped.get(item.supplier_code);
      g.items.push(item);
      g.total_cost += item.est_line_cost;
    }
    return res.json({
      store_name: storeName,
      generated_at: new Date().toISOString().slice(0, 16).replace('T', ' '),
      suppliers: [...grouped.values()],
      grand_total_cost: items.reduce((a, i) => a + i.est_line_cost, 0),
      total_skus: items.length,
    });
  }

  if (format === 'csv') {
    const csv = toCsv(
      ['Supplier Code', 'Supplier Name', 'Phone', 'Lead Time (Hari)', 'SKU', 'Nama Produk', 'Kelas ABC', 'Satuan', 'Status', 'Qty Order', 'MOQ', 'HPP Satuan (Rp)', 'Estimasi Total PO (Rp)', 'Disetujui Oleh', 'Catatan'],
      items.map((i) => [i.supplier_code, i.supplier_name, i.supplier_phone, i.lead_time_days, i.sku, i.product_name, i.abc_class, i.unit_name, i.status, i.order_qty, i.moq, i.default_cost, i.est_line_cost, i.approved_by, i.decision_note])
    );
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="draf_po_restock_${storeName.toLowerCase()}.csv"`);
    return res.send(csv);
  }

  const grandTotal = items.reduce((a, i) => a + i.est_line_cost, 0);
  const rowsHtml = items.length
    ? items
        .map(
          (i) => `<tr>
            <td><strong>${i.supplier_name}</strong><br><small>${i.supplier_phone}</small></td>
            <td><code>${i.sku}</code></td>
            <td>${i.product_name}</td>
            <td style="text-align:center">${i.status.toUpperCase()}</td>
            <td style="text-align:right"><strong>${i.order_qty}</strong> ${i.unit_name}</td>
            <td style="text-align:right">Rp ${i.default_cost.toLocaleString('id-ID')}</td>
            <td style="text-align:right"><strong>Rp ${i.est_line_cost.toLocaleString('id-ID')}</strong></td>
          </tr>`
        )
        .join('')
    : '<tr><td colspan="7" style="text-align:center;padding:24px;color:#666;">Belum ada item restock yang disetujui untuk dicetak.</td></tr>';

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(`<!DOCTYPE html><html lang="id"><head><meta charset="UTF-8"><title>Draf Purchase Order Restock — ${storeName}</title>
  <style>body{font-family:system-ui,sans-serif;color:#1b241e;margin:32px}.header{display:flex;justify-content:space-between;align-items:center;border-bottom:2px solid #007A33;padding-bottom:14px;margin-bottom:20px}.header img{height:48px}table{width:100%;border-collapse:collapse;font-size:13px}th,td{border:1px solid #d7e2d9;padding:8px 10px}th{background:#eef7f0;color:#005a25;text-align:left}.summary{margin-top:18px;text-align:right;font-size:15px}.print-btn{background:#007A33;color:#fff;border:none;padding:8px 16px;border-radius:6px;cursor:pointer;font-weight:600}@media print{.no-print{display:none}body{margin:12px}}</style>
  </head><body>
  <div class="header"><div><img src="/assets/logo-amanmart.png" alt="${storeName}"><div style="font-size:12px;color:#55635a;margin-top:4px">Decision Support System — Draf Purchase Order Restock per Supplier</div></div>
  <div style="text-align:right;font-size:12px"><div><strong>Tanggal Cetak:</strong> ${new Date().toLocaleString('id-ID')}</div><div><strong>Dicetak oleh:</strong> ${req.user.full_name} (${req.user.role_name})</div><button class="print-btn no-print" style="margin-top:8px" onclick="window.print()">Cetak / Simpan PDF</button></div></div>
  <table><thead><tr><th>Supplier</th><th>SKU</th><th>Nama Produk</th><th>Status</th><th>Qty Order</th><th>HPP Satuan</th><th>Estimasi Total</th></tr></thead><tbody>${rowsHtml}</tbody></table>
  <div class="summary">Total SKU: <strong>${items.length}</strong> &nbsp;|&nbsp; Grand Total Estimasi PO: <strong style="color:#007A33">Rp ${grandTotal.toLocaleString('id-ID')}</strong></div>
  </body></html>`);
});

app.get('/api/v1/exports/promos', requireAuth, async (req, res) => {
  const format = String(req.query.format || 'csv');
  const [{ list: promos }, { map: prodMap }, { list: summaries }, params] = await Promise.all([
    loadCollectionMap('promos'),
    loadCollectionMap('products'),
    loadCollectionMap('daily_sales_summary'),
    getAllParameters(),
  ]);
  const evals = promos.map((pr) => evaluatePromoFromData(pr, prodMap, summaries));
  const storeName = params.store_name || 'Amanmart';

  if (format === 'csv') {
    const csv = toCsv(
      ['Nama Promo', 'Tipe', 'Status', 'Periode', 'ADS Pra-Promo', 'ADS Promo', 'Uplift (%)', 'Selisih Laba Kotor (Rp)', 'Margin Promo (%)', 'Hasil Evaluasi'],
      evals.map((e) => [e.promo.name, e.promo.promo_type, e.promo.status, `${e.promo.start_date} s/d ${e.promo.end_date}`, e.pre_ads, e.promo_ads, e.uplift_pct, e.profit_delta, e.promo_margin_pct, e.verdict])
    );
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="ringkasan_promo_${storeName.toLowerCase()}.csv"`);
    return res.send(csv);
  }

  const rowsHtml = evals
    .map(
      (e) => `<tr><td><strong>${e.promo.name}</strong></td><td>${e.promo.promo_type}</td><td>${e.promo.start_date} s/d ${e.promo.end_date}</td><td style="text-align:right">${e.pre_ads} → ${e.promo_ads}</td><td style="text-align:right">${e.uplift_pct >= 0 ? '+' : ''}${e.uplift_pct}%</td><td style="text-align:right">Rp ${e.profit_delta.toLocaleString('id-ID')}</td><td><strong>${e.verdict}</strong></td></tr>`
    )
    .join('');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(`<!DOCTYPE html><html lang="id"><head><meta charset="UTF-8"><title>Ringkasan Evaluasi Promo — ${storeName}</title><style>body{font-family:system-ui,sans-serif;margin:32px;color:#1b241e}table{width:100%;border-collapse:collapse;font-size:13px}th,td{border:1px solid #d7e2d9;padding:8px 10px}th{background:#eef7f0;color:#005a25}.no-print{background:#007A33;color:#fff;border:none;padding:8px 16px;border-radius:6px;cursor:pointer}@media print{.no-print{display:none}}</style></head><body><div style="display:flex;justify-content:space-between;align-items:center;border-bottom:2px solid #007A33;padding-bottom:12px;margin-bottom:20px"><div><img src="/assets/logo-amanmart.png" style="height:44px"><div>Ringkasan Eksperimen &amp; Evaluasi Uplift Promo</div></div><button class="no-print" onclick="window.print()">Cetak / Simpan PDF</button></div><table><thead><tr><th>Nama Promo</th><th>Tipe</th><th>Periode</th><th>ADS (Pra → Promo)</th><th>Uplift</th><th>Selisih Laba</th><th>Hasil</th></tr></thead><tbody>${rowsHtml}</tbody></table></body></html>`);
});

// =============================================================================
// 8. Notifications, Global Settings, Users & Audit Logs (FR-02, FR-03, FR-17)
// =============================================================================

app.get('/api/v1/notifications', requireAuth, async (req, res) => {
  const { list } = await loadCollectionMap('notifications');
  const filtered = list
    .filter((n) => n.targetRole === 'all' || n.targetRole === req.user.role_code || req.user.role_code === 'owner_admin')
    .map((n) => ({
      id: n.id,
      category: n.category,
      severity: n.severity,
      title: n.title,
      message: n.message,
      is_read: (n.readByUids || []).includes(req.user.id),
      created_at: n.createdAt,
    }))
    .sort((a, b) => Number(a.is_read) - Number(b.is_read) || String(b.created_at || '').localeCompare(String(a.created_at || '')));
  res.json({ notifications: filtered, unread_count: filtered.filter((n) => !n.is_read).length });
});

app.patch('/api/v1/notifications/:notifId/read', requireAuth, async (req, res) => {
  const ref = db.collection('notifications').doc(req.params.notifId);
  const snap = await ref.get();
  if (snap.exists) {
    const readBy = new Set(snap.data().readByUids || []);
    readBy.add(req.user.id);
    await ref.update({ readByUids: [...readBy] });
  }
  res.json({ ok: true });
});

app.get('/api/v1/settings/parameters', ...requireRoles(['owner_admin']), async (_req, res) => {
  const { list } = await loadCollectionMap('system_parameters');
  res.json({
    parameters: list
      .map((p) => ({ param_key: p.paramKey || p.id, value: p.value, description: p.description || '', updated_at: p.updatedAt }))
      .sort((a, b) => a.param_key.localeCompare(b.param_key)),
  });
});

app.put('/api/v1/settings/parameters', ...requireRoles(['owner_admin']), async (req, res) => {
  const { parameters = {}, recalculate = true } = req.body || {};
  const batch = db.batch();
  const now = new Date().toISOString();
  for (const [k, v] of Object.entries(parameters)) {
    batch.set(
      db.collection('system_parameters').doc(k),
      { paramKey: k, value: v, updatedBy: req.user.id, updatedAt: now },
      { merge: true }
    );
  }
  await batch.commit();
  await logAudit(req.user.id, req.user.full_name, req.user.email, 'parameters_update', parameters);
  const analytics = recalculate ? await runFullAnalytics() : null;
  res.json({ message: 'Parameter global berhasil disimpan secara permanen.', analytics });
});

app.get('/api/v1/users', ...requireRoles(['owner_admin']), async (_req, res) => {
  const [{ list: users }, { map: privMap }] = await Promise.all([loadCollectionMap('users'), loadCollectionMap('users_private')]);
  res.json({
    users: users.map((u) => ({
      id: u.id,
      full_name: u.displayName || '-',
      email: privMap.get(u.id)?.email || '-',
      role_code: u.role || 'purchasing_staff',
      role_name: ROLE_NAMES[u.role] || u.role,
      is_active: u.isActive !== false,
      created_at: u.createdAt,
    })),
    roles: Object.entries(ROLE_NAMES).map(([code, name]) => ({ code, name })),
  });
});

app.put('/api/v1/users/:targetUserId', ...requireRoles(['owner_admin']), async (req, res) => {
  const targetId = req.params.targetUserId;
  const ref = db.collection('users').doc(targetId);
  const snap = await ref.get();
  if (!snap.exists) return res.status(404).json({ detail: 'Pengguna tidak ditemukan.' });
  const { full_name, role_code, is_active } = req.body || {};
  if (targetId === req.user.id && is_active === false) {
    return res.status(400).json({ detail: 'Anda tidak dapat menonaktifkan akun Anda sendiri.' });
  }
  const updateObj = { updatedAt: new Date().toISOString() };
  if (full_name) updateObj.displayName = String(full_name).trim();
  if (role_code && ROLE_NAMES[role_code]) updateObj.role = role_code;
  if (typeof is_active === 'boolean') updateObj.isActive = is_active;

  await ref.update(updateObj);
  await logAudit(req.user.id, req.user.full_name, req.user.email, 'user_update', { target_uid: targetId, role_code, is_active });
  res.json({ message: 'Data pengguna berhasil diperbarui.' });
});

app.get('/api/v1/audit-logs', ...requireRoles(['owner_admin']), async (_req, res) => {
  const { list } = await loadCollectionMap('audit_logs');
  list.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  res.json({
    audit_logs: list.slice(0, 80).map((l) => ({
      id: l.id,
      full_name: l.fullName || 'Sistem',
      email: l.email || '',
      action_type: l.actionType,
      detail: l.detail || {},
      created_at: String(l.createdAt || '').slice(0, 19).replace('T', ' '),
    })),
  });
});

// =============================================================================
// Static Frontend Serving
// =============================================================================

app.use('/assets', express.static(path.join(FRONTEND_DIR, 'assets')));
app.use('/css', express.static(path.join(FRONTEND_DIR, 'css')));
app.use('/js', express.static(path.join(FRONTEND_DIR, 'js')));

app.get('/', (_req, res) => {
  res.sendFile(path.join(FRONTEND_DIR, 'index.html'));
});

const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.K_SERVICE ? '0.0.0.0' : '127.0.0.1';

app.listen(PORT, HOST, () => {
  console.log(`Amanmart DSS server listening on http://localhost:${PORT}`);
});
