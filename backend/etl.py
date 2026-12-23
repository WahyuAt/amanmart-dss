"""
POS ETL Ingestion & Validation Module for Amanmart DSS Retail MVP.
Implements FR-04, FR-05, FR-06, and Section 3 of 02_arsitektur_dan_alur_data_dss.md:
- Supports CSV and Excel (.xlsx) without external dependencies
- Auto column mapping (English & Indonesian column aliases)
- Validates required fields, dates, numeric values, unit conversion, missing HPP flags
- Separates 'void' and 'returned' statuses
- Idempotent upsert deduplicating on (source_receipt_no, sku, line_index)
- Never aborts clean rows when partial rows fail; records exact errors in etl_sync_logs
- Automatically refreshes daily_sales_summary and triggers DSS engine
"""
import csv
import io
import json
import sqlite3
import xml.etree.ElementTree as ET
import zipfile
from collections import defaultdict
from datetime import datetime
from typing import Any, Dict, List, Optional, Tuple

from backend.dss_engine import run_full_analytics

COLUMN_ALIASES = {
    "receipt_no": ["receipt_no", "source_receipt_no", "no_struk", "nomor_struk", "invoice_no", "struk"],
    "transaction_datetime": ["transaction_datetime", "transaction_at", "tanggal", "tgl_transaksi", "datetime", "date"],
    "sku": ["sku", "kode_produk", "kode_barang", "product_code", "item_code"],
    "product_name": ["product_name", "nama_produk", "nama_barang", "product", "name"],
    "qty": ["qty", "quantity", "jumlah", "jumlah_jual"],
    "unit_price": ["unit_price", "harga_satuan", "harga_jual", "price"],
    "discount_amount": ["discount_amount", "discount", "diskon", "potongan"],
    "unit_cost": ["unit_cost", "hpp", "harga_modal", "cost"],
    "line_total": ["line_total", "subtotal", "total", "total_baris"],
    "status": ["status", "status_transaksi"],
    "line_index": ["line_index", "no_baris", "line_no"],
    "unit_factor": ["unit_factor", "konversi_satuan", "pack_size"],
}

REQUIRED_FIELDS = ["receipt_no", "transaction_datetime", "sku", "qty", "unit_price"]


def _normalize_header(h: str) -> str:
    return h.strip().lower().replace(" ", "_").replace("-", "_")


def _map_headers(raw_headers: List[str]) -> Dict[str, str]:
    """Map canonical field names to actual file column headers."""
    norm_to_orig = {_normalize_header(h): h for h in raw_headers if h}
    mapping: Dict[str, str] = {}
    for canonical, aliases in COLUMN_ALIASES.items():
        for alias in aliases:
            if alias in norm_to_orig:
                mapping[canonical] = norm_to_orig[alias]
                break
    return mapping


