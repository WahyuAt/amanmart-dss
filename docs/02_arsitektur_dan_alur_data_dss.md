# Arsitektur Sistem & Alur Data — DSS Retail MVP

**Prinsip Utama:** *Loosely Coupled Analytics Layer* — terpisah penuh dari inti transaksi kasir (POS existing) agar operasional checkout selalu aman dan logika rekomendasi mudah dikembangkan.

## 1. Diagram Arsitektur Sistem

```mermaid
flowchart LR
    subgraph Toko["Operasional Toko (Existing)"]
        POS["Aplikasi POS Existing (Kasir & Struk)"]
        GUDANG["Data Stok & Supplier (CSV / Excel / Form)"]
    end

    subgraph DSS["Aplikasi Web DSS Retail (Standalone)"]
        INGEST["Modul Ingestion & ETL (Validasi & Pembersihan)"]
        DB[("Database Analitik (PostgreSQL)")]
        ENGINE["Mesin Rekomendasi DSS (Batch Job & Rules)"]
        API["Backend REST API (Auth, RBAC, Logika)"]
        WEB["Frontend Web App (Dashboard & Persetujuan)"]
    end

    subgraph Eksternal["Kanal Output"]
        EXPORT["Ekspor CSV / PDF (Draf PO & Promo)"]
        NOTIF["Notifikasi Ringkas (Email / WA Gateway)"]
    end

    POS -->|"Ekspor CSV / Pull API Terjadwal"| INGEST
    GUDANG -->|"Unggah / Input Master"| INGEST
    INGEST -->|"Upsert Idempotent"| DB
    DB --> ENGINE
    ENGINE -->|"Simpan Skor & Rekomendasi"| DB
    DB <--> API
    API <--> WEB
    API --> EXPORT
    ENGINE -->|"Alert Harian"| NOTIF
```

## 2. Rekomendasi Tumpukan Teknologi (*Tech Stack* Hemat & Mudah Dirawat)

Pendekatan pragmatis untuk supermarket baru agar biaya *hosting* rendah dan mudah dikelola developer lokal:

| Lapisan | Opsi Utama yang Direkomendasikan | Alternatif Ringan |
| --- | --- | --- |
| **Backend API & ETL** | Python (FastAPI + Pandas/mlxtend) — unggul untuk pengolahan data & Apriori | Laravel (PHP) untuk CRUD + skrip Python terjadwal khusus analitik |
| **Database** | PostgreSQL (kuat untuk *window function*, indeks analitik, dan JSONB) | MySQL 8+ (jika tim lebih familier) |
| **Frontend Web** | React / Next.js + Tailwind CSS + Recharts/ECharts | Blade/Livewire (jika memilih fullstack Laravel) |
| **Penjadwalan (*Cron*)** | APScheduler / Linux Cron (untuk ETL malam & kalkulasi ROP) | Celery + Redis (baru perlu di Fase 2) |
| **Deployment** | 1 VPS cloud kecil (Docker Compose: app + db + reverse proxy Nginx) | Platform PaaS terkelola untuk MVP cepat |

## 3. Alur Data *End-to-End* (Batch Harian)

Pemrosesan dilakukan secara **terjadwal (*batch*)** setiap malam pukul `23:00` (atau pemicu manual oleh `purchasing_staff` setelah unggah file baru).

1. **Ekstraksi Data Sumber (`Extract`):**
   - Menarik data struk baru sejak tanggal sinkronisasi terakhir (`last_synced_at`), atau membaca file CSV/Excel yang diunggah.
   - Data wajib minimal dari POS: `receipt_no`, `transaction_datetime`, `sku`, `product_name`, `qty`, `unit_price`, `discount_amount`, `unit_cost` (HPP), `line_total`, `status` (`completed`/`void`/`returned`).
2. **Pembersihan & Validasi (`Transform`):**
   - Membuang transaksi `void` dari perhitungan omzet, memisahkan `returned` sebagai koreksi stok/retur.
   - Menyeragamkan satuan jual (*unit conversion*: mis. 1 dus = 12 pcs) bila POS mencatat satuan bertingkat.
   - Menangani HPP kosong (flag peringatan agar dilengkapi admin, tidak diam-diam dianggap nol karena akan memalsukan margin).
   - Melakukan *deduplikasi* berdasarkan kombinasi `(source_receipt_no, sku, line_index)`.
