# PRD & SRS — Decision Support System (DSS) Retail MVP

**Nama Sistem:** `[Nama Aplikasi DSS]` — Sistem Pendukung Keputusan Pertumbuhan Penjualan & Stok  
**Target Bisnis:** `[Nama Supermarket]` (supermarket baru berdiri dengan aplikasi POS existing)  
**Arsitektur:** Aplikasi web kustom berdiri sendiri (*standalone*, *loosely coupled* ke POS)  
**Versi Dokumen:** 1.0 (MVP)

## 1. Tujuan Bisnis & Ruang Lingkup Produk

### 1.1 Masalah yang Diselesaikan
Supermarket baru membutuhkan keputusan cepat untuk **meningkatkan penjualan** (menaikkan *basket size*, efektivitas promo, dan frekuensi belanja ulang) sekaligus menjaga arus kas dari kebocoran stok kosong (*out of stock*), barang tidak laku (*dead stock*), dan produk mendekati kedaluwarsa. Aplikasi POS existing difokuskan pada transaksi kasir sehingga belum menyediakan lapisan analisis dan rekomendasi keputusan yang lincah.

### 1.2 Target MVP
1. Mengubah data transaksi POS menjadi daftar tindakan prioritas harian yang mudah disetujui atau ditolak.
2. Memprioritaskan rekomendasi berdampak langsung pada omzet dan margin (produk *hero*, promo *bundling*, *cross-selling*).
3. Mencegah kekosongan barang laris dan mengurangi kerugian barang macet atau *near-expire*.
4. Menyediakan fondasi data bersih untuk analisis lanjutan saat riwayat transaksi telah terkumpul 6–12 bulan.

### 1.3 Ruang Lingkup MVP vs. Fase 2

| Kategori | Masuk MVP (Fase 1) | Ditunda ke Fase 2 |
| --- | --- | --- |
| **Integrasi POS** | Unggah CSV/Excel tervalidasi atau *pull* API terjadwal | Sinkronisasi *real-time* dua arah ke kasir |
| **Pertumbuhan Penjualan** | Evaluasi promo, deteksi *hero product*, saran *bundling* (aturan awal & Apriori opsional) | Personalisasi kupon per member & *dynamic pricing* harian |
| **Inventaris & Pengadaan** | Klasifikasi ABC-XYZ, perhitungan ROP & *safety stock*, *aging dead stock* | Pembuatan *Purchase Order* otomatis ke *supplier* tanpa persetujuan |
| **Prediksi** | Rata-rata bergerak (*moving average*) & penyesuaian *cold start* | *Machine learning forecasting* (ARIMA / Prophet / XGBoost) |
| **Notifikasi** | Ringkasan pagi harian via email/WhatsApp (opsional integrasi gateway) | Asisten tanya-jawab data berbasis AI (*copilot*) |

## 2. Pemangku Kepentingan & Matriks Hak Akses (RBAC)

Pada tahap MVP, 5 fungsi tim dipetakan ke **3 level akun** agar sesuai dengan struktur tim supermarket yang masih ramping.

