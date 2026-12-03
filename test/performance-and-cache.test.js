'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { URL } = require('node:url');

const {
  getWebsiteMediaAsset,
  getWebsiteLoginUiSettings,
  getWebsiteDashboardSettings,
  getPublicWebsiteSettingsRaw,
  invalidateWebsiteCache,
} = require('../lib/website-cache');
const createBuyerApiService = require('../lib/buyer-api-service');
const createFrontLandingPage = require('../pages/front-landing-page');
const createAdminDashboardPage = require('../pages/admin-dashboard');

test('website-cache caches media assets, computes ETags, isolates DB instances, and invalidates cleanly', async () => {
  let db1Queries = 0;
  const db1 = {
    async query() {
      db1Queries++;
      return {
        rowCount: 1,
        rows: [{
          data: Buffer.from('img-bytes-v1'),
          mime: 'image/jpeg',
          url: null,
          login_side_image_enabled: true,
          has_side_image: true,
          news_ticker: 'Fast Exchange',
          news_ticker_enabled: true,
        }],
      };
    },
  };

  let db2Queries = 0;
  const db2 = {
    async query() {
      db2Queries++;
      return {
        rowCount: 1,
        rows: [{
          data: Buffer.from('img-bytes-db2'),
          mime: 'image/png',
          url: null,
        }],
      };
    },
  };

  // Repeated media reads on db1 hit DB only once
  const a1 = await getWebsiteMediaAsset(db1, 'login_side_image');
  const a2 = await getWebsiteMediaAsset(db1, 'login_side_image');
  assert.equal(db1Queries, 1);
  assert.ok(a1.etag);
  assert.equal(a1.etag, a2.etag);
  assert.equal(a2.data.toString(), 'img-bytes-v1');

  // db2 stays completely isolated
  const b1 = await getWebsiteMediaAsset(db2, 'login_side_image');
  assert.equal(db2Queries, 1);
  assert.equal(b1.data.toString(), 'img-bytes-db2');

  // Login UI and Dashboard metadata also cache per DB
  await getWebsiteLoginUiSettings(db1);
  await getWebsiteLoginUiSettings(db1);
  assert.equal(db1Queries, 2);

  await getWebsiteDashboardSettings(db1);
  await getWebsiteDashboardSettings(db1);
  assert.equal(db1Queries, 3);

  // Explicit forceRefresh / newer timestamp refreshes immediately
  await getWebsiteMediaAsset(db1, 'login_side_image', { minTimestamp: Date.now() + 5000 });
  assert.equal(db1Queries, 4);

  // Invalidation clears cache for db1
  invalidateWebsiteCache(db1);
  await getWebsiteMediaAsset(db1, 'login_side_image');
  assert.equal(db1Queries, 5);
});

test('getWebsiteSettings caches public-only fields without exposing internal secrets or binary blobs', async () => {
  let executedSql = '';
  let queries = 0;
  const mockDb = {
    async query(sql) {
      queries++;
      executedSql = sql;
      return {
        rowCount: 1,
        rows: [{
          website_name: 'Fast Exchange',
          website_tagline: 'Instant API',
          support_phone: '+91 9999999999',
          support_whatsapp: '+91 9999999999',
          support_email: 'support@example.com',
          has_login_popup: true,
          login_popup_enabled: true,
          updated_at: new Date('2026-12-03T08:00:00Z'),
        }],
      };
    },
  };

  const { getWebsiteSettings } = createFrontLandingPage({ db: mockDb, sendJson: () => {} });
  const s1 = await getWebsiteSettings();
  const s2 = await getWebsiteSettings();

  assert.equal(queries, 1, 'Public website settings must be served from cache on second call');
  assert.equal(s1.websiteName, 'Fast Exchange');
  assert.equal(s2.websiteName, 'Fast Exchange');
  assert.equal(executedSql.includes('SELECT *'), false, 'Public settings query must not select *');
  assert.equal('wallet_mode' in s1, false);
  assert.equal('dispute_lien_multiplier' in s1, false);
});

test('Admin Dashboard uses <= 6 consolidated parallel queries while preserving exact metrics', async () => {
  let queryCount = 0;
  const mockDb = {
    async query(sql) {
      queryCount++;
      const s = String(sql);
      if (/pending_recharge_count/i.test(s)) {
        return {
          rowCount: 1,
          rows: [{
            pending_recharge_count: 2,
            pending_recharge_amount_minor: '50000',
            total_txns: 10,
            total_volume_minor: '100000',
            success_txns: 8,
            success_volume_minor: '80000',
            pending_txns: 2,
            pending_volume_minor: '20000',
            failed_txns: 0,
            failed_volume_minor: '0',
            purchase_cost_minor: '76800',
            purchase_margin_minor: '3200',
            active_buyers: 4,
          }],
        };
      }
      if (/all_pending_count/i.test(s)) {
        return {
          rowCount: 1,
          rows: [{
            all_pending_count: 1,
            all_pending_amount_minor: '10000',
            total_requests: 3,
            total_volume_minor: '30000',
            processed_count: 2,
            processed_volume_minor: '20000',
            pending_count: 1,
            pending_volume_minor: '10000',
            rejected_count: 0,
            rejected_volume_minor: '0',
          }],
        };
      }
      if (/fund_count/i.test(s)) {
        return {
          rowCount: 1,
          rows: [{
            fund_count: 1,
            fund_amount_minor: '25000',
            kyc_count: 3,
            bank_count: 2,
            seller_api_count: 1,
            seller_api_pending_count: 1,
            seller_api_in_progress_count: 0,
          }],
        };
      }
      return { rowCount: 0, rows: [] };
    },
  };

  const { sendAdminDashboardPage } = createAdminDashboardPage({
    db: mockDb,
    formatMinorUnits: (v) => (Number(v) / 100).toFixed(2),
    sendJson: () => {},
    httpError: (m) => new Error(m),
  });

  let html = '';
  await sendAdminDashboardPage({ role: 'admin', username: 'admin' }, {
    writeHead() {},
    end(body) { html = String(body || ''); },
  });

  assert.equal(queryCount, 6, 'Admin dashboard must execute only 6 consolidated queries instead of 11');
  assert.match(html, /800\.00/);
  assert.match(html, /500\.00/);
});

