'use strict';

/**
 * Wallet Mode & Policy Helper with Multi-Wallet, Holding Times & Dispute Lien System
 * Supports:
 * - 'single': Single Unified Prepaid Wallet (default)
 * - 'separate': Dual Wallets (Buyer Wallet for fund requests & recharge buys,
 *                               Seller Wallet for sales earnings & redeem payouts)
 * - Seller Sales Redeem Hold Duration (Minutes)
 * - Seller Sales Wallet Exchange Hold Duration (Minutes)
 * - Dispute Lien Multiplier (X times recharge amount frozen during active dispute)
 * - Dispute Refund Penalty Multiplier (X times recharge amount frozen on refund)
 * - Dispute Refund Lien Retention Duration (Days before penalty lien expires)
 */

const { isSameState } = require('./invoice-utils');

const POLICY_CACHE_TTL_MS = 30_000; // 30 seconds per-DB cache for high throughput
const policyCacheMap = new WeakMap();
let fallbackPolicyCache = null;

function formatRupees(minorValue) {
  const minor = BigInt(minorValue ?? 0);
  const sign = minor < 0n ? '-' : '';
  const abs = minor < 0n ? -minor : minor;
  return `${sign}${abs / 100n}.${String(abs % 100n).padStart(2, '0')}`;
}

function getIstMonthYear(dateInput = new Date()) {
  try {
    const d = dateInput ? new Date(dateInput) : new Date();
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
    }).formatToParts(d);
    const y = parts.find((p) => p.type === 'year')?.value;
    const m = parts.find((p) => p.type === 'month')?.value;
    if (y && m) return `${y}-${m}`;
  } catch (_) {}
  const now = new Date();
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
}

async function getP2aMarginSettings(db, decryptServiceConfig) {
  const defaults = {
    isEnabled: true,
    p2aMarginDifferencePercent: 0.10,
    p2aSellerMarginPercent: 0,
    p2aBuyerMarginPercent: 0,
  };
  if (!db || typeof db.query !== 'function') return defaults;
  try {
    const res = await db.query(
      "SELECT is_enabled, config_ciphertext FROM admin_service_settings WHERE service_key = 'margin_difference' LIMIT 1"
    );
    if (!res || !res.rowCount || !res.rows[0]) return defaults;
    const row = res.rows[0];
    const isEnabled = row.is_enabled !== false;
    let cfg = {};
    if (decryptServiceConfig && row.config_ciphertext) {
      try { cfg = decryptServiceConfig(row.config_ciphertext) || {}; } catch (_) {}
    }
    const fallbackDiff = parseFloat(cfg.marginDifferencePercent ?? cfg.percent ?? '0.10');
    const p2aDiffRaw = parseFloat(cfg.p2aMarginDifferencePercent ?? fallbackDiff);
    const p2aDiff = isNaN(p2aDiffRaw) ? 0.10 : Math.max(0, p2aDiffRaw);

    const sellerRaw = cfg.p2aSellerMarginPercent !== undefined && String(cfg.p2aSellerMarginPercent).trim() !== ''
      ? parseFloat(cfg.p2aSellerMarginPercent)
      : NaN;
    const sellerPct = isNaN(sellerRaw) ? 0 : Math.max(0, sellerRaw);

    const buyerRaw = cfg.p2aBuyerMarginPercent !== undefined && String(cfg.p2aBuyerMarginPercent).trim() !== ''
      ? parseFloat(cfg.p2aBuyerMarginPercent)
      : (sellerPct > 0 ? Math.max(0, sellerPct - p2aDiff) : NaN);
    const buyerPct = isNaN(buyerRaw) ? 0 : Math.max(0, buyerRaw);

    return {
      isEnabled,
      p2aMarginDifferencePercent: p2aDiff,
      p2aSellerMarginPercent: sellerPct,
      p2aBuyerMarginPercent: buyerPct,
    };
  } catch (_) {
    return defaults;
  }
}

/**
 * Reverse 18% GST and optional TDS calculation on P2A commission:
 * Commission (Incl. 18% GST) = baseAmount * (commissionPercent / 100)
 * Taxable Value = Commission / 1.18
 * GST (18%) = Commission - Taxable Value
 * TDS (optional, e.g. 2%) = Taxable Value * (tdsPercent / 100)
 */
function calculateCommissionReverseGst({
  baseAmountMinor,
  commissionPercent,
  tdsPercent = 0,
  userState = '',
  adminState = 'Uttar Pradesh',
}) {
  const baseMinor = BigInt(baseAmountMinor || 0);
  const pct = Math.max(0, parseFloat(commissionPercent) || 0);
  if (baseMinor <= 0n || pct <= 0) {
    return {
      baseMinor,
      commissionMinor: 0n,
      taxableMinor: 0n,
      gstMinor: 0n,
      cgstMinor: 0n,
      sgstMinor: 0n,
      igstMinor: 0n,
      tdsMinor: 0n,
      sameState: false,
    };
  }

  const commissionMinor = BigInt(Math.round((Number(baseMinor) * pct) / 100));
  const taxableMinor = BigInt(Math.round(Number(commissionMinor) / 1.18));
  const gstMinor = commissionMinor > taxableMinor ? commissionMinor - taxableMinor : 0n;
  const tdsPct = Math.max(0, parseFloat(tdsPercent) || 0);
  const tdsMinor = tdsPct > 0 ? BigInt(Math.round((Number(taxableMinor) * tdsPct) / 100)) : 0n;

  const sameState = isSameState(userState, adminState);
  let cgstMinor = 0n;
  let sgstMinor = 0n;
  let igstMinor = 0n;
  if (sameState) {
    cgstMinor = BigInt(Math.round(Number(gstMinor) / 2));
    sgstMinor = gstMinor - cgstMinor;
  } else {
    igstMinor = gstMinor;
  }

  return {
    baseMinor,
    commissionMinor,
    taxableMinor,
    gstMinor,
    cgstMinor,
    sgstMinor,
    igstMinor,
    tdsMinor,
    sameState,
  };
}

/**
 * Get all wallet & dispute policy settings from website_settings
 * @param {import('pg').Pool|import('pg').PoolClient} db
 */
async function getWalletPolicySettings(db) {
  const now = Date.now();
  const cached = (db && typeof db === 'object') ? policyCacheMap.get(db) : fallbackPolicyCache;
  if (cached && now - cached.cachedAt < POLICY_CACHE_TTL_MS) {
    return cached.settings;
  }

  try {
    const res = await db.query(`
      SELECT wallet_mode,
             COALESCE(seller_sale_redeem_hold_minutes, 0) AS seller_sale_redeem_hold_minutes,
             COALESCE(seller_sale_exchange_hold_minutes, 0) AS seller_sale_exchange_hold_minutes,
             COALESCE(dispute_lien_multiplier, 1.00) AS dispute_lien_multiplier,
             COALESCE(dispute_refund_lien_multiplier, 1.00) AS dispute_refund_lien_multiplier,
             COALESCE(dispute_refund_lien_days, 7) AS dispute_refund_lien_days
      FROM website_settings
      WHERE id = 1
      LIMIT 1
    `);
    const row = res.rows[0] || {};
    const settings = {
      walletMode: row.wallet_mode === 'separate' ? 'separate' : 'single',
      sellerSaleRedeemHoldMinutes: Math.max(0, parseInt(row.seller_sale_redeem_hold_minutes, 10) || 0),
      sellerSaleExchangeHoldMinutes: Math.max(0, parseInt(row.seller_sale_exchange_hold_minutes, 10) || 0),
      disputeLienMultiplier: Math.max(0.1, parseFloat(row.dispute_lien_multiplier) || 1.0),
      disputeRefundLienMultiplier: Math.max(0, parseFloat(row.dispute_refund_lien_multiplier) || 1.0),
      disputeRefundLienDays: Math.max(0, parseInt(row.dispute_refund_lien_days, 10) || 7),
    };
    const entry = { settings, cachedAt: now };
    if (db && typeof db === 'object') {
      policyCacheMap.set(db, entry);
    } else {
      fallbackPolicyCache = entry;
    }
    return settings;
  } catch (_) {
    return {
      walletMode: 'single',
      sellerSaleRedeemHoldMinutes: 0,
      sellerSaleExchangeHoldMinutes: 0,
      disputeLienMultiplier: 1.0,
      disputeRefundLienMultiplier: 1.0,
      disputeRefundLienDays: 7,
    };
  }
}

