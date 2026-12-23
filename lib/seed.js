/**
 * Deterministic Amanmart Halal Supermarket Seed Generator for Firestore Enterprise.
 * Seeds ~150 compact documents ONLY ONCE (checked via system_parameters/store_name):
 * - 9 system_parameters
 * - 7 categories
 * - 6 suppliers
 * - 36 Indonesian halal grocery products (with latest stock, expiry, daysSinceLastSale)
 * - 45 daily_sales_summary docs (representing ~1,900 receipts, ~5,100 items, peak hours, co-occurrence)
 * - 3 promo experiments (1 Berhasil, 1 Menggerus Margin, 1 Active ending soon)
 * - 1 initial etl_sync_logs doc + runs DSS engine + pre-approves 1 sample restock rec.
 */
import { db } from './firebase-admin.js';
import { runFullAnalytics } from './dss-engine.js';

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function weightedPick(rng, items, weights) {
  const total = weights.reduce((a, b) => a + b, 0);
  let r = rng() * total;
  for (let i = 0; i < items.length; i++) {
    r -= weights[i];
    if (r <= 0) return items[i];
  }
  return items[items.length - 1];
}

function isoDateOffset(baseDate, offsetDays) {
  const d = new Date(baseDate.getTime());
  d.setUTCDate(d.getUTCDate() + offsetDays);
  return d.toISOString().slice(0, 10);
}

let seedPromise = null;

export async function ensureFirestoreSeeded() {
  if (seedPromise) return seedPromise;
  seedPromise = _seedIfEmpty().catch((err) => {
    seedPromise = null;
    throw err;
  });
  return seedPromise;
}

