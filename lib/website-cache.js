'use strict';

const crypto = require('node:crypto');

const MEDIA_CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const META_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

// Per-DB instance WeakMap so unit tests with separate mock DB objects remain 100% isolated
const dbStateMap = new WeakMap();

function getDbState(db) {
  if (!db || (typeof db !== 'object' && typeof db !== 'function')) return null;
  let state = dbStateMap.get(db);
  if (!state) {
    state = {
      media: new Map(),
      mediaInFlight: new Map(),
      loginUi: null,
      loginUiAt: 0,
      loginUiInFlight: null,
      dashboardMeta: null,
      dashboardMetaAt: 0,
      dashboardMetaInFlight: null,
    };
    dbStateMap.set(db, state);
  }
  return state;
}

function invalidateWebsiteCache(db) {
  const state = getDbState(db);
  if (!state) return;
  state.media.clear();
  state.mediaInFlight.clear();
  state.loginUi = null;
  state.loginUiAt = 0;
  state.dashboardMeta = null;
  state.dashboardMetaAt = 0;
}

function computeEtag(buf) {
  if (!buf || !buf.length) return null;
  return `"${crypto.createHash('sha1').update(buf).digest('hex').slice(0, 16)}"`;
}

const MEDIA_QUERIES = {
  logo: {
    sql: 'SELECT logo_data AS data, logo_mime AS mime, logo_url AS url FROM website_settings WHERE id = 1',
    defaultMime: 'image/png',
  },
  favicon: {
    sql: 'SELECT favicon_data AS data, favicon_mime AS mime, favicon_url AS url FROM website_settings WHERE id = 1',
    defaultMime: 'image/x-icon',
  },
  dashboard_banner: {
    sql: 'SELECT dashboard_banner_data AS data, dashboard_banner_mime AS mime, dashboard_banner_url AS url FROM website_settings WHERE id = 1',
    defaultMime: 'image/png',
  },
  login_side_image: {
    sql: 'SELECT login_side_image_data AS data, login_side_image_mime AS mime, NULL::text AS url FROM website_settings WHERE id = 1',
    defaultMime: 'image/png',
  },
  login_popup_image: {
    sql: `SELECT COALESCE(login_popup_image_data, dashboard_popup_image_data) AS data,
                 COALESCE(login_popup_image_mime, dashboard_popup_image_mime, 'image/png') AS mime,
                 NULL::text AS url
          FROM website_settings WHERE id = 1`,
    defaultMime: 'image/png',
  },
  dashboard_popup_image: {
    sql: `SELECT COALESCE(dashboard_popup_image_data, login_popup_image_data) AS data,
                 COALESCE(dashboard_popup_image_mime, login_popup_image_mime, 'image/png') AS mime,
                 NULL::text AS url
          FROM website_settings WHERE id = 1`,
    defaultMime: 'image/png',
  },
};

async function getWebsiteMediaAsset(db, key) {
  const spec = MEDIA_QUERIES[key];
  if (!spec || !db) return null;
  const state = getDbState(db);
  const now = Date.now();
  const cached = state.media.get(key);
  if (cached && now - cached.cachedAt < MEDIA_CACHE_TTL_MS) {
    return cached;
  }
  if (state.mediaInFlight.has(key)) {
    return state.mediaInFlight.get(key);
  }
  const p = (async () => {
    try {
      const res = await db.query(spec.sql);
      const row = (res && res.rows && res.rows[0]) || null;
      const data = row && row.data
        ? (Buffer.isBuffer(row.data) ? row.data : Buffer.from(row.data))
        : null;
      const entry = {
        data,
        mime: (row && row.mime) || spec.defaultMime,
        url: (row && row.url) || null,
        etag: computeEtag(data),
        cachedAt: Date.now(),
      };
      state.media.set(key, entry);
      return entry;
    } finally {
      state.mediaInFlight.delete(key);
    }
  })();
  state.mediaInFlight.set(key, p);
  return p;
}

async function getWebsiteLoginUiSettings(db) {
  if (!db) return null;
  const state = getDbState(db);
  const now = Date.now();
  if (state.loginUi && now - state.loginUiAt < META_CACHE_TTL_MS) {
    return state.loginUi;
  }
  if (state.loginUiInFlight) return state.loginUiInFlight;

  const p = (async () => {
    try {
      const res = await db.query(
        `SELECT (login_side_image_data IS NOT NULL) AS has_side_image,
                login_side_image_enabled,
                (login_popup_image_data IS NOT NULL) AS has_popup,
                login_popup_enabled,
                login_popup_link,
                (dashboard_popup_image_data IS NOT NULL) AS has_dashboard_popup,
                dashboard_popup_enabled,
                dashboard_popup_link
         FROM website_settings WHERE id = 1 LIMIT 1`,
      );
      const row = (res && res.rowCount > 0 && res.rows[0]) ? res.rows[0] : null;
      state.loginUi = row;
      state.loginUiAt = Date.now();
      return row;
    } finally {
      state.loginUiInFlight = null;
    }
  })();
  state.loginUiInFlight = p;
  return p;
}

async function getWebsiteDashboardSettings(db) {
  if (!db) return null;
  const state = getDbState(db);
  const now = Date.now();
  if (state.dashboardMeta && now - state.dashboardMetaAt < META_CACHE_TTL_MS) {
    return state.dashboardMeta;
  }
  if (state.dashboardMetaInFlight) return state.dashboardMetaInFlight;

  const p = (async () => {
    try {
      const res = await db.query(
        `SELECT news_ticker, news_ticker_enabled,
                dashboard_banner_enabled,
                (dashboard_banner_data IS NOT NULL) AS has_dashboard_banner,
                dashboard_banner_url,
                (dashboard_popup_image_data IS NOT NULL) AS has_dashboard_popup,
                dashboard_popup_enabled, dashboard_popup_link, dashboard_popup_frequency,
                (login_popup_image_data IS NOT NULL) AS has_login_popup,
                login_popup_enabled, login_popup_link,
                updated_at, website_name
         FROM website_settings WHERE id = 1 LIMIT 1`,
      );
      const row = (res && res.rowCount > 0 && res.rows[0]) ? res.rows[0] : null;
      state.dashboardMeta = row;
      state.dashboardMetaAt = Date.now();
      return row;
    } finally {
      state.dashboardMetaInFlight = null;
    }
  })();
  state.dashboardMetaInFlight = p;
  return p;
}

async function warmupWebsiteCache(db) {
  if (!db) return;
  await Promise.allSettled([
    getWebsiteLoginUiSettings(db),
    getWebsiteDashboardSettings(db),
    getWebsiteMediaAsset(db, 'logo'),
    getWebsiteMediaAsset(db, 'favicon'),
    getWebsiteMediaAsset(db, 'login_side_image'),
    getWebsiteMediaAsset(db, 'login_popup_image'),
    getWebsiteMediaAsset(db, 'dashboard_popup_image'),
    getWebsiteMediaAsset(db, 'dashboard_banner'),
  ]);
}

module.exports = {
  invalidateWebsiteCache,
  getWebsiteMediaAsset,
  getWebsiteLoginUiSettings,
  getWebsiteDashboardSettings,
  warmupWebsiteCache,
};
