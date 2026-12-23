# Amanmart DSS — Decision Support System Retail MVP

Aplikasi web **Decision Support System (DSS) Pertumbuhan Penjualan & Stok** untuk **Amanmart (Halal Terjangkau)**, dibangun mengikuti kelima dokumen spesifikasi di folder `docs/` dan di-deploy secara *live* di **Google Cloud Run** dengan **Firebase Auth (Google Sign-In)** serta penyimpanan permanen **Firestore Enterprise**.

## URL Live

- **Aplikasi Web:** https://amanmart-dss-330462734122.asia-south1.run.app

## Struktur Proyek

```text
amanmart-dss/
├── server.js                    # Express REST API (/api/v1/...) + Firebase ID Token RBAC + Ekspor CSV/PDF
├── lib/
│   ├── firebase-admin.js        # Koneksi Firebase Admin SDK & Firestore Enterprise (amanmart-dss-db)
│   ├── dss-engine.js            # Mesin ABC-XYZ, ROP/Safety Stock, Hero, Bundling/Apriori, Dead Stock, Near-Expire, Uplift Promo
│   ├── etl.js                   # Ingestion & validasi CSV/Excel (.xlsx) POS secara idempotent
│   └── seed.js                  # Data simulasi realistis 45 hari transaksi Amanmart (36 SKU, 6 supplier, 3 promo)
├── src/
│   └── firebase-client.js       # Sumber bundle Firebase Web SDK (Google Sign-In & realtime Firestore listeners)
├── frontend/
│   ├── index.html
│   ├── css/styles.css
│   ├── js/{firebase-bundle.js, api.js, charts.js, app.js}
│   └── assets/logo-amanmart.png
├── firestore.rules              # Aturan keamanan Firestore least-privilege (lulus audit keamanan 4/5)
├── firebase-blueprint.json      # Skema koleksi & entitas Firestore
├── database/schema_postgres.sql # DDL PostgreSQL 14+ referensi
├── docs/                        # 5 dokumen spesifikasi PRD/SRS, arsitektur, use case, ERD, & KPI
└── backend/                     # Prototipe awal Python FastAPI/SQLite
```

## Menjalankan Secara Lokal

```bash
bun install
bun run build
npm start
```

## Hak Akses 3 Peran RBAC (Google Sign-In)

| Peran | Hak Akses Utama |
| --- | --- |
| **Owner / Admin IT** (`owner_admin`) | Akses penuh: Dashboard KPI, Persetujuan Rekomendasi, Eksperimen Promo, ETL POS, Master Data, Ekspor PO, Pengaturan Global, Manajemen Peran Tim & Audit Log |
| **Manajer Toko** (`store_manager`) | Dashboard KPI, Setujui/Ubah/Tolak Rekomendasi, Buat & Evaluasi Promo, Master Produk/Stok, Ekspor PO |
| **Staff Purchasing / Data** (`purchasing_staff`) | Dashboard KPI, Unggah/Sinkronisasi ETL POS, Log Error, Master Produk/Supplier/Batch Exp, Ekspor PO |
