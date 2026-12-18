'use strict';

const SERVICE_KEY = 'emergency_lock';

const DEFAULT_EMERGENCY_LOCK = Object.freeze({
  allIncomingApiOff: false,
  disabledApiUserIds: [],
  disabledApiKeys: [],
  disabledServices: [],
  disabledOperatorIds: [],
  disabledOperatorCodes: [],
  disabledProviderApiIds: [],
  walletDebitOff: false,
  manualWalletAdjustmentOff: false,
  reason: '',
  updatedAt: null,
  updatedBy: null,
});

/**
 * Clean and deduplicate string array inputs.
 */
function normalizeStringList(val, { lowercase = false } = {}) {
  let items = [];
  if (Array.isArray(val)) {
    items = val;
  } else if (typeof val === 'string') {
    items = val.split(/[\r\n,;]+/);
  }
  const seen = new Set();
  const out = [];
  for (const raw of items) {
    let s = String(raw || '').trim();
    if (!s) continue;
    if (lowercase) s = s.toLowerCase();
    if (!seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  }
  return out;
}

/**
 * Normalize raw emergency lock configuration object into canonical structure.
 */
function normalizeEmergencyLockConfig(raw = {}) {
  const src = (raw && typeof raw === 'object') ? raw : {};
  return {
    allIncomingApiOff: Boolean(src.allIncomingApiOff),
    disabledApiUserIds: normalizeStringList(src.disabledApiUserIds, { lowercase: true }),
    disabledApiKeys: normalizeStringList(src.disabledApiKeys, { lowercase: false }),
    disabledServices: normalizeStringList(src.disabledServices, { lowercase: true }),
    disabledOperatorIds: normalizeStringList(src.disabledOperatorIds, { lowercase: true }),
    disabledOperatorCodes: normalizeStringList(src.disabledOperatorCodes, { lowercase: true }),
    disabledProviderApiIds: normalizeStringList(src.disabledProviderApiIds, { lowercase: true }),
    walletDebitOff: Boolean(src.walletDebitOff),
    manualWalletAdjustmentOff: Boolean(src.manualWalletAdjustmentOff),
    reason: String(src.reason || '').trim().slice(0, 300),
    updatedAt: src.updatedAt || null,
    updatedBy: src.updatedBy || null,
  };
}

/**
 * Check if any emergency lock control is currently enabled.
 */
function hasAnyEmergencyLock(config) {
  const c = normalizeEmergencyLockConfig(config);
  return Boolean(
    c.allIncomingApiOff
    || c.disabledApiUserIds.length > 0
    || c.disabledApiKeys.length > 0
    || c.disabledServices.length > 0
    || c.disabledOperatorIds.length > 0
    || c.disabledOperatorCodes.length > 0
    || c.disabledProviderApiIds.length > 0
    || c.walletDebitOff
    || c.manualWalletAdjustmentOff
  );
}

/**
 * Create a scoped Emergency Lock manager backed by admin_service_settings.
 */
function createEmergencyLockService({
  db,
  encryptServiceConfig,
  decryptServiceConfig,
  cacheTtlMs = 15_000,
} = {}) {
  let cachedConfig = null;
  let cachedAt = 0;

  function invalidateCache() {
    cachedConfig = null;
    cachedAt = 0;
  }

  async function getEmergencyLockSettings({ bypassCache = false } = {}) {
    const now = Date.now();
    if (!bypassCache && cachedConfig && (now - cachedAt < cacheTtlMs)) {
      return cachedConfig;
    }

    if (!db || typeof db.query !== 'function') {
      return { ...DEFAULT_EMERGENCY_LOCK };
    }

    try {
      const res = await db.query(
        'SELECT is_enabled, config_ciphertext, updated_at FROM admin_service_settings WHERE service_key = $1 LIMIT 1',
        [SERVICE_KEY],
      );
      if (res && res.rowCount > 0 && res.rows && res.rows[0]) {
        const row = res.rows[0];
        let parsed = {};
        if (row.config_ciphertext) {
          if (decryptServiceConfig) {
            parsed = decryptServiceConfig(row.config_ciphertext);
          } else if (typeof row.config_ciphertext === 'object' && !Buffer.isBuffer(row.config_ciphertext)) {
            parsed = row.config_ciphertext;
          }
        }
        const normalized = normalizeEmergencyLockConfig({
          ...parsed,
          updatedAt: parsed.updatedAt || row.updated_at || null,
        });
        cachedConfig = normalized;
        cachedAt = now;
        return normalized;
      }
    } catch (err) {
      console.warn('[Emergency Lock] Failed to load settings (failing closed):', err.message);
      if (cachedConfig) {
        return cachedConfig;
      }
      return {
        ...DEFAULT_EMERGENCY_LOCK,
        allIncomingApiOff: true,
        walletDebitOff: true,
        manualWalletAdjustmentOff: true,
        reason: 'Emergency lock configuration store unavailable (fail-closed safety mode).',
      };
    }

    const empty = normalizeEmergencyLockConfig({});
    cachedConfig = empty;
    cachedAt = now;
    return empty;
  }

  async function saveEmergencyLockSettings(input, { adminUserId = null, adminUsername = null } = {}) {
    if (!encryptServiceConfig) {
      throw new Error('encryptServiceConfig helper is required.');
    }
    const normalized = normalizeEmergencyLockConfig({
      ...input,
      updatedAt: new Date().toISOString(),
      updatedBy: adminUsername || adminUserId || null,
    });
    const isEnabled = hasAnyEmergencyLock(normalized);
    const ciphertext = encryptServiceConfig(normalized);

    await db.query(
      `INSERT INTO admin_service_settings (service_key, is_enabled, config_ciphertext, updated_at)
       VALUES ($1, $2, $3, now())
       ON CONFLICT (service_key) DO UPDATE
       SET is_enabled = EXCLUDED.is_enabled,
           config_ciphertext = EXCLUDED.config_ciphertext,
           updated_at = now()`,
      [SERVICE_KEY, isEnabled, ciphertext],
    );

    if (adminUserId) {
      await db.query(
        `INSERT INTO admin_audit_logs (admin_user_id, action, target_type, details)
         VALUES ($1, 'emergency_lock_updated', 'system', $2)`,
        [adminUserId, JSON.stringify({
          allIncomingApiOff: normalized.allIncomingApiOff,
          disabledApiUsersCount: normalized.disabledApiUserIds.length,
          disabledApiKeysCount: normalized.disabledApiKeys.length,
          disabledServicesCount: normalized.disabledServices.length,
          disabledOperatorsCount: normalized.disabledOperatorIds.length + normalized.disabledOperatorCodes.length,
          disabledProviderApisCount: normalized.disabledProviderApiIds.length,
          walletDebitOff: normalized.walletDebitOff,
          manualWalletAdjustmentOff: normalized.manualWalletAdjustmentOff,
          reason: normalized.reason,
        })],
      ).catch(() => {});
    }

    cachedConfig = normalized;
    cachedAt = Date.now();
    return normalized;
  }

  return {
    SERVICE_KEY,
    getEmergencyLockSettings,
    saveEmergencyLockSettings,
    invalidateCache,
    normalizeEmergencyLockConfig,
    hasAnyEmergencyLock,
  };
}

module.exports = {
  SERVICE_KEY,
  DEFAULT_EMERGENCY_LOCK,
  normalizeEmergencyLockConfig,
  hasAnyEmergencyLock,
  createEmergencyLockService,
};