async function _seedIfEmpty() {
  const sentinel = await db.collection('system_parameters').doc('store_name').get();
  if (sentinel.exists) return false;

  const rng = mulberry32(20261223);
  const nowIso = new Date().toISOString();
  const today = new Date(`${nowIso.slice(0, 10)}T00:00:00Z`);

  const batch1 = db.batch();

  // 1. System Parameters
  const defaultParams = [
    ['store_name', 'Amanmart', 'Nama toko retail'],
    ['store_tagline', 'Halal Terjangkau', 'Tagline toko'],
    ['dead_stock_days', 45, 'Jumlah hari tanpa penjualan untuk flag dead stock'],
    ['near_expire_days', 30, 'Jumlah hari menjelang kedaluwarsa untuk alert'],
    ['service_level_z', 1.65, 'Faktor Z safety stock kelas A (~95% service level)'],
    ['mba_min_receipts', 3000, 'Minimum jumlah struk sebelum Apriori aktif otomatis'],
    ['reject_cooldown_days', 7, 'Hari jeda sebelum SKU yang ditolak direkomendasikan ulang'],
    ['min_margin_pct', 15.0, 'Target margin kotor minimum global (%)'],
    ['notif_channel', 'in_app', 'Kanal notifikasi ringkas harian (in_app / email / whatsapp)'],
  ];
  for (const [k, v, desc] of defaultParams) {
    batch1.set(db.collection('system_parameters').doc(k), {
      paramKey: k,
      value: v,
      description: desc,
      updatedBy: 'system',
      updatedAt: nowIso,
    });
  }

  // 2. Categories
  const categories = [
    ['cat_sembako', 'Sembako & Beras', 11.0],
    ['cat_minyak', 'Minyak & Bumbu Dapur', 14.0],
    ['cat_minuman', 'Minuman & Susu', 18.0],
    ['cat_snack', 'Makanan Ringan & Biskuit', 22.0],
    ['cat_segar', 'Produk Segar & Olahan Beku', 17.0],
    ['cat_rmt', 'Kebutuhan Rumah Tangga', 20.0],
    ['cat_perawatan', 'Perawatan Pribadi Halal', 24.0],
  ];
  const catByName = {};
  for (const [id, name, margin] of categories) {
    catByName[name] = id;
    batch1.set(db.collection('categories').doc(id), { id, name, targetMarginPct: margin });
  }

  // 3. Suppliers
  const suppliers = [
    ['sup_001', 'SUP-001', 'PT Berkah Pangan Nusantara', '021-5541201', 2, 7],
    ['sup_002', 'SUP-002', 'CV Sari Minyak & Rempah Jaya', '021-5541882', 3, 7],
    ['sup_003', 'SUP-003', 'PT Tirta Halal Distribusi', '021-8892104', 2, 7],
    ['sup_004', 'SUP-004', 'PT Karya Snack Mandiri', '021-8893310', 4, 10],
    ['sup_005', 'SUP-005', 'UD Segar Amanah Coldchain', '0812-8871-4420', 1, 5],
    ['sup_006', 'SUP-006', 'PT Griya Bersih & Muslim Care', '021-7762900', 5, 14],
  ];
  const supByCode = {};
  for (const [id, code, name, phone, lt, mod] of suppliers) {
    supByCode[code] = id;
    batch1.set(db.collection('suppliers').doc(id), {
      id,
      code,
      name,
      contactPhone: phone,
      leadTimeDays: lt,
      minOrderDays: mod,
    });
  }

  // 4. Products (36 realistic Amanmart Halal SKUs)
  const productsSpec = [
    ['AM-SMB-001', '899100100001', 'Beras Premium Pandan Wangi 5kg', 'Sembako & Beras', 'SUP-001', 'sak', 64500, 74000, 10, false, 14.5, 22, null, 0],
    ['AM-MNY-001', '899100200001', 'Minyak Goreng Sawit Halal 2L', 'Minyak & Bumbu Dapur', 'SUP-002', 'pouch', 31500, 36500, 24, false, 18.0, 18, null, 0],
    ['AM-SMB-002', '899100100002', 'Gula Pasir Kristal Putih 1kg', 'Sembako & Beras', 'SUP-001', 'pack', 14800, 17500, 20, false, 22.0, 0, null, 0],
    ['AM-MNM-001', '899100300001', 'Susu UHT Full Cream Halal 1L', 'Minuman & Susu', 'SUP-003', 'kotak', 15200, 19000, 24, true, 16.0, 28, 75, 0],
    ['AM-SMB-003', '899100100003', 'Mie Instan Goreng Spesial (5pcs)', 'Sembako & Beras', 'SUP-001', 'pack', 12500, 15500, 20, false, 19.5, 58, null, 0],
    ['AM-SGR-001', '899100500001', 'Telur Ayam Negeri Segar 1kg', 'Produk Segar & Olahan Beku', 'SUP-005', 'kg', 25500, 29800, 15, true, 15.0, 12, 18, 0],
    ['AM-MNM-002', '899100300002', 'Air Mineral Galon & Dus 600ml (24)', 'Minuman & Susu', 'SUP-003', 'dus', 34000, 42000, 10, false, 10.5, 42, null, 0],
    ['AM-MNM-003', '899100300003', 'Kopi Bubuk Robusta Asli 200g', 'Minuman & Susu', 'SUP-003', 'pack', 16000, 21500, 12, false, 9.8, 16, null, 0],
    ['AM-MNM-004', '899100300004', 'Teh Celup Melati Isi 50', 'Minuman & Susu', 'SUP-003', 'box', 10200, 13800, 12, false, 11.2, 46, null, 0],

    ['AM-MNY-002', '899100200002', 'Kecap Manis Kedelai Hitam 550ml', 'Minyak & Bumbu Dapur', 'SUP-002', 'pouch', 15800, 20500, 12, false, 6.4, 34, null, 0],
    ['AM-MNY-003', '899100200003', 'Saus Sambal Ekstra Pedas 335ml', 'Minyak & Bumbu Dapur', 'SUP-002', 'botol', 11200, 15200, 12, false, 5.8, 29, null, 0],
    ['AM-SMB-004', '899100100004', 'Tepung Terigu Serbaguna 1kg', 'Sembako & Beras', 'SUP-001', 'pack', 10800, 13500, 20, false, 7.2, 14, null, 0],
    ['AM-SNK-001', '899100400001', 'Biskuit Marie Susu Keluarga 250g', 'Makanan Ringan & Biskuit', 'SUP-004', 'pack', 9800, 13900, 12, false, 7.6, 52, null, 0],
    ['AM-SNK-002', '899100400002', 'Wafer Cokelat Krim 145g', 'Makanan Ringan & Biskuit', 'SUP-004', 'pack', 8200, 11800, 12, false, 6.8, 44, null, 0],
    ['AM-SNK-003', '899100400003', 'Keripik Singkong Balado 180g', 'Makanan Ringan & Biskuit', 'SUP-004', 'pack', 10500, 14900, 12, false, 5.2, 38, null, 0],
    ['AM-SGR-002', '899100500002', 'Nugget Ayam Halal Crispy 500g', 'Produk Segar & Olahan Beku', 'SUP-005', 'pack', 34500, 44500, 10, true, 5.5, 24, 65, 0],
    ['AM-RMT-001', '899100600001', 'Deterjen Cair Wangi Sakura 750ml', 'Kebutuhan Rumah Tangga', 'SUP-006', 'pouch', 16200, 21900, 12, false, 6.5, 19, null, 0],
    ['AM-RMT-002', '899100600002', 'Sabun Cuci Piring Jeruk Nipis 750ml', 'Kebutuhan Rumah Tangga', 'SUP-006', 'pouch', 11800, 15900, 12, false, 6.1, 41, null, 0],
    ['AM-PRW-001', '899100700001', 'Pasta Gigi Siwak Herbal Halal 190g', 'Perawatan Pribadi Halal', 'SUP-006', 'tube', 12400, 17500, 12, false, 4.8, 36, null, 0],
    ['AM-PRW-002', '899100700002', 'Sabun Mandi Cair Zaitun Halal 400ml', 'Perawatan Pribadi Halal', 'SUP-006', 'pouch', 18500, 25900, 12, false, 4.4, 30, null, 0],
    ['AM-MNM-005', '899100300005', 'Sirup Kurma Madu Alami 350ml', 'Minuman & Susu', 'SUP-003', 'botol', 24000, 32500, 6, false, 3.6, 26, null, 0],
    ['AM-MNY-004', '899100200004', 'Bumbu Nasi Goreng Instan (Renteng)', 'Minyak & Bumbu Dapur', 'SUP-002', 'pack', 14000, 18500, 10, false, 5.1, 33, null, 0],

    ['AM-SGR-003', '899100500003', 'Roti Tawar Gandum Halal 380g', 'Produk Segar & Olahan Beku', 'SUP-005', 'pack', 13500, 18000, 8, true, 5.4, 24, 6, 0],
    ['AM-MNM-006', '899100300006', 'Yogurt Drink Stroberi 250ml', 'Minuman & Susu', 'SUP-005', 'botol', 7200, 10500, 12, true, 4.2, 38, 11, 0],
    ['AM-SGR-004', '899100500004', 'Sosis Ayam Bakar Halal Isi 12', 'Produk Segar & Olahan Beku', 'SUP-005', 'pack', 28000, 36500, 8, true, 3.3, 19, 13, 0],
    ['AM-MNM-007', '899100300007', 'Susu Pasteurisasi Cokelat 900ml', 'Minuman & Susu', 'SUP-005', 'botol', 17800, 23500, 8, true, 3.8, 15, 22, 0],
    ['AM-SGR-005', '899100500005', 'Keju Cheddar Slice Halal Isi 10', 'Produk Segar & Olahan Beku', 'SUP-005', 'pack', 16500, 22500, 10, true, 2.9, 21, 26, 0],

    ['AM-SNK-004', '899100400004', 'Kacang Oven Bawang 150g', 'Makanan Ringan & Biskuit', 'SUP-004', 'pack', 11000, 15500, 12, false, 2.2, 30, null, 0],
    ['AM-RMT-003', '899100600003', 'Tisu Wajah Lembut 250 Sheet', 'Kebutuhan Rumah Tangga', 'SUP-006', 'pack', 10500, 14800, 12, false, 3.5, 40, null, 0],
    ['AM-RMT-004', '899100600004', 'Pembersih Lantai Sereh Alami 800ml', 'Kebutuhan Rumah Tangga', 'SUP-006', 'pouch', 12200, 16900, 12, false, 2.4, 28, null, 0],
    ['AM-PRW-003', '899100700003', 'Shampo Hijab Segar Anti Ketombe 170ml', 'Perawatan Pribadi Halal', 'SUP-006', 'botol', 19800, 27500, 6, false, 2.6, 22, null, 0],
    ['AM-MNY-005', '899100200005', 'Garam Dapur Beryodium Halus 500g', 'Minyak & Bumbu Dapur', 'SUP-002', 'pack', 4200, 6000, 24, false, 4.1, 55, null, 0],

    ['AM-MNY-006', '899100200006', 'Cuka Apel Organik Impor 500ml', 'Minyak & Bumbu Dapur', 'SUP-002', 'botol', 52000, 69000, 6, false, 0.0, 14, null, 52],
    ['AM-SNK-005', '899100400005', 'Biskuit Oat Tanpa Gula Kaleng 400g', 'Makanan Ringan & Biskuit', 'SUP-004', 'kaleng', 38500, 52000, 6, false, 0.0, 18, null, 49],
    ['AM-RMT-005', '899100600005', 'Pengharum Ruangan Matic Refill Lavender', 'Kebutuhan Rumah Tangga', 'SUP-006', 'kaleng', 29000, 39500, 6, false, 0.0, 16, null, 68],
    ['AM-PRW-004', '899100700004', 'Masker Lumpur Wajah Kemasan Jar 150g', 'Perawatan Pribadi Halal', 'SUP-006', 'jar', 41000, 56000, 6, false, 0.0, 12, null, 74],
  ];

  const prodMeta = {};
  for (const spec of productsSpec) {
    const [sku, barcode, name, catName, supCode, unitName, cost, price, moq, perishable, rate, stock, expOff, deadDays] = spec;
    const id = `prod_${sku.toLowerCase().replace(/[^a-z0-9]/g, '_')}`;
    const nearestExpiryDate = expOff !== null ? isoDateOffset(today, expOff) : null;
    prodMeta[sku] = { id, sku, cost, price, rate };
    batch1.set(db.collection('products').doc(id), {
      id,
      sku,
      barcode,
      name,
      categoryId: catByName[catName],
      supplierId: supByCode[supCode],
      unitName,
      defaultCost: cost,
      defaultPrice: price,
      moq,
      isPerishable: perishable,
      abcClass: null,
      xyzClass: null,
      stockOnHand: stock,
      nearestExpiryDate,
      daysSinceLastSale: deadDays,
      isActive: true,
      updatedAt: nowIso,
    });
  }

  // 5. Promos (3 realistic experiments)
  const p1Start = isoDateOffset(today, -21);
  const p1End = isoDateOffset(today, -15);
  const p2Start = isoDateOffset(today, -12);
  const p2End = isoDateOffset(today, -6);
  const p3Start = isoDateOffset(today, -4);
  const p3End = isoDateOffset(today, 3);

  const seededPromos = [
    {
      id: 'promo_1',
      name: 'Paket Teh Hangat & Biskuit Keluarga',
      promoType: 'bundle',
      startDate: p1Start,
      endDate: p1End,
      status: 'completed',
      targetMarginPct: 15.0,
      createdBy: 'system',
      createdByName: 'Siti Rahmawati',
      createdAt: nowIso,
      items: [
        { productId: prodMeta['AM-MNM-004'].id, sku: 'AM-MNM-004', promoPrice: Math.round(13800 * 0.92), discountPct: 8 },
        { productId: prodMeta['AM-SNK-001'].id, sku: 'AM-SNK-001', promoPrice: Math.round(13900 * 0.92), discountPct: 8 },
      ],
    },
    {
      id: 'promo_2',
      name: 'Flash Sale Minyak Goreng 2L (Diskon 16%)',
      promoType: 'discount',
      startDate: p2Start,
      endDate: p2End,
      status: 'completed',
      targetMarginPct: 10.0,
      createdBy: 'system',
      createdByName: 'Siti Rahmawati',
      createdAt: nowIso,
      items: [{ productId: prodMeta['AM-MNY-001'].id, sku: 'AM-MNY-001', promoPrice: Math.round(36500 * 0.84), discountPct: 16 }],
    },
    {
      id: 'promo_3',
      name: 'Promo Akhir Bulan Susu UHT & Wafer',
      promoType: 'bundle',
      startDate: p3Start,
      endDate: p3End,
      status: 'active',
      targetMarginPct: 14.0,
      createdBy: 'system',
      createdByName: 'Siti Rahmawati',
      createdAt: nowIso,
      items: [
        { productId: prodMeta['AM-MNM-001'].id, sku: 'AM-MNM-001', promoPrice: Math.round(19000 * 0.93), discountPct: 7 },
        { productId: prodMeta['AM-SNK-002'].id, sku: 'AM-SNK-002', promoPrice: Math.round(11800 * 0.93), discountPct: 7 },
      ],
    },
  ];
  for (const pr of seededPromos) {
    batch1.set(db.collection('promos').doc(pr.id), pr);
  }

  await batch1.commit();

  // 6. Generate 45 daily_sales_summary docs (representing ~1,900 realistic receipts)
  const batch2 = db.batch();
  const hours = Array.from({ length: 15 }, (_, i) => i + 7);
  const hourWeights = [3, 9, 13, 11, 7, 5, 5, 6, 8, 12, 16, 15, 13, 9, 4];
  const coMap = {
    'AM-MNM-003': ['AM-SMB-002', 0.55],
    'AM-MNM-004': ['AM-SNK-001', 0.50],
    'AM-SMB-003': ['AM-SGR-001', 0.45],
    'AM-SMB-001': ['AM-MNY-001', 0.48],
    'AM-RMT-001': ['AM-RMT-002', 0.42],
    'AM-MNM-001': ['AM-SGR-003', 0.40],
  };

  const activeSkus = Object.keys(prodMeta).filter((s) => prodMeta[s].rate > 0);
  const baseWeights = activeSkus.map((s) => prodMeta[s].rate);
  let totalSimulatedRows = 0;

  for (let dayOffset = -44; dayOffset <= 0; dayOffset++) {
    const saleDate = isoDateOffset(today, dayOffset);
    const dObj = new Date(`${saleDate}T00:00:00Z`);
    const isWeekend = dObj.getUTCDay() === 0 || dObj.getUTCDay() === 6;
    const trendFactor = 0.88 + ((dayOffset + 44) / 44) * 0.24;
    const dailyReceipts = Math.round((isWeekend ? 52 : 38) * trendFactor * (0.9 + rng() * 0.22));

    const dayWeights = [...baseWeights];
    if (saleDate >= p1Start && saleDate <= p1End) {
      activeSkus.forEach((s, i) => {
        if (s === 'AM-MNM-004' || s === 'AM-SNK-001') dayWeights[i] *= 1.85;
      });
    }
    if (saleDate >= p2Start && saleDate <= p2End) {
      activeSkus.forEach((s, i) => {
        if (s === 'AM-MNY-001') dayWeights[i] *= 1.18;
      });
    }
    if (saleDate >= p3Start && saleDate <= p3End) {
      activeSkus.forEach((s, i) => {
        if (s === 'AM-MNM-001' || s === 'AM-SNK-002') dayWeights[i] *= 1.45;
      });
    }

    let totalRevenue = 0;
    let totalGrossProfit = 0;
    let totalUnits = 0;
    let completedReceipts = 0;
    const hourlyBuckets = {};
    const byProduct = {};
    const pairCounts = {};

    for (let rIdx = 0; rIdx < dailyReceipts; rIdx++) {
      if (rng() < 0.02) continue; // 2% void/returned excluded from completed revenue
      completedReceipts += 1;
      const hr = String(weightedPick(rng, hours, hourWeights)).padStart(2, '0');
      const basketSize = weightedPick(rng, [1, 2, 3, 4, 5], [18, 30, 28, 16, 8]);
      const chosen = [];
      while (chosen.length < basketSize) {
        const picked = weightedPick(rng, activeSkus, dayWeights);
        if (!chosen.includes(picked)) {
          chosen.push(picked);
          if (coMap[picked] && chosen.length < basketSize) {
            const [partner, prob] = coMap[picked];
            if (!chosen.includes(partner) && rng() < prob) chosen.push(partner);
          }
        }
      }

      let receiptNet = 0;
      for (const sku of chosen) {
        totalSimulatedRows += 1;
        const p = prodMeta[sku];
        const qty = weightedPick(rng, [1, 2, 3], [68, 24, 8]);
        let disc = 0;
        if (saleDate >= p1Start && saleDate <= p1End && (sku === 'AM-MNM-004' || sku === 'AM-SNK-001')) {
          disc = p.price * qty * 0.08;
        } else if (saleDate >= p2Start && saleDate <= p2End && sku === 'AM-MNY-001') {
          disc = p.price * qty * 0.16;
        } else if (saleDate >= p3Start && saleDate <= p3End && (sku === 'AM-MNM-001' || sku === 'AM-SNK-002')) {
          disc = p.price * qty * 0.07;
        }
        const lineNet = Math.round(p.price * qty - disc);
        const lineProf = Math.round(lineNet - p.cost * qty);
        receiptNet += lineNet;
        totalRevenue += lineNet;
        totalGrossProfit += lineProf;
        totalUnits += qty;

        if (!byProduct[sku]) byProduct[sku] = { qtySold: 0, receiptCount: 0, revenueNet: 0, grossProfit: 0 };
        byProduct[sku].qtySold += qty;
        byProduct[sku].receiptCount += 1;
        byProduct[sku].revenueNet += lineNet;
        byProduct[sku].grossProfit += lineProf;
      }

      if (!hourlyBuckets[hr]) hourlyBuckets[hr] = { receipts: 0, revenue: 0 };
      hourlyBuckets[hr].receipts += 1;
      hourlyBuckets[hr].revenue += receiptNet;

      const sortedChosen = [...chosen].sort();
      for (let i = 0; i < sortedChosen.length; i++) {
        for (let j = i + 1; j < sortedChosen.length; j++) {
          const pk = `${sortedChosen[i]}|${sortedChosen[j]}`;
          pairCounts[pk] = (pairCounts[pk] || 0) + 1;
        }
      }
    }

    batch2.set(db.collection('daily_sales_summary').doc(saleDate), {
      saleDate,
      totalRevenue: Math.round(totalRevenue),
      totalGrossProfit: Math.round(totalGrossProfit),
      totalReceipts: completedReceipts,
      totalUnits,
      hourlyBuckets,
      byProduct,
      pairCounts,
    });
  }

  // Initial ETL sync log
  batch2.set(db.collection('etl_sync_logs').doc('etl_init_1'), {
    id: 'etl_init_1',
    sourceType: 'api_pull',
    fileName: 'pos_sync_45hari_amanmart.json',
    triggeredBy: 'system',
    triggeredByName: 'Budi Santoso',
    rowsTotal: totalSimulatedRows,
    rowsSuccess: totalSimulatedRows,
    rowsFailed: 0,
    status: 'success',
    errorSummary: { rows_skipped: 0, void_rows: 21, returned_rows: 14, warnings_count: 0, warnings: [], errors: [] },
    startedAt: nowIso.slice(0, 19).replace('T', ' '),
    finishedAt: nowIso.slice(0, 19).replace('T', ' '),
  });

  await batch2.commit();

  // 7. Run DSS Engine to generate all recommendations & notifications
  await runFullAnalytics();

  // 8. Pre-approve 1 restock recommendation so Export PO Draft & Audit Trail immediately shine
  const recSnap = await db.collection('recommendations').where('recType', '==', 'restock').where('status', '==', 'pending').get();
  const restockDocs = [];
  recSnap.forEach((d) => restockDocs.push({ id: d.id, ...d.data() }));
  if (restockDocs.length >= 2) {
    const pick = restockDocs[1];
    await db.collection('recommendations').doc(pick.id).update({ status: 'approved' });
    const logId = 'dec_init_1';
    await db.collection('decision_logs').doc(logId).set({
      id: logId,
      recommendationId: pick.id,
      decidedBy: 'system',
      decidedByName: 'Siti Rahmawati',
      roleName: 'Manajer Toko / Operasional & Promo',
      action: 'approved',
      finalQty: pick.recommendedQty,
      reason: 'Disetujui sesuai kalkulasi ROP & lead time supplier untuk menjaga ketersediaan akhir pekan.',
      decidedAt: nowIso.slice(0, 19).replace('T', ' '),
    });
  }

  return true;
}