/**
 * Get current system wallet mode ('single' or 'separate')
 * @param {import('pg').Pool|import('pg').PoolClient} db
 * @returns {Promise<'single'|'separate'>}
 */
async function getWalletMode(db) {
  const settings = await getWalletPolicySettings(db);
  return settings.walletMode;
}

/**
 * Update system wallet mode
 * @param {import('pg').Pool} db
 * @param {'single'|'separate'} newMode
 * @param {string} [adminId]
 */
async function setWalletMode(db, newMode, adminId) {
  return setWalletPolicySettings(db, { walletMode: newMode }, adminId);
}

/**
 * Update wallet mode and seller/dispute policy settings
 * @param {import('pg').Pool} db
 * @param {object} newSettings
 * @param {string} [adminId]
 */
async function setWalletPolicySettings(db, newSettings, adminId) {
  const current = await getWalletPolicySettings(db);
  const rawMode = newSettings.walletMode ?? newSettings.mode ?? newSettings.wallet_mode ?? current.walletMode;
  const mode = String(rawMode || '').trim().toLowerCase();
  if (!['single', 'separate'].includes(mode)) {
    throw new Error('Invalid wallet mode. Must be "single" or "separate".');
  }

  const rawRedeem = newSettings.sellerSaleRedeemHoldMinutes ?? newSettings.seller_sale_redeem_hold_minutes;
  const redeemHoldMinutes = rawRedeem !== undefined
    ? Math.max(0, parseInt(rawRedeem, 10) || 0)
    : current.sellerSaleRedeemHoldMinutes;

  const rawExchange = newSettings.sellerSaleExchangeHoldMinutes ?? newSettings.seller_sale_exchange_hold_minutes;
  const exchangeHoldMinutes = rawExchange !== undefined
    ? Math.max(0, parseInt(rawExchange, 10) || 0)
    : current.sellerSaleExchangeHoldMinutes;

  const rawDispute = newSettings.disputeLienMultiplier ?? newSettings.dispute_lien_multiplier;
  const disputeLienMultiplier = rawDispute !== undefined
    ? Math.max(0.1, !isNaN(parseFloat(rawDispute)) ? parseFloat(rawDispute) : 1.0)
    : current.disputeLienMultiplier;

  const rawRefund = newSettings.disputeRefundLienMultiplier ?? newSettings.dispute_refund_lien_multiplier;
  const disputeRefundLienMultiplier = rawRefund !== undefined
    ? Math.max(0, !isNaN(parseFloat(rawRefund)) ? parseFloat(rawRefund) : 1.0)
    : current.disputeRefundLienMultiplier;

  const rawRefundDays = newSettings.disputeRefundLienDays ?? newSettings.dispute_refund_lien_days;
  const disputeRefundLienDays = rawRefundDays !== undefined
    ? Math.max(0, !isNaN(parseInt(rawRefundDays, 10)) ? parseInt(rawRefundDays, 10) : 7)
    : current.disputeRefundLienDays;

  const isPool = typeof db.connect === 'function' && typeof db.totalCount === 'number';
  const client = isPool ? await db.connect() : db;
  try {
    if (isPool) await client.query('BEGIN');

    // Ensure columns and default record exist in website_settings and wallets
    await client.query(`
      CREATE TABLE IF NOT EXISTS website_settings (
        id INT PRIMARY KEY DEFAULT 1,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      INSERT INTO website_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

      ALTER TABLE website_settings ADD COLUMN IF NOT EXISTS wallet_mode TEXT NOT NULL DEFAULT 'single';
      ALTER TABLE website_settings ADD COLUMN IF NOT EXISTS seller_sale_redeem_hold_minutes INT NOT NULL DEFAULT 0;
      ALTER TABLE website_settings ADD COLUMN IF NOT EXISTS seller_sale_exchange_hold_minutes INT NOT NULL DEFAULT 0;
      ALTER TABLE website_settings ADD COLUMN IF NOT EXISTS dispute_lien_multiplier NUMERIC(5,2) NOT NULL DEFAULT 1.00;
      ALTER TABLE website_settings ADD COLUMN IF NOT EXISTS dispute_refund_lien_multiplier NUMERIC(5,2) NOT NULL DEFAULT 1.00;
      ALTER TABLE website_settings ADD COLUMN IF NOT EXISTS dispute_refund_lien_days INT NOT NULL DEFAULT 7;

      ALTER TABLE wallets ADD COLUMN IF NOT EXISTS buyer_balance_minor BIGINT NOT NULL DEFAULT 0 CHECK (buyer_balance_minor >= 0);
      ALTER TABLE wallets ADD COLUMN IF NOT EXISTS seller_balance_minor BIGINT NOT NULL DEFAULT 0 CHECK (seller_balance_minor >= 0);
      ALTER TABLE wallets ADD COLUMN IF NOT EXISTS lien_balance_minor BIGINT NOT NULL DEFAULT 0 CHECK (lien_balance_minor >= 0);
      ALTER TABLE wallets ADD COLUMN IF NOT EXISTS lean_balance_minor BIGINT NOT NULL DEFAULT 0 CHECK (lean_balance_minor >= 0);

      CREATE TABLE IF NOT EXISTS lean_wallet_holds (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        wallet_scope TEXT NOT NULL DEFAULT 'seller' CHECK (wallet_scope IN ('buyer', 'seller', 'general')),
        hold_type TEXT NOT NULL CHECK (hold_type IN ('p2a_seller_gst', 'p2a_buyer_gst', 'admin_hold', 'dispute', 'refund_penalty')),
        reference_type TEXT,
        reference_id UUID,
        month_year TEXT,
        base_amount_minor BIGINT NOT NULL DEFAULT 0,
        commission_percent NUMERIC(7,4) NOT NULL DEFAULT 0,
        commission_minor BIGINT NOT NULL DEFAULT 0,
        taxable_minor BIGINT NOT NULL DEFAULT 0,
        gst_minor BIGINT NOT NULL DEFAULT 0,
        tds_minor BIGINT NOT NULL DEFAULT 0,
        amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'released', 'deducted')),
        release_note TEXT,
        released_by UUID REFERENCES users(id) ON DELETE SET NULL,
        released_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS idx_lean_wallet_holds_user_status ON lean_wallet_holds(user_id, status);
      CREATE INDEX IF NOT EXISTS idx_lean_wallet_holds_ref ON lean_wallet_holds(reference_type, reference_id);
      CREATE INDEX IF NOT EXISTS idx_lean_wallet_holds_month ON lean_wallet_holds(user_id, hold_type, month_year);

      CREATE TABLE IF NOT EXISTS seller_wallet_liens (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        seller_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        order_id UUID REFERENCES recharge_orders(id) ON DELETE SET NULL,
        dispute_id UUID,
        lien_type TEXT NOT NULL DEFAULT 'dispute' CHECK (lien_type IN ('dispute', 'refund_penalty')),
        amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
        multiplier NUMERIC(5,2) NOT NULL DEFAULT 1.00,
        base_recharge_minor BIGINT NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'released', 'deducted')),
        expires_at TIMESTAMPTZ,
        released_at TIMESTAMPTZ,
        release_reason TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      ALTER TABLE seller_wallet_liens ADD COLUMN IF NOT EXISTS base_recharge_minor BIGINT NOT NULL DEFAULT 0;
      CREATE INDEX IF NOT EXISTS idx_seller_wallet_liens_seller ON seller_wallet_liens(seller_user_id, status);
      CREATE INDEX IF NOT EXISTS idx_seller_wallet_liens_order ON seller_wallet_liens(order_id);
    `);

    // Update website_settings
    await client.query(
      `UPDATE website_settings
       SET wallet_mode = $1,
           seller_sale_redeem_hold_minutes = $2,
           seller_sale_exchange_hold_minutes = $3,
           dispute_lien_multiplier = $4,
           dispute_refund_lien_multiplier = $5,
           dispute_refund_lien_days = $6,
           updated_at = now()
       WHERE id = 1`,
      [
        mode,
        redeemHoldMinutes,
        exchangeHoldMinutes,
        disputeLienMultiplier,
        disputeRefundLienMultiplier,
        disputeRefundLienDays,
      ]
    );

    if (mode === 'separate' && current.walletMode !== 'separate') {
      // Switching single -> separate: preserve total balance_minor without inflation
      await client.query(`
        UPDATE wallets
        SET seller_balance_minor = LEAST(GREATEST(0, seller_balance_minor), GREATEST(0, balance_minor)),
            buyer_balance_minor = GREATEST(0, balance_minor) - LEAST(GREATEST(0, seller_balance_minor), GREATEST(0, balance_minor)),
            updated_at = now()
      `);
      await client.query(`
        UPDATE wallets
        SET balance_minor = buyer_balance_minor + seller_balance_minor,
            updated_at = now()
      `);
    } else if (mode === 'single' && current.walletMode !== 'single') {
      // Switching back to single: sync unified balance from valid buckets
      await client.query(`
        UPDATE wallets
        SET balance_minor = GREATEST(0, buyer_balance_minor) + GREATEST(0, seller_balance_minor),
            updated_at = now()
      `);
    }

    if (isPool) await client.query('COMMIT');

    if (adminId) {
      try {
        await db.query(
          'INSERT INTO admin_audit_logs (admin_user_id, action, target_type, target_id, details) VALUES ($1, $2, $3, $4, $5)',
          [
            adminId,
            'update_wallet_policy',
            'website_settings',
            null,
            {
              mode,
              redeemHoldMinutes,
              exchangeHoldMinutes,
              disputeLienMultiplier,
              disputeRefundLienMultiplier,
              disputeRefundLienDays,
              timestamp: new Date().toISOString(),
            },
          ]
        );
      } catch (_) {}
    }

    const updated = {
      walletMode: mode,
      sellerSaleRedeemHoldMinutes: redeemHoldMinutes,
      sellerSaleExchangeHoldMinutes: exchangeHoldMinutes,
      disputeLienMultiplier,
      disputeRefundLienMultiplier,
      disputeRefundLienDays,
    };
    const entry = { settings: updated, cachedAt: Date.now() };
    if (db && typeof db === 'object') {
      policyCacheMap.set(db, entry);
    } else {
      fallbackPolicyCache = entry;
    }
    return updated;
  } catch (err) {
    if (isPool) await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    if (isPool && typeof client.release === 'function') client.release();
  }
}

