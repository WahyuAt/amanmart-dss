# Amanmart DSS — Decision Support System Retail MVP

Prototipe web aplikasi **Decision Support System (DSS) Pertumbuhan Penjualan & Stok** untuk **Amanmart (Halal Terjangkau)**, dibangun mengikuti spesifikasi pada kelima dokumen arsitektur & PRD/SRS.

## Struktur Proyek

```text
amanmart-dss/
├── backend/
│   ├── main.py          # REST API FastAPI (/api/v1/...) + RBAC + Ekspor CSV/PDF + Static Server
│   ├── db.py            # SQLite runtime database (paritas penuh dengan ERD 16 tabel)
│   ├── auth.py          # PBKDF2-HMAC-SHA256 password hashing & HMAC-SHA256 JWT RBAC
│   ├── dss_engine.py    # Mesin ABC-XYZ, ROP/Safety Stock, Hero, Bundling/Apriori, Dead Stock, Near-Expire, Uplift Promo
│   ├── etl.py           # Ingestion & validasi CSV/Excel (.xlsx) POS secara idempotent
│   └── seed.py          # Data simulasi realistis 45 hari transaksi Amanmart (36 SKU, 6 supplier, 3 promo)
├── database/
│   └── schema_postgres.sql  # Skema DDL PostgreSQL 14+ siap pakai untuk migrasi produksi
├── frontend/
│   ├── index.html
│   ├── css/styles.css
│   ├── js/{api.js, charts.js, app.js}
│   └── assets/logo-amanmart.png
└── data/
    └── amanmart_dss.db  # Database lokal (terbuat otomatis saat server dijalankan)
```

## Menjalankan Aplikasi Secara Lokal

```bash
cd /home/antigravity/amanmart-dss
uvicorn backend.main:app --host 0.0.0.0 --port 8000
```

## Akun Demo (3 Peran RBAC)

| Peran | Email | Kata Sandi | Hak Akses Utama |
| --- | --- | --- | --- |
| **Owner / Admin IT** | `owner@amanmart.id` | `amanmart123` | Akses penuh: Dashboard, Keputusan, Promo, ETL, Master Data, Ekspor PO, Pengaturan Global, Pengguna & Audit Log |
| **Manajer Toko** | `manajer@amanmart.id` | `amanmart123` | Dashboard, Setujui/Ubah/Tolak Rekomendasi, Buat & Evaluasi Promo, Master Produk/Stok, Ekspor PO |
| **Staff Purchasing / Data** | `purchasing@amanmart.id` | `amanmart123` | Dashboard, Unggah/Sinkronisasi ETL POS, Log Error, Master Produk/Supplier/Batch Exp, Ekspor PO |