3. **Pemuatan & Agregasi (`Load`):**
   - Menyimpan detail transaksi bersih ke `sales_transactions` & `sales_transaction_items`.
   - Memperbarui tabel ringkasan `daily_sales_summary` (per tanggal, per SKU, dan per jam untuk *peak hours*).
   - Mencatat status proses ke `etl_sync_logs`.
4. **Kalkulasi Mesin DSS (`Analyze`):**
   - Menjalankan modul ABC-XYZ, deteksi *hero product*, ROP/*safety stock*, *aging dead stock*, *near-expire*, dan evaluasi promo aktif.
   - Membentuk rekaman baru di tabel `recommendations` dengan tingkat prioritas (`high`/`medium`/`low`) dan estimasi dampak bisnis.
5. **Distribusi & Umpan Balik (`Act & Learn`):**
   - Dashboard menampilkan rekomendasi berstatus `pending`.
   - Manajer memilih **Setujui / Ubah / Tolak**. Keputusan dicatat ke `decision_logs` sehingga rekomendasi yang ditolak tidak terus muncul berulang dalam jangka waktu *cooldown* tertentu.

## 4. Kontrak Integrasi POS (Dua Jalur Fleksibel)

Karena spesifikasi API aplikasi POS existing mungkin bervariasi, DSS dirancang mendukung dua mode konektor dengan *interface* keluaran yang sama:

| Mode | Kapan Digunakan | Mekanisme Kerja |
| --- | --- | --- |
| **Mode A: Unggah CSV/Excel** | POS belum memiliki REST API terbuka (paling cepat untuk Hari ke-1 MVP) | Staff mengunggah file ekspor harian POS → *column mapping* otomatis → validasi & simpan |
| **Mode B: Pull REST API** | POS menyediakan API atau akses *read-only* database replica | Scheduler DSS memanggil endpoint POS tiap malam dengan autentikasi token/API key |

## 5. Rancangan Endpoint REST API Internal (Inti MVP)

| Method | Endpoint | Fungsi Utama | Akses Peran |
| --- | --- | --- | --- |
| `POST` | `/api/v1/auth/login` | Login pengguna & penerbitan JWT/session | Publik |
| `GET` | `/api/v1/dashboard/summary` | KPI omzet, margin, ABV, stok kritis, *peak hours* | Semua |
| `POST` | `/api/v1/etl/upload` | Unggah CSV/Excel POS & jalankan validasi | `owner_admin`, `purchasing_staff` |
| `POST` | `/api/v1/etl/sync` | Picu penarikan API POS / jalankan ulang analitik | `owner_admin`, `purchasing_staff` |
| `GET` | `/api/v1/etl/logs` | Riwayat & detail error sinkronisasi | `owner_admin`, `purchasing_staff` |
| `GET` | `/api/v1/recommendations` | Daftar rekomendasi terfilter (tipe, prioritas, status) | Semua |
| `PATCH` | `/api/v1/recommendations/{id}/decide` | Setujui, ubah kuantitas, atau tolak rekomendasi + alasan | `owner_admin`, `store_manager` |
| `GET/POST` | `/api/v1/promos` | Daftar & buat eksperimen promo/*bundling* | `owner_admin`, `store_manager` |
| `GET` | `/api/v1/promos/{id}/evaluation` | Laporan *uplift* penjualan & margin promo | Semua |
| `GET` | `/api/v1/exports/restock` | Unduh draf daftar belanja per *supplier* (CSV/PDF) | Semua |
| `GET/PUT` | `/api/v1/settings/parameters` | Atur ambang batas *dead stock*, *expire*, target margin | `owner_admin` |

## 6. Strategi *Cold Start* (Supermarket Baru Berdiri)

Pada 1–3 bulan pertama, riwayat transaksi belum cukup untuk analisis musiman atau Apriori yang stabil. Sistem menerapkan transisi otomatis berbasis jumlah data:
- **Bulan 1 (< 30 hari data / < 1.000 struk):** Fokus pada pelacakan *hero product* harian, peringatan stok habis berbasis batas minimum manual, dan deteksi dini barang tidak laku sejak hari ke-14. Saran *bundling* memakai aturan lintas-kategori (*rule-based*).
- **Bulan 2–3 (30–90 hari data):** Mengaktifkan perhitungan ROP dinamis, klasifikasi ABC-XYZ awal, dan evaluasi *promo uplift* berbasis pembandingan mingguan.
- **Bulan 4+ (≥ 3.000 struk):** Mengaktifkan *Market Basket Analysis* (Apriori/FP-Growth) otomatis dengan *threshold* `support` dan `confidence` yang dapat disesuaikan admin.