/**
 * Auto-release any active penalty liens that have reached expires_at (atomic transaction with row locks)
 * @param {import('pg').Pool|import('pg').PoolClient} db
 */
async function releaseExpiredLiens(db) {
  if (!db || typeof db.query !== 'function') return;
  const isPool = typeof db.connect === 'function' && typeof db.totalCount === 'number';
  let client = db;
  try {
    if (isPool) {
      client = await db.connect();
      await client.query('BEGIN');
    } else {
      await client.query('SAVEPOINT sp_release_expired_liens');
    }
    const expiredRes = await client.query(`
      SELECT id, seller_user_id, amount_minor
      FROM seller_wallet_liens
      WHERE status = 'active'
        AND expires_at IS NOT NULL
        AND expires_at <= now()
      FOR UPDATE SKIP LOCKED
    `);

    if (expiredRes && expiredRes.rowCount > 0) {
      const updatedSellers = new Set();
      for (const lien of expiredRes.rows) {
        await client.query(`
          UPDATE seller_wallet_liens
          SET status = 'released',
              released_at = now(),
              release_reason = 'Retention period expired',
              updated_at = now()
          WHERE id = $1
        `, [lien.id]);
        if (lien.seller_user_id) updatedSellers.add(lien.seller_user_id);
      }
      for (const sellerId of updatedSellers) {
        await syncUserLeanBalance(client, sellerId);
      }
    }
    if (isPool) {
      await client.query('COMMIT');
    } else {
      await client.query('RELEASE SAVEPOINT sp_release_expired_liens');
    }
  } catch (err) {
    if (isPool) {
      await client.query('ROLLBACK').catch(() => {});
    } else {
      await client.query('ROLLBACK TO SAVEPOINT sp_release_expired_liens').catch(() => {});
      if (err && err.code !== '42P01') throw err;
    }
  } finally {
    if (isPool) client.release();
  }
}

/**
 * Recompute total Lean Wallet balance from active dispute/penalty liens + active P2A GST & admin holds
 * and keep both wallets.lien_balance_minor and wallets.lean_balance_minor synchronized.
 */
async function syncUserLeanBalance(client, userId) {
  if (!client || !userId) return 0n;
  // Serialize lean balance synchronization per user wallet to prevent concurrent lost updates
  await client.query(
    "SELECT id FROM wallets WHERE user_id = $1 AND currency = 'INR' FOR UPDATE",
    [userId]
  );

  const r1 = await client.query(
    "SELECT COALESCE(SUM(amount_minor), 0) AS total FROM seller_wallet_liens WHERE seller_user_id = $1 AND status = 'active'",
    [userId]
  );
  const disputeLienMinor = BigInt(r1.rows[0]?.total || 0);

  const r2 = await client.query(
    "SELECT COALESCE(SUM(amount_minor), 0) AS total FROM lean_wallet_holds WHERE user_id = $1 AND status = 'active'",
    [userId]
  );
  const extraLeanMinor = BigInt(r2.rows[0]?.total || 0);

  const totalLeanMinor = disputeLienMinor + extraLeanMinor;
  await client.query(
    `UPDATE wallets
     SET lien_balance_minor = $1,
         lean_balance_minor = $1,
         updated_at = now()
     WHERE user_id = $2 AND currency = 'INR'`,
    [totalLeanMinor, userId]
  );

  return totalLeanMinor;
}

/**
 * Hold reverse 18% GST in Lean Wallet for P2A Seller on bank payout/redeem.
 * Uses incremental monthly calculation so multiple payouts match exact monthly totals.
 */
async function getAdminStateFallback(client) {
  try {
    await client.query('SAVEPOINT sp_admin_state');
    const r = await client.query("SELECT state FROM users WHERE role = 'admin' AND state IS NOT NULL AND state <> '' LIMIT 1");
    await client.query('RELEASE SAVEPOINT sp_admin_state');
    if (r.rowCount > 0 && r.rows[0].state) return r.rows[0].state;
  } catch (_) {
    await client.query('ROLLBACK TO SAVEPOINT sp_admin_state').catch(() => {});
  }
  return 'Uttar Pradesh';
}

