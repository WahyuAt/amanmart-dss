# Spesifikasi Logika Rekomendasi, KPI & Roadmap MVP

Dokumen ini menjadi acuan teknis bagi developer untuk menulis logika mesin rekomendasi DSS dan memastikan setiap saran berorientasi pada **pertumbuhan penjualan** sekaligus kesehatan stok.

## 1. KPI Utama Dashboard Pertumbuhan Retail

| KPI | Rumus Dasar | Manfaat Bisnis |
| --- | --- | --- |
| **Omzet Bersih** | $\sum (\text{line\_total})$ transaksi `completed` | Mengukur pertumbuhan penjualan harian/mingguan |
| **Average Basket Value (ABV)** | $\text{Omzet Bersih} / \text{Jumlah Struk}$ | Mengukur keberhasilan strategi *bundling* & *cross-sell* |
| **Gross Margin (%)** | $(\text{Omzet Bersih} - \text{Total HPP}) / \text{Omzet Bersih} \times 100$ | Menjaga promo tidak menggerus keuntungan |
| **Promo Uplift (%)** | $(\text{ADS}_{\text{promo}} - \text{ADS}_{\text{pra}}) / \text{ADS}_{\text{pra}} \times 100$ | Menguji apakah promo benar-benar menaikkan volume |
| **Stockout Risk Rate** | $\text{Jumlah SKU stok } 0 \text{ di kelas A} / \text{Total SKU kelas A}$ | Mengukur kehilangan potensi penjualan akibat barang kosong |
| **Dead Stock Value** | $\sum (\text{stock\_on\_hand} \times \text{default\_cost})$ SKU tanpa jual $\ge$ ambang hari | Mengukur modal kerja yang mengendap |

*Keterangan:* ADS (*Average Daily Sales*) = rata-rata unit terjual per hari pada periode pengamatan (default 30 hari terakhir).

## 2. Rumus & Aturan Mesin Rekomendasi

### 2.1 Klasifikasi ABC-XYZ (Evaluasi Mingguan)
- **ABC (Kontribusi Omzet kumulatif):**
  - **A:** 80% pertama dari total omzet toko (produk prioritas utama).
  - **B:** 15% berikutnya (80%–95%).
  - **C:** 5% sisanya (95%–100%).
- **XYZ (Kestabilan Permintaan harian berdasarkan *Coefficient of Variation* $\text{CV} = \sigma / \mu$):**
  - **X:** $\text{CV} \le 0{,}5$ (stabil, mudah diprediksi).
  - **Y:** $0{,}5 < \text{CV} \le 1{,}0$ (fluktuatif musiman/mingguan).
  - **Z:** $\text{CV} > 1{,}0$ (sangat tidak menentu).

### 2.2 Rekomendasi *Restock* (ROP & Kuantitas Order)
Dijalankan harian untuk SKU aktif dengan riwayat jual minimal 7 hari:
- $\text{Safety Stock} = Z \times \sigma_{\text{harian}} \times \sqrt{\text{lead\_time\_days}}$  
  *(Default $Z = 1{,}65$ untuk kelas A, $1{,}28$ untuk kelas B, dan $0{,}84$ untuk kelas C)*
- $\text{ROP} = (\text{ADS} \times \text{lead\_time\_days}) + \text{Safety Stock}$
- **Pemicu:** Jika `stock_on_hand <= ROP`, buat rekomendasi `restock`:
  - $\text{Target Stok} = \text{ADS} \times (\text{lead\_time\_days} + \text{min\_order\_days}) + \text{Safety Stock}$
  - $\text{Recommended Qty} = \max(\text{MOQ}, \lceil \text{Target Stok} - \text{stock\_on\_hand} \rceil)$

### 2.3 Deteksi *Hero Product* (Pendorong Penjualan)
Untuk supermarket baru, pilih 20% SKU teratas berdasarkan **skor gabungan** (normalisasi 0–1):
- **Skor Hero** $= 0{,}45 \times \text{Skor Frekuensi Struk} + 0{,}35 \times \text{Skor Omzet} + 0{,}20 \times \text{Skor Margin}$
- Rekomendasi tindakan: pastikan stok selalu aman (*priority high*), jadikan jangkar penempatan rak (*eye level*), dan pasangkan dengan produk margin tinggi di paket *bundling*.

