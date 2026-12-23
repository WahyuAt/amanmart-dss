"""
Realistic Indonesian Halal Supermarket Seed Data for Amanmart DSS Retail MVP.
Generates:
- 3 RBAC demo users (Owner/Admin, Manajer Toko, Staff Purchasing/Data)
- 7 retail categories with target gross margins
- 6 suppliers with lead_time_days & min_order_days
- 36 Indonesian halal grocery SKUs (Hero, Fast-moving, Medium, Perishable/Near-Expire, Dead Stock)
- 45 days of realistic POS transactions (~1,850 receipts, ~5,600 line items) with peak hours & basket co-occurrence
- 3 Promo experiments (1 Berhasil, 1 Menggerus Margin, 1 Active ending soon)
- Initial ETL sync log, DSS engine execution, and sample historical decisions so PO draft & audit logs are ready.
"""
import json
import random
import uuid
from datetime import date, datetime, timedelta

from backend.auth import hash_password
from backend.db import db_session, init_db
from backend.dss_engine import run_full_analytics


def seed_if_empty() -> bool:
    init_db()
    with db_session() as conn:
        user_count = conn.execute("SELECT COUNT(*) AS c FROM users").fetchone()["c"]
        if user_count > 0:
            return False

        rng = random.Random(20261223)

        # 1. Roles map
        role_map = {r["code"]: r["id"] for r in conn.execute("SELECT id, code FROM roles").fetchall()}

        # 2. Users (3 MVP roles)
        owner_id = str(uuid.uuid5(uuid.NAMESPACE_DNS, "owner@amanmart.id"))
        mgr_id = str(uuid.uuid5(uuid.NAMESPACE_DNS, "manajer@amanmart.id"))
        staff_id = str(uuid.uuid5(uuid.NAMESPACE_DNS, "purchasing@amanmart.id"))

        pw_hash = hash_password("amanmart123")
        conn.executemany(
            "INSERT INTO users (id, role_id, full_name, email, password_hash, is_active) VALUES (?, ?, ?, ?, ?, 1)",
            [
                (owner_id, role_map["owner_admin"], "H. Ahmad Fauzi", "owner@amanmart.id", pw_hash),
                (mgr_id, role_map["store_manager"], "Siti Rahmawati", "manajer@amanmart.id", pw_hash),
                (staff_id, role_map["purchasing_staff"], "Budi Santoso", "purchasing@amanmart.id", pw_hash),
            ],
        )

        # 3. Categories
        categories = [
            ("Sembako & Beras", 11.0),
            ("Minyak & Bumbu Dapur", 14.0),
            ("Minuman & Susu", 18.0),
            ("Makanan Ringan & Biskuit", 22.0),
            ("Produk Segar & Olahan Beku", 17.0),
            ("Kebutuhan Rumah Tangga", 20.0),
            ("Perawatan Pribadi Halal", 24.0),
        ]
        conn.executemany("INSERT INTO categories (name, target_margin_pct) VALUES (?, ?)", categories)
        cat_map = {r["name"]: r["id"] for r in conn.execute("SELECT id, name FROM categories").fetchall()}

        # 4. Suppliers
        suppliers = [
            ("SUP-001", "PT Berkah Pangan Nusantara", "021-5541201", 2, 7),
            ("SUP-002", "CV Sari Minyak & Rempah Jaya", "021-5541882", 3, 7),
            ("SUP-003", "PT Tirta Halal Distribusi", "021-8892104", 2, 7),
            ("SUP-004", "PT Karya Snack Mandiri", "021-8893310", 4, 10),
            ("SUP-005", "UD Segar Amanah Coldchain", "0812-8871-4420", 1, 5),
            ("SUP-006", "PT Griya Bersih & Muslim Care", "021-7762900", 5, 14),
        ]
        conn.executemany(
            "INSERT INTO suppliers (code, name, contact_phone, lead_time_days, min_order_days) VALUES (?, ?, ?, ?, ?)",
            suppliers,
        )
        sup_map = {r["code"]: r["id"] for r in conn.execute("SELECT id, code FROM suppliers").fetchall()}

        # 5. Products (36 realistic Amanmart Halal SKUs)
        # tuple: (sku, barcode, name, cat, sup, unit, cost, price, moq, perishable, base_daily_rate, init_stock, exp_offset_days, dead_days)
        products_spec = [
            # --- HERO & CLASS A ---
            ("AM-SMB-001", "899100100001", "Beras Premium Pandan Wangi 5kg", "Sembako & Beras", "SUP-001", "sak", 64500, 74000, 10, 0, 14.5, 22, None, None),
            ("AM-MNY-001", "899100200001", "Minyak Goreng Sawit Halal 2L", "Minyak & Bumbu Dapur", "SUP-002", "pouch", 31500, 36500, 24, 0, 18.0, 18, None, None),  # Low stock -> high restock!
            ("AM-SMB-002", "899100100002", "Gula Pasir Kristal Putih 1kg", "Sembako & Beras", "SUP-001", "pack", 14800, 17500, 20, 0, 22.0, 0, None, None),  # Stockout Class A!
            ("AM-MNM-001", "899100300001", "Susu UHT Full Cream Halal 1L", "Minuman & Susu", "SUP-003", "kotak", 15200, 19000, 24, 1, 16.0, 28, 75, None),
            ("AM-SMB-003", "899100100003", "Mie Instan Goreng Spesial (5pcs)", "Sembako & Beras", "SUP-001", "pack", 12500, 15500, 20, 0, 19.5, 58, None, None),
            ("AM-SGR-001", "899100500001", "Telur Ayam Negeri Segar 1kg", "Produk Segar & Olahan Beku", "SUP-005", "kg", 25500, 29800, 15, 1, 15.0, 12, 18, None),  # Low stock + near expire!
            ("AM-MNM-002", "899100300002", "Air Mineral Galon & Dus 600ml (24)", "Minuman & Susu", "SUP-003", "dus", 34000, 42000, 10, 0, 10.5, 42, None, None),
            ("AM-MNM-003", "899100300003", "Kopi Bubuk Robusta Asli 200g", "Minuman & Susu", "SUP-003", "pack", 16000, 21500, 12, 0, 9.8, 16, None, None),  # Low stock -> restock
            ("AM-MNM-004", "899100300004", "Teh Celup Melati Isi 50", "Minuman & Susu", "SUP-003", "box", 10200, 13800, 12, 0, 11.2, 46, None, None),

            # --- CLASS B & COMPLEMENTARY HIGH MARGIN ---
            ("AM-MNY-002", "899100200002", "Kecap Manis Kedelai Hitam 550ml", "Minyak & Bumbu Dapur", "SUP-002", "pouch", 15800, 20500, 12, 0, 6.4, 34, None, None),
            ("AM-MNY-003", "899100200003", "Saus Sambal Ekstra Pedas 335ml", "Minyak & Bumbu Dapur", "SUP-002", "botol", 11200, 15200, 12, 0, 5.8, 29, None, None),
            ("AM-SMB-004", "899100100004", "Tepung Terigu Serbaguna 1kg", "Sembako & Beras", "SUP-001", "pack", 10800, 13500, 20, 0, 7.2, 14, None, None),  # Low stock
            ("AM-SNK-001", "899100400001", "Biskuit Marie Susu Keluarga 250g", "Makanan Ringan & Biskuit", "SUP-004", "pack", 9800, 13900, 12, 0, 7.6, 52, None, None),
            ("AM-SNK-002", "899100400002", "Wafer Cokelat Krim 145g", "Makanan Ringan & Biskuit", "SUP-004", "pack", 8200, 11800, 12, 0, 6.8, 44, None, None),
            ("AM-SNK-003", "899100400003", "Keripik Singkong Balado 180g", "Makanan Ringan & Biskuit", "SUP-004", "pack", 10500, 14900, 12, 0, 5.2, 38, None, None),
            ("AM-SGR-002", "899100500002", "Nugget Ayam Halal Crispy 500g", "Produk Segar & Olahan Beku", "SUP-005", "pack", 34500, 44500, 10, 1, 5.5, 24, 65, None),
            ("AM-RMT-001", "899100600001", "Deterjen Cair Wangi Sakura 750ml", "Kebutuhan Rumah Tangga", "SUP-006", "pouch", 16200, 21900, 12, 0, 6.5, 19, None, None),  # Below ROP (lead time 5)
            ("AM-RMT-002", "899100600002", "Sabun Cuci Piring Jeruk Nipis 750ml", "Kebutuhan Rumah Tangga", "SUP-006", "pouch", 11800, 15900, 12, 0, 6.1, 41, None, None),
            ("AM-PRW-001", "899100700001", "Pasta Gigi Siwak Herbal Halal 190g", "Perawatan Pribadi Halal", "SUP-006", "tube", 12400, 17500, 12, 0, 4.8, 36, None, None),
            ("AM-PRW-002", "899100700002", "Sabun Mandi Cair Zaitun Halal 400ml", "Perawatan Pribadi Halal", "SUP-006", "pouch", 18500, 25900, 12, 0, 4.4, 30, None, None),
            ("AM-MNM-005", "899100300005", "Sirup Kurma Madu Alami 350ml", "Minuman & Susu", "SUP-003", "botol", 24000, 32500, 6, 0, 3.6, 26, None, None),
            ("AM-MNY-004", "899100200004", "Bumbu Nasi Goreng Instan (Renteng)", "Minyak & Bumbu Dapur", "SUP-002", "pack", 14000, 18500, 10, 0, 5.1, 33, None, None),

            # --- NEAR-EXPIRE PERISHABLES ---
            ("AM-SGR-003", "899100500003", "Roti Tawar Gandum Halal 380g", "Produk Segar & Olahan Beku", "SUP-005", "pack", 13500, 18000, 8, 1, 5.4, 24, 6, None),   # High urgency <=7d
            ("AM-MNM-006", "899100300006", "Yogurt Drink Stroberi 250ml", "Minuman & Susu", "SUP-005", "botol", 7200, 10500, 12, 1, 4.2, 38, 11, None),             # High urgency <=14d
            ("AM-SGR-004", "899100500004", "Sosis Ayam Bakar Halal Isi 12", "Produk Segar & Olahan Beku", "SUP-005", "pack", 28000, 36500, 8, 1, 3.3, 19, 13, None), # High urgency <=14d
            ("AM-MNM-007", "899100300007", "Susu Pasteurisasi Cokelat 900ml", "Minuman & Susu", "SUP-005", "botol", 17800, 23500, 8, 1, 3.8, 15, 22, None),          # Medium urgency <=30d
            ("AM-SGR-005", "899100500005", "Keju Cheddar Slice Halal Isi 10", "Produk Segar & Olahan Beku", "SUP-005", "pack", 16500, 22500, 10, 1, 2.9, 21, 26, None),

            # --- CLASS C REGULAR ---
            ("AM-SNK-004", "899100400004", "Kacang Oven Bawang 150g", "Makanan Ringan & Biskuit", "SUP-004", "pack", 11000, 15500, 12, 0, 2.2, 30, None, None),
            ("AM-RMT-003", "899100600003", "Tisu Wajah Lembut 250 Sheet", "Kebutuhan Rumah Tangga", "SUP-006", "pack", 10500, 14800, 12, 0, 3.5, 40, None, None),
            ("AM-RMT-004", "899100600004", "Pembersih Lantai Sereh Alami 800ml", "Kebutuhan Rumah Tangga", "SUP-006", "pouch", 12200, 16900, 12, 0, 2.4, 28, None, None),
            ("AM-PRW-003", "899100700003", "Shampo Hijab Segar Anti Ketombe 170ml", "Perawatan Pribadi Halal", "SUP-006", "botol", 19800, 27500, 6, 0, 2.6, 22, None, None),
            ("AM-MNY-005", "899100200005", "Garam Dapur Beryodium Halus 500g", "Minyak & Bumbu Dapur", "SUP-002", "pack", 4200, 6000, 24, 0, 4.1, 55, None, None),

            # --- DEAD STOCK & DELIST REVIEW ---
            ("AM-MNY-006", "899100200006", "Cuka Apel Organik Impor 500ml", "Minyak & Bumbu Dapur", "SUP-002", "botol", 52000, 69000, 6, 0, 0.0, 14, None, 52),
            ("AM-SNK-005", "899100400005", "Biskuit Oat Tanpa Gula Kaleng 400g", "Makanan Ringan & Biskuit", "SUP-004", "kaleng", 38500, 52000, 6, 0, 0.0, 18, None, 49),
            ("AM-RMT-005", "899100600005", "Pengharum Ruangan Matic Refill Lavender", "Kebutuhan Rumah Tangga", "SUP-006", "kaleng", 29000, 39500, 6, 0, 0.0, 16, None, 68),  # Delist review!
            ("AM-PRW-004", "899100700004", "Masker Lumpur Wajah Kemasan Jar 150g", "Perawatan Pribadi Halal", "SUP-006", "jar", 41000, 56000, 6, 0, 0.0, 12, None, 74),     # Delist review!
        ]

        sku_to_id = {}
        prod_info = {}
        for spec in products_spec:
            sku, barcode, name, cat, sup, unit, cost, price, moq, perishable, rate, stock, exp_off, dead_days = spec
            cur = conn.execute(
                """
                INSERT INTO products
                    (sku, barcode, name, category_id, supplier_id, unit_name, default_cost, default_price, moq, is_perishable)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (sku, barcode, name, cat_map[cat], sup_map[sup], unit, cost, price, moq, perishable),
            )
            pid = cur.lastrowid
            sku_to_id[sku] = pid
            prod_info[sku] = {
                "id": pid,
                "cost": cost,
                "price": price,
                "rate": rate,
                "stock": stock,
                "exp_off": exp_off,
                "dead_days": dead_days,
            }

        # 6. Generate 45 days of realistic POS transactions ending today
        today = date.today()
        start_day = today - timedelta(days=44)

        # Promo windows baked into transaction simulation so promo evaluation is 100% real!
        # Promo 1 (Berhasil): Paket Sarapan Sehat (Teh Celup + Biskuit Marie) -> days -21 to -15 (7 days)
        p1_start = today - timedelta(days=21)
        p1_end = today - timedelta(days=15)
        # Promo 2 (Menggerus Margin): Diskon Heboh Minyak Goreng 2L 18% -> days -12 to -6 (7 days)
        p2_start = today - timedelta(days=12)
        p2_end = today - timedelta(days=6)
        # Promo 3 (Active, ending in 3 days): Promo Akhir Bulan Sembako & Susu -> days -4 to +3
        p3_start = today - timedelta(days=4)
        p3_end = today + timedelta(days=3)

        # Peak hour weights (07:00 to 21:00)
        hours = list(range(7, 22))
        hour_weights = [3, 9, 13, 11, 7, 5, 5, 6, 8, 12, 16, 15, 13, 9, 4]

        # Co-occurrence pairs to create realistic basket patterns
        co_pairs = [
            ("AM-MNM-003", "AM-SMB-002", 0.55),  # Kopi + Gula Pasir
            ("AM-MNM-004", "AM-SNK-001", 0.50),  # Teh Celup + Biskuit Marie
            ("AM-SMB-003", "AM-SGR-001", 0.45),  # Mie Instan + Telur Ayam
            ("AM-SMB-001", "AM-MNY-001", 0.48),  # Beras + Minyak Goreng
            ("AM-RMT-001", "AM-RMT-002", 0.42),  # Deterjen + Sabun Cuci Piring
            ("AM-MNM-001", "AM-SGR-003", 0.40),  # Susu UHT + Roti Tawar
        ]
        co_map = {a: (b, prob) for a, b, prob in co_pairs}

        active_skus = [s for s, info in prod_info.items() if info["rate"] > 0]
        base_weights = [prod_info[s]["rate"] for s in active_skus]

        receipt_seq = 10001
        tx_rows = []
        item_rows = []

        for day_offset in range(45):
            cur_day = start_day + timedelta(days=day_offset)
            is_weekend = cur_day.weekday() >= 5
            # Gentle growth trend over the 45 days + weekend lift
            trend_factor = 0.88 + (day_offset / 44.0) * 0.24
            daily_receipts = int(round((38 if not is_weekend else 52) * trend_factor * rng.uniform(0.90, 1.12)))

            # Adjust weights for active promo periods
            day_weights = list(base_weights)
            if p1_start <= cur_day <= p1_end:
                for idx_s, s in enumerate(active_skus):
                    if s in ("AM-MNM-004", "AM-SNK-001"):
                        day_weights[idx_s] *= 1.85  # Strong uplift!
            if p2_start <= cur_day <= p2_end:
                for idx_s, s in enumerate(active_skus):
                    if s == "AM-MNY-001":
                        day_weights[idx_s] *= 1.18  # Modest uplift but steep discount -> erodes margin!
            if p3_start <= cur_day <= p3_end:
                for idx_s, s in enumerate(active_skus):
                    if s in ("AM-MNM-001", "AM-SNK-002"):
                        day_weights[idx_s] *= 1.45

            for _ in range(daily_receipts):
                receipt_no = f"AM-{cur_day.strftime('%Y%m%d')}-{receipt_seq}"
                receipt_seq += 1
                hr = rng.choices(hours, weights=hour_weights, k=1)[0]
                minute = rng.randint(0, 59)
                sec = rng.randint(0, 59)
                tx_at = f"{cur_day.isoformat()} {hr:02d}:{minute:02d}:{sec:02d}"

                # 1.2% void, 0.8% returned, 98% completed
                r_stat = rng.random()
                status_val = "void" if r_stat < 0.012 else ("returned" if r_stat < 0.020 else "completed")

                basket_size = rng.choices([1, 2, 3, 4, 5], weights=[18, 30, 28, 16, 8], k=1)[0]
                chosen_skus = []
                while len(chosen_skus) < basket_size:
                    picked = rng.choices(active_skus, weights=day_weights, k=1)[0]
                    if picked not in chosen_skus:
                        chosen_skus.append(picked)
                        if picked in co_map and len(chosen_skus) < basket_size:
                            partner, prob = co_map[picked]
                            if partner not in chosen_skus and rng.random() < prob:
                                chosen_skus.append(partner)

                gross_total = 0.0
                disc_total = 0.0
                net_total = 0.0
                tx_items_tmp = []

                for line_idx, sku in enumerate(chosen_skus, start=1):
                    p = prod_info[sku]
                    qty = rng.choices([1, 2, 3], weights=[68, 24, 8], k=1)[0]
                    unit_price = float(p["price"])
                    unit_cost = float(p["cost"])
                    disc = 0.0

                    # Apply promo discounts accurately during promo windows
                    if p1_start <= cur_day <= p1_end and sku in ("AM-MNM-004", "AM-SNK-001"):
                        disc = round(unit_price * qty * 0.08, 2)  # 8% bundle discount -> healthy margin
                    elif p2_start <= cur_day <= p2_end and sku == "AM-MNY-001":
                        disc = round(unit_price * qty * 0.16, 2)  # 16% discount on 13.7% margin SKU -> margin erosion!
                    elif p3_start <= cur_day <= p3_end and sku in ("AM-MNM-001", "AM-SNK-002"):
                        disc = round(unit_price * qty * 0.07, 2)

                    line_gross = unit_price * qty
                    line_net = round(line_gross - disc, 2)
                    gross_total += line_gross
                    disc_total += disc
                    net_total += line_net
                    tx_items_tmp.append((p["id"], line_idx, qty, unit_price, unit_cost, disc, line_net))

                tx_rows.append((receipt_no, tx_at, status_val, round(gross_total, 2), round(disc_total, 2), round(net_total, 2), tx_items_tmp))

        for receipt_no, tx_at, status_val, g_tot, d_tot, n_tot, items_list in tx_rows:
            cur = conn.execute(
                """
                INSERT INTO sales_transactions (source_receipt_no, transaction_at, status, gross_total, discount_total, net_total)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                (receipt_no, tx_at, status_val, g_tot, d_tot, n_tot),
            )
            tx_id = cur.lastrowid
            for pid, line_idx, qty, u_price, u_cost, disc, l_tot in items_list:
                item_rows.append((tx_id, pid, line_idx, qty, u_price, u_cost, disc, l_tot))

        conn.executemany(
            """
            INSERT INTO sales_transaction_items
                (transaction_id, product_id, line_index, qty, unit_price, unit_cost, discount_amount, line_total)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            item_rows,
        )

        # 7. Inventory snapshots for today
        snap_date = today.isoformat()
        for sku, info in prod_info.items():
            exp_date = (today + timedelta(days=info["exp_off"])).isoformat() if info["exp_off"] is not None else None
            days_idle = info["dead_days"] if info["dead_days"] is not None else 0
            conn.execute(
                """
                INSERT INTO inventory_snapshots (snapshot_date, product_id, stock_on_hand, nearest_expiry_date, days_since_last_sale)
                VALUES (?, ?, ?, ?, ?)
                """,
                (snap_date, info["id"], info["stock"], exp_date, days_idle),
            )

        # 8. Seed 3 Promo Experiments
        # Promo 1: Completed & Berhasil
        cur1 = conn.execute(
            """
            INSERT INTO promos (name, promo_type, start_date, end_date, status, target_margin_pct, created_by)
            VALUES (?, 'bundle', ?, ?, 'completed', 15.0, ?)
            """,
            ("Paket Teh Hangat & Biskuit Keluarga", p1_start.isoformat(), p1_end.isoformat(), mgr_id),
        )
        p1_id = cur1.lastrowid
        conn.executemany(
            "INSERT INTO promo_items (promo_id, product_id, promo_price, discount_pct) VALUES (?, ?, ?, ?)",
            [
                (p1_id, sku_to_id["AM-MNM-004"], round(13800 * 0.92), 8.0),
                (p1_id, sku_to_id["AM-SNK-001"], round(13900 * 0.92), 8.0),
            ],
        )

        # Promo 2: Completed & Menggerus Margin
        cur2 = conn.execute(
            """
            INSERT INTO promos (name, promo_type, start_date, end_date, status, target_margin_pct, created_by)
            VALUES (?, 'discount', ?, ?, 'completed', 10.0, ?)
            """,
            ("Flash Sale Minyak Goreng 2L (Diskon 16%)", p2_start.isoformat(), p2_end.isoformat(), mgr_id),
        )
        p2_id = cur2.lastrowid
        conn.execute(
            "INSERT INTO promo_items (promo_id, product_id, promo_price, discount_pct) VALUES (?, ?, ?, ?)",
            (p2_id, sku_to_id["AM-MNY-001"], round(36500 * 0.84), 16.0),
        )

        # Promo 3: Active (ending in 3 days -> triggers FR-17 notification!)
        cur3 = conn.execute(
            """
            INSERT INTO promos (name, promo_type, start_date, end_date, status, target_margin_pct, created_by)
            VALUES (?, 'bundle', ?, ?, 'active', 14.0, ?)
            """,
            ("Promo Akhir Bulan Susu UHT & Wafer", p3_start.isoformat(), p3_end.isoformat(), mgr_id),
        )
        p3_id = cur3.lastrowid
        conn.executemany(
            "INSERT INTO promo_items (promo_id, product_id, promo_price, discount_pct) VALUES (?, ?, ?, ?)",
            [
                (p3_id, sku_to_id["AM-MNM-001"], round(19000 * 0.93), 7.0),
                (p3_id, sku_to_id["AM-SNK-002"], round(11800 * 0.93), 7.0),
            ],
        )

        # 9. Initial ETL Sync Log (realistic history)
        total_items = len(item_rows)
        conn.execute(
            """
            INSERT INTO etl_sync_logs
                (source_type, file_name, triggered_by, rows_total, rows_success, rows_failed, status, error_summary, started_at, finished_at)
            VALUES
                ('api_pull', 'pos_sync_45hari_amanmart.json', ?, ?, ?, 0, 'success', ?, datetime('now', '-2 hours'), datetime('now', '-2 hours', '+18 seconds'))
            """,
            (
                staff_id,
                total_items,
                total_items,
                json.dumps({"rows_skipped": 0, "void_rows": 21, "returned_rows": 14, "warnings_count": 0, "warnings": [], "errors": []}),
            ),
        )

        # 10. Run DSS Analytics Engine to generate all live recommendations
        run_full_analytics(conn)

        # 11. Pre-approve 1 restock recommendation so Export PO Draft & Decision Log immediately show live examples
        sample_rec = conn.execute(
            """
            SELECT id, recommended_qty FROM recommendations
            WHERE rec_type = 'restock' AND status = 'pending'
            ORDER BY CASE priority WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END, id
            LIMIT 1 OFFSET 2
            """
        ).fetchone()
        if sample_rec:
            conn.execute("UPDATE recommendations SET status = 'approved' WHERE id = ?", (sample_rec["id"],))
            conn.execute(
                """
                INSERT INTO decision_logs (recommendation_id, decided_by, action, final_qty, reason)
                VALUES (?, ?, 'approved', ?, ?)
                """,
                (
                    sample_rec["id"],
                    mgr_id,
                    sample_rec["recommended_qty"],
                    "Disetujui sesuai kalkulasi ROP & lead time supplier untuk menjaga ketersediaan akhir pekan.",
                ),
            )

        # 12. Seed initial audit log entry
        conn.execute(
            "INSERT INTO audit_logs (user_id, action_type, detail) VALUES (?, 'system_init', ?)",
            (owner_id, json.dumps({"message": "Inisialisasi prototipe DSS Retail Amanmart selesai."})),
        )

        return True