async function holdP2aSellerRedeemGst(client, {
  userId,
  payoutId,
  redeemAmountMinor,
  createdAt = new Date(),
  p2aSettings,
  userState = '',
  adminState = '',
}) {
  if (!client || !userId || !payoutId) return null;
  const amtMinor = BigInt(redeemAmountMinor || 0);
  if (amtMinor <= 0n || !p2aSettings || p2aSettings.isEnabled === false) return null;
  const sellerRate = Number(p2aSettings.p2aSellerMarginPercent || 0);
  if (!(sellerRate > 0)) return null;

  // Serialize incremental P2A calculations per user
  await client.query("SELECT id FROM wallets WHERE user_id = $1 AND currency = 'INR' FOR UPDATE", [userId]);

  const effectiveAdminState = adminState || await getAdminStateFallback(client);
  const monthYear = getIstMonthYear(createdAt);

  // Sum existing non-rejected redeems in the same IST month excluding this payoutId
  const prevRes = await client.query(
    `SELECT COALESCE(SUM(base_amount_minor), 0) AS prev_base,
            COALESCE(SUM(gst_minor), 0) AS prev_gst,
            COALESCE(SUM(commission_minor), 0) AS prev_comm,
            COALESCE(SUM(taxable_minor), 0) AS prev_taxable,
            COALESCE(SUM(tds_minor), 0) AS prev_tds
     FROM lean_wallet_holds
     WHERE user_id = $1
       AND hold_type = 'p2a_seller_gst'
       AND month_year = $2
       AND (reference_id IS NULL OR reference_id <> $3)
       AND COALESCE(is_reversed, false) = false
       AND release_note IS DISTINCT FROM 'Payout rejected and refunded'`,
    [userId, monthYear, payoutId]
  );

  const prevBase = BigInt(prevRes.rows[0]?.prev_base || 0);
  const prevGst = BigInt(prevRes.rows[0]?.prev_gst || 0);
  const prevComm = BigInt(prevRes.rows[0]?.prev_comm || 0);
  const prevTaxable = BigInt(prevRes.rows[0]?.prev_taxable || 0);
  const prevTds = BigInt(prevRes.rows[0]?.prev_tds || 0);

  const cum = calculateCommissionReverseGst({
    baseAmountMinor: prevBase + amtMinor,
    commissionPercent: sellerRate,
    tdsPercent: 2,
    userState,
    adminState: effectiveAdminState,
  });

  const deltaComm = cum.commissionMinor > prevComm ? cum.commissionMinor - prevComm : 0n;
  const deltaTaxable = cum.taxableMinor > prevTaxable ? cum.taxableMinor - prevTaxable : 0n;
  const deltaGst = cum.gstMinor > prevGst ? cum.gstMinor - prevGst : 0n;
  const deltaTds = cum.tdsMinor > prevTds ? cum.tdsMinor - prevTds : 0n;

  await client.query(
    `UPDATE payout_requests
     SET gst_type = 'P2A',
         p2a_commission_percent = $2,
         p2a_commission_minor = $3,
         p2a_taxable_minor = $4,
         p2a_gst_hold_minor = $5,
         p2a_tds_minor = $6
     WHERE id = $1`,
    [payoutId, sellerRate, deltaComm, deltaTaxable, deltaGst, deltaTds]
  );

  // Always insert hold/accumulator row (even when deltaGst === 0n) so small payouts accumulate accurately
  await client.query(
    `INSERT INTO lean_wallet_holds (
       user_id, wallet_scope, hold_type, reference_type, reference_id, month_year,
       base_amount_minor, commission_percent, commission_minor, taxable_minor, gst_minor, tds_minor,
       amount_minor, status
     ) VALUES ($1, 'seller', 'p2a_seller_gst', 'payout_request', $2, $3, $4, $5, $6, $7, $8, $9, $8, 'active')
     ON CONFLICT (reference_type, reference_id, hold_type) WHERE status = 'active' AND reference_id IS NOT NULL DO NOTHING`,
    [
      userId,
      payoutId,
      monthYear,
      amtMinor,
      sellerRate,
      deltaComm,
      deltaTaxable,
      deltaGst,
      deltaTds,
    ]
  );

  if (deltaGst > 0n) {
    await syncUserLeanBalance(client, userId);
  }

  return {
    monthYear,
    commissionMinor: deltaComm,
    taxableMinor: deltaTaxable,
    gstMinor: deltaGst,
    tdsMinor: deltaTds,
  };
}

/**
 * Preview exact P2A Seller GST delta for a candidate redeem amount without mutating DB.
 */
async function computeP2aRedeemGstPreview(client, {
  userId,
  redeemAmountMinor,
  createdAt = new Date(),
  p2aSettings,
  decryptServiceConfig,
  userState = '',
  adminState = '',
}) {
  if (!client || !userId) return null;
  const amtMinor = BigInt(redeemAmountMinor || 0);
  if (amtMinor <= 0n) return { gstMinor: 0n, commissionMinor: 0n, taxableMinor: 0n, tdsMinor: 0n, sellerRate: 0 };

  const settings = p2aSettings || (await getP2aMarginSettings(client, decryptServiceConfig));
  if (!settings || settings.isEnabled === false) return null;
  const sellerRate = Number(settings.p2aSellerMarginPercent || 0);
  if (!(sellerRate > 0)) return { gstMinor: 0n, commissionMinor: 0n, taxableMinor: 0n, tdsMinor: 0n, sellerRate: 0 };

  const effectiveAdminState = adminState || await getAdminStateFallback(client);
  const monthYear = getIstMonthYear(createdAt);

  const prevRes = await client.query(
    `SELECT COALESCE(SUM(base_amount_minor), 0) AS prev_base,
            COALESCE(SUM(gst_minor), 0) AS prev_gst,
            COALESCE(SUM(commission_minor), 0) AS prev_comm,
            COALESCE(SUM(taxable_minor), 0) AS prev_taxable,
            COALESCE(SUM(tds_minor), 0) AS prev_tds
     FROM lean_wallet_holds
     WHERE user_id = $1
       AND hold_type = 'p2a_seller_gst'
       AND month_year = $2
       AND COALESCE(is_reversed, false) = false
       AND release_note IS DISTINCT FROM 'Payout rejected and refunded'`,
    [userId, monthYear]
  );

  const prevBase = BigInt(prevRes.rows[0]?.prev_base || 0);
  const prevGst = BigInt(prevRes.rows[0]?.prev_gst || 0);
  const prevComm = BigInt(prevRes.rows[0]?.prev_comm || 0);
  const prevTaxable = BigInt(prevRes.rows[0]?.prev_taxable || 0);
  const prevTds = BigInt(prevRes.rows[0]?.prev_tds || 0);

  const cum = calculateCommissionReverseGst({
    baseAmountMinor: prevBase + amtMinor,
    commissionPercent: sellerRate,
    tdsPercent: 2,
    userState,
    adminState: effectiveAdminState,
  });

  return {
    sellerRate,
    commissionMinor: cum.commissionMinor > prevComm ? cum.commissionMinor - prevComm : 0n,
    taxableMinor: cum.taxableMinor > prevTaxable ? cum.taxableMinor - prevTaxable : 0n,
    gstMinor: cum.gstMinor > prevGst ? cum.gstMinor - prevGst : 0n,
    tdsMinor: cum.tdsMinor > prevTds ? cum.tdsMinor - prevTds : 0n,
  };
}

/**
 * Binary-search the maximum redeem amount such that redeemAmountMinor + newP2aGstMinor <= maxBudgetMinor,
 * guaranteeing the P2A seller's wallet never goes negative after GST lean hold.
 */
