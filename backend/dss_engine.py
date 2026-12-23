"""
DSS Analytics & Recommendation Engine for Amanmart Retail MVP.
Faithfully implements formulas from 05_spesifikasi_logika_rekomendasi_dan_kpi.md:
- Daily sales summary aggregation
- ABC-XYZ classification (revenue cumulative + daily demand CV)
- ROP & Safety Stock restock recommendations (Z by ABC class, MOQ, min_order_days)
- Hero Product scoring (0.45 freq + 0.35 revenue + 0.20 margin)
- Bundling / Cross-selling (Cold-Start rule-based + Apriori Market Basket Analysis)
- Dead Stock, Near-Expire & Delist Review detection
- Anti-spam (deduplicate pending + cooldown_until)
- Promo Uplift & Gross Profit evaluation
- Daily briefing notifications
"""
import json
import math
import sqlite3
from collections import defaultdict
from datetime import date, datetime, timedelta
from itertools import combinations
from typing import Any, Dict, List, Optional, Tuple

from backend.db import get_all_parameters


def get_reference_date(conn: sqlite3.Connection) -> date:
    """Use latest transaction or snapshot date (or today) as analytical reference date."""
    row = conn.execute(
        """
        SELECT MAX(d) AS max_d FROM (
            SELECT MAX(substr(transaction_at, 1, 10)) AS d FROM sales_transactions
            UNION ALL
            SELECT MAX(snapshot_date) AS d FROM inventory_snapshots
        )
        """
    ).fetchone()
    if row and row["max_d"]:
        try:
            return date.fromisoformat(row["max_d"])
        except Exception:
            pass
    return date.today()


def rebuild_daily_sales_summary(conn: sqlite3.Connection) -> int:
    """Aggregate completed transactions into daily_sales_summary."""
    conn.execute("DELETE FROM daily_sales_summary")
    conn.execute(
        """
        INSERT INTO daily_sales_summary (sale_date, product_id, qty_sold, receipt_count, revenue_net, gross_profit)
        SELECT
            substr(t.transaction_at, 1, 10) AS sale_date,
            i.product_id,
            ROUND(SUM(i.qty), 3) AS qty_sold,
            COUNT(DISTINCT t.id) AS receipt_count,
            ROUND(SUM(i.line_total), 2) AS revenue_net,
            ROUND(SUM(i.line_total - (i.qty * COALESCE(i.unit_cost, p.default_cost, 0))), 2) AS gross_profit
        FROM sales_transaction_items i
        JOIN sales_transactions t ON t.id = i.transaction_id
        JOIN products p ON p.id = i.product_id
        WHERE t.status = 'completed'
        GROUP BY substr(t.transaction_at, 1, 10), i.product_id
        """
    )
    count = conn.execute("SELECT COUNT(*) AS c FROM daily_sales_summary").fetchone()["c"]

    # Refresh days_since_last_sale on latest inventory snapshot
    ref_date = get_reference_date(conn)
    latest_snap = conn.execute("SELECT MAX(snapshot_date) AS d FROM inventory_snapshots").fetchone()["d"]
    if latest_snap:
        last_sales = conn.execute(
            """
            SELECT product_id, MAX(sale_date) AS last_sale
            FROM daily_sales_summary
            WHERE qty_sold > 0
            GROUP BY product_id
            """
        ).fetchall()
        last_sale_map = {r["product_id"]: r["last_sale"] for r in last_sales}
        snaps = conn.execute(
            "SELECT id, product_id, days_since_last_sale FROM inventory_snapshots WHERE snapshot_date = ?",
            (latest_snap,),
        ).fetchall()
        for snap in snaps:
            pid = snap["product_id"]
            if pid in last_sale_map and last_sale_map[pid]:
                delta = max(0, (ref_date - date.fromisoformat(last_sale_map[pid])).days)
                conn.execute(
                    "UPDATE inventory_snapshots SET days_since_last_sale = ? WHERE id = ?",
                    (delta, snap["id"]),
                )
    return count


