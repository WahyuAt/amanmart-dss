# ERD & Skema Database Analitik — DSS Retail MVP

Database target: **PostgreSQL 14+** (terpisah dari database operasional POS existing).

## 1. Diagram Entity Relationship (ERD)

```mermaid
erDiagram
    roles ||--o{ users : "has"
    categories ||--o{ products : "groups"
    suppliers ||--o{ products : "supplies"

    sales_transactions ||--|{ sales_transaction_items : "contains"
    products ||--o{ sales_transaction_items : "sold_in"
    products ||--o{ daily_sales_summary : "summarized_in"
    products ||--o{ inventory_snapshots : "tracked_in"

    promos ||--o{ promo_items : "includes"
    products ||--o{ promo_items : "joined_in"

    products ||--o{ recommendations : "subject_of"
    recommendations ||--o{ decision_logs : "audited_by"
    users ||--o{ decision_logs : "decides"
    users ||--o{ etl_sync_logs : "triggers"

    roles {
        smallint id PK
        varchar code UK
        varchar name
    }
    users {
        uuid id PK
        smallint role_id FK
        varchar full_name
        varchar email UK
        varchar password_hash
        boolean is_active
    }
    categories {
        int id PK
        varchar name UK
        numeric target_margin_pct
    }
    suppliers {
        int id PK
        varchar code UK
        varchar name
        int lead_time_days
        int min_order_days
    }
    products {
        bigint id PK
        varchar sku UK
        varchar barcode
        varchar name
        int category_id FK
        int supplier_id FK
        numeric default_cost
        numeric default_price
        int moq
        varchar abc_class
        varchar xyz_class
        boolean is_active
    }
    sales_transactions {
        bigint id PK
        varchar source_receipt_no UK
        timestamptz transaction_at
        varchar status
        numeric gross_total
        numeric discount_total
        numeric net_total
    }
    sales_transaction_items {
        bigint id PK
        bigint transaction_id FK
        bigint product_id FK
        int line_index
        numeric qty
        numeric unit_price
        numeric unit_cost
        numeric discount_amount
        numeric line_total
    }
    daily_sales_summary {
        date sale_date PK
        bigint product_id PK
        numeric qty_sold
        int receipt_count
        numeric revenue_net
        numeric gross_profit
    }
    inventory_snapshots {
        bigint id PK
        date snapshot_date
        bigint product_id FK
        numeric stock_on_hand
        date nearest_expiry_date
        numeric days_since_last_sale
    }
    promos {
        bigint id PK
        varchar name
        varchar promo_type
        date start_date
        date end_date
        varchar status
        numeric target_margin_pct
    }
    promo_items {
        bigint promo_id PK
        bigint product_id PK
        numeric promo_price
        numeric discount_pct
    }
    recommendations {
        bigint id PK
        date rec_date
        varchar rec_type
        bigint product_id FK
        varchar priority
        varchar status
        numeric recommended_qty
        numeric expected_impact
        jsonb rationale_json
        date cooldown_until
    }
    decision_logs {
        bigint id PK
        bigint recommendation_id FK
        uuid decided_by FK
        varchar action
        numeric final_qty
        text reason
        timestamptz decided_at
    }
    etl_sync_logs {
        bigint id PK
        varchar source_type
        varchar file_name
        uuid triggered_by FK
        int rows_total
        int rows_success
        int rows_failed
        varchar status
        jsonb error_summary
        timestamptz started_at
        timestamptz finished_at
    }
```

## 2. DDL SQL Siap Pakai (PostgreSQL)