async function estimateMaxP2aRedeemableMinor(client, {
  userId,
  maxBudgetMinor,
  createdAt = new Date(),
  p2aSettings,
  decryptServiceConfig,
  userState = '',
  adminState = '',
}) {
  const budget = BigInt(maxBudgetMinor || 0);
  if (budget <= 0n || !client || !userId) return 0n;

  const settings = p2aSettings || (await getP2aMarginSettings(client, decryptServiceConfig));
  if (!settings || settings.isEnabled === false) return budget;
  const sellerRate = Number(settings.p2aSellerMarginPercent || 0);
  if (!(sellerRate > 0)) return budget;

  const effectiveAdminState = adminState || await getAdminStateFallback(client);
  const monthYear = getIstMonthYear(createdAt);

  const prevRes = await client.query(
    `SELECT COALESCE(SUM(base_amount_minor), 0) AS prev_base,
            COALESCE(SUM(gst_minor), 0) AS prev_gst
     FROM lean_wallet_holds
     WHERE user_id = $1
       AND hold_type = 'p2a_seller_gst'
       AND month_year = $2
       AND COALESCE(is_reversed, false) = false
       AND release_note IS DISTINCT FROM 'Payout rejected and refunded'`,
    [userId, monthYear]
  );
  const prevBase = BigInt(prevRes.rows[0]?.prev_base || 0);
  const prevGst = BigInt(prevRes.rows[0]?.prev_gst || 0);

  let lo = 0n;
  let hi = budget;
  let best = 0n;
  while (lo <= hi) {
    const mid = (lo + hi) / 2n;
    const cum = calculateCommissionReverseGst({
      baseAmountMinor: prevBase + mid,
      commissionPercent: sellerRate,
      tdsPercent: 2,
      userState,
      adminState: effectiveAdminState,
    });
    const dGst = cum.gstMinor > prevGst ? cum.gstMinor - prevGst : 0n;
    if (mid + dGst <= budget) {
      best = mid;
      lo = mid + 1n;
    } else {
      hi = mid - 1n;
    }
  }
  return best;
}

/**
 * Release P2A Seller GST hold if a payout request is rejected & refunded.
 */
async function releasePayoutP2aGstHold(client, { payoutId, releasedBy = null, reason = 'Payout rejected and refunded' }) {
  if (!client || !payoutId) return 0n;
  const rowsRes = await client.query(
    `SELECT id, user_id, amount_minor
     FROM lean_wallet_holds
     WHERE reference_type = 'payout_request' AND reference_id = $1 AND hold_type = 'p2a_seller_gst' AND COALESCE(is_reversed, false) = false
     FOR UPDATE`,
    [payoutId]
  );

  let releasedTotal = 0n;
  const affectedUsers = new Set();
  for (const row of rowsRes.rows) {
    if (row.status !== 'released') {
      releasedTotal += BigInt(row.amount_minor || 0);
    }
    await client.query(
      `UPDATE lean_wallet_holds
       SET status = 'released', is_reversed = true, release_note = $2, released_by = $3, released_at = COALESCE(released_at, now()), updated_at = now()
       WHERE id = $1`,
      [row.id, reason, releasedBy]
    );
    affectedUsers.add(row.user_id);
  }
  for (const uid of affectedUsers) {
    await syncUserLeanBalance(client, uid);
  }
  return releasedTotal;
}

/**
 * Hold reverse 18% GST in Lean Wallet for P2A Buyer on successful recharge billing.
 * Uses incremental monthly billing totals so thousands of small recharges equal exact invoice GST.
 */
async function holdP2aBuyerBillingGst(client, {
  userId,
  orderId,
  billingAmountMinor,
  createdAt = new Date(),
  p2aSettings,
  decryptServiceConfig,
  userState = '',
  adminState = '',
}) {
  if (!client || !userId || !orderId) return null;
  const amtMinor = BigInt(billingAmountMinor || 0);
  if (amtMinor <= 0n) return null;

  const settings = p2aSettings || (await getP2aMarginSettings(client, decryptServiceConfig));
  if (!settings || settings.isEnabled === false) return null;
  const buyerRate = Number(settings.p2aBuyerMarginPercent || 0);
  if (!(buyerRate > 0)) return null;

  // Serialize incremental P2A billing calculations per buyer wallet
  await client.query("SELECT id FROM wallets WHERE user_id = $1 AND currency = 'INR' FOR UPDATE", [userId]);

  const effectiveAdminState = adminState || await getAdminStateFallback(client);
  const monthYear = getIstMonthYear(createdAt);

  const prevRes = await client.query(
    `SELECT COALESCE(SUM(base_amount_minor), 0) AS prev_base,
            COALESCE(SUM(gst_minor), 0) AS prev_gst,
            COALESCE(SUM(commission_minor), 0) AS prev_comm
     FROM lean_wallet_holds
     WHERE user_id = $1
       AND hold_type = 'p2a_buyer_gst'
       AND month_year = $2
       AND (reference_id IS NULL OR reference_id <> $3)
       AND COALESCE(is_reversed, false) = false
       AND release_note IS DISTINCT FROM 'Order refunded / reversed'`,
    [userId, monthYear, orderId]
  );

  const prevBase = BigInt(prevRes.rows[0]?.prev_base || 0);
  const prevGst = BigInt(prevRes.rows[0]?.prev_gst || 0);
  const prevComm = BigInt(prevRes.rows[0]?.prev_comm || 0);

  const cum = calculateCommissionReverseGst({
    baseAmountMinor: prevBase + amtMinor,
    commissionPercent: buyerRate,
    tdsPercent: 0,
    userState,
    adminState: effectiveAdminState,
  });

  const deltaComm = cum.commissionMinor > prevComm ? cum.commissionMinor - prevComm : 0n;
  const deltaGst = cum.gstMinor > prevGst ? cum.gstMinor - prevGst : 0n;
  const deltaTaxable = deltaComm > deltaGst ? deltaComm - deltaGst : 0n;

  await client.query(
    `UPDATE recharge_orders
     SET p2a_buyer_comm_minor = $2,
         p2a_buyer_gst_hold_minor = $3
     WHERE id = $1`,
    [orderId, deltaComm, deltaGst]
  );

  // Always insert hold/accumulator row (even when deltaGst === 0n) so small billings cannot evade cumulative GST
  const insHoldRes = await client.query(
    `INSERT INTO lean_wallet_holds (
       user_id, wallet_scope, hold_type, reference_type, reference_id, month_year,
       base_amount_minor, commission_percent, commission_minor, taxable_minor, gst_minor, tds_minor,
       amount_minor, status
     ) VALUES ($1, 'buyer', 'p2a_buyer_gst', 'recharge_order', $2, $3, $4, $5, $6, $7, $8, 0, $8, 'active')
     ON CONFLICT (reference_type, reference_id, hold_type) WHERE status = 'active' AND reference_id IS NOT NULL DO NOTHING
     RETURNING id`,
    [userId, orderId, monthYear, amtMinor, buyerRate, deltaComm, deltaTaxable, deltaGst]
  );
  if (insHoldRes.rowCount > 0 && deltaGst > 0n) {
    await syncUserLeanBalance(client, userId);
  }

  // Upsert pending monthly buyer_commission_invoices summary (or update billing stats cleanly)
  await client.query(
    `INSERT INTO buyer_commission_invoices (
       user_id, month_year, gst_type, billing_amount_minor, commission_percent,
       commission_amount_minor, taxable_amount_minor, cgst_amount_minor, sgst_amount_minor, igst_amount_minor,
       total_gst_minor, status
     )
     VALUES ($1, $2, 'P2A', $3, $4, $5, $6, $7, $8, $9, $10, 'pending')
     ON CONFLICT (user_id, month_year) DO UPDATE SET
       billing_amount_minor = EXCLUDED.billing_amount_minor,
       commission_percent = EXCLUDED.commission_percent,
       commission_amount_minor = EXCLUDED.commission_amount_minor,
       taxable_amount_minor = EXCLUDED.taxable_amount_minor,
       cgst_amount_minor = EXCLUDED.cgst_amount_minor,
       sgst_amount_minor = EXCLUDED.sgst_amount_minor,
       igst_amount_minor = EXCLUDED.igst_amount_minor,
       total_gst_minor = EXCLUDED.total_gst_minor,
       updated_at = now()
     WHERE buyer_commission_invoices.status = 'pending'`,
    [
      userId,
      monthYear,
      (prevBase + amtMinor).toString(),
      buyerRate,
      cum.commissionMinor.toString(),
      cum.taxableMinor.toString(),
      cum.cgstMinor.toString(),
      cum.sgstMinor.toString(),
      cum.igstMinor.toString(),
      cum.gstMinor.toString(),
    ]
  );

  return {
    monthYear,
    commissionMinor: deltaComm,
    gstMinor: deltaGst,
  };
}