test('Buyer API service caches operator_definitions and margin_difference across repeated calls', async () => {
  let opQueries = 0;
  let marginDiffQueries = 0;

  const mockDb = {
    async query(sql) {
      if (sql.includes('SELECT u.id, u.username')) {
        return { rows: [{ id: 'buyer-1', username: 'b1', status: 'active', wallet_id: 'w1', balance_minor: '100000' }], rowCount: 1 };
      }
      if (sql.includes('FROM user_whitelisted_ips')) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes('FROM operator_definitions')) {
        opQueries++;
        return {
          rowCount: 1,
          rows: [{
            id: 'op-1',
            operator_name: 'Airtel',
            service_type: 'Mobile Recharge',
            operator_code: 'AT',
            minimum_amount_minor: '1000',
            maximum_amount_minor: '1000000',
            stop_amounts_minor: [],
            operator_number_length: 10,
          }],
        };
      }
      if (sql.includes("service_key = 'margin_difference'")) {
        marginDiffQueries++;
        return { rowCount: 1, rows: [{ is_enabled: true, config_ciphertext: Buffer.from('{}') }] };
      }
      if (sql.includes("service_key = 'general'")) {
        return { rowCount: 1, rows: [{ is_enabled: true, config_ciphertext: Buffer.from('{}') }] };
      }
      if (sql.includes('FROM buyer_margin_settings')) {
        return { rowCount: 0, rows: [] };
      }
      return { rows: [], rowCount: 0 };
    },
    async connect() {
      return {
        async query(sql) {
          if (sql.includes('FOR UPDATE') && sql.includes('FROM wallets')) {
            return { rowCount: 1, rows: [{ id: 'w1', balance_minor: '100000', buyer_balance_minor: '100000' }] };
          }
          if (sql.includes('UPDATE wallets')) {
            return { rowCount: 1, rows: [{ balance_minor: '100000', buyer_balance_minor: '100000' }] };
          }
          return { rowCount: 0, rows: [] };
        },
        release() {},
      };
    },
  };

  const service = createBuyerApiService({
    db: mockDb,
    formatMinorUnits: () => '0.00',
    encryptMobile: (m) => Buffer.from(m),
    decryptMobile: (b) => b.toString(),
    decryptSellerApiConfig: () => ({}),
    decryptServiceConfig: () => ({ marginDifferencePercent: '0.10', stopSameNumberAmountEnabled: false }),
    fetchOperatorLookup: async () => null,
    sendJson: () => {},
    httpError: (msg, status = 400) => Object.assign(new Error(msg), { statusCode: status }),
  });

  for (let i = 0; i < 5; i++) {
    const req = { method: 'GET', headers: {}, socket: { remoteAddress: '127.0.0.1' } };
    const url = new URL(`http://localhost/webservices/api/recharge?api_token=t1&number=9876543210&amount=100&operator=AT&ref_id=R_${i}`);
    await service.handleBuyerRecharge(req, {}, url);
  }

  assert.equal(opQueries, 1, 'operator_definitions should be cached across 5 calls');
  assert.equal(marginDiffQueries, 1, 'margin_difference should be cached across 5 calls');
});

test('User Wallet Exchange page renders cleanly in Separate Dual Wallet mode without ReferenceError', async () => {
  const createUserWalletExchangePage = require('../pages/user-wallet-exchange');
  const mockDb = {
    async query(sql) {
      if (sql.includes('FROM website_settings')) {
        return {
          rowCount: 1,
          rows: [{
            wallet_mode: 'separate',
            seller_sale_redeem_hold_minutes: 0,
            seller_sale_exchange_hold_minutes: 0,
            dispute_lien_multiplier: '1.00',
            dispute_refund_lien_multiplier: '1.00',
            dispute_refund_lien_days: 7,
          }],
        };
      }
      if (sql.includes('FROM wallets')) {
        return {
          rowCount: 1,
          rows: [{ balance_minor: '150000', buyer_balance_minor: '50000', seller_balance_minor: '100000' }],
        };
      }
      return { rowCount: 0, rows: [] };
    },
  };

  const { sendUserWalletExchangePage } = createUserWalletExchangePage({
    db: mockDb,
    formatMinorUnits: (v) => (Number(v) / 100).toFixed(2),
    sendJson: () => {},
    httpError: (m) => new Error(m),
  });

  let html = '';
  await sendUserWalletExchangePage({ id: 'u-1', username: 'user1', role: 'user' }, {
    writeHead() {},
    end(body) { html = String(body || ''); },
  });

  assert.match(html, /₹1000\.00/);
  assert.match(html, /₹500\.00/);
  assert.match(html, /max="1000\.00"/);
});