### 2.4 Saran *Bundling* / *Cross-Selling* (Dua Tahap)
- **Fase *Cold Start* (< 3.000 struk):** Pasangkan SKU *hero* dengan SKU pendamping margin tinggi atau SKU *slow-moving* dari kategori komplementer berdasarkan aturan kategori manual.
- **Fase Data Cukup (≥ 3.000 struk):** Jalankan algoritma **Apriori / FP-Growth** atas tabel `sales_transaction_items` dengan filter awal:
  - `support >= 0.015` (muncul bersama minimal di 1,5% total struk)
  - `confidence >= 0.25` (peluang dibeli bersamaan minimal 25%)
  - `lift > 1.2` (korelasi nyata, bukan sekadar kebetulan produk populer)

### 2.5 Deteksi *Dead Stock* & *Near-Expire*
- **`near_expire`:** Jika `nearest_expiry_date - today <= near_expire_days` dan `stock_on_hand > 0`.
  - Prioritas `high` jika sisa hari $\le 14$: rekomendasikan diskon cuci gudang (*clearance*) 20%–40% atau *bundling* cepat.
- **`dead_stock`:** Jika `days_since_last_sale >= dead_stock_days` dan `stock_on_hand > 0`.
  - Rekomendasikan urutan: (1) uji promo/*bundling* 14 hari → (2) jika tetap tidak bergerak, ajukan retur ke *supplier* atau *delist_review*.

### 2.6 Aturan Anti-*Spam* Rekomendasi
Agar Manajer tidak lelah membaca terlalu banyak kartu saran:
- Jangan buat rekomendasi baru untuk `(product_id, rec_type)` yang masih berstatus `pending`.
- Hormati `cooldown_until` (default 7 hari setelah status `rejected`).
- Batasi tampilan ringkasan pagi maksimal **10 rekomendasi prioritas tertinggi** per kategori.

## 3. Rencana Implementasi MVP (Target 8 Minggu)

| Minggu | Fokus Utama | Keluaran (*Milestone*) |
| --- | --- | --- |
| **Minggu 1** | Finalisasi kolom ekspor POS & *setup* infrastruktur VPS/PostgreSQL | Sampel data POS bersih terverifikasi, repositori & skema DB aktif |
| **Minggu 2** | Autentikasi, RBAC 3 peran, CRUD master *supplier* & parameter global | Pengguna bisa login sesuai peran & mengatur ambang batas |
| **Minggu 3** | Modul ETL unggah CSV/Excel, validasi error, dan `daily_sales_summary` | Data POS berhasil masuk secara *idempotent* & log error berjalan |
| **Minggu 4** | Dashboard KPI utama (omzet, ABV, margin, *peak hours*) | Owner & Manajer bisa memantau kinerja penjualan harian |
| **Minggu 5** | Mesin aturan ABC-XYZ, *hero product*, ROP/*safety stock*, & *aging* | Rekomendasi otomatis muncul di tabel `recommendations` |
| **Minggu 6** | Alur persetujuan (`approved`/`modified`/`rejected`), `decision_logs`, & ekspor CSV/PDF | Manajer dapat menyetujui & Purchasing dapat mengunduh draf PO |
| **Minggu 7** | Modul eksperimen promo, evaluasi *uplift*, & aturan awal *bundling* | Tim dapat merancang dan mengukur efektivitas promo |
| **Minggu 8** | UAT bersama tim toko, perbaikan *bug*, pelatihan singkat, & *go-live* MVP | Aplikasi aktif dipakai harian untuk evaluasi mingguan |

## 4. Daftar Input yang Perlu Dilengkapi Sebelum Coding
- `[Nama Supermarket]` & jumlah cabang awal.
- Contoh file ekspor CSV/Excel dari aplikasi POS existing (minimal 1 minggu transaksi + daftar stok).
- Daftar `lead_time_days` dan `MOQ` untuk *supplier* utama.
- Target margin kotor per kategori produk.
- Kanal notifikasi harian pilihan (email atau WhatsApp gateway).