/**
 * Release P2A Buyer GST hold when a recharge order is refunded / reversed.
 */
async function releaseOrderP2aBuyerGstHold(client, { orderId, releasedBy = null, reason = 'Order refunded / reversed' }) {
  if (!client || !orderId) return 0n;
  const rowsRes = await client.query(
    `SELECT id, user_id, amount_minor, status
     FROM lean_wallet_holds
     WHERE reference_type = 'recharge_order' AND reference_id = $1 AND hold_type = 'p2a_buyer_gst' AND COALESCE(is_reversed, false) = false
     FOR UPDATE`,
    [orderId]
  );

  let releasedTotal = 0n;
  const affectedUsers = new Set();
  for (const row of rowsRes.rows) {
    if (row.status === 'active') {
      releasedTotal += BigInt(row.amount_minor || 0);
    }
    await client.query(
      `UPDATE lean_wallet_holds
       SET status = 'released', is_reversed = true, release_note = $2, released_by = $3, released_at = COALESCE(released_at, now()), updated_at = now()
       WHERE id = $1`,
      [row.id, reason, releasedBy]
    );
    affectedUsers.add(row.user_id);
  }
  for (const uid of affectedUsers) {
    await syncUserLeanBalance(client, uid);
  }
  return releasedTotal;
}

/**
 * Release all active P2A GST holds for a user & month (Buyer Commission Invoice approval or Admin manual release)
 */
async function releaseMonthP2aGstHolds(client, { userId, monthYear, holdType, releasedBy = null, reason = 'Approved & released by Admin' }) {
  if (!client || !userId || !holdType) return 0n;
  const params = [userId, holdType, reason, releasedBy];
  let monthSql = '';
  if (monthYear) {
    params.push(monthYear);
    monthSql = ` AND month_year = $${params.length}`;
  }

  const res = await client.query(
    `UPDATE lean_wallet_holds
     SET status = 'released',
         release_note = $3,
         released_by = $4,
         released_at = now(),
         updated_at = now()
     WHERE user_id = $1
       AND hold_type = $2
       AND status = 'active'${monthSql}
     RETURNING amount_minor`,
    params
  );

  let released = 0n;
  for (const r of res.rows) {
    released += BigInt(r.amount_minor || 0);
  }
  await syncUserLeanBalance(client, userId);
  return released;
}

/**
 * Create an Admin manual Lean Wallet hold
 */
async function createAdminLeanHold(client, { userId, walletScope = 'seller', amountMinor, reason = 'Manual hold by Admin', adminId = null }) {
  const amt = BigInt(amountMinor || 0);
  if (!userId || amt <= 0n) throw new Error('Valid user and positive hold amount are required.');
  const scope = ['buyer', 'seller', 'general'].includes(walletScope) ? walletScope : 'seller';
  const ins = await client.query(
    `INSERT INTO lean_wallet_holds (
       user_id, wallet_scope, hold_type, reference_type, amount_minor, release_note, released_by, status
     ) VALUES ($1, $2, 'admin_hold', 'admin_manual', $3, $4, $5, 'active')
     RETURNING id`,
    [userId, scope, amt, reason || 'Manual hold by Admin', adminId]
  );
  const totalLeanMinor = await syncUserLeanBalance(client, userId);
  return { holdId: ins.rows[0]?.id, amountMinor: amt, totalLeanMinor };
}

/**
 * Manually release a single Lean Wallet hold (from lean_wallet_holds or seller_wallet_liens)
 */
async function releaseSingleLeanHold(client, { holdId, sourceTable = 'lean_wallet_holds', releasedBy = null, reason = 'Manually released by Admin' }) {
  if (!client || !holdId) return null;
  if (sourceTable === 'seller_wallet_liens') {
    const res = await client.query(
      `UPDATE seller_wallet_liens
       SET status = 'released', release_reason = $2, released_at = now(), updated_at = now()
       WHERE id = $1 AND status = 'active'
       RETURNING seller_user_id AS user_id, amount_minor`,
      [holdId, reason]
    );
    if (!res.rowCount) return null;
    await syncUserLeanBalance(client, res.rows[0].user_id);
    return { userId: res.rows[0].user_id, amountMinor: BigInt(res.rows[0].amount_minor || 0) };
  }

  const res = await client.query(
    `UPDATE lean_wallet_holds
     SET status = 'released', release_note = $2, released_by = $3, released_at = now(), updated_at = now()
     WHERE id = $1 AND status = 'active'
     RETURNING user_id, amount_minor`,
    [holdId, reason, releasedBy]
  );
  if (!res.rowCount) return null;
  await syncUserLeanBalance(client, res.rows[0].user_id);
  return { userId: res.rows[0].user_id, amountMinor: BigInt(res.rows[0].amount_minor || 0) };
}

/**
 * Get comprehensive seller available balances taking holding delays and active liens into account
 * @param {import('pg').Pool|import('pg').PoolClient} db
 * @param {string} userId
 */
