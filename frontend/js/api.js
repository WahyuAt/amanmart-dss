/**
 * API Client & Formatting Utilities for Amanmart DSS Retail MVP
 */
window.AmanmartAPI = (() => {
  const TOKEN_KEY = 'amanmart_dss_token';
  const USER_KEY = 'amanmart_dss_user';

  function getToken() {
    return localStorage.getItem(TOKEN_KEY);
  }

  function setSession(token, user) {
    localStorage.setItem(TOKEN_KEY, token);
    localStorage.setItem(USER_KEY, JSON.stringify(user));
  }

  function clearSession() {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(USER_KEY);
  }

  function getStoredUser() {
    try {
      const raw = localStorage.getItem(USER_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  async function request(path, options = {}) {
    const headers = new Headers(options.headers || {});
    const token = getToken();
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

    if (res.status === 401 && !path.includes('/auth/login')) {
      clearSession();
      window.dispatchEvent(new CustomEvent('amanmart:unauthorized'));
      throw new Error('Sesi Anda telah berakhir. Silakan login kembali.');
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
    const token = getToken();
    const sep = path.includes('?') ? '&' : '?';
    return token ? `${path}${sep}token=${encodeURIComponent(token)}` : path;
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
    getToken,
    setSession,
    clearSession,
    getStoredUser,
    request,
    authUrl,
    formatIDR,
    formatNum,
    formatDateID,
    escapeHtml,
    toast,
  };
})();