```sql
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- 1. Akses & Pengguna
CREATE TABLE roles (
    id SMALLSERIAL PRIMARY KEY,
    code VARCHAR(32) UNIQUE NOT NULL, -- owner_admin, store_manager, purchasing_staff
    name VARCHAR(80) NOT NULL
);

CREATE TABLE users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    role_id SMALLINT NOT NULL REFERENCES roles(id),
    full_name VARCHAR(120) NOT NULL,
    email VARCHAR(160) UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. Parameter Global Sistem
CREATE TABLE system_parameters (
    param_key VARCHAR(64) PRIMARY KEY,
    param_value JSONB NOT NULL,
    description TEXT,
    updated_by UUID REFERENCES users(id),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 3. Master Data Retail
CREATE TABLE categories (
    id SERIAL PRIMARY KEY,
    name VARCHAR(120) UNIQUE NOT NULL,
    target_margin_pct NUMERIC(5,2) NOT NULL DEFAULT 15.00
);

CREATE TABLE suppliers (
    id SERIAL PRIMARY KEY,
    code VARCHAR(50) UNIQUE NOT NULL,
    name VARCHAR(160) NOT NULL,
    contact_phone VARCHAR(40),
    lead_time_days INT NOT NULL DEFAULT 3 CHECK (lead_time_days >= 0),
    min_order_days INT NOT NULL DEFAULT 7 CHECK (min_order_days >= 1)
);

CREATE TABLE products (
    id BIGSERIAL PRIMARY KEY,
    sku VARCHAR(64) UNIQUE NOT NULL,
    barcode VARCHAR(64),
    name VARCHAR(200) NOT NULL,
    category_id INT REFERENCES categories(id),
    supplier_id INT REFERENCES suppliers(id),
    unit_name VARCHAR(32) NOT NULL DEFAULT 'pcs',
    default_cost NUMERIC(14,2) NOT NULL DEFAULT 0,
    default_price NUMERIC(14,2) NOT NULL DEFAULT 0,
    moq INT NOT NULL DEFAULT 1 CHECK (moq >= 1),
    is_perishable BOOLEAN NOT NULL DEFAULT FALSE,
    abc_class CHAR(1) CHECK (abc_class IN ('A','B','C')),
    xyz_class CHAR(1) CHECK (xyz_class IN ('X','Y','Z')),
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 4. Transaksi Penjualan (Hasil ETL dari POS)
CREATE TABLE sales_transactions (
    id BIGSERIAL PRIMARY KEY,
    source_receipt_no VARCHAR(80) UNIQUE NOT NULL,
    transaction_at TIMESTAMPTZ NOT NULL,
    status VARCHAR(20) NOT NULL CHECK (status IN ('completed','void','returned')),
    gross_total NUMERIC(14,2) NOT NULL DEFAULT 0,
    discount_total NUMERIC(14,2) NOT NULL DEFAULT 0,
    net_total NUMERIC(14,2) NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE sales_transaction_items (
    id BIGSERIAL PRIMARY KEY,
    transaction_id BIGINT NOT NULL REFERENCES sales_transactions(id) ON DELETE CASCADE,
    product_id BIGINT NOT NULL REFERENCES products(id),
    line_index INT NOT NULL,
    qty NUMERIC(12,3) NOT NULL,
    unit_price NUMERIC(14,2) NOT NULL,
    unit_cost NUMERIC(14,2),
    discount_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
    line_total NUMERIC(14,2) NOT NULL,
    UNIQUE (transaction_id, line_index)
);

-- 5. Ringkasan Harian & Snapshot Stok
CREATE TABLE daily_sales_summary (
    sale_date DATE NOT NULL,
    product_id BIGINT NOT NULL REFERENCES products(id),
    qty_sold NUMERIC(12,3) NOT NULL DEFAULT 0,
    receipt_count INT NOT NULL DEFAULT 0,
    revenue_net NUMERIC(14,2) NOT NULL DEFAULT 0,
    gross_profit NUMERIC(14,2) NOT NULL DEFAULT 0,
    PRIMARY KEY (sale_date, product_id)
);

CREATE TABLE inventory_snapshots (
    id BIGSERIAL PRIMARY KEY,
    snapshot_date DATE NOT NULL,
    product_id BIGINT NOT NULL REFERENCES products(id),
    stock_on_hand NUMERIC(12,3) NOT NULL,
    nearest_expiry_date DATE,
    days_since_last_sale INT,
    UNIQUE (snapshot_date, product_id)
);

-- 6. Eksperimen Promo & Evaluasi
CREATE TABLE promos (
    id BIGSERIAL PRIMARY KEY,
    name VARCHAR(160) NOT NULL,
    promo_type VARCHAR(32) NOT NULL CHECK (promo_type IN ('discount','bundle','buy_x_get_y','clearance')),
    start_date DATE NOT NULL,
    end_date DATE NOT NULL,
    status VARCHAR(24) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','active','completed','cancelled')),
    target_margin_pct NUMERIC(5,2),
    created_by UUID REFERENCES users(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE promo_items (
    promo_id BIGINT NOT NULL REFERENCES promos(id) ON DELETE CASCADE,
    product_id BIGINT NOT NULL REFERENCES products(id),
    promo_price NUMERIC(14,2) NOT NULL,
    discount_pct NUMERIC(5,2) NOT NULL DEFAULT 0,
    PRIMARY KEY (promo_id, product_id)
);

-- 7. Mesin Rekomendasi, Audit Keputusan & Log ETL
CREATE TABLE recommendations (
    id BIGSERIAL PRIMARY KEY,
    rec_date DATE NOT NULL,
    rec_type VARCHAR(32) NOT NULL CHECK (rec_type IN ('restock','dead_stock','near_expire','bundling','hero_promo','delist_review')),
    product_id BIGINT REFERENCES products(id),
    related_product_id BIGINT REFERENCES products(id), -- opsional untuk bundling
    priority VARCHAR(12) NOT NULL CHECK (priority IN ('high','medium','low')),
    status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','modified','rejected','executed')),
    recommended_qty NUMERIC(12,3),
    expected_impact NUMERIC(14,2), -- estimasi omzet atau nilai stok terselamatkan
    rationale_json JSONB NOT NULL, -- simpan metrik pendukung (ROP, ADS, margin, dll)
    cooldown_until DATE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE decision_logs (
    id BIGSERIAL PRIMARY KEY,
    recommendation_id BIGINT NOT NULL REFERENCES recommendations(id) ON DELETE CASCADE,
    decided_by UUID NOT NULL REFERENCES users(id),
    action VARCHAR(20) NOT NULL CHECK (action IN ('approved','modified','rejected','executed')),
    final_qty NUMERIC(12,3),
    reason TEXT,
    decided_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE etl_sync_logs (
    id BIGSERIAL PRIMARY KEY,
    source_type VARCHAR(24) NOT NULL CHECK (source_type IN ('csv_upload','api_pull','manual')),
    file_name VARCHAR(255),
    triggered_by UUID REFERENCES users(id),
    rows_total INT NOT NULL DEFAULT 0,
    rows_success INT NOT NULL DEFAULT 0,
    rows_failed INT NOT NULL DEFAULT 0,
    status VARCHAR(20) NOT NULL CHECK (status IN ('running','success','partial','failed')),
    error_summary JSONB,
    started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    finished_at TIMESTAMPTZ
);

-- Indeks Performa Kueri Utama
CREATE INDEX idx_tx_date ON sales_transactions (transaction_at);
CREATE INDEX idx_tx_items_product ON sales_transaction_items (product_id);
CREATE INDEX idx_daily_summary_date ON daily_sales_summary (sale_date);
CREATE INDEX idx_inv_date_product ON inventory_snapshots (snapshot_date, product_id);
CREATE INDEX idx_rec_status_priority ON recommendations (status, priority, rec_date DESC);

-- Data Awal Peran & Parameter Default
INSERT INTO roles (code, name) VALUES
    ('owner_admin', 'Owner / Admin IT'),
    ('store_manager', 'Manajer Toko / Operasional & Promo'),
    ('purchasing_staff', 'Staff Purchasing / Data');

INSERT INTO system_parameters (param_key, param_value, description) VALUES
    ('dead_stock_days', '45', 'Jumlah hari tanpa penjualan untuk flag dead stock'),
    ('near_expire_days', '30', 'Jumlah hari menjelang kedaluwarsa untuk alert'),
    ('service_level_z', '1.65', 'Faktor Z safety stock (~95% service level)'),
    ('mba_min_receipts', '3000', 'Minimum jumlah struk sebelum Apriori aktif otomatis'),
    ('reject_cooldown_days', '7', 'Hari jeda sebelum SKU yang ditolak direkomendasikan ulang');
```
