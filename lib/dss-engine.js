/**
 * DSS Analytics & Recommendation Engine for Amanmart Retail MVP (Firestore Edition).
 * Faithfully implements every formula in 05_spesifikasi_logika_rekomendasi_dan_kpi.md:
 * - ABC-XYZ classification (80/15/5 cumulative revenue + daily demand CV)
 * - ROP & Safety Stock (Z per ABC class, lead_time_days, min_order_days, MOQ)
 * - Hero Product detection (0.45 freq + 0.35 revenue + 0.20 margin)
 * - Bundling / Cross-Selling (Cold-Start rule-based + Apriori Market Basket Analysis)
 * - Near-Expire (<=30d / High <=14d) & Dead Stock (>=45d) / Delist Review (>=60d)
 * - Anti-spam (no duplicate pending + reject cooldown_until)
 * - Promo Uplift & Gross Profit evaluation
 * - Daily morning briefing notifications (broadcast via Firestore realtime)
 */
import { db, getAllParameters } from './firebase-admin.js';

function isoDaysAgo(refIso, offsetDays) {
  const d = new Date(`${refIso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - offsetDays);
  return d.toISOString().slice(0, 10);
}

function daysBetween(isoA, isoB) {
  const a = new Date(`${isoA}T00:00:00Z`);
  const b = new Date(`${isoB}T00:00:00Z`);
  return Math.round((b - a) / 86400000);
}

export async function loadCollectionMap(colName) {
  const snap = await db.collection(colName).get();
  const list = [];
  const map = new Map();
  snap.forEach((doc) => {
    const obj = { id: doc.id, ...doc.data() };
    list.push(obj);
    map.set(doc.id, obj);
  });
  return { list, map };
}

export function getReferenceDateFromSummaries(summaries) {
  if (!summaries.length) return new Date().toISOString().slice(0, 10);
  let maxD = summaries[0].saleDate;
  for (const s of summaries) {
    if (s.saleDate > maxD) maxD = s.saleDate;
  }
  return maxD;
}

export function computeColdStartStatus(summaries, params) {
  const mbaThreshold = Number(params.mba_min_receipts ?? 3000);
  const totalReceipts = summaries.reduce((acc, s) => acc + Number(s.totalReceipts || 0), 0);
  const activeDays = summaries.length;
  const sortedDates = summaries.map((s) => s.saleDate).sort();

  let phase = 'phase_1';
  let label = 'Fase Cold Start (Bulan 1)';
  let bundlingMode = 'rule_based';
  let description = `Mode cold start (${activeDays} hari, ${totalReceipts.toLocaleString('id-ID')} struk). Fokus hero product harian, deteksi dini stok macet, dan bundling lintas-kategori.`;

  if (totalReceipts >= mbaThreshold) {
    phase = 'phase_3';
    label = 'Fase Data Matang (Bulan 4+)';
    bundlingMode = 'apriori';
    description = `Apriori Market Basket Analysis aktif otomatis (${totalReceipts.toLocaleString('id-ID')} struk ≥ ${mbaThreshold.toLocaleString('id-ID')}).`;
  } else if (activeDays >= 30 || totalReceipts >= 1000) {
    phase = 'phase_2';
    label = 'Fase Pertumbuhan (Bulan 2–3)';
    bundlingMode = 'hybrid_rule';
    description = `ROP dinamis, ABC-XYZ, dan evaluasi promo aktif (${activeDays} hari, ${totalReceipts.toLocaleString('id-ID')} struk). Bundling memakai aturan kategori + sinyal ko-okurensi (Apriori penuh aktif di ${mbaThreshold.toLocaleString('id-ID')} struk).`;
  }

  return {
    phase,
    label,
    bundling_mode: bundlingMode,
    total_receipts: totalReceipts,
    active_days: activeDays,
    mba_min_receipts: mbaThreshold,
    progress_to_mba_pct: Math.min(100, Number(((totalReceipts / Math.max(1, mbaThreshold)) * 100).toFixed(1))),
    first_date: sortedDates[0] || null,
    last_date: sortedDates[sortedDates.length - 1] || null,
    description,
  };
}

export function computeProductStats(products, summaries, refDate, lookbackDays = 30) {
  const startDate = isoDaysAgo(refDate, lookbackDays - 1);
  const windowSummaries = summaries.filter((s) => s.saleDate >= startDate && s.saleDate <= refDate);
  const windowDays = Math.max(1, Math.min(lookbackDays, windowSummaries.length || lookbackDays));
  const dateList = Array.from({ length: windowDays }, (_, i) => isoDaysAgo(refDate, i));
  const byDate = new Map(windowSummaries.map((s) => [s.saleDate, s]));

  const stats = new Map();
  for (const p of products) {
    if (p.isActive === false) continue;
    let totalQty = 0;
    let receipts = 0;
    let revenue = 0;
    let profit = 0;
    let activeDays = 0;
    const series = [];

    for (const d of dateList) {
      const dayDoc = byDate.get(d);
      const entry = dayDoc?.byProduct?.[p.sku];
      const q = Number(entry?.qtySold || 0);
      series.push(q);
      if (q > 0) activeDays += 1;
      totalQty += q;
      receipts += Number(entry?.receiptCount || 0);
      revenue += Number(entry?.revenueNet || 0);
      profit += Number(entry?.grossProfit || 0);
    }

    const ads = totalQty / windowDays;
    const variance = series.reduce((acc, x) => acc + (x - ads) ** 2, 0) / windowDays;
    const sigma = Math.sqrt(variance);
    const cv = ads > 0 ? sigma / ads : 9.99;
    const marginPct =
      revenue > 0
        ? (profit / revenue) * 100
        : p.defaultPrice > 0
          ? ((p.defaultPrice - p.defaultCost) / p.defaultPrice) * 100
          : 0;

    stats.set(p.id, {
      ads: Number(ads.toFixed(3)),
      sigma: Number(sigma.toFixed(3)),
      cv: Number(cv.toFixed(3)),
      totalQty: Number(totalQty.toFixed(3)),
      receipts,
      revenue: Number(revenue.toFixed(2)),
      profit: Number(profit.toFixed(2)),
      marginPct: Number(marginPct.toFixed(2)),
      activeDays,
      windowDays,
    });
  }
  return stats;
}

function computeAssociationPairs(summaries, productsBySku) {
  let totalTx = 0;
  const itemCounts = new Map();
  const pairCounts = new Map();

  for (const s of summaries) {
    totalTx += Number(s.totalReceipts || 0);
    for (const [sku, entry] of Object.entries(s.byProduct || {})) {
      itemCounts.set(sku, (itemCounts.get(sku) || 0) + Number(entry.receiptCount || 0));
    }
    for (const [pairKey, cnt] of Object.entries(s.pairCounts || {})) {
      pairCounts.set(pairKey, (pairCounts.get(pairKey) || 0) + Number(cnt || 0));
    }
  }

  if (totalTx === 0) return [];
  const rules = [];
  for (const [pairKey, cnt] of pairCounts.entries()) {
    const [skuA, skuB] = pairKey.split('|');
    const pA = productsBySku.get(skuA);
    const pB = productsBySku.get(skuB);
    if (!pA || !pB) continue;
    const support = cnt / totalTx;
    if (support < 0.015) continue;
    const cntA = itemCounts.get(skuA) || 1;
    const cntB = itemCounts.get(skuB) || 1;
    const confAB = cnt / cntA;
    const confBA = cnt / cntB;
    const useAB = confAB >= confBA;
    const antecedent = useAB ? pA : pB;
    const consequent = useAB ? pB : pA;
    const conf = useAB ? confAB : confBA;
    const pCons = (useAB ? cntB : cntA) / totalTx;
    const lift = pCons > 0 ? conf / pCons : 0;
    if (conf >= 0.25 && lift > 1.2) {
      rules.push({
        productId: antecedent.id,
        relatedProductId: consequent.id,
        support: Number(support.toFixed(4)),
        confidence: Number(conf.toFixed(4)),
        lift: Number(lift.toFixed(2)),
      });
    }
  }
  rules.sort((a, b) => b.lift - a.lift || b.support - a.support);
  return rules;
}

export async function runFullAnalytics() {
  const [params, { list: products }, { map: catMap }, { map: supMap }, { list: summaries }, { list: existingRecs }, { list: promos }] =
    await Promise.all([
      getAllParameters(),
      loadCollectionMap('products'),
      loadCollectionMap('categories'),
      loadCollectionMap('suppliers'),
      loadCollectionMap('daily_sales_summary'),
      loadCollectionMap('recommendations'),
      loadCollectionMap('promos'),
    ]);

  const refDate = getReferenceDateFromSummaries(summaries);
  const deadStockDays = Number(params.dead_stock_days ?? 45);
  const nearExpireDays = Number(params.near_expire_days ?? 30);
  const zClassA = Number(params.service_level_z ?? 1.65);
  const minMarginTarget = Number(params.min_margin_pct ?? 15.0);
  const zMap = { A: zClassA, B: 1.28, C: 0.84 };

  const activeProducts = products.filter((p) => p.isActive !== false);
  const prodById = new Map(activeProducts.map((p) => [p.id, p]));
  const prodBySku = new Map(activeProducts.map((p) => [p.sku, p]));

  // Refresh daysSinceLastSale from daily_sales_summary
  const lastSaleMap = new Map();
  for (const s of summaries) {
    for (const [sku, entry] of Object.entries(s.byProduct || {})) {
      if (Number(entry.qtySold || 0) > 0) {
        const cur = lastSaleMap.get(sku);
        if (!cur || s.saleDate > cur) lastSaleMap.set(sku, s.saleDate);
      }
    }
  }

  const stats = computeProductStats(activeProducts, summaries, refDate, 30);

  // 1. ABC-XYZ classification
  const sortedByRev = [...activeProducts].sort(
    (a, b) => (stats.get(b.id)?.revenue || 0) - (stats.get(a.id)?.revenue || 0)
  );
  const totalRev = sortedByRev.reduce((acc, p) => acc + (stats.get(p.id)?.revenue || 0), 0);
  let cumRev = 0;

  const batch = db.batch();
  const abcMap = new Map();
  sortedByRev.forEach((p, idx) => {
    const st = stats.get(p.id) || { revenue: 0, ads: 0, cv: 9.99 };
    const prevPct = totalRev > 0 ? cumRev / totalRev : 1;
    cumRev += st.revenue;
    const abc = totalRev <= 0 ? 'C' : idx === 0 || prevPct < 0.8 ? 'A' : prevPct < 0.95 ? 'B' : 'C';
    const xyz = st.ads <= 0 ? 'Z' : st.cv <= 0.5 ? 'X' : st.cv <= 1.0 ? 'Y' : 'Z';
    abcMap.set(p.id, { abc, xyz });
    p.abcClass = abc;
    p.xyzClass = xyz;

    const lastSale = lastSaleMap.get(p.sku);
    if (lastSale) {
      p.daysSinceLastSale = Math.max(0, daysBetween(lastSale, refDate));
    }

    batch.update(db.collection('products').doc(p.id), {
      abcClass: abc,
      xyzClass: xyz,
      daysSinceLastSale: p.daysSinceLastSale ?? 0,
      updatedAt: new Date().toISOString(),
    });
  });

  // 2. Hero Product scores (0.45 freq + 0.35 rev + 0.20 margin)
  const soldProducts = activeProducts.filter((p) => (stats.get(p.id)?.revenue || 0) > 0);
  const maxRec = Math.max(...soldProducts.map((p) => stats.get(p.id).receipts), 1);
  const maxRev = Math.max(...soldProducts.map((p) => stats.get(p.id).revenue), 1);
  const maxMgn = Math.max(...soldProducts.map((p) => Math.max(0, stats.get(p.id).marginPct)), 1);

  const heroList = soldProducts
    .map((p) => {
      const st = stats.get(p.id);
      const freqScore = st.receipts / maxRec;
      const revScore = st.revenue / maxRev;
      const marginScore = Math.max(0, st.marginPct) / maxMgn;
      const heroScore = Number((0.45 * freqScore + 0.35 * revScore + 0.2 * marginScore).toFixed(4));
      return {
        product: p,
        heroScore,
        freqScore: Number(freqScore.toFixed(3)),
        revScore: Number(revScore.toFixed(3)),
        marginScore: Number(marginScore.toFixed(3)),
        isTrafficDriver: freqScore >= 0.55 && st.marginPct < 14,
      };
    })
    .sort((a, b) => b.heroScore - a.heroScore);

  const topHeroCount = Math.max(1, Math.ceil(heroList.length * 0.2));
  const topHeroes = heroList.slice(0, topHeroCount);

  // Anti-spam check helper
  const canCreate = (productId, recType) => {
    for (const r of existingRecs) {
      if (r.productId !== productId || r.recType !== recType) continue;
      if (r.status === 'pending') return false;
      if (r.status === 'rejected' && r.cooldownUntil && r.cooldownUntil >= refDate) return false;
    }
    return true;
  };

  let createdCount = 0;
  const createdByType = {};
  const addRec = (docObj) => {
    const id = `rec_${Date.now()}_${createdCount}_${Math.random().toString(36).slice(2, 6)}`;
    const full = { id, recDate: refDate, status: 'pending', cooldownUntil: null, createdAt: new Date().toISOString(), ...docObj };
    batch.set(db.collection('recommendations').doc(id), full);
    existingRecs.push(full);
    createdCount += 1;
    createdByType[docObj.recType] = (createdByType[docObj.recType] || 0) + 1;
  };

  // 3. Restock (ROP & Safety Stock)
  for (const p of activeProducts) {
    const st = stats.get(p.id);
    if (!st || st.activeDays < 7 || st.ads <= 0) continue;
    const stock = Number(p.stockOnHand ?? 0);
    const sup = supMap.get(p.supplierId);
    const leadTime = Number(sup?.leadTimeDays ?? 3);
    const minOrderDays = Number(sup?.minOrderDays ?? 7);
    const moq = Math.max(1, Number(p.moq || 1));
    const { abc, xyz } = abcMap.get(p.id) || { abc: 'C', xyz: 'Z' };
    const zVal = zMap[abc] ?? 0.84;

    const safetyStock = zVal * st.sigma * Math.sqrt(Math.max(1, leadTime));
    const rop = st.ads * leadTime + safetyStock;
    if (stock <= rop && canCreate(p.id, 'restock')) {
      const targetStock = st.ads * (leadTime + minOrderDays) + safetyStock;
      const recQty = Math.max(moq, Math.ceil(Math.max(0, targetStock - stock)));
      const daysCover = st.ads > 0 ? Number((stock / st.ads).toFixed(1)) : 0;
      const estImpact = Math.round(recQty * Number(p.defaultPrice));
      const estPoCost = Math.round(recQty * Number(p.defaultCost));
      const priority =
        stock <= 0 || (abc === 'A' && daysCover <= leadTime)
          ? 'high'
          : abc === 'A' || abc === 'B' || daysCover <= leadTime * 1.2
            ? 'medium'
            : 'low';

      addRec({
        recType: 'restock',
        productId: p.id,
        relatedProductId: null,
        priority,
        recommendedQty: recQty,
        expectedImpact: estImpact,
        rationale: {
          summary: `Stok tersisa ${Math.round(stock)} ${p.unitName} (≤ ROP ${rop.toFixed(1)}). Dengan ADS ${st.ads} ${p.unitName}/hari dan lead time ${leadTime} hari, stok diperkirakan habis dalam ${daysCover} hari.`,
          ads: st.ads,
          sigma_daily: st.sigma,
          lead_time_days: leadTime,
          min_order_days: minOrderDays,
          service_level_z: zVal,
          safety_stock: Number(safetyStock.toFixed(1)),
          rop: Number(rop.toFixed(1)),
          target_stock: Number(targetStock.toFixed(1)),
          stock_on_hand: stock,
          moq,
          days_of_cover: daysCover,
          abc_xyz: `${abc}${xyz}`,
          est_po_cost: estPoCost,
          suggested_action: `Pesan ${recQty} ${p.unitName} ke ${sup?.name || 'Supplier'}`,
        },
      });
    }
  }

  // 4. Near-Expire
  for (const p of activeProducts) {
    const stock = Number(p.stockOnHand ?? 0);
    if (stock <= 0 || !p.nearestExpiryDate) continue;
    const daysLeft = daysBetween(refDate, p.nearestExpiryDate);
    if (daysLeft <= nearExpireDays && canCreate(p.id, 'near_expire')) {
      const priority = daysLeft <= 14 ? 'high' : 'medium';
      const discountPct = daysLeft <= 7 ? 35 : daysLeft <= 14 ? 25 : 15;
      const atRisk = Math.round(stock * Number(p.defaultCost));
      addRec({
        recType: 'near_expire',
        productId: p.id,
        relatedProductId: null,
        priority,
        recommendedQty: stock,
        expectedImpact: atRisk,
        rationale: {
          summary: `Batch stok ${Math.round(stock)} ${p.unitName} akan kedaluwarsa dalam ${Math.max(0, daysLeft)} hari (${p.nearestExpiryDate}). Nilai modal berisiko Rp ${atRisk.toLocaleString('id-ID')}.`,
          stock_on_hand: stock,
          nearest_expiry_date: p.nearestExpiryDate,
          days_to_expiry: daysLeft,
          ads: stats.get(p.id)?.ads || 0,
          at_risk_cost_value: atRisk,
          suggested_discount_pct: discountPct,
          suggested_action:
            daysLeft <= 14
              ? `Diskon clearance ${discountPct}% atau bundling cepat sebelum ${p.nearestExpiryDate}`
              : `Tampilkan di rak depan / promo diskon ${discountPct}% untuk percepat perputaran`,
        },
      });
    }
  }

  // 5. Dead Stock & Delist Review
  for (const p of activeProducts) {
    const stock = Number(p.stockOnHand ?? 0);
    const idle = Number(p.daysSinceLastSale ?? 0);
    if (stock <= 0 || idle < deadStockDays) continue;
    const tiedCapital = Math.round(stock * Number(p.defaultCost));
    const isDelist = idle >= Math.max(60, deadStockDays + 15);
    const recType = isDelist ? 'delist_review' : 'dead_stock';
    const priority = tiedCapital >= (isDelist ? 400000 : 500000) ? 'high' : 'medium';
    if (canCreate(p.id, recType)) {
      addRec({
        recType,
        productId: p.id,
        relatedProductId: null,
        priority,
        recommendedQty: stock,
        expectedImpact: tiedCapital,
        rationale: {
          summary: `Tidak terjual selama ${idle} hari (ambang ${deadStockDays} hari) dengan stok mengendap ${Math.round(stock)} ${p.unitName} senilai modal Rp ${tiedCapital.toLocaleString('id-ID')}.`,
          days_since_last_sale: idle,
          dead_stock_threshold: deadStockDays,
          stock_on_hand: stock,
          tied_capital_value: tiedCapital,
          suggested_discount_pct: isDelist ? 40 : 25,
          suggested_action: isDelist
            ? 'Ajukan retur ke supplier, hentikan pemesanan ulang, atau clearance 40%'
            : 'Uji promo diskon / bundling 14 hari sebelum opsi retur supplier',
        },
      });
    }
  }

  // 6. Hero Product Promo
  for (const h of topHeroes.slice(0, 6)) {
    const p = h.product;
    const st = stats.get(p.id);
    if (!canCreate(p.id, 'hero_promo')) continue;
    addRec({
      recType: 'hero_promo',
      productId: p.id,
      relatedProductId: null,
      priority: 'medium',
      recommendedQty: Math.max(1, Math.round(st.ads * 7)),
      expectedImpact: Math.round(st.revenue * 0.15),
      rationale: {
        summary: `Termasuk 20% Produk Hero teratas (Skor ${h.heroScore.toFixed(2)}): muncul di ${st.receipts} struk dengan omzet 30 hari Rp ${Math.round(st.revenue).toLocaleString('id-ID')} dan margin ${st.marginPct.toFixed(1)}%.`,
        hero_score: h.heroScore,
        freq_score: h.freqScore,
        rev_score: h.revScore,
        margin_score: h.marginScore,
        receipts_30d: st.receipts,
        revenue_30d: st.revenue,
        margin_pct: st.marginPct,
        is_traffic_driver: h.isTrafficDriver,
        suggested_action: 'Jadikan jangkar rak eye-level, jaga stok aman, & pasang sebagai penarik traffic promo',
      },
    });
  }

  // 7. Bundling (Apriori or Cold-Start)
  const coldStart = computeColdStartStatus(summaries, params);
  const assocPairs = computeAssociationPairs(summaries, prodBySku);
  const candidates = [];
  const seenPairs = new Set();

  if (coldStart.bundling_mode === 'apriori' && assocPairs.length) {
    for (const rule of assocPairs.slice(0, 6)) {
      candidates.push({ ...rule, mode: 'apriori' });
    }
  } else {
    for (const rule of assocPairs.slice(0, 4)) {
      seenPairs.add([rule.productId, rule.relatedProductId].sort().join('|'));
      candidates.push({ ...rule, mode: 'co_occurrence_cold_start' });
    }
    const compMap = {
      'Sembako & Beras': ['Minyak & Bumbu Dapur', 'Produk Segar & Olahan Beku'],
      'Minuman & Susu': ['Makanan Ringan & Biskuit'],
      'Minyak & Bumbu Dapur': ['Sembako & Beras'],
      'Kebutuhan Rumah Tangga': ['Perawatan Pribadi Halal'],
    };
    for (const h of topHeroes) {
      if (candidates.length >= 6) break;
      const p1 = h.product;
      const cat1 = catMap.get(p1.categoryId)?.name || '';
      for (const compCat of compMap[cat1] || []) {
        const partner = activeProducts.find((p2) => {
          const k = [p1.id, p2.id].sort().join('|');
          const c2 = catMap.get(p2.categoryId)?.name || '';
          const st2 = stats.get(p2.id);
          return p2.id !== p1.id && !seenPairs.has(k) && c2 === compCat && (st2?.marginPct || 0) >= 16 && (p2.stockOnHand || 0) > 10;
        });
        if (partner) {
          seenPairs.add([p1.id, partner.id].sort().join('|'));
          candidates.push({ productId: p1.id, relatedProductId: partner.id, mode: 'rule_based_cold_start' });
          break;
        }
      }
    }
  }

  for (const cand of candidates.slice(0, 6)) {
    const p1 = prodById.get(cand.productId);
    const p2 = prodById.get(cand.relatedProductId);
    if (!p1 || !p2 || !canCreate(p1.id, 'bundling')) continue;
    const normalTotal = Number(p1.defaultPrice) + Number(p2.defaultPrice);
    const bundleCost = Number(p1.defaultCost) + Number(p2.defaultCost);
    const discPct = 8;
    const bundlePrice = Math.round((normalTotal * (1 - discPct / 100)) / 100) * 100;
    const bundleMargin = bundlePrice > 0 ? Number((((bundlePrice - bundleCost) / bundlePrice) * 100).toFixed(2)) : 0;
    const estUnits = Math.max(15, Math.round((stats.get(p1.id)?.ads || 2) * 4));
    const methodLabel =
      cand.mode === 'apriori'
        ? 'Apriori Market Basket Analysis'
        : cand.mode === 'co_occurrence_cold_start'
          ? 'Sinyal Ko-okurensi Struk (Cold Start)'
          : 'Aturan Lintas-Kategori (Cold Start)';
    const summary =
      cand.lift
        ? `Pola belanja bersama kuat (Confidence ${Math.round(cand.confidence * 100)}%, Lift ${cand.lift}x): ${p1.name} + ${p2.name}. Paket hemat Rp ${bundlePrice.toLocaleString('id-ID')} (margin ${bundleMargin.toFixed(1)}%).`
        : `Pasangkan produk Hero '${p1.name}' dengan produk margin tinggi '${p2.name}' seharga Rp ${bundlePrice.toLocaleString('id-ID')} (hemat ${discPct}%, margin ${bundleMargin.toFixed(1)}%).`;

    addRec({
      recType: 'bundling',
      productId: p1.id,
      relatedProductId: p2.id,
      priority: cand.lift && cand.lift >= 1.5 ? 'high' : 'medium',
      recommendedQty: estUnits,
      expectedImpact: estUnits * bundlePrice,
      rationale: {
        summary,
        method: methodLabel,
        primary_sku: p1.sku,
        primary_name: p1.name,
        related_sku: p2.sku,
        related_name: p2.name,
        normal_price_total: normalTotal,
        suggested_bundle_price: bundlePrice,
        suggested_discount_pct: discPct,
        projected_bundle_margin_pct: bundleMargin,
        support: cand.support ?? null,
        confidence: cand.confidence ?? null,
        lift: cand.lift ?? null,
        suggested_action: `Buat paket bundling '${p1.name} + ${p2.name}' seharga Rp ${bundlePrice.toLocaleString('id-ID')}`,
      },
    });
  }

  await batch.commit();

  // 8. Refresh Daily Morning Notifications (FR-17)
  await refreshDailyNotifications(existingRecs, summaries, promos, refDate, minMarginTarget);

  return {
    ref_date: refDate,
    cold_start: coldStart,
    created_recommendations: createdByType,
    total_created: createdCount,
    daily_summary_rows: summaries.length,
  };
}

export async function refreshDailyNotifications(recs, summaries, promos, refDate, minMarginTarget) {
  const notifCol = db.collection('notifications');
  const existing = await notifCol.get();
  const batch = db.batch();
  existing.forEach((doc) => batch.delete(doc.ref));

  const now = new Date().toISOString();
  const addNotif = (id, category, severity, title, message, targetRole) => {
    batch.set(notifCol.doc(id), {
      id,
      category,
      severity,
      title,
      message,
      targetRole,
      isBroadcast: true,
      readByUids: [],
      createdAt: now,
    });
  };

  const critRestock = recs.filter((r) => r.recType === 'restock' && r.status === 'pending' && r.priority === 'high').length;
  if (critRestock > 0) {
    addNotif(
      'notif_stock_critical',
      'stock_critical',
      'high',
      `${critRestock} SKU Stok Kritis Memerlukan Restock Segera`,
      `Terdapat ${critRestock} produk prioritas tinggi dengan stok di bawah Reorder Point (ROP). Tinjau dan setujui draf PO hari ini.`,
      'all'
    );
  }

  const critExp = recs.filter((r) => r.recType === 'near_expire' && r.status === 'pending' && r.priority === 'high').length;
  if (critExp > 0) {
    addNotif(
      'notif_near_expire',
      'near_expire',
      'high',
      `${critExp} Produk Mendekati Kedaluwarsa (≤ 14 Hari)`,
      `Segera jalankan diskon clearance atau bundling cepat untuk ${critExp} SKU guna mencegah kerugian modal.`,
      'store_manager'
    );
  }

  const start7 = isoDaysAgo(refDate, 6);
  const last7 = summaries.filter((s) => s.saleDate >= start7 && s.saleDate <= refDate);
  const rev7 = last7.reduce((a, s) => a + Number(s.totalRevenue || 0), 0);
  const prof7 = last7.reduce((a, s) => a + Number(s.totalGrossProfit || 0), 0);
  if (rev7 > 0 && (prof7 / rev7) * 100 < minMarginTarget) {
    const m7 = ((prof7 / rev7) * 100).toFixed(1);
    addNotif(
      'notif_margin_anomaly',
      'margin_anomaly',
      'warning',
      `Anomali Margin Kotor (${m7}% < Target ${minMarginTarget}%)`,
      'Margin kotor 7 hari terakhir berada di bawah target global toko. Evaluasi diskon promo aktif dan HPP produk.',
      'owner_admin'
    );
  }

  const soonEnd = isoDaysAgo(refDate, -5);
  promos
    .filter((pr) => pr.status === 'active' && pr.endDate >= refDate && pr.endDate <= soonEnd)
    .forEach((pr, idx) => {
      addNotif(
        `notif_promo_end_${idx}`,
        'promo_ending',
        'info',
        `Promo Segera Berakhir: ${pr.name}`,
        `Periode promo berakhir pada ${pr.endDate}. Siapkan evaluasi uplift penjualan dan selisih laba kotor.`,
        'store_manager'
      );
    });

  await batch.commit();
}

export function evaluatePromoFromData(promo, productsMap, summaries) {
  const refDate = getReferenceDateFromSummaries(summaries);
  const items = (promo.items || []).map((it) => {
    const p = productsMap.get(it.productId) || {};
    return {
      product_id: it.productId,
      promo_price: Number(it.promoPrice),
      discount_pct: Number(it.discountPct || 0),
      sku: p.sku || it.sku || '-',
      name: p.name || it.name || '-',
      default_cost: Number(p.defaultCost || 0),
      default_price: Number(p.defaultPrice || 0),
      unit_name: p.unitName || 'pcs',
    };
  });

  const effectiveEnd = promo.endDate < refDate ? promo.endDate : refDate;
  const durationDays = Math.max(1, daysBetween(promo.startDate, effectiveEnd) + 1);
  const preEnd = isoDaysAgo(promo.startDate, 1);
  const preStart = isoDaysAgo(preEnd, durationDays - 1);

  const calcWindow = (d1, d2) => {
    const perSku = {};
    let qty = 0;
    let revenue = 0;
    let profit = 0;
    for (const s of summaries) {
      if (s.saleDate < d1 || s.saleDate > d2) continue;
      for (const it of items) {
        const entry = s.byProduct?.[it.sku];
        if (!entry) continue;
        const q = Number(entry.qtySold || 0);
        const r = Number(entry.revenueNet || 0);
        const pr = Number(entry.grossProfit || 0);
        qty += q;
        revenue += r;
        profit += pr;
        if (!perSku[it.sku]) perSku[it.sku] = { qty: 0, revenue: 0, profit: 0 };
        perSku[it.sku].qty += q;
        perSku[it.sku].revenue += r;
        perSku[it.sku].profit += pr;
      }
    }
    return { qty, revenue, profit, perSku };
  };

  const pre = calcWindow(preStart, preEnd);
  const dur = calcWindow(promo.startDate, effectiveEnd);
  const preAds = pre.qty / durationDays;
  const promoAds = dur.qty / durationDays;
  const upliftPct = preAds > 0 ? ((promoAds - preAds) / preAds) * 100 : promoAds > 0 ? 100 : 0;
  const profitDelta = dur.profit - pre.profit;
  const revenueDelta = dur.revenue - pre.revenue;
  const preMarginPct = pre.revenue > 0 ? (pre.profit / pre.revenue) * 100 : 0;
  const promoMarginPct = dur.revenue > 0 ? (dur.profit / dur.revenue) * 100 : 0;
  const targetMargin = Number(promo.targetMarginPct ?? 12);

  const hasData = dur.qty > 0 || pre.qty > 0;
  let verdict = 'Belum Ada Transaksi';
  let verdictCode = 'pending';
  if (hasData) {
    if (profitDelta < 0 || (promoMarginPct < targetMargin && upliftPct < 25)) {
      verdict = 'Menggerus Margin';
      verdictCode = 'eroding';
    } else if (upliftPct >= 12 && profitDelta >= 0) {
      verdict = 'Berhasil';
      verdictCode = 'success';
    } else {
      verdict = 'Netral';
      verdictCode = 'neutral';
    }
  }

  return {
    promo: {
      id: promo.id,
      name: promo.name,
      promo_type: promo.promoType,
      start_date: promo.startDate,
      end_date: promo.endDate,
      status: promo.status,
      target_margin_pct: promo.targetMarginPct,
      created_by_name: promo.createdByName || 'Manajer Toko',
    },
    has_data: hasData,
    period_days: durationDays,
    pre_window: { start: preStart, end: preEnd },
    promo_window: { start: promo.startDate, end: effectiveEnd },
    pre_ads: Number(preAds.toFixed(2)),
    promo_ads: Number(promoAds.toFixed(2)),
    uplift_pct: Number(upliftPct.toFixed(1)),
    pre_revenue: Number(pre.revenue.toFixed(2)),
    promo_revenue: Number(dur.revenue.toFixed(2)),
    revenue_delta: Number(revenueDelta.toFixed(2)),
    pre_profit: Number(pre.profit.toFixed(2)),
    promo_profit: Number(dur.profit.toFixed(2)),
    profit_delta: Number(profitDelta.toFixed(2)),
    pre_margin_pct: Number(preMarginPct.toFixed(2)),
    promo_margin_pct: Number(promoMarginPct.toFixed(2)),
    verdict,
    verdict_code: verdictCode,
    items: items.map((it) => {
      const ps = pre.perSku[it.sku] || { qty: 0, revenue: 0, profit: 0 };
      const ds = dur.perSku[it.sku] || { qty: 0, revenue: 0, profit: 0 };
      const sPreAds = ps.qty / durationDays;
      const sDurAds = ds.qty / durationDays;
      const sUplift = sPreAds > 0 ? ((sDurAds - sPreAds) / sPreAds) * 100 : 0;
      const simMargin = it.promo_price > 0 ? ((it.promo_price - it.default_cost) / it.promo_price) * 100 : 0;
      return {
        ...it,
        simulated_margin_pct: Number(simMargin.toFixed(2)),
        pre_ads: Number(sPreAds.toFixed(2)),
        promo_ads: Number(sDurAds.toFixed(2)),
        uplift_pct: Number(sUplift.toFixed(1)),
        pre_profit: Number(ps.profit.toFixed(2)),
        promo_profit: Number(ds.profit.toFixed(2)),
        profit_delta: Number((ds.profit - ps.profit).toFixed(2)),
      };
    }),
  };
}
