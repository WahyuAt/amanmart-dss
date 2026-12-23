/**
 * Amanmart DSS Retail MVP — Main SPA Controller
 * Implements all views, RBAC routing, interactive modals, promo simulator, ETL upload, and exports.
 */
(() => {
  const {
    setCachedToken,
    request,
    authUrl,
    formatIDR,
    formatNum,
    formatDateID,
    escapeHtml,
    toast,
  } = window.AmanmartAPI;
  const { renderRevenueTrend, renderPeakHours, renderAbcXyzMatrix } = window.AmanmartCharts;

  const state = {
    user: null,
    route: 'dashboard',
    dashboardDays: 7,
    recFilter: { rec_type: 'all', priority: 'all', status: 'all', search: '', morning_cap: false },
    masterTab: 'products',
    settingsTab: 'parameters',
    poIncludePending: false,
    pendingCount: 0,
    productsCache: [],
    suppliersCache: [],
    categoriesCache: [],
    lastEtlResult: null,
  };

  // ===========================================================================
  // ICONS & LABELS
  // ===========================================================================
  const ICONS = {
    dashboard: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="7" height="9" rx="1"/><rect x="14" y="3" width="7" height="5" rx="1"/><rect x="14" y="12" width="7" height="9" rx="1"/><rect x="3" y="16" width="7" height="5" rx="1"/></svg>',
    recs: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/></svg>',
    promos: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"/><line x1="7" y1="7" x2="7.01" y2="7"/></svg>',
    etl: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>',
    master: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/></svg>',
    exports: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
    settings: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>',
  };

  const REC_TYPE_LABEL = {
    restock: 'Restock (ROP)',
    hero_promo: 'Hero Product',
    bundling: 'Bundling / Cross-Sell',
    near_expire: 'Near-Expire',
    dead_stock: 'Dead Stock',
    delist_review: 'Retur / Delist Review',
  };

  const STATUS_LABEL = {
    pending: 'Menunggu Keputusan',
    approved: 'Disetujui',
    modified: 'Diubah & Disetujui',
    rejected: 'Ditolak',
    executed: 'Dieksekusi',
    draft: 'Draf',
    active: 'Aktif',
    completed: 'Selesai',
    cancelled: 'Dibatalkan',
  };

  const PROMO_TYPE_LABEL = {
    discount: 'Diskon %',
    bundle: 'Paket Bundling',
    buy_x_get_y: 'Beli X Gratis Y',
    clearance: 'Cuci Gudang (Clearance)',
  };

  const ROUTE_META = {
    dashboard: {
      title: 'Dashboard Utama',
      subtitle: 'KPI pertumbuhan penjualan, margin kotor, jam sibuk, dan kesehatan stok Amanmart',
      roles: ['owner_admin', 'store_manager', 'purchasing_staff'],
    },
    recommendations: {
      title: 'Rekomendasi Keputusan DSS',
      subtitle: 'Daftar tindakan prioritas harian berbasis ROP, ABC-XYZ, Hero Product, Bundling & Aging',
      roles: ['owner_admin', 'store_manager', 'purchasing_staff'],
    },
    promos: {
      title: 'Eksperimen Promo & Evaluasi Uplift',
      subtitle: 'Simulasi margin kotor pra-tayang dan perbandingan performa penjualan pra-promo vs promo',
      roles: ['owner_admin', 'store_manager', 'purchasing_staff'],
    },
    etl: {
      title: 'Sinkronisasi Data POS (ETL)',
      subtitle: 'Unggah CSV/Excel POS tervalidasi, pemicu sinkronisasi API, dan pantau log error secara idempotent',
      roles: ['owner_admin', 'purchasing_staff'],
    },
    master: {
      title: 'Master Produk, Batch Stok & Supplier',
      subtitle: 'Kelola MOQ, HPP, stok on-hand, tanggal kedaluwarsa batch, lead time supplier, dan target margin',
      roles: ['owner_admin', 'store_manager', 'purchasing_staff'],
    },
    exports: {
      title: 'Draf Purchase Order (Restock)',
      subtitle: 'Rekapitulasi belanja per supplier dari rekomendasi restock yang disetujui — siap ekspor CSV / PDF',
      roles: ['owner_admin', 'store_manager', 'purchasing_staff'],
    },
    settings: {
      title: 'Pengaturan Sistem, Pengguna & Audit',
      subtitle: 'Konfigurasi ambang batas global DSS, manajemen akun 3 peran RBAC, dan audit log',
      roles: ['owner_admin'],
    },
  };

  // ===========================================================================
  // MODAL HELPERS
  // ===========================================================================
  function openModal({ title, bodyHtml, footerHtml = '', large = false, onMount = null }) {
    const root = document.getElementById('modal-root');
    const dialog = document.getElementById('modal-dialog');
    dialog.classList.toggle('modal-lg', Boolean(large));
    document.getElementById('modal-title').textContent = title;
    document.getElementById('modal-body').innerHTML = bodyHtml;
    document.getElementById('modal-footer').innerHTML = footerHtml;
    root.classList.remove('hidden');
    if (onMount) onMount();
  }

  function closeModal() {
    document.getElementById('modal-root').classList.add('hidden');
  }

  // ===========================================================================
  // AUTH & SHELL LIFECYCLE
  // ===========================================================================
  function showLogin() {
    document.getElementById('login-view').classList.remove('hidden');
    document.getElementById('app-shell').classList.add('hidden');
  }

  function showApp() {
    document.getElementById('login-view').classList.add('hidden');
    document.getElementById('app-shell').classList.remove('hidden');
    renderUserCard();
    renderSidebarNav();
    loadNotifications();
    navigate(state.route);
  }

  function renderUserCard() {
    const u = state.user;
    if (!u) return;
    const initials = u.full_name
      .split(' ')
      .filter(Boolean)
      .slice(0, 2)
      .map((w) => w[0].toUpperCase())
      .join('');
    document.getElementById('user-avatar').textContent = initials || 'AM';
    document.getElementById('user-name').textContent = u.full_name;
    document.getElementById('user-role').textContent = u.role_name;
  }

  function renderSidebarNav() {
    const role = state.user?.role_code;
    const navItems = [
      { section: 'Analitik & Keputusan' },
      { id: 'dashboard', label: 'Dashboard Utama', icon: ICONS.dashboard },
      { id: 'recommendations', label: 'Rekomendasi DSS', icon: ICONS.recs, badge: true },
      { id: 'promos', label: 'Eksperimen Promo', icon: ICONS.promos },
      { section: 'Operasional & Data' },
      { id: 'etl', label: 'Sinkronisasi POS (ETL)', icon: ICONS.etl },
      { id: 'master', label: 'Produk, Stok & Supplier', icon: ICONS.master },
      { id: 'exports', label: 'Draf PO Restock', icon: ICONS.exports },
      { section: 'Administrasi', onlyRole: 'owner_admin' },
      { id: 'settings', label: 'Pengaturan & Pengguna', icon: ICONS.settings },
    ];

    const navEl = document.getElementById('sidebar-nav');
    navEl.innerHTML = navItems
      .map((item) => {
        if (item.section) {
          if (item.onlyRole && item.onlyRole !== role) return '';
          return `<div class="nav-section-label">${escapeHtml(item.section)}</div>`;
        }
        const meta = ROUTE_META[item.id];
        if (!meta.roles.includes(role)) return '';
        const isActive = state.route === item.id;
        const badgeHtml =
          item.badge && state.pendingCount > 0
            ? `<span class="nav-badge" id="nav-pending-badge">${state.pendingCount}</span>`
            : '';
        return `
          <button type="button" class="nav-item ${isActive ? 'active' : ''}" data-route="${item.id}">
            ${item.icon}
            <span>${escapeHtml(item.label)}</span>
            ${badgeHtml}
          </button>
        `;
      })
      .join('');

    navEl.querySelectorAll('.nav-item').forEach((btn) => {
      btn.addEventListener('click', () => {
        closeMobileSidebar();
        navigate(btn.dataset.route);
      });
    });
  }

  function closeMobileSidebar() {
    document.getElementById('sidebar').classList.remove('open');
    document.getElementById('sidebar-backdrop').classList.add('hidden');
  }

  function navigate(route) {
    const role = state.user?.role_code;
    if (!ROUTE_META[route] || !ROUTE_META[route].roles.includes(role)) {
      route = 'dashboard';
    }
    state.route = route;
    const meta = ROUTE_META[route];
    document.getElementById('page-title').textContent = meta.title;
    document.getElementById('page-subtitle').textContent = meta.subtitle;
    renderSidebarNav();

    const container = document.getElementById('view-container');
    container.innerHTML = '<div class="loading-state">Memuat data Amanmart DSS...</div>';

    switch (route) {
      case 'dashboard':
        renderDashboardView();
        break;
      case 'recommendations':
        renderRecommendationsView();
        break;
      case 'promos':
        renderPromosView();
        break;
      case 'etl':
        renderEtlView();
        break;
      case 'master':
        renderMasterView();
        break;
      case 'exports':
        renderExportsView();
        break;
      case 'settings':
        renderSettingsView();
        break;
    }
  }

  async function loadNotifications() {
    try {
      const data = await request('/api/v1/notifications');
      const badge = document.getElementById('notif-badge');
      if (data.unread_count > 0) {
        badge.textContent = data.unread_count;
        badge.classList.remove('hidden');
      } else {
        badge.classList.add('hidden');
      }
      const listEl = document.getElementById('notif-list');
      if (!data.notifications.length) {
        listEl.innerHTML = '<div class="empty-state" style="padding:24px">Tidak ada peringatan baru.</div>';
        return;
      }
      listEl.innerHTML = data.notifications
        .map(
          (n) => `
          <div class="notif-item ${n.is_read ? '' : 'unread'}">
            <div class="notif-item-top">
              <span class="badge badge-${n.severity === 'high' ? 'high' : n.severity === 'warning' ? 'warn' : 'info'}">${escapeHtml(n.category.replace('_', ' '))}</span>
              ${!n.is_read ? `<button class="btn btn-ghost btn-xs notif-read-btn" data-id="${n.id}">Tandai dibaca</button>` : '<span class="text-muted" style="font-size:11px">Dibaca</span>'}
            </div>
            <div class="fw-700" style="font-size:13px">${escapeHtml(n.title)}</div>
            <div class="text-secondary" style="font-size:12px">${escapeHtml(n.message)}</div>
          </div>
        `
        )
        .join('');
      listEl.querySelectorAll('.notif-read-btn').forEach((btn) => {
        btn.addEventListener('click', async () => {
          await request(`/api/v1/notifications/${btn.dataset.id}/read`, { method: 'PATCH' });
          loadNotifications();
        });
      });
    } catch {
      // ignore silently
    }
  }

  // ===========================================================================
  // VIEW 1: DASHBOARD UTAMA
  // ===========================================================================
  async function renderDashboardView() {
    const container = document.getElementById('view-container');
    try {
      const data = await request(`/api/v1/dashboard/summary?days=${state.dashboardDays}`);
      const k = data.kpis;
      const cs = data.cold_start;

      // Update topbar cold-start chip & sidebar pending badge
      const chip = document.getElementById('cold-start-chip');
      chip.textContent = cs.label;
      chip.classList.remove('hidden');

      state.pendingCount = Object.values(data.pending_by_type || {}).reduce((a, b) => a + b, 0);
      renderSidebarNav();

      const fmtDelta = (v, suffix = '%') => {
        const cls = v > 0 ? 'delta-up' : v < 0 ? 'delta-down' : 'text-muted';
        const arrow = v > 0 ? '▲' : v < 0 ? '▼' : '•';
        return `<span class="${cls}">${arrow} ${v > 0 ? '+' : ''}${formatNum(v, 1)}${suffix}</span>`;
      };

      container.innerHTML = `
        <div class="toolbar">
          <div class="toolbar-group">
            <span class="text-secondary fw-600">Periode Analisis:</span>
            <div class="segmented" id="dash-period-seg">
              ${[7, 14, 30, 45]
                .map(
                  (d) =>
                    `<button type="button" class="${state.dashboardDays === d ? 'active' : ''}" data-days="${d}">${d} Hari</button>`
                )
                .join('')}
            </div>
            <span class="text-muted" style="font-size:12.5px">(${formatDateID(data.period_range.start)} – ${formatDateID(data.period_range.end)})</span>
          </div>
          <div class="toolbar-group">
            <button type="button" class="btn btn-soft btn-sm" id="dash-go-recs">Tinjau ${state.pendingCount} Rekomendasi Pending →</button>
          </div>
        </div>

        <!-- Cold Start Readiness Banner -->
        <div class="phase-banner">
          <div>
            <div class="fw-700" style="font-size:13.5px;color:var(--brand-primary)">${escapeHtml(cs.label)}</div>
            <div class="text-secondary" style="font-size:12.5px">${escapeHtml(cs.description)}</div>
          </div>
          <div class="phase-progress-wrap">
            <div style="display:flex;justify-content:space-between;gap:14px;font-size:11.5px;font-weight:600;">
              <span>Menuju Apriori Penuh</span>
              <span class="tabular">${formatNum(cs.total_receipts)} / ${formatNum(cs.mba_min_receipts)} struk (${cs.progress_to_mba_pct}%)</span>
            </div>
            <div class="progress-track">
              <div class="progress-fill" style="width:${cs.progress_to_mba_pct}%"></div>
            </div>
          </div>
        </div>

        <!-- 6 Core KPI Cards -->
        <section class="kpi-grid" aria-label="Indikator Kinerja Utama">
          <div class="kpi-card">
            <div class="kpi-label"><span>Omzet Bersih</span><span class="badge badge-success">Completed</span></div>
            <div class="kpi-value">${formatIDR(k.revenue.value)}</div>
            <div class="kpi-meta">${fmtDelta(k.revenue.delta_pct)} vs periode sebelumnya (${formatIDR(k.revenue.previous)})</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label"><span>Jumlah Struk &amp; ABV</span><span class="badge badge-info">Basket</span></div>
            <div class="kpi-value">${formatIDR(k.abv.value)}</div>
            <div class="kpi-meta">${fmtDelta(k.abv.delta_pct)} ABV · <strong>${formatNum(k.receipts.value)}</strong> struk (${fmtDelta(k.receipts.delta_pct)})</div>
          </div>
          <div class="kpi-card ${k.gross_margin_pct.is_below_target ? 'kpi-alert' : ''}">
            <div class="kpi-label">
              <span>Margin Kotor (Gross Margin)</span>
              ${k.gross_margin_pct.is_below_target ? '<span class="badge badge-danger">Di Bawah Target</span>' : '<span class="badge badge-success">Sehat</span>'}
            </div>
            <div class="kpi-value">${formatNum(k.gross_margin_pct.value, 2)}%</div>
            <div class="kpi-meta">Target global ≥ <strong>${formatNum(k.gross_margin_pct.target_pct, 1)}%</strong> · ${fmtDelta(k.gross_margin_pct.delta_pct, ' pp')}</div>
          </div>
          <div class="kpi-card ${k.stockout_risk_rate.zero_class_a > 0 ? 'kpi-alert' : ''}">
            <div class="kpi-label">
              <span>Stockout Risk Rate (Kelas A)</span>
              ${k.stockout_risk_rate.zero_class_a > 0 ? '<span class="badge badge-danger">Perlu Restock</span>' : '<span class="badge badge-success">Aman</span>'}
            </div>
            <div class="kpi-value">${formatNum(k.stockout_risk_rate.value, 1)}%</div>
            <div class="kpi-meta"><strong>${k.stockout_risk_rate.zero_class_a}</strong> dari ${k.stockout_risk_rate.total_class_a} SKU Kelas A berstok 0</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label"><span>Nilai Modal Dead Stock</span><span class="badge badge-warn">≥ ${k.dead_stock_value.threshold_days} Hari</span></div>
            <div class="kpi-value">${formatIDR(k.dead_stock_value.value)}</div>
            <div class="kpi-meta"><strong>${k.dead_stock_value.sku_count} SKU</strong> mengendap tanpa penjualan</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label"><span>Rekomendasi Menunggu</span><span class="badge badge-pending">Aksi Harian</span></div>
            <div class="kpi-value">${formatNum(state.pendingCount)} <span style="font-size:14px;font-weight:600;color:var(--text-muted)">item</span></div>
            <div class="kpi-meta">Restock: <strong>${data.pending_by_type.restock || 0}</strong> · Expire: <strong>${data.pending_by_type.near_expire || 0}</strong> · Bundling: <strong>${data.pending_by_type.bundling || 0}</strong></div>
          </div>
        </section>

        <!-- Charts Row 1 -->
        <div class="grid-main-side">
          <section class="card">
            <div class="card-header">
              <div>
                <h2 class="card-title">Tren Omzet &amp; Laba Kotor Harian</h2>
                <p class="card-subtitle">Arahkan kursor pada grafik untuk melihat rincian harian</p>
              </div>
              <div class="chart-legend">
                <span><span class="legend-dot" style="background:#007A33"></span>Omzet Bersih</span>
                <span><span class="legend-dot" style="background:#7CC22B"></span>Laba Kotor</span>
              </div>
            </div>
            <div id="chart-rev-trend" class="chart-box"></div>
          </section>

          <section class="card">
            <div class="card-header">
              <div>
                <h2 class="card-title">Jam Sibuk Transaksi (Peak Hours)</h2>
                <p class="card-subtitle">Distribusi jumlah struk per jam · hijau tua = jam puncak</p>
              </div>
            </div>
            <div id="chart-peak-hours" class="chart-box"></div>
          </section>
        </div>

        <!-- Row 2: ABC-XYZ Matrix & Category Margin -->
        <div class="grid-2">
          <section class="card">
            <div class="card-header">
              <div>
                <h2 class="card-title">Matriks Klasifikasi ABC-XYZ</h2>
                <p class="card-subtitle">Kontribusi omzet (A: 80%, B: 15%, C: 5%) vs kestabilan permintaan (CV)</p>
              </div>
            </div>
            <div id="chart-abc-xyz"></div>
          </section>

          <section class="card">
            <div class="card-header">
              <div>
                <h2 class="card-title">Performa &amp; Margin per Kategori</h2>
                <p class="card-subtitle">Perbandingan margin aktual terhadap target margin kategori</p>
              </div>
            </div>
            <div class="cat-list">
              ${data.categories
                .map((c) => {
                  const below = c.margin_pct < c.target_margin_pct;
                  const barW = Math.min(100, Math.max(4, c.margin_pct * 3));
                  return `
                    <div>
                      <div class="cat-row-top">
                        <span class="fw-600">${escapeHtml(c.category_name)}</span>
                        <span class="tabular">
                          <strong>${formatIDR(c.revenue)}</strong> ·
                          <span class="${below ? 'text-warn fw-700' : 'text-success fw-700'}">${formatNum(c.margin_pct, 1)}%</span>
                          <span class="text-muted">(target ${formatNum(c.target_margin_pct, 0)}%)</span>
                        </span>
                      </div>
                      <div class="cat-bar-track">
                        <div class="cat-bar-fill ${below ? 'warn' : ''}" style="width:${barW}%"></div>
                      </div>
                    </div>
                  `;
                })
                .join('')}
            </div>
          </section>
        </div>

        <!-- Top Priority Action Queue -->
        <section class="card">
          <div class="card-header">
            <div>
              <h2 class="card-title">Prioritas Tindakan Hari Ini (Top Pending)</h2>
              <p class="card-subtitle">Rekomendasi berdampak bisnis terbesar yang menunggu persetujuan</p>
            </div>
            <button type="button" class="btn btn-secondary btn-sm" id="dash-see-all-recs">Lihat Semua Rekomendasi</button>
          </div>
          <div class="table-wrap">
            <table class="data-table">
              <thead>
                <tr>
                  <th>Kategori</th>
                  <th>Produk</th>
                  <th>Prioritas</th>
                  <th>Ringkasan Rekomendasi</th>
                  <th class="text-right">Estimasi Dampak</th>
                  <th class="text-right">Aksi</th>
                </tr>
              </thead>
              <tbody>
                ${
                  data.top_recommendations.length
                    ? data.top_recommendations
                        .map(
                          (r) => `
                        <tr>
                          <td><span class="badge badge-info">${escapeHtml(REC_TYPE_LABEL[r.rec_type] || r.rec_type)}</span></td>
                          <td>
                            <div class="fw-700">${escapeHtml(r.product_name || '-')}</div>
                            <div class="text-muted" style="font-size:11.5px">${escapeHtml(r.sku || '')}${r.related_product_name ? ` + ${escapeHtml(r.related_product_name)}` : ''}</div>
                          </td>
                          <td><span class="badge badge-${r.priority}">${r.priority.toUpperCase()}</span></td>
                          <td style="max-width:340px;font-size:12.5px" class="text-secondary">${escapeHtml(r.rationale?.suggested_action || r.rationale?.summary || '-')}</td>
                          <td class="text-right tabular fw-700">${formatIDR(r.expected_impact)}</td>
                          <td class="text-right">
                            <button type="button" class="btn btn-soft btn-xs open-rec-detail" data-id="${r.id}">Tinjau</button>
                          </td>
                        </tr>
                      `
                        )
                        .join('')
                    : '<tr><td colspan="6" class="empty-state">Semua rekomendasi hari ini sudah ditindaklanjuti.</td></tr>'
                }
              </tbody>
            </table>
          </div>
        </section>
      `;

      renderRevenueTrend(document.getElementById('chart-rev-trend'), data.daily_trend);
      renderPeakHours(document.getElementById('chart-peak-hours'), data.peak_hours);
      renderAbcXyzMatrix(document.getElementById('chart-abc-xyz'), data.abc_xyz_matrix);

      document.querySelectorAll('#dash-period-seg button').forEach((btn) => {
        btn.addEventListener('click', () => {
          state.dashboardDays = Number(btn.dataset.days);
          renderDashboardView();
        });
      });
      document.getElementById('dash-go-recs')?.addEventListener('click', () => navigate('recommendations'));
      document.getElementById('dash-see-all-recs')?.addEventListener('click', () => navigate('recommendations'));
      container.querySelectorAll('.open-rec-detail').forEach((btn) => {
        btn.addEventListener('click', () => openRecommendationModal(btn.dataset.id, () => renderDashboardView()));
      });
    } catch (err) {
      container.innerHTML = `<div class="form-alert">Gagal memuat dashboard: ${escapeHtml(err.message)}</div>`;
    }
  }

  // ===========================================================================
  // VIEW 2: REKOMENDASI KEPUTUSAN DSS
  // ===========================================================================
  async function renderRecommendationsView() {
    const container = document.getElementById('view-container');
    const f = state.recFilter;
    const params = new URLSearchParams();
    if (f.rec_type !== 'all') params.set('rec_type', f.rec_type);
    if (f.priority !== 'all') params.set('priority', f.priority);
    if (f.status !== 'all') params.set('status', f.status);
    if (f.search) params.set('search', f.search);
    if (f.morning_cap) params.set('morning_cap', 'true');

    try {
      const data = await request(`/api/v1/recommendations?${params.toString()}`);
      const canDecide = ['owner_admin', 'store_manager'].includes(state.user.role_code);
      const recs = data.recommendations || [];
      const sum = data.summary_by_status || {};
      state.pendingCount = sum.pending || 0;
      renderSidebarNav();

      const catTabs = [
        ['all', 'Semua'],
        ['restock', 'Restock (ROP)'],
        ['hero_promo', 'Hero Product'],
        ['bundling', 'Bundling'],
        ['near_expire', 'Near-Expire'],
        ['dead_stock', 'Dead Stock'],
        ['delist_review', 'Delist Review'],
      ];

      container.innerHTML = `
        <div class="tabs" id="rec-cat-tabs">
          ${catTabs
            .map(
              ([code, label]) =>
                `<button type="button" class="tab-btn ${f.rec_type === code ? 'active' : ''}" data-type="${code}">${label}</button>`
            )
            .join('')}
        </div>

        <div class="toolbar">
          <div class="toolbar-group">
            <input type="text" id="rec-search" placeholder="Cari SKU, nama produk, supplier..." value="${escapeHtml(f.search)}" style="width:240px" />
            <select id="rec-priority" style="width:155px">
              <option value="all" ${f.priority === 'all' ? 'selected' : ''}>Semua Prioritas</option>
              <option value="high" ${f.priority === 'high' ? 'selected' : ''}>Prioritas High</option>
              <option value="medium" ${f.priority === 'medium' ? 'selected' : ''}>Prioritas Medium</option>
              <option value="low" ${f.priority === 'low' ? 'selected' : ''}>Prioritas Low</option>
            </select>
            <select id="rec-status" style="width:185px">
              <option value="all" ${f.status === 'all' ? 'selected' : ''}>Semua Status (${Object.values(sum).reduce((a, b) => a + b, 0)})</option>
              <option value="pending" ${f.status === 'pending' ? 'selected' : ''}>Menunggu (${sum.pending || 0})</option>
              <option value="approved" ${f.status === 'approved' ? 'selected' : ''}>Disetujui (${sum.approved || 0})</option>
              <option value="modified" ${f.status === 'modified' ? 'selected' : ''}>Diubah (${sum.modified || 0})</option>
              <option value="executed" ${f.status === 'executed' ? 'selected' : ''}>Dieksekusi (${sum.executed || 0})</option>
              <option value="rejected" ${f.status === 'rejected' ? 'selected' : ''}>Ditolak (${sum.rejected || 0})</option>
            </select>
          </div>
          <div class="toolbar-group">
            <label style="display:inline-flex;align-items:center;gap:6px;font-size:12.5px;font-weight:600;color:var(--text-secondary);cursor:pointer">
              <input type="checkbox" id="rec-morning-cap" ${f.morning_cap ? 'checked' : ''} />
              Mode Ringkasan Pagi (Maks. 10/kategori)
            </label>
          </div>
        </div>

        ${!canDecide ? '<div class="phase-banner" style="border-left-color:#1D5FA7"><div><strong>Mode Lihat Saja (Staff Purchasing / Data):</strong> Persetujuan atau penolakan rekomendasi dilakukan oleh <em>Manajer Toko</em> atau <em>Owner/Admin</em>. Anda tetap dapat mengekspor draf PO dari rekomendasi yang disetujui.</div></div>' : ''}

        <div class="rec-list">
          ${
            recs.length
              ? recs.map((r) => renderRecommendationCard(r, canDecide)).join('')
              : '<div class="card empty-state">Tidak ada rekomendasi yang sesuai filter saat ini.</div>'
          }
        </div>
      `;

      document.querySelectorAll('#rec-cat-tabs .tab-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
          state.recFilter.rec_type = btn.dataset.type;
          renderRecommendationsView();
        });
      });

      let searchTimer;
      document.getElementById('rec-search').addEventListener('input', (e) => {
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => {
          state.recFilter.search = e.target.value;
          renderRecommendationsView();
        }, 250);
      });
      document.getElementById('rec-priority').addEventListener('change', (e) => {
        state.recFilter.priority = e.target.value;
        renderRecommendationsView();
      });
      document.getElementById('rec-status').addEventListener('change', (e) => {
        state.recFilter.status = e.target.value;
        renderRecommendationsView();
      });
      document.getElementById('rec-morning-cap').addEventListener('change', (e) => {
        state.recFilter.morning_cap = e.target.checked;
        renderRecommendationsView();
      });

      container.querySelectorAll('.btn-open-rec').forEach((btn) => {
        btn.addEventListener('click', () => openRecommendationModal(btn.dataset.id, () => renderRecommendationsView()));
      });
      container.querySelectorAll('.btn-quick-approve').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const id = btn.dataset.id;
          try {
            await request(`/api/v1/recommendations/${id}/decide`, {
              method: 'PATCH',
              body: { action: 'approved', reason: 'Disetujui cepat dari daftar rekomendasi harian.' },
            });
            toast('Rekomendasi disetujui dan dicatat ke decision_logs.', 'success');
            renderRecommendationsView();
          } catch (err) {
            toast(err.message, 'error');
          }
        });
      });
      container.querySelectorAll('.btn-make-promo').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const id = btn.dataset.id;
          try {
            const res = await request(`/api/v1/recommendations/${id}/create-promo`, { method: 'POST' });
            toast(res.message, 'success');
            renderRecommendationsView();
          } catch (err) {
            toast(err.message, 'error');
          }
        });
      });
    } catch (err) {
      container.innerHTML = `<div class="form-alert">Gagal memuat rekomendasi: ${escapeHtml(err.message)}</div>`;
    }
  }

  function renderRecommendationCard(r, canDecide) {
    const rat = r.rationale || {};
    let metricsHtml = '';
    if (r.rec_type === 'restock') {
      metricsHtml = `
        <div class="rec-metric-item"><span class="rec-metric-label">Stok Saat Ini</span><span class="rec-metric-val ${rat.stock_on_hand <= 0 ? 'text-danger' : ''}">${formatNum(rat.stock_on_hand)} ${escapeHtml(r.unit_name || '')}</span></div>
        <div class="rec-metric-item"><span class="rec-metric-label">ROP / Safety Stock</span><span class="rec-metric-val">${formatNum(rat.rop, 1)} / ${formatNum(rat.safety_stock, 1)}</span></div>
        <div class="rec-metric-item"><span class="rec-metric-label">ADS (30h)</span><span class="rec-metric-val">${formatNum(rat.ads, 2)}/hari</span></div>
        <div class="rec-metric-item"><span class="rec-metric-label">Lead Time / MOQ</span><span class="rec-metric-val">${rat.lead_time_days} hari / ${rat.moq}</span></div>
        <div class="rec-metric-item"><span class="rec-metric-label">Saran Order</span><span class="rec-metric-val text-success">${formatNum(r.final_qty || r.recommended_qty)} ${escapeHtml(r.unit_name || '')}</span></div>
        <div class="rec-metric-item"><span class="rec-metric-label">Estimasi Nilai PO</span><span class="rec-metric-val">${formatIDR(rat.est_po_cost)}</span></div>
      `;
    } else if (r.rec_type === 'near_expire') {
      metricsHtml = `
        <div class="rec-metric-item"><span class="rec-metric-label">Tanggal Kedaluwarsa</span><span class="rec-metric-val text-danger">${formatDateID(rat.nearest_expiry_date)} (${rat.days_to_expiry} hari)</span></div>
        <div class="rec-metric-item"><span class="rec-metric-label">Sisa Stok Batch</span><span class="rec-metric-val">${formatNum(rat.stock_on_hand)} ${escapeHtml(r.unit_name || '')}</span></div>
        <div class="rec-metric-item"><span class="rec-metric-label">Modal Berisiko</span><span class="rec-metric-val text-danger">${formatIDR(rat.at_risk_cost_value)}</span></div>
        <div class="rec-metric-item"><span class="rec-metric-label">Saran Diskon</span><span class="rec-metric-val">${rat.suggested_discount_pct}%</span></div>
      `;
    } else if (r.rec_type === 'dead_stock' || r.rec_type === 'delist_review') {
      metricsHtml = `
        <div class="rec-metric-item"><span class="rec-metric-label">Tanpa Penjualan</span><span class="rec-metric-val text-danger">${rat.days_since_last_sale} hari</span></div>
        <div class="rec-metric-item"><span class="rec-metric-label">Stok Mengendap</span><span class="rec-metric-val">${formatNum(rat.stock_on_hand)} ${escapeHtml(r.unit_name || '')}</span></div>
        <div class="rec-metric-item"><span class="rec-metric-label">Modal Mengendap</span><span class="rec-metric-val text-warn">${formatIDR(rat.tied_capital_value)}</span></div>
      `;
    } else if (r.rec_type === 'bundling') {
      metricsHtml = `
        <div class="rec-metric-item"><span class="rec-metric-label">Metode</span><span class="rec-metric-val">${escapeHtml(rat.method || '-')}</span></div>
        <div class="rec-metric-item"><span class="rec-metric-label">Harga Paket Saran</span><span class="rec-metric-val text-success">${formatIDR(rat.suggested_bundle_price)}</span></div>
        <div class="rec-metric-item"><span class="rec-metric-label">Proyeksi Margin</span><span class="rec-metric-val">${formatNum(rat.projected_bundle_margin_pct, 1)}%</span></div>
        ${rat.lift ? `<div class="rec-metric-item"><span class="rec-metric-label">Confidence / Lift</span><span class="rec-metric-val">${formatNum(rat.confidence * 100, 0)}% / ${rat.lift}x</span></div>` : ''}
      `;
    } else {
      metricsHtml = `
        <div class="rec-metric-item"><span class="rec-metric-label">Skor Hero</span><span class="rec-metric-val text-success">${formatNum(rat.hero_score, 2)}</span></div>
        <div class="rec-metric-item"><span class="rec-metric-label">Frekuensi Struk (30h)</span><span class="rec-metric-val">${formatNum(rat.receipts_30d)} struk</span></div>
        <div class="rec-metric-item"><span class="rec-metric-label">Omzet (30h)</span><span class="rec-metric-val">${formatIDR(rat.revenue_30d)}</span></div>
        <div class="rec-metric-item"><span class="rec-metric-label">Margin Kotor</span><span class="rec-metric-val">${formatNum(rat.margin_pct, 1)}%</span></div>
      `;
    }

    const canConvertPromo = canDecide && ['bundling', 'near_expire', 'dead_stock', 'hero_promo'].includes(r.rec_type) && ['pending', 'approved', 'modified'].includes(r.status);

    return `
      <article class="rec-card">
        <div class="rec-card-top">
          <div>
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
              <span class="badge badge-info">${escapeHtml(REC_TYPE_LABEL[r.rec_type] || r.rec_type)}</span>
              <span class="badge badge-${r.priority}">Prioritas ${r.priority.toUpperCase()}</span>
              <span class="badge badge-${r.status}">${escapeHtml(STATUS_LABEL[r.status] || r.status)}</span>
              ${r.abc_class ? `<span class="abc-pill abc-${r.abc_class}">${r.abc_class}${r.xyz_class || ''}</span>` : ''}
            </div>
            <h3 class="rec-title">${escapeHtml(r.product_name || '-')}${r.related_product_name ? ` + ${escapeHtml(r.related_product_name)}` : ''}</h3>
            <div class="text-muted" style="font-size:12px">SKU: <code>${escapeHtml(r.sku || '-')}</code> · ${escapeHtml(r.category_name || '-')} · Supplier: ${escapeHtml(r.supplier_name || '-')}</div>
          </div>
          <div class="text-right">
            <div class="text-muted" style="font-size:11px;font-weight:600">ESTIMASI DAMPAK</div>
            <div class="fw-700 tabular" style="font-size:16px;color:var(--brand-primary)">${formatIDR(r.expected_impact)}</div>
          </div>
        </div>

        <p class="rec-summary">${escapeHtml(rat.summary || '')}</p>
        <div class="rec-metrics-strip">${metricsHtml}</div>

        <div class="rec-card-footer">
          <div style="font-size:12.5px;color:var(--text-secondary)">
            ${
              r.decided_by_name
                ? `Keputusan terakhir oleh <strong>${escapeHtml(r.decided_by_name)}</strong>: "${escapeHtml(r.last_reason || '-')}"${r.cooldown_until ? ` (Cooldown s/d ${formatDateID(r.cooldown_until)})` : ''}`
                : `<strong>Aksi Saran:</strong> ${escapeHtml(rat.suggested_action || '-')}`
            }
          </div>
          <div class="toolbar-group">
            <button type="button" class="btn btn-secondary btn-sm btn-open-rec" data-id="${r.id}">Detail &amp; Audit</button>
            ${canDecide && r.status === 'pending' ? `<button type="button" class="btn btn-primary btn-sm btn-quick-approve" data-id="${r.id}">Setujui</button>` : ''}
            ${canConvertPromo ? `<button type="button" class="btn btn-soft btn-sm btn-make-promo" data-id="${r.id}">Jadikan Promo</button>` : ''}
          </div>
        </div>
      </article>
    `;
  }

  async function openRecommendationModal(recId, onUpdated) {
    try {
      const data = await request(`/api/v1/recommendations/${recId}`);
      const r = data.recommendation;
      const rat = r.rationale || {};
      const logs = data.decision_logs || [];
      const canDecide = ['owner_admin', 'store_manager'].includes(state.user.role_code);

      const rationaleRows = Object.entries(rat)
        .filter(([k]) => !['summary', 'suggested_action'].includes(k))
        .map(
          ([k, v]) => `
            <tr>
              <td class="text-secondary" style="font-weight:600">${escapeHtml(k.replace(/_/g, ' '))}</td>
              <td class="tabular fw-600">${escapeHtml(v === null || v === undefined ? '-' : typeof v === 'number' && v > 999 ? formatIDR(v) : String(v))}</td>
            </tr>
          `
        )
        .join('');

      const logsHtml = logs.length
        ? logs
            .map(
              (l) => `
              <div style="padding:10px 12px;border:1px solid var(--border-subtle);border-radius:8px;margin-bottom:8px;font-size:12.5px">
                <div style="display:flex;justify-content:space-between;gap:8px">
                  <span><span class="badge badge-${l.action}">${escapeHtml(STATUS_LABEL[l.action] || l.action)}</span> oleh <strong>${escapeHtml(l.decided_by_name)}</strong></span>
                  <span class="text-muted">${escapeHtml(l.decided_at)}</span>
                </div>
                <div class="mt-12" style="margin-top:6px">Qty Final: <strong>${l.final_qty ?? '-'}</strong> · Alasan: ${escapeHtml(l.reason || '-')}</div>
              </div>
            `
            )
            .join('')
        : '<div class="text-muted" style="font-size:12.5px">Belum ada riwayat keputusan pada rekomendasi ini.</div>';

      const decisionFormHtml = canDecide
        ? `
          <div style="margin-top:18px;padding-top:16px;border-top:1px solid var(--border-subtle)">
            <h3 style="margin:0 0 12px;font-size:14px">Catat Keputusan Manajer / Owner</h3>
            <div class="form-grid-2">
              <div class="form-group">
                <label for="dec-action">Tindakan</label>
                <select id="dec-action">
                  <option value="approved">Setujui (Approved)</option>
                  <option value="modified">Ubah Nilai &amp; Setujui (Modified)</option>
                  <option value="rejected">Tolak (Rejected + Cooldown)</option>
                  <option value="executed">Tandai Sudah Dieksekusi (Executed)</option>
                </select>
              </div>
              <div class="form-group">
                <label for="dec-qty">Kuantitas Final (${escapeHtml(r.unit_name || 'unit')})</label>
                <input id="dec-qty" type="number" step="1" min="0" value="${r.recommended_qty ?? 0}" />
              </div>
            </div>
            <div class="form-group mt-12">
              <label for="dec-reason">Catatan / Alasan Keputusan (wajib untuk Ubah Nilai atau Tolak)</label>
              <textarea id="dec-reason" rows="2" placeholder="Contoh: Menyesuaikan anggaran mingguan atau promo supplier..."></textarea>
            </div>
            <div id="dec-error" class="form-alert hidden mt-12"></div>
          </div>
        `
        : '';

      openModal({
        title: `Detail Rekomendasi #${r.id} — ${REC_TYPE_LABEL[r.rec_type] || r.rec_type}`,
        large: true,
        bodyHtml: `
          <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:10px">
            <span class="badge badge-${r.priority}">Prioritas ${r.priority.toUpperCase()}</span>
            <span class="badge badge-${r.status}">${escapeHtml(STATUS_LABEL[r.status] || r.status)}</span>
            ${r.abc_class ? `<span class="abc-pill abc-${r.abc_class}">Kelas ${r.abc_class}${r.xyz_class || ''}</span>` : ''}
          </div>
          <h3 style="margin:0 0 4px;font-size:16px">${escapeHtml(r.product_name || '-')}${r.related_product_name ? ` + ${escapeHtml(r.related_product_name)}` : ''}</h3>
          <p class="text-secondary" style="margin:0 0 14px;font-size:13.5px">${escapeHtml(rat.summary || '')}</p>
          <div style="background:var(--brand-tint);padding:10px 14px;border-radius:8px;font-size:13px;margin-bottom:14px">
            <strong>Rekomendasi Tindakan:</strong> ${escapeHtml(rat.suggested_action || '-')}
          </div>

          <h4 style="margin:0 0 8px;font-size:13px;color:var(--text-secondary)">Metrik Pendukung Kalkulasi (rationale_json)</h4>
          <table class="data-table" style="margin-bottom:16px"><tbody>${rationaleRows}</tbody></table>

          <h4 style="margin:0 0 8px;font-size:13px;color:var(--text-secondary)">Jejak Audit Keputusan (decision_logs)</h4>
          ${logsHtml}
          ${decisionFormHtml}
        `,
        footerHtml: `
          <button type="button" class="btn btn-secondary" id="modal-cancel-btn">Tutup</button>
          ${canDecide ? '<button type="button" class="btn btn-primary" id="modal-save-dec-btn">Simpan Keputusan</button>' : ''}
        `,
        onMount: () => {
          document.getElementById('modal-cancel-btn')?.addEventListener('click', closeModal);
          document.getElementById('modal-save-dec-btn')?.addEventListener('click', async () => {
            const action = document.getElementById('dec-action').value;
            const final_qty = Number(document.getElementById('dec-qty').value);
            const reason = document.getElementById('dec-reason').value.trim();
            const errEl = document.getElementById('dec-error');
            errEl.classList.add('hidden');
            try {
              const res = await request(`/api/v1/recommendations/${recId}/decide`, {
                method: 'PATCH',
                body: { action, final_qty, reason },
              });
              toast(res.message, 'success');
              closeModal();
              if (onUpdated) onUpdated();
            } catch (err) {
              errEl.textContent = err.message;
              errEl.classList.remove('hidden');
            }
          });
        },
      });
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  // ===========================================================================
  // VIEW 3: EKSPERIMEN PROMO & EVALUASI UPLIFT
  // ===========================================================================
  async function renderPromosView() {
    const container = document.getElementById('view-container');
    try {
      const [promoData, prodData] = await Promise.all([
        request('/api/v1/promos'),
        request('/api/v1/products'),
      ]);
      state.productsCache = prodData.products || [];
      const promos = promoData.promos || [];
      const canManage = ['owner_admin', 'store_manager'].includes(state.user.role_code);

      container.innerHTML = `
        <div class="toolbar">
          <div class="toolbar-group">
            <span class="text-secondary">Total <strong>${promos.length}</strong> eksperimen promo tercatat</span>
          </div>
          <div class="toolbar-group">
            <a class="btn btn-secondary btn-sm" href="${authUrl('/api/v1/exports/promos?format=csv')}" target="_blank">Unduh CSV</a>
            <a class="btn btn-secondary btn-sm" href="${authUrl('/api/v1/exports/promos?format=pdf')}" target="_blank">Cetak / PDF</a>
            ${canManage ? '<button type="button" class="btn btn-primary btn-sm" id="btn-new-promo">+ Buat Eksperimen Promo</button>' : ''}
          </div>
        </div>

        <div class="rec-list">
          ${
            promos.length
              ? promos
                  .map(
                    (p) => `
                <article class="rec-card">
                  <div class="rec-card-top">
                    <div>
                      <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
                        <span class="badge badge-info">${escapeHtml(PROMO_TYPE_LABEL[p.promo_type] || p.promo_type)}</span>
                        <span class="badge badge-${p.status}">${escapeHtml(STATUS_LABEL[p.status] || p.status)}</span>
                        <span class="badge badge-${p.verdict_code}">${escapeHtml(p.verdict)}</span>
                      </div>
                      <h3 class="rec-title">${escapeHtml(p.name)}</h3>
                      <div class="text-muted" style="font-size:12px">Periode: <strong>${formatDateID(p.start_date)} – ${formatDateID(p.end_date)}</strong> · Target Margin: ${formatNum(p.target_margin_pct, 1)}% · ${p.item_count} SKU terlibat</div>
                    </div>
                    <div class="text-right">
                      <div class="text-muted" style="font-size:11px;font-weight:600">PROMO UPLIFT</div>
                      <div class="fw-700 tabular ${p.uplift_pct > 0 ? 'text-success' : p.uplift_pct < 0 ? 'text-danger' : ''}" style="font-size:18px">${p.uplift_pct > 0 ? '+' : ''}${formatNum(p.uplift_pct, 1)}%</div>
                    </div>
                  </div>

                  <div class="rec-metrics-strip">
                    <div class="rec-metric-item"><span class="rec-metric-label">Selisih Laba Kotor</span><span class="rec-metric-val ${p.profit_delta >= 0 ? 'text-success' : 'text-danger'}">${p.profit_delta >= 0 ? '+' : ''}${formatIDR(p.profit_delta)}</span></div>
                    <div class="rec-metric-item"><span class="rec-metric-label">Margin Aktual Promo</span><span class="rec-metric-val">${formatNum(p.promo_margin_pct, 1)}%</span></div>
                    <div class="rec-metric-item"><span class="rec-metric-label">Produk</span><span class="rec-metric-val">${escapeHtml((p.items || []).map((i) => i.name).join(', ') || '-')}</span></div>
                  </div>

                  <div class="rec-card-footer">
                    <div class="text-muted" style="font-size:12px">Dibuat oleh ${escapeHtml(p.created_by_name || '-')}</div>
                    <div class="toolbar-group">
                      <button type="button" class="btn btn-soft btn-sm btn-eval-promo" data-id="${p.id}">Evaluasi Uplift &amp; Margin</button>
                      ${
                        canManage && p.status === 'draft'
                          ? `<button type="button" class="btn btn-primary btn-sm btn-status-promo" data-id="${p.id}" data-status="active">Aktifkan Promo</button>`
                          : ''
                      }
                      ${
                        canManage && p.status === 'active'
                          ? `<button type="button" class="btn btn-secondary btn-sm btn-status-promo" data-id="${p.id}" data-status="completed">Selesaikan</button>`
                          : ''
                      }
                    </div>
                  </div>
                </article>
              `
                  )
                  .join('')
              : '<div class="card empty-state">Belum ada eksperimen promo. Klik "+ Buat Eksperimen Promo" untuk memulai.</div>'
          }
        </div>
      `;

      document.getElementById('btn-new-promo')?.addEventListener('click', openCreatePromoModal);
      container.querySelectorAll('.btn-eval-promo').forEach((btn) => {
        btn.addEventListener('click', () => openPromoEvaluationModal(btn.dataset.id));
      });
      container.querySelectorAll('.btn-status-promo').forEach((btn) => {
        btn.addEventListener('click', async () => {
          try {
            await request(`/api/v1/promos/${btn.dataset.id}/status`, {
              method: 'PATCH',
              body: { status: btn.dataset.status },
            });
            toast('Status promo diperbarui.', 'success');
            renderPromosView();
          } catch (err) {
            toast(err.message, 'error');
          }
        });
      });
    } catch (err) {
      container.innerHTML = `<div class="form-alert">Gagal memuat data promo: ${escapeHtml(err.message)}</div>`;
    }
  }

  function openCreatePromoModal() {
    const today = new Date().toISOString().slice(0, 10);
    const nextWeek = new Date(Date.now() + 7 * 86400_000).toISOString().slice(0, 10);
    const productOptions = state.productsCache
      .map(
        (p) =>
          `<option value="${p.id}" data-price="${p.default_price}" data-cost="${p.default_cost}">${escapeHtml(p.sku)} — ${escapeHtml(p.name)} (${formatIDR(p.default_price)})</option>`
      )
      .join('');

    openModal({
      title: 'Buat Eksperimen Promo & Simulasi Margin',
      large: true,
      bodyHtml: `
        <div class="form-group mb-16">
          <label for="pr-name">Nama Eksperimen Promo</label>
          <input id="pr-name" type="text" placeholder="Contoh: Paket Sarapan Kopi & Gula Akhir Pekan" />
        </div>
        <div class="form-grid-2">
          <div class="form-group">
            <label for="pr-type">Jenis Promo</label>
            <select id="pr-type">
              <option value="discount">Diskon Persen (%)</option>
              <option value="bundle">Paket Bundling</option>
              <option value="buy_x_get_y">Beli X Gratis Y</option>
              <option value="clearance">Clearance / Cuci Gudang</option>
            </select>
          </div>
          <div class="form-group">
            <label for="pr-target-margin">Target Margin Minimum (%)</label>
            <input id="pr-target-margin" type="number" step="0.5" value="14" />
          </div>
          <div class="form-group">
            <label for="pr-start">Tanggal Mulai</label>
            <input id="pr-start" type="date" value="${today}" />
          </div>
          <div class="form-group">
            <label for="pr-end">Tanggal Berakhir</label>
            <input id="pr-end" type="date" value="${nextWeek}" />
          </div>
        </div>

        <div class="mt-16">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
            <label class="fw-700" style="font-size:13px">SKU Terlibat &amp; Diskon (%)</label>
            <button type="button" class="btn btn-soft btn-xs" id="pr-add-item">+ Tambah SKU</button>
          </div>
          <div id="pr-items-container" style="display:flex;flex-direction:column;gap:8px"></div>
        </div>

        <div id="pr-sim-box" class="sim-box"></div>
        <div id="pr-error" class="form-alert hidden mt-12"></div>
      `,
      footerHtml: `
        <button type="button" class="btn btn-secondary" id="pr-cancel">Batal</button>
        <button type="button" class="btn btn-primary" id="pr-submit">Simpan Rencana Promo</button>
      `,
      onMount: () => {
        const itemsContainer = document.getElementById('pr-items-container');
        const simBox = document.getElementById('pr-sim-box');

        function recalcSim() {
          const rows = itemsContainer.querySelectorAll('.pr-item-row');
          let totalPrice = 0;
          let totalPromo = 0;
          let totalCost = 0;
          rows.forEach((row) => {
            const sel = row.querySelector('.pr-sku-sel');
            const opt = sel.options[sel.selectedIndex];
            const basePrice = Number(opt?.dataset.price || 0);
            const cost = Number(opt?.dataset.cost || 0);
            const disc = Number(row.querySelector('.pr-disc-in').value || 0);
            const promoPrice = Math.max(100, Math.round((basePrice * (1 - disc / 100)) / 100) * 100);
            row.querySelector('.pr-price-out').textContent = formatIDR(promoPrice);
            totalPrice += basePrice;
            totalPromo += promoPrice;
            totalCost += cost;
          });
          const marginPct = totalPromo > 0 ? ((totalPromo - totalCost) / totalPromo) * 100 : 0;
          const target = Number(document.getElementById('pr-target-margin').value || 14);
          simBox.className = `sim-box ${marginPct < 0 ? 'sim-danger' : marginPct < target ? 'sim-warn' : ''}`;
          simBox.innerHTML = `
            <div class="fw-700" style="font-size:13px;margin-bottom:4px">Simulasi Margin Kotor Pra-Tayang</div>
            <div style="display:flex;gap:18px;flex-wrap:wrap;font-size:12.5px">
              <span>Harga Normal: <strong class="tabular">${formatIDR(totalPrice)}</strong></span>
              <span>Harga Promo: <strong class="tabular">${formatIDR(totalPromo)}</strong></span>
              <span>Total HPP: <strong class="tabular">${formatIDR(totalCost)}</strong></span>
              <span>Proyeksi Margin: <strong class="tabular">${formatNum(marginPct, 2)}%</strong> (Target ≥ ${target}%)</span>
            </div>
            ${marginPct < target ? '<div style="margin-top:6px;font-size:12px;font-weight:600">⚠ Peringatan: Proyeksi margin berada di bawah target minimum promo. Pastikan diskon tidak menggerus keuntungan.</div>' : '<div style="margin-top:6px;font-size:12px;color:var(--status-success-text);font-weight:600">✓ Proyeksi margin sehat dan memenuhi target.</div>'}
          `;
        }

        function addRow() {
          const row = document.createElement('div');
          row.className = 'pr-item-row';
          row.style.cssText = 'display:grid;grid-template-columns:1fr 104px 110px 32px;gap:8px;align-items:center;';
          row.innerHTML = `
            <select class="pr-sku-sel">${productOptions}</select>
            <div style="display:flex;align-items:center;gap:4px">
              <input type="number" class="pr-disc-in" min="0" max="80" step="1" value="10" title="Diskon %" />
              <span class="text-muted fw-600">%</span>
            </div>
            <div class="pr-price-out tabular fw-700 text-right" style="font-size:12.5px"></div>
            <button type="button" class="icon-btn pr-del-row" title="Hapus baris">✕</button>
          `;
          row.querySelector('.pr-sku-sel').addEventListener('change', recalcSim);
          row.querySelector('.pr-disc-in').addEventListener('input', recalcSim);
          row.querySelector('.pr-del-row').addEventListener('click', () => {
            if (itemsContainer.children.length > 1) {
              row.remove();
              recalcSim();
            }
          });
          itemsContainer.appendChild(row);
          recalcSim();
        }

        addRow();
        document.getElementById('pr-add-item').addEventListener('click', addRow);
        document.getElementById('pr-target-margin').addEventListener('input', recalcSim);
        document.getElementById('pr-cancel').addEventListener('click', closeModal);
        document.getElementById('pr-submit').addEventListener('click', async () => {
          const errEl = document.getElementById('pr-error');
          errEl.classList.add('hidden');
          const items = [];
          itemsContainer.querySelectorAll('.pr-item-row').forEach((row) => {
            const sel = row.querySelector('.pr-sku-sel');
            const opt = sel.options[sel.selectedIndex];
            const basePrice = Number(opt.dataset.price || 0);
            const disc = Number(row.querySelector('.pr-disc-in').value || 0);
            const promoPrice = Math.max(100, Math.round((basePrice * (1 - disc / 100)) / 100) * 100);
            items.push({ product_id: sel.value, promo_price: promoPrice, discount_pct: disc });
          });

          try {
            await request('/api/v1/promos', {
              method: 'POST',
              body: {
                name: document.getElementById('pr-name').value.trim(),
                promo_type: document.getElementById('pr-type').value,
                start_date: document.getElementById('pr-start').value,
                end_date: document.getElementById('pr-end').value,
                status: 'active',
                target_margin_pct: Number(document.getElementById('pr-target-margin').value || 14),
                items,
              },
            });
            toast('Eksperimen promo berhasil dibuat dan diaktifkan.', 'success');
            closeModal();
            renderPromosView();
          } catch (err) {
            errEl.textContent = err.message;
            errEl.classList.remove('hidden');
          }
        });
      },
    });
  }

  async function openPromoEvaluationModal(promoId) {
    try {
      const ev = await request(`/api/v1/promos/${promoId}/evaluation`);
      const p = ev.promo;
      openModal({
        title: `Evaluasi Promo — ${p.name}`,
        large: true,
        bodyHtml: `
          <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;margin-bottom:14px">
            <div>
              <span class="badge badge-${ev.verdict_code}" style="font-size:13px;padding:5px 12px">Hasil: ${escapeHtml(ev.verdict)}</span>
              <span class="badge badge-${p.status}">${escapeHtml(STATUS_LABEL[p.status] || p.status)}</span>
            </div>
            <div class="text-muted" style="font-size:12px">
              Pra-Promo: ${formatDateID(ev.pre_window.start)} – ${formatDateID(ev.pre_window.end)} vs Promo: ${formatDateID(ev.promo_window.start)} – ${formatDateID(ev.promo_window.end)} (${ev.period_days} hari)
            </div>
          </div>

          <div class="kpi-grid" style="grid-template-columns:repeat(3,1fr);margin-bottom:16px">
            <div class="kpi-card">
              <div class="kpi-label">ADS Pra → Promo</div>
              <div class="kpi-value" style="font-size:20px">${formatNum(ev.pre_ads, 1)} → ${formatNum(ev.promo_ads, 1)}</div>
              <div class="kpi-meta">Uplift: <strong class="${ev.uplift_pct >= 0 ? 'text-success' : 'text-danger'}">${ev.uplift_pct >= 0 ? '+' : ''}${formatNum(ev.uplift_pct, 1)}%</strong></div>
            </div>
            <div class="kpi-card">
              <div class="kpi-label">Selisih Laba Kotor</div>
              <div class="kpi-value ${ev.profit_delta >= 0 ? 'text-success' : 'text-danger'}" style="font-size:20px">${ev.profit_delta >= 0 ? '+' : ''}${formatIDR(ev.profit_delta)}</div>
              <div class="kpi-meta">Pra ${formatIDR(ev.pre_profit)} → Promo ${formatIDR(ev.promo_profit)}</div>
            </div>
            <div class="kpi-card">
              <div class="kpi-label">Margin Kotor</div>
              <div class="kpi-value" style="font-size:20px">${formatNum(ev.pre_margin_pct, 1)}% → ${formatNum(ev.promo_margin_pct, 1)}%</div>
              <div class="kpi-meta">Target promo: ${formatNum(p.target_margin_pct || 12, 1)}%</div>
            </div>
          </div>

          <h4 style="margin:0 0 8px;font-size:13px;color:var(--text-secondary)">Rincian Performa per SKU</h4>
          <div class="table-wrap">
            <table class="data-table">
              <thead>
                <tr>
                  <th>Produk</th>
                  <th class="text-right">Harga Promo</th>
                  <th class="text-right">ADS Pra</th>
                  <th class="text-right">ADS Promo</th>
                  <th class="text-right">Uplift</th>
                  <th class="text-right">Selisih Laba</th>
                </tr>
              </thead>
              <tbody>
                ${(ev.items || [])
                  .map(
                    (i) => `
                  <tr>
                    <td><div class="fw-600">${escapeHtml(i.name)}</div><div class="text-muted" style="font-size:11px">${escapeHtml(i.sku)} · Diskon ${i.discount_pct}%</div></td>
                    <td class="text-right tabular">${formatIDR(i.promo_price)}</td>
                    <td class="text-right tabular">${formatNum(i.pre_ads, 2)}</td>
                    <td class="text-right tabular">${formatNum(i.promo_ads, 2)}</td>
                    <td class="text-right tabular fw-700 ${i.uplift_pct >= 0 ? 'text-success' : 'text-danger'}">${i.uplift_pct >= 0 ? '+' : ''}${formatNum(i.uplift_pct, 1)}%</td>
                    <td class="text-right tabular fw-700 ${i.profit_delta >= 0 ? 'text-success' : 'text-danger'}">${i.profit_delta >= 0 ? '+' : ''}${formatIDR(i.profit_delta)}</td>
                  </tr>
                `
                  )
                  .join('')}
              </tbody>
            </table>
          </div>
        `,
        footerHtml: '<button type="button" class="btn btn-primary" id="ev-close">Tutup</button>',
        onMount: () => document.getElementById('ev-close')?.addEventListener('click', closeModal),
      });
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  // ===========================================================================
  // VIEW 4: SINKRONISASI DATA POS (ETL)
  // ===========================================================================
  async function renderEtlView() {
    const container = document.getElementById('view-container');
    try {
      const logData = await request('/api/v1/etl/logs');
      const logs = logData.logs || [];
      const res = state.lastEtlResult;

      container.innerHTML = `
        <div class="grid-2">
          <section class="card">
            <div class="card-header">
              <div>
                <h2 class="card-title">Mode A: Unggah File Ekspor POS (CSV / Excel)</h2>
                <p class="card-subtitle">Validasi kolom wajib, pemisahan void/retur, cek HPP, dan deduplikasi idempotent</p>
              </div>
            </div>
            <div id="etl-dropzone" class="dropzone" tabindex="0">
              <svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="#007A33" stroke-width="1.8"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
              <div class="dropzone-title">Klik untuk pilih file atau tarik ke sini</div>
              <div class="dropzone-hint">Mendukung format <code>.csv</code> dan <code>.xlsx</code> (ekspor kasir POS harian)</div>
              <input type="file" id="etl-file-input" accept=".csv,.xlsx" class="hidden" />
            </div>

            <div class="toolbar-group mt-16">
              <a class="btn btn-secondary btn-sm" href="/api/v1/etl/template.csv" download>Unduh Template POS Bersih (.csv)</a>
              <a class="btn btn-warn-soft btn-sm" href="/api/v1/etl/template.csv?sample_with_errors=true" download>Unduh Contoh File dengan Error (.csv)</a>
            </div>
          </section>

          <section class="card">
            <div class="card-header">
              <div>
                <h2 class="card-title">Mode B: Pull API POS &amp; Jalankan Ulang Analitik</h2>
                <p class="card-subtitle">Pemicu manual untuk sinkronisasi terjadwal &amp; kalkulasi ulang seluruh mesin DSS</p>
              </div>
            </div>
            <p class="text-secondary" style="margin-top:0;font-size:13.5px">
              Menjalankan pembaruan <code>daily_sales_summary</code>, klasifikasi <strong>ABC-XYZ</strong>, deteksi <strong>Hero Product</strong>, perhitungan <strong>ROP &amp; Safety Stock</strong>, <strong>Near-Expire</strong>, <strong>Dead Stock</strong>, dan notifikasi pagi harian.
            </p>
            <button type="button" class="btn btn-primary" id="btn-etl-sync">Jalankan Sinkronisasi &amp; Hitung Ulang Mesin DSS</button>
            <div class="mt-16" style="padding:12px 14px;background:var(--bg-subtle);border-radius:10px;font-size:12.5px;color:var(--text-secondary)">
              <strong>Aturan Integritas Data:</strong> Impor ulang periode yang sama tidak akan menggandakan omzet (<em>idempotent</em> pada <code>source_receipt_no + line_index</code>). Baris gagal tidak membatalkan baris yang bersih.
            </div>
          </section>
        </div>

        ${
          res
            ? `
          <section class="card mb-16" style="border-left:4px solid ${res.status === 'success' ? 'var(--brand-emerald)' : res.status === 'partial' ? '#D97706' : '#DC2626'}">
            <div class="card-header">
              <div>
                <h2 class="card-title">Hasil Validasi Unggah Terakhir (Log #${res.log_id})</h2>
                <p class="card-subtitle">Status: <span class="badge badge-${res.status}">${res.status.toUpperCase()}</span></p>
              </div>
              ${
                res.rows_failed > 0 || (res.warnings_count || 0) > 0
                  ? `<a class="btn btn-danger-soft btn-sm" href="${authUrl(`/api/v1/etl/logs/${res.log_id}/errors.csv`)}" target="_blank">Unduh Laporan Error/Warning (.csv)</a>`
                  : ''
              }
            </div>
            <div class="rec-metrics-strip">
              <div class="rec-metric-item"><span class="rec-metric-label">Total Baris</span><span class="rec-metric-val">${res.rows_total}</span></div>
              <div class="rec-metric-item"><span class="rec-metric-label">Berhasil Masuk</span><span class="rec-metric-val text-success">${res.rows_success}</span></div>
              <div class="rec-metric-item"><span class="rec-metric-label">Duplikat Dilewati</span><span class="rec-metric-val">${res.rows_skipped || 0}</span></div>
              <div class="rec-metric-item"><span class="rec-metric-label">Gagal Validasi</span><span class="rec-metric-val text-danger">${res.rows_failed}</span></div>
              <div class="rec-metric-item"><span class="rec-metric-label">Void / Retur</span><span class="rec-metric-val">${res.void_rows || 0} / ${res.returned_rows || 0}</span></div>
              <div class="rec-metric-item"><span class="rec-metric-label">Peringatan HPP</span><span class="rec-metric-val text-warn">${res.warnings_count || 0}</span></div>
            </div>
            ${
              (res.error_summary?.errors || []).length
                ? `<div class="mt-12"><strong class="text-danger" style="font-size:12.5px">Daftar Baris Gagal:</strong><ul style="margin:6px 0 0;padding-left:18px;font-size:12.5px">${res.error_summary.errors
                    .slice(0, 8)
                    .map((e) => `<li>Baris ${e.row} (${escapeHtml(e.sku || '-')}) — ${escapeHtml(e.message)}</li>`)
                    .join('')}</ul></div>`
                : ''
            }
          </section>
        `
            : ''
        }

        <section class="card">
          <div class="card-header">
            <div>
              <h2 class="card-title">Riwayat Sinkronisasi Data (etl_sync_logs)</h2>
              <p class="card-subtitle">Pantau hasil impor harian dan unduh rincian baris error bila ada</p>
            </div>
          </div>
          <div class="table-wrap">
            <table class="data-table">
              <thead>
                <tr>
                  <th>ID</th>
                  <th>Waktu</th>
                  <th>File &amp; Sumber</th>
                  <th>Dipicu Oleh</th>
                  <th class="text-right">Total</th>
                  <th class="text-right">Berhasil</th>
                  <th class="text-right">Gagal</th>
                  <th>Status</th>
                  <th class="text-right">Laporan</th>
                </tr>
              </thead>
              <tbody>
                ${logs
                  .map(
                    (l) => `
                  <tr>
                    <td class="tabular">#${l.id}</td>
                    <td class="tabular" style="white-space:nowrap;font-size:12px">${escapeHtml(l.started_at)}</td>
                    <td>
                      <div class="fw-600">${escapeHtml(l.file_name || '-')}</div>
                      <div class="text-muted" style="font-size:11.5px"><code>${escapeHtml(l.source_type)}</code></div>
                    </td>
                    <td>${escapeHtml(l.triggered_by_name || 'Scheduler')}</td>
                    <td class="text-right tabular">${formatNum(l.rows_total)}</td>
                    <td class="text-right tabular text-success fw-600">${formatNum(l.rows_success)}</td>
                    <td class="text-right tabular ${l.rows_failed > 0 ? 'text-danger fw-700' : ''}">${formatNum(l.rows_failed)}</td>
                    <td><span class="badge badge-${l.status}">${l.status.toUpperCase()}</span></td>
                    <td class="text-right" style="white-space:nowrap">
                      ${
                        l.rows_failed > 0 || (l.error_summary?.warnings_count || 0) > 0
                          ? `<a class="btn btn-danger-soft btn-xs" href="${authUrl(`/api/v1/etl/logs/${l.id}/errors.csv`)}" target="_blank">Error CSV</a>`
                          : '<span class="text-muted" style="font-size:12px">Bersih</span>'
                      }
                    </td>
                  </tr>
                `
                  )
                  .join('')}
              </tbody>
            </table>
          </div>
        </section>
      `;

      const dropzone = document.getElementById('etl-dropzone');
      const fileInput = document.getElementById('etl-file-input');

      async function handleUpload(file) {
        if (!file) return;
        const fd = new FormData();
        fd.append('file', file);
        dropzone.querySelector('.dropzone-title').textContent = `Memproses ${file.name}...`;
        try {
          const uploadRes = await request('/api/v1/etl/upload', { method: 'POST', body: fd });
          state.lastEtlResult = uploadRes;
          toast(
            `Impor selesai (${uploadRes.status}): ${uploadRes.rows_success} berhasil, ${uploadRes.rows_failed} gagal.`,
            uploadRes.rows_failed > 0 ? 'default' : 'success'
          );
          renderEtlView();
        } catch (err) {
          toast(err.message, 'error');
          renderEtlView();
        }
      }

      dropzone.addEventListener('click', () => fileInput.click());
      fileInput.addEventListener('change', (e) => handleUpload(e.target.files[0]));
      dropzone.addEventListener('dragover', (e) => {
        e.preventDefault();
        dropzone.classList.add('drag-over');
      });
      dropzone.addEventListener('dragleave', () => dropzone.classList.remove('drag-over'));
      dropzone.addEventListener('drop', (e) => {
        e.preventDefault();
        dropzone.classList.remove('drag-over');
        handleUpload(e.dataTransfer.files[0]);
      });

      document.getElementById('btn-etl-sync').addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        btn.textContent = 'Menjalankan kalkulasi DSS...';
        try {
          const syncRes = await request('/api/v1/etl/sync', { method: 'POST' });
          toast(`Sinkronisasi selesai. ${syncRes.analytics.total_created} rekomendasi baru diperbarui.`, 'success');
          loadNotifications();
          renderEtlView();
        } catch (err) {
          toast(err.message, 'error');
          btn.disabled = false;
          btn.textContent = 'Jalankan Sinkronisasi & Hitung Ulang Mesin DSS';
        }
      });
    } catch (err) {
      container.innerHTML = `<div class="form-alert">Gagal memuat modul ETL: ${escapeHtml(err.message)}</div>`;
    }
  }

  // ===========================================================================
  // VIEW 5: MASTER PRODUK, STOK BATCH & SUPPLIER (FR-07, UC-06)
  // ===========================================================================
  async function renderMasterView() {
    const container = document.getElementById('view-container');
    try {
      const [prodRes, supRes, catRes] = await Promise.all([
        request('/api/v1/products'),
        request('/api/v1/suppliers'),
        request('/api/v1/categories'),
      ]);
      state.productsCache = prodRes.products || [];
      state.suppliersCache = supRes.suppliers || [];
      state.categoriesCache = catRes.categories || [];

      const canEditSup = ['owner_admin', 'purchasing_staff'].includes(state.user.role_code);
      const canEditCat = ['owner_admin', 'store_manager'].includes(state.user.role_code);

      container.innerHTML = `
        <div class="tabs" id="master-tabs">
          <button type="button" class="tab-btn ${state.masterTab === 'products' ? 'active' : ''}" data-tab="products">Produk &amp; Batch Stok (${state.productsCache.length})</button>
          <button type="button" class="tab-btn ${state.masterTab === 'suppliers' ? 'active' : ''}" data-tab="suppliers">Master Supplier &amp; Lead Time (${state.suppliersCache.length})</button>
          <button type="button" class="tab-btn ${state.masterTab === 'categories' ? 'active' : ''}" data-tab="categories">Kategori &amp; Target Margin (${state.categoriesCache.length})</button>
        </div>
        <div id="master-tab-body"></div>
      `;

      document.querySelectorAll('#master-tabs .tab-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
          state.masterTab = btn.dataset.tab;
          renderMasterView();
        });
      });

      const body = document.getElementById('master-tab-body');
      if (state.masterTab === 'products') {
        renderMasterProductsTab(body, canEditSup);
      } else if (state.masterTab === 'suppliers') {
        renderMasterSuppliersTab(body, canEditSup);
      } else {
        renderMasterCategoriesTab(body, canEditCat);
      }
    } catch (err) {
      container.innerHTML = `<div class="form-alert">Gagal memuat master data: ${escapeHtml(err.message)}</div>`;
    }
  }

  function renderMasterProductsTab(body, canCreate) {
    body.innerHTML = `
      <div class="toolbar">
        <div class="toolbar-group">
          <input type="text" id="prod-search" placeholder="Cari SKU atau nama produk..." style="width:250px" />
          <select id="prod-abc-filter" style="width:180px">
            <option value="">Semua Kelas ABC</option>
            <option value="A">Kelas A</option>
            <option value="B">Kelas B</option>
            <option value="C">Kelas C</option>
          </select>
        </div>
        ${canCreate ? '<button type="button" class="btn btn-primary btn-sm" id="btn-add-prod">+ Tambah Produk</button>' : ''}
      </div>
      <section class="card" style="padding:0;overflow:hidden">
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>SKU &amp; Produk</th>
                <th>Kelas</th>
                <th class="text-right">HPP / Harga</th>
                <th class="text-right">Margin</th>
                <th class="text-right">ADS (30h)</th>
                <th class="text-right">Stok</th>
                <th>Exp Terdekat</th>
                <th>Supplier (MOQ)</th>
                <th class="text-right">Aksi</th>
              </tr>
            </thead>
            <tbody id="prod-table-body"></tbody>
          </table>
        </div>
      </section>
    `;

    function drawRows() {
      const q = (document.getElementById('prod-search').value || '').toLowerCase();
      const abc = document.getElementById('prod-abc-filter').value;
      const filtered = state.productsCache.filter((p) => {
        const matchQ = !q || p.name.toLowerCase().includes(q) || p.sku.toLowerCase().includes(q);
        const matchAbc = !abc || p.abc_class === abc;
        return matchQ && matchAbc;
      });
      const tbody = document.getElementById('prod-table-body');
      tbody.innerHTML = filtered
        .map(
          (p) => `
          <tr>
            <td>
              <div class="fw-700">${escapeHtml(p.name)}</div>
              <div class="text-muted" style="font-size:11.5px"><code>${escapeHtml(p.sku)}</code> · ${escapeHtml(p.category_name || '-')}</div>
            </td>
            <td>${p.abc_class ? `<span class="abc-pill abc-${p.abc_class}">${p.abc_class}${p.xyz_class || ''}</span>` : '-'}</td>
            <td class="text-right tabular">
              <div>${formatIDR(p.default_price)}</div>
              <div class="text-muted" style="font-size:11.5px">HPP ${formatIDR(p.default_cost)}</div>
            </td>
            <td class="text-right tabular fw-600 ${p.margin_pct < (p.target_margin_pct || 15) ? 'text-warn' : 'text-success'}">${formatNum(p.margin_pct, 1)}%</td>
            <td class="text-right tabular">${formatNum(p.ads_30d, 1)}/${escapeHtml(p.unit_name)}</td>
            <td class="text-right tabular fw-700 ${p.stock_on_hand <= 0 ? 'text-danger' : ''}">${formatNum(p.stock_on_hand)} ${escapeHtml(p.unit_name)}</td>
            <td class="tabular">${p.nearest_expiry_date ? formatDateID(p.nearest_expiry_date) : '<span class="text-muted">-</span>'}</td>
            <td style="font-size:12px">
              <div>${escapeHtml(p.supplier_name || '-')}</div>
              <div class="text-muted">MOQ ${p.moq} · LT ${p.lead_time_days ?? 3}h</div>
            </td>
            <td class="text-right">
              <button type="button" class="btn btn-soft btn-xs btn-edit-inv" data-id="${p.id}">Stok &amp; Exp</button>
              <button type="button" class="btn btn-secondary btn-xs btn-edit-prod" data-id="${p.id}">Edit</button>
            </td>
          </tr>
        `
        )
        .join('');

      tbody.querySelectorAll('.btn-edit-inv').forEach((b) =>
        b.addEventListener('click', () => openInventoryModal(state.productsCache.find((x) => String(x.id) === String(b.dataset.id))))
      );
      tbody.querySelectorAll('.btn-edit-prod').forEach((b) =>
        b.addEventListener('click', () => openProductModal(state.productsCache.find((x) => String(x.id) === String(b.dataset.id))))
      );
    }

    drawRows();
    document.getElementById('prod-search').addEventListener('input', drawRows);
    document.getElementById('prod-abc-filter').addEventListener('change', drawRows);
    document.getElementById('btn-add-prod')?.addEventListener('click', () => openProductModal(null));
  }

  function openInventoryModal(p) {
    if (!p) return;
    openModal({
      title: `Perbarui Stok & Kedaluwarsa Batch — ${p.sku}`,
      bodyHtml: `
        <div class="fw-700 mb-16">${escapeHtml(p.name)}</div>
        <div class="form-grid-2">
          <div class="form-group">
            <label for="inv-stock">Stok Fisik Saat Ini (${escapeHtml(p.unit_name)})</label>
            <input id="inv-stock" type="number" min="0" step="1" value="${p.stock_on_hand}" />
          </div>
          <div class="form-group">
            <label for="inv-exp">Tanggal Kedaluwarsa Batch Terdekat</label>
            <input id="inv-exp" type="date" value="${p.nearest_expiry_date || ''}" />
          </div>
        </div>
        <div class="text-muted mt-12" style="font-size:12px">Perubahan stok dan tanggal kedaluwarsa otomatis memicu kalkulasi ulang ROP &amp; peringatan Near-Expire.</div>
      `,
      footerHtml: `
        <button type="button" class="btn btn-secondary" id="inv-cancel">Batal</button>
        <button type="button" class="btn btn-primary" id="inv-save">Simpan &amp; Hitung Ulang</button>
      `,
      onMount: () => {
        document.getElementById('inv-cancel').addEventListener('click', closeModal);
        document.getElementById('inv-save').addEventListener('click', async () => {
          try {
            const res = await request(`/api/v1/products/${p.id}/inventory`, {
              method: 'PATCH',
              body: {
                stock_on_hand: Number(document.getElementById('inv-stock').value),
                nearest_expiry_date: document.getElementById('inv-exp').value || null,
              },
            });
            toast(res.message, 'success');
            closeModal();
            renderMasterView();
          } catch (err) {
            toast(err.message, 'error');
          }
        });
      },
    });
  }

  function openProductModal(p) {
    const isEdit = Boolean(p);
    openModal({
      title: isEdit ? `Edit Produk — ${p.sku}` : 'Tambah Produk Baru',
      bodyHtml: `
        <div class="form-grid-2">
          <div class="form-group"><label for="mp-sku">SKU</label><input id="mp-sku" type="text" value="${escapeHtml(p?.sku || '')}" /></div>
          <div class="form-group"><label for="mp-barcode">Barcode</label><input id="mp-barcode" type="text" value="${escapeHtml(p?.barcode || '')}" /></div>
        </div>
        <div class="form-group mt-12"><label for="mp-name">Nama Produk</label><input id="mp-name" type="text" value="${escapeHtml(p?.name || '')}" /></div>
        <div class="form-grid-2 mt-12">
          <div class="form-group">
            <label for="mp-cat">Kategori</label>
            <select id="mp-cat">${state.categoriesCache.map((c) => `<option value="${c.id}" ${p?.category_id === c.id ? 'selected' : ''}>${escapeHtml(c.name)}</option>`).join('')}</select>
          </div>
          <div class="form-group">
            <label for="mp-sup">Supplier</label>
            <select id="mp-sup">${state.suppliersCache.map((s) => `<option value="${s.id}" ${p?.supplier_id === s.id ? 'selected' : ''}>${escapeHtml(s.name)}</option>`).join('')}</select>
          </div>
          <div class="form-group"><label for="mp-cost">HPP Satuan (Rp)</label><input id="mp-cost" type="number" min="0" value="${p?.default_cost ?? 0}" /></div>
          <div class="form-group"><label for="mp-price">Harga Jual (Rp)</label><input id="mp-price" type="number" min="0" value="${p?.default_price ?? 0}" /></div>
          <div class="form-group"><label for="mp-unit">Satuan</label><input id="mp-unit" type="text" value="${escapeHtml(p?.unit_name || 'pcs')}" /></div>
          <div class="form-group"><label for="mp-moq">MOQ Supplier</label><input id="mp-moq" type="number" min="1" value="${p?.moq ?? 12}" /></div>
        </div>
        <label style="display:inline-flex;align-items:center;gap:8px;margin-top:12px;font-size:13px;font-weight:600">
          <input id="mp-perish" type="checkbox" ${p?.is_perishable ? 'checked' : ''} /> Produk Perishable (memiliki tanggal kedaluwarsa ketat)
        </label>
      `,
      footerHtml: `
        <button type="button" class="btn btn-secondary" id="mp-cancel">Batal</button>
        <button type="button" class="btn btn-primary" id="mp-save">Simpan Produk</button>
      `,
      onMount: () => {
        document.getElementById('mp-cancel').addEventListener('click', closeModal);
        document.getElementById('mp-save').addEventListener('click', async () => {
          const payload = {
            sku: document.getElementById('mp-sku').value.trim(),
            barcode: document.getElementById('mp-barcode').value.trim() || null,
            name: document.getElementById('mp-name').value.trim(),
            category_id: document.getElementById('mp-cat').value,
            supplier_id: document.getElementById('mp-sup').value,
            default_cost: Number(document.getElementById('mp-cost').value),
            default_price: Number(document.getElementById('mp-price').value),
            unit_name: document.getElementById('mp-unit').value.trim() || 'pcs',
            moq: Number(document.getElementById('mp-moq').value || 1),
            is_perishable: document.getElementById('mp-perish').checked,
            is_active: true,
          };
          try {
            if (isEdit) {
              await request(`/api/v1/products/${p.id}`, { method: 'PUT', body: payload });
            } else {
              await request('/api/v1/products', { method: 'POST', body: payload });
            }
            toast('Master produk berhasil disimpan.', 'success');
            closeModal();
            renderMasterView();
          } catch (err) {
            toast(err.message, 'error');
          }
        });
      },
    });
  }

  function renderMasterSuppliersTab(body, canEdit) {
    body.innerHTML = `
      <div class="toolbar">
        <span class="text-secondary">Parameter <strong>Lead Time</strong> &amp; <strong>Min Order Days</strong> digunakan langsung oleh rumus ROP dan Target Stok.</span>
        ${canEdit ? '<button type="button" class="btn btn-primary btn-sm" id="btn-add-sup">+ Tambah Supplier</button>' : ''}
      </div>
      <section class="card" style="padding:0;overflow:hidden">
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>Kode</th>
                <th>Nama Supplier</th>
                <th>Kontak</th>
                <th class="text-right">Lead Time</th>
                <th class="text-right">Siklus Order (Min Days)</th>
                <th class="text-right">Jumlah SKU</th>
                ${canEdit ? '<th class="text-right">Aksi</th>' : ''}
              </tr>
            </thead>
            <tbody>
              ${state.suppliersCache
                .map(
                  (s) => `
                <tr>
                  <td><code>${escapeHtml(s.code)}</code></td>
                  <td class="fw-700">${escapeHtml(s.name)}</td>
                  <td>${escapeHtml(s.contact_phone || '-')}</td>
                  <td class="text-right tabular fw-600">${s.lead_time_days} hari</td>
                  <td class="text-right tabular">${s.min_order_days} hari</td>
                  <td class="text-right tabular">${s.product_count} SKU</td>
                  ${canEdit ? `<td class="text-right"><button type="button" class="btn btn-secondary btn-xs btn-edit-sup" data-id="${s.id}">Edit</button></td>` : ''}
                </tr>
              `
                )
                .join('')}
            </tbody>
          </table>
        </div>
      </section>
    `;

    document.getElementById('btn-add-sup')?.addEventListener('click', () => openSupplierModal(null));
    body.querySelectorAll('.btn-edit-sup').forEach((btn) =>
      btn.addEventListener('click', () => openSupplierModal(state.suppliersCache.find((s) => String(s.id) === String(btn.dataset.id))))
    );
  }

  function openSupplierModal(s) {
    const isEdit = Boolean(s);
    openModal({
      title: isEdit ? `Edit Supplier — ${s.code}` : 'Tambah Supplier Baru',
      bodyHtml: `
        <div class="form-grid-2">
          <div class="form-group"><label for="ms-code">Kode Supplier</label><input id="ms-code" type="text" value="${escapeHtml(s?.code || '')}" placeholder="SUP-007" /></div>
          <div class="form-group"><label for="ms-phone">Nomor Telepon / WA</label><input id="ms-phone" type="text" value="${escapeHtml(s?.contact_phone || '')}" placeholder="021-xxxx" /></div>
        </div>
        <div class="form-group mt-12"><label for="ms-name">Nama Supplier / Distributor</label><input id="ms-name" type="text" value="${escapeHtml(s?.name || '')}" /></div>
        <div class="form-grid-2 mt-12">
          <div class="form-group"><label for="ms-lt">Lead Time Pengiriman (Hari)</label><input id="ms-lt" type="number" min="0" value="${s?.lead_time_days ?? 3}" /></div>
          <div class="form-group"><label for="ms-mod">Siklus Order Minimal (Min Order Days)</label><input id="ms-mod" type="number" min="1" value="${s?.min_order_days ?? 7}" /></div>
        </div>
      `,
      footerHtml: `
        <button type="button" class="btn btn-secondary" id="ms-cancel">Batal</button>
        <button type="button" class="btn btn-primary" id="ms-save">Simpan Supplier</button>
      `,
      onMount: () => {
        document.getElementById('ms-cancel').addEventListener('click', closeModal);
        document.getElementById('ms-save').addEventListener('click', async () => {
          const payload = {
            code: document.getElementById('ms-code').value.trim(),
            name: document.getElementById('ms-name').value.trim(),
            contact_phone: document.getElementById('ms-phone').value.trim() || null,
            lead_time_days: Number(document.getElementById('ms-lt').value),
            min_order_days: Number(document.getElementById('ms-mod').value),
          };
          try {
            if (isEdit) {
              await request(`/api/v1/suppliers/${s.id}`, { method: 'PUT', body: payload });
            } else {
              await request('/api/v1/suppliers', { method: 'POST', body: payload });
            }
            toast('Data supplier berhasil disimpan.', 'success');
            closeModal();
            renderMasterView();
          } catch (err) {
            toast(err.message, 'error');
          }
        });
      },
    });
  }

  function renderMasterCategoriesTab(body, canEdit) {
    body.innerHTML = `
      <section class="card" style="padding:0;overflow:hidden">
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>Kategori Produk</th>
                <th class="text-right">Jumlah SKU</th>
                <th class="text-right">Target Margin Kotor (%)</th>
                ${canEdit ? '<th class="text-right">Aksi</th>' : ''}
              </tr>
            </thead>
            <tbody>
              ${state.categoriesCache
                .map(
                  (c) => `
                <tr>
                  <td class="fw-700">${escapeHtml(c.name)}</td>
                  <td class="text-right tabular">${c.product_count} SKU</td>
                  <td class="text-right tabular">
                    ${canEdit ? `<input type="number" step="0.5" min="0" max="90" value="${c.target_margin_pct}" class="cat-margin-in" data-id="${c.id}" data-name="${escapeHtml(c.name)}" style="width:96px;text-align:right" />` : `${formatNum(c.target_margin_pct, 1)}%`}
                  </td>
                  ${canEdit ? `<td class="text-right"><button type="button" class="btn btn-soft btn-xs btn-save-cat" data-id="${c.id}">Simpan</button></td>` : ''}
                </tr>
              `
                )
                .join('')}
            </tbody>
          </table>
        </div>
      </section>
    `;

    body.querySelectorAll('.btn-save-cat').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.id;
        const inp = body.querySelector(`.cat-margin-in[data-id="${id}"]`);
        try {
          await request(`/api/v1/categories/${id}`, {
            method: 'PUT',
            body: { name: inp.dataset.name, target_margin_pct: Number(inp.value) },
          });
          toast('Target margin kategori diperbarui.', 'success');
          renderMasterView();
        } catch (err) {
          toast(err.message, 'error');
        }
      });
    });
  }

  // ===========================================================================
  // VIEW 6: DRAF PURCHASE ORDER (RESTOCK EXPORT)
  // ===========================================================================
  async function renderExportsView() {
    const container = document.getElementById('view-container');
    try {
      const data = await request(`/api/v1/exports/restock?format=json&include_pending=${state.poIncludePending}`);
      const qs = `include_pending=${state.poIncludePending}`;

      container.innerHTML = `
        <div class="toolbar">
          <div class="toolbar-group">
            <label style="display:inline-flex;align-items:center;gap:7px;font-size:13px;font-weight:600;cursor:pointer">
              <input type="checkbox" id="po-inc-pending" ${state.poIncludePending ? 'checked' : ''} />
              Sertakan juga rekomendasi Restock berstatus Pending (Simulasi PO)
            </label>
          </div>
          <div class="toolbar-group">
            <a class="btn btn-secondary btn-sm" href="${authUrl(`/api/v1/exports/restock?format=csv&${qs}`)}" target="_blank">Ekspor CSV per Supplier</a>
            <a class="btn btn-primary btn-sm" href="${authUrl(`/api/v1/exports/restock?format=pdf&${qs}`)}" target="_blank">Cetak / Simpan PDF Draf PO</a>
          </div>
        </div>

        <div class="kpi-grid" style="grid-template-columns:repeat(3,1fr)">
          <div class="kpi-card">
            <div class="kpi-label">Total Supplier dalam Draf</div>
            <div class="kpi-value">${data.suppliers.length}</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">Total SKU Restock</div>
            <div class="kpi-value">${data.total_skus} SKU</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">Grand Total Estimasi PO</div>
            <div class="kpi-value" style="color:var(--brand-primary)">${formatIDR(data.grand_total_cost)}</div>
          </div>
        </div>

        ${
          data.suppliers.length
            ? data.suppliers
                .map(
                  (sup) => `
              <section class="card mb-16">
                <div class="card-header">
                  <div>
                    <h2 class="card-title">${escapeHtml(sup.supplier_name)} <span class="text-muted" style="font-weight:500">(${escapeHtml(sup.supplier_code)})</span></h2>
                    <p class="card-subtitle">Kontak: ${escapeHtml(sup.supplier_phone)} · Lead Time: ${sup.lead_time_days} hari</p>
                  </div>
                  <div class="text-right">
                    <div class="text-muted" style="font-size:11px;font-weight:600">SUBTOTAL SUPPLIER</div>
                    <div class="fw-700 tabular" style="font-size:16px;color:var(--brand-primary)">${formatIDR(sup.total_cost)}</div>
                  </div>
                </div>
                <div class="table-wrap">
                  <table class="data-table">
                    <thead>
                      <tr>
                        <th>SKU</th>
                        <th>Nama Produk</th>
                        <th>Status</th>
                        <th class="text-right">Qty Order</th>
                        <th class="text-right">MOQ</th>
                        <th class="text-right">HPP Satuan</th>
                        <th class="text-right">Subtotal PO</th>
                        <th>Disetujui Oleh</th>
                      </tr>
                    </thead>
                    <tbody>
                      ${sup.items
                        .map(
                          (i) => `
                        <tr>
                          <td><code>${escapeHtml(i.sku)}</code></td>
                          <td class="fw-600">${escapeHtml(i.product_name)}</td>
                          <td><span class="badge badge-${i.status}">${escapeHtml(STATUS_LABEL[i.status] || i.status)}</span></td>
                          <td class="text-right tabular fw-700">${formatNum(i.order_qty)} ${escapeHtml(i.unit_name)}</td>
                          <td class="text-right tabular">${i.moq}</td>
                          <td class="text-right tabular">${formatIDR(i.default_cost)}</td>
                          <td class="text-right tabular fw-700">${formatIDR(i.est_line_cost)}</td>
                          <td style="font-size:12px">${escapeHtml(i.approved_by || '-')}</td>
                        </tr>
                      `
                        )
                        .join('')}
                    </tbody>
                  </table>
                </div>
              </section>
            `
                )
                .join('')
            : '<div class="card empty-state">Belum ada rekomendasi restock berstatus Approved/Modified. Setujui rekomendasi di menu Rekomendasi DSS atau centang opsi simulasi di atas.</div>'
        }
      `;

      document.getElementById('po-inc-pending').addEventListener('change', (e) => {
        state.poIncludePending = e.target.checked;
        renderExportsView();
      });
    } catch (err) {
      container.innerHTML = `<div class="form-alert">Gagal memuat draf PO: ${escapeHtml(err.message)}</div>`;
    }
  }

  // ===========================================================================
  // VIEW 7: PENGATURAN, PENGGUNA & AUDIT LOG (OWNER_ADMIN ONLY)
  // ===========================================================================
  async function renderSettingsView() {
    const container = document.getElementById('view-container');
    container.innerHTML = `
      <div class="tabs" id="settings-tabs">
        <button type="button" class="tab-btn ${state.settingsTab === 'parameters' ? 'active' : ''}" data-tab="parameters">Parameter Global DSS</button>
        <button type="button" class="tab-btn ${state.settingsTab === 'users' ? 'active' : ''}" data-tab="users">Manajemen Pengguna (RBAC)</button>
        <button type="button" class="tab-btn ${state.settingsTab === 'audit' ? 'active' : ''}" data-tab="audit">Audit Log Sistem</button>
      </div>
      <div id="settings-tab-body"><div class="loading-state">Memuat konfigurasi...</div></div>
    `;

    document.querySelectorAll('#settings-tabs .tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.settingsTab = btn.dataset.tab;
        renderSettingsView();
      });
    });

    const body = document.getElementById('settings-tab-body');
    try {
      if (state.settingsTab === 'parameters') {
        const res = await request('/api/v1/settings/parameters');
        const map = {};
        (res.parameters || []).forEach((p) => (map[p.param_key] = p.value));

        body.innerHTML = `
          <section class="card" style="max-width:780px">
            <div class="card-header">
              <div>
                <h2 class="card-title">Konfigurasi Parameter Global DSS (FR-03)</h2>
                <p class="card-subtitle">Semua perubahan tercatat di audit log dan dapat langsung menghitung ulang rekomendasi</p>
              </div>
            </div>
            <div class="form-grid-2">
              <div class="form-group"><label for="sp-store">Nama Supermarket</label><input id="sp-store" type="text" value="${escapeHtml(map.store_name || 'Amanmart')}" /></div>
              <div class="form-group"><label for="sp-tag">Tagline</label><input id="sp-tag" type="text" value="${escapeHtml(map.store_tagline || 'Halal Terjangkau')}" /></div>
              <div class="form-group"><label for="sp-dead">Ambang Dead Stock (Hari tanpa jual)</label><input id="sp-dead" type="number" min="7" value="${map.dead_stock_days ?? 45}" /></div>
              <div class="form-group"><label for="sp-exp">Ambang Near-Expire (Hari sebelum exp)</label><input id="sp-exp" type="number" min="3" value="${map.near_expire_days ?? 30}" /></div>
              <div class="form-group"><label for="sp-z">Service Level Faktor Z (Kelas A)</label><input id="sp-z" type="number" step="0.01" value="${map.service_level_z ?? 1.65}" /></div>
              <div class="form-group"><label for="sp-margin">Target Margin Kotor Minimum (%)</label><input id="sp-margin" type="number" step="0.5" value="${map.min_margin_pct ?? 15}" /></div>
              <div class="form-group"><label for="sp-mba">Minimum Struk Aktifkan Apriori</label><input id="sp-mba" type="number" min="100" value="${map.mba_min_receipts ?? 3000}" /></div>
              <div class="form-group"><label for="sp-cool">Cooldown Penolakan (Hari)</label><input id="sp-cool" type="number" min="1" value="${map.reject_cooldown_days ?? 7}" /></div>
            </div>
            <div class="form-group mt-12">
              <label for="sp-notif">Kanal Notifikasi Ringkasan Pagi (FR-17)</label>
              <select id="sp-notif">
                <option value="in_app" ${map.notif_channel === 'in_app' ? 'selected' : ''}>In-App Dashboard Alert (Aktif)</option>
                <option value="email" ${map.notif_channel === 'email' ? 'selected' : ''}>In-App + Email Ringkasan Pagi (Siap Gateway)</option>
                <option value="whatsapp" ${map.notif_channel === 'whatsapp' ? 'selected' : ''}>In-App + WhatsApp Gateway (Siap Gateway)</option>
              </select>
            </div>
            <div class="mt-20">
              <button type="button" class="btn btn-primary" id="btn-save-params">Simpan Parameter &amp; Hitung Ulang Mesin DSS</button>
            </div>
          </section>
        `;

        document.getElementById('btn-save-params').addEventListener('click', async () => {
          try {
            await request('/api/v1/settings/parameters', {
              method: 'PUT',
              body: {
                recalculate: true,
                parameters: {
                  store_name: document.getElementById('sp-store').value.trim() || 'Amanmart',
                  store_tagline: document.getElementById('sp-tag').value.trim(),
                  dead_stock_days: Number(document.getElementById('sp-dead').value),
                  near_expire_days: Number(document.getElementById('sp-exp').value),
                  service_level_z: Number(document.getElementById('sp-z').value),
                  min_margin_pct: Number(document.getElementById('sp-margin').value),
                  mba_min_receipts: Number(document.getElementById('sp-mba').value),
                  reject_cooldown_days: Number(document.getElementById('sp-cool').value),
                  notif_channel: document.getElementById('sp-notif').value,
                },
              },
            });
            toast('Parameter global disimpan & rekomendasi DSS diperbarui.', 'success');
            loadNotifications();
          } catch (err) {
            toast(err.message, 'error');
          }
        });
      } else if (state.settingsTab === 'users') {
        const res = await request('/api/v1/users');
        const users = res.users || [];
        body.innerHTML = `
          <div class="toolbar">
            <span class="text-secondary">Anggota tim baru cukup masuk menggunakan <strong>Akun Google</strong> mereka — akun akan muncul otomatis di daftar ini agar Owner/Admin dapat mengatur perannya.</span>
          </div>
          <section class="card" style="padding:0;overflow:hidden">
            <div class="table-wrap">
              <table class="data-table">
                <thead>
                  <tr>
                    <th>Nama Lengkap</th>
                    <th>Email</th>
                    <th>Peran (RBAC)</th>
                    <th>Status</th>
                    <th class="text-right">Aksi</th>
                  </tr>
                </thead>
                <tbody>
                  ${users
                    .map(
                      (u) => `
                    <tr>
                      <td class="fw-700">${escapeHtml(u.full_name)}</td>
                      <td>${escapeHtml(u.email)}</td>
                      <td>
                        <select class="usr-role-sel" data-id="${escapeHtml(u.id)}" style="width:240px">
                          <option value="owner_admin" ${u.role_code === 'owner_admin' ? 'selected' : ''}>Owner / Admin IT</option>
                          <option value="store_manager" ${u.role_code === 'store_manager' ? 'selected' : ''}>Manajer Toko / Operasional &amp; Promo</option>
                          <option value="purchasing_staff" ${u.role_code === 'purchasing_staff' ? 'selected' : ''}>Staff Purchasing / Data</option>
                        </select>
                      </td>
                      <td><span class="badge ${u.is_active ? 'badge-success' : 'badge-danger'}">${u.is_active ? 'Aktif' : 'Nonaktif'}</span></td>
                      <td class="text-right">
                        <button type="button" class="btn ${u.is_active ? 'btn-danger-soft' : 'btn-soft'} btn-xs btn-toggle-user" data-id="${escapeHtml(u.id)}" data-active="${u.is_active ? 0 : 1}">
                          ${u.is_active ? 'Nonaktifkan' : 'Aktifkan'}
                        </button>
                      </td>
                    </tr>
                  `
                    )
                    .join('')}
                </tbody>
              </table>
            </div>
          </section>
        `;

        body.querySelectorAll('.usr-role-sel').forEach((sel) => {
          sel.addEventListener('change', async () => {
            try {
              await request(`/api/v1/users/${encodeURIComponent(sel.dataset.id)}`, {
                method: 'PUT',
                body: { role_code: sel.value },
              });
              toast('Peran pengguna berhasil diperbarui.', 'success');
            } catch (err) {
              toast(err.message, 'error');
              renderSettingsView();
            }
          });
        });
        body.querySelectorAll('.btn-toggle-user').forEach((btn) => {
          btn.addEventListener('click', async () => {
            try {
              await request(`/api/v1/users/${encodeURIComponent(btn.dataset.id)}`, {
                method: 'PUT',
                body: { is_active: btn.dataset.active === '1' },
              });
              toast('Status akun diperbarui.', 'success');
              renderSettingsView();
            } catch (err) {
              toast(err.message, 'error');
            }
          });
        });
      } else {
        const res = await request('/api/v1/audit-logs');
        const logs = res.audit_logs || [];
        body.innerHTML = `
          <section class="card" style="padding:0;overflow:hidden">
            <div class="table-wrap">
              <table class="data-table">
                <thead>
                  <tr>
                    <th>Waktu</th>
                    <th>Pengguna</th>
                    <th>Aksi</th>
                    <th>Detail</th>
                  </tr>
                </thead>
                <tbody>
                  ${logs
                    .map(
                      (l) => `
                    <tr>
                      <td class="tabular" style="white-space:nowrap">${escapeHtml(l.created_at)}</td>
                      <td><div class="fw-600">${escapeHtml(l.full_name || 'Sistem')}</div><div class="text-muted" style="font-size:11.5px">${escapeHtml(l.email || '')}</div></td>
                      <td><code>${escapeHtml(l.action_type)}</code></td>
                      <td style="font-size:12px;color:var(--text-secondary)">${escapeHtml(JSON.stringify(l.detail))}</td>
                    </tr>
                  `
                    )
                    .join('')}
                </tbody>
              </table>
            </div>
          </section>
        `;
      }
    } catch (err) {
      body.innerHTML = `<div class="form-alert">Gagal memuat pengaturan: ${escapeHtml(err.message)}</div>`;
    }
  }

  function renderRealtimeNotifications(list) {
    if (!state.user) return;
    const uid = state.user.id;
    const role = state.user.role_code;
    const filtered = (list || [])
      .filter((n) => n.targetRole === 'all' || n.targetRole === role || role === 'owner_admin')
      .map((n) => ({
        ...n,
        is_read: (n.readByUids || []).includes(uid),
      }));
    const unread = filtered.filter((n) => !n.is_read).length;
    const badge = document.getElementById('notif-badge');
    if (unread > 0) {
      badge.textContent = unread;
      badge.classList.remove('hidden');
    } else {
      badge.classList.add('hidden');
    }
    const listEl = document.getElementById('notif-list');
    if (!filtered.length) {
      listEl.innerHTML = '<div class="empty-state" style="padding:24px">Tidak ada peringatan baru.</div>';
      return;
    }
    listEl.innerHTML = filtered
      .map(
        (n) => `
        <div class="notif-item ${n.is_read ? '' : 'unread'}">
          <div class="notif-item-top">
            <span class="badge badge-${n.severity === 'high' ? 'high' : n.severity === 'warning' ? 'warn' : 'info'}">${escapeHtml(String(n.category || '').replace('_', ' '))}</span>
            ${!n.is_read ? `<button class="btn btn-ghost btn-xs notif-read-btn" data-id="${escapeHtml(n.id)}">Tandai dibaca</button>` : '<span class="text-muted" style="font-size:11px">Dibaca</span>'}
          </div>
          <div class="fw-700" style="font-size:13px">${escapeHtml(n.title)}</div>
          <div class="text-secondary" style="font-size:12px">${escapeHtml(n.message)}</div>
        </div>
      `
      )
      .join('');
    listEl.querySelectorAll('.notif-read-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        await request(`/api/v1/notifications/${encodeURIComponent(btn.dataset.id)}/read`, { method: 'PATCH' });
      });
    });
  }

  // ===========================================================================
  // GLOBAL EVENT BINDINGS & FIREBASE AUTH BOOTSTRAP
  // ===========================================================================
  function bindGlobalEvents() {
    const fb = window.AmanmartFirebase;
    const openBrowserLink = document.getElementById('open-browser-signin');
    if (fb && openBrowserLink) {
      openBrowserLink.href = fb.getStandaloneUrl();
      if (fb.isEmbeddedPreview()) {
        openBrowserLink.classList.remove('hidden');
      }
    }

    // Google Sign-In popup button
    document.getElementById('google-signin-btn').addEventListener('click', async () => {
      const errEl = document.getElementById('login-error');
      const btn = document.getElementById('google-signin-btn');
      errEl.classList.add('hidden');
      btn.disabled = true;
      try {
        await window.AmanmartFirebase.signInWithGoogle();
      } catch (err) {
        const code = err?.code || '';
        const popupIssue = [
          'auth/popup-blocked',
          'auth/popup-closed-by-user',
          'auth/cancelled-popup-request',
          'auth/unauthorized-domain',
        ].includes(code);
        if (popupIssue && openBrowserLink) {
          openBrowserLink.href = window.AmanmartFirebase.getStandaloneUrl();
          openBrowserLink.classList.remove('hidden');
        }
        errEl.textContent =
          code === 'auth/unauthorized-domain'
            ? 'Domain sedang dipropagasi (maks. 60 detik). Muat ulang halaman atau buka langsung di tab browser baru.'
            : code === 'auth/popup-blocked'
              ? 'Popup masuk diblokir browser. Izinkan popup atau klik "Buka di Browser untuk Masuk".'
              : err?.message || 'Gagal masuk dengan Akun Google.';
        errEl.classList.remove('hidden');
      } finally {
        btn.disabled = false;
      }
    });

    // Logout
    document.getElementById('logout-btn').addEventListener('click', async () => {
      await window.AmanmartFirebase?.signOutUser?.();
      setCachedToken(null);
      state.user = null;
      showLogin();
      toast('Anda telah keluar dari sesi Amanmart DSS.');
    });

    window.addEventListener('amanmart:unauthorized', () => {
      state.user = null;
      showLogin();
    });

    document.getElementById('menu-toggle-btn').addEventListener('click', () => {
      document.getElementById('sidebar').classList.add('open');
      document.getElementById('sidebar-backdrop').classList.remove('hidden');
    });
    document.getElementById('sidebar-close-btn').addEventListener('click', closeMobileSidebar);
    document.getElementById('sidebar-backdrop').addEventListener('click', closeMobileSidebar);

    const notifPanel = document.getElementById('notif-panel');
    document.getElementById('notif-toggle-btn').addEventListener('click', () => {
      notifPanel.classList.toggle('hidden');
    });
    document.getElementById('notif-close-btn').addEventListener('click', () => {
      notifPanel.classList.add('hidden');
    });

    document.getElementById('modal-close-btn').addEventListener('click', closeModal);
    document.getElementById('modal-root').addEventListener('click', (e) => {
      if (e.target.id === 'modal-root') closeModal();
    });
  }

  async function waitForFirebaseClient() {
    for (let i = 0; i < 60; i++) {
      if (window.AmanmartFirebase) return window.AmanmartFirebase;
      await new Promise((r) => setTimeout(r, 50));
    }
    return null;
  }

  async function bootstrap() {
    const fb = await waitForFirebaseClient();
    bindGlobalEvents();
    if (!fb) {
      showLogin();
      return;
    }

    fb.watchAuthAndRealtime({
      onAuthChange: async (fbUser) => {
        if (!fbUser) {
          setCachedToken(null);
          state.user = null;
          showLogin();
          return;
        }
        try {
          const tok = await fbUser.getIdToken();
          setCachedToken(tok);
          const me = await request('/api/v1/auth/me');
          state.user = me.user;
          showApp();
        } catch (err) {
          const errEl = document.getElementById('login-error');
          errEl.textContent = err.message;
          errEl.classList.remove('hidden');
          showLogin();
        }
      },
      onUserProfile: (profile) => {
        if (state.user && profile.role && profile.role !== state.user.role_code) {
          state.user.role_code = profile.role;
          renderUserCard();
          renderSidebarNav();
        }
      },
      onNotifications: (list) => {
        renderRealtimeNotifications(list);
      },
    });
  }

  document.addEventListener('DOMContentLoaded', bootstrap);
})();
