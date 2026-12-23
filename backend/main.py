"""
FastAPI REST API & Static Web Server for Amanmart DSS Retail MVP.
Implements all endpoints specified in 02_arsitektur_dan_alur_data_dss.md with strict backend RBAC.
"""
import csv
import io
import json
import uuid
from contextlib import asynccontextmanager
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Any, Dict, List, Optional

from fastapi import Depends, FastAPI, File, HTTPException, Query, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, HTMLResponse, PlainTextResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from backend.auth import (
    create_access_token,
    get_current_user,
    hash_password,
    require_roles,
    verify_password,
)
from backend.db import db_session, get_all_parameters, init_db, log_audit, rows_to_dicts
from backend.dss_engine import (
    evaluate_promo,
    get_cold_start_status,
    get_reference_date,
    run_full_analytics,
)
from backend.etl import ingest_pos_file
from backend.seed import seed_if_empty

BASE_DIR = Path(__file__).resolve().parent.parent
FRONTEND_DIR = BASE_DIR / "frontend"


@asynccontextmanager
async def lifespan(_app: FastAPI):
    init_db()
    seed_if_empty()
    yield


app = FastAPI(
    title="Amanmart DSS Retail MVP API",
    description="Decision Support System Pertumbuhan Penjualan & Stok untuk Amanmart (Halal Terjangkau)",
    version="1.0.0",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


# ==============================================================================
# Pydantic Request Models
# ==============================================================================

class LoginRequest(BaseModel):
    email: str
    password: str


class RecommendationDecideRequest(BaseModel):
    action: str = Field(..., pattern="^(approved|modified|rejected|executed)$")
    final_qty: Optional[float] = None
    reason: Optional[str] = ""


class PromoItemInput(BaseModel):
    product_id: int
    promo_price: float = Field(..., gt=0)
    discount_pct: float = Field(0.0, ge=0, le=95)


class PromoCreateRequest(BaseModel):
    name: str = Field(..., min_length=2, max_length=160)
    promo_type: str = Field(..., pattern="^(discount|bundle|buy_x_get_y|clearance)$")
    start_date: str
    end_date: str
    status: str = Field("draft", pattern="^(draft|active|completed|cancelled)$")
    target_margin_pct: float = Field(15.0, ge=0, le=90)
    items: List[PromoItemInput] = Field(..., min_length=1)


class PromoStatusUpdate(BaseModel):
    status: str = Field(..., pattern="^(draft|active|completed|cancelled)$")


class ProductUpsertRequest(BaseModel):
    sku: str = Field(..., min_length=2, max_length=64)
    barcode: Optional[str] = None
    name: str = Field(..., min_length=2, max_length=200)
    category_id: Optional[int] = None
    supplier_id: Optional[int] = None
    unit_name: str = "pcs"
    default_cost: float = Field(..., ge=0)
    default_price: float = Field(..., ge=0)
    moq: int = Field(1, ge=1)
    is_perishable: bool = False
    is_active: bool = True


class InventoryUpdateRequest(BaseModel):
    stock_on_hand: float = Field(..., ge=0)
    nearest_expiry_date: Optional[str] = None
    days_since_last_sale: Optional[int] = Field(None, ge=0)


class SupplierUpsertRequest(BaseModel):
    code: str = Field(..., min_length=2, max_length=50)
    name: str = Field(..., min_length=2, max_length=160)
    contact_phone: Optional[str] = None
    lead_time_days: int = Field(3, ge=0)
    min_order_days: int = Field(7, ge=1)


class CategoryUpdateRequest(BaseModel):
    name: str = Field(..., min_length=2, max_length=120)
    target_margin_pct: float = Field(..., ge=0, le=90)


class ParametersUpdateRequest(BaseModel):
    parameters: Dict[str, Any]
    recalculate: bool = True


class UserCreateRequest(BaseModel):
    full_name: str = Field(..., min_length=2, max_length=120)
    email: str = Field(..., min_length=4, max_length=160)
    password: str = Field(..., min_length=6)
    role_code: str = Field(..., pattern="^(owner_admin|store_manager|purchasing_staff)$")


class UserUpdateRequest(BaseModel):
    full_name: Optional[str] = None
    role_code: Optional[str] = Field(None, pattern="^(owner_admin|store_manager|purchasing_staff)$")
    is_active: Optional[bool] = None
    password: Optional[str] = Field(None, min_length=6)


# ==============================================================================
# 1. Authentication & Session (FR-01)
# ==============================================================================

@app.post("/api/v1/auth/login")
def login(payload: LoginRequest):
    email_clean = payload.email.strip().lower()
    with db_session() as conn:
        row = conn.execute(
            """
            SELECT u.id, u.full_name, u.email, u.password_hash, u.is_active,
                   r.code AS role_code, r.name AS role_name
            FROM users u
            JOIN roles r ON r.id = u.role_id
            WHERE LOWER(u.email) = ?
            """,
            (email_clean,),
        ).fetchone()

        if not row or not verify_password(payload.password, row["password_hash"]):
            raise HTTPException(status_code=401, detail="Email atau kata sandi tidak valid.")
        if not row["is_active"]:
            raise HTTPException(status_code=403, detail="Akun ini sedang dinonaktifkan. Hubungi Owner/Admin.")

        log_audit(conn, row["id"], "login", {"email": row["email"], "role": row["role_code"]})
        token = create_access_token({"sub": row["id"], "role": row["role_code"], "email": row["email"]})
        return {
            "access_token": token,
            "token_type": "bearer",
            "user": {
                "id": row["id"],
                "full_name": row["full_name"],
                "email": row["email"],
                "role_code": row["role_code"],
                "role_name": row["role_name"],
            },
        }


@app.get("/api/v1/auth/me")
def get_me(user: Dict[str, Any] = Depends(get_current_user)):
    return {"user": user}


# ==============================================================================
# 2. Dashboard KPI & Peak Hours (FR-14)
# ==============================================================================

@app.get("/api/v1/dashboard/summary")
def dashboard_summary(
    days: int = Query(7, ge=1, le=90),
    user: Dict[str, Any] = Depends(get_current_user),
):
    with db_session() as conn:
        params = get_all_parameters(conn)
        ref_date = get_reference_date(conn)
        cur_start = ref_date - timedelta(days=days - 1)
        prev_end = cur_start - timedelta(days=1)
        prev_start = prev_end - timedelta(days=days - 1)

        def _kpi_window(d1: str, d2: str) -> Dict[str, float]:
            tx_row = conn.execute(
                """
                SELECT
                    COUNT(*) AS receipts,
                    COALESCE(SUM(net_total), 0) AS revenue
                FROM sales_transactions
                WHERE status = 'completed'
                  AND substr(transaction_at, 1, 10) >= ?
                  AND substr(transaction_at, 1, 10) <= ?
                """,
                (d1, d2),
            ).fetchone()
            prof_row = conn.execute(
                """
                SELECT
                    COALESCE(SUM(revenue_net), 0) AS sum_rev,
                    COALESCE(SUM(gross_profit), 0) AS gross_profit,
                    COALESCE(SUM(qty_sold), 0) AS units_sold
                FROM daily_sales_summary
                WHERE sale_date >= ? AND sale_date <= ?
                """,
                (d1, d2),
            ).fetchone()
            receipts = int(tx_row["receipts"] or 0)
            revenue = float(prof_row["sum_rev"] or tx_row["revenue"] or 0.0)
            gross_profit = float(prof_row["gross_profit"] or 0.0)
            abv = (revenue / receipts) if receipts > 0 else 0.0
            margin_pct = (gross_profit / revenue * 100.0) if revenue > 0 else 0.0
            return {
                "revenue": round(revenue, 2),
                "receipts": receipts,
                "abv": round(abv, 2),
                "gross_profit": round(gross_profit, 2),
                "margin_pct": round(margin_pct, 2),
                "units_sold": round(float(prof_row["units_sold"] or 0.0), 1),
            }

        current = _kpi_window(cur_start.isoformat(), ref_date.isoformat())
        previous = _kpi_window(prev_start.isoformat(), prev_end.isoformat())

        def _pct_delta(cur_v: float, prev_v: float) -> float:
            if prev_v == 0:
                return 0.0
            return round(((cur_v - prev_v) / abs(prev_v)) * 100.0, 1)

        # Stockout Risk Rate (Class A with stock_on_hand <= 0 / total Class A)
        latest_snap = conn.execute("SELECT MAX(snapshot_date) AS d FROM inventory_snapshots").fetchone()["d"]
        dead_days_thresh = int(float(params.get("dead_stock_days", 45)))
        min_margin_target = float(params.get("min_margin_pct", 15.0))

        stockout_row = conn.execute(
            """
            SELECT
                COUNT(*) AS total_a,
                SUM(CASE WHEN COALESCE(inv.stock_on_hand, 0) <= 0 THEN 1 ELSE 0 END) AS zero_a
            FROM products p
            LEFT JOIN inventory_snapshots inv ON inv.product_id = p.id AND inv.snapshot_date = ?
            WHERE p.is_active = 1 AND p.abc_class = 'A'
            """,
            (latest_snap,),
        ).fetchone()
        total_a = int(stockout_row["total_a"] or 0)
        zero_a = int(stockout_row["zero_a"] or 0)
        stockout_risk_rate = round((zero_a / total_a * 100.0), 1) if total_a > 0 else 0.0

        # Dead stock value
        dead_row = conn.execute(
            """
            SELECT
                COUNT(*) AS sku_count,
                COALESCE(SUM(inv.stock_on_hand * p.default_cost), 0) AS dead_value
            FROM products p
            JOIN inventory_snapshots inv ON inv.product_id = p.id AND inv.snapshot_date = ?
            WHERE p.is_active = 1
              AND inv.stock_on_hand > 0
              AND COALESCE(inv.days_since_last_sale, 0) >= ?
            """,
            (latest_snap, dead_days_thresh),
        ).fetchone()

        # Daily sales trend (last max(days, 14) days)
        trend_days = max(days, 14)
        trend_start = (ref_date - timedelta(days=trend_days - 1)).isoformat()
        trend_rows = conn.execute(
            """
            SELECT
                sale_date,
                ROUND(SUM(revenue_net), 2) AS revenue,
                ROUND(SUM(gross_profit), 2) AS gross_profit,
                ROUND(SUM(qty_sold), 1) AS qty_sold
            FROM daily_sales_summary
            WHERE sale_date >= ? AND sale_date <= ?
            GROUP BY sale_date
            ORDER BY sale_date ASC
            """,
            (trend_start, ref_date.isoformat()),
        ).fetchall()

        # Peak hours (within selected period)
        peak_rows = conn.execute(
            """
            SELECT
                CAST(substr(transaction_at, 12, 2) AS INTEGER) AS hour,
                COUNT(*) AS receipts,
                ROUND(SUM(net_total), 2) AS revenue
            FROM sales_transactions
            WHERE status = 'completed'
              AND substr(transaction_at, 1, 10) >= ?
              AND substr(transaction_at, 1, 10) <= ?
            GROUP BY CAST(substr(transaction_at, 12, 2) AS INTEGER)
            ORDER BY hour ASC
            """,
            (cur_start.isoformat(), ref_date.isoformat()),
        ).fetchall()

        # ABC-XYZ matrix
        matrix_rows = conn.execute(
            """
            SELECT
                COALESCE(abc_class, 'C') AS abc_class,
                COALESCE(xyz_class, 'Z') AS xyz_class,
                COUNT(*) AS sku_count
            FROM products
            WHERE is_active = 1
            GROUP BY COALESCE(abc_class, 'C'), COALESCE(xyz_class, 'Z')
            """
        ).fetchall()

        # Category performance
        cat_rows = conn.execute(
            """
            SELECT
                c.name AS category_name,
                c.target_margin_pct,
                ROUND(COALESCE(SUM(d.revenue_net), 0), 2) AS revenue,
                ROUND(COALESCE(SUM(d.gross_profit), 0), 2) AS gross_profit
            FROM categories c
            LEFT JOIN products p ON p.category_id = c.id
            LEFT JOIN daily_sales_summary d ON d.product_id = p.id
                AND d.sale_date >= ? AND d.sale_date <= ?
            GROUP BY c.id, c.name, c.target_margin_pct
            ORDER BY revenue DESC
            """,
            (cur_start.isoformat(), ref_date.isoformat()),
        ).fetchall()

        # Pending recommendation summary counts & top 5 high-impact pending
        rec_counts = conn.execute(
            """
            SELECT rec_type, COUNT(*) AS count
            FROM recommendations
            WHERE status = 'pending'
            GROUP BY rec_type
            """
        ).fetchall()

        top_recs = conn.execute(
            """
            SELECT r.*, p.sku, p.name AS product_name, p.unit_name, rp.name AS related_product_name
            FROM recommendations r
            LEFT JOIN products p ON p.id = r.product_id
            LEFT JOIN products rp ON rp.id = r.related_product_id
            WHERE r.status = 'pending'
            ORDER BY CASE r.priority WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END,
                     COALESCE(r.expected_impact, 0) DESC
            LIMIT 6
            """
        ).fetchall()
        top_recs_list = []
        for tr in top_recs:
            d = dict(tr)
            d["rationale"] = json.loads(d["rationale_json"])
            top_recs_list.append(d)

        # Unread notifications
        notifs = rows_to_dicts(
            conn.execute(
                "SELECT * FROM notifications ORDER BY is_read ASC, id DESC LIMIT 8"
            ).fetchall()
        )

        cold_start = get_cold_start_status(conn, params)

        return {
            "store_name": params.get("store_name", "Amanmart"),
            "store_tagline": params.get("store_tagline", "Halal Terjangkau"),
            "ref_date": ref_date.isoformat(),
            "period_days": days,
            "period_range": {"start": cur_start.isoformat(), "end": ref_date.isoformat()},
            "cold_start": cold_start,
            "kpis": {
                "revenue": {
                    "value": current["revenue"],
                    "previous": previous["revenue"],
                    "delta_pct": _pct_delta(current["revenue"], previous["revenue"]),
                },
                "receipts": {
                    "value": current["receipts"],
                    "previous": previous["receipts"],
                    "delta_pct": _pct_delta(current["receipts"], previous["receipts"]),
                },
                "abv": {
                    "value": current["abv"],
                    "previous": previous["abv"],
                    "delta_pct": _pct_delta(current["abv"], previous["abv"]),
                },
                "gross_margin_pct": {
                    "value": current["margin_pct"],
                    "previous": previous["margin_pct"],
                    "delta_pct": round(current["margin_pct"] - previous["margin_pct"], 2),
                    "target_pct": min_margin_target,
                    "is_below_target": current["margin_pct"] < min_margin_target,
                },
                "stockout_risk_rate": {
                    "value": stockout_risk_rate,
                    "zero_class_a": zero_a,
                    "total_class_a": total_a,
                },
                "dead_stock_value": {
                    "value": round(float(dead_row["dead_value"] or 0.0), 2),
                    "sku_count": int(dead_row["sku_count"] or 0),
                    "threshold_days": dead_days_thresh,
                },
            },
            "daily_trend": rows_to_dicts(trend_rows),
            "peak_hours": rows_to_dicts(peak_rows),
            "abc_xyz_matrix": rows_to_dicts(matrix_rows),
            "categories": [
                {
                    **dict(c),
                    "margin_pct": round((c["gross_profit"] / c["revenue"] * 100.0), 2) if c["revenue"] > 0 else 0.0,
                }
                for c in cat_rows
            ],
            "pending_by_type": {r["rec_type"]: r["count"] for r in rec_counts},
            "top_recommendations": top_recs_list,
            "notifications": notifs,
        }


# ==============================================================================
# 3. ETL Ingestion, Sync & Error Logs (FR-04, FR-05, FR-06)
# ==============================================================================

@app.post("/api/v1/etl/upload")
async def etl_upload(
    file: UploadFile = File(...),
    user: Dict[str, Any] = Depends(require_roles(["owner_admin", "purchasing_staff"])),
):
    content = await file.read()
    if not content:
        raise HTTPException(status_code=400, detail="File yang diunggah kosong.")
    filename = file.filename or "upload.csv"
    if not (filename.lower().endswith(".csv") or filename.lower().endswith(".xlsx")):
        raise HTTPException(status_code=400, detail="Format file harus CSV (.csv) atau Excel (.xlsx).")

    with db_session() as conn:
        result = ingest_pos_file(conn, filename, content, triggered_by=user["id"], source_type="csv_upload")
        log_audit(conn, user["id"], "etl_upload", {"file_name": filename, "status": result["status"], "rows_success": result["rows_success"]})
    return result


@app.post("/api/v1/etl/sync")
def etl_sync(
    user: Dict[str, Any] = Depends(require_roles(["owner_admin", "purchasing_staff"])),
):
    """Trigger scheduled POS API pull simulation & re-run full DSS analytics engine."""
    with db_session() as conn:
        started_at = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        analytics = run_full_analytics(conn)
        finished_at = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        summary = {
            "mode": "api_pull_and_recalculate",
            "daily_summary_rows": analytics["daily_summary_rows"],
            "new_recommendations": analytics["total_created"],
            "errors": [],
            "warnings": [],
        }
        cur = conn.execute(
            """
            INSERT INTO etl_sync_logs
                (source_type, file_name, triggered_by, rows_total, rows_success, rows_failed, status, error_summary, started_at, finished_at)
            VALUES ('api_pull', 'pos_api_incremental_sync', ?, ?, ?, 0, 'success', ?, ?, ?)
            """,
            (user["id"], analytics["daily_summary_rows"], analytics["daily_summary_rows"], json.dumps(summary), started_at, finished_at),
        )
        log_audit(conn, user["id"], "etl_sync", {"log_id": cur.lastrowid, "new_recs": analytics["total_created"]})
        return {"log_id": cur.lastrowid, "status": "success", "analytics": analytics}


@app.get("/api/v1/etl/logs")
def get_etl_logs(
    user: Dict[str, Any] = Depends(require_roles(["owner_admin", "purchasing_staff"])),
):
    with db_session() as conn:
        rows = conn.execute(
            """
            SELECT l.*, u.full_name AS triggered_by_name
            FROM etl_sync_logs l
            LEFT JOIN users u ON u.id = l.triggered_by
            ORDER BY l.id DESC
            LIMIT 50
            """
        ).fetchall()
        logs = []
        for r in rows:
            d = dict(r)
            try:
                d["error_summary"] = json.loads(d["error_summary"]) if d["error_summary"] else {}
            except Exception:
                d["error_summary"] = {}
            logs.append(d)
        return {"logs": logs}


@app.get("/api/v1/etl/logs/{log_id}/errors.csv")
def download_etl_errors_csv(
    log_id: int,
    user: Dict[str, Any] = Depends(require_roles(["owner_admin", "purchasing_staff"])),
):
    with db_session() as conn:
        row = conn.execute("SELECT file_name, error_summary FROM etl_sync_logs WHERE id = ?", (log_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Log ETL tidak ditemukan.")
        summary = json.loads(row["error_summary"]) if row["error_summary"] else {}
        errors = summary.get("errors", [])
        warnings = summary.get("warnings", [])

    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(["severity", "row_number", "receipt_no", "sku", "message"])
    for e in errors:
        writer.writerow(["ERROR", e.get("row", ""), e.get("receipt_no", ""), e.get("sku", ""), e.get("message", "")])
    for w in warnings:
        writer.writerow(["WARNING", w.get("row", ""), w.get("receipt_no", ""), w.get("sku", ""), w.get("message", "")])

    return StreamingResponse(
        iter([buf.getvalue()]),
        media_type="text/csv",
        headers={"Content-Disposition": f'attachment; filename="etl_error_report_{log_id}.csv"'},
    )


@app.get("/api/v1/etl/template.csv")
def download_pos_template(sample_with_errors: bool = Query(False)):
    today_str = date.today().isoformat()
    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(
        [
            "receipt_no",
            "transaction_datetime",
            "sku",
            "product_name",
            "qty",
            "unit_price",
            "discount_amount",
            "unit_cost",
            "line_total",
            "status",
        ]
    )
    writer.writerow([f"AM-TEST-{today_str}-001", f"{today_str} 09:15:20", "AM-SMB-001", "Beras Premium Pandan Wangi 5kg", 2, 74000, 0, 64500, 148000, "completed"])
    writer.writerow([f"AM-TEST-{today_str}-001", f"{today_str} 09:15:20", "AM-MNY-001", "Minyak Goreng Sawit Halal 2L", 1, 36500, 0, 31500, 36500, "completed"])
    writer.writerow([f"AM-TEST-{today_str}-002", f"{today_str} 17:42:10", "AM-MNM-001", "Susu UHT Full Cream Halal 1L", 3, 19000, 3000, 15200, 54000, "completed"])
    writer.writerow([f"AM-TEST-{today_str}-003", f"{today_str} 18:05:00", "AM-SNK-001", "Biskuit Marie Susu Keluarga 250g", 1, 13900, 0, 9800, 13900, "void"])
    if sample_with_errors:
        # Row with missing HPP (warning)
        writer.writerow([f"AM-TEST-{today_str}-004", f"{today_str} 18:20:00", "AM-MNM-004", "Teh Celup Melati Isi 50", 2, 13800, 0, "", 27600, "completed"])
        # Row with invalid date (error)
        writer.writerow([f"AM-TEST-{today_str}-005", "tanggal-rusak", "AM-SMB-002", "Gula Pasir Kristal Putih 1kg", 1, 17500, 0, 14800, 17500, "completed"])
        # Row with negative qty (error)
        writer.writerow([f"AM-TEST-{today_str}-006", f"{today_str} 19:00:00", "AM-MNM-003", "Kopi Bubuk Robusta Asli 200g", -2, 21500, 0, 16000, -43000, "completed"])

    fname = "contoh_pos_dengan_error.csv" if sample_with_errors else "template_pos_amanmart.csv"
    return StreamingResponse(
        iter([buf.getvalue()]),
        media_type="text/csv",
        headers={"Content-Disposition": f'attachment; filename="{fname}"'},
    )


# ==============================================================================
# 4. Recommendations & Decision Workflow (FR-08 to FR-13, FR-15)
# ==============================================================================

@app.get("/api/v1/recommendations")
def list_recommendations(
    rec_type: Optional[str] = Query(None),
    priority: Optional[str] = Query(None),
    status: Optional[str] = Query(None),
    search: Optional[str] = Query(None),
    morning_cap: bool = Query(False),
    user: Dict[str, Any] = Depends(get_current_user),
):
    with db_session() as conn:
        clauses = ["1=1"]
        vals: List[Any] = []
        if rec_type and rec_type != "all":
            clauses.append("r.rec_type = ?")
            vals.append(rec_type)
        if priority and priority != "all":
            clauses.append("r.priority = ?")
            vals.append(priority)
        if status and status != "all":
            clauses.append("r.status = ?")
            vals.append(status)
        if search:
            clauses.append("(LOWER(p.name) LIKE ? OR LOWER(p.sku) LIKE ? OR LOWER(COALESCE(s.name, '')) LIKE ?)")
            q = f"%{search.strip().lower()}%"
            vals.extend([q, q, q])

        rows = conn.execute(
            f"""
            SELECT
                r.*,
                p.sku,
                p.name AS product_name,
                p.unit_name,
                p.default_cost,
                p.default_price,
                p.abc_class,
                p.xyz_class,
                c.name AS category_name,
                s.name AS supplier_name,
                rp.sku AS related_sku,
                rp.name AS related_product_name,
                (SELECT dl.final_qty FROM decision_logs dl WHERE dl.recommendation_id = r.id ORDER BY dl.id DESC LIMIT 1) AS final_qty,
                (SELECT dl.reason FROM decision_logs dl WHERE dl.recommendation_id = r.id ORDER BY dl.id DESC LIMIT 1) AS last_reason,
                (SELECT u.full_name FROM decision_logs dl JOIN users u ON u.id = dl.decided_by WHERE dl.recommendation_id = r.id ORDER BY dl.id DESC LIMIT 1) AS decided_by_name,
                (SELECT dl.decided_at FROM decision_logs dl WHERE dl.recommendation_id = r.id ORDER BY dl.id DESC LIMIT 1) AS decided_at
            FROM recommendations r
            LEFT JOIN products p ON p.id = r.product_id
            LEFT JOIN categories c ON c.id = p.category_id
            LEFT JOIN suppliers s ON s.id = p.supplier_id
            LEFT JOIN products rp ON rp.id = r.related_product_id
            WHERE {' AND '.join(clauses)}
            ORDER BY
                CASE r.status WHEN 'pending' THEN 1 WHEN 'approved' THEN 2 WHEN 'modified' THEN 3 WHEN 'executed' THEN 4 ELSE 5 END,
                CASE r.priority WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END,
                COALESCE(r.expected_impact, 0) DESC,
                r.id DESC
            """,
            vals,
        ).fetchall()

        items = []
        per_cat_count: Dict[str, int] = {}
        for r in rows:
            d = dict(r)
            d["rationale"] = json.loads(d["rationale_json"])
            if morning_cap:
                cnt = per_cat_count.get(d["rec_type"], 0)
                if cnt >= 10:
                    continue
                per_cat_count[d["rec_type"]] = cnt + 1
            items.append(d)

        # Summary counts across all statuses
        summary_rows = conn.execute(
            "SELECT status, COUNT(*) AS c FROM recommendations GROUP BY status"
        ).fetchall()
        by_status = {r["status"]: r["c"] for r in summary_rows}

        return {"recommendations": items, "summary_by_status": by_status}


@app.get("/api/v1/recommendations/{rec_id}")
def get_recommendation_detail(rec_id: int, user: Dict[str, Any] = Depends(get_current_user)):
    with db_session() as conn:
        row = conn.execute(
            """
            SELECT r.*, p.sku, p.name AS product_name, p.unit_name, p.default_cost, p.default_price,
                   p.abc_class, p.xyz_class, p.moq,
                   s.name AS supplier_name, s.lead_time_days, s.min_order_days,
                   rp.sku AS related_sku, rp.name AS related_product_name
            FROM recommendations r
            LEFT JOIN products p ON p.id = r.product_id
            LEFT JOIN suppliers s ON s.id = p.supplier_id
            LEFT JOIN products rp ON rp.id = r.related_product_id
            WHERE r.id = ?
            """,
            (rec_id,),
        ).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Rekomendasi tidak ditemukan.")
        rec = dict(row)
        rec["rationale"] = json.loads(rec["rationale_json"])

        logs = rows_to_dicts(
            conn.execute(
                """
                SELECT dl.*, u.full_name AS decided_by_name, ro.name AS role_name
                FROM decision_logs dl
                JOIN users u ON u.id = dl.decided_by
                JOIN roles ro ON ro.id = u.role_id
                WHERE dl.recommendation_id = ?
                ORDER BY dl.id DESC
                """,
                (rec_id,),
            ).fetchall()
        )
        return {"recommendation": rec, "decision_logs": logs}


@app.patch("/api/v1/recommendations/{rec_id}/decide")
def decide_recommendation(
    rec_id: int,
    payload: RecommendationDecideRequest,
    user: Dict[str, Any] = Depends(require_roles(["owner_admin", "store_manager"])),
):
    reason = (payload.reason or "").strip()
    if payload.action in ("modified", "rejected") and len(reason) < 3:
        raise HTTPException(
            status_code=400,
            detail="Catatan alasan wajib diisi saat mengubah nilai atau menolak rekomendasi.",
        )

    with db_session() as conn:
        rec = conn.execute("SELECT * FROM recommendations WHERE id = ?", (rec_id,)).fetchone()
        if not rec:
            raise HTTPException(status_code=404, detail="Rekomendasi tidak ditemukan.")

        params = get_all_parameters(conn)
        cooldown_days = int(float(params.get("reject_cooldown_days", 7)))
        cooldown_until = None
        if payload.action == "rejected":
            cooldown_until = (get_reference_date(conn) + timedelta(days=cooldown_days)).isoformat()

        final_qty = payload.final_qty if payload.final_qty is not None else rec["recommended_qty"]
        if payload.action == "modified" and (final_qty is None or final_qty <= 0):
            raise HTTPException(status_code=400, detail="Kuantitas final harus lebih besar dari 0 untuk status Ubah Nilai.")

        conn.execute(
            "UPDATE recommendations SET status = ?, cooldown_until = ? WHERE id = ?",
            (payload.action, cooldown_until, rec_id),
        )
        conn.execute(
            """
            INSERT INTO decision_logs (recommendation_id, decided_by, action, final_qty, reason)
            VALUES (?, ?, ?, ?, ?)
            """,
            (rec_id, user["id"], payload.action, final_qty, reason or "Disetujui sesuai rekomendasi DSS."),
        )
        log_audit(
            conn,
            user["id"],
            "recommendation_decision",
            {"recommendation_id": rec_id, "action": payload.action, "final_qty": final_qty, "cooldown_until": cooldown_until},
        )
        return {
            "id": rec_id,
            "status": payload.action,
            "final_qty": final_qty,
            "cooldown_until": cooldown_until,
            "message": f"Keputusan '{payload.action}' berhasil disimpan ke audit trail.",
        }


@app.post("/api/v1/recommendations/{rec_id}/create-promo")
def convert_recommendation_to_promo(
    rec_id: int,
    user: Dict[str, Any] = Depends(require_roles(["owner_admin", "store_manager"])),
):
    """Turn an approved/pending bundling, near_expire, dead_stock, or hero_promo rec into a draft promo."""
    with db_session() as conn:
        rec = conn.execute(
            """
            SELECT r.*, p.name AS product_name, p.default_price, p.default_cost,
                   rp.name AS related_name, rp.default_price AS related_price
            FROM recommendations r
            LEFT JOIN products p ON p.id = r.product_id
            LEFT JOIN products rp ON rp.id = r.related_product_id
            WHERE r.id = ?
            """,
            (rec_id,),
        ).fetchone()
        if not rec:
            raise HTTPException(status_code=404, detail="Rekomendasi tidak ditemukan.")

        rationale = json.loads(rec["rationale_json"])
        today = get_reference_date(conn)
        start_d = today.isoformat()
        end_d = (today + timedelta(days=14)).isoformat()

        if rec["rec_type"] == "bundling":
            promo_type = "bundle"
            disc = float(rationale.get("suggested_discount_pct", 8.0))
            name = f"Bundling {rec['product_name']} + {rec['related_name'] or ''}".strip()[:150]
            target_m = float(rationale.get("projected_bundle_margin_pct", 15.0))
        elif rec["rec_type"] in ("near_expire", "dead_stock", "delist_review"):
            promo_type = "clearance"
            disc = float(rationale.get("suggested_discount_pct", 25.0))
            name = f"Clearance {rec['product_name']}"[:150]
            target_m = 5.0
        else:
            promo_type = "discount"
            disc = 10.0
            name = f"Promo Hero {rec['product_name']}"[:150]
            target_m = 14.0

        cur = conn.execute(
            """
            INSERT INTO promos (name, promo_type, start_date, end_date, status, target_margin_pct, created_by)
            VALUES (?, ?, ?, ?, 'draft', ?, ?)
            """,
            (name, promo_type, start_d, end_d, target_m, user["id"]),
        )
        promo_id = cur.lastrowid

        p1_price = round(float(rec["default_price"]) * (1 - disc / 100.0) / 100) * 100
        conn.execute(
            "INSERT INTO promo_items (promo_id, product_id, promo_price, discount_pct) VALUES (?, ?, ?, ?)",
            (promo_id, rec["product_id"], max(100.0, p1_price), disc),
        )
        if rec["related_product_id"] and rec["related_price"]:
            p2_price = round(float(rec["related_price"]) * (1 - disc / 100.0) / 100) * 100
            conn.execute(
                "INSERT INTO promo_items (promo_id, product_id, promo_price, discount_pct) VALUES (?, ?, ?, ?)",
                (promo_id, rec["related_product_id"], max(100.0, p2_price), disc),
            )

        conn.execute("UPDATE recommendations SET status = 'executed' WHERE id = ?", (rec_id,))
        conn.execute(
            """
            INSERT INTO decision_logs (recommendation_id, decided_by, action, final_qty, reason)
            VALUES (?, ?, 'executed', ?, ?)
            """,
            (rec_id, user["id"], rec["recommended_qty"], f"Dikonversi menjadi draf eksperimen promo #{promo_id} ({name})."),
        )
        return {"promo_id": promo_id, "name": name, "message": "Draf eksperimen promo berhasil dibuat dari rekomendasi."}


# ==============================================================================
# 5. Promo Experiments & Uplift Evaluation (FR-11, UC-08)
# ==============================================================================

@app.get("/api/v1/promos")
def list_promos(user: Dict[str, Any] = Depends(get_current_user)):
    with db_session() as conn:
        rows = conn.execute(
            """
            SELECT p.*, u.full_name AS created_by_name
            FROM promos p
            LEFT JOIN users u ON u.id = p.created_by
            ORDER BY p.id DESC
            """
        ).fetchall()
        results = []
        for r in rows:
            ev = evaluate_promo(conn, r["id"])
            results.append(
                {
                    **dict(r),
                    "created_by_name": r["created_by_name"],
                    "item_count": len(ev["items"]) if ev else 0,
                    "uplift_pct": ev["uplift_pct"] if ev else 0.0,
                    "profit_delta": ev["profit_delta"] if ev else 0.0,
                    "promo_margin_pct": ev["promo_margin_pct"] if ev else 0.0,
                    "verdict": ev["verdict"] if ev else "Belum Ada Data",
                    "verdict_code": ev["verdict_code"] if ev else "pending",
                    "items": ev["items"] if ev else [],
                }
            )
        return {"promos": results}


@app.post("/api/v1/promos")
def create_promo(
    payload: PromoCreateRequest,
    user: Dict[str, Any] = Depends(require_roles(["owner_admin", "store_manager"])),
):
    if payload.end_date < payload.start_date:
        raise HTTPException(status_code=400, detail="Tanggal akhir promo tidak boleh sebelum tanggal mulai.")
    with db_session() as conn:
        cur = conn.execute(
            """
            INSERT INTO promos (name, promo_type, start_date, end_date, status, target_margin_pct, created_by)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            (
                payload.name.strip(),
                payload.promo_type,
                payload.start_date,
                payload.end_date,
                payload.status,
                payload.target_margin_pct,
                user["id"],
            ),
        )
        promo_id = cur.lastrowid
        for item in payload.items:
            conn.execute(
                """
                INSERT OR REPLACE INTO promo_items (promo_id, product_id, promo_price, discount_pct)
                VALUES (?, ?, ?, ?)
                """,
                (promo_id, item.product_id, item.promo_price, item.discount_pct),
            )
        log_audit(conn, user["id"], "promo_create", {"promo_id": promo_id, "name": payload.name})
        return {"id": promo_id, "message": "Eksperimen promo berhasil dibuat."}


@app.patch("/api/v1/promos/{promo_id}/status")
def update_promo_status(
    promo_id: int,
    payload: PromoStatusUpdate,
    user: Dict[str, Any] = Depends(require_roles(["owner_admin", "store_manager"])),
):
    with db_session() as conn:
        exists = conn.execute("SELECT id FROM promos WHERE id = ?", (promo_id,)).fetchone()
        if not exists:
            raise HTTPException(status_code=404, detail="Promo tidak ditemukan.")
        conn.execute("UPDATE promos SET status = ? WHERE id = ?", (payload.status, promo_id))
        log_audit(conn, user["id"], "promo_status", {"promo_id": promo_id, "status": payload.status})
        return {"id": promo_id, "status": payload.status}


@app.get("/api/v1/promos/{promo_id}/evaluation")
def get_promo_evaluation(promo_id: int, user: Dict[str, Any] = Depends(get_current_user)):
    with db_session() as conn:
        ev = evaluate_promo(conn, promo_id)
        if not ev:
            raise HTTPException(status_code=404, detail="Promo tidak ditemukan.")
        return ev


# ==============================================================================
# 6. Master Products, Inventory Batch & Suppliers (FR-07, UC-06)
# ==============================================================================

@app.get("/api/v1/products")
def list_products(
    search: Optional[str] = Query(None),
    category_id: Optional[int] = Query(None),
    abc_class: Optional[str] = Query(None),
    user: Dict[str, Any] = Depends(get_current_user),
):
    with db_session() as conn:
        latest_snap = conn.execute("SELECT MAX(snapshot_date) AS d FROM inventory_snapshots").fetchone()["d"]
        ref_date = get_reference_date(conn)
        start_30 = (ref_date - timedelta(days=29)).isoformat()

        clauses = ["1=1"]
        vals: List[Any] = [latest_snap, start_30, ref_date.isoformat()]
        if search:
            clauses.append("(LOWER(p.name) LIKE ? OR LOWER(p.sku) LIKE ? OR LOWER(COALESCE(p.barcode, '')) LIKE ?)")
            q = f"%{search.strip().lower()}%"
            vals.extend([q, q, q])
        if category_id:
            clauses.append("p.category_id = ?")
            vals.append(category_id)
        if abc_class and abc_class in ("A", "B", "C"):
            clauses.append("p.abc_class = ?")
            vals.append(abc_class)

        rows = conn.execute(
            f"""
            SELECT
                p.*,
                c.name AS category_name,
                c.target_margin_pct,
                s.name AS supplier_name,
                s.lead_time_days,
                s.min_order_days,
                COALESCE(inv.stock_on_hand, 0) AS stock_on_hand,
                inv.nearest_expiry_date,
                COALESCE(inv.days_since_last_sale, 0) AS days_since_last_sale,
                ROUND(COALESCE(sales30.qty_30d, 0) / 30.0, 2) AS ads_30d,
                ROUND(COALESCE(sales30.rev_30d, 0), 2) AS revenue_30d
            FROM products p
            LEFT JOIN categories c ON c.id = p.category_id
            LEFT JOIN suppliers s ON s.id = p.supplier_id
            LEFT JOIN inventory_snapshots inv ON inv.product_id = p.id AND inv.snapshot_date = ?
            LEFT JOIN (
                SELECT product_id, SUM(qty_sold) AS qty_30d, SUM(revenue_net) AS rev_30d
                FROM daily_sales_summary
                WHERE sale_date >= ? AND sale_date <= ?
                GROUP BY product_id
            ) sales30 ON sales30.product_id = p.id
            WHERE {' AND '.join(clauses)}
            ORDER BY COALESCE(sales30.rev_30d, 0) DESC, p.sku ASC
            """,
            vals,
        ).fetchall()

        items = []
        for r in rows:
            d = dict(r)
            d["margin_pct"] = (
                round(((d["default_price"] - d["default_cost"]) / d["default_price"]) * 100.0, 2)
                if d["default_price"] > 0
                else 0.0
            )
            items.append(d)
        return {"products": items, "snapshot_date": latest_snap}


@app.post("/api/v1/products")
def create_product(
    payload: ProductUpsertRequest,
    user: Dict[str, Any] = Depends(require_roles(["owner_admin", "purchasing_staff"])),
):
    with db_session() as conn:
        try:
            cur = conn.execute(
                """
                INSERT INTO products
                    (sku, barcode, name, category_id, supplier_id, unit_name, default_cost, default_price, moq, is_perishable, is_active)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    payload.sku.strip().upper(),
                    payload.barcode,
                    payload.name.strip(),
                    payload.category_id,
                    payload.supplier_id,
                    payload.unit_name,
                    payload.default_cost,
                    payload.default_price,
                    payload.moq,
                    1 if payload.is_perishable else 0,
                    1 if payload.is_active else 0,
                ),
            )
            pid = cur.lastrowid
            snap_date = get_reference_date(conn).isoformat()
            conn.execute(
                "INSERT OR IGNORE INTO inventory_snapshots (snapshot_date, product_id, stock_on_hand, days_since_last_sale) VALUES (?, ?, 0, 0)",
                (snap_date, pid),
            )
            log_audit(conn, user["id"], "product_create", {"product_id": pid, "sku": payload.sku})
            return {"id": pid, "message": "Produk baru berhasil ditambahkan."}
        except Exception as exc:
            raise HTTPException(status_code=400, detail=f"Gagal menyimpan produk: {exc}") from exc


@app.put("/api/v1/products/{product_id}")
def update_product(
    product_id: int,
    payload: ProductUpsertRequest,
    user: Dict[str, Any] = Depends(require_roles(["owner_admin", "purchasing_staff", "store_manager"])),
):
    with db_session() as conn:
        exists = conn.execute("SELECT id FROM products WHERE id = ?", (product_id,)).fetchone()
        if not exists:
            raise HTTPException(status_code=404, detail="Produk tidak ditemukan.")
        conn.execute(
            """
            UPDATE products
            SET sku = ?, barcode = ?, name = ?, category_id = ?, supplier_id = ?,
                unit_name = ?, default_cost = ?, default_price = ?, moq = ?,
                is_perishable = ?, is_active = ?, updated_at = datetime('now')
            WHERE id = ?
            """,
            (
                payload.sku.strip().upper(),
                payload.barcode,
                payload.name.strip(),
                payload.category_id,
                payload.supplier_id,
                payload.unit_name,
                payload.default_cost,
                payload.default_price,
                payload.moq,
                1 if payload.is_perishable else 0,
                1 if payload.is_active else 0,
                product_id,
            ),
        )
        log_audit(conn, user["id"], "product_update", {"product_id": product_id, "sku": payload.sku})
        return {"id": product_id, "message": "Data produk berhasil diperbarui."}


@app.patch("/api/v1/products/{product_id}/inventory")
def update_product_inventory(
    product_id: int,
    payload: InventoryUpdateRequest,
    user: Dict[str, Any] = Depends(require_roles(["owner_admin", "purchasing_staff", "store_manager"])),
):
    """Update stock_on_hand and batch nearest_expiry_date (FR-07) and refresh recommendations."""
    with db_session() as conn:
        exists = conn.execute("SELECT id, sku FROM products WHERE id = ?", (product_id,)).fetchone()
        if not exists:
            raise HTTPException(status_code=404, detail="Produk tidak ditemukan.")
        latest_snap = conn.execute("SELECT MAX(snapshot_date) AS d FROM inventory_snapshots").fetchone()["d"]
        snap_date = latest_snap or get_reference_date(conn).isoformat()

        cur_inv = conn.execute(
            "SELECT id, days_since_last_sale FROM inventory_snapshots WHERE snapshot_date = ? AND product_id = ?",
            (snap_date, product_id),
        ).fetchone()
        days_idle = (
            payload.days_since_last_sale
            if payload.days_since_last_sale is not None
            else (cur_inv["days_since_last_sale"] if cur_inv else 0)
        )
        exp_val = payload.nearest_expiry_date.strip() if payload.nearest_expiry_date else None

        if cur_inv:
            conn.execute(
                """
                UPDATE inventory_snapshots
                SET stock_on_hand = ?, nearest_expiry_date = ?, days_since_last_sale = ?
                WHERE id = ?
                """,
                (payload.stock_on_hand, exp_val, days_idle, cur_inv["id"]),
            )
        else:
            conn.execute(
                """
                INSERT INTO inventory_snapshots (snapshot_date, product_id, stock_on_hand, nearest_expiry_date, days_since_last_sale)
                VALUES (?, ?, ?, ?, ?)
                """,
                (snap_date, product_id, payload.stock_on_hand, exp_val, days_idle),
            )
        run_full_analytics(conn)
        log_audit(conn, user["id"], "inventory_update", {"sku": exists["sku"], "stock_on_hand": payload.stock_on_hand, "nearest_expiry_date": exp_val})
        return {"message": "Stok dan tanggal kedaluwarsa diperbarui, mesin rekomendasi telah dihitung ulang."}


@app.get("/api/v1/suppliers")
def list_suppliers(user: Dict[str, Any] = Depends(get_current_user)):
    with db_session() as conn:
        rows = conn.execute(
            """
            SELECT s.*, COUNT(p.id) AS product_count
            FROM suppliers s
            LEFT JOIN products p ON p.supplier_id = s.id AND p.is_active = 1
            GROUP BY s.id
            ORDER BY s.code ASC
            """
        ).fetchall()
        return {"suppliers": rows_to_dicts(rows)}


@app.post("/api/v1/suppliers")
def create_supplier(
    payload: SupplierUpsertRequest,
    user: Dict[str, Any] = Depends(require_roles(["owner_admin", "purchasing_staff"])),
):
    with db_session() as conn:
        try:
            cur = conn.execute(
                """
                INSERT INTO suppliers (code, name, contact_phone, lead_time_days, min_order_days)
                VALUES (?, ?, ?, ?, ?)
                """,
                (payload.code.strip().upper(), payload.name.strip(), payload.contact_phone, payload.lead_time_days, payload.min_order_days),
            )
            log_audit(conn, user["id"], "supplier_create", {"code": payload.code, "name": payload.name})
            return {"id": cur.lastrowid, "message": "Supplier berhasil ditambahkan."}
        except Exception as exc:
            raise HTTPException(status_code=400, detail=f"Gagal menambah supplier: {exc}") from exc


@app.put("/api/v1/suppliers/{supplier_id}")
def update_supplier(
    supplier_id: int,
    payload: SupplierUpsertRequest,
    user: Dict[str, Any] = Depends(require_roles(["owner_admin", "purchasing_staff"])),
):
    with db_session() as conn:
        exists = conn.execute("SELECT id FROM suppliers WHERE id = ?", (supplier_id,)).fetchone()
        if not exists:
            raise HTTPException(status_code=404, detail="Supplier tidak ditemukan.")
        conn.execute(
            """
            UPDATE suppliers
            SET code = ?, name = ?, contact_phone = ?, lead_time_days = ?, min_order_days = ?
            WHERE id = ?
            """,
            (payload.code.strip().upper(), payload.name.strip(), payload.contact_phone, payload.lead_time_days, payload.min_order_days, supplier_id),
        )
        run_full_analytics(conn)
        log_audit(conn, user["id"], "supplier_update", {"supplier_id": supplier_id, "lead_time_days": payload.lead_time_days})
        return {"id": supplier_id, "message": "Data supplier diperbarui & ROP telah dihitung ulang."}


@app.get("/api/v1/categories")
def list_categories(user: Dict[str, Any] = Depends(get_current_user)):
    with db_session() as conn:
        rows = conn.execute(
            """
            SELECT c.*, COUNT(p.id) AS product_count
            FROM categories c
            LEFT JOIN products p ON p.category_id = c.id AND p.is_active = 1
            GROUP BY c.id
            ORDER BY c.name ASC
            """
        ).fetchall()
        return {"categories": rows_to_dicts(rows)}


@app.put("/api/v1/categories/{category_id}")
def update_category(
    category_id: int,
    payload: CategoryUpdateRequest,
    user: Dict[str, Any] = Depends(require_roles(["owner_admin", "store_manager"])),
):
    with db_session() as conn:
        conn.execute(
            "UPDATE categories SET name = ?, target_margin_pct = ? WHERE id = ?",
            (payload.name.strip(), payload.target_margin_pct, category_id),
        )
        log_audit(conn, user["id"], "category_update", {"category_id": category_id, "target_margin_pct": payload.target_margin_pct})
        return {"id": category_id, "message": "Target margin kategori diperbarui."}


# ==============================================================================
# 7. Exports: Restock PO Draft & Promo Summary (CSV / Printable PDF) (FR-16)
# ==============================================================================

def _fetch_restock_draft(conn, include_pending: bool = False) -> List[Dict[str, Any]]:
    statuses = ("approved", "modified", "pending") if include_pending else ("approved", "modified")
    placeholders = ",".join("?" for _ in statuses)
    rows = conn.execute(
        f"""
        SELECT
            r.id AS recommendation_id,
            r.rec_date,
            r.priority,
            r.status,
            r.recommended_qty,
            COALESCE(
                (SELECT dl.final_qty FROM decision_logs dl WHERE dl.recommendation_id = r.id ORDER BY dl.id DESC LIMIT 1),
                r.recommended_qty
            ) AS order_qty,
            (SELECT dl.reason FROM decision_logs dl WHERE dl.recommendation_id = r.id ORDER BY dl.id DESC LIMIT 1) AS decision_note,
            (SELECT u.full_name FROM decision_logs dl JOIN users u ON u.id = dl.decided_by WHERE dl.recommendation_id = r.id ORDER BY dl.id DESC LIMIT 1) AS approved_by,
            p.sku,
            p.name AS product_name,
            p.unit_name,
            p.default_cost,
            p.moq,
            p.abc_class,
            s.id AS supplier_id,
            COALESCE(s.code, 'NON-SUP') AS supplier_code,
            COALESCE(s.name, 'Supplier Belum Ditentukan') AS supplier_name,
            COALESCE(s.contact_phone, '-') AS supplier_phone,
            COALESCE(s.lead_time_days, 3) AS lead_time_days
        FROM recommendations r
        JOIN products p ON p.id = r.product_id
        LEFT JOIN suppliers s ON s.id = p.supplier_id
        WHERE r.rec_type = 'restock' AND r.status IN ({placeholders})
        ORDER BY supplier_name ASC, CASE r.priority WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END, p.sku ASC
        """,
        statuses,
    ).fetchall()
    items = []
    for r in rows:
        d = dict(r)
        d["est_line_cost"] = round(float(d["order_qty"] or 0) * float(d["default_cost"] or 0), 2)
        items.append(d)
    return items


@app.get("/api/v1/exports/restock")
def export_restock(
    format: str = Query("json", pattern="^(json|csv|pdf)$"),
    include_pending: bool = Query(False),
    user: Dict[str, Any] = Depends(get_current_user),
):
    with db_session() as conn:
        items = _fetch_restock_draft(conn, include_pending=include_pending)
        params = get_all_parameters(conn)
        store_name = params.get("store_name", "Amanmart")

    if format == "json":
        grouped: Dict[str, Dict[str, Any]] = {}
        for item in items:
            key = item["supplier_code"]
            if key not in grouped:
                grouped[key] = {
                    "supplier_code": item["supplier_code"],
                    "supplier_name": item["supplier_name"],
                    "supplier_phone": item["supplier_phone"],
                    "lead_time_days": item["lead_time_days"],
                    "total_cost": 0.0,
                    "items": [],
                }
            grouped[key]["items"].append(item)
            grouped[key]["total_cost"] = round(grouped[key]["total_cost"] + item["est_line_cost"], 2)
        return {
            "store_name": store_name,
            "generated_at": datetime.now().strftime("%Y-%m-%d %H:%M"),
            "suppliers": list(grouped.values()),
            "grand_total_cost": round(sum(i["est_line_cost"] for i in items), 2),
            "total_skus": len(items),
        }

    if format == "csv":
        buf = io.StringIO()
        writer = csv.writer(buf)
        writer.writerow(
            [
                "Supplier Code",
                "Supplier Name",
                "Phone",
                "Lead Time (Hari)",
                "SKU",
                "Nama Produk",
                "Kelas ABC",
                "Satuan",
                "Status",
                "Qty Order",
                "MOQ",
                "HPP Satuan (Rp)",
                "Estimasi Total PO (Rp)",
                "Disetujui Oleh",
                "Catatan",
            ]
        )
        for i in items:
            writer.writerow(
                [
                    i["supplier_code"],
                    i["supplier_name"],
                    i["supplier_phone"],
                    i["lead_time_days"],
                    i["sku"],
                    i["product_name"],
                    i["abc_class"] or "-",
                    i["unit_name"],
                    i["status"],
                    i["order_qty"],
                    i["moq"],
                    i["default_cost"],
                    i["est_line_cost"],
                    i["approved_by"] or "-",
                    i["decision_note"] or "-",
                ]
            )
        fname = f"draf_po_restock_{store_name.lower()}_{date.today().isoformat()}.csv"
        return StreamingResponse(
            iter([buf.getvalue()]),
            media_type="text/csv",
            headers={"Content-Disposition": f'attachment; filename="{fname}"'},
        )

    # Printable HTML/PDF document
    rows_html = ""
    grand_total = sum(i["est_line_cost"] for i in items)
    for i in items:
        rows_html += f"""
        <tr>
            <td><strong>{i['supplier_name']}</strong><br><small>{i['supplier_phone']}</small></td>
            <td><code>{i['sku']}</code></td>
            <td>{i['product_name']}</td>
            <td style="text-align:center">{i['status'].upper()}</td>
            <td style="text-align:right"><strong>{int(i['order_qty'])}</strong> {i['unit_name']}</td>
            <td style="text-align:right">Rp {i['default_cost']:,.0f}</td>
            <td style="text-align:right"><strong>Rp {i['est_line_cost']:,.0f}</strong></td>
        </tr>
        """
    if not rows_html:
        rows_html = '<tr><td colspan="7" style="text-align:center;padding:24px;color:#666;">Belum ada item restock yang disetujui untuk dicetak.</td></tr>'

    html = f"""<!DOCTYPE html>
<html lang="id">
<head>
<meta charset="UTF-8">
<title>Draf Purchase Order Restock — {store_name}</title>
<style>
  body {{ font-family: 'Segoe UI', system-ui, sans-serif; color: #1b241e; margin: 32px; }}
  .header {{ display:flex; justify-content:space-between; align-items:center; border-bottom:2px solid #007A33; padding-bottom:14px; margin-bottom:20px; }}
  .header img {{ height: 48px; }}
  table {{ width:100%; border-collapse:collapse; font-size:13px; }}
  th, td {{ border:1px solid #d7e2d9; padding:8px 10px; }}
  th {{ background:#eef7f0; color:#005a25; text-align:left; }}
  .summary {{ margin-top:18px; text-align:right; font-size:15px; }}
  .print-btn {{ background:#007A33; color:#fff; border:none; padding:8px 16px; border-radius:6px; cursor:pointer; font-weight:600; }}
  @media print {{ .no-print {{ display:none; }} body {{ margin: 12px; }} }}
</style>
</head>
<body>
  <div class="header">
    <div>
      <img src="/assets/logo-amanmart.png" alt="{store_name}">
      <div style="font-size:12px;color:#55635a;margin-top:4px;">Decision Support System — Draf Purchase Order Restock per Supplier</div>
    </div>
    <div style="text-align:right;font-size:12px;">
      <div><strong>Tanggal Cetak:</strong> {datetime.now().strftime('%d %B %Y %H:%M')}</div>
      <div><strong>Dicetak oleh:</strong> {user['full_name']} ({user['role_name']})</div>
      <button class="print-btn no-print" style="margin-top:8px" onclick="window.print()">Cetak / Simpan PDF</button>
    </div>
  </div>
  <table>
    <thead>
      <tr>
        <th>Supplier</th><th>SKU</th><th>Nama Produk</th><th>Status</th><th>Qty Order</th><th>HPP Satuan</th><th>Estimasi Total</th>
      </tr>
    </thead>
    <tbody>{rows_html}</tbody>
  </table>
  <div class="summary">
    Total SKU: <strong>{len(items)}</strong> &nbsp;|&nbsp; Grand Total Estimasi PO: <strong style="color:#007A33;">Rp {grand_total:,.0f}</strong>
  </div>
</body>
</html>"""
    return HTMLResponse(content=html)


@app.get("/api/v1/exports/promos")
def export_promos(
    format: str = Query("csv", pattern="^(csv|pdf)$"),
    user: Dict[str, Any] = Depends(get_current_user),
):
    with db_session() as conn:
        rows = conn.execute("SELECT id FROM promos ORDER BY id DESC").fetchall()
        evals = [evaluate_promo(conn, r["id"]) for r in rows]
        evals = [e for e in evals if e]
        store_name = get_all_parameters(conn).get("store_name", "Amanmart")

    if format == "csv":
        buf = io.StringIO()
        writer = csv.writer(buf)
        writer.writerow(["Nama Promo", "Tipe", "Status", "Periode", "ADS Pra-Promo", "ADS Promo", "Uplift (%)", "Selisih Laba Kotor (Rp)", "Margin Promo (%)", "Hasil Evaluasi"])
        for e in evals:
            p = e["promo"]
            writer.writerow([
                p["name"], p["promo_type"], p["status"],
                f"{p['start_date']} s/d {p['end_date']}",
                e["pre_ads"], e["promo_ads"], e["uplift_pct"],
                e["profit_delta"], e["promo_margin_pct"], e["verdict"],
            ])
        return StreamingResponse(
            iter([buf.getvalue()]),
            media_type="text/csv",
            headers={"Content-Disposition": f'attachment; filename="ringkasan_promo_{store_name.lower()}.csv"'},
        )

    rows_html = ""
    for e in evals:
        p = e["promo"]
        rows_html += f"""
        <tr>
          <td><strong>{p['name']}</strong></td>
          <td>{p['promo_type']}</td>
          <td>{p['start_date']} s/d {p['end_date']}</td>
          <td style="text-align:right">{e['pre_ads']} → {e['promo_ads']}</td>
          <td style="text-align:right">{e['uplift_pct']:+.1f}%</td>
          <td style="text-align:right">Rp {e['profit_delta']:+,.0f}</td>
          <td><strong>{e['verdict']}</strong></td>
        </tr>
        """
    html = f"""<!DOCTYPE html><html lang="id"><head><meta charset="UTF-8"><title>Ringkasan Evaluasi Promo — {store_name}</title>
    <style>body{{font-family:system-ui,sans-serif;margin:32px;color:#1b241e;}} table{{width:100%;border-collapse:collapse;font-size:13px;}} th,td{{border:1px solid #d7e2d9;padding:8px 10px;}} th{{background:#eef7f0;color:#005a25;}} .no-print{{background:#007A33;color:#fff;border:none;padding:8px 16px;border-radius:6px;cursor:pointer;}} @media print{{.no-print{{display:none;}}}}</style>
    </head><body>
    <div style="display:flex;justify-content:space-between;align-items:center;border-bottom:2px solid #007A33;padding-bottom:12px;margin-bottom:20px;">
      <div><img src="/assets/logo-amanmart.png" style="height:44px"><div>Ringkasan Eksperimen & Evaluasi Uplift Promo</div></div>
      <button class="no-print" onclick="window.print()">Cetak / Simpan PDF</button>
    </div>
    <table><thead><tr><th>Nama Promo</th><th>Tipe</th><th>Periode</th><th>ADS (Pra → Promo)</th><th>Uplift</th><th>Selisih Laba</th><th>Hasil</th></tr></thead><tbody>{rows_html}</tbody></table>
    </body></html>"""
    return HTMLResponse(content=html)


# ==============================================================================
# 8. Notifications, Global Settings, Users & Audit Logs (FR-02, FR-03, FR-17)
# ==============================================================================

@app.get("/api/v1/notifications")
def get_notifications(user: Dict[str, Any] = Depends(get_current_user)):
    with db_session() as conn:
        rows = conn.execute(
            """
            SELECT * FROM notifications
            WHERE target_role IN ('all', ?) OR ? = 'owner_admin'
            ORDER BY is_read ASC, id DESC
            LIMIT 25
            """,
            (user["role_code"], user["role_code"]),
        ).fetchall()
        items = rows_to_dicts(rows)
        unread = sum(1 for n in items if not n["is_read"])
        return {"notifications": items, "unread_count": unread}


@app.patch("/api/v1/notifications/{notif_id}/read")
def mark_notification_read(notif_id: int, user: Dict[str, Any] = Depends(get_current_user)):
    with db_session() as conn:
        conn.execute("UPDATE notifications SET is_read = 1 WHERE id = ?", (notif_id,))
        return {"ok": True}


@app.get("/api/v1/settings/parameters")
def get_parameters(user: Dict[str, Any] = Depends(require_roles(["owner_admin"]))):
    with db_session() as conn:
        rows = conn.execute(
            """
            SELECT sp.param_key, sp.param_value, sp.description, sp.updated_at, u.full_name AS updated_by_name
            FROM system_parameters sp
            LEFT JOIN users u ON u.id = sp.updated_by
            ORDER BY sp.param_key ASC
            """
        ).fetchall()
        out = []
        for r in rows:
            d = dict(r)
            try:
                d["value"] = json.loads(d["param_value"])
            except Exception:
                d["value"] = d["param_value"]
            out.append(d)
        return {"parameters": out}


@app.put("/api/v1/settings/parameters")
def update_parameters(
    payload: ParametersUpdateRequest,
    user: Dict[str, Any] = Depends(require_roles(["owner_admin"])),
):
    with db_session() as conn:
        for k, v in payload.parameters.items():
            conn.execute(
                """
                INSERT INTO system_parameters (param_key, param_value, updated_by, updated_at)
                VALUES (?, ?, ?, datetime('now'))
                ON CONFLICT(param_key) DO UPDATE SET
                    param_value = excluded.param_value,
                    updated_by = excluded.updated_by,
                    updated_at = datetime('now')
                """,
                (k, json.dumps(v, ensure_ascii=False), user["id"]),
            )
        log_audit(conn, user["id"], "parameters_update", payload.parameters)
        analytics = run_full_analytics(conn) if payload.recalculate else None
        return {"message": "Parameter global berhasil disimpan.", "analytics": analytics}


@app.get("/api/v1/users")
def list_users(user: Dict[str, Any] = Depends(require_roles(["owner_admin"]))):
    with db_session() as conn:
        rows = conn.execute(
            """
            SELECT u.id, u.full_name, u.email, u.is_active, u.created_at,
                   r.code AS role_code, r.name AS role_name
            FROM users u
            JOIN roles r ON r.id = u.role_id
            ORDER BY u.created_at ASC
            """
        ).fetchall()
        roles = rows_to_dicts(conn.execute("SELECT id, code, name FROM roles ORDER BY id").fetchall())
        return {"users": rows_to_dicts(rows), "roles": roles}


@app.post("/api/v1/users")
def create_user(
    payload: UserCreateRequest,
    user: Dict[str, Any] = Depends(require_roles(["owner_admin"])),
):
    with db_session() as conn:
        role_row = conn.execute("SELECT id FROM roles WHERE code = ?", (payload.role_code,)).fetchone()
        if not role_row:
            raise HTTPException(status_code=400, detail="Peran tidak valid.")
        uid = str(uuid.uuid4())
        try:
            conn.execute(
                """
                INSERT INTO users (id, role_id, full_name, email, password_hash, is_active)
                VALUES (?, ?, ?, ?, ?, 1)
                """,
                (uid, role_row["id"], payload.full_name.strip(), payload.email.strip().lower(), hash_password(payload.password)),
            )
        except Exception as exc:
            raise HTTPException(status_code=400, detail="Email sudah terdaftar.") from exc
        log_audit(conn, user["id"], "user_create", {"new_user_email": payload.email, "role": payload.role_code})
        return {"id": uid, "message": "Pengguna baru berhasil ditambahkan."}


@app.put("/api/v1/users/{target_user_id}")
def update_user(
    target_user_id: str,
    payload: UserUpdateRequest,
    user: Dict[str, Any] = Depends(require_roles(["owner_admin"])),
):
    with db_session() as conn:
        existing = conn.execute("SELECT id, email FROM users WHERE id = ?", (target_user_id,)).fetchone()
        if not existing:
            raise HTTPException(status_code=404, detail="Pengguna tidak ditemukan.")
        if target_user_id == user["id"] and payload.is_active is False:
            raise HTTPException(status_code=400, detail="Anda tidak dapat menonaktifkan akun Anda sendiri.")

        if payload.full_name:
            conn.execute("UPDATE users SET full_name = ? WHERE id = ?", (payload.full_name.strip(), target_user_id))
        if payload.role_code:
            role_row = conn.execute("SELECT id FROM roles WHERE code = ?", (payload.role_code,)).fetchone()
            if role_row:
                conn.execute("UPDATE users SET role_id = ? WHERE id = ?", (role_row["id"], target_user_id))
        if payload.is_active is not None:
            conn.execute("UPDATE users SET is_active = ? WHERE id = ?", (1 if payload.is_active else 0, target_user_id))
        if payload.password:
            conn.execute("UPDATE users SET password_hash = ? WHERE id = ?", (hash_password(payload.password), target_user_id))

        log_audit(
            conn,
            user["id"],
            "user_update",
            {"target_user": existing["email"], "role": payload.role_code, "is_active": payload.is_active},
        )
        return {"message": "Data pengguna berhasil diperbarui."}


@app.get("/api/v1/audit-logs")
def get_audit_logs(user: Dict[str, Any] = Depends(require_roles(["owner_admin"]))):
    with db_session() as conn:
        rows = conn.execute(
            """
            SELECT a.*, u.full_name, u.email
            FROM audit_logs a
            LEFT JOIN users u ON u.id = a.user_id
            ORDER BY a.id DESC
            LIMIT 80
            """
        ).fetchall()
        logs = []
        for r in rows:
            d = dict(r)
            try:
                d["detail"] = json.loads(d["detail"]) if d["detail"] else {}
            except Exception:
                d["detail"] = {}
            logs.append(d)
        return {"audit_logs": logs}


# ==============================================================================
# Static Frontend Serving
# ==============================================================================

if (FRONTEND_DIR / "assets").exists():
    app.mount("/assets", StaticFiles(directory=str(FRONTEND_DIR / "assets")), name="assets")
if (FRONTEND_DIR / "css").exists():
    app.mount("/css", StaticFiles(directory=str(FRONTEND_DIR / "css")), name="css")
if (FRONTEND_DIR / "js").exists():
    app.mount("/js", StaticFiles(directory=str(FRONTEND_DIR / "js")), name="js")


@app.get("/", include_in_schema=False)
def serve_index():
    return FileResponse(str(FRONTEND_DIR / "index.html"))