| Level Akun MVP | Pemetaan Fungsi Tim | Tujuan Utama | Izin Akses Utama |
| --- | --- | --- | --- |
| **Owner / Admin** | Owner/Direktur + Admin IT | Memantau KPI bisnis, margin, dan konfigurasi sistem | Akses penuh: lihat seluruh laporan, setujui keputusan strategis, kelola pengguna & parameter global |
| **Manajer Toko** | Manajer Operasional + Marketing/Merchandising | Mengeksekusi strategi penjualan & menyetujui rekomendasi harian | Lihat dashboard, setujui/ubah/tolak rekomendasi, buat & evaluasi eksperimen promo |
| **Staff Purchasing / Data** | Tim Purchasing/Gudang + Admin Data | Menjaga pasokan barang & memastikan data POS masuk dengan bersih | Unggah/sinkronisasi data POS, kelola master *supplier*/*lead time*, ekspor draf *restock* |

*Catatan:* Kasir dan pramuniaga tidak diberikan akun DSS dan tetap bekerja pada aplikasi POS existing.

## 3. Kebutuhan Fungsional (*Functional Requirements*)

### 3.1 Autentikasi, Pengguna & Konfigurasi
- **FR-01:** Sistem menyediakan login berbasis email/username dan kata sandi terenkripsi dengan pembatasan akses sesuai 3 level peran (`owner_admin`, `store_manager`, `purchasing_staff`).
- **FR-02:** `owner_admin` dapat menambah, menonaktifkan, dan mengubah peran akun pengguna serta mencatat *audit log* login dan perubahan parameter.
- **FR-03:** `owner_admin` dapat mengatur parameter global DSS: ambang batas *dead stock* (default 30/60 hari), ambang batas *near-expire* (default 30 hari), target margin minimum, dan *service level* untuk *safety stock*.

### 3.2 Integrasi & Manajemen Data
- **FR-04:** Sistem menerima data transaksi penjualan, produk, dan stok dari POS existing melalui unggah file CSV/Excel atau endpoint penarikan API terjadwal.
- **FR-05:** Sistem memvalidasi format data sebelum masuk ke database analitik (deteksi kolom wajib, duplikasi nomor struk, nilai negatif tidak wajar, serta pemisahan transaksi *void* dan retur).
- **FR-06:** Sistem menampilkan riwayat sinkronisasi (`etl_sync_logs`) termasuk jumlah baris berhasil, gagal, dan detail kesalahan agar `purchasing_staff` dapat memperbaiki file sumber.
- **FR-07:** Sistem memungkinkan pembaruan data pelengkap yang umumnya tidak ada di POS kasir: *lead time supplier*, minimum order quantity (MOQ), dan tanggal kedaluwarsa per *batch* stok.

### 3.3 Mesin Rekomendasi & Pertumbuhan Penjualan
- **FR-08:** Sistem menghitung klasifikasi **ABC-XYZ** per SKU berdasarkan kontribusi omzet dan kestabilan permintaan harian.
- **FR-09:** Sistem mendeteksi daftar **produk *hero*** (frekuensi struk tinggi & margin sehat) dan produk **penarik *traffic*** yang layak dipromosikan atau ditempatkan di area strategis.
- **FR-10:** Sistem menghasilkan usulan **paket *bundling* / *cross-selling*** menggunakan aturan kategori pada fase awal (*cold start*) dan algoritma *Market Basket Analysis* (Apriori/FP-Growth) saat jumlah struk memenuhi ambang minimum.
- **FR-11:** Sistem menyediakan fitur pencatatan **eksperimen promo** (SKU, jenis diskon, periode, target margin) serta menghitung perubahan omzet (*promo uplift*) setelah periode berakhir.
- **FR-12:** Sistem menghitung **Reorder Point (ROP)** dan jumlah order yang disarankan per SKU saat stok aktual $\le \text{ROP}$, dengan mempertimbangkan MOQ *supplier*.
- **FR-13:** Sistem menandai SKU berstatus **dead stock** (tanpa penjualan melebihi ambang hari) dan **near-expire**, lalu memberi rekomendasi tindakan (diskon cuci gudang, *bundling* cepat, retur *supplier*, atau henti pesan).

### 3.4 Alur Persetujuan, Dashboard & Ekspor
- **FR-14:** Sistem menampilkan dashboard utama berisi KPI harian/mingguan: omzet, jumlah struk, rata-rata nilai struk (*average basket value*), margin kotor, rasio stok kosong, dan jam sibuk (*peak hours*).
- **FR-15:** Setiap rekomendasi memiliki status alur kerja: `pending`, `approved`, `modified`, `rejected`, dan `executed`, lengkap dengan kolom catatan alasan dari Manajer/Owner.
- **FR-16:** `purchasing_staff` dan `store_manager` dapat mengekspor draf daftar *restock* (per *supplier*) dan ringkasan promo ke format CSV atau PDF.
- **FR-17:** Sistem menyediakan notifikasi ringkas harian (in-app dan opsi kirim ringkasan ke email/WhatsApp) untuk daftar stok kritis, anomali margin, dan promo yang segera berakhir.

## 4. Kebutuhan Non-Fungsional (*Non-Functional Requirements*)

| Aspek | Target Minimum MVP |
| --- | --- |
| **Performa** | Halaman dashboard memuat dalam `< 3 detik` untuk data hingga 100.000 baris transaksi; proses ETL malam selesai `< 10 menit`. |
| **Keamanan** | Kata sandi di-hash (bcrypt/Argon2), komunikasi HTTPS, proteksi CSRF/SQL Injection, dan RBAC ketat di sisi *backend*. |
| **Ketersediaan & Isolasi** | Kegagalan pada aplikasi DSS tidak boleh memengaruhi uptime atau kecepatan aplikasi POS kasir. |
| **Kemudahan Pakai** | Antarmuka web responsif (nyaman di desktop manajer dan tablet/ponsel Owner) dengan bahasa Indonesia operasional yang jelas. |
| **Integritas Data** | Proses impor bersifat *idempotent* (impor ulang file periode sama tidak menggandakan omzet). |
| **Backup** | Backup otomatis database analitik setiap hari dengan retensi minimal 30 hari. |

## 5. User Stories Utama & Kriteria Penerimaan

1. **Sebagai Owner/Admin**, saya ingin melihat tren omzet, *average basket value*, dan margin kotor dibanding minggu sebelumnya, sehingga saya tahu apakah strategi toko benar-benar mendorong pertumbuhan.
   - *Acceptance Criteria:* Dashboard menampilkan angka periode berjalan, persentase perubahan, dan menandai penurunan margin di bawah target global dengan warna peringatan.
2. **Sebagai Manajer Toko**, saya ingin menyetujui, mengubah jumlah, atau menolak rekomendasi *restock* dan promo disertai alasan, sehingga keputusan terdokumentasi dan dapat dievaluasi kembali.
   - *Acceptance Criteria:* Perubahan status langsung tersimpan di `decision_logs` beserta ID pengguna, waktu, nilai rekomendasi awal, dan nilai final.
3. **Sebagai Manajer Toko (fungsi Marketing)**, saya ingin membandingkan performa penjualan sebelum dan selama promo berlangsung, sehingga saya bisa mengulang promo yang untung dan menghentikan promo yang hanya menggerus margin.
   - *Acceptance Criteria:* Halaman evaluasi promo menampilkan rata-rata penjualan harian pra-promo vs. selama promo, *uplift* (%), dan selisih laba kotor.
4. **Sebagai Staff Purchasing / Data**, saya ingin mengunggah file ekspor POS dan langsung melihat laporan jika ada baris yang gagal validasi, sehingga data analitik selalu akurat.
   - *Acceptance Criteria:* Sistem menolak baris tidak valid tanpa menggagalkan keseluruhan file yang bersih, dan menyediakan daftar baris error yang dapat diunduh.
