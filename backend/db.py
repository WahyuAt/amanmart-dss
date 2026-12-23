"""
Database layer for Amanmart DSS Retail MVP (SQLite runtime with full ERD parity).
"""
import json
import os
import sqlite3
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Dict, List, Optional

BASE_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = BASE_DIR / "data"
DATA_DIR.mkdir(parents=True, exist_ok=True)
DB_PATH = Path(os.environ.get("AMANMART_DB_PATH", str(DATA_DIR / "amanmart_dss.db")))


def get_connection() -> sqlite3.Connection:
    conn = sqlite3.connect(str(DB_PATH), check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON;")
    conn.execute("PRAGMA journal_mode = WAL;")
    return conn


@contextmanager
def db_session():
    conn = get_connection()
    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def rows_to_dicts(rows: List[sqlite3.Row]) -> List[Dict[str, Any]]:
    return [dict(r) for r in rows]


def init_db() -> None:
    """Create all 16 tables and performance indexes matching the ERD specification."""
    with db_session() as conn:
        conn.executescript(
            """
            -- 1. Roles & Users
            CREATE TABLE IF NOT EXISTS roles (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                code TEXT UNIQUE NOT NULL,
                name TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS users (
                id TEXT PRIMARY KEY,
                role_id INTEGER NOT NULL REFERENCES roles(id),
                full_name TEXT NOT NULL,
                email TEXT UNIQUE NOT NULL,
                password_hash TEXT NOT NULL,
                is_active INTEGER NOT NULL DEFAULT 1,
                created_at TEXT NOT NULL DEFAULT (datetime('now'))
            );

            -- 2. Global System Parameters
            CREATE TABLE IF NOT EXISTS system_parameters (
                param_key TEXT PRIMARY KEY,
                param_value TEXT NOT NULL,
                description TEXT,
                updated_by TEXT REFERENCES users(id),
                updated_at TEXT NOT NULL DEFAULT (datetime('now'))
            );

            -- 3. Master Data Retail
            CREATE TABLE IF NOT EXISTS categories (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT UNIQUE NOT NULL,
                target_margin_pct REAL NOT NULL DEFAULT 15.0
            );

            CREATE TABLE IF NOT EXISTS suppliers (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                code TEXT UNIQUE NOT NULL,
                name TEXT NOT NULL,
                contact_phone TEXT,
                lead_time_days INTEGER NOT NULL DEFAULT 3 CHECK (lead_time_days >= 0),
                min_order_days INTEGER NOT NULL DEFAULT 7 CHECK (min_order_days >= 1)
            );

            CREATE TABLE IF NOT EXISTS products (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                sku TEXT UNIQUE NOT NULL,
                barcode TEXT,
                name TEXT NOT NULL,
                category_id INTEGER REFERENCES categories(id),
                supplier_id INTEGER REFERENCES suppliers(id),
                unit_name TEXT NOT NULL DEFAULT 'pcs',
                default_cost REAL NOT NULL DEFAULT 0,
                default_price REAL NOT NULL DEFAULT 0,
                moq INTEGER NOT NULL DEFAULT 1 CHECK (moq >= 1),
                is_perishable INTEGER NOT NULL DEFAULT 0,
                abc_class TEXT CHECK (abc_class IN ('A','B','C') OR abc_class IS NULL),
                xyz_class TEXT CHECK (xyz_class IN ('X','Y','Z') OR xyz_class IS NULL),
                is_active INTEGER NOT NULL DEFAULT 1,
                updated_at TEXT NOT NULL DEFAULT (datetime('now'))
            );

            -- 4. Sales Transactions (ETL from POS)
            CREATE TABLE IF NOT EXISTS sales_transactions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                source_receipt_no TEXT UNIQUE NOT NULL,
                transaction_at TEXT NOT NULL,
                status TEXT NOT NULL CHECK (status IN ('completed','void','returned')),
                gross_total REAL NOT NULL DEFAULT 0,
                discount_total REAL NOT NULL DEFAULT 0,
                net_total REAL NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL DEFAULT (datetime('now'))
            );

            CREATE TABLE IF NOT EXISTS sales_transaction_items (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                transaction_id INTEGER NOT NULL REFERENCES sales_transactions(id) ON DELETE CASCADE,
                product_id INTEGER NOT NULL REFERENCES products(id),
                line_index INTEGER NOT NULL,
                qty REAL NOT NULL,
                unit_price REAL NOT NULL,
                unit_cost REAL,
                discount_amount REAL NOT NULL DEFAULT 0,
                line_total REAL NOT NULL,
                UNIQUE (transaction_id, line_index)
            );

            -- 5. Daily Summary & Inventory Snapshots
            CREATE TABLE IF NOT EXISTS daily_sales_summary (
                sale_date TEXT NOT NULL,
                product_id INTEGER NOT NULL REFERENCES products(id),
                qty_sold REAL NOT NULL DEFAULT 0,
                receipt_count INTEGER NOT NULL DEFAULT 0,
                revenue_net REAL NOT NULL DEFAULT 0,
                gross_profit REAL NOT NULL DEFAULT 0,
                PRIMARY KEY (sale_date, product_id)
            );

            CREATE TABLE IF NOT EXISTS inventory_snapshots (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                snapshot_date TEXT NOT NULL,
                product_id INTEGER NOT NULL REFERENCES products(id),
                stock_on_hand REAL NOT NULL,
                nearest_expiry_date TEXT,
                days_since_last_sale INTEGER,
                UNIQUE (snapshot_date, product_id)
            );

            -- 6. Promo Experiments & Evaluation
            CREATE TABLE IF NOT EXISTS promos (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                promo_type TEXT NOT NULL CHECK (promo_type IN ('discount','bundle','buy_x_get_y','clearance')),
                start_date TEXT NOT NULL,
                end_date TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','active','completed','cancelled')),
                target_margin_pct REAL,
                created_by TEXT REFERENCES users(id),
                created_at TEXT NOT NULL DEFAULT (datetime('now'))
            );

            CREATE TABLE IF NOT EXISTS promo_items (
                promo_id INTEGER NOT NULL REFERENCES promos(id) ON DELETE CASCADE,
                product_id INTEGER NOT NULL REFERENCES products(id),
                promo_price REAL NOT NULL,
                discount_pct REAL NOT NULL DEFAULT 0,
                PRIMARY KEY (promo_id, product_id)
            );

            -- 7. Recommendations, Decision Logs & ETL Logs
            CREATE TABLE IF NOT EXISTS recommendations (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                rec_date TEXT NOT NULL,
                rec_type TEXT NOT NULL CHECK (rec_type IN ('restock','dead_stock','near_expire','bundling','hero_promo','delist_review')),
                product_id INTEGER REFERENCES products(id),
                related_product_id INTEGER REFERENCES products(id),
                priority TEXT NOT NULL CHECK (priority IN ('high','medium','low')),
                status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','modified','rejected','executed')),
                recommended_qty REAL,
                expected_impact REAL,
                rationale_json TEXT NOT NULL,
                cooldown_until TEXT,
                created_at TEXT NOT NULL DEFAULT (datetime('now'))
            );

            CREATE TABLE IF NOT EXISTS decision_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                recommendation_id INTEGER NOT NULL REFERENCES recommendations(id) ON DELETE CASCADE,
                decided_by TEXT NOT NULL REFERENCES users(id),
                action TEXT NOT NULL CHECK (action IN ('approved','modified','rejected','executed')),
                final_qty REAL,
                reason TEXT,
                decided_at TEXT NOT NULL DEFAULT (datetime('now'))
            );

            CREATE TABLE IF NOT EXISTS etl_sync_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                source_type TEXT NOT NULL CHECK (source_type IN ('csv_upload','api_pull','manual')),
                file_name TEXT,
                triggered_by TEXT REFERENCES users(id),
                rows_total INTEGER NOT NULL DEFAULT 0,
                rows_success INTEGER NOT NULL DEFAULT 0,
                rows_failed INTEGER NOT NULL DEFAULT 0,
                status TEXT NOT NULL CHECK (status IN ('running','success','partial','failed')),
                error_summary TEXT,
                started_at TEXT NOT NULL DEFAULT (datetime('now')),
                finished_at TEXT
            );

            -- 8. Audit Logs & Notifications (FR-02 & FR-17)
            CREATE TABLE IF NOT EXISTS audit_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id TEXT REFERENCES users(id),
                action_type TEXT NOT NULL,
                detail TEXT,
                created_at TEXT NOT NULL DEFAULT (datetime('now'))
            );

            CREATE TABLE IF NOT EXISTS notifications (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                category TEXT NOT NULL,
                severity TEXT NOT NULL,
                title TEXT NOT NULL,
                message TEXT NOT NULL,
                target_role TEXT,
                is_read INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL DEFAULT (datetime('now'))
            );

            -- Performance Indexes
            CREATE INDEX IF NOT EXISTS idx_tx_date ON sales_transactions (transaction_at);
            CREATE INDEX IF NOT EXISTS idx_tx_items_product ON sales_transaction_items (product_id);
            CREATE INDEX IF NOT EXISTS idx_daily_summary_date ON daily_sales_summary (sale_date);
            CREATE INDEX IF NOT EXISTS idx_inv_date_product ON inventory_snapshots (snapshot_date, product_id);
            CREATE INDEX IF NOT EXISTS idx_rec_status_priority ON recommendations (status, priority, rec_date DESC);
            """
        )

        # Seed default roles
        conn.executemany(
            "INSERT OR IGNORE INTO roles (code, name) VALUES (?, ?)",
            [
                ("owner_admin", "Owner / Admin IT"),
                ("store_manager", "Manajer Toko / Operasional & Promo"),
                ("purchasing_staff", "Staff Purchasing / Data"),
            ],
        )

        # Seed default parameters
        default_params = [
            ("store_name", json.dumps("Amanmart"), "Nama toko retail"),
            ("store_tagline", json.dumps("Halal Terjangkau"), "Tagline toko"),
            ("dead_stock_days", json.dumps(45), "Jumlah hari tanpa penjualan untuk flag dead stock"),
            ("near_expire_days", json.dumps(30), "Jumlah hari menjelang kedaluwarsa untuk alert"),
            ("service_level_z", json.dumps(1.65), "Faktor Z safety stock kelas A (~95% service level)"),
            ("mba_min_receipts", json.dumps(3000), "Minimum jumlah struk sebelum Apriori aktif otomatis"),
            ("reject_cooldown_days", json.dumps(7), "Hari jeda sebelum SKU yang ditolak direkomendasikan ulang"),
            ("min_margin_pct", json.dumps(15.0), "Target margin kotor minimum global (%)"),
            ("notif_channel", json.dumps("in_app"), "Kanal notifikasi ringkas harian (in_app / email / whatsapp)"),
        ]
        conn.executemany(
            "INSERT OR IGNORE INTO system_parameters (param_key, param_value, description) VALUES (?, ?, ?)",
            default_params,
        )


def get_all_parameters(conn: sqlite3.Connection) -> Dict[str, Any]:
    rows = conn.execute("SELECT param_key, param_value FROM system_parameters").fetchall()
    result: Dict[str, Any] = {}
    for row in rows:
        try:
            result[row["param_key"]] = json.loads(row["param_value"])
        except Exception:
            result[row["param_key"]] = row["param_value"]
    return result


def log_audit(conn: sqlite3.Connection, user_id: Optional[str], action_type: str, detail: Dict[str, Any]) -> None:
    conn.execute(
        "INSERT INTO audit_logs (user_id, action_type, detail) VALUES (?, ?, ?)",
        (user_id, action_type, json.dumps(detail, ensure_ascii=False)),
    )
