/**
 * Interactive SVG Data Visualizations for Amanmart DSS Retail MVP
 * Zero external chart library dependency — crisp, responsive, fast, with hover tooltips.
 */
window.AmanmartCharts = (() => {
  const { formatIDR, formatNum, escapeHtml } = window.AmanmartAPI;

  function renderRevenueTrend(container, dailyTrend) {
    if (!container) return;
    if (!dailyTrend || dailyTrend.length === 0) {
      container.innerHTML = '<div class="empty-state">Belum ada data transaksi pada periode ini.</div>';
      return;
    }

    const width = 680;
    const height = 240;
    const pad = { top: 18, right: 16, bottom: 32, left: 66 };
    const innerW = width - pad.left - pad.right;
    const innerH = height - pad.top - pad.bottom;

    const maxVal = Math.max(...dailyTrend.map((d) => Number(d.revenue || 0)), 1);
    const niceMax = Math.ceil(maxVal / 1_000_000) * 1_000_000 || maxVal * 1.15;

    const xOf = (i) =>
      dailyTrend.length === 1 ? pad.left + innerW / 2 : pad.left + (i / (dailyTrend.length - 1)) * innerW;
    const yOf = (v) => pad.top + innerH - (Math.max(0, Number(v || 0)) / niceMax) * innerH;

    const revPts = dailyTrend.map((d, i) => [xOf(i), yOf(d.revenue)]);
    const profPts = dailyTrend.map((d, i) => [xOf(i), yOf(d.gross_profit)]);

    const linePath = (pts) => pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' ');
    const areaPath =
      linePath(revPts) +
      ` L${revPts[revPts.length - 1][0].toFixed(1)},${(pad.top + innerH).toFixed(1)} L${revPts[0][0].toFixed(1)},${(pad.top + innerH).toFixed(1)} Z`;

    // Horizontal grid lines (4 ticks)
    let gridSvg = '';
    for (let t = 0; t <= 4; t++) {
      const val = (niceMax / 4) * t;
      const y = yOf(val);
      const label = val >= 1_000_000 ? `${(val / 1_000_000).toFixed(1)} jt` : `${Math.round(val / 1000)} rb`;
      gridSvg += `
        <line x1="${pad.left}" y1="${y}" x2="${width - pad.right}" y2="${y}" stroke="#E6EDE7" stroke-dasharray="3 3" />
        <text x="${pad.left - 8}" y="${y + 4}" text-anchor="end" font-size="10.5" fill="#76867B">${label}</text>
      `;
    }

    // X-axis labels (max 7 labels)
    const step = Math.max(1, Math.ceil(dailyTrend.length / 7));
    let xLabels = '';
    dailyTrend.forEach((d, i) => {
      if (i % step === 0 || i === dailyTrend.length - 1) {
        const shortD = d.sale_date.slice(5); // MM-DD
        xLabels += `<text x="${xOf(i)}" y="${height - 8}" text-anchor="middle" font-size="10.5" fill="#76867B">${shortD}</text>`;
      }
    });

    // Interactive hover hit targets & dots
    let pointsSvg = '';
    dailyTrend.forEach((d, i) => {
      const cx = revPts[i][0];
      const cy = revPts[i][1];
      const py = profPts[i][1];
      pointsSvg += `
        <circle cx="${cx}" cy="${cy}" r="3.2" fill="#007A33" stroke="#fff" stroke-width="1.5" />
        <circle cx="${cx}" cy="${py}" r="2.6" fill="#7CC22B" stroke="#fff" stroke-width="1.2" />
        <rect class="trend-hit" data-idx="${i}" x="${cx - 14}" y="${pad.top}" width="28" height="${innerH}" fill="transparent" style="cursor:pointer" />
      `;
    });

    container.innerHTML = `
      <svg viewBox="0 0 ${width} ${height}" style="width:100%;height:auto;display:block;" role="img" aria-label="Grafik Tren Omzet dan Laba Kotor Harian">
        <defs>
          <linearGradient id="amanRevGrad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#0BA746" stop-opacity="0.22" />
            <stop offset="100%" stop-color="#0BA746" stop-opacity="0.01" />
          </linearGradient>
        </defs>
        ${gridSvg}
        <path d="${areaPath}" fill="url(#amanRevGrad)" />
        <path d="${linePath(revPts)}" fill="none" stroke="#007A33" stroke-width="2.4" stroke-linejoin="round" stroke-linecap="round" />
        <path d="${linePath(profPts)}" fill="none" stroke="#7CC22B" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" />
        ${xLabels}
        ${pointsSvg}
      </svg>
      <div class="chart-tooltip hidden"></div>
    `;

    const tooltip = container.querySelector('.chart-tooltip');
    container.querySelectorAll('.trend-hit').forEach((el) => {
      el.addEventListener('mouseenter', (ev) => {
        const idx = Number(el.dataset.idx);
        const d = dailyTrend[idx];
        const mgn = d.revenue > 0 ? ((d.gross_profit / d.revenue) * 100).toFixed(1) : '0.0';
        tooltip.innerHTML = `
          <div style="font-weight:700;margin-bottom:3px">${escapeHtml(d.sale_date)}</div>
          <div>Omzet: <strong>${formatIDR(d.revenue)}</strong></div>
          <div>Laba Kotor: <strong>${formatIDR(d.gross_profit)}</strong> (${mgn}%)</div>
          <div>Terjual: ${formatNum(d.qty_sold, 0)} unit</div>
        `;
        tooltip.classList.remove('hidden');
        const rect = container.getBoundingClientRect();
        const x = Math.min(rect.width - 190, Math.max(8, ev.clientX - rect.left + 12));
        const y = Math.max(8, ev.clientY - rect.top - 72);
        tooltip.style.left = `${x}px`;
        tooltip.style.top = `${y}px`;
      });
      el.addEventListener('mouseleave', () => tooltip.classList.add('hidden'));
    });
  }

  function renderPeakHours(container, peakHours) {
    if (!container) return;
    if (!peakHours || peakHours.length === 0) {
      container.innerHTML = '<div class="empty-state">Belum ada data jam transaksi.</div>';
      return;
    }

    const width = 520;
    const height = 225;
    const pad = { top: 18, right: 12, bottom: 30, left: 38 };
    const innerW = width - pad.left - pad.right;
    const innerH = height - pad.top - pad.bottom;

    const maxRec = Math.max(...peakHours.map((h) => Number(h.receipts || 0)), 1);
    const barSlot = innerW / peakHours.length;
    const barW = Math.max(10, Math.min(24, barSlot - 6));

    // Top 3 peak hours highlighted in deep Amanmart green
    const sortedCounts = [...peakHours].map((h) => h.receipts).sort((a, b) => b - a);
    const peakCutoff = sortedCounts[Math.min(2, sortedCounts.length - 1)] || maxRec;

    let barsSvg = '';
    peakHours.forEach((h, i) => {
      const bh = (h.receipts / maxRec) * innerH;
      const x = pad.left + i * barSlot + (barSlot - barW) / 2;
      const y = pad.top + innerH - bh;
      const isPeak = h.receipts >= peakCutoff && h.receipts > 0;
      const fill = isPeak ? '#007A33' : '#9FD4A9';
      barsSvg += `
        <rect class="peak-bar" data-idx="${i}" x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(2, bh).toFixed(1)}" rx="4" fill="${fill}" style="cursor:pointer" />
        <text x="${(x + barW / 2).toFixed(1)}" y="${height - 9}" text-anchor="middle" font-size="10" fill="#76867B">${String(h.hour).padStart(2, '0')}</text>
      `;
    });

    let gridSvg = '';
    for (let t = 0; t <= 3; t++) {
      const v = Math.round((maxRec / 3) * t);
      const y = pad.top + innerH - (t / 3) * innerH;
      gridSvg += `
        <line x1="${pad.left}" y1="${y}" x2="${width - pad.right}" y2="${y}" stroke="#E6EDE7" stroke-dasharray="3 3" />
        <text x="${pad.left - 6}" y="${y + 3}" text-anchor="end" font-size="10" fill="#76867B">${v}</text>
      `;
    }

    container.innerHTML = `
      <svg viewBox="0 0 ${width} ${height}" style="width:100%;height:auto;display:block;" role="img" aria-label="Grafik Jam Sibuk Transaksi">
        ${gridSvg}
        ${barsSvg}
      </svg>
      <div class="chart-tooltip hidden"></div>
    `;

    const tooltip = container.querySelector('.chart-tooltip');
    container.querySelectorAll('.peak-bar').forEach((el) => {
      el.addEventListener('mouseenter', (ev) => {
        const h = peakHours[Number(el.dataset.idx)];
        const hrLabel = `${String(h.hour).padStart(2, '0')}:00 – ${String(h.hour).padStart(2, '0')}:59`;
        tooltip.innerHTML = `
          <div style="font-weight:700;margin-bottom:2px">Jam ${hrLabel}</div>
          <div>Jumlah Struk: <strong>${formatNum(h.receipts)}</strong></div>
          <div>Omzet: <strong>${formatIDR(h.revenue)}</strong></div>
        `;
        tooltip.classList.remove('hidden');
        const rect = container.getBoundingClientRect();
        const x = Math.min(rect.width - 170, Math.max(8, ev.clientX - rect.left + 10));
        const y = Math.max(8, ev.clientY - rect.top - 64);
        tooltip.style.left = `${x}px`;
        tooltip.style.top = `${y}px`;
      });
      el.addEventListener('mouseleave', () => tooltip.classList.add('hidden'));
    });
  }

  function renderAbcXyzMatrix(container, matrixRows) {
    if (!container) return;
    const countMap = {};
    (matrixRows || []).forEach((r) => {
      countMap[`${r.abc_class}${r.xyz_class}`] = r.sku_count;
    });

    const cellStyle = {
      AX: 'background:#E6F7EC;color:#0F5A2B;',
      AY: 'background:#EEF9F1;color:#146834;',
      AZ: 'background:#FEF5E6;color:#9A5A0A;',
      BX: 'background:#F2F9F3;color:#275939;',
      BY: 'background:#F7FAF7;color:#395241;',
      BZ: 'background:#FDF4E7;color:#9A5A0A;',
      CX: 'background:#F6F8F7;color:#4B5B50;',
      CY: 'background:#F6F8F7;color:#4B5B50;',
      CZ: 'background:#FDEEEE;color:#A12020;',
    };

    const descMap = {
      AX: 'Prioritas & Stabil',
      AY: 'Prioritas Fluktuatif',
      AZ: 'Tinggi Tak Menentu',
      BX: 'Menengah Stabil',
      BY: 'Menengah Musiman',
      BZ: 'Pantau Stok',
      CX: 'Pelengkap Stabil',
      CY: 'Pelengkap',
      CZ: 'Rawan Dead Stock',
    };

    let html = `
      <div class="matrix-grid">
        <div></div>
        <div class="matrix-head">X (Stabil · CV ≤ 0,5)</div>
        <div class="matrix-head">Y (Fluktuatif · ≤ 1,0)</div>
        <div class="matrix-head">Z (Tak Menentu · &gt; 1,0)</div>
    `;
    ['A', 'B', 'C'].forEach((abc) => {
      const label = abc === 'A' ? 'Kelas A (80%)' : abc === 'B' ? 'Kelas B (15%)' : 'Kelas C (5%)';
      html += `<div class="matrix-row-label">${label}</div>`;
      ['X', 'Y', 'Z'].forEach((xyz) => {
        const key = `${abc}${xyz}`;
        const val = countMap[key] || 0;
        html += `
          <div class="matrix-cell" style="${cellStyle[key]}">
            <div class="matrix-cell-code">${key}</div>
            <div class="matrix-cell-val">${val}</div>
            <div class="matrix-cell-sub">${descMap[key]}</div>
          </div>
        `;
      });
    });
    html += '</div>';
    container.innerHTML = html;
  }

  return { renderRevenueTrend, renderPeakHours, renderAbcXyzMatrix };
})();
