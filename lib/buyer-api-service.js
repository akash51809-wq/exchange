'use strict';

const crypto = require('node:crypto');
const { executeStockApiCall, extractValueByPath } = require('./stock-api-helper');
const { assertSafePublicUrl, safeFetch } = require('./ssrf-filter');
const { handleSellerApiSuccess, handleSellerApiFailure, checkAndDisableSellerApiOnPendingTxn, setSellerApiRulesDeps } = require('./seller-api-rules');
const { getWalletMode, releaseExpiredLiens, holdDisputeLien, holdP2aBuyerBillingGst } = require('./wallet-helper');
const { minorCommission } = require('./margin-calculator');
const { getClientIp, verifyIpWhitelisted } = require('./client-ip');
const { hashApiToken } = require('./api-token-crypto');
const { createEmergencyLockService } = require('./emergency-lock');

module.exports = function createBuyerApiService(options = {}) {
  const {
    db,
    formatMinorUnits,
    encryptMobile,
    decryptMobile,
    decryptSellerApiConfig,
    decryptServiceConfig,
    fetchOperatorLookup,
    sendJson,
    httpError,
    forwardRechargeToSeller: customForwardRechargeToSeller,
    getEmergencyLockSettings: customGetEmergencyLockSettings,
  } = options;
  const scopedEmergencyLock = createEmergencyLockService({ db, decryptServiceConfig });
  const getEmergencyLock = typeof customGetEmergencyLockSettings === 'function'
    ? customGetEmergencyLockSettings
    : () => scopedEmergencyLock.getEmergencyLockSettings();
  const buyerRateLimitBuckets = new Map();
  const sellerMarginMinuteWindow = new Map();
  setSellerApiRulesDeps({ decryptServiceConfig, decryptMobile });
  const inFlightRefIds = new Set();
  const seenReplayNonces = new Map();
  const REPLAY_MAX_AGE_MS = 5 * 60_000;
  const REPLAY_FUTURE_SKEW_MS = 60_000;

  function isTimeoutError(err) {
    if (!err) return false;
    const name = String(err.name || '');
    const msg = String(err.message || '');
    const code = String(err.code || err.cause?.code || '');
    const causeMsg = String(err.cause?.message || '');
    return name === 'TimeoutError'
      || name === 'AbortError'
      || /timeout|timed\s*out|aborted/i.test(msg)
      || /timeout|timed\s*out|aborted|ETIMEDOUT|ESOCKETTIMEDOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|UND_ERR_CONNECT_TIMEOUT/i.test(code)
      || /timeout|timed\s*out|aborted/i.test(causeMsg);
  }

  function validateAntiReplay(params, request, buyerId) {
    const rawTs = params.timestamp ?? params.ts ?? params.req_time ?? params.request_time
      ?? request?.headers?.['x-timestamp'] ?? request?.headers?.['x-req-timestamp'];
    if (rawTs !== undefined && rawTs !== null && String(rawTs).trim() !== '') {
      const tsStr = String(rawTs).trim();
      let reqMs = NaN;
      if (/^\d{10}$/.test(tsStr)) {
        reqMs = Number(tsStr) * 1000;
      } else if (/^\d{13}$/.test(tsStr)) {
        reqMs = Number(tsStr);
      } else {
        reqMs = Date.parse(tsStr);
      }
      if (!Number.isFinite(reqMs)) {
        const err = new Error('FAILED- Invalid request timestamp.');
        err.statusCode = 400;
        err.errorcode = 'ERR_REPLAY_INVALID_TIMESTAMP';
        throw err;
      }
      const now = Date.now();
      if ((now - reqMs) > REPLAY_MAX_AGE_MS || (reqMs - now) > REPLAY_FUTURE_SKEW_MS) {
        const err = new Error('FAILED- Request expired or replay attack detected.');
        err.statusCode = 401;
        err.errorcode = 'ERR_REPLAY_EXPIRED';
        throw err;
      }
    }

    const rawNonce = params.nonce ?? params.request_id
      ?? request?.headers?.['x-nonce'] ?? request?.headers?.['x-request-id'];
    if (rawNonce !== undefined && rawNonce !== null && String(rawNonce).trim() !== '') {
      const cleanNonce = String(rawNonce).trim().slice(0, 128);
      const nonceKey = `${buyerId}:${cleanNonce}`;
      const now = Date.now();
      const existingExp = seenReplayNonces.get(nonceKey);
      if (existingExp && existingExp > now) {
        const err = new Error('FAILED- Replay attack detected: duplicate request nonce.');
        err.statusCode = 409;
        err.errorcode = 'ERR_REPLAY_DETECTED';
        throw err;
      }
      seenReplayNonces.set(nonceKey, now + REPLAY_MAX_AGE_MS);
      if (seenReplayNonces.size > 10_000) {
        for (const [k, exp] of seenReplayNonces.entries()) {
          if (exp <= now) seenReplayNonces.delete(k);
        }
      }
    }
  }

  function reserveSellerMarginMinuteSlot(sellerCandidate) {
    const rawLimit = sellerCandidate ? sellerCandidate.txn_per_minute : null;
    const maxPerMinute = rawLimit !== null && rawLimit !== undefined && String(rawLimit).trim() !== ''
      ? parseInt(rawLimit, 10)
      : 0;
    if (!Number.isFinite(maxPerMinute) || maxPerMinute <= 0) {
      return true;
    }

    const now = Date.now();
    const windowMs = String(sellerCandidate.rate_limit_unit || 'minute').toLowerCase() === 'second' ? 1000 : 60_000;
    const cutoff = now - windowMs;
    const key = String(sellerCandidate.seller_margin_id || `${sellerCandidate.user_id}:${sellerCandidate.seller_api_id || 'default'}`);
    let timestamps = sellerMarginMinuteWindow.get(key);
    if (timestamps) {
      timestamps = timestamps.filter((ts) => ts > cutoff);
    } else {
      timestamps = [];
    }

    if (timestamps.length >= maxPerMinute) {
      sellerMarginMinuteWindow.set(key, timestamps);
      return false;
    }

    timestamps.push(now);
    sellerMarginMinuteWindow.set(key, timestamps);

    if (sellerMarginMinuteWindow.size > 5_000) {
      for (const [oldKey, list] of sellerMarginMinuteWindow) {
        const active = list.filter((ts) => ts > cutoff);
        if (active.length === 0) sellerMarginMinuteWindow.delete(oldKey);
        else sellerMarginMinuteWindow.set(oldKey, active);
      }
    }
    return true;
  }

  function checkBuyerRateLimit(key, limit = 120, windowMs = 60_000) {
    const now = Date.now();
    let bucket = buyerRateLimitBuckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + windowMs };
    }
    bucket.count += 1;
    buyerRateLimitBuckets.set(key, bucket);

    if (buyerRateLimitBuckets.size > 10_000) {
      for (const [k, v] of buyerRateLimitBuckets.entries()) {
        if (v.resetAt <= now) buyerRateLimitBuckets.delete(k);
      }
    }
    return bucket.count <= limit;
  }

  /**
   * Helper to parse request params from GET query or POST JSON / x-www-form-urlencoded
   */
  async function parseRequestParams(request, url) {
    const params = {};

    // Read query params from URL
    for (const [key, val] of url.searchParams.entries()) {
      params[key] = val;
    }

    // If POST or PUT, read body
    if (request.method === 'POST' || request.method === 'PUT') {
      const contentType = request.headers['content-type'] || '';
      const bodyText = await new Promise((resolve, reject) => {
        let text = '';
        let destroyed = false;
        const onData = (chunk) => {
          if (destroyed) return;
          text += chunk;
          if (text.length > 500_000) {
            destroyed = true;
            request.removeListener('data', onData);
            request.removeListener('end', onEnd);
            request.removeListener('error', onError);
            request.destroy();
            const err = new Error('Request body too large. Maximum allowed size is 500 KB.');
            err.statusCode = 413;
            reject(err);
          }
        };
        const onEnd = () => {
          if (!destroyed) resolve(text);
        };
        const onError = (err) => {
          if (!destroyed) reject(err);
        };
        request.on('data', onData);
        request.on('end', onEnd);
        request.on('error', onError);
      });

      if (bodyText.trim()) {
        if (contentType.includes('application/json')) {
          try {
            const parsed = JSON.parse(bodyText);
            if (parsed && typeof parsed === 'object') {
              Object.assign(params, parsed);
            }
          } catch {}
        } else {
          // Form URL-encoded
          try {
            const bodyParams = new URLSearchParams(bodyText);
            for (const [key, val] of bodyParams.entries()) {
              params[key] = val;
            }
          } catch {}
        }
      }
    }

    return params;
  }

  /**
   * Authenticate buyer prioritizing Authorization: Bearer <token> header first,
   * with fallback to URL query/body parameters for backward compatibility.
   * Token is always verified against the SHA-256 hash stored in database.
   */
  async function authenticateBuyer(params, request) {
    const username = String(params.username || params.user_id || params.mobile || '').trim();
    let apiToken = '';

    if (request?.headers?.authorization) {
      const authHeader = String(request.headers.authorization).trim();
      const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
      if (bearerMatch) {
        apiToken = bearerMatch[1].trim();
      }
    }

    if (!apiToken) {
      apiToken = String(params.api_token || params.token || params.apikey || params.key || params.apiToken || '').trim();
    }

    const lockCfg = await getEmergencyLock();
    if (lockCfg.allIncomingApiOff) {
      const err = new Error(lockCfg.reason || 'FAILED- All Incoming API is temporarily OFF under Emergency Lock.');
      err.statusCode = 503;
      err.errorcode = 'ERR_EMERGENCY_LOCK';
      throw err;
    }

    if (!apiToken) {
      const err = new Error('FAILED- Invalid API key');
      err.statusCode = 401;
      err.errorcode = '145';
      throw err;
    }

    const tokenHash = hashApiToken(apiToken);
    if (
      Array.isArray(lockCfg.disabledApiKeys)
      && lockCfg.disabledApiKeys.some((entry) => {
        const clean = String(entry || '').trim();
        return clean === tokenHash || hashApiToken(clean) === tokenHash;
      })
    ) {
      const err = new Error(lockCfg.reason || 'FAILED- This API Key is temporarily OFF under Emergency Lock.');
      err.statusCode = 403;
      err.errorcode = 'ERR_API_KEY_LOCKED';
      throw err;
    }

    let query;
    let values;

    if (username) {
      query = `
        SELECT u.id, u.username, u.name, u.email, u.phone_ciphertext, u.role, u.status,
               u.api_token_hash, u.api_token_prefix, u.api_token_revoked_at,
               u.callback_url, u.gst_type, u.state,
               w.id AS wallet_id, w.balance_minor
        FROM users u
        LEFT JOIN wallets w ON w.user_id = u.id AND w.currency = 'INR'
        WHERE (u.username = $1 OR lower(u.username) = lower($1) OR u.email = $1)
          AND u.api_token_hash = $2
          AND u.api_token_revoked_at IS NULL
          AND u.deleted_at IS NULL
      `;
      values = [username, tokenHash];
    } else {
      query = `
        SELECT u.id, u.username, u.name, u.email, u.phone_ciphertext, u.role, u.status,
               u.api_token_hash, u.api_token_prefix, u.api_token_revoked_at,
               u.callback_url, u.gst_type, u.state,
               w.id AS wallet_id, w.balance_minor
        FROM users u
        LEFT JOIN wallets w ON w.user_id = u.id AND w.currency = 'INR'
        WHERE u.api_token_hash = $1
          AND u.api_token_revoked_at IS NULL
          AND u.deleted_at IS NULL
      `;
      values = [tokenHash];
    }

    const result = await db.query(query, values);
    if (!result.rowCount) {
      const err = new Error('FAILED- Invalid or revoked API token');
      err.statusCode = 401;
      err.errorcode = '145';
      throw err;
    }

    const user = result.rows[0];
    if (
      user.api_token_hash
      && Array.isArray(lockCfg.disabledApiKeys)
      && lockCfg.disabledApiKeys.some((entry) => {
        const clean = String(entry || '').trim();
        return clean === user.api_token_hash || hashApiToken(clean) === user.api_token_hash;
      })
    ) {
      const err = new Error(lockCfg.reason || 'FAILED- This API Key is temporarily OFF under Emergency Lock.');
      err.statusCode = 403;
      err.errorcode = 'ERR_API_KEY_LOCKED';
      throw err;
    }
    if (
      Array.isArray(lockCfg.disabledApiUserIds)
      && (
        lockCfg.disabledApiUserIds.includes(String(user.id || '').toLowerCase())
        || (user.username && lockCfg.disabledApiUserIds.includes(String(user.username).toLowerCase()))
      )
    ) {
      const err = new Error(lockCfg.reason || 'FAILED- This API User is temporarily OFF under Emergency Lock.');
      err.statusCode = 403;
      err.errorcode = 'ERR_API_USER_LOCKED';
      throw err;
    }
    if (user.status === 'suspended') {
      const err = new Error('FAILED- Account Suspended -Contact To Admin');
      err.statusCode = 403;
      err.errorcode = '106';
      throw err;
    }

    if (user.status === 'service_suspended' || user.status === 'blocked' || user.status !== 'active') {
      const err = new Error('FAILED- Service has been temporarily suspended for Your account for more detail contact to customer care');
      err.statusCode = 403;
      err.errorcode = '270';
      throw err;
    }

    // Strict IP Whitelist for API User Requests: zero-bypass (no approved IP -> reject all requests)
    const clientIp = getClientIp(request);
    const ipRes = await db.query(
      "SELECT ip_address FROM user_whitelisted_ips WHERE user_id = $1 AND status IN ('approved', 'active')",
      [user.id],
    );
    const allowedIps = (ipRes.rows || []).map((r) => (r.ip_address || '').trim()).filter(Boolean);
    if (!allowedIps.length || !verifyIpWhitelisted(clientIp, allowedIps)) {
      const err = new Error(
        allowedIps.length
          ? `FAILED- IP not whitelisted. Request IP: ${clientIp || 'Unknown'}`
          : `FAILED- IP not whitelisted. Please whitelist and approve your IP first. Request IP: ${clientIp || 'Unknown'}`,
      );
      err.statusCode = 403;
      err.errorcode = '107';
      throw err;
    }

    return user;
  }

  /**
   * Substitute template placeholders with actual transaction values
   */
  function substitutePlaceholders(template, data, { urlEncode = false } = {}) {
    if (!template || typeof template !== 'string') return template;
    let text = template;
    const fmt = (v) => (urlEncode ? encodeURIComponent(String(v)) : String(v));
    const map = {
      '{NUMBER}': data.number,
      '{MOBILE}': data.number,
      '{ACCOUNT}': data.number,
      '[NUMBER]': data.number,
      '[number]': data.number,
      '[mobile]': data.number,
      '{AMOUNT}': data.amount,
      '[AMOUNT]': data.amount,
      '[amount]': data.amount,
      '{OPCODE}': data.operatorCode,
      '{OPERATOR}': data.operatorCode,
      '[OPCODE]': data.operatorCode,
      '[opcode]': data.operatorCode,
      '[operator]': data.operatorCode,
      '{TXNID}': data.txnid,
      '{REFID}': data.refId,
      '[REFID]': data.refId,
      '[ref_id]': data.refId,
      '{RECHARGE_ID}': data.rechargeId,
      '[recharge_id]': data.rechargeId,
      '{CIRCLE}': data.circle,
      '[CIRCLE]': data.circle,
      '[circle]': data.circle,
      '{ORDERID}': data.supplierTxnId || data.orderId || data.txnid || '',
      '[ORDERID]': data.supplierTxnId || data.orderId || data.txnid || '',
      '{REASON}': data.reason || 'Transaction inquiry',
      '[REASON]': data.reason || 'Transaction inquiry',
      '{DATE}': data.date || new Date().toISOString().slice(0, 10),
      '[DATE]': data.date || new Date().toISOString().slice(0, 10),
      '{YYYY-MM-DD}': data.date || new Date().toISOString().slice(0, 10),
      '[YYYY-MM-DD]': data.date || new Date().toISOString().slice(0, 10),
      '{recharge_date}': data.date || new Date().toISOString().slice(0, 10),
      '[recharge_date]': data.date || new Date().toISOString().slice(0, 10),
    };
    for (const [key, val] of Object.entries(map)) {
      if (val !== undefined && val !== null) {
        text = text.replaceAll(key, fmt(val));
      }
    }
    if (data && typeof data === 'object') {
      for (const [dKey, dVal] of Object.entries(data)) {
        if (dVal !== undefined && dVal !== null && typeof dVal !== 'object') {
          text = text.replaceAll(`{${dKey}}`, fmt(dVal)).replaceAll(`[${dKey}]`, fmt(dVal));
        }
      }
    }
    return text;
  }

  const SENSITIVE_KEY_NAME_RE = /^(?:.*(?:token|secret|pass(?:word)?|pwd|pin|auth(?:orization)?|credential|api_?key|access_?key|private_?key|bearer).*|key)$/i;

  function redactSensitiveText(raw) {
    if (raw === null || raw === undefined) return '';
    let s = String(raw);
    if (!s) return '';
    s = s.replace(/(Bearer\s+)[A-Za-z0-9._\-+=]+/gi, '$1***');
    s = s.replace(
      /([?&]|^|\s|&)((?:[a-z0-9_.-]*(?:token|secret|pass(?:word)?|pwd|pin|auth(?:orization)?|credential|api_?key|access_?key|private_?key)[a-z0-9_.-]*|key)=)([^&\s"'`}\]]+)/gi,
      '$1$2***',
    );
    s = s.replace(
      /("(?:[^"]*(?:token|secret|pass(?:word)?|pwd|pin|auth(?:orization)?|credential|api_?key|access_?key|private_?key)[^"]*|key)"\s*:\s*")([^"]*)(")/gi,
      '$1***$3',
    );
    return s;
  }

  function maskSensitiveUrl(raw) {
    if (!raw || typeof raw !== 'string') return '';
    const trimmed = raw.trim();
    if (!trimmed) return '';
    try {
      const hasOrigin = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed);
      const u = new URL(trimmed, 'http://localhost');
      for (const k of [...u.searchParams.keys()]) {
        if (SENSITIVE_KEY_NAME_RE.test(k)) {
          u.searchParams.set(k, '***');
        }
      }
      return hasOrigin ? u.toString() : `${u.pathname}${u.search}${u.hash}`;
    } catch {
      return redactSensitiveText(trimmed);
    }
  }

  function sanitizeInboundUrl(urlObj) {
    if (!urlObj) return '/webservices/api/recharge';
    try {
      const copy = new URL(`${urlObj.pathname || '/webservices/api/recharge'}${urlObj.search || ''}`, 'http://localhost');
      for (const k of [...copy.searchParams.keys()]) {
        if (SENSITIVE_KEY_NAME_RE.test(k)) {
          copy.searchParams.set(k, '***');
        }
      }
      return `${copy.pathname}${copy.search}`;
    } catch {
      return redactSensitiveText(`${urlObj.pathname || ''}${urlObj.search || ''}`);
    }
  }

  function sanitizeJsonPayload(val, depth = 0) {
    if (depth > 6 || val === null || val === undefined) return val;
    if (typeof val === 'string') return redactSensitiveText(val);
    if (Array.isArray(val)) return val.map((item) => sanitizeJsonPayload(item, depth + 1));
    if (typeof val === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(val)) {
        if (SENSITIVE_KEY_NAME_RE.test(k)) {
          out[k] = v ? '***' : '';
        } else {
          out[k] = sanitizeJsonPayload(v, depth + 1);
        }
      }
      return out;
    }
    return val;
  }

  let cachedMarginDiffConfig = null;
  let cachedMarginDiffAt = 0;
  const MARGIN_DIFF_CACHE_TTL_MS = 30_000;

  function clearMarginDiffCache() {
    cachedMarginDiffConfig = null;
    cachedMarginDiffAt = 0;
  }

  async function getAdminMarginDifference(gstType = 'P2A') {
    const typeKey = String(gstType || 'P2A').trim().toUpperCase() === 'P2P' ? 'P2P' : 'P2A';
    const now = Date.now();
    if (cachedMarginDiffConfig !== null && (now - cachedMarginDiffAt < MARGIN_DIFF_CACHE_TTL_MS)) {
      if (!cachedMarginDiffConfig.isEnabled) return 0;
      return typeKey === 'P2P' ? cachedMarginDiffConfig.p2pPercent : cachedMarginDiffConfig.p2aPercent;
    }
    try {
      const row = await db.query("SELECT is_enabled, config_ciphertext FROM admin_service_settings WHERE service_key = 'margin_difference'");
      if (row && row.rowCount > 0 && Array.isArray(row.rows) && row.rows[0]) {
        const isEnabled = row.rows[0].is_enabled !== false;
        let config = {};
        if (decryptServiceConfig && row.rows[0].config_ciphertext) {
          config = decryptServiceConfig(row.rows[0].config_ciphertext) || {};
        }
        const fallbackRaw = parseFloat(config.marginDifferencePercent ?? config.percent ?? '0.10');
        const fallback = isNaN(fallbackRaw) ? 0.10 : Math.max(0, fallbackRaw);
        const p2aRaw = parseFloat(config.p2aMarginDifferencePercent ?? config.marginDifferencePercent ?? config.percent ?? fallback);
        const p2pRaw = parseFloat(config.p2pMarginDifferencePercent ?? config.marginDifferencePercent ?? config.percent ?? fallback);
        cachedMarginDiffConfig = {
          isEnabled,
          p2aPercent: isNaN(p2aRaw) ? fallback : Math.max(0, p2aRaw),
          p2pPercent: isNaN(p2pRaw) ? fallback : Math.max(0, p2pRaw),
        };
        cachedMarginDiffAt = now;
        if (!isEnabled) return 0;
        return typeKey === 'P2P' ? cachedMarginDiffConfig.p2pPercent : cachedMarginDiffConfig.p2aPercent;
      }
    } catch (err) {
      console.error('[Buyer API] Error fetching admin margin difference:', err);
    }
    cachedMarginDiffConfig = { isEnabled: true, p2aPercent: 0.10, p2pPercent: 0.10 };
    cachedMarginDiffAt = now;
    return 0.10;
  }

  const cachedOperatorDefs = new Map();
  const OP_DEF_CACHE_TTL_MS = 30_000;

  async function getOperatorDefinition(opCode) {
    const key = String(opCode || '').trim().toLowerCase();
    const now = Date.now();
    const cached = cachedOperatorDefs.get(key);
    if (cached && (now - cached.cachedAt < OP_DEF_CACHE_TTL_MS)) {
      return cached.result;
    }
    const opResult = await db.query(
      `SELECT id, operator_name, service_type, operator_code,
              minimum_amount_minor, maximum_amount_minor, stop_amounts_minor, operator_number_length
       FROM operator_definitions
       WHERE (operator_code ILIKE $1 OR id::text = $1 OR operator_name ILIKE $1)
         AND status = 'active' AND deleted_at IS NULL
       LIMIT 1`,
      [opCode],
    );
    if (opResult && opResult.rowCount > 0) {
      if (cachedOperatorDefs.size > 500) cachedOperatorDefs.clear();
      cachedOperatorDefs.set(key, { result: opResult, cachedAt: now });
    }
    return opResult;
  }

  let cachedGeneralSettings = null;
  let cachedGeneralSettingsAt = 0;
  const GENERAL_SETTINGS_CACHE_TTL_MS = 30_000; // 30s fast in-memory cache

  function clearGeneralSettingsCache() {
    cachedGeneralSettings = null;
    cachedGeneralSettingsAt = 0;
  }

  async function getGeneralSettings() {
    const now = Date.now();
    if (cachedGeneralSettings && (now - cachedGeneralSettingsAt < GENERAL_SETTINGS_CACHE_TTL_MS)) {
      return cachedGeneralSettings;
    }
    try {
      const row = await db.query("SELECT is_enabled, config_ciphertext FROM admin_service_settings WHERE service_key = 'general'");
      if (row && row.rowCount > 0 && row.rows && row.rows[0] && row.rows[0].config_ciphertext && decryptServiceConfig) {
        const config = decryptServiceConfig(row.rows[0].config_ciphertext);
        const res = { isEnabled: row.rows[0].is_enabled, ...config };
        cachedGeneralSettings = res;
        cachedGeneralSettingsAt = now;
        return res;
      }
    } catch (err) {
      console.error('[Buyer API] Error fetching general settings:', err);
    }
    const fallback = {
      loginOtpEnabled: false,
      strictIpWhitelistEnabled: false,
      instantResponseEnabled: true,
      instantResponseSeconds: 15,
      complainAcceptAfterEnabled: false,
      complainAcceptMode: 'instant',
      complainAcceptValue: 60,
      complainAcceptUnit: 'seconds',
      complainMaxAgeEnabled: true,
      complainMaxAgeDays: 7,
      notifyPendingTxnEnabled: true,
      notifyPendingTxnMinutes: 15,
      stopRehitAfterEnabled: true,
      stopRehitAfterMinutes: 2,
      maxSellerRetryEnabled: true,
      maxSellerRetryCount: 3,
      stopSameNumberAmountEnabled: true,
      stopSameNumberAmountMinutes: 3,
      apiDisableFailTxnEnabled: true,
      apiDisableFailTxnCount: 5,
      apiDisablePendingTxnEnabled: true,
      apiDisablePendingTxnCount: 5,
      apiSuspendRefundPercentEnabled: true,
      apiSuspendRefundPercent: 25,
    };
    cachedGeneralSettings = fallback;
    cachedGeneralSettingsAt = now;
    return fallback;
  }

  async function dispatchBuyerCallback({ callbackUrl, payload, orderId = null, maxRetries = 2 }) {
    if (!callbackUrl) return { ok: false, message: 'No callback URL provided' };

    let urlObj;
    try {
      urlObj = await assertSafePublicUrl(callbackUrl);
    } catch (urlErr) {
      console.warn(`[Buyer Callback Error] Blocked unsafe callback URL ${callbackUrl}:`, urlErr.message);
      if (orderId && db) {
        await db.query(
          `UPDATE recharge_orders
           SET callback_status = 'failed',
               callback_attempts = callback_attempts + 1,
               callback_last_sent_at = now(),
               callback_response = $1
           WHERE id = $2`,
          [`SSRF Blocked: ${urlErr.message}`, orderId],
        ).catch(() => {});
      }
      return { ok: false, message: urlErr.message };
    }

    let attempt = 0;
    let lastError = null;
    let responseStatus = 0;
    let responseText = '';

    while (attempt <= maxRetries) {
      attempt++;
      try {
        // Send via POST with JSON body using safeFetch (SSRF redirect-blocked)
        const res = await safeFetch(urlObj.toString(), {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'user-agent': 'Exchange-Recharge-Engine/1.0',
            'x-exchange-event': 'recharge.status_update',
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(8000),
        });

        responseStatus = res.status;
        responseText = await res.text().catch(() => '');

        // If recipient server rejects POST with 405 Method Not Allowed, fallback to GET for legacy webhook endpoints
        if (res.status === 405) {
          const getUrlObj = new URL(urlObj.toString());
          for (const [k, v] of Object.entries(payload)) {
            if (v !== undefined && v !== null) {
              getUrlObj.searchParams.set(k, String(v));
            }
          }
          const getRes = await safeFetch(getUrlObj.toString(), {
            method: 'GET',
            headers: {
              'user-agent': 'Exchange-Recharge-Engine/1.0',
            },
            signal: AbortSignal.timeout(8000),
          });
          responseStatus = getRes.status;
          responseText = await getRes.text().catch(() => '');
        }

        if (responseStatus >= 200 && responseStatus < 300) {
          console.log(`[Buyer Callback] Dispatched successfully to ${maskSensitiveUrl(urlObj.toString())} (Attempt ${attempt}, HTTP ${responseStatus})`);
          if (orderId && db) {
            await db.query(
              `UPDATE recharge_orders
               SET callback_status = 'delivered',
                   callback_attempts = callback_attempts + $1,
                   callback_last_sent_at = now(),
                   callback_response = $2
               WHERE id = $3`,
              [attempt, redactSensitiveText(`HTTP ${responseStatus}: ${responseText.slice(0, 200)}`), orderId],
            ).catch(() => {});
          }
          return { ok: true, status: responseStatus, attempts: attempt };
        } else {
          lastError = new Error(`Recipient returned HTTP ${responseStatus}`);
        }
      } catch (err) {
        lastError = err;
        console.warn(`[Buyer Callback Attempt ${attempt}/${maxRetries + 1} Failed]:`, redactSensitiveText(err.message));
      }

      // Delay before retry if attempts remain
      if (attempt <= maxRetries) {
        await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
      }
    }

    console.warn(`[Buyer Callback Failed] All ${attempt} attempts exhausted for ${maskSensitiveUrl(urlObj.toString())}:`, redactSensitiveText(lastError?.message));
    if (orderId && db) {
      await db.query(
        `UPDATE recharge_orders
         SET callback_status = 'failed',
             callback_attempts = callback_attempts + $1,
             callback_last_sent_at = now(),
             callback_response = $2
         WHERE id = $3`,
        [attempt, redactSensitiveText(`Failed after ${attempt} attempts: ${lastError?.message || 'Unknown error'}`), orderId],
      ).catch(() => {});
    }

    return { ok: false, attempts: attempt, error: lastError?.message };
  }

  /**
   * Forward recharge request to Seller's configured stock API
   */
  const forwardRechargeToSeller = options.forwardRechargeToSeller || (async function defaultForwardRechargeToSeller({ sellerApiRow, rechargeData }) {
    if (sellerApiRow) {
      const targetApiId = String(sellerApiRow.seller_api_id || sellerApiRow.id || '').toLowerCase();
      if (targetApiId) {
        const lockCfg = await getEmergencyLock();
        if (Array.isArray(lockCfg.disabledProviderApiIds) && lockCfg.disabledProviderApiIds.includes(targetApiId)) {
          return {
            ok: false,
            status: 'FAILURE',
            rawStatus: 'ERR_PROVIDER_API_LOCKED',
            supplierTxnId: '',
            operatorTxnId: '',
            rawResponse: null,
            message: lockCfg.reason || `Provider API ${sellerApiRow.name || targetApiId} is temporarily OFF under Emergency Lock.`,
          };
        }
      }
    }
    if (!sellerApiRow || !sellerApiRow.config_ciphertext || !decryptSellerApiConfig) {
      return {
        ok: false,
        status: 'FAILURE',
        rawStatus: 'ERR_NO_API_CONFIG',
        supplierTxnId: '',
        operatorTxnId: '',
        rawResponse: null,
        message: 'Seller API configuration is missing or not configured',
      };
    }

    let config = {};
    try {
      config = decryptSellerApiConfig(sellerApiRow.config_ciphertext);
    } catch (err) {
      console.error('Failed to decrypt seller API config:', err);
      return {
        ok: false,
        status: 'FAILURE',
        rawStatus: 'ERR_DECRYPT_CONFIG',
        supplierTxnId: '',
        operatorTxnId: '',
        rawResponse: null,
        message: 'Failed to decrypt seller API configuration',
      };
    }

    const rechargeConfig = config.recharge;
    if (!rechargeConfig || !rechargeConfig.url) {
      return {
        ok: false,
        status: 'FAILURE',
        rawStatus: 'ERR_INVALID_API_URL',
        supplierTxnId: '',
        operatorTxnId: '',
        rawResponse: null,
        message: 'Seller recharge endpoint URL is missing or invalid',
      };
    }

    // Map operator and circle if custom mapping exists in seller API config
    const opCodes = config.operatorCodes || rechargeConfig.operatorCodes;
    const cirCodes = config.circleCodes || rechargeConfig.circleCodes;

    const rawOpCode = String(rechargeData.operatorCode || '').toUpperCase();
    const mappedOpCode = (opCodes && (opCodes[rawOpCode] || opCodes[rechargeData.operatorName?.toUpperCase()])) || rechargeData.operatorCode;

    const rawCircle = String(rechargeData.circle || '').toUpperCase();
    const mappedCircle = (cirCodes && (cirCodes[rawCircle] || cirCodes[rechargeData.circle])) || rechargeData.circle;

    const effectiveData = {
      ...rechargeData,
      operatorCode: mappedOpCode,
      circle: mappedCircle,
    };

    // Substitute placeholders in URL (URL-encoded to prevent parameter injection)
    const targetUrl = substitutePlaceholders(rechargeConfig.url, effectiveData, { urlEncode: true });

    // Substitute placeholders in parameters
    const params = (rechargeConfig.parameters || []).map((p) => ({
      key: substitutePlaceholders(p.key, effectiveData),
      value: substitutePlaceholders(p.value, effectiveData),
    }));

    // Substitute placeholders in headers
    const headers = (rechargeConfig.headers || []).map((h) => ({
      key: substitutePlaceholders(h.key, effectiveData),
      value: substitutePlaceholders(h.value, effectiveData),
    }));

    // Substitute placeholders in body
    const body = substitutePlaceholders(rechargeConfig.body || '', effectiveData);
    const requestDataText = maskSensitiveUrl(body || (params && params.length ? params.map((p) => `${p.key}=${encodeURIComponent(p.value)}`).join('&') : '') || targetUrl);

    try {
      console.log(`[SELLER API HIT] Calling Seller ${sellerApiRow.name} (${sellerApiRow.id}) at ${maskSensitiveUrl(targetUrl)}`);
      const apiRes = await executeStockApiCall({
        url: targetUrl,
        requestType: rechargeConfig.requestType || 'GET',
        responseType: rechargeConfig.responseType || 'json',
        parameters: params,
        headers,
        body,
      });

      console.log(`[SELLER API RESPONSE] (${apiRes.status} in ${apiRes.latencyMs}ms):`, redactSensitiveText(apiRes.rawText));

      const rawResponseText = String(apiRes.rawText || '').trim();

      // Check for empty or whitespace-only response
      if (!rawResponseText) {
        return {
          ok: false,
          status: 'FAILURE',
          rawStatus: 'EMPTY_RESPONSE',
          supplierTxnId: '',
          operatorTxnId: '',
          rawResponse: '',
          parsedData: null,
          latencyMs: apiRes.latencyMs,
          targetUrl: apiRes.finalUrl,
          message: 'Supplier API returned an empty response.',
        };
      }

      // Check for unexpected HTML error pages
      const isHtmlResponse = /^<!doctype|<html|<head|<body/i.test(rawResponseText);
      if (isHtmlResponse && rechargeConfig.responseType !== 'html') {
        return {
          ok: false,
          status: 'FAILURE',
          rawStatus: 'HTML_ERROR_PAGE',
          supplierTxnId: '',
          operatorTxnId: '',
          rawResponse: rawResponseText.slice(0, 1000),
          parsedData: null,
          latencyMs: apiRes.latencyMs,
          targetUrl: apiRes.finalUrl,
          message: 'Supplier API returned an HTML error page instead of API data.',
        };
      }

      const parsedData = apiRes.parsedData || apiRes.rawText;

      // Extract status key safely
      let extractedStatus = '';
      if (rechargeConfig.statusKey) {
        const val = extractValueByPath(parsedData, rechargeConfig.statusKey);
        if (val !== undefined && val !== null) extractedStatus = String(val).trim();
      } else {
        const candidate =
          extractValueByPath(parsedData, 'status') ??
          extractValueByPath(parsedData, 'response_code') ??
          extractValueByPath(parsedData, 'statuscode') ??
          extractValueByPath(parsedData, 'result') ??
          extractValueByPath(parsedData, 'code') ??
          extractValueByPath(parsedData, 'status_code');
        if (candidate !== undefined && candidate !== null) {
          extractedStatus = String(candidate).trim();
        }
      }

      // Determine success / failure / pending using explicit, positive matching
      const successCodes = (rechargeConfig.successCodes || 'SUCCESS,0,SUCCESSFUL,200,TRUE,OK,ACCEPTED')
        .split(',')
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean);

      const pendingCodes = (rechargeConfig.pendingCodes || 'PENDING,2,PROCESSING,IN_PROGRESS,QUEUE,QUEUED,WAITING')
        .split(',')
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean);

      const failedCodes = (rechargeConfig.failedCodes || 'FAILED,FAILURE,ERR,ERROR,1,REJECTED,400,500,DECLINED')
        .split(',')
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean);

      const statusUpper = extractedStatus.toUpperCase();

      // Extract supplier / operator TXN ID
      let supplierTxnId = '';
      if (rechargeConfig.supplierIdKey) {
        supplierTxnId = String(extractValueByPath(parsedData, rechargeConfig.supplierIdKey) || '').trim();
      }
      if (!supplierTxnId) {
        supplierTxnId = String(
          extractValueByPath(parsedData, 'supplier_id') ||
          extractValueByPath(parsedData, 'txnid') ||
          extractValueByPath(parsedData, 'order_id') ||
          extractValueByPath(parsedData, 'rpid') ||
          '',
        ).trim();
      }

      let operatorTxnId = '';
      if (rechargeConfig.operatorIdKey) {
        operatorTxnId = String(extractValueByPath(parsedData, rechargeConfig.operatorIdKey) || '').trim();
      }
      if (!operatorTxnId) {
        operatorTxnId = String(
          extractValueByPath(parsedData, 'operator_id') ||
          extractValueByPath(parsedData, 'op_ref') ||
          extractValueByPath(parsedData, 'rrn') ||
          supplierTxnId ||
          '',
        ).trim();
      }

      // Strict status resolution: exact code arrays take precedence over heuristic substring checks
      let finalStatus = 'FAILURE';
      let isSuccess = false;

      if (!apiRes.ok || failedCodes.includes(statusUpper)) {
        finalStatus = 'FAILURE';
      } else if (pendingCodes.includes(statusUpper)) {
        finalStatus = 'PENDING';
      } else if (extractedStatus && successCodes.includes(statusUpper)) {
        finalStatus = 'SUCCESS';
        isSuccess = true;
      } else if (statusUpper.includes('FAIL') || statusUpper.includes('REJECT') || (statusUpper.includes('ERR') && !statusUpper.includes('TRANSFERR') && !statusUpper.includes('DEFERR'))) {
        finalStatus = 'FAILURE';
      } else if (statusUpper.includes('PEND') || statusUpper === '2') {
        finalStatus = 'PENDING';
      } else if (extractedStatus && statusUpper.includes('SUCC') && !statusUpper.includes('UNSUCC')) {
        finalStatus = 'SUCCESS';
        isSuccess = true;
      } else if (supplierTxnId && apiRes.ok) {
        // If HTTP 200 with valid supplier transaction ID but ambiguous status, treat as PENDING for verification
        finalStatus = 'PENDING';
      } else {
        // Unrecognized response structure with no clear status: treat as FAILURE, NEVER fake SUCCESS
        finalStatus = 'FAILURE';
      }

      return {
        ok: isSuccess || finalStatus === 'PENDING',
        status: finalStatus,
        rawStatus: extractedStatus || 'UNRECOGNIZED',
        supplierTxnId,
        operatorTxnId,
        rawResponse: apiRes.rawText,
        parsedData,
        latencyMs: apiRes.latencyMs,
        targetUrl: maskSensitiveUrl(apiRes.finalUrl || targetUrl),
        requestData: requestDataText,
        message: finalStatus === 'FAILURE' ? (apiRes.rawText || 'Supplier API returned failure or unrecognized status') : 'Success',
      };
    } catch (apiErr) {
      console.error('Error calling supplier recharge API:', redactSensitiveText(apiErr.message));

      const isTimeoutOrAbort = isTimeoutError(apiErr);

      // If timeout occurred and seller API has statusCheck configured, attempt immediate status check
      if (isTimeoutOrAbort && config.statusCheck?.url) {
        try {
          console.log(`[SELLER API TIMEOUT FALLBACK] Checking status on ${sellerApiRow.name} for ${effectiveData.txnid || effectiveData.idempotency_key}`);
          const statusConfig = config.statusCheck;
          const statusTargetUrl = substitutePlaceholders(statusConfig.url, effectiveData);
          const statusParams = (statusConfig.parameters || []).map((p) => ({
            key: substitutePlaceholders(p.key, effectiveData),
            value: substitutePlaceholders(p.value, effectiveData),
          }));
          const statusBody = statusConfig.body ? substitutePlaceholders(statusConfig.body, effectiveData) : '';
          const statusRes = await executeStockApiCall({
            url: statusTargetUrl,
            requestType: statusConfig.requestType || 'GET',
            responseType: statusConfig.responseType || 'json',
            parameters: statusParams,
            headers: (statusConfig.headers || []).map((h) => ({
              key: substitutePlaceholders(h.key, effectiveData),
              value: substitutePlaceholders(h.value, effectiveData),
            })),
            body: statusBody,
            timeoutMs: 20000,
          });
          const stRaw = statusRes.rawText;
          const stData = statusRes.parsedData || {};
          const statusKey = statusConfig.statusKey || 'status';
          const extStatus = String(extractValueByPath(stData, statusKey) || '').toUpperCase();
          const succCodes = (statusConfig.successCodes || 'SUCCESS,0,SUCCESSFUL,200,TRUE,OK').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
          const failCodes = (statusConfig.failedCodes || 'FAILED,FAILURE,ERR,ERROR,1,REJECTED,400,500,DECLINED').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);

          const suppId = String(extractValueByPath(stData, statusConfig.supplierIdKey || 'txn_id') || '').trim();
          const opId = String(extractValueByPath(stData, statusConfig.operatorIdKey || 'opt_id') || '').trim();

          if (extStatus && (succCodes.includes(extStatus) || (extStatus.includes('SUCC') && !failCodes.includes(extStatus)))) {
            return {
              ok: true,
              status: 'SUCCESS',
              rawStatus: extStatus,
              supplierTxnId: suppId,
              operatorTxnId: opId,
              targetUrl: maskSensitiveUrl(targetUrl),
              requestData: requestDataText,
              rawResponse: stRaw,
              parsedData: stData,
              latencyMs: statusRes.latencyMs,
              message: 'Verified SUCCESS via supplier status check after timeout',
            };
          } else if (extStatus && (failCodes.includes(extStatus) || extStatus.includes('FAIL') || extStatus.includes('REJECT') || (extStatus.includes('ERR') && !extStatus.includes('TRANSFERR')))) {
            return {
              ok: false,
              status: 'FAILURE',
              rawStatus: extStatus,
              supplierTxnId: suppId,
              operatorTxnId: opId,
              targetUrl: maskSensitiveUrl(targetUrl),
              requestData: requestDataText,
              rawResponse: stRaw,
              parsedData: stData,
              latencyMs: statusRes.latencyMs,
              message: 'Confirmed FAILURE via supplier status check after timeout',
            };
          } else {
            return {
              ok: true,
              status: 'PENDING',
              rawStatus: extStatus || 'UNCONFIRMED_PENDING',
              supplierTxnId: suppId,
              operatorTxnId: opId,
              targetUrl: maskSensitiveUrl(targetUrl),
              requestData: requestDataText,
              rawResponse: stRaw || apiErr.message,
              parsedData: stData,
              latencyMs: statusRes.latencyMs,
              message: 'Clear success/fail not confirmed by status check; kept in PENDING for manual clearance',
            };
          }
        } catch (stErr) {
          console.warn('[SELLER API TIMEOUT FALLBACK FAILED - KEEPING PENDING]', stErr.message);
          return {
            ok: true,
            status: 'PENDING',
            rawStatus: 'TIMEOUT_FALLBACK_PENDING',
            supplierTxnId: '',
            operatorTxnId: '',
            targetUrl: maskSensitiveUrl(targetUrl),
            requestData: requestDataText,
            rawResponse: redactSensitiveText(`Recharge timeout: ${apiErr.message}; Status check failed: ${stErr.message}`),
            latencyMs: 60000,
            message: 'Status check unconfirmed after timeout; kept in PENDING for manual clearance',
          };
        }
      }

      if (isTimeoutOrAbort) {
        return {
          ok: true,
          status: 'PENDING',
          rawStatus: 'TIMEOUT_PENDING',
          supplierTxnId: '',
          operatorTxnId: '',
          targetUrl: maskSensitiveUrl(targetUrl),
          requestData: requestDataText,
          rawResponse: redactSensitiveText(apiErr.message),
          latencyMs: 60000,
          message: 'No response from supplier within 60s timeout; kept in PENDING for manual verification',
        };
      }

      return {
        ok: false,
        status: 'FAILURE',
        rawStatus: 'ERR_CALL',
        supplierTxnId: '',
        operatorTxnId: '',
        targetUrl: maskSensitiveUrl(targetUrl),
        requestData: requestDataText,
        rawResponse: redactSensitiveText(apiErr.message),
        errorReason: redactSensitiveText(apiErr.message),
        message: 'Failed to communicate with supplier API: ' + redactSensitiveText(apiErr.message),
      };
    }
  });

  async function logRechargeStepLogs({ orderId, rechargeId, clientId, inboundReq, routingAttempts, status }) {
    if (!orderId) return;
    try {
      if (inboundReq) {
        const sanitizedUrl = maskSensitiveUrl(inboundReq.url || '/webservices/api/recharge');
        const sanitizedParams = sanitizeJsonPayload(inboundReq.params || {});
        await db.query(
          `INSERT INTO recharge_order_logs (
            order_id, recharge_id, client_id, log_type, url, request_data, response_data,
            request_time, response_time, status, attempt_num
          ) VALUES ($1, $2, $3, 'Request', $4, $5, $6, $7, now(), $8, 1)`,
          [
            orderId,
            rechargeId,
            clientId,
            sanitizedUrl,
            JSON.stringify(sanitizedParams),
            JSON.stringify({ status, ref_id: clientId, txn_id: rechargeId }),
            inboundReq.received_at ? new Date(inboundReq.received_at) : new Date(),
            status,
          ],
        ).catch(() => {});
      }

      if (Array.isArray(routingAttempts)) {
        for (let i = 0; i < routingAttempts.length; i++) {
          const att = routingAttempts[i];
          const logType = i === 0 ? 'SupplierRequest' : `SupplierRequest (Attempt ${i + 1} / Rehit)`;
          const reqTime = att.timestamp ? new Date(att.timestamp) : new Date();
          const respTime = new Date(reqTime.getTime() + (Number(att.latency_ms) || 1000));
          await db.query(
            `INSERT INTO recharge_order_logs (
              order_id, recharge_id, client_id, log_type, url, request_data, response_data,
              request_time, response_time, status, attempt_num
            ) VALUES ($1, $2, '', $3, $4, $5, $6, $7, $8, $9, $10)`,
            [
              orderId,
              rechargeId,
              logType,
              maskSensitiveUrl(att.target_url || ''),
              redactSensitiveText(att.request_data || ''),
              typeof att.raw_response === 'string'
                ? redactSensitiveText(att.raw_response)
                : JSON.stringify(sanitizeJsonPayload(att.raw_response || {})),
              reqTime,
              respTime,
              att.status || 'FAILURE',
              i + 1,
            ],
          ).catch(() => {});
        }
      }
    } catch (_) {}
  }

  /**
   * 1. Recharge API Handler (GET / POST /webservices/api/recharge)
   */
  async function handleBuyerRecharge(request, response, url) {
    const requestReceivedAt = new Date();
    const requestReceivedMs = Date.now();
    let isDebited = false;
    let winningSeller = null;
    let winningHitResult = null;
    let orderSaved = false;
    let refundDebitFn = null;
    let inFlightRefKey = null;

    try {
      const params = await parseRequestParams(request, url);
      const buyer = await authenticateBuyer(params, request);
      validateAntiReplay(params, request, buyer.id);

      const clientIp = getClientIp(request);
      const refId = String(params.ref_id || params.refId || params.txnid || params.client_id || '').trim();

      // Rate limit buyer recharge requests (120 req/minute per IP/buyer)
      if (!checkBuyerRateLimit(`recharge:${buyer.id}:${clientIp}`, 120, 60_000)) {
        return sendJson(response, 429, {
          status: 'FAILURE',
          errorcode: 'ERR_RATE_LIMITED',
          message: 'Too many recharge requests; rate limit exceeded. Please wait a moment.',
          ref_id: refId,
        });
      }

      const number = String(params.number || params.mobile || params.account || '').trim();
      const amountStr = String(params.amount || '').trim();
      const operatorCode = String(params.operator || params.operator_code || params.op || '').trim();
      const circleName = String(params.circle || 'All').trim();

      // Basic validations
      if (!number || number.length < 8 || number.length > 18) {
        return sendJson(response, 400, {
          status: 'FAILURE',
          errorcode: 'ERR_INVALID_NUMBER',
          message: 'Invalid mobile or account number.',
          ref_id: refId,
        });
      }

      const amountNum = Number(amountStr);
      if (
        !amountStr ||
        !Number.isFinite(amountNum) ||
        amountNum <= 0 ||
        amountNum > 1000000 ||
        !/^\d+(\.\d{1,2})?$/.test(amountStr)
      ) {
        return sendJson(response, 400, {
          status: 'FAILURE',
          errorcode: 'ERR_INVALID_AMOUNT',
          message: 'Invalid recharge amount. Must be a valid positive amount up to 10,00,000 with at most 2 decimal places.',
          ref_id: refId,
        });
      }

      let finalOpCode = operatorCode;
      let finalCircle = circleName;
      let planApiLookupInfo = null;

      // Only run Mobile Operator/Circle lookup for mobile numbers when requested operator is not an explicit non-mobile service (DTH, Electricity, etc.)
      let isNonMobileOp = false;
      if (finalOpCode) {
        const preOpRes = await getOperatorDefinition(finalOpCode).catch(() => ({ rowCount: 0, rows: [] }));
        if (preOpRes && preOpRes.rowCount > 0) {
          const svcType = String(preOpRes.rows[0].service_type || '').trim().toLowerCase();
          if (svcType && !svcType.includes('mobile')) {
            isNonMobileOp = true;
          }
        }
      }

      // Dynamically fetch live Operator & Circle from active Plan API (EZYTM or ERS) for Mobile Recharge
      if (fetchOperatorLookup && !isNonMobileOp) {
        try {
          const autoLook = await fetchOperatorLookup({ db, decryptServiceConfig, mobile: number });
          if (autoLook) {
            planApiLookupInfo = {
              ok: Boolean(autoLook.ok),
              brand: autoLook.brand || 'ezytm plan API',
              status: autoLook.status || (autoLook.ok ? 'SUCCESS' : 'FAILED'),
              operator: autoLook.operator || '',
              rawOperator: autoLook.rawOperator || '',
              circle: autoLook.circle || '',
              rawCircle: autoLook.rawCircle || '',
              operatorCode: autoLook.operatorCode || '',
              circleCode: autoLook.circleCode || '',
              message: autoLook.message || '',
              latencyMs: autoLook.latencyMs || 0,
              rawResponse: autoLook.rawResponse ? String(autoLook.rawResponse).slice(0, 1000) : '',
            };
          }
          if (autoLook && autoLook.ok) {
            // Route as per detected operator and circle from Plan API
            const detectedCode = (autoLook.matchedOperator ? autoLook.matchedOperator.code : '') || autoLook.operatorCode;
            if (detectedCode) {
              finalOpCode = detectedCode;
            }
            if (autoLook.circle && autoLook.circle !== 'All') {
              finalCircle = autoLook.circle;
            }
          }
        } catch (autoErr) {
          console.log('[Plan API Operator Lookup Info]:', autoErr.message);
          planApiLookupInfo = {
            ok: false,
            brand: 'Plan API',
            status: 'ERROR',
            operator: '',
            circle: '',
            message: autoErr.message || 'Lookup error',
          };
        }
      }

      if (!finalOpCode) {
        return sendJson(response, 400, {
          status: 'FAILURE',
          errorcode: 'ERR_INVALID_OPERATOR',
          message: 'Operator code is required or could not be auto-detected.',
          ref_id: refId,
        });
      }

      if (!refId) {
        return sendJson(response, 400, {
          status: 'FAILURE',
          errorcode: 'ERR_MISSING_REF_ID',
          message: 'Unique ref_id is required.',
        });
      }

      const buyerGstType = buyer && buyer.gst_type ? String(buyer.gst_type).trim().toUpperCase() : '';
      if (!['P2A', 'P2P'].includes(buyerGstType)) {
        return sendJson(response, 400, {
          status: 'FAILURE',
          errorcode: 'ERR_GST_TYPE_REQUIRED',
          message: 'Account GST Type (P2A or P2P) is not configured. Please select P2A or P2P in User Setting first.',
          ref_id: refId,
        });
      }

      const candidateInFlightKey = `${buyer.id}:${refId}`;
      if (inFlightRefIds.has(candidateInFlightKey)) {
        return sendJson(response, 400, {
          status: 'FAILURE',
          errorcode: '109',
          message: 'FAILED- Duplicate Reference Id',
          ref_id: refId,
        });
      }
      inFlightRefIds.add(candidateInFlightKey);
      inFlightRefKey = candidateInFlightKey;

      // Parallelize independent read checks (idempotency, settings, emergency lock, operator def, wallet mode, admin margin diff)
      const [existing, genSettings, lockCfg, opResult, walletMode, adminMarginDiff] = await Promise.all([
        db.query(
          'SELECT id, amount_minor, margin_minor, cost_minor, status, provider_reference, operator_code, created_at FROM recharge_orders WHERE user_id = $1 AND idempotency_key = $2',
          [buyer.id, refId],
        ),
        getGeneralSettings(),
        getEmergencyLock(),
        getOperatorDefinition(finalOpCode),
        getWalletMode(db),
        getAdminMarginDifference(buyerGstType),
      ]);

      if (existing.rowCount > 0) {
        return sendJson(response, 400, {
          status: 'FAILURE',
          errorcode: '109',
          message: 'FAILED- Duplicate Reference Id',
          ref_id: refId,
        });
      }

      if (!opResult.rowCount) {
        return sendJson(response, 400, {
          status: 'FAILURE',
          errorcode: 'ERR_OPERATOR_NOT_FOUND',
          message: `Operator code "${finalOpCode}" is not recognized or inactive.`,
          ref_id: refId,
        });
      }

      const operatorDef = opResult.rows[0];
      const opServiceTypeLower = String(operatorDef.service_type || '').trim().toLowerCase();
      if (opServiceTypeLower && Array.isArray(lockCfg.disabledServices) && lockCfg.disabledServices.includes(opServiceTypeLower)) {
        return sendJson(response, 503, {
          status: 'FAILURE',
          errorcode: 'ERR_SERVICE_LOCKED',
          message: lockCfg.reason || `FAILED- Service "${operatorDef.service_type}" is temporarily OFF under Emergency Lock.`,
          ref_id: refId,
        });
      }
      const opIdLower = String(operatorDef.id || '').toLowerCase();
      const opCodeLower = String(operatorDef.operator_code || operatorCode || '').trim().toLowerCase();
      if (
        (opIdLower && Array.isArray(lockCfg.disabledOperatorIds) && lockCfg.disabledOperatorIds.includes(opIdLower))
        || (opCodeLower && Array.isArray(lockCfg.disabledOperatorCodes) && lockCfg.disabledOperatorCodes.includes(opCodeLower))
      ) {
        return sendJson(response, 503, {
          status: 'FAILURE',
          errorcode: 'ERR_OPERATOR_LOCKED',
          message: lockCfg.reason || `FAILED- Operator "${operatorDef.operator_name || operatorDef.operator_code}" is temporarily OFF under Emergency Lock.`,
          ref_id: refId,
        });
      }
      const amountMinor = BigInt(Math.round(amountNum * 100));

      // Validate Mobile Number Length BEFORE DB writes: 142 FAILED- Mobile length should be between {Min-Max}
      const rawNumberOnly = number.replace(/\D/g, '');
      const expectedLength = operatorDef.operator_number_length || 10;
      const minLength = expectedLength;
      const maxLength = expectedLength;
      if (rawNumberOnly.length < minLength || rawNumberOnly.length > maxLength) {
        return sendJson(response, 400, {
          status: 'FAILURE',
          errorcode: '142',
          message: `FAILED- Mobile length should be between ${minLength}-${maxLength}`,
          ref_id: refId,
        });
      }

      // Validate Denomination / Amount BEFORE DB writes: 242 FAILED- Bad Voucher or This Denomination Is Not Allowed
      const minAmountMinor = BigInt(operatorDef.minimum_amount_minor || 0);
      const maxAmountMinor = BigInt(operatorDef.maximum_amount_minor || 0);
      const stopAmountsMinor = Array.isArray(operatorDef.stop_amounts_minor)
        ? operatorDef.stop_amounts_minor.map((x) => BigInt(x))
        : [];

      const isBadVoucher =
        amountMinor < minAmountMinor ||
        (maxAmountMinor > 0n && amountMinor > maxAmountMinor) ||
        stopAmountsMinor.some((stopVal) => stopVal === amountMinor);

      if (isBadVoucher) {
        return sendJson(response, 400, {
          status: 'FAILURE',
          errorcode: '242',
          message: 'FAILED- Bad Voucher or This Denomination Is Not Allowed',
          ref_id: refId,
        });
      }

      let mobileCipher;
      try {
        mobileCipher = encryptMobile(number);
      } catch {
        mobileCipher = Buffer.from(number);
      }

      // Check general settings: Stop Same Number/Amount for X minutes
      if (genSettings.stopSameNumberAmountEnabled) {
        const waitMin = Number(genSettings.stopSameNumberAmountMinutes || 3);
        if (waitMin > 0) {
          const recentDup = await db.query(
            `SELECT id FROM recharge_orders
             WHERE (mobile_number = $1 OR mobile_ciphertext = $2)
               AND amount_minor = $3
               AND status = 'successful'
               AND created_at >= (now() - ($4 || ' minutes')::interval)
             LIMIT 1`,
            [number, mobileCipher, amountMinor, String(waitMin)],
          );
          if (recentDup.rowCount > 0) {
            return sendJson(response, 400, {
              status: 'FAILURE',
              errorcode: '110',
              message: `FAILED- Same number and amount was recently recharged successfully. Please wait ${waitMin} minute(s).`,
              ref_id: refId,
            });
          }
        }
      }

      if (lockCfg.walletDebitOff) {
        return sendJson(response, 503, {
          status: 'FAILURE',
          errorcode: 'ERR_WALLET_DEBIT_LOCKED',
          message: lockCfg.reason || 'FAILED- Wallet Debit is temporarily OFF under Emergency Lock.',
          ref_id: refId,
        });
      }

      // 1. Atomic Wallet Lock & Pre-Debit (Row-level lock FOR UPDATE prevents race conditions)
      const isSeparate = (walletMode === 'separate');
      if (!isSeparate) {
        await releaseExpiredLiens(db).catch(() => {});
      }

      const debitClient = await db.connect();
      let walletId = null;
      let postDebitBalance = 0n;
      try {
        await debitClient.query('BEGIN');
        const lockedWallet = await debitClient.query(
          "SELECT id, balance_minor, buyer_balance_minor, seller_balance_minor, lien_balance_minor, COALESCE(lean_balance_minor, lien_balance_minor, 0) AS lean_balance_minor FROM wallets WHERE user_id = $1 AND currency = 'INR' FOR UPDATE",
          [buyer.id],
        );
        if (!lockedWallet.rowCount) {
          await debitClient.query('ROLLBACK');
          return sendJson(response, 400, {
            status: 'FAILURE',
            errorcode: 'ERR_WALLET_NOT_FOUND',
            message: 'Wallet account not found.',
            ref_id: refId,
          });
        }
        walletId = lockedWallet.rows[0].id;
        const curBal = isSeparate
          ? BigInt(lockedWallet.rows[0].buyer_balance_minor || 0)
          : BigInt(lockedWallet.rows[0].balance_minor || 0);
        let buyerHoldMinor = 0n;
        try {
          if (isSeparate) {
            const hRes = await debitClient.query(
              `SELECT COALESCE(SUM(amount_minor), 0) AS hold_minor
               FROM lean_wallet_holds
               WHERE user_id = $1 AND status = 'active' AND wallet_scope IN ('buyer', 'general')`,
              [buyer.id],
            );
            buyerHoldMinor = BigInt((hRes && hRes.rows && hRes.rows[0] && hRes.rows[0].hold_minor) || 0);
          } else {
            buyerHoldMinor = BigInt(lockedWallet.rows[0].lean_balance_minor ?? lockedWallet.rows[0].lien_balance_minor ?? 0);
          }
        } catch (_) {}
        const usableBal = curBal > buyerHoldMinor ? curBal - buyerHoldMinor : 0n;
        if (usableBal < amountMinor) {
          await debitClient.query('ROLLBACK');
          const msg = buyerHoldMinor > 0n
            ? (isSeparate ? 'FAILED- Insufficient Usable Fund in Buyer Wallet (Lean Wallet Hold Active)' : 'FAILED- Insufficient Usable Fund (Lean Wallet Hold Active)')
            : (isSeparate ? 'FAILED- Insufficient Fund in Buyer Wallet' : 'FAILED- Insufficient Fund');
          return sendJson(response, 400, {
            status: 'FAILURE',
            errorcode: '128',
            message: msg,
            ref_id: refId,
          });
        }

        if (isSeparate) {
          postDebitBalance = curBal - amountMinor;
          await debitClient.query(
            "UPDATE wallets SET buyer_balance_minor = $1, balance_minor = GREATEST(0, balance_minor - $2), updated_at = now() WHERE id = $3",
            [postDebitBalance, amountMinor, walletId],
          );
        } else {
          postDebitBalance = curBal - amountMinor;
          await debitClient.query(
            "UPDATE wallets SET balance_minor = $1, buyer_balance_minor = $1, updated_at = now() WHERE id = $2",
            [postDebitBalance, walletId],
          );
        }

        await debitClient.query(
          `INSERT INTO wallet_entries (
             wallet_id, user_id, amount_minor, entry_type, reference_type, idempotency_key, description
           ) VALUES (
             $1, $2, $3, 'debit', 'recharge_order', $4, $5
           )`,
          [walletId, buyer.id, amountMinor, `rech_deb_${refId}`, `Recharge Debit: ${number}`],
        );

        await debitClient.query('COMMIT');
        isDebited = true;
      } catch (debitErr) {
        await debitClient.query('ROLLBACK').catch(() => {});
        if (debitErr.code === '23505' || String(debitErr.message).includes('unique constraint') || String(debitErr.message).includes('idempotency_key')) {
          return sendJson(response, 400, {
            status: 'FAILURE',
            errorcode: '109',
            message: 'FAILED- Duplicate Reference Id',
            ref_id: refId,
          });
        }
        throw debitErr;
      } finally {
        debitClient.release();
      }

      // Helper function to refund debit on failure
      async function refundDebit(reasonDescription, allowRetrySameRefId = false) {
        const refClient = await db.connect();
        try {
          await refClient.query('BEGIN');
          let balRes;
          if (isSeparate) {
            balRes = await refClient.query(
              "UPDATE wallets SET buyer_balance_minor = buyer_balance_minor + $1, balance_minor = balance_minor + $1, updated_at = now() WHERE id = $2 RETURNING buyer_balance_minor",
              [amountMinor, walletId],
            );
          } else {
            balRes = await refClient.query(
              "UPDATE wallets SET balance_minor = balance_minor + $1, buyer_balance_minor = balance_minor + $1, updated_at = now() WHERE id = $2 RETURNING balance_minor",
              [amountMinor, walletId],
            );
          }
          const refundSuffix = allowRetrySameRefId ? `_${crypto.randomBytes(4).toString('hex')}` : '';
          await refClient.query(
            `INSERT INTO wallet_entries (
               wallet_id, user_id, amount_minor, entry_type, reference_type, idempotency_key, description
             ) VALUES (
               $1, $2, $3, 'refund', 'fail_recharge', $4, $5
             ) ON CONFLICT (wallet_id, idempotency_key) DO NOTHING`,
            [walletId, buyer.id, amountMinor, `rech_ref_${refId}${refundSuffix}`, reasonDescription || 'fail recharge'],
          );
          if (allowRetrySameRefId) {
            // Release early pre-debit idempotency key so buyer can safely retry the same ref_id once seller is available
            await refClient.query(
              `UPDATE wallet_entries
               SET idempotency_key = $1
               WHERE wallet_id = $2 AND idempotency_key = $3`,
              [`rech_deb_fail_${refId}_${Date.now()}`, walletId, `rech_deb_${refId}`],
            );
          }
          await refClient.query('COMMIT');
          isDebited = false;
          return (balRes && balRes.rowCount > 0 && balRes.rows && balRes.rows[0])
            ? BigInt(balRes.rows[0].balance_minor || balRes.rows[0].buyer_balance_minor || 0)
            : postDebitBalance + amountMinor;
        } catch (rfErr) {
          await refClient.query('ROLLBACK').catch(() => {});
          console.error('[Buyer API] Failed to refund debited amount:', rfErr);
          return postDebitBalance + amountMinor;
        } finally {
          refClient.release();
        }
      }
      refundDebitFn = refundDebit;

      // 3. Check Buyer's Purchase Margin for this operator & circle (strictly matching buyer's P2A/P2P type, active/approved/limit & Roffer)
      const isRofferReq = ['1', 'true', 'yes'].includes(String(params.roffer || params.is_roffer || '').trim().toLowerCase());
      const rofferAmtRaw = String(params.roffer_amount || params.rofferAmount || '0').trim();
      const rofferAmountMinor = /^\d+(\.\d{1,2})?$/.test(rofferAmtRaw) ? BigInt(Math.round(Number(rofferAmtRaw) * 100)).toString() : amountMinor.toString();

      const buyerMarginRes = await db.query(
        `SELECT id, commission_percent, with_gst, gst_type, required_min_roffer_minor, limit_minor, limit_used_minor, limit_type
         FROM buyer_margin_settings
         WHERE user_id = $1 AND operator_id = $2
           AND (LOWER(circle_name) = LOWER($3) OR LOWER(circle_name) = 'all')
           AND is_active = true AND is_admin_approved = true AND deleted_at IS NULL
           AND COALESCE(gst_type, $5) = $5
           AND (
             limit_type = 'unlimited'
             OR limit_minor IS NULL
             OR limit_minor = 0
             OR (limit_minor - COALESCE(limit_used_minor, 0)) >= CAST($4 AS BIGINT)
           )
           AND (is_roffer = 'all' OR (is_roffer = 'roffer_only' AND $6 = true) OR (is_roffer = 'no_roffer' AND $6 = false))
           AND COALESCE(required_min_roffer_minor, 0) <= CAST($7 AS BIGINT)
           AND (
             amount_type = 'all'
             OR (amount_type = 'fixed' AND amount_min_minor = $4)
             OR (amount_type = 'range' AND amount_min_minor <= $4 AND amount_max_minor >= $4)
           )
         ORDER BY (LOWER(circle_name) = LOWER($3)) DESC,
                  CASE amount_type WHEN 'fixed' THEN 0 WHEN 'range' THEN 1 ELSE 2 END,
                  created_at DESC
         LIMIT 1`,
        [buyer.id, operatorDef.id, finalCircle, amountMinor.toString(), buyerGstType, isRofferReq, rofferAmountMinor],
      );

      if (!buyerMarginRes.rowCount) {
        let isInvalidCircle = false;
        try {
          const checkCircles = await db.query(
            `SELECT DISTINCT LOWER(circle_name) AS circle_name
             FROM buyer_margin_settings
             WHERE user_id = $1 AND operator_id = $2 AND is_active = true AND is_admin_approved = true AND deleted_at IS NULL
               AND COALESCE(gst_type, $3) = $3`,
            [buyer.id, operatorDef.id, buyerGstType],
          );
          if (checkCircles.rowCount > 0) {
            const allowedCircles = checkCircles.rows
              .map((r) => (r && r.circle_name ? String(r.circle_name).trim().toLowerCase() : ''))
              .filter(Boolean);
            if (allowedCircles.length > 0) {
              const hasAll = allowedCircles.includes('all');
              const matchesCircle = allowedCircles.includes(String(finalCircle || '').trim().toLowerCase());
              if (!hasAll && !matchesCircle) {
                isInvalidCircle = true;
              }
            }
          }
        } catch (_) {}

        const restoredBal = await refundDebit('fail recharge', true);
        if (isInvalidCircle) {
          return sendJson(response, 400, {
            status: 'FAILURE',
            errorcode: '161',
            message: 'invalid circle',
            ref_id: refId,
            closing_balance: (Number(restoredBal) / 100).toFixed(2),
          });
        }
        return sendJson(response, 400, {
          status: 'FAILURE',
          errorcode: '160',
          message: 'FAILED- No sellers available for selected margin',
          ref_id: refId,
          closing_balance: (Number(restoredBal) / 100).toFixed(2),
        });
      }

      const buyerMarginSetting = buyerMarginRes.rows[0];
      const buyerCommissionPercent = parseFloat(buyerMarginSetting.commission_percent || '0');

      // 4. Find all sellers in the SAME GST TYPE (P2A or P2P) offering commission >= buyer's set margin limit (after deducting admin margin difference)
      // Strict isolation: P2P buyers only route to P2P sellers (even if P2A margin is higher), and P2A buyers only route to P2A sellers.
      const candidateSellersRes = await db.query(
        `SELECT m.id AS seller_margin_id, m.user_id, m.commission_percent, m.operator_id, m.circle_name,
                m.limit_type, m.limit_minor, m.limit_used_minor, m.with_gst, COALESCE(m.gst_type, u_s.gst_type) AS gst_type, m.is_roffer, m.txn_per_minute, m.rate_limit_unit, m.max_pending_hold,
                s.id AS seller_api_id, s.name AS seller_api_name, s.config_ciphertext, s.is_active AS api_active
         FROM seller_margin_settings m
         INNER JOIN users u_s ON u_s.id = m.user_id AND u_s.status = 'active' AND u_s.deleted_at IS NULL
         INNER JOIN seller_api_settings s ON s.user_id = m.user_id AND s.deleted_at IS NULL AND s.is_active = true AND s.is_admin_approved = true
           AND (m.api_name IS NULL OR m.api_name = '' OR m.api_name = 'Exchange API' OR s.name = m.api_name OR s.short_name = m.api_name)
         WHERE m.operator_id = $1
           AND (LOWER(m.circle_name) = LOWER($2) OR LOWER(m.circle_name) = 'all')
           AND m.is_active = true
           AND m.is_admin_approved = true
           AND m.deleted_at IS NULL
           AND m.user_id <> $3
           AND s.user_id <> $3
           AND COALESCE(m.gst_type, u_s.gst_type) = $6
           AND (m.is_roffer = 'all' OR (m.is_roffer = 'roffer_only' AND $8 = true) OR (m.is_roffer = 'no_roffer' AND $8 = false))
           AND COALESCE(m.required_min_roffer_minor, 0) <= CAST($9 AS BIGINT)
           AND (
             m.amount_type = 'all'
             OR (amount_type = 'fixed' AND m.amount_min_minor = $4)
             OR (amount_type = 'range' AND m.amount_min_minor <= $4 AND m.amount_max_minor >= $4)
           )
           AND (
             m.limit_type = 'unlimited'
             OR m.limit_minor IS NULL
             OR m.limit_minor = 0
             OR (m.limit_minor - COALESCE(m.limit_used_minor, 0)) >= CAST($4 AS BIGINT)
           )
           AND ROUND((CAST(m.commission_percent AS NUMERIC) - $7::numeric), 4) >= ROUND($5::numeric, 4)
         ORDER BY CAST(m.commission_percent AS NUMERIC) DESC, m.created_at DESC`,
        [operatorDef.id, finalCircle, buyer.id, amountMinor.toString(), buyerCommissionPercent, buyerGstType, adminMarginDiff, isRofferReq, rofferAmountMinor],
      );

      if (!candidateSellersRes.rowCount) {
        // Diagnostic log: check why sellers offering >= buyerCommissionPercent were excluded
        try {
          const diagCheck = await db.query(
            `SELECT m.id, m.user_id, m.commission_percent, m.limit_minor, m.limit_used_minor, m.limit_type,
                    COALESCE(m.gst_type, u_s.gst_type) AS gst_type,
                    s.id AS seller_api_id, s.name AS api_name,
                    s.is_admin_approved AS api_approved, s.is_active AS api_active, s.auto_disabled_reason
             FROM seller_margin_settings m
             LEFT JOIN users u_s ON u_s.id = m.user_id
             LEFT JOIN seller_api_settings s ON s.user_id = m.user_id AND s.deleted_at IS NULL
             WHERE m.operator_id = $1
               AND (LOWER(m.circle_name) = LOWER($2) OR LOWER(m.circle_name) = 'all')
               AND m.is_active = true AND m.is_admin_approved = true AND m.deleted_at IS NULL
               AND COALESCE(m.gst_type, u_s.gst_type) = $4
               AND ROUND((CAST(m.commission_percent AS NUMERIC) - $5::numeric), 4) >= ROUND($3::numeric, 4)`,
            [operatorDef.id, finalCircle, buyerCommissionPercent, buyerGstType, adminMarginDiff]
          );
          if (diagCheck.rowCount > 0) {
            console.warn(`[Recharge Routing Diagnostic] ${buyerGstType} margins exist (>= ${buyerCommissionPercent}% after diff ${adminMarginDiff}%), but no sellers qualified:`, diagCheck.rows);
          }
        } catch (_) {}

        // No seller available with margin >= buyer's purchase margin: 160 FAILED- No sellers available for selected margin
        const restoredBal = await refundDebit('fail recharge');
        return sendJson(response, 400, {
          status: 'FAILURE',
          errorcode: '160',
          message: 'FAILED- No sellers available for selected margin',
          ref_id: refId,
          closing_balance: (Number(restoredBal) / 100).toFixed(2),
        });
      }

      // 5. Cascading / Waterfall Seller Routing (Highest margin seller first)
      const internalTxnId = `TXN${Date.now()}${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
      winningSeller = null;
      winningHitResult = null;
      const sellers = candidateSellersRes.rows;
      const routingStartMs = Date.now();
      const routingAttempts = [];
      // clientIp already resolved above

      // Max additional fallback sellers allowed after 1st maximum margin seller fails
      const maxAdditionalSellers = genSettings.maxSellerRetryEnabled !== false
        ? Math.max(0, parseInt(genSettings.maxSellerRetryCount, 10) ?? 3)
        : sellers.length;

      let fallbackAttemptsCount = 0;

      for (let sIdx = 0; sIdx < sellers.length; sIdx++) {
        const sellerCandidate = sellers[sIdx];

        // Strict condition: A buyer's purchase must NEVER go to their own seller margin, only other users
        if (sellerCandidate.user_id && buyer.id && String(sellerCandidate.user_id) === String(buyer.id)) {
          console.warn(`[Recharge Routing] Skipping seller ${sellerCandidate.user_id}: buyer cannot fulfill own buy recharge. Routing to other users only.`);
          continue;
        }

        // Strict condition: Only route to sellers whose available margin is >= buyer's requested margin
        // Round to 4 decimal places so IEEE-754 floats (e.g. 0.70 - 0.20 = 0.49999999999999994) do not falsely reject exact matches
        const candMargin = parseFloat(sellerCandidate.commission_percent || '0');
        const candAvailableMargin = parseFloat(Math.max(0, candMargin - adminMarginDiff).toFixed(4));
        const buyerReqMargin = parseFloat(buyerCommissionPercent.toFixed(4));
        if (candAvailableMargin < buyerReqMargin) {
          console.warn(`[Recharge Routing] Skipping seller ${sellerCandidate.user_id}: available margin ${candAvailableMargin}% (seller ${candMargin}% - admin diff ${adminMarginDiff}%) < buyer min ${buyerReqMargin}%`);
          continue;
        }

        // Strict condition: Check seller limit exhaustion
        const candLimitType = sellerCandidate.limit_type || 'daily';
        const candLimitMinor = sellerCandidate.limit_minor ? BigInt(sellerCandidate.limit_minor) : 0n;
        const candLimitUsedMinor = sellerCandidate.limit_used_minor ? BigInt(sellerCandidate.limit_used_minor) : 0n;
        if (candLimitType !== 'unlimited' && candLimitMinor > 0n) {
          if (candLimitUsedMinor >= candLimitMinor || (candLimitMinor - candLimitUsedMinor) < amountMinor) {
            console.warn(`[Recharge Routing] Skipping seller ${sellerCandidate.user_id}: limit exhausted (limit: ${candLimitMinor}, used: ${candLimitUsedMinor}, needed: ${amountMinor}). Halting route to this seller.`);
            continue;
          }
        }

        // Check if seller has reached or exceeded active pending transactions threshold
        if (genSettings.apiDisablePendingTxnEnabled) {
          const isPendingBlocked = await checkAndDisableSellerApiOnPendingTxn(db, {
            sellerApiId: sellerCandidate.seller_api_id,
            sellerUserId: sellerCandidate.user_id,
          }, genSettings);
          if (isPendingBlocked) {
            console.warn(`[Recharge Routing] Skipping seller ${sellerCandidate.user_id}: active pending limit reached. Seller API auto-disabled.`);
            continue;
          }
        }

        // If previous seller failed, check if max additional fallback sellers limit is reached
        if (routingAttempts.length > 0 && genSettings.maxSellerRetryEnabled !== false) {
          if (fallbackAttemptsCount >= maxAdditionalSellers) {
            console.warn(`[Recharge Routing] Max fallback sellers reached (${fallbackAttemptsCount}/${maxAdditionalSellers}). Halting cascade.`);
            break;
          }
        }

        if (routingAttempts.length > 0 && genSettings.stopRehitAfterEnabled) {
          const maxRehitMs = Number(genSettings.stopRehitAfterMinutes || 2) * 60 * 1000;
          if (Date.now() - routingStartMs >= maxRehitMs) {
            console.warn(`[Recharge Routing] Stop Rehit triggered: ${Date.now() - routingStartMs}ms elapsed >= limit ${maxRehitMs}ms. Halting rehit cascade.`);
            break;
          }
        }

        // Enforce seller's Txn Per Minute cap if configured (blank = unlimited full traffic)
        if (
          sellerCandidate.seller_api_id
          && Array.isArray(lockCfg.disabledProviderApiIds)
          && lockCfg.disabledProviderApiIds.includes(String(sellerCandidate.seller_api_id).toLowerCase())
        ) {
          console.warn(`[Recharge Routing] Skipping seller ${sellerCandidate.user_id}: Provider API ${sellerCandidate.seller_api_name || sellerCandidate.seller_api_id} is OFF under Emergency Lock.`);
          continue;
        }

        if (!reserveSellerMarginMinuteSlot(sellerCandidate)) {
          console.warn(`[Recharge Routing] Skipping seller ${sellerCandidate.user_id} (margin ${sellerCandidate.seller_margin_id}): Txn/${sellerCandidate.rate_limit_unit || 'min'} cap reached (${sellerCandidate.txn_per_minute}). Routing to next available API...`);
          continue;
        }

        const maxPendingHold = sellerCandidate.max_pending_hold ? parseInt(sellerCandidate.max_pending_hold, 10) : 0;
        if (Number.isFinite(maxPendingHold) && maxPendingHold > 0) {
          const pendRes = await db.query(
            "SELECT COUNT(*)::int AS cnt FROM recharge_orders WHERE seller_user_id = $1 AND LOWER(status) IN ('pending', 'processing')",
            [sellerCandidate.user_id]
          ).catch(() => ({ rows: [{ cnt: 0 }] }));
          if (Number(pendRes.rows[0]?.cnt || 0) >= maxPendingHold) {
            console.warn(`[Recharge Routing] Skipping seller ${sellerCandidate.user_id}: Hold Pending limit reached (${pendRes.rows[0]?.cnt}/${maxPendingHold}). Routing to next seller...`);
            continue;
          }
        }

        if (routingAttempts.length > 0) {
          fallbackAttemptsCount++;
        }

        console.log(`[Recharge Routing] Trying seller user: ${sellerCandidate.user_id}, margin: ${sellerCandidate.commission_percent}% (Buyer min: ${buyerCommissionPercent}%, attempt: ${sIdx + 1})`);
        const sellerApiRow = sellerCandidate.seller_api_id ? sellerCandidate : null;
        const attemptStartMs = Date.now();

        const hitResult = await forwardRechargeToSeller({
          sellerApiRow,
          rechargeData: {
            number,
            amount: amountNum.toFixed(2),
            operatorCode: operatorDef.operator_code || operatorCode,
            refId,
            txnid: internalTxnId,
            rechargeId: internalTxnId,
            circle: finalCircle,
          },
        });

        routingAttempts.push({
          attempt: sIdx + 1,
          seller_user_id: sellerCandidate.user_id,
          seller_api_id: sellerCandidate.seller_api_id || null,
          seller_api_name: sellerCandidate.seller_api_name || (sellerCandidate.seller_api_id ? 'Stock API' : 'Direct Stock Engine'),
          commission_percent: sellerCandidate.commission_percent,
          target_url: maskSensitiveUrl(hitResult.targetUrl || 'Internal Stock Router') || 'Internal Stock Router',
          request_data: redactSensitiveText(hitResult.requestData || `Mobile_no=${number}&Operator_code=${operatorDef.operator_code || operatorCode}&Amount=${amountNum.toFixed(2)}&Member_request_txnid=${internalTxnId}&Circle=${finalCircle}`),
          status: hitResult.status,
          latency_ms: hitResult.latencyMs || (Date.now() - attemptStartMs),
          supplier_txnid: hitResult.supplierTxnId || '',
          operator_txnid: hitResult.operatorTxnId || '',
          raw_response: typeof hitResult.rawResponse === 'string' ? redactSensitiveText(hitResult.rawResponse) : sanitizeJsonPayload(hitResult.rawResponse || null),
          timestamp: new Date().toISOString(),
          message: redactSensitiveText(hitResult.message || ''),
        });

        if (hitResult && (hitResult.status === 'TIMEOUT' || /TIMEOUT/i.test(String(hitResult.rawStatus || '')))) {
          winningSeller = sellerCandidate;
          winningHitResult = {
            ...hitResult,
            ok: true,
            status: 'PENDING',
          };
          console.warn(`[Recharge Routing] Timeout from seller ${sellerCandidate.user_id}; halting cascade in PENDING until status check confirms.`);
          if (sellerCandidate.seller_api_id && genSettings.apiDisablePendingTxnEnabled) {
            void checkAndDisableSellerApiOnPendingTxn(db, {
              sellerApiId: sellerCandidate.seller_api_id,
              sellerUserId: sellerCandidate.user_id,
            }, genSettings).catch(() => {});
          }
          break;
        }

        if (hitResult.ok && (hitResult.status === 'SUCCESS' || hitResult.status === 'PENDING')) {
          winningSeller = sellerCandidate;
          winningHitResult = hitResult;
          console.log(`[Recharge Routing] Seller succeeded: ${sellerCandidate.user_id} with status ${hitResult.status}`);
          if (sellerCandidate.seller_api_id || sellerCandidate.seller_margin_id) {
            if (hitResult.status === 'SUCCESS') {
              void handleSellerApiSuccess(db, sellerCandidate.seller_api_id, sellerCandidate.seller_margin_id).catch(() => {});
            } else if (hitResult.status === 'PENDING' && genSettings.apiDisablePendingTxnEnabled && sellerCandidate.seller_api_id) {
              void checkAndDisableSellerApiOnPendingTxn(db, {
                sellerApiId: sellerCandidate.seller_api_id,
                sellerUserId: sellerCandidate.user_id,
              }, genSettings).catch(() => {});
            }
          }
          break;
        } else {
          console.warn(`[Recharge Routing] Seller failed/rejected: ${sellerCandidate.user_id}, error: ${redactSensitiveText(hitResult.message)}. Cascading to next seller...`);
          if (sellerCandidate.seller_api_id || sellerCandidate.seller_margin_id) {
            void handleSellerApiFailure(db, sellerCandidate.seller_api_id, genSettings, sellerCandidate.seller_margin_id).catch(() => {});
          }
        }
      }

      // Encrypt mobile for database recording if not already set
      if (!mobileCipher) {
        try {
          mobileCipher = encryptMobile(number);
        } catch {
          mobileCipher = Buffer.from(number);
        }
      }

      // 6. If all sellers failed
      if (!winningSeller || !winningHitResult) {
        const restoredBal = await refundDebit('fail recharge');

        // Record failed recharge order for audit & idempotency
        const failDurationMs = Date.now() - requestReceivedMs;
        const responseFailedAt = new Date();
        const inboundInfo = {
          url: sanitizeInboundUrl(url),
          method: request.method,
          ip: clientIp,
          received_at: requestReceivedAt.toISOString(),
          params: { number, amount: amountNum.toFixed(2), operator: operatorCode, ref_id: refId, circle: circleName },
        };
        const lastAttempt = routingAttempts.length > 0 ? routingAttempts[routingAttempts.length - 1] : null;
        const attemptedSellerUserId = lastAttempt && lastAttempt.seller_user_id ? lastAttempt.seller_user_id : null;
        const attemptedSellerApiId = lastAttempt && lastAttempt.seller_api_id ? lastAttempt.seller_api_id : null;

        try {
          const failOrderRes = await db.query(
            `INSERT INTO recharge_orders (
               user_id, mobile_ciphertext, operator_code, amount_minor,
               status, idempotency_key, provider_reference,
               margin_minor, cost_minor, seller_user_id, seller_api_id,
               circle_name, operator_name,
               operator_id, mobile_number, response_payload, with_gst, gst_type,
               request_received_at, response_at, duration_ms, created_at
             ) VALUES (
               $1, $2, $3, $4,
               'failed', $5, $6,
               0, $4, $16, $17,
               $7, $8,
               $9, $10, $11, $15, $18,
               $12, $13, $14, $12
             ) RETURNING id`,
            [
              buyer.id, mobileCipher, operatorDef.operator_code || operatorCode, amountMinor,
              refId, null,
              finalCircle, operatorDef.operator_name, operatorDef.id, number,
              JSON.stringify({
                error: 'All matching sellers failed or rejected request',
                message: 'fail recharge',
                duration_ms: failDurationMs,
                operatorLookup: planApiLookupInfo,
                inbound_request: inboundInfo,
                routing_attempts: routingAttempts,
              }),
              requestReceivedAt, responseFailedAt, failDurationMs,
              Boolean(buyerMarginSetting && buyerMarginSetting.with_gst),
              attemptedSellerUserId,
              attemptedSellerApiId,
              buyerGstType,
            ],
          );
          if (failOrderRes.rowCount > 0) {
            logRechargeStepLogs({
              orderId: failOrderRes.rows[0].id,
              rechargeId: internalTxnId,
              clientId: refId,
              inboundReq: inboundInfo,
              routingAttempts,
              status: 'failed',
            }).catch(() => {});
          }
        } catch (recErr) {
          console.warn('[Buyer API] Failed to record failed order:', recErr.message);
        }

        return sendJson(response, 400, {
          status: 'FAILURE',
          errorcode: '160',
          message: 'FAILED- No sellers available for selected margin',
          ref_id: refId,
          closing_balance: (Number(restoredBal) / 100).toFixed(2),
        });
      }

      // 7. Recharge Succeeded or Pending at Winner Seller
      // Calculate buyer's commission amount:
      // Buyer gets the available margin of the winning seller (winningSeller.commission_percent - adminMarginDiff),
      // ensuring it is never below the buyer's set required margin limit (buyerCommissionPercent).
      const sellerMarginPercent = parseFloat(winningSeller.commission_percent || '0');
      const sellerAvailableMarginPercent = Math.max(0, sellerMarginPercent - adminMarginDiff);
      const effectiveBuyerCommissionPercent = Math.max(buyerCommissionPercent, parseFloat(sellerAvailableMarginPercent.toFixed(4)));

      const buyerCommissionMinor = minorCommission(amountMinor, effectiveBuyerCommissionPercent.toFixed(4));
      const netCostMinor = amountMinor > buyerCommissionMinor ? amountMinor - buyerCommissionMinor : amountMinor;
      const orderDbStatus = winningHitResult.status === 'PENDING' ? 'pending' : 'successful';
      const providerRef = winningHitResult.operatorTxnId || winningHitResult.supplierTxnId || internalTxnId;

      const sellerMarginMinor = minorCommission(amountMinor, sellerMarginPercent.toFixed(4));
      const sellerCreditMinor = amountMinor > sellerMarginMinor ? amountMinor - sellerMarginMinor : 0n;

      const responseCompletedAt = new Date();
      const successDurationMs = Date.now() - requestReceivedMs;
      const sanitizedParsedData = sanitizeJsonPayload(winningHitResult.parsedData || { status: winningHitResult.status });
      const finalResponsePayload = Object.assign({}, sanitizedParsedData, {
        duration_ms: successDurationMs,
        supplierTxnId: winningHitResult.supplierTxnId || '',
        operatorTxnId: winningHitResult.operatorTxnId || providerRef || '',
        operatorLookup: sanitizeJsonPayload(planApiLookupInfo),
        targetUrl: maskSensitiveUrl(winningHitResult.targetUrl || 'Internal Stock Router') || 'Internal Stock Router',
        buyer_margin_percent: effectiveBuyerCommissionPercent,
        seller_margin_percent: sellerMarginPercent,
        inbound_request: {
          url: sanitizeInboundUrl(url),
          method: request.method,
          ip: clientIp,
          received_at: requestReceivedAt.toISOString(),
          params: { number, amount: amountNum.toFixed(2), operator: operatorCode, ref_id: refId, circle: circleName },
        },
        routing_attempts: routingAttempts,
      });

      const finishClient = await db.connect();
      let finalBalance = postDebitBalance;
      let orderRow = null;

      try {
        await finishClient.query('BEGIN');

        // Buyer commission credit & seller credit use atomic UPDATEs without long-held FOR UPDATE locks
        // so high-concurrency parallel recharges never queue behind each other.

        // 7a. Credit buyer commission to buyer wallet: "as buyer margin" ONLY when recharge is successful!
        // When recharge is PENDING, hold buyer margin until status is confirmed successful by provider callback.
        if (orderDbStatus === 'successful' && buyerCommissionMinor > 0n) {
          let creditWallet;
          if (isSeparate) {
            creditWallet = await finishClient.query(
              "UPDATE wallets SET buyer_balance_minor = buyer_balance_minor + $1, balance_minor = balance_minor + $1, updated_at = now() WHERE id = $2 RETURNING buyer_balance_minor",
              [buyerCommissionMinor, walletId],
            );
            if (creditWallet.rowCount > 0 && creditWallet.rows && creditWallet.rows[0]) {
              finalBalance = BigInt(creditWallet.rows[0].buyer_balance_minor || 0);
            }
          } else {
            creditWallet = await finishClient.query(
              "UPDATE wallets SET balance_minor = balance_minor + $1, buyer_balance_minor = balance_minor + $1, updated_at = now() WHERE id = $2 RETURNING balance_minor",
              [buyerCommissionMinor, walletId],
            );
            if (creditWallet.rowCount > 0 && creditWallet.rows && creditWallet.rows[0]) {
              finalBalance = BigInt(creditWallet.rows[0].balance_minor || 0);
            }
          }

          await finishClient.query(
            `INSERT INTO wallet_entries (
               wallet_id, user_id, amount_minor, entry_type, reference_type, idempotency_key, description
             ) VALUES (
               $1, $2, $3, 'credit', 'buyer_margin', $4, $5
             ) ON CONFLICT (wallet_id, idempotency_key) DO NOTHING`,
            [walletId, buyer.id, buyerCommissionMinor, `rech_comm_${refId}`, 'buyer margin'],
          );
        }

        // 7b. Credit Seller Wallet: Recharge Amount minus Seller's Margin
        // If recharge succeeds, credit seller wallet with recharge amount minus seller margin.
        // Auto-provision seller wallet if it does not exist yet to prevent silently dropping sales credit.
        if (orderDbStatus === 'successful' && sellerCreditMinor > 0n) {
          await finishClient.query(
            "INSERT INTO wallets (user_id, currency) VALUES ($1, 'INR') ON CONFLICT (user_id, currency) DO NOTHING",
            [winningSeller.user_id],
          );
          const sellerWalletRes = await finishClient.query(
            "SELECT id FROM wallets WHERE user_id = $1 AND currency = 'INR'",
            [winningSeller.user_id],
          );
          if (sellerWalletRes.rowCount === 0) {
            throw new Error(`Failed to locate or provision seller wallet for seller user ID ${winningSeller.user_id}`);
          }
          const sellerWalletId = sellerWalletRes.rows[0].id;
          if (isSeparate) {
            await finishClient.query(
              "UPDATE wallets SET seller_balance_minor = seller_balance_minor + $1, balance_minor = balance_minor + $1, updated_at = now() WHERE id = $2",
              [sellerCreditMinor, sellerWalletId],
            );
          } else {
            await finishClient.query(
              "UPDATE wallets SET balance_minor = balance_minor + $1, seller_balance_minor = seller_balance_minor + $1, updated_at = now() WHERE id = $2",
              [sellerCreditMinor, sellerWalletId],
            );
          }
          await finishClient.query(
            `INSERT INTO wallet_entries (
               wallet_id, user_id, amount_minor, entry_type, reference_type, idempotency_key, description
             ) VALUES (
               $1, $2, $3, 'credit', 'seller_sales_credit', $4, $5
             ) ON CONFLICT (wallet_id, idempotency_key) DO NOTHING`,
            [sellerWalletId, winningSeller.user_id, sellerCreditMinor, `rech_seller_${refId}`, `Recharge Sale Credit (${number})`],
          );
        }

        // Insert recharge order
        const insertOrder = await finishClient.query(
          `INSERT INTO recharge_orders (
             user_id, mobile_ciphertext, operator_code, amount_minor,
             status, idempotency_key, provider_reference,
             margin_minor, cost_minor, seller_user_id, seller_api_id,
             seller_margin_minor, circle_name, operator_name, operator_id, mobile_number,
             response_payload, with_gst, gst_type, buyer_margin_percent, seller_margin_percent,
             request_received_at, response_at, duration_ms, created_at
           ) VALUES (
             $1, $2, $3, $4,
             $5, $6, $7,
             $8, $9, $10, $11,
             $12, $13, $14, $15, $16,
             $17, $18, $24, $19, $20,
             $21, $22, $23, $21
           ) RETURNING id, created_at`,
          [
            buyer.id, mobileCipher, operatorDef.operator_code || operatorCode, amountMinor,
            orderDbStatus, refId, providerRef,
            buyerCommissionMinor, netCostMinor, winningSeller.user_id, winningSeller.seller_api_id || null,
            sellerMarginMinor, finalCircle, operatorDef.operator_name, operatorDef.id, number,
            JSON.stringify(finalResponsePayload),
            Boolean(buyerMarginSetting.with_gst),
            effectiveBuyerCommissionPercent,
            sellerMarginPercent,
            requestReceivedAt,
            responseCompletedAt,
            successDurationMs,
            buyerGstType,
          ],
        );

        orderRow = insertOrder && insertOrder.rows ? insertOrder.rows[0] : null;
        orderSaved = true;

        if (orderRow && orderRow.id) {
          logRechargeStepLogs({
            orderId: orderRow.id,
            rechargeId: providerRef,
            clientId: refId,
            inboundReq: finalResponsePayload.inbound_request,
            routingAttempts,
            status: orderDbStatus,
          }).catch(() => {});
        }

        // Update seller limit used (atomic non-exceeding check for capped limits)
        await finishClient.query(
          `UPDATE seller_margin_settings
           SET limit_used_minor = COALESCE(limit_used_minor, 0) + $1,
               updated_at = now()
           WHERE id = $2
             AND (limit_type = 'unlimited' OR limit_minor IS NULL OR limit_minor = 0 OR COALESCE(limit_used_minor, 0) + $1 <= limit_minor)`,
          [amountMinor, winningSeller.seller_margin_id],
        );

        // Update buyer limit used
        await finishClient.query(
          'UPDATE buyer_margin_settings SET limit_used_minor = COALESCE(limit_used_minor, 0) + $1, updated_at = now() WHERE id = $2',
          [amountMinor, buyerMarginSetting.id],
        );

        await finishClient.query('COMMIT');
      } catch (finishErr) {
        await finishClient.query('ROLLBACK').catch(() => {});
        orderSaved = false;
        orderRow = null;
        console.error('[Buyer API] Critical error in finishClient after supplier recharge:', finishErr);

        // Emergency fallback insert to preserve order and provider reference
        try {
          const emergencyRes = await db.query(
            `INSERT INTO recharge_orders (
               user_id, mobile_ciphertext, operator_code, amount_minor,
               status, idempotency_key, provider_reference,
               margin_minor, cost_minor, seller_user_id, seller_api_id,
               seller_margin_minor, circle_name, operator_name, operator_id, mobile_number,
               response_payload, with_gst, gst_type, buyer_margin_percent, seller_margin_percent,
               request_received_at, response_at, duration_ms, created_at
             ) VALUES (
               $1, $2, $3, $4,
               $5, $6, $7,
               $8, $9, $10, $11,
               $12, $13, $14, $15, $16,
               $17, $18, $24, $19, $20,
               $21, $22, $23, $21
             ) ON CONFLICT (user_id, idempotency_key) DO UPDATE SET
               status = EXCLUDED.status,
               provider_reference = EXCLUDED.provider_reference
             RETURNING id, created_at`,
            [
              buyer.id, mobileCipher, operatorDef.operator_code || operatorCode, amountMinor,
              orderDbStatus, refId, providerRef,
              buyerCommissionMinor, netCostMinor, winningSeller ? winningSeller.user_id : null, winningSeller ? winningSeller.seller_api_id : null,
              sellerMarginMinor, finalCircle, operatorDef.operator_name, operatorDef.id, number,
              JSON.stringify(Object.assign({}, finalResponsePayload || {}, {
                emergency_recovery: true,
                finish_error: redactSensitiveText(finishErr.message),
              })),
              Boolean(buyerMarginSetting && buyerMarginSetting.with_gst),
              effectiveBuyerCommissionPercent,
              sellerMarginPercent,
              requestReceivedAt,
              responseCompletedAt,
              successDurationMs,
              buyerGstType,
            ],
          );
          if (emergencyRes.rowCount > 0) {
            orderRow = emergencyRes.rows[0];
            orderSaved = true;
          }
        } catch (emErr) {
          console.error('[Buyer API] Emergency fallback order save failed:', emErr);
        }

        if (!orderSaved) {
          throw finishErr;
        }
      } finally {
        finishClient.release();
      }

      // Check instant response timeout for buyer callback
      const totalElapsedSec = (Date.now() - routingStartMs) / 1000;
      const instantTimeoutSec = Number(genSettings.instantResponseSeconds || 15);
      if (genSettings.instantResponseEnabled && totalElapsedSec > instantTimeoutSec && buyer.callback_url) {
        dispatchBuyerCallback({
          callbackUrl: buyer.callback_url,
          orderId: orderRow ? orderRow.id : null,
          payload: {
            status: winningHitResult.status === 'PENDING' ? 'PENDING' : 'SUCCESS',
            recharge_id: orderRow ? orderRow.id : internalTxnId,
            ref_id: refId,
            operator: operatorDef.operator_code || operatorCode,
            number,
            amount: (Number(amountMinor) / 100).toFixed(2),
            buyer_margin: orderDbStatus === 'successful' ? Number(effectiveBuyerCommissionPercent).toFixed(2) : '0.00',
            opt_id: providerRef,
            statuscode: winningHitResult.status === 'PENDING' ? '1' : '0',
          },
        }).catch((cbErr) => console.warn('[Callback Dispatch Error]', cbErr.message));
      }

      // Check low balance alert (api_low_balance_user)
      try {
        const threshold = Number(genSettings?.lowBalanceAlertThreshold || 500);
        const curBalNum = Number(finalBalance) / 100;
        if (curBalNum <= threshold) {
          const { sendNotificationEvent } = require('./notification-service');
          let buyerMobile = '';
          if (buyer.phone_ciphertext && typeof decryptMobile === 'function') {
            try { buyerMobile = decryptMobile(buyer.phone_ciphertext); } catch (_) {}
          }
          sendNotificationEvent({
            db,
            decryptServiceConfig,
            eventKey: 'api_low_balance_user',
            params: {
              name: buyer.name || buyer.username || 'User',
              username: buyer.username,
              current_balance: curBalNum.toFixed(2),
              threshold_amount: threshold.toFixed(2),
              topup_url: 'https://exchange.easyrechargesolution.com/fund/wallet-topup-request',
            },
            recipientMobile: buyerMobile || undefined,
            recipientEmail: buyer.email || undefined,
          }).catch(() => {});
        }
      } catch (_) {}

      return sendJson(response, 200, {
        status: winningHitResult.status === 'PENDING' ? 'PENDING' : 'SUCCESS',
        errorcode: '0',
        message: winningHitResult.status === 'PENDING'
          ? 'Recharge Request Submitted (Pending Provider Status)'
          : 'Recharge Request Accepted Successfully',
        recharge_id: orderRow ? orderRow.id : internalTxnId,
        ref_id: refId,
        operator: operatorDef.operator_code || operatorCode,
        number,
        amount: (Number(amountMinor) / 100).toFixed(2),
        buyer_margin: orderDbStatus === 'successful' ? Number(effectiveBuyerCommissionPercent).toFixed(2) : '0.00',
        net_amount: orderDbStatus === 'successful' ? (Number(netCostMinor) / 100).toFixed(2) : (Number(amountMinor) / 100).toFixed(2),
        opt_id: providerRef,
        supplier_ref: winningHitResult.supplierTxnId || '',
        closing_balance: (Number(finalBalance) / 100).toFixed(2),
        time: new Date(orderRow ? orderRow.created_at : Date.now()).toISOString().replace('T', ' ').slice(0, 19),
      });
    } catch (error) {
      if (isDebited && !orderSaved && typeof refundDebitFn === 'function') {
        try {
          console.warn('[Buyer API] Rolling back wallet debit due to unexpected error before order persistence:', redactSensitiveText(error.message));
          await refundDebitFn('Unexpected error auto-refund: ' + redactSensitiveText(error.message || 'Server error'));
        } catch (rfErr) {
          console.error('[Buyer API] Failed to auto-refund debited balance in outer catch:', redactSensitiveText(rfErr.message));
        }
      }

      const statusCode = error.statusCode || 500;
      return sendJson(response, statusCode, {
        status: 'FAILURE',
        errorcode: error.errorcode || 'ERR_SERVER',
        message: redactSensitiveText(error.message) || 'Internal server error processing recharge.',
      });
    } finally {
      if (inFlightRefKey) {
        inFlightRefIds.delete(inFlightRefKey);
      }
    }
  }

  /**
   * 2. Status Check API Handler (GET / POST /webservices/api/status)
   */
  async function handleBuyerStatus(request, response, url) {
    try {
      const params = await parseRequestParams(request, url);
      const buyer = await authenticateBuyer(params, request);
      validateAntiReplay(params, request, buyer.id);

      const clientIp = getClientIp(request);
      const refId = String(params.ref_id || params.refId || params.recharge_id || params.order_id || params.txnid || '').trim();

      // Rate limit status check requests (240 req/minute per IP/buyer)
      if (!checkBuyerRateLimit(`status:${buyer.id}:${clientIp}`, 240, 60_000)) {
        return sendJson(response, 429, {
          status: 'FAILURE',
          errorcode: 'ERR_RATE_LIMITED',
          message: 'Too many status check requests; rate limit exceeded. Please wait a moment.',
          ref_id: refId,
        });
      }

      if (!refId) {
        return sendJson(response, 400, {
          status: 'FAILURE',
          errorcode: 'ERR_MISSING_PARAM',
          message: 'Parameter ref_id or recharge_id is required.',
        });
      }

      const result = await db.query(
        `SELECT id, amount_minor, margin_minor, cost_minor, status, idempotency_key,
                provider_reference, operator_code, operator_name, mobile_number,
                mobile_ciphertext, created_at, updated_at
         FROM recharge_orders
         WHERE user_id = $1 AND (idempotency_key = $2 OR id::text = $2 OR provider_reference = $2)
         LIMIT 1`,
        [buyer.id, refId],
      );

      if (!result.rowCount) {
        return sendJson(response, 404, {
          status: 'FAILURE',
          errorcode: 'ERR_NOT_FOUND',
          message: 'Transaction not found for the given reference ID.',
          ref_id: refId,
        });
      }

      const row = result.rows[0];
      let mobileNumber = row.mobile_number || '';
      if (!mobileNumber && row.mobile_ciphertext) {
        try {
          mobileNumber = decryptMobile(row.mobile_ciphertext);
        } catch {
          mobileNumber = '';
        }
      }

      const statusMap = {
        successful: 'SUCCESS',
        pending: 'PENDING',
        processing: 'PENDING',
        failed: 'FAILURE',
        refunded: 'REFUNDED',
      };

      return sendJson(response, 200, {
        status: 'SUCCESS',
        errorcode: '0',
        message: 'Transaction Details Retrieved',
        recharge_id: row.id,
        ref_id: row.idempotency_key,
        number: mobileNumber,
        amount: (Number(row.amount_minor) / 100).toFixed(2),
        buyer_margin: (row.amount_minor && Number(row.amount_minor) > 0 && row.margin_minor)
          ? ((Number(row.margin_minor) / Number(row.amount_minor)) * 100).toFixed(2)
          : '0.00',
        net_amount: (Number(row.cost_minor || row.amount_minor) / 100).toFixed(2),
        operator: row.operator_code,
        tx_status: statusMap[row.status] || 'SUCCESS',
        opt_id: row.provider_reference || '',
        created_at: new Date(row.created_at).toISOString().replace('T', ' ').slice(0, 19),
        updated_at: new Date(row.updated_at || row.created_at).toISOString().replace('T', ' ').slice(0, 19),
      });
    } catch (error) {
      const statusCode = error.statusCode || 500;
      return sendJson(response, statusCode, {
        status: 'FAILURE',
        errorcode: error.errorcode || 'ERR_SERVER',
        message: redactSensitiveText(error.message) || 'Error checking status.',
      });
    }
  }

  /**
   * 3. Balance Check API Handler (GET / POST /webservices/api/balance)
   */
  async function handleBuyerBalance(request, response, url) {
    try {
      const params = await parseRequestParams(request, url);
      const buyer = await authenticateBuyer(params, request);

      const clientIp = getClientIp(request);
      if (!checkBuyerRateLimit(`balance:${buyer.id}:${clientIp}`, 240, 60_000)) {
        return sendJson(response, 429, {
          status: 'FAILURE',
          errorcode: 'ERR_RATE_LIMITED',
          message: 'Too many balance check requests; rate limit exceeded.',
        });
      }

      const walletMode = await getWalletMode(db);
      const isSeparate = (walletMode === 'separate');

      const wallet = await db.query(
        "SELECT balance_minor, buyer_balance_minor, seller_balance_minor, currency FROM wallets WHERE user_id = $1 AND currency = 'INR'",
        [buyer.id],
      );

      const row = wallet.rows[0] || {};
      const activeBalanceMinor = isSeparate ? (row.buyer_balance_minor || 0) : (row.balance_minor || 0);
      const balFormatted = (Number(activeBalanceMinor) / 100).toFixed(2);
      const totalFormatted = (Number(row.balance_minor || activeBalanceMinor) / 100).toFixed(2);
      const buyerFormatted = (Number(row.buyer_balance_minor || activeBalanceMinor) / 100).toFixed(2);
      const sellerFormatted = (Number(row.seller_balance_minor || 0) / 100).toFixed(2);

      return sendJson(response, 200, {
        status: 'SUCCESS',
        errorcode: '0',
        message: 'Wallet Balance Retrieved',
        username: buyer.username,
        balance: balFormatted,
        rechargeBalance: balFormatted,
        totalBalance: totalFormatted,
        currency: 'INR',
        wallet_mode: walletMode,
        buyer_balance: buyerFormatted,
        seller_balance: sellerFormatted,
      });
    } catch (error) {
      const statusCode = error.statusCode || 500;
      return sendJson(response, statusCode, {
        status: 'FAILURE',
        errorcode: error.errorcode || 'ERR_SERVER',
        message: redactSensitiveText(error.message) || 'Error checking balance.',
      });
    }
  }

  /**
   * 4. Dispute Request API Handler (GET / POST /webservices/api/dispute)
   */
  async function handleBuyerDispute(request, response, url) {
    try {
      const params = await parseRequestParams(request, url);
      const buyer = await authenticateBuyer(params, request);
      validateAntiReplay(params, request, buyer.id);

      const refId = String(params.ref_id || params.refId || params.recharge_id || params.order_id || params.txnid || '').trim();
      const reason = String(params.reason || 'Recharge not received on mobile').trim().slice(0, 255);

      if (!refId) {
        return sendJson(response, 400, {
          status: 'FAILURE',
          errorcode: 'ERR_MISSING_PARAM',
          message: 'Parameter ref_id or recharge_id is required.',
        });
      }

      const genSettings = await getGeneralSettings();
      const dispClient = await db.connect();
      let order = null;
      let dispCode = '';
      try {
        await dispClient.query('BEGIN');
        const result = await dispClient.query(
          'SELECT id, idempotency_key, seller_user_id, amount_minor, status, dispute_status, created_at FROM recharge_orders WHERE user_id = $1 AND (idempotency_key = $2 OR id::text = $2) LIMIT 1 FOR UPDATE',
          [buyer.id, refId],
        );

        if (!result.rowCount) {
          await dispClient.query('ROLLBACK');
          return sendJson(response, 404, {
            status: 'FAILURE',
            errorcode: 'ERR_NOT_FOUND',
            message: 'Transaction not found to dispute.',
            ref_id: refId,
          });
        }

        order = result.rows[0];

        if (order.dispute_status === 'accepted' || order.status === 'refunded') {
          await dispClient.query('ROLLBACK');
          return sendJson(response, 400, {
            status: 'FAILURE',
            errorcode: '111',
            message: 'FAILED- This transaction has already been refunded.',
            ref_id: refId,
          });
        }

        if (order.dispute_status === 'pending') {
          await dispClient.query('ROLLBACK');
          return sendJson(response, 400, {
            status: 'FAILURE',
            errorcode: '114',
            message: 'FAILED- A dispute is already pending review for this transaction.',
            ref_id: refId,
          });
        }

        if (order.status !== 'successful') {
          await dispClient.query('ROLLBACK');
          return sendJson(response, 400, {
            status: 'FAILURE',
            errorcode: '115',
            message: `FAILED- Dispute can only be raised for successful recharge transactions (current status: ${order.status}).`,
            ref_id: refId,
          });
        }

        // Validate Dispute General Settings (complainMaxAge & complainAcceptAfter)
        if (genSettings.complainMaxAgeEnabled) {
          const maxDays = Number(genSettings.complainMaxAgeDays || 7);
          if (maxDays > 0) {
            const ageDays = (Date.now() - new Date(order.created_at || Date.now()).getTime()) / (1000 * 60 * 60 * 24);
            if (ageDays > maxDays) {
              await dispClient.query('ROLLBACK');
              return sendJson(response, 400, {
                status: 'FAILURE',
                errorcode: '112',
                message: `FAILED- Complaints cannot be accepted for transactions older than ${maxDays} days.`,
                ref_id: refId,
              });
            }
          }
        }

        if (genSettings.complainAcceptAfterEnabled && genSettings.complainAcceptMode === 'delay') {
          let delaySec = Number(genSettings.complainAcceptValue || 0);
          if (genSettings.complainAcceptUnit === 'minutes') delaySec *= 60;
          const ageSec = (Date.now() - new Date(order.created_at || Date.now()).getTime()) / 1000;
          if (ageSec < delaySec) {
            const remSec = Math.ceil(delaySec - ageSec);
            const remText = genSettings.complainAcceptUnit === 'minutes' ? `${Math.ceil(remSec / 60)} minute(s)` : `${remSec} second(s)`;
            await dispClient.query('ROLLBACK');
            return sendJson(response, 400, {
              status: 'FAILURE',
              errorcode: '113',
              message: `FAILED- Complain can only be submitted after ${genSettings.complainAcceptValue} ${genSettings.complainAcceptUnit || 'seconds'} of recharge. Please wait ${remText}.`,
              ref_id: refId,
            });
          }
        }

        dispCode = 'DSP-' + order.id.slice(0, 8).toUpperCase();

        await dispClient.query(
          `UPDATE recharge_orders
           SET dispute_status = 'pending', dispute_reason = $1, dispute_created_at = now(),
               dispute_resolution_note = NULL, dispute_resolved_at = NULL, dispute_resolved_by = NULL,
               updated_at = now()
           WHERE id = $2`,
          [reason, order.id],
        );

        await dispClient.query(
          `INSERT INTO recharge_disputes (order_id, buyer_id, seller_id, dispute_code, reason, status, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, 'pending', now(), now())`,
          [order.id, buyer.id, order.seller_user_id || null, dispCode, reason],
        );

        if (order.seller_user_id) {
          await holdDisputeLien(dispClient, {
            orderId: order.id,
            sellerId: order.seller_user_id,
            rechargeAmountMinor: order.amount_minor,
          });
        }

        await dispClient.query('COMMIT');
      } catch (txErr) {
        await dispClient.query('ROLLBACK').catch(() => {});
        throw txErr;
      } finally {
        dispClient.release();
      }

      if (order && order.seller_user_id) {

        // Dispatch pending_complaint_seller notification
        try {
          const { sendNotificationEvent } = require('./notification-service');
          const sRes = await db.query(
            `SELECT u.name, u.username, u.email, u.phone_ciphertext, r.operator_code, r.amount_minor, r.mobile_number
             FROM recharge_orders r
             LEFT JOIN users u ON u.id = r.seller_user_id
             WHERE r.id = $1`,
            [order.id]
          );
          if (sRes.rowCount > 0) {
            const sRow = sRes.rows[0];
            let sMobile = '';
            if (sRow.phone_ciphertext && typeof decryptMobile === 'function') {
              try { sMobile = decryptMobile(sRow.phone_ciphertext); } catch (_) {}
            }
            sendNotificationEvent({
              db,
              decryptServiceConfig,
              eventKey: 'pending_complaint_seller',
              params: {
                seller_name: sRow.name || sRow.username || 'Seller',
                complaint_id: dispCode,
                order_id: order.id,
                operator: sRow.operator_code || 'Recharge',
                amount: (Number(sRow.amount_minor || 0) / 100).toFixed(2),
                mobile_number: sRow.mobile_number || 'N/A',
                reason,
              },
              recipientMobile: sMobile || undefined,
              recipientEmail: sRow.email || undefined,
            }).catch(() => {});
          }
        } catch (_) {}
      }

      return sendJson(response, 200, {
        status: 'SUCCESS',
        errorcode: '235',
        message: 'SUCCESS- Dispute Accepcted',
        dispute_id: dispCode,
        recharge_id: order.id,
        ref_id: order.idempotency_key,
        dispute_status: 'ACCEPTED',
        reason,
      });
    } catch (error) {
      const statusCode = error.statusCode || 500;
      return sendJson(response, statusCode, {
        status: 'FAILURE',
        errorcode: error.errorcode || 'ERR_SERVER',
        message: redactSensitiveText(error.message) || 'Error creating dispute.',
      });
    }
  }

  /**
   * 5. Operator Codes API Handler (GET / POST /webservices/api/operators)
   */
  async function handleBuyerOperators(request, response, url) {
    try {
      const params = await parseRequestParams(request, url);
      await authenticateBuyer(params, request);

      const result = await db.query(
        "SELECT operator_name, service_type, operator_code FROM operator_definitions WHERE status = 'active' AND deleted_at IS NULL ORDER BY service_type, operator_name",
      );

      return sendJson(response, 200, {
        status: 'SUCCESS',
        errorcode: '0',
        message: 'Operators List Retrieved',
        count: result.rowCount,
        operators: result.rows.map((row) => ({
          operator_name: row.operator_name,
          service_type: row.service_type,
          operator_code: row.operator_code,
        })),
      });
    } catch (error) {
      const statusCode = error.statusCode || 500;
      return sendJson(response, statusCode, {
        status: 'FAILURE',
        errorcode: error.errorcode || 'ERR_SERVER',
        message: redactSensitiveText(error.message) || 'Error fetching operators.',
      });
    }
  }

  /**
   * 6. Operator & Circle Lookup API (GET / POST /webservices/api/operator-lookup)
   */
  async function handleBuyerOperatorLookup(request, response, url) {
    try {
      const params = await parseRequestParams(request, url);
      await authenticateBuyer(params, request);

      const number = String(params.number || params.mobile || '').trim();
      if (!number || number.replace(/\D/g, '').length < 10) {
        return sendJson(response, 400, {
          status: 'FAILURE',
          errorcode: 'ERR_INVALID_NUMBER',
          message: 'Valid 10-digit mobile number is required.',
        });
      }

      if (!fetchOperatorLookup) {
        return sendJson(response, 500, {
          status: 'FAILURE',
          errorcode: 'ERR_SERVICE_UNAVAILABLE',
          message: 'Plan API / Operator Lookup service is not initialized.',
        });
      }

      const lookup = await fetchOperatorLookup({
        db,
        decryptServiceConfig,
        mobile: number,
      });

      return sendJson(response, 200, {
        status: 'SUCCESS',
        errorcode: '0',
        message: 'Operator and circle fetched successfully.',
        number: lookup.mobile,
        operator: lookup.operator,
        circle: lookup.circle,
        operator_code: lookup.operatorCode,
        circle_code: lookup.circleCode,
        matched_operator: lookup.matchedOperator ? {
          name: lookup.matchedOperator.name,
          code: lookup.matchedOperator.code,
          service_type: lookup.matchedOperator.serviceType,
        } : null,
      });
    } catch (error) {
      const statusCode = error.statusCode || 400;
      return sendJson(response, statusCode, {
        status: 'FAILURE',
        errorcode: error.errorcode || 'ERR_LOOKUP',
        message: redactSensitiveText(error.message) || 'Operator lookup failed.',
      });
    }
  }

  /**
   * API to get logged-in user credentials (used by the API doc UI)
   */
  async function handleGetCredentials(request, response, session) {
    const result = await db.query(
      'SELECT username, api_token_prefix, api_token_hash, api_token_revoked_at FROM users WHERE id = $1 AND deleted_at IS NULL',
      [session.id],
    );
    if (!result.rowCount) {
      return sendJson(response, 404, { error: 'User not found' });
    }
    const user = result.rows[0];
    return sendJson(response, 200, {
      username: user.username,
      api_token_prefix: user.api_token_prefix || '',
      has_api_token: Boolean(user.api_token_hash && !user.api_token_revoked_at),
      revoked: Boolean(user.api_token_revoked_at),
      auth_header: 'Authorization: Bearer <YOUR_API_TOKEN>',
    });
  }

  return {
    handleBuyerRecharge,
    handleBuyerStatus,
    handleBuyerBalance,
    handleBuyerDispute,
    handleBuyerOperators,
    handleBuyerOperatorLookup,
    handleGetCredentials,
    forwardRechargeToSeller,
    dispatchBuyerCallback,
    authenticateBuyer,
    clearMarginDiffCache,
    clearGeneralSettingsCache,
    maskSensitiveUrl,
    sanitizeInboundUrl,
    redactSensitiveText,
  };
};