def parse_xlsx_bytes(content: bytes) -> Tuple[List[str], List[Dict[str, Any]]]:
    """Lightweight stdlib .xlsx reader (first worksheet)."""
    with zipfile.ZipFile(io.BytesIO(content)) as zf:
        shared_strings: List[str] = []
        if "xl/sharedStrings.xml" in zf.namelist():
            root = ET.fromstring(zf.read("xl/sharedStrings.xml"))
            ns = {"s": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}
            for si in root.findall("s:si", ns):
                texts = [t.text or "" for t in si.findall(".//s:t", ns)]
                shared_strings.append("".join(texts))

        sheet_name = "xl/worksheets/sheet1.xml"
        if sheet_name not in zf.namelist():
            sheets = [n for n in zf.namelist() if n.startswith("xl/worksheets/sheet") and n.endswith(".xml")]
            if not sheets:
                raise ValueError("File Excel tidak memiliki worksheet yang valid.")
            sheet_name = sorted(sheets)[0]

        sheet_root = ET.fromstring(zf.read(sheet_name))
        ns = {"s": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}
        rows_raw: List[List[str]] = []

        def col_ref_to_idx(ref: str) -> int:
            letters = "".join(ch for ch in ref if ch.isalpha())
            idx = 0
            for ch in letters:
                idx = idx * 26 + (ord(ch.upper()) - ord("A") + 1)
            return idx - 1

        for row_el in sheet_root.findall(".//s:sheetData/s:row", ns):
            row_vals: Dict[int, str] = {}
            for cell in row_el.findall("s:c", ns):
                ref = cell.attrib.get("r", "")
                c_idx = col_ref_to_idx(ref) if ref else len(row_vals)
                c_type = cell.attrib.get("t", "")
                v_el = cell.find("s:v", ns)
                val = ""
                if c_type == "s" and v_el is not None and v_el.text is not None:
                    s_idx = int(v_el.text)
                    val = shared_strings[s_idx] if s_idx < len(shared_strings) else ""
                elif c_type == "inlineStr":
                    t_el = cell.find(".//s:t", ns)
                    val = t_el.text if t_el is not None and t_el.text else ""
                elif v_el is not None and v_el.text is not None:
                    val = v_el.text
                row_vals[c_idx] = val
            if row_vals:
                max_col = max(row_vals.keys())
                rows_raw.append([row_vals.get(i, "") for i in range(max_col + 1)])

    if not rows_raw:
        return [], []
    headers = [str(h).strip() for h in rows_raw[0]]
    records: List[Dict[str, Any]] = []
    for r in rows_raw[1:]:
        if all(str(v).strip() == "" for v in r):
            continue
        rec = {headers[i]: (r[i] if i < len(r) else "") for i in range(len(headers)) if headers[i]}
        records.append(rec)
    return headers, records


def parse_csv_bytes(content: bytes) -> Tuple[List[str], List[Dict[str, Any]]]:
    text = content.decode("utf-8-sig", errors="replace")
    sample = text[:2048]
    delimiter = ";" if sample.count(";") > sample.count(",") else ","
    reader = csv.DictReader(io.StringIO(text), delimiter=delimiter)
    headers = [h.strip() for h in (reader.fieldnames or []) if h]
    records = []
    for row in reader:
        cleaned = {k.strip(): (v.strip() if isinstance(v, str) else v) for k, v in row.items() if k}
        if any(str(v).strip() != "" for v in cleaned.values()):
            records.append(cleaned)
    return headers, records


def _parse_datetime(raw: str) -> Optional[str]:
    raw = str(raw or "").strip()
    formats = [
        "%Y-%m-%d %H:%M:%S",
        "%Y-%m-%dT%H:%M:%S",
        "%Y-%m-%d %H:%M",
        "%Y-%m-%d",
        "%d/%m/%Y %H:%M:%S",
        "%d/%m/%Y %H:%M",
        "%d/%m/%Y",
        "%d-%m-%Y %H:%M:%S",
        "%d-%m-%Y",
    ]
    for fmt in formats:
        try:
            dt = datetime.strptime(raw[:19], fmt)
            return dt.strftime("%Y-%m-%d %H:%M:%S")
        except ValueError:
            continue
    return None


def _parse_float(raw: Any, default: Optional[float] = None) -> Optional[float]:
    if raw is None or str(raw).strip() == "":
        return default
    s = str(raw).strip().replace("Rp", "").replace(" ", "")
    # Handle Indonesian thousand separators if comma is decimal
    if "," in s and "." in s:
        if s.rfind(",") > s.rfind("."):
            s = s.replace(".", "").replace(",", ".")
        else:
            s = s.replace(",", "")
    elif "," in s and s.count(",") == 1 and len(s.split(",")[1]) <= 2:
        s = s.replace(",", ".")
    try:
        return float(s)
    except ValueError:
        return default


