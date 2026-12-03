'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { URL } = require('node:url');

const {
  getWebsiteMediaAsset,
  getWebsiteLoginUiSettings,
  getWebsiteDashboardSettings,
  invalidateWebsiteCache,
} = require('../lib/website-cache');
const createBuyerApiService = require('../lib/buyer-api-service');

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

  // Invalidation clears cache for db1
  invalidateWebsiteCache(db1);
  await getWebsiteMediaAsset(db1, 'login_side_image');
  assert.equal(db1Queries, 4);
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