async function getSellerAvailableBalances(db, userId) {
  await releaseExpiredLiens(db);
  const policy = await getWalletPolicySettings(db);

  // 1. Fetch wallet
  const walletRes = await db.query(
    "SELECT id, balance_minor, buyer_balance_minor, seller_balance_minor, lien_balance_minor, COALESCE(lean_balance_minor, lien_balance_minor, 0) AS lean_balance_minor FROM wallets WHERE user_id = $1 AND currency = 'INR'",
    [userId]
  );
  const wallet = walletRes.rows[0] || {};
  const totalBalanceMinor = BigInt(wallet.balance_minor || 0);
  const buyerBalanceMinor = policy.walletMode === 'single' ? totalBalanceMinor : BigInt(wallet.buyer_balance_minor || 0);
  const sellerBalanceMinor = policy.walletMode === 'single' ? totalBalanceMinor : BigInt(wallet.seller_balance_minor || 0);

  // 2. Fetch active dispute/penalty liens + extra Lean Wallet holds (P2A GST + Admin manual holds)
  let disputeLienMinor = 0n;
  let refundPenaltyMinor = 0n;
  let activeDisputeMinor = 0n;
  try {
    const lienRes = await db.query(
      `SELECT COALESCE(SUM(amount_minor), 0) AS total_lien,
              COALESCE(SUM(amount_minor) FILTER (WHERE lien_type = 'dispute'), 0) AS dispute_lien,
              COALESCE(SUM(amount_minor) FILTER (WHERE lien_type = 'refund_penalty'), 0) AS penalty_lien
       FROM seller_wallet_liens
       WHERE seller_user_id = $1 AND status = 'active'`,
      [userId]
    );
    disputeLienMinor = BigInt(lienRes.rows[0]?.total_lien || 0);
    activeDisputeMinor = BigInt(lienRes.rows[0]?.dispute_lien || 0);
    refundPenaltyMinor = BigInt(lienRes.rows[0]?.penalty_lien || 0);
  } catch (_) {
    disputeLienMinor = BigInt(wallet.lean_balance_minor ?? wallet.lien_balance_minor ?? 0);
  }

  let sellerGstHoldMinor = 0n;
  let buyerGstHoldMinor = 0n;
  let adminSellerHoldMinor = 0n;
  let adminBuyerHoldMinor = 0n;
  try {
    const holdsRes = await db.query(
      `SELECT COALESCE(SUM(amount_minor) FILTER (WHERE hold_type = 'p2a_seller_gst'), 0) AS seller_gst,
              COALESCE(SUM(amount_minor) FILTER (WHERE hold_type = 'p2a_buyer_gst'), 0) AS buyer_gst,
              COALESCE(SUM(amount_minor) FILTER (WHERE hold_type = 'admin_hold' AND wallet_scope = 'seller'), 0) AS admin_seller,
              COALESCE(SUM(amount_minor) FILTER (WHERE hold_type = 'admin_hold' AND wallet_scope IN ('buyer', 'general')), 0) AS admin_buyer
       FROM lean_wallet_holds
       WHERE user_id = $1 AND status = 'active'`,
      [userId]
    );
    sellerGstHoldMinor = BigInt(holdsRes.rows[0]?.seller_gst || 0);
    buyerGstHoldMinor = BigInt(holdsRes.rows[0]?.buyer_gst || 0);
    adminSellerHoldMinor = BigInt(holdsRes.rows[0]?.admin_seller || 0);
    adminBuyerHoldMinor = BigInt(holdsRes.rows[0]?.admin_buyer || 0);
  } catch (_) {}

  const extraTotalHoldMinor = sellerGstHoldMinor + buyerGstHoldMinor + adminSellerHoldMinor + adminBuyerHoldMinor;
  const walletStoredLienMinor = BigInt(wallet.lean_balance_minor ?? wallet.lien_balance_minor ?? 0);
  const computedTotalLeanMinor = disputeLienMinor + extraTotalHoldMinor;
  const activeLienMinor = computedTotalLeanMinor > 0n ? computedTotalLeanMinor : walletStoredLienMinor;
  const sellerLeanMinor = disputeLienMinor + sellerGstHoldMinor + adminSellerHoldMinor;
  const buyerLeanMinor = buyerGstHoldMinor + adminBuyerHoldMinor;

  // 3. Fetch recent sales within Redeem Hold duration
  let heldForRedeemMinor = 0n;
  if (policy.sellerSaleRedeemHoldMinutes > 0) {
    try {
      const holdRes = await db.query(
        `SELECT COALESCE(SUM(COALESCE(NULLIF(cost_minor, 0), GREATEST(0, amount_minor - COALESCE(seller_margin_minor, 0)))), 0) AS held_minor
         FROM recharge_orders
         WHERE seller_user_id = $1
           AND status = 'successful'
           AND created_at >= (now() - ($2 || ' minutes')::interval)`,
        [userId, policy.sellerSaleRedeemHoldMinutes]
      );
      heldForRedeemMinor = BigInt(holdRes.rows[0]?.held_minor || 0);
    } catch (_) {
      heldForRedeemMinor = 0n;
    }
  }

  // 4. Fetch recent sales within Exchange Hold duration
  let heldForExchangeMinor = 0n;
  if (policy.sellerSaleExchangeHoldMinutes > 0) {
    try {
      const holdRes = await db.query(
        `SELECT COALESCE(SUM(COALESCE(NULLIF(cost_minor, 0), GREATEST(0, amount_minor - COALESCE(seller_margin_minor, 0)))), 0) AS held_minor
         FROM recharge_orders
         WHERE seller_user_id = $1
           AND status = 'successful'
           AND created_at >= (now() - ($2 || ' minutes')::interval)`,
        [userId, policy.sellerSaleExchangeHoldMinutes]
      );
      heldForExchangeMinor = BigInt(holdRes.rows[0]?.held_minor || 0);
    } catch (_) {
      heldForExchangeMinor = 0n;
    }
  }

  // 5. Calculate Net Available Balances
  // In single wallet mode, ALL active liens (buyer + seller) restrict withdrawals & exchange
  const redeemLienMinor = policy.walletMode === 'separate' ? sellerLeanMinor : activeLienMinor;
  let availableForRedeemMinor = sellerBalanceMinor - redeemLienMinor - heldForRedeemMinor;
  if (availableForRedeemMinor < 0n) availableForRedeemMinor = 0n;

  let availableForExchangeMinor = sellerBalanceMinor - redeemLienMinor - heldForExchangeMinor;
  if (availableForExchangeMinor < 0n) availableForExchangeMinor = 0n;

  let usableBuyerMinor = buyerBalanceMinor - (policy.walletMode === 'separate' ? buyerLeanMinor : activeLienMinor);
  if (usableBuyerMinor < 0n) usableBuyerMinor = 0n;

  return {
    walletId: wallet.id,
    walletMode: policy.walletMode,
    totalBalanceMinor,
    buyerBalanceMinor,
    sellerBalanceMinor,
    activeLienMinor,
    leanBalanceMinor: activeLienMinor,
    sellerLeanMinor,
    buyerLeanMinor,
    usableBuyerMinor,
    breakdown: {
      disputeMinor: activeDisputeMinor,
      refundPenaltyMinor,
      sellerGstHoldMinor,
      buyerGstHoldMinor,
      adminHoldMinor: adminSellerHoldMinor + adminBuyerHoldMinor,
    },
    heldForRedeemMinor,
    heldForExchangeMinor,
    availableForRedeemMinor,
    availableForExchangeMinor,
    formatted: {
      totalBalance: formatRupees(totalBalanceMinor),
      buyerBalance: formatRupees(buyerBalanceMinor),
      sellerBalance: formatRupees(sellerBalanceMinor),
      activeLien: formatRupees(activeLienMinor),
      leanBalance: formatRupees(activeLienMinor),
      sellerLean: formatRupees(sellerLeanMinor),
      buyerLean: formatRupees(buyerLeanMinor),
      usableBuyer: formatRupees(usableBuyerMinor),
      heldForRedeem: formatRupees(heldForRedeemMinor),
      heldForExchange: formatRupees(heldForExchangeMinor),
      availableForRedeem: formatRupees(availableForRedeemMinor),
      availableForExchange: formatRupees(availableForExchangeMinor),
    },
    policy,
  };
}

/**
 * Hold dispute lien on seller's wallet when buyer files complaint
 * @param {import('pg').Pool|import('pg').PoolClient} client
 * @param {object} params
 */
