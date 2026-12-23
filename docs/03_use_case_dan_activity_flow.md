# Use Case & Alur Aktivitas — DSS Retail MVP

Dokumen ini memodelkan interaksi antara **3 level aktor MVP** dengan fitur inti aplikasi web DSS, lengkap dengan skenario utama dan *activity flow*.

## 1. Diagram Use Case

```mermaid
flowchart LR
    OWNER(["Owner / Admin"])
    MGR(["Manajer Toko"])
    STAFF(["Staff Purchasing / Data"])

    subgraph DSS["Aplikasi Web DSS Retail"]
        UC1["Login & Kelola Sesi"]
        UC2["Lihat Dashboard KPI & Peak Hours"]
        UC3["Kelola Pengguna & Parameter DSS"]
        UC4["Unggah / Sinkronisasi Data POS"]
        UC5["Pantau Log & Error ETL"]
        UC6["Kelola Master Supplier & Lead Time"]
        UC7["Tinjau & Putuskan Rekomendasi"]
        UC8["Kelola Eksperimen Promo & Evaluasi Uplift"]
        UC9["Ekspor Draf Restock & Laporan"]
        UC10["Terima Notifikasi Harian"]
    end

    OWNER --> UC1
    OWNER --> UC2
    OWNER --> UC3
    OWNER --> UC7
    OWNER --> UC8
    OWNER --> UC9
    OWNER --> UC10

    MGR --> UC1
    MGR --> UC2
    MGR --> UC7
    MGR --> UC8
    MGR --> UC9
    MGR --> UC10

    STAFF --> UC1
    STAFF --> UC4
    STAFF --> UC5
    STAFF --> UC6
    STAFF --> UC9
```

## 2. Spesifikasi Skenario Use Case Utama

### UC-04: Unggah / Sinkronisasi Data POS
- **Aktor:** Staff Purchasing / Data (atau *Owner / Admin*)
- **Prakondisi:** Pengguna telah login; file ekspor CSV/Excel dari POS tersedia (atau koneksi API aktif).
- **Alur Utama:**
  1. Pengguna membuka menu *Sinkronisasi Data* dan memilih file transaksi/stok harian.
  2. Sistem memetakan kolom file ke skema internal dan menjalankan validasi format.
  3. Sistem memisahkan baris `void`, menandai duplikasi, dan memuat data bersih ke database analitik.
  4. Sistem menjalankan pembaruan ringkasan harian (`daily_sales_summary`) dan memicu kalkulasi mesin rekomendasi DSS.
  5. Sistem menampilkan ringkasan hasil: total baris diproses, berhasil, dilewati, dan gagal.
- **Alur Alternatif:** Jika ditemukan baris tidak valid (mis. HPP kosong atau tanggal rusak), baris tersebut dicatat ke `etl_sync_logs` dan pengguna dapat mengunduh laporan error untuk perbaikan di file sumber.

### UC-07: Tinjau & Putuskan Rekomendasi
- **Aktor:** Manajer Toko, Owner / Admin
- **Prakondisi:** Mesin DSS telah menghasilkan minimal satu rekomendasi berstatus `pending`.
- **Alur Utama:**
  1. Pengguna membuka daftar rekomendasi terurut berdasarkan prioritas dampak (`high` → `low`) dan kategori (`restock`, `bundling`, `dead_stock`, `near_expire`).
  2. Pengguna membuka detail satu rekomendasi untuk melihat alasan angka (mis. rata-rata jual 7 hari, sisa stok, proyeksi margin, *lead time*).
  3. Pengguna memilih salah satu tindakan: **Setujui** (`approved`), **Ubah Nilai** (`modified`), atau **Tolak** (`rejected`).
  4. Pengguna mengisi catatan singkat (wajib jika diubah atau ditolak).
  5. Sistem memperbarui status rekomendasi dan merekam jejak audit ke `decision_logs`.
- **Pascakondisi:** Rekomendasi `approved`/`modified` masuk ke antrean ekspor draf PO (`restock`) atau draf eksperimen promo (`bundling`/diskon).

### UC-08: Kelola Eksperimen Promo & Evaluasi Uplift
- **Aktor:** Manajer Toko, Owner / Admin
- **Prakondisi:** Terdapat kandidat produk dari modul *hero product*, *bundling*, atau *dead stock*.
- **Alur Utama:**
  1. Pengguna membuat rencana promo baru (nama promo, jenis: diskon % / *bundling* / beli X gratis Y, SKU terlibat, periode tayang, target margin).
  2. Sistem menjalankan simulasi singkat estimasi margin kotor berdasarkan harga jual promo dan HPP saat ini.
  3. Setelah periode promo berjalan dan data POS masuk, sistem membandingkan performa harian pra-promo vs. selama promo.
  4. Pengguna melihat status hasil promo (*Berhasil / Netral / Menggerus Margin*) untuk menjadi dasar keputusan promo berikutnya.

## 3. Diagram Aktivitas — Siklus Rekomendasi Harian

```mermaid
flowchart TD
    START(["Mulai: Jadwal Malam / Unggah Manual"]) --> FETCH["Tarik & Validasi Data POS"]
    FETCH --> CHECK{"Data valid?"}
    CHECK -- "Sebagian Error" --> LOG["Catat Error ke etl_sync_logs & Simpan Baris Bersih"]
    CHECK -- "Semua Bersih" --> AGG["Perbarui daily_sales_summary"]
    LOG --> AGG
    AGG --> CALC["Jalankan Engine DSS (ABC-XYZ, ROP, Aging, Promo/Basket)"]
    CALC --> GEN["Buat Rekaman Rekomendasi (status: pending)"]
    GEN --> NOTIF["Kirim Ringkasan Pagi ke Manajer & Owner"]
    NOTIF --> REVIEW["Manajer Tinjau Rekomendasi di Dashboard"]
    REVIEW --> DEC{"Keputusan Manajer"}
    DEC -- "Setujui / Ubah" --> SAVE["Simpan ke decision_logs (approved/modified)"]
    DEC -- "Tolak" --> REJ["Simpan Alasan Penolakan (rejected + cooldown)"]
    SAVE --> ACT["Ekspor Draf PO / Eksekusi Promo di POS"]
    ACT --> END(["Selesai: Pantau Realisasi di Siklus Berikutnya"])
    REJ --> END
```