def get_cold_start_status(conn: sqlite3.Connection, params: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """Determine supermarket cold-start phase based on history days & receipt volume."""
    if params is None:
        params = get_all_parameters(conn)
    mba_threshold = int(float(params.get("mba_min_receipts", 3000)))
    row = conn.execute(
        """
        SELECT
            COUNT(*) AS total_receipts,
            COUNT(DISTINCT substr(transaction_at, 1, 10)) AS active_days,
            MIN(substr(transaction_at, 1, 10)) AS first_date,
            MAX(substr(transaction_at, 1, 10)) AS last_date
        FROM sales_transactions
        WHERE status = 'completed'
        """
    ).fetchone()
    total_receipts = row["total_receipts"] or 0
    active_days = row["active_days"] or 0

    if total_receipts >= mba_threshold:
        phase = "phase_3"
        label = "Fase Data Matang (Bulan 4+)"
        bundling_mode = "apriori"
        description = f"Apriori Market Basket Analysis aktif otomatis ({total_receipts:,} struk ≥ {mba_threshold:,})."
    elif active_days >= 30 or total_receipts >= 1000:
        phase = "phase_2"
        label = "Fase Pertumbuhan (Bulan 2–3)"
        bundling_mode = "hybrid_rule"
        description = (
            f"ROP dinamis, ABC-XYZ, dan evaluasi promo aktif ({active_days} hari, {total_receipts:,} struk). "
            f"Bundling memakai aturan kategori + sinyal ko-okurensi (Apriori penuh aktif di {mba_threshold:,} struk)."
        )
    else:
        phase = "phase_1"
        label = "Fase Cold Start (Bulan 1)"
        bundling_mode = "rule_based"
        description = (
            f"Mode cold start ({active_days} hari, {total_receipts:,} struk). "
            "Fokus hero product harian, deteksi dini stok macet, dan bundling lintas-kategori."
        )

    return {
        "phase": phase,
        "label": label,
        "bundling_mode": bundling_mode,
        "total_receipts": total_receipts,
        "active_days": active_days,
        "mba_min_receipts": mba_threshold,
        "progress_to_mba_pct": min(100.0, round((total_receipts / max(1, mba_threshold)) * 100.0, 1)),
        "first_date": row["first_date"],
        "last_date": row["last_date"],
        "description": description,
    }


def _daily_series_stats(
    conn: sqlite3.Connection, ref_date: date, lookback_days: int = 30
) -> Dict[int, Dict[str, float]]:
    """Compute ADS (mean daily qty), daily stddev (sigma), CV, revenue, receipts, gross profit per SKU."""
    start_date = (ref_date - timedelta(days=lookback_days - 1)).isoformat()
    end_date = ref_date.isoformat()

    rows = conn.execute(
        """
        SELECT product_id, sale_date, qty_sold, receipt_count, revenue_net, gross_profit
        FROM daily_sales_summary
        WHERE sale_date >= ? AND sale_date <= ?
        """,
        (start_date, end_date),
    ).fetchall()

    # Determine actual observed days in window (min 7, max lookback_days)
    dates_row = conn.execute(
        "SELECT COUNT(DISTINCT sale_date) AS d FROM daily_sales_summary WHERE sale_date >= ? AND sale_date <= ?",
        (start_date, end_date),
    ).fetchone()
    window_days = max(1, min(lookback_days, dates_row["d"] or lookback_days))

    per_product_days: Dict[int, Dict[str, float]] = defaultdict(dict)
    totals: Dict[int, Dict[str, float]] = defaultdict(
        lambda: {"qty": 0.0, "receipts": 0.0, "revenue": 0.0, "profit": 0.0, "active_days": 0}
    )

    for r in rows:
        pid = r["product_id"]
        per_product_days[pid][r["sale_date"]] = float(r["qty_sold"])
        totals[pid]["qty"] += float(r["qty_sold"])
        totals[pid]["receipts"] += int(r["receipt_count"])
        totals[pid]["revenue"] += float(r["revenue_net"])
        totals[pid]["profit"] += float(r["gross_profit"])
        if float(r["qty_sold"]) > 0:
            totals[pid]["active_days"] += 1

    # Build full date list in window for zero-filled daily demand variance
    all_dates = [(ref_date - timedelta(days=i)).isoformat() for i in range(window_days)]
    stats: Dict[int, Dict[str, float]] = {}

    products = conn.execute("SELECT id, default_cost, default_price FROM products WHERE is_active = 1").fetchall()
    for p in products:
        pid = p["id"]
        t = totals[pid]
        day_map = per_product_days.get(pid, {})
        series = [day_map.get(d, 0.0) for d in all_dates]
        ads = sum(series) / window_days
        variance = sum((x - ads) ** 2 for x in series) / window_days
        sigma = math.sqrt(variance)
        cv = (sigma / ads) if ads > 0 else 9.99
        margin_pct = (
            (t["profit"] / t["revenue"] * 100.0)
            if t["revenue"] > 0
            else (
                ((p["default_price"] - p["default_cost"]) / p["default_price"] * 100.0)
                if p["default_price"] > 0
                else 0.0
            )
        )
        stats[pid] = {
            "ads": round(ads, 3),
            "sigma": round(sigma, 3),
            "cv": round(cv, 3),
            "total_qty": round(t["qty"], 3),
            "receipts": int(t["receipts"]),
            "revenue": round(t["revenue"], 2),
            "profit": round(t["profit"], 2),
            "margin_pct": round(margin_pct, 2),
            "active_days": int(t["active_days"]),
            "window_days": window_days,
        }
    return stats


def compute_abc_xyz(conn: sqlite3.Connection, stats: Dict[int, Dict[str, float]]) -> Dict[int, Tuple[str, str]]:
    """Classify active products into ABC (revenue cumulative 80/15/5) & XYZ (CV <=0.5, <=1.0, >1.0)."""
    sorted_pids = sorted(stats.keys(), key=lambda pid: stats[pid]["revenue"], reverse=True)
    total_rev = sum(stats[pid]["revenue"] for pid in sorted_pids)

    classification: Dict[int, Tuple[str, str]] = {}
    cum_rev = 0.0
    for idx, pid in enumerate(sorted_pids):
        rev = stats[pid]["revenue"]
        prev_pct = (cum_rev / total_rev) if total_rev > 0 else 1.0
        cum_rev += rev
        if total_rev <= 0:
            abc = "C"
        elif idx == 0 or prev_pct < 0.80:
            abc = "A"
        elif prev_pct < 0.95:
            abc = "B"
        else:
            abc = "C"

        cv = stats[pid]["cv"]
        if stats[pid]["ads"] <= 0:
            xyz = "Z"
        elif cv <= 0.5:
            xyz = "X"
        elif cv <= 1.0:
            xyz = "Y"
        else:
            xyz = "Z"

        classification[pid] = (abc, xyz)
        conn.execute(
            "UPDATE products SET abc_class = ?, xyz_class = ?, updated_at = datetime('now') WHERE id = ?",
            (abc, xyz, pid),
        )
    return classification


def compute_hero_scores(stats: Dict[int, Dict[str, float]]) -> Dict[int, Dict[str, Any]]:
    """
    Hero Score = 0.45 * norm(receipts) + 0.35 * norm(revenue) + 0.20 * norm(margin_pct)
    Top 20% active SKUs are flagged as Hero Products.
    """
    active_pids = [pid for pid, s in stats.items() if s["revenue"] > 0]
    if not active_pids:
        return {}

    max_rec = max(stats[p]["receipts"] for p in active_pids) or 1
    max_rev = max(stats[p]["revenue"] for p in active_pids) or 1
    max_mgn = max(max(stats[p]["margin_pct"], 0.0) for p in active_pids) or 1

    scores: Dict[int, Dict[str, Any]] = {}
    for pid in active_pids:
        s = stats[pid]
        n_rec = s["receipts"] / max_rec
        n_rev = s["revenue"] / max_rev
        n_mgn = max(0.0, s["margin_pct"]) / max_mgn
        hero_score = 0.45 * n_rec + 0.35 * n_rev + 0.20 * n_mgn
        scores[pid] = {
            "hero_score": round(hero_score, 4),
            "freq_score": round(n_rec, 3),
            "rev_score": round(n_rev, 3),
            "margin_score": round(n_mgn, 3),
            "is_hero": False,
            "is_traffic_driver": n_rec >= 0.55 and s["margin_pct"] < 14.0,
        }

    ranked = sorted(active_pids, key=lambda pid: scores[pid]["hero_score"], reverse=True)
    top_n = max(1, math.ceil(len(ranked) * 0.20))
    for pid in ranked[:top_n]:
        scores[pid]["is_hero"] = True
    return scores


def compute_association_pairs(
    conn: sqlite3.Connection,
    min_support: float = 0.015,
    min_confidence: float = 0.25,
    min_lift: float = 1.2,
) -> List[Dict[str, Any]]:
    """
    Market Basket Analysis (2-itemset Apriori) on completed sales_transaction_items.
    Returns pairs meeting support, confidence, and lift thresholds.
    """
    rows = conn.execute(
        """
        SELECT i.transaction_id, i.product_id
        FROM sales_transaction_items i
        JOIN sales_transactions t ON t.id = i.transaction_id
        WHERE t.status = 'completed'
        """
    ).fetchall()

    baskets: Dict[int, set] = defaultdict(set)
    for r in rows:
        baskets[r["transaction_id"]].add(r["product_id"])

    total_tx = len(baskets)
    if total_tx == 0:
        return []

    item_counts: Dict[int, int] = defaultdict(int)
    pair_counts: Dict[Tuple[int, int], int] = defaultdict(int)

    for items in baskets.values():
        for item in items:
            item_counts[item] += 1
        if len(items) >= 2:
            for a, b in combinations(sorted(items), 2):
                pair_counts[(a, b)] += 1

    rules: List[Dict[str, Any]] = []
    for (a, b), cnt in pair_counts.items():
        support = cnt / total_tx
        if support < min_support:
            continue
        conf_ab = cnt / item_counts[a]
        conf_ba = cnt / item_counts[b]
        if conf_ab >= conf_ba:
            antecedent, consequent, conf = a, b, conf_ab
            p_cons = item_counts[b] / total_tx
        else:
            antecedent, consequent, conf = b, a, conf_ba
            p_cons = item_counts[a] / total_tx
        lift = conf / p_cons if p_cons > 0 else 0.0
        if conf >= min_confidence and lift > min_lift:
            rules.append(
                {
                    "product_id": antecedent,
                    "related_product_id": consequent,
                    "pair_count": cnt,
                    "support": round(support, 4),
                    "confidence": round(conf, 4),
                    "lift": round(lift, 2),
                }
            )
    rules.sort(key=lambda x: (x["lift"], x["support"]), reverse=True)
    return rules


def _can_create_recommendation(
    conn: sqlite3.Connection, product_id: int, rec_type: str, ref_date_str: str
) -> bool:
    """
    Anti-spam rules (section 2.6):
    1. Do not create a new recommendation for (product_id, rec_type) already pending.
    2. Respect cooldown_until after rejected recommendations.
    """
    existing = conn.execute(
        """
        SELECT id FROM recommendations
        WHERE product_id = ? AND rec_type = ? AND status = 'pending'
        LIMIT 1
        """,
        (product_id, rec_type),
    ).fetchone()
    if existing:
        return False

    cooldown = conn.execute(
        """
        SELECT id FROM recommendations
        WHERE product_id = ? AND rec_type = ? AND status = 'rejected'
          AND cooldown_until IS NOT NULL AND cooldown_until >= ?
        LIMIT 1
        """,
        (product_id, rec_type, ref_date_str),
    ).fetchone()
    if cooldown:
        return False

    return True


def generate_recommendations(conn: sqlite3.Connection) -> Dict[str, Any]:
    """Run full DSS calculation pipeline and populate recommendations + daily alerts."""
    params = get_all_parameters(conn)
    ref_date = get_reference_date(conn)
    ref_date_str = ref_date.isoformat()

    dead_stock_days = int(float(params.get("dead_stock_days", 45)))
    near_expire_days = int(float(params.get("near_expire_days", 30)))
    z_class_a = float(params.get("service_level_z", 1.65))
    z_map = {"A": z_class_a, "B": 1.28, "C": 0.84}

    stats = _daily_series_stats(conn, ref_date, lookback_days=30)
    abc_xyz = compute_abc_xyz(conn, stats)
    hero_scores = compute_hero_scores(stats)
    cold_start = get_cold_start_status(conn, params)

    # Fetch products with supplier, category & latest inventory snapshot
    latest_snap_date = conn.execute("SELECT MAX(snapshot_date) AS d FROM inventory_snapshots").fetchone()["d"]
    products = conn.execute(
        """
        SELECT
            p.*,
            c.name AS category_name,
            c.target_margin_pct,
            s.name AS supplier_name,
            s.lead_time_days,
            s.min_order_days,
            inv.stock_on_hand,
            inv.nearest_expiry_date,
            inv.days_since_last_sale
        FROM products p
        LEFT JOIN categories c ON c.id = p.category_id
        LEFT JOIN suppliers s ON s.id = p.supplier_id
        LEFT JOIN inventory_snapshots inv
            ON inv.product_id = p.id AND inv.snapshot_date = ?
        WHERE p.is_active = 1
        """,
        (latest_snap_date,),
    ).fetchall()
    prod_map = {p["id"]: dict(p) for p in products}

    created_counts = defaultdict(int)

    # ------------------------------------------------------------------
    # 1. RESTOCK (ROP & Safety Stock)
    # ------------------------------------------------------------------
    for pid, p in prod_map.items():
        st = stats.get(pid)
        if not st or st["active_days"] < 7 or st["ads"] <= 0:
            continue
        stock = float(p["stock_on_hand"] if p["stock_on_hand"] is not None else 0)
        lead_time = int(p["lead_time_days"] if p["lead_time_days"] is not None else 3)
        min_order_days = int(p["min_order_days"] if p["min_order_days"] is not None else 7)
        moq = max(1, int(p["moq"] or 1))
        abc, xyz = abc_xyz.get(pid, ("C", "Z"))
        z_val = z_map.get(abc, 0.84)

        safety_stock = z_val * st["sigma"] * math.sqrt(max(1, lead_time))
        rop = (st["ads"] * lead_time) + safety_stock

        if stock <= rop:
            target_stock = st["ads"] * (lead_time + min_order_days) + safety_stock
            rec_qty = max(moq, math.ceil(max(0.0, target_stock - stock)))
            days_cover = round(stock / st["ads"], 1) if st["ads"] > 0 else 0.0
            est_sales_protected = round(rec_qty * float(p["default_price"]), 2)
            est_po_cost = round(rec_qty * float(p["default_cost"]), 2)

            if stock <= 0 or (abc == "A" and days_cover <= lead_time):
                priority = "high"
            elif abc in ("A", "B") or days_cover <= lead_time * 1.2:
                priority = "medium"
            else:
                priority = "low"

            if _can_create_recommendation(conn, pid, "restock", ref_date_str):
                rationale = {
                    "summary": (
                        f"Stok tersisa {int(stock)} {p['unit_name']} (≤ ROP {round(rop, 1)}). "
                        f"Dengan ADS {st['ads']} {p['unit_name']}/hari dan lead time {lead_time} hari, "
                        f"stok diperkirakan habis dalam {days_cover} hari."
                    ),
                    "ads": st["ads"],
                    "sigma_daily": st["sigma"],
                    "lead_time_days": lead_time,
                    "min_order_days": min_order_days,
                    "service_level_z": z_val,
                    "safety_stock": round(safety_stock, 1),
                    "rop": round(rop, 1),
                    "target_stock": round(target_stock, 1),
                    "stock_on_hand": stock,
                    "moq": moq,
                    "days_of_cover": days_cover,
                    "abc_xyz": f"{abc}{xyz}",
                    "est_po_cost": est_po_cost,
                    "suggested_action": f"Pesan {rec_qty} {p['unit_name']} ke {p['supplier_name'] or 'Supplier'}",
                }
                conn.execute(
                    """
                    INSERT INTO recommendations
                        (rec_date, rec_type, product_id, priority, status, recommended_qty, expected_impact, rationale_json)
                    VALUES (?, 'restock', ?, ?, 'pending', ?, ?, ?)
                    """,
                    (ref_date_str, pid, priority, rec_qty, est_sales_protected, json.dumps(rationale, ensure_ascii=False)),
                )
                created_counts["restock"] += 1

    # ------------------------------------------------------------------
    # 2. NEAR-EXPIRE
    # ------------------------------------------------------------------
    for pid, p in prod_map.items():
        stock = float(p["stock_on_hand"] if p["stock_on_hand"] is not None else 0)
        exp_str = p["nearest_expiry_date"]
        if stock <= 0 or not exp_str:
            continue
        try:
            exp_date = date.fromisoformat(exp_str)
        except Exception:
            continue
        days_left = (exp_date - ref_date).days
        if days_left <= near_expire_days:
            priority = "high" if days_left <= 14 else "medium"
            discount_suggestion = 35 if days_left <= 7 else (25 if days_left <= 14 else 15)
            at_risk_value = round(stock * float(p["default_cost"]), 2)
            st = stats.get(pid, {"ads": 0.0, "margin_pct": 0.0})

            if _can_create_recommendation(conn, pid, "near_expire", ref_date_str):
                rationale = {
                    "summary": (
                        f"Batch stok {int(stock)} {p['unit_name']} akan kedaluwarsa dalam {max(0, days_left)} hari "
                        f"({exp_str}). Nilai modal berisiko Rp {at_risk_value:,.0f}."
                    ),
                    "stock_on_hand": stock,
                    "nearest_expiry_date": exp_str,
                    "days_to_expiry": days_left,
                    "ads": st["ads"],
                    "at_risk_cost_value": at_risk_value,
                    "suggested_discount_pct": discount_suggestion,
                    "suggested_action": (
                        f"Diskon clearance {discount_suggestion}% atau bundling cepat sebelum {exp_str}"
                        if days_left <= 14
                        else f"Tampilkan di rak depan / promo diskon {discount_suggestion}% untuk percepat perputaran"
                    ),
                }
                conn.execute(
                    """
                    INSERT INTO recommendations
                        (rec_date, rec_type, product_id, priority, status, recommended_qty, expected_impact, rationale_json)
                    VALUES (?, 'near_expire', ?, ?, 'pending', ?, ?, ?)
                    """,
                    (ref_date_str, pid, priority, stock, at_risk_value, json.dumps(rationale, ensure_ascii=False)),
                )
                created_counts["near_expire"] += 1

    # ------------------------------------------------------------------
    # 3. DEAD STOCK & DELIST REVIEW
    # ------------------------------------------------------------------
    for pid, p in prod_map.items():
        stock = float(p["stock_on_hand"] if p["stock_on_hand"] is not None else 0)
        days_idle = p["days_since_last_sale"]
        if stock <= 0 or days_idle is None or days_idle < dead_stock_days:
            continue
        tied_capital = round(stock * float(p["default_cost"]), 2)

        # Stage 2 (>= 60 days): delist_review / supplier return; Stage 1 (>= dead_stock_days): dead_stock promo test
        if days_idle >= max(60, dead_stock_days + 15):
            rec_type = "delist_review"
            priority = "high" if tied_capital >= 400_000 else "medium"
            action_text = "Ajukan retur ke supplier, hentikan pemesanan ulang, atau clearance 40%"
        else:
            rec_type = "dead_stock"
            priority = "high" if tied_capital >= 500_000 else "medium"
            action_text = "Uji promo diskon / bundling 14 hari sebelum opsi retur supplier"

        if _can_create_recommendation(conn, pid, rec_type, ref_date_str):
            rationale = {
                "summary": (
                    f"Tidak terjual selama {days_idle} hari (ambang {dead_stock_days} hari) dengan stok mengendap "
                    f"{int(stock)} {p['unit_name']} senilai modal Rp {tied_capital:,.0f}."
                ),
                "days_since_last_sale": days_idle,
                "dead_stock_threshold": dead_stock_days,
                "stock_on_hand": stock,
                "tied_capital_value": tied_capital,
                "suggested_discount_pct": 25 if rec_type == "dead_stock" else 40,
                "suggested_action": action_text,
            }
            conn.execute(
                """
                INSERT INTO recommendations
                    (rec_date, rec_type, product_id, priority, status, recommended_qty, expected_impact, rationale_json)
                VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)
                """,
                (ref_date_str, rec_type, pid, priority, stock, tied_capital, json.dumps(rationale, ensure_ascii=False)),
            )
            created_counts[rec_type] += 1

    # ------------------------------------------------------------------
    # 4. HERO PRODUCT PROMO & MERCHANDISING
    # ------------------------------------------------------------------
    hero_ranked = sorted(
        [(pid, hs) for pid, hs in hero_scores.items() if hs["is_hero"]],
        key=lambda x: x[1]["hero_score"],
        reverse=True,
    )
    for pid, hs in hero_ranked[:6]:
        p = prod_map.get(pid)
        if not p:
            continue
        st = stats[pid]
        est_uplift_rev = round(st["revenue"] * 0.15, 2)  # 15% projected monthly uplift
        if _can_create_recommendation(conn, pid, "hero_promo", ref_date_str):
            rationale = {
                "summary": (
                    f"Termasuk 20% Produk Hero teratas (Skor {hs['hero_score']:.2f}): muncul di {st['receipts']} struk "
                    f"dengan omzet 30 hari Rp {st['revenue']:,.0f} dan margin {st['margin_pct']:.1f}%."
                ),
                "hero_score": hs["hero_score"],
                "freq_score": hs["freq_score"],
                "rev_score": hs["rev_score"],
                "margin_score": hs["margin_score"],
                "receipts_30d": st["receipts"],
                "revenue_30d": st["revenue"],
                "margin_pct": st["margin_pct"],
                "is_traffic_driver": hs["is_traffic_driver"],
                "suggested_action": "Jadikan jangkar rak eye-level, jaga stok aman, & pasang sebagai penarik traffic promo",
            }
            conn.execute(
                """
                INSERT INTO recommendations
                    (rec_date, rec_type, product_id, priority, status, recommended_qty, expected_impact, rationale_json)
                VALUES (?, 'hero_promo', ?, 'medium', 'pending', ?, ?, ?)
                """,
                (ref_date_str, pid, round(st["ads"] * 7), est_uplift_rev, json.dumps(rationale, ensure_ascii=False)),
            )
            created_counts["hero_promo"] += 1

    # ------------------------------------------------------------------
    # 5. BUNDLING / CROSS-SELLING (Apriori or Cold-Start Complementary Rules)
    # ------------------------------------------------------------------
    assoc_pairs = compute_association_pairs(conn)
    bundling_candidates: List[Dict[str, Any]] = []

    if cold_start["bundling_mode"] == "apriori" and assoc_pairs:
        for rule in assoc_pairs[:6]:
            bundling_candidates.append({**rule, "mode": "apriori"})
    else:
        # Use co-occurrence signals first, then complement with cold-start cross-category rules
        seen_pairs = set()
        for rule in assoc_pairs[:4]:
            p1 = prod_map.get(rule["product_id"])
            p2 = prod_map.get(rule["related_product_id"])
            if p1 and p2:
                seen_pairs.add(tuple(sorted((p1["id"], p2["id"]))))
                bundling_candidates.append({**rule, "mode": "co_occurrence_cold_start"})

        # Complementary category rules for cold start
        complementary_map = {
            "Sembako & Beras": ["Minyak & Bumbu Dapur", "Produk Segar & Olahan Beku"],
            "Minuman & Susu": ["Makanan Ringan & Biskuit"],
            "Minyak & Bumbu Dapur": ["Sembako & Beras"],
            "Kebutuhan Rumah Tangga": ["Perawatan Pribadi Halal"],
        }
        high_margin_by_cat: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
        for pid, p in prod_map.items():
            st = stats.get(pid, {"margin_pct": 0.0, "ads": 0.0})
            if st["margin_pct"] >= 16.0 and (p["stock_on_hand"] or 0) > 10:
                high_margin_by_cat[p["category_name"] or ""].append({**p, **st})
        for cat_items in high_margin_by_cat.values():
            cat_items.sort(key=lambda x: x["margin_pct"], reverse=True)

        for pid, hs in hero_ranked:
            if len(bundling_candidates) >= 6:
                break
            hero_p = prod_map.get(pid)
            if not hero_p:
                continue
            comp_cats = complementary_map.get(hero_p["category_name"] or "", [])
            for comp_cat in comp_cats:
                matches = high_margin_by_cat.get(comp_cat, [])
                for comp in matches:
                    pair_key = tuple(sorted((pid, comp["id"])))
                    if pair_key not in seen_pairs and comp["id"] != pid:
                        seen_pairs.add(pair_key)
                        bundling_candidates.append(
                            {
                                "product_id": pid,
                                "related_product_id": comp["id"],
                                "mode": "rule_based_cold_start",
                                "support": None,
                                "confidence": None,
                                "lift": None,
                            }
                        )
                        break

    for cand in bundling_candidates[:6]:
        p1 = prod_map.get(cand["product_id"])
        p2 = prod_map.get(cand["related_product_id"])
        if not p1 or not p2:
            continue
        if not _can_create_recommendation(conn, p1["id"], "bundling", ref_date_str):
            continue

        normal_bundle = float(p1["default_price"]) + float(p2["default_price"])
        bundle_cost = float(p1["default_cost"]) + float(p2["default_cost"])
        bundle_discount_pct = 8.0
        bundle_price = round(normal_bundle * (1 - bundle_discount_pct / 100.0) / 100) * 100
        bundle_margin = round(((bundle_price - bundle_cost) / bundle_price) * 100.0, 2) if bundle_price > 0 else 0.0
        est_bundle_units = max(15, round(stats.get(p1["id"], {"ads": 2})["ads"] * 4))
        est_impact = round(est_bundle_units * bundle_price, 2)

        if cand["mode"] == "apriori":
            method_label = "Apriori Market Basket Analysis"
            summary = (
                f"Terbukti dibeli bersamaan (Support {cand['support']*100:.1f}%, Confidence {cand['confidence']*100:.0f}%, "
                f"Lift {cand['lift']}x): {p1['name']} + {p2['name']}. Paket hemat Rp {bundle_price:,.0f} (margin {bundle_margin:.1f}%)."
            )
            priority = "high" if (cand["lift"] or 0) >= 1.5 else "medium"
        elif cand["mode"] == "co_occurrence_cold_start":
            method_label = "Sinyal Ko-okurensi Struk (Cold Start)"
            summary = (
                f"Pola belanja bersama kuat (Confidence {cand['confidence']*100:.0f}%, Lift {cand['lift']}x): "
                f"{p1['name']} + {p2['name']}. Estimasi margin paket tetap sehat di {bundle_margin:.1f}%."
            )
            priority = "high" if (cand["lift"] or 0) >= 1.5 else "medium"
        else:
            method_label = "Aturan Lintas-Kategori (Cold Start)"
            summary = (
                f"Pasangkan produk Hero '{p1['name']}' dengan produk margin tinggi '{p2['name']}' "
                f"({p2['category_name']}) seharga Rp {bundle_price:,.0f} (hemat {bundle_discount_pct:.0f}%, margin {bundle_margin:.1f}%)."
            )
            priority = "medium"

        rationale = {
            "summary": summary,
            "method": method_label,
            "primary_sku": p1["sku"],
            "primary_name": p1["name"],
            "related_sku": p2["sku"],
            "related_name": p2["name"],
            "normal_price_total": normal_bundle,
            "suggested_bundle_price": bundle_price,
            "suggested_discount_pct": bundle_discount_pct,
            "projected_bundle_margin_pct": bundle_margin,
            "support": cand.get("support"),
            "confidence": cand.get("confidence"),
            "lift": cand.get("lift"),
            "suggested_action": f"Buat paket bundling '{p1['name']} + {p2['name']}' seharga Rp {bundle_price:,.0f}",
        }
        conn.execute(
            """
            INSERT INTO recommendations
                (rec_date, rec_type, product_id, related_product_id, priority, status, recommended_qty, expected_impact, rationale_json)
            VALUES (?, 'bundling', ?, ?, ?, 'pending', ?, ?, ?)
            """,
            (
                ref_date_str,
                p1["id"],
                p2["id"],
                priority,
                est_bundle_units,
                est_impact,
                json.dumps(rationale, ensure_ascii=False),
            ),
        )
        created_counts["bundling"] += 1

    # Refresh daily morning briefing notifications (FR-17)
    refresh_daily_notifications(conn, ref_date, params)

    return {
        "ref_date": ref_date_str,
        "cold_start": cold_start,
        "created_recommendations": dict(created_counts),
        "total_created": sum(created_counts.values()),
    }


def refresh_daily_notifications(
    conn: sqlite3.Connection, ref_date: Optional[date] = None, params: Optional[Dict[str, Any]] = None
) -> None:
    """Generate concise morning briefing notifications (FR-17)."""
    if ref_date is None:
        ref_date = get_reference_date(conn)
    if params is None:
        params = get_all_parameters(conn)

    min_margin = float(params.get("min_margin_pct", 15.0))
    conn.execute("DELETE FROM notifications WHERE is_read = 0")

    # 1. Critical stock alerts (high priority pending restock)
    crit_restock = conn.execute(
        """
        SELECT COUNT(*) AS c FROM recommendations
        WHERE rec_type = 'restock' AND status = 'pending' AND priority = 'high'
        """
    ).fetchone()["c"]
    if crit_restock > 0:
        conn.execute(
            """
            INSERT INTO notifications (category, severity, title, message, target_role)
            VALUES ('stock_critical', 'high', ?, ?, 'all')
            """,
            (
                f"{crit_restock} SKU Stok Kritis Memerlukan Restock Segera",
                f"Terdapat {crit_restock} produk prioritas tinggi dengan stok di bawah Reorder Point (ROP). Tinjau dan setujui draf PO hari ini.",
            ),
        )

    # 2. Urgent near-expire alerts
    crit_exp = conn.execute(
        """
        SELECT COUNT(*) AS c FROM recommendations
        WHERE rec_type = 'near_expire' AND status = 'pending' AND priority = 'high'
        """
    ).fetchone()["c"]
    if crit_exp > 0:
        conn.execute(
            """
            INSERT INTO notifications (category, severity, title, message, target_role)
            VALUES ('near_expire', 'high', ?, ?, 'store_manager')
            """,
            (
                f"{crit_exp} Produk Mendekati Kedaluwarsa (≤ 14 Hari)",
                f"Segera jalankan diskon clearance atau bundling cepat untuk {crit_exp} SKU guna mencegah kerugian modal.",
            ),
        )

    # 3. Margin anomaly check (last 7 days vs global target)
    start_7d = (ref_date - timedelta(days=6)).isoformat()
    m_row = conn.execute(
        """
        SELECT SUM(revenue_net) AS rev, SUM(gross_profit) AS prof
        FROM daily_sales_summary
        WHERE sale_date >= ? AND sale_date <= ?
        """,
        (start_7d, ref_date.isoformat()),
    ).fetchone()
    if m_row and m_row["rev"] and m_row["rev"] > 0:
        margin_7d = (m_row["prof"] / m_row["rev"]) * 100.0
        if margin_7d < min_margin:
            conn.execute(
                """
                INSERT INTO notifications (category, severity, title, message, target_role)
                VALUES ('margin_anomaly', 'warning', ?, ?, 'owner_admin')
                """,
                (
                    f"Anomali Margin Kotor ({margin_7d:.1f}% < Target {min_margin:.1f}%)",
                    "Margin kotor 7 hari terakhir berada di bawah target global toko. Evaluasi diskon promo aktif dan HPP produk.",
                ),
            )

    # 4. Active promos ending within 5 days
    soon_end = (ref_date + timedelta(days=5)).isoformat()
    ending_promos = conn.execute(
        """
        SELECT name, end_date FROM promos
        WHERE status = 'active' AND end_date >= ? AND end_date <= ?
        """,
        (ref_date.isoformat(), soon_end),
    ).fetchall()
    for pr in ending_promos:
        conn.execute(
            """
            INSERT INTO notifications (category, severity, title, message, target_role)
            VALUES ('promo_ending', 'info', ?, ?, 'store_manager')
            """,
            (
                f"Promo Segera Berakhir: {pr['name']}",
                f"Periode promo berakhir pada {pr['end_date']}. Siapkan evaluasi uplift penjualan dan selisih laba kotor.",
            ),
        )


def evaluate_promo(conn: sqlite3.Connection, promo_id: int) -> Optional[Dict[str, Any]]:
    """
    Evaluate promo experiment (UC-08 & FR-11):
    Compare pre-promo period (same length right before start_date) vs promo period.
    Compute Promo Uplift (%) and Gross Profit Delta, returning verdict:
    - Berhasil (uplift >= 10% and gross profit delta >= 0)
    - Menggerus Margin (gross profit delta < 0 or margin significantly eroded)
    - Netral (otherwise)
    """
    promo = conn.execute("SELECT * FROM promos WHERE id = ?", (promo_id,)).fetchone()
    if not promo:
        return None
    promo = dict(promo)

    items = conn.execute(
        """
        SELECT pi.*, p.sku, p.name, p.default_cost, p.default_price, p.unit_name
        FROM promo_items pi
        JOIN products p ON p.id = pi.product_id
        WHERE pi.promo_id = ?
        """,
        (promo_id,),
    ).fetchall()
    items = [dict(i) for i in items]
    product_ids = [i["product_id"] for i in items]

    start_d = date.fromisoformat(promo["start_date"])
    end_d = date.fromisoformat(promo["end_date"])
    ref_d = get_reference_date(conn)
    effective_end = min(end_d, ref_d)
    duration_days = max(1, (effective_end - start_d).days + 1)

    pre_end = start_d - timedelta(days=1)
    pre_start = pre_end - timedelta(days=duration_days - 1)

    if not product_ids:
        return {
            "promo": promo,
            "items": [],
            "has_data": False,
            "verdict": "Belum Ada Data",
            "verdict_code": "pending",
        }

    placeholders = ",".join("?" for _ in product_ids)

    def _period_metrics(d1: str, d2: str) -> Dict[str, Any]:
        row = conn.execute(
            f"""
            SELECT
                COALESCE(SUM(qty_sold), 0) AS qty,
                COALESCE(SUM(revenue_net), 0) AS revenue,
                COALESCE(SUM(gross_profit), 0) AS profit,
                COALESCE(SUM(receipt_count), 0) AS receipts
            FROM daily_sales_summary
            WHERE product_id IN ({placeholders})
              AND sale_date >= ? AND sale_date <= ?
            """,
            (*product_ids, d1, d2),
        ).fetchone()
        per_sku_rows = conn.execute(
            f"""
            SELECT
                product_id,
                COALESCE(SUM(qty_sold), 0) AS qty,
                COALESCE(SUM(revenue_net), 0) AS revenue,
                COALESCE(SUM(gross_profit), 0) AS profit
            FROM daily_sales_summary
            WHERE product_id IN ({placeholders})
              AND sale_date >= ? AND sale_date <= ?
            GROUP BY product_id
            """,
            (*product_ids, d1, d2),
        ).fetchall()
        return {
            "qty": float(row["qty"]),
            "revenue": float(row["revenue"]),
            "profit": float(row["profit"]),
            "receipts": int(row["receipts"]),
            "per_sku": {r["product_id"]: dict(r) for r in per_sku_rows},
        }

    pre = _period_metrics(pre_start.isoformat(), pre_end.isoformat())
    during = _period_metrics(start_d.isoformat(), effective_end.isoformat())

    pre_ads = pre["qty"] / duration_days
    promo_ads = during["qty"] / duration_days
    uplift_pct = ((promo_ads - pre_ads) / pre_ads * 100.0) if pre_ads > 0 else (100.0 if promo_ads > 0 else 0.0)
    profit_delta = during["profit"] - pre["profit"]
    revenue_delta = during["revenue"] - pre["revenue"]

    pre_margin_pct = (pre["profit"] / pre["revenue"] * 100.0) if pre["revenue"] > 0 else 0.0
    promo_margin_pct = (during["profit"] / during["revenue"] * 100.0) if during["revenue"] > 0 else 0.0
    target_margin = float(promo["target_margin_pct"] or 12.0)

    has_data = during["qty"] > 0 or pre["qty"] > 0
    if not has_data:
        verdict = "Belum Ada Transaksi"
        verdict_code = "pending"
    elif profit_delta < 0 or (promo_margin_pct < target_margin and uplift_pct < 25):
        verdict = "Menggerus Margin"
        verdict_code = "eroding"
    elif uplift_pct >= 12.0 and profit_delta >= 0:
        verdict = "Berhasil"
        verdict_code = "success"
    else:
        verdict = "Netral"
        verdict_code = "neutral"

    sku_breakdown = []
    for item in items:
        pid = item["product_id"]
        pre_s = pre["per_sku"].get(pid, {"qty": 0.0, "revenue": 0.0, "profit": 0.0})
        dur_s = during["per_sku"].get(pid, {"qty": 0.0, "revenue": 0.0, "profit": 0.0})
        s_pre_ads = pre_s["qty"] / duration_days
        s_dur_ads = dur_s["qty"] / duration_days
        s_uplift = ((s_dur_ads - s_pre_ads) / s_pre_ads * 100.0) if s_pre_ads > 0 else 0.0
        sim_margin = (
            ((item["promo_price"] - item["default_cost"]) / item["promo_price"] * 100.0)
            if item["promo_price"] > 0
            else 0.0
        )
        sku_breakdown.append(
            {
                **item,
                "simulated_margin_pct": round(sim_margin, 2),
                "pre_ads": round(s_pre_ads, 2),
                "promo_ads": round(s_dur_ads, 2),
                "uplift_pct": round(s_uplift, 1),
                "pre_profit": round(pre_s["profit"], 2),
                "promo_profit": round(dur_s["profit"], 2),
                "profit_delta": round(dur_s["profit"] - pre_s["profit"], 2),
            }
        )

    return {
        "promo": promo,
        "has_data": has_data,
        "period_days": duration_days,
        "pre_window": {"start": pre_start.isoformat(), "end": pre_end.isoformat()},
        "promo_window": {"start": start_d.isoformat(), "end": effective_end.isoformat()},
        "pre_ads": round(pre_ads, 2),
        "promo_ads": round(promo_ads, 2),
        "uplift_pct": round(uplift_pct, 1),
        "pre_revenue": round(pre["revenue"], 2),
        "promo_revenue": round(during["revenue"], 2),
        "revenue_delta": round(revenue_delta, 2),
        "pre_profit": round(pre["profit"], 2),
        "promo_profit": round(during["profit"], 2),
        "profit_delta": round(profit_delta, 2),
        "pre_margin_pct": round(pre_margin_pct, 2),
        "promo_margin_pct": round(promo_margin_pct, 2),
        "verdict": verdict,
        "verdict_code": verdict_code,
        "items": sku_breakdown,
    }


def run_full_analytics(conn: sqlite3.Connection) -> Dict[str, Any]:
    """Full nightly / post-ETL analytics pipeline."""
    summary_rows = rebuild_daily_sales_summary(conn)
    rec_result = generate_recommendations(conn)
    return {
        "daily_summary_rows": summary_rows,
        **rec_result,
    }