def ingest_pos_file(
    conn: sqlite3.Connection,
    file_name: str,
    content: bytes,
    triggered_by: Optional[str],
    source_type: str = "csv_upload",
) -> Dict[str, Any]:
    """Validate and idempotently ingest a POS CSV or XLSX file."""
    started_at = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    cursor = conn.execute(
        """
        INSERT INTO etl_sync_logs (source_type, file_name, triggered_by, status, started_at)
        VALUES (?, ?, ?, 'running', ?)
        """,
        (source_type, file_name, triggered_by, started_at),
    )
    log_id = cursor.lastrowid

    try:
        lower_name = file_name.lower()
        if lower_name.endswith(".xlsx"):
            headers, records = parse_xlsx_bytes(content)
        else:
            headers, records = parse_csv_bytes(content)
    except Exception as exc:
        finished_at = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        err = {"fatal": f"Gagal membaca file: {exc}", "errors": [], "warnings": []}
        conn.execute(
            """
            UPDATE etl_sync_logs
            SET status = 'failed', error_summary = ?, finished_at = ?
            WHERE id = ?
            """,
            (json.dumps(err, ensure_ascii=False), finished_at, log_id),
        )
        return {
            "log_id": log_id,
            "status": "failed",
            "rows_total": 0,
            "rows_success": 0,
            "rows_skipped": 0,
            "rows_failed": 0,
            "error_summary": err,
        }

    col_map = _map_headers(headers)
    missing_cols = [c for c in REQUIRED_FIELDS if c not in col_map]
    if missing_cols:
        finished_at = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        err = {
            "fatal": f"Kolom wajib tidak ditemukan: {', '.join(missing_cols)}",
            "detected_headers": headers,
            "errors": [{"row": 1, "field": "header", "message": f"Kolom wajib hilang: {', '.join(missing_cols)}"}],
            "warnings": [],
        }
        conn.execute(
            """
            UPDATE etl_sync_logs
            SET rows_total = ?, rows_failed = ?, status = 'failed', error_summary = ?, finished_at = ?
            WHERE id = ?
            """,
            (len(records), len(records), json.dumps(err, ensure_ascii=False), finished_at, log_id),
        )
        return {
            "log_id": log_id,
            "status": "failed",
            "rows_total": len(records),
            "rows_success": 0,
            "rows_skipped": 0,
            "rows_failed": len(records),
            "error_summary": err,
        }

    # Build SKU lookup
    sku_rows = conn.execute("SELECT id, sku, default_cost, default_price FROM products").fetchall()
    sku_map = {r["sku"].upper(): dict(r) for r in sku_rows}
    default_cat = conn.execute("SELECT id FROM categories ORDER BY id LIMIT 1").fetchone()
    default_sup = conn.execute("SELECT id FROM suppliers ORDER BY id LIMIT 1").fetchone()
    default_cat_id = default_cat["id"] if default_cat else None
    default_sup_id = default_sup["id"] if default_sup else None

    errors: List[Dict[str, Any]] = []
    warnings: List[Dict[str, Any]] = []
    valid_by_receipt: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
    line_counter: Dict[str, int] = defaultdict(int)
    seen_in_file = set()
    rows_skipped = 0
    void_count = 0
    returned_count = 0

    for idx, rec in enumerate(records, start=2):
        receipt_no = str(rec.get(col_map["receipt_no"], "")).strip()
        dt_raw = str(rec.get(col_map["transaction_datetime"], "")).strip()
        sku = str(rec.get(col_map["sku"], "")).strip().upper()
        product_name = str(rec.get(col_map.get("product_name", ""), "")).strip() if "product_name" in col_map else sku
        qty = _parse_float(rec.get(col_map["qty"]))
        unit_price = _parse_float(rec.get(col_map["unit_price"]))
        discount_amount = _parse_float(rec.get(col_map.get("discount_amount", "")), 0.0) if "discount_amount" in col_map else 0.0
        unit_cost = _parse_float(rec.get(col_map.get("unit_cost", ""))) if "unit_cost" in col_map else None
        line_total = _parse_float(rec.get(col_map.get("line_total", ""))) if "line_total" in col_map else None
        unit_factor = _parse_float(rec.get(col_map.get("unit_factor", "")), 1.0) if "unit_factor" in col_map else 1.0
        status_raw = str(rec.get(col_map.get("status", ""), "completed")).strip().lower() if "status" in col_map else "completed"
        if status_raw in ("", "selesai", "paid", "ok"):
            status_val = "completed"
        elif status_raw in ("void", "batal", "cancelled"):
            status_val = "void"
        elif status_raw in ("returned", "retur", "refund"):
            status_val = "returned"
        else:
            errors.append({"row": idx, "receipt_no": receipt_no, "sku": sku, "message": f"Status tidak valid: '{status_raw}' (harus completed/void/returned)."})
            continue

        if not receipt_no:
            errors.append({"row": idx, "receipt_no": "", "sku": sku, "message": "Nomor struk (receipt_no) kosong."})
            continue
        parsed_dt = _parse_datetime(dt_raw)
        if not parsed_dt:
            errors.append({"row": idx, "receipt_no": receipt_no, "sku": sku, "message": f"Format tanggal tidak valid: '{dt_raw}'."})
            continue
        if not sku:
            errors.append({"row": idx, "receipt_no": receipt_no, "sku": "", "message": "Kode SKU kosong."})
            continue
        if qty is None or (status_val == "completed" and qty <= 0) or (status_val != "returned" and qty < 0):
            errors.append({"row": idx, "receipt_no": receipt_no, "sku": sku, "message": f"Kuantitas tidak wajar: '{rec.get(col_map['qty'])}'."})
            continue
        if unit_price is None or unit_price < 0:
            errors.append({"row": idx, "receipt_no": receipt_no, "sku": sku, "message": f"Harga satuan tidak valid: '{rec.get(col_map['unit_price'])}'."})
            continue
        if discount_amount is None or discount_amount < 0:
            errors.append({"row": idx, "receipt_no": receipt_no, "sku": sku, "message": "Nilai diskon negatif tidak wajar."})
            continue

        # Unit conversion standardization (e.g., 1 dus = 12 pcs)
        factor = unit_factor if (unit_factor and unit_factor > 0) else 1.0
        normalized_qty = round(qty * factor, 3)
        normalized_price = round(unit_price / factor, 2)
        normalized_cost = round(unit_cost / factor, 2) if (unit_cost is not None and unit_cost > 0) else None

        if line_total is None:
            line_total = round(max(0.0, (qty * unit_price) - discount_amount), 2)

        # Missing HPP check (Section 3.2: flag warning, never silently treat as 0)
        if normalized_cost is None:
            existing_sku = sku_map.get(sku)
            if existing_sku and existing_sku["default_cost"] > 0:
                normalized_cost = existing_sku["default_cost"]
                warnings.append({
                    "row": idx,
                    "receipt_no": receipt_no,
                    "sku": sku,
                    "message": f"HPP kosong di file POS; sementara memakai HPP master (Rp {normalized_cost:,.0f}). Harap lengkapi di sumber POS.",
                })
            else:
                warnings.append({
                    "row": idx,
                    "receipt_no": receipt_no,
                    "sku": sku,
                    "message": "HPP (unit_cost) kosong dan belum ada di master produk — ditandai NULL agar tidak memalsukan margin.",
                })

        line_counter[receipt_no] += 1
        line_idx_raw = rec.get(col_map.get("line_index", "")) if "line_index" in col_map else None
        try:
            line_index = int(float(line_idx_raw)) if line_idx_raw not in (None, "") else line_counter[receipt_no]
        except ValueError:
            line_index = line_counter[receipt_no]

        dedup_key = (receipt_no, sku, line_index)
        if dedup_key in seen_in_file:
            rows_skipped += 1
            warnings.append({"row": idx, "receipt_no": receipt_no, "sku": sku, "message": "Baris duplikat dalam file dilewati (idempotent)."})
            continue
        seen_in_file.add(dedup_key)

        if status_val == "void":
            void_count += 1
        elif status_val == "returned":
            returned_count += 1

        valid_by_receipt[receipt_no].append(
            {
                "row": idx,
                "receipt_no": receipt_no,
                "transaction_at": parsed_dt,
                "sku": sku,
                "product_name": product_name or sku,
                "line_index": line_index,
                "qty": normalized_qty,
                "unit_price": normalized_price,
                "unit_cost": normalized_cost,
                "discount_amount": discount_amount,
                "line_total": line_total,
                "status": status_val,
            }
        )

    rows_success = 0
    for receipt_no, items in valid_by_receipt.items():
        first = items[0]
        gross_total = round(sum(i["qty"] * i["unit_price"] for i in items), 2)
        discount_total = round(sum(i["discount_amount"] for i in items), 2)
        net_total = round(sum(i["line_total"] for i in items), 2)

        # Idempotent upsert of transaction header
        tx_row = conn.execute(
            "SELECT id FROM sales_transactions WHERE source_receipt_no = ?", (receipt_no,)
        ).fetchone()
        if tx_row:
            tx_id = tx_row["id"]
        else:
            tx_cur = conn.execute(
                """
                INSERT INTO sales_transactions (source_receipt_no, transaction_at, status, gross_total, discount_total, net_total)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                (receipt_no, first["transaction_at"], first["status"], gross_total, discount_total, net_total),
            )
            tx_id = tx_cur.lastrowid

        for item in items:
            # Ensure product exists
            sku = item["sku"]
            if sku not in sku_map:
                p_cur = conn.execute(
                    """
                    INSERT INTO products (sku, name, category_id, supplier_id, default_cost, default_price)
                    VALUES (?, ?, ?, ?, ?, ?)
                    """,
                    (
                        sku,
                        item["product_name"],
                        default_cat_id,
                        default_sup_id,
                        item["unit_cost"] or 0.0,
                        item["unit_price"],
                    ),
                )
                sku_map[sku] = {
                    "id": p_cur.lastrowid,
                    "sku": sku,
                    "default_cost": item["unit_cost"] or 0.0,
                    "default_price": item["unit_price"],
                }

            product_id = sku_map[sku]["id"]
            # Check idempotency on (transaction_id, line_index)
            exists_item = conn.execute(
                "SELECT id FROM sales_transaction_items WHERE transaction_id = ? AND line_index = ?",
                (tx_id, item["line_index"]),
            ).fetchone()
            if exists_item:
                rows_skipped += 1
                continue

            conn.execute(
                """
                INSERT INTO sales_transaction_items
                    (transaction_id, product_id, line_index, qty, unit_price, unit_cost, discount_amount, line_total)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    tx_id,
                    product_id,
                    item["line_index"],
                    item["qty"],
                    item["unit_price"],
                    item["unit_cost"],
                    item["discount_amount"],
                    item["line_total"],
                ),
            )
            rows_success += 1

    rows_total = len(records)
    rows_failed = len(errors)
    if rows_failed == 0:
        final_status = "success"
    elif rows_success > 0 or rows_skipped > 0:
        final_status = "partial"
    else:
        final_status = "failed"

    analytics_result = None
    if rows_success > 0:
        analytics_result = run_full_analytics(conn)

    error_summary = {
        "rows_skipped": rows_skipped,
        "void_rows": void_count,
        "returned_rows": returned_count,
        "warnings_count": len(warnings),
        "warnings": warnings[:50],
        "errors": errors[:200],
    }
    finished_at = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    conn.execute(
        """
        UPDATE etl_sync_logs
        SET rows_total = ?, rows_success = ?, rows_failed = ?, status = ?, error_summary = ?, finished_at = ?
        WHERE id = ?
        """,
        (
            rows_total,
            rows_success,
            rows_failed,
            final_status,
            json.dumps(error_summary, ensure_ascii=False),
            finished_at,
            log_id,
        ),
    )

    return {
        "log_id": log_id,
        "status": final_status,
        "rows_total": rows_total,
        "rows_success": rows_success,
        "rows_skipped": rows_skipped,
        "rows_failed": rows_failed,
        "void_rows": void_count,
        "returned_rows": returned_count,
        "warnings_count": len(warnings),
        "error_summary": error_summary,
        "analytics": analytics_result,
    }
