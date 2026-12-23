/**
 * API Client & Formatting Utilities for Amanmart DSS Retail MVP
 * Authenticates requests using verified Firebase ID tokens (no custom JWTs or passwords).
 */
window.AmanmartAPI = (() => {
  let cachedToken = null;

  function setCachedToken(tok) {
    cachedToken = tok;
  }

  async function getToken() {
    if (window.AmanmartFirebase?.getFreshIdToken) {
      const fresh = await window.AmanmartFirebase.getFreshIdToken(false);
      if (fresh) {
        cachedToken = fresh;
        return fresh;
      }
    }
    return cachedToken;
  }

  async function request(path, options = {}) {
    const headers = new Headers(options.headers || {});
    const token = await getToken();
    if (token) {
      headers.set('Authorization', `Bearer ${token}`);
    }
    if (options.body && !(options.body instanceof FormData) && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }

    const res = await fetch(path, {
      ...options,
      headers,
      body:
        options.body && !(options.body instanceof FormData) && typeof options.body !== 'string'
          ? JSON.stringify(options.body)
          : options.body,
    });

    if (res.status === 401) {
      cachedToken = null;
      window.dispatchEvent(new CustomEvent('amanmart:unauthorized'));
      throw new Error('Sesi Google Anda telah berakhir. Silakan masuk kembali.');
    }

    const ct = res.headers.get('content-type') || '';
    const data = ct.includes('application/json') ? await res.json() : await res.text();

    if (!res.ok) {
      const msg = (data && data.detail) || (typeof data === 'string' && data) || `Kesalahan server (${res.status})`;
      throw new Error(msg);
    }
    return data;
  }

  function authUrl(path) {
    const sep = path.includes('?') ? '&' : '?';
    return cachedToken ? `${path}${sep}token=${encodeURIComponent(cachedToken)}` : path;
  }

  function formatIDR(val) {
    const n = Number(val || 0);
    const sign = n < 0 ? '-' : '';
    return `${sign}Rp ${Math.round(Math.abs(n)).toLocaleString('id-ID')}`;
  }

  function formatNum(val, decimals = 0) {
    const n = Number(val || 0);
    return n.toLocaleString('id-ID', {
      minimumFractionDigits: decimals,
      maximumFractionDigits: decimals,
    });
  }

  function formatDateID(iso) {
    if (!iso) return '-';
    try {
      const d = new Date(iso.length === 10 ? `${iso}T00:00:00` : iso);
      return d.toLocaleDateString('id-ID', { day: '2-digit', month: 'short', year: 'numeric' });
    } catch {
      return iso;
    }
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  function toast(message, type = 'default') {
    const container = document.getElementById('toast-container');
    if (!container) return;
    const el = document.createElement('div');
    el.className = `toast ${type === 'success' ? 'toast-success' : type === 'error' ? 'toast-error' : ''}`;
    el.textContent = message;
    container.appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transition = 'opacity 0.25s ease';
      setTimeout(() => el.remove(), 260);
    }, 3400);
  }

  return {
    setCachedToken,
    getToken,
    request,
    authUrl,
    formatIDR,
    formatNum,
    formatDateID,
    escapeHtml,
    toast,
  };
})();
