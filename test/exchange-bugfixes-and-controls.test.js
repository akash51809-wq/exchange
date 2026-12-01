'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const createBuyerApiService = require('../lib/buyer-api-service');
const createUserSalesMarginPage = require('../pages/user-sales-margin');
const createUserBuyerMarginPage = require('../pages/user-buyer-margin');
const createAdminRechargeReportPage = require('../pages/admin-recharge-report');
const { getUserPanelMenu } = require('../config/user-panel-menu');

test('User Signup & Menu Fixes: /user/login links and Statement removed from User Report', () => {
  const registerHtml = fs.readFileSync(
    path.join(__dirname, '..', 'ADMIN UI', 'HTML', 'zendash', 'HTML-LTR', 'Horizontal-Light', 'register-2.html'),
    'utf8',
  );
  assert.ok(!registerHtml.includes('/admin/login'), 'Signup page HTML must NOT link to /admin/login');
  assert.ok(registerHtml.includes('/user/login'), 'Signup page HTML must link to /user/login');

  const indexSource = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
  assert.ok(indexSource.includes('const loginUrl = `${requestProto}://${requestHost}/user/login`;'), 'Signup notification loginUrl must point to /user/login');

  const menu = getUserPanelMenu('single');
  const accountMenu = menu.find((m) => m.label === 'Account');
  const reportMenu = menu.find((m) => m.label === 'User Report');
  assert.ok(accountMenu && accountMenu.items.some((i) => i.path === '/report/account-statement'), 'Account Statement remains under Account menu');
  assert.ok(reportMenu && !reportMenu.items.some((i) => i.path === '/report/account-statement'), 'Account Statement is removed from User Report menu');
});