async function holdDisputeLien(client, { orderId, sellerId, disputeId, rechargeAmountMinor }) {
  if (!sellerId) return null;
  const policy = await getWalletPolicySettings(client);
  const multiplier = Number(policy.disputeLienMultiplier || 1.0);
  const baseRechargeMinor = BigInt(rechargeAmountMinor || 0);
  if (baseRechargeMinor <= 0n) return null;

  const lienAmountMinor = BigInt(Math.round(Number(baseRechargeMinor) * multiplier));
  if (lienAmountMinor <= 0n) return null;

  // Ensure table exists
  await client.query(`
    CREATE TABLE IF NOT EXISTS seller_wallet_liens (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      seller_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      order_id UUID REFERENCES recharge_orders(id) ON DELETE SET NULL,
      dispute_id UUID,
      lien_type TEXT NOT NULL DEFAULT 'dispute' CHECK (lien_type IN ('dispute', 'refund_penalty')),
      amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
      multiplier NUMERIC(5,2) NOT NULL DEFAULT 1.00,
      base_recharge_minor BIGINT NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'released', 'deducted')),
      expires_at TIMESTAMPTZ,
      released_at TIMESTAMPTZ,
      release_reason TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    ALTER TABLE seller_wallet_liens ADD COLUMN IF NOT EXISTS base_recharge_minor BIGINT NOT NULL DEFAULT 0;
  `);

  const lienRes = await client.query(
    `INSERT INTO seller_wallet_liens (
       seller_user_id, order_id, dispute_id, lien_type, amount_minor,
       multiplier, base_recharge_minor, status
     ) VALUES ($1, $2, $3, 'dispute', $4, $5, $6, 'active')
     RETURNING id`,
    [sellerId, orderId, disputeId || null, lienAmountMinor, multiplier, baseRechargeMinor]
  );

  // Sync wallet lien / lean balance
  await syncUserLeanBalance(client, sellerId);

  return {
    lienId: lienRes.rows[0]?.id,
    lienAmountMinor,
    multiplier,
  };
}

/**
 * Release dispute lien when recharge is confirmed successful / dispute rejected
 * "agar dispute recharge success hai to poora paisa free ho jayega"
 * @param {import('pg').Pool|import('pg').PoolClient} client
 * @param {object} params
 */
async function releaseDisputeLien(dbOrClient, { orderId, reason }) {
  if (!dbOrClient || !orderId) return;
  const isPool = typeof dbOrClient.connect === 'function' && typeof dbOrClient.totalCount === 'number';
  const client = isPool ? await dbOrClient.connect() : dbOrClient;
  try {
    if (isPool) await client.query('BEGIN');
    const updatedRes = await client.query(
      `UPDATE seller_wallet_liens
       SET status = 'released',
           released_at = now(),
           release_reason = $1,
           updated_at = now()
       WHERE order_id = $2 AND status = 'active'
       RETURNING seller_user_id`,
      [reason || 'Dispute rejected / Recharge marked successful', orderId]
    );
    const affectedSellers = new Set((updatedRes.rows || []).map((r) => r.seller_user_id).filter(Boolean));
    for (const sellerId of affectedSellers) {
      await syncUserLeanBalance(client, sellerId);
    }
    if (isPool) await client.query('COMMIT');
  } catch (err) {
    if (isPool) await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    if (isPool) client.release();
  }
}

/**
 * Apply refund penalty lien when recharge dispute is refunded / accepted
 * "aur agar recharge refund hua to kitne guna paisa seller la lean hoga aur kitne din tak"
 * @param {import('pg').Pool|import('pg').PoolClient} client
 * @param {object} params
 */
async function applyDisputeRefundPenalty(client, { orderId, sellerId, rechargeAmountMinor, reason }) {
  if (!orderId && !sellerId) return;
  const policy = await getWalletPolicySettings(client);
  const refundMultiplier = Number(policy.disputeRefundLienMultiplier || 1.0);
  const refundDays = Number(policy.disputeRefundLienDays || 7);
  const baseRechargeMinor = BigInt(rechargeAmountMinor || 0);

  // 1. Release original pending dispute lien
  let prevLienMinor = 0n;
  if (orderId) {
    const prevLiensRes = await client.query(
      `SELECT id, seller_user_id, amount_minor
       FROM seller_wallet_liens
       WHERE order_id = $1 AND status = 'active' AND lien_type = 'dispute'
       FOR UPDATE`,
      [orderId]
    );
    for (const prev of prevLiensRes.rows) {
      prevLienMinor += BigInt(prev.amount_minor || 0);
      if (!sellerId) sellerId = prev.seller_user_id;
      await client.query(
        `UPDATE seller_wallet_liens
         SET status = 'deducted',
             released_at = now(),
             release_reason = $1,
             updated_at = now()
         WHERE id = $2`,
        [reason || 'Dispute refunded - closed', prev.id]
      );
    }
  }

  if (!sellerId) return;

  // 2. If refund penalty multiplier > 0 and days > 0, create penalty lien (using exact BigInt arithmetic)
  let penaltyLienMinor = 0n;
  const multiplierBps = BigInt(Math.round(refundMultiplier * 100));
  if (multiplierBps > 0n && refundDays > 0 && baseRechargeMinor > 0n) {
    penaltyLienMinor = (baseRechargeMinor * multiplierBps + 50n) / 100n;
    const expiresAt = new Date(Date.now() + refundDays * 24 * 60 * 60 * 1000);

    await client.query(
      `INSERT INTO seller_wallet_liens (
         seller_user_id, order_id, lien_type, amount_minor, multiplier,
         base_recharge_minor, status, expires_at, release_reason
       ) VALUES ($1, $2, 'refund_penalty', $3, $4, $5, 'active', $6, $7)`,
      [
        sellerId,
        orderId || null,
        penaltyLienMinor,
        refundMultiplier,
        baseRechargeMinor,
        expiresAt,
        `Refund penalty held for ${refundDays} days`,
      ]
    );
  }

  // 3. Adjust wallet lien & lean balance
  await syncUserLeanBalance(client, sellerId);

  return {
    penaltyLienMinor,
    multiplier: refundMultiplier,
    refundDays,
  };
}

/**
 * Get wallet balances for a user (backward compatible)
 * @param {import('pg').Pool|import('pg').PoolClient} db
 * @param {string} userId
 */
async function getUserWalletData(db, userId) {
  const data = await getSellerAvailableBalances(db, userId);
  return {
    mode: data.walletMode,
    walletId: data.walletId,
    balanceMinor: data.totalBalanceMinor,
    buyerBalanceMinor: data.buyerBalanceMinor,
    sellerBalanceMinor: data.sellerBalanceMinor,
    lienBalanceMinor: data.activeLienMinor,
    leanBalanceMinor: data.leanBalanceMinor,
    sellerLeanMinor: data.sellerLeanMinor,
    buyerLeanMinor: data.buyerLeanMinor,
    usableBuyerMinor: data.usableBuyerMinor,
    availableForRedeemMinor: data.availableForRedeemMinor,
    availableForExchangeMinor: data.availableForExchangeMinor,
  };
}

function clearPolicyCache(db) {
  if (db && typeof db === 'object') {
    policyCacheMap.delete(db);
  }
  fallbackPolicyCache = null;
}

module.exports = {
  getWalletMode,
  setWalletMode,
  getWalletPolicySettings,
  setWalletPolicySettings,
  releaseExpiredLiens,
  syncUserLeanBalance,
  getSellerAvailableBalances,
  holdDisputeLien,
  releaseDisputeLien,
  applyDisputeRefundPenalty,
  getUserWalletData,
  getIstMonthYear,
  getP2aMarginSettings,
  calculateCommissionReverseGst,
  holdP2aSellerRedeemGst,
  computeP2aRedeemGstPreview,
  estimateMaxP2aRedeemableMinor,
  releasePayoutP2aGstHold,
  holdP2aBuyerBillingGst,
  releaseOrderP2aBuyerGstHold,
  releaseMonthP2aGstHolds,
  createAdminLeanHold,
  releaseSingleLeanHold,
  formatRupees,
  clearPolicyCache,
};