test('Seller Margin & Buyer Margin: Save button lock & duplicate prevention', async () => {
  const existingRow = {
    id: 'm-existing',
    amount_type: 'fixed',
    amount_min_minor: '19900',
    amount_max_minor: '19900',
    is_roffer: 'all',
  };

  const mockSellerDb = {
    query: async (sql) => {
      if (sql.includes('FROM operator_definitions')) {
        return { rows: [{ id: '11111111-1111-4111-8111-111111111111', operator_name: 'Airtel', minimum_margin_percent: 0, maximum_margin_percent: 10 }], rowCount: 1 };
      }
      if (sql.includes('FROM seller_margin_settings') && sql.includes('amount_type, amount_min_minor')) {
        return { rows: [existingRow], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  };

  const sellerPage = createUserSalesMarginPage({
    db: mockSellerDb,
    formatMinorUnits: (v) => (Number(v || 0) / 100).toFixed(2),
    getSession: async () => ({ id: 'u1', role: 'user' }),
    readJson: async () => ({
      apiName: 'Goyal',
      operatorId: '11111111-1111-4111-8111-111111111111',
      circleName: 'Delhi',
      amountType: 'fixed',
      amountFixed: '199.00',
      limitType: 'daily',
      limit: '0',
      requiredMinRoffer: '0',
      commissionPercent: '2.5',
      isRoffer: 'all',
    }),
    checkSameOrigin: () => {},
    httpError: (m, c) => Object.assign(new Error(m), { statusCode: c }),
    sendJson: () => {},
    allowRate: () => true,
  });

  await assert.rejects(
    () => sellerPage.createSellerMargin({ headers: {} }, {}),
    (err) => err.statusCode === 409 && /Duplicate setting/i.test(err.message),
  );

  let sellerHtml = '';
  await sellerPage.sendUserSalesMarginPage({ id: 'u1' }, { writeHead: () => {}, end: (h) => { sellerHtml = h; } }, new URLSearchParams());
  assert.ok(sellerHtml.includes('if(isSaving||save.disabled)return;'), 'Seller margin UI locks save button during submission');

  const mockBuyerDb = {
    query: async (sql) => {
      if (sql.includes('FROM operator_definitions')) {
        return { rows: [{ id: '11111111-1111-4111-8111-111111111111', operator_name: 'Airtel' }], rowCount: 1 };
      }
      if (sql.includes('FROM buyer_margin_settings') && sql.includes('amount_type, amount_min_minor')) {
        return { rows: [{ id: 'bm-1', amount_type: 'all', amount_min_minor: null, amount_max_minor: null, is_roffer: 'all' }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  };

  const buyerPage = createUserBuyerMarginPage({
    db: mockBuyerDb,
    formatMinorUnits: (v) => (Number(v || 0) / 100).toFixed(2),
    getSession: async () => ({ id: 'u1', role: 'user' }),
    readJson: async () => ({
      operatorId: '11111111-1111-4111-8111-111111111111',
      circleName: 'All',
      amountType: 'all',
      limitType: 'daily',
      limit: '0',
      requiredMinRoffer: '0',
      commissionPercent: '2.0',
      isRoffer: 'all',
    }),
    checkSameOrigin: () => {},
    httpError: (m, c) => Object.assign(new Error(m), { statusCode: c }),
    sendJson: () => {},
    allowRate: () => true,
  });

  await assert.rejects(
    () => buyerPage.createBuyerMargin({ headers: {} }, {}),
    (err) => err.statusCode === 409 && /Duplicate setting/i.test(err.message),
  );

  let buyerHtml = '';
  await buyerPage.sendUserBuyerMarginPage({ id: 'u1' }, { writeHead: () => {}, end: (h) => { buyerHtml = h; } }, new URLSearchParams());
  assert.ok(buyerHtml.includes('if(isSaving||save.disabled)return;'), 'Buyer margin UI locks save button during submission');
});

test('Timeout 60s & Status Check Fallback: unconfirmed / timed-out recharges remain PENDING (never FAILURE)', async () => {
  const helperSrc = fs.readFileSync(path.join(__dirname, '..', 'lib', 'stock-api-helper.js'), 'utf8');
  assert.ok(helperSrc.includes('AbortSignal.timeout(Number(config.timeoutMs || 60000))'), 'Default stock API timeout is 60000ms (60 seconds)');

  const origFetch = globalThis.fetch;
  try {
    // 1. Recharge times out with no statusCheck configured -> PENDING
    globalThis.fetch = async () => {
      throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
    };

    const svcNoStatusCheck = createBuyerApiService({
      decryptSellerApiConfig: () => ({
        recharge: { url: 'https://93.184.216.34/recharge?num=[NUMBER]&amt=[AMT]&ref=[TXNID]' },
      }),
    });

    const res1 = await svcNoStatusCheck.forwardRechargeToSeller({
      sellerApiRow: { id: 'api1', name: 'TestSeller', config_ciphertext: Buffer.from('x') },
      rechargeData: { number: '9876543210', amount: '10.00', operatorCode: 'AT', txnid: 'TXN1' },
    });
    assert.strictEqual(res1.ok, true);
    assert.strictEqual(res1.status, 'PENDING');

    // 2. Recharge times out and statusCheck returns ambiguous/unknown status -> PENDING
    let callNum = 0;
    globalThis.fetch = async () => {
      callNum++;
      if (callNum === 1) {
        throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ status: 'UNKNOWN_STATE', message: 'Check later' }),
      };
    };

    const svcWithAmbiguousStatus = createBuyerApiService({
      decryptSellerApiConfig: () => ({
        recharge: { url: 'https://93.184.216.34/recharge?num=[NUMBER]' },
        statusCheck: { url: 'https://93.184.216.34/status?ref=[TXNID]', statusKey: 'status' },
      }),
    });

    const res2 = await svcWithAmbiguousStatus.forwardRechargeToSeller({
      sellerApiRow: { id: 'api1', name: 'TestSeller', config_ciphertext: Buffer.from('x') },
      rechargeData: { number: '9876543210', amount: '10.00', operatorCode: 'AT', txnid: 'TXN2' },
    });
    assert.strictEqual(res2.ok, true);
    assert.strictEqual(res2.status, 'PENDING');

    // 3. Recharge times out and statusCheck confirms clear FAILURE -> FAILURE
    callNum = 0;
    globalThis.fetch = async () => {
      callNum++;
      if (callNum === 1) {
        throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ status: 'FAILED', message: 'Invalid number' }),
      };
    };

    const res3 = await svcWithAmbiguousStatus.forwardRechargeToSeller({
      sellerApiRow: { id: 'api1', name: 'TestSeller', config_ciphertext: Buffer.from('x') },
      rechargeData: { number: '9876543210', amount: '10.00', operatorCode: 'AT', txnid: 'TXN3' },
    });
    assert.strictEqual(res3.ok, false);
    assert.strictEqual(res3.status, 'FAILURE');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('Admin Recharge Report: Valid JS script syntax and handleMarkSuccess settles pending transaction', async () => {
  const walletCredits = [];
  let updatedOrderParams = null;

  const mockClient = {
    query: async (sql, params) => {
      if (sql.includes('FROM website_settings')) return { rows: [{ wallet_mode: 'single' }], rowCount: 1 };
      if (sql.includes('FROM recharge_orders') && sql.includes('FOR UPDATE')) {
        return {
          rowCount: 1,
          rows: [{
            id: 'ord-pending-1',
            user_id: 'buyer-1',
            seller_user_id: 'seller-1',
            seller_api_id: 'sapi-1',
            amount_minor: '10000',
            cost_minor: '9800',
            margin_minor: '200',
            seller_margin_minor: '300',
            mobile_number: '9876543210',
            status: 'pending',
            idempotency_key: 'ref-p1',
            provider_reference: '',
            response_payload: {},
          }],
        };
      }
      if (sql.includes('FROM wallet_entries')) return { rows: [], rowCount: 0 };
      if (sql.includes('SELECT id, balance_minor') && sql.includes('FOR UPDATE')) {
        return { rows: [{ id: 'w-1', balance_minor: 50000n }], rowCount: 1 };
      }
      if (sql.includes('UPDATE wallets SET balance_minor = balance_minor +')) {
        walletCredits.push({ walletId: params[1], amount: params[0] });
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('UPDATE recharge_orders')) {
        updatedOrderParams = params;
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    },
    release: () => {},
  };

  const mockDb = {
    connect: async () => mockClient,
    query: async () => ({
      rowCount: 1,
      rows: [{
        id: 'ord-pending-1',
        user_id: 'buyer-1',
        seller_user_id: 'seller-1',
        mobile_number: '9876543210',
        operator_name: 'Airtel',
        operator_code: 'AT',
        circle_name: 'Delhi',
        amount_minor: '10000',
        margin_minor: '200',
        seller_margin_minor: '300',
        status: 'pending',
        idempotency_key: 'ref-p1',
        provider_reference: '',
        created_at: new Date(),
        updated_at: new Date(),
      }],
    }),
  };

  let respCode = null;
  let respBody = null;
  const page = createAdminRechargeReportPage({
    db: mockDb,
    formatMinorUnits: (m) => (Number(m) / 100).toFixed(2),
    decryptMobile: (c, p) => p || '9876543210',
    sendJson: (_res, code, data) => {
      respCode = code;
      respBody = data;
    },
    httpError: (msg, code) => Object.assign(new Error(msg), { statusCode: code }),
  });

  // Verify HTML renders with valid inline JS and includes Mark Success button for pending row
  let html = '';
  await page.sendAdminRechargeReportPage({ id: 'adm-1', role: 'admin' }, { writeHead: () => {}, end: (h) => { html = h; } }, new URLSearchParams());
  assert.ok(html.includes('btn-action-success'), 'Pending rows render Mark Success button');
  const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]).filter((s) => s.trim());
  for (const script of scripts) {
    assert.doesNotThrow(() => new Function(script), 'Admin recharge report inline script must be valid JS');
  }

  // Verify handleMarkSuccess credits buyer margin (200n) and seller net (9700n) and updates status
  await page.handleMarkSuccess({}, {}, { orderId: 'ord-pending-1', opeId: 'OP998877', reason: 'Confirmed' }, { id: 'adm-1' });
  assert.strictEqual(respCode, 200);
  assert.strictEqual(respBody.ok, true);
  assert.strictEqual(walletCredits.length, 2);
  assert.strictEqual(walletCredits[0].amount, 200n);
  assert.strictEqual(walletCredits[1].amount, 9700n);
  assert.strictEqual(updatedOrderParams[0], 'OP998877');
  assert.strictEqual(updatedOrderParams[2], 'ord-pending-1');
});
