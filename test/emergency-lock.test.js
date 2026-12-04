'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { ADMIN_PANEL_MENU } = require('../config/admin-panel-menu');
const {
  createEmergencyLockService,
  normalizeEmergencyLockConfig,
  hasAnyEmergencyLock,
} = require('../lib/emergency-lock');
const createAdminEmergencyLockPage = require('../pages/admin-emergency-lock');
const createBuyerApiService = require('../lib/buyer-api-service');
const createUserWalletExchangePage = require('../pages/user-wallet-exchange');

describe('Admin Emergency Lock Control Center Tests', () => {
  it('Admin Settings menu includes Emergency Lock option', () => {
    const settingsGroup = ADMIN_PANEL_MENU.find((m) => m.label === 'Settings');
    assert.ok(settingsGroup, 'Settings menu group must exist');
    const lockItem = settingsGroup.items.find((i) => i.path === '/admin/settings/emergency-lock');
    assert.ok(lockItem, 'Emergency Lock menu item must exist under Settings');
    assert.strictEqual(lockItem.label, 'Emergency Lock');
  });

  it('Emergency Lock page renders all 8 controls and save/get persists encrypted config', async () => {
    let storedCipher = null;
    let auditInserted = false;

    const mockDb = {
      query: async (sql, params) => {
        if (sql.includes('FROM users')) {
          return { rows: [{ id: 'u-1', username: 'buyer_one', name: 'Buyer One', business_name: 'Biz', status: 'active', api_token: 'tok_secret_1' }], rowCount: 1 };
        }
        if (sql.includes('FROM operator_definitions')) {
          return { rows: [{ id: 'op-at', operator_name: 'Airtel', operator_code: 'AT', service_type: 'Mobile Recharge', status: 'active' }], rowCount: 1 };
        }
        if (sql.includes('FROM seller_api_settings')) {
          return { rows: [{ id: 'sapi-1', name: 'Upstream One', services: 'Mobile', is_active: true, is_admin_approved: true, seller_username: 'seller1', seller_name: 'Seller 1' }], rowCount: 1 };
        }
        if (sql.includes('INSERT INTO admin_service_settings')) {
          storedCipher = params[2];
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes('INSERT INTO admin_audit_logs')) {
          auditInserted = true;
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes('FROM admin_service_settings')) {
          return storedCipher ? { rows: [{ is_enabled: true, config_ciphertext: storedCipher, updated_at: new Date() }], rowCount: 1 } : { rows: [], rowCount: 0 };
        }
        return { rows: [], rowCount: 0 };
      },
    };

    const lockSvc = createEmergencyLockService({
      db: mockDb,
      encryptServiceConfig: (cfg) => Buffer.from(JSON.stringify(cfg), 'utf8'),
      decryptServiceConfig: (buf) => JSON.parse(Buffer.from(buf).toString('utf8')),
    });

    const jsonResponses = [];
    const page = createAdminEmergencyLockPage({
      db: mockDb,
      emergencyLockService: lockSvc,
      sendJson: (_r, code, body) => jsonResponses.push({ code, body }),
    });

    let renderedHtml = '';
    await page.sendAdminEmergencyLockPage(
      { id: 'admin-1', role: 'admin', username: 'admin' },
      { writeHead: () => {}, end: (h) => { renderedHtml = String(h); } },
    );

    // Verify all 8 control sections appear in rendered UI
    for (const marker of [
      'id="allIncomingApiOff"',
      'id="walletDebitOff"',
      'id="manualWalletAdjustmentOff"',
      'chk-lock-user',
      'id="disabledApiKeysText"',
      'chk-lock-service',
      'chk-lock-operator',
      'chk-lock-provider',
    ]) {
      assert.ok(renderedHtml.includes(marker), `Rendered page must contain ${marker}`);
    }

    await page.handleSaveEmergencyLock({}, {}, { id: 'admin-1', username: 'admin' }, {
      allIncomingApiOff: true,
      disabledApiUserIds: ['u-1'],
      disabledApiKeys: ['tok_secret_1'],
      disabledServices: ['Mobile Recharge'],
      disabledOperatorIds: ['op-at'],
      disabledProviderApiIds: ['sapi-1'],
      walletDebitOff: true,
      manualWalletAdjustmentOff: true,
      reason: 'Maintenance freeze',
    });

    assert.strictEqual(jsonResponses[0].code, 200);
    assert.strictEqual(jsonResponses[0].body.anyActive, true);
    assert.strictEqual(auditInserted, true);

    const loaded = await lockSvc.getEmergencyLockSettings({ bypassCache: true });
    assert.strictEqual(loaded.allIncomingApiOff, true);
    assert.deepStrictEqual(loaded.disabledApiUserIds, ['u-1']);
    assert.deepStrictEqual(loaded.disabledApiKeys, ['tok_secret_1']);
    assert.deepStrictEqual(loaded.disabledServices, ['mobile recharge']);
    assert.deepStrictEqual(loaded.disabledOperatorIds, ['op-at']);
    assert.deepStrictEqual(loaded.disabledProviderApiIds, ['sapi-1']);
    assert.strictEqual(loaded.walletDebitOff, true);
    assert.strictEqual(loaded.manualWalletAdjustmentOff, true);
    assert.strictEqual(hasAnyEmergencyLock(normalizeEmergencyLockConfig({})), false);
  });

  function buildBuyerHarness({ lockState, onForward }) {
    const responses = [];
    const debitQueries = [];
    const mockClient = {
      query: async (sql) => {
        debitQueries.push(sql);
        if (sql.includes('INSERT INTO recharge_orders')) return { rows: [{ id: 'ord-el-1', created_at: new Date() }], rowCount: 1 };
        return { rows: [{ id: 'w-1', balance_minor: 100000n, buyer_balance_minor: 100000n, seller_balance_minor: 0n }], rowCount: 1 };
      },
      release: () => {},
    };
    const mockDb = {
      connect: async () => mockClient,
      query: async (sql, params) => {
        if (sql.includes('SELECT u.id, u.username')) {
          const tok = params[0];
          const uname = tok === 'tok_locked_user' ? 'locked_buyer' : 'ok_buyer';
          const uid = tok === 'tok_locked_user' ? 'user-locked-1' : 'user-ok-1';
          return { rows: [{ id: uid, username: uname, status: 'active', api_token: tok }], rowCount: 1 };
        }
        if (sql.includes('FROM operator_definitions')) {
          const code = String(params[0] || '').toUpperCase();
          if (code === 'DTH_CODE') {
            return { rows: [{ id: 'op-dth', operator_name: 'Tata Play', operator_code: 'DTH_CODE', service_type: 'DTH', minimum_amount_minor: 1000n, maximum_amount_minor: 1000000n, stop_amounts_minor: [], operator_number_length: 10 }], rowCount: 1 };
          }
          return { rows: [{ id: 'op-mob', operator_name: 'Airtel', operator_code: 'AT', service_type: 'Mobile Recharge', minimum_amount_minor: 1000n, maximum_amount_minor: 1000000n, stop_amounts_minor: [], operator_number_length: 10 }], rowCount: 1 };
        }
        if (sql.includes('FROM wallets')) return { rows: [{ id: 'w-1', balance_minor: 100000n, buyer_balance_minor: 100000n, seller_balance_minor: 0n }], rowCount: 1 };
        if (sql.includes('FROM buyer_margin_settings')) return { rows: [{ id: 'bm-1', commission_percent: '1.00', with_gst: false }], rowCount: 1 };
        if (sql.includes('FROM seller_margin_settings')) {
          return {
            rows: [
              { seller_margin_id: 'sm-1', user_id: 'seller-locked', commission_percent: '3.00', seller_api_id: 'sapi-locked', seller_api_name: 'Locked Provider', config_ciphertext: Buffer.from('a'), api_active: true },
              { seller_margin_id: 'sm-2', user_id: 'seller-open', commission_percent: '2.00', seller_api_id: 'sapi-open', seller_api_name: 'Open Provider', config_ciphertext: Buffer.from('b'), api_active: true },
            ],
            rowCount: 2,
          };
        }
        if (sql.includes('INSERT INTO recharge_orders')) return { rows: [{ id: 'ord-el-1', created_at: new Date() }], rowCount: 1 };
        return { rows: [], rowCount: 0 };
      },
    };

    const service = createBuyerApiService({
      db: mockDb,
      formatMinorUnits: () => '0.00',
      encryptMobile: (m) => Buffer.from(m),
      decryptMobile: (b) => String(b),
      decryptSellerApiConfig: () => ({ recharge: { url: 'https://8.8.8.8/r' } }),
      decryptServiceConfig: () => ({ stopSameNumberAmountEnabled: false }),
      fetchOperatorLookup: async () => null,
      getEmergencyLockSettings: async () => normalizeEmergencyLockConfig(lockState()),
      sendJson: (_r, code, body) => responses.push({ code, body }),
      httpError: (msg, code = 400) => Object.assign(new Error(msg), { statusCode: code }),
      forwardRechargeToSeller: onForward || (async () => ({ ok: true, status: 'SUCCESS', operatorTxnId: 'OP1' })),
    });

    return { service, responses, debitQueries };
  }

  it('Enforces All Incoming API OFF, Specific User OFF, and Specific API Key OFF across endpoints', async () => {
    let currentLock = { allIncomingApiOff: true, reason: 'Global freeze' };
    const h = buildBuyerHarness({ lockState: () => currentLock });

    // 1. All Incoming API OFF
    await h.service.handleBuyerRecharge(
      { method: 'GET', headers: {}, socket: { remoteAddress: '127.0.0.1' } },
      {},
      new URL('http://localhost/webservices/api/recharge?api_token=tok_ok&number=9876543210&amount=100&operator=AT&ref_id=R_EL_1'),
    );
    await h.service.handleBuyerBalance(
      { method: 'GET', headers: {}, socket: { remoteAddress: '127.0.0.1' } },
      {},
      new URL('http://localhost/webservices/api/balance?api_token=tok_ok'),
    );
    assert.strictEqual(h.responses[0].code, 503);
    assert.strictEqual(h.responses[0].body.errorcode, 'ERR_EMERGENCY_LOCK');
    assert.strictEqual(h.responses[1].code, 503);
    assert.strictEqual(h.responses[1].body.errorcode, 'ERR_EMERGENCY_LOCK');

    // 2. Specific API Key OFF
    currentLock = { disabledApiKeys: ['tok_bad_key'] };
    await h.service.handleBuyerRecharge(
      { method: 'GET', headers: {}, socket: { remoteAddress: '127.0.0.1' } },
      {},
      new URL('http://localhost/webservices/api/recharge?api_token=tok_bad_key&number=9876543210&amount=100&operator=AT&ref_id=R_EL_2'),
    );
    assert.strictEqual(h.responses[2].code, 403);
    assert.strictEqual(h.responses[2].body.errorcode, 'ERR_API_KEY_LOCKED');

    // 3. Specific API User OFF
    currentLock = { disabledApiUserIds: ['user-locked-1'] };
    await h.service.handleBuyerStatus(
      { method: 'GET', headers: {}, socket: { remoteAddress: '127.0.0.1' } },
      {},
      new URL('http://localhost/webservices/api/status?api_token=tok_locked_user&ref_id=ANY'),
    );
    assert.strictEqual(h.responses[3].code, 403);
    assert.strictEqual(h.responses[3].body.errorcode, 'ERR_API_USER_LOCKED');
  });

  it('Enforces Specific Service OFF, Specific Operator OFF, Wallet Debit OFF, and Specific Provider API OFF', async () => {
    let currentLock = { disabledServices: ['DTH'] };
    const hitProviders = [];
    const h = buildBuyerHarness({
      lockState: () => currentLock,
      onForward: async ({ sellerApiRow }) => {
        hitProviders.push(sellerApiRow.seller_api_id);
        return { ok: true, status: 'SUCCESS', operatorTxnId: 'OP_OK' };
      },
    });

    // 4. Specific Service OFF (DTH blocked, wallet untouched)
    await h.service.handleBuyerRecharge(
      { method: 'GET', headers: {}, socket: { remoteAddress: '127.0.0.1' } },
      {},
      new URL('http://localhost/webservices/api/recharge?api_token=tok_ok&number=9876543210&amount=200&operator=DTH_CODE&ref_id=R_SRV_1'),
    );
    assert.strictEqual(h.responses[0].code, 503);
    assert.strictEqual(h.responses[0].body.errorcode, 'ERR_SERVICE_LOCKED');
    assert.strictEqual(h.debitQueries.length, 0);

    // 5. Specific Operator OFF (op-mob blocked, wallet untouched)
    currentLock = { disabledOperatorIds: ['op-mob'] };
    await h.service.handleBuyerRecharge(
      { method: 'GET', headers: {}, socket: { remoteAddress: '127.0.0.1' } },
      {},
      new URL('http://localhost/webservices/api/recharge?api_token=tok_ok&number=9876543210&amount=100&operator=AT&ref_id=R_OP_1'),
    );
    assert.strictEqual(h.responses[1].code, 503);
    assert.strictEqual(h.responses[1].body.errorcode, 'ERR_OPERATOR_LOCKED');
    assert.strictEqual(h.debitQueries.length, 0);

    // 6. Wallet Debit OFF
    currentLock = { walletDebitOff: true };
    await h.service.handleBuyerRecharge(
      { method: 'GET', headers: {}, socket: { remoteAddress: '127.0.0.1' } },
      {},
      new URL('http://localhost/webservices/api/recharge?api_token=tok_ok&number=9876543210&amount=100&operator=AT&ref_id=R_WD_1'),
    );
    assert.strictEqual(h.responses[2].code, 503);
    assert.strictEqual(h.responses[2].body.errorcode, 'ERR_WALLET_DEBIT_LOCKED');
    assert.strictEqual(h.debitQueries.length, 0);

    // 7. Specific Provider API OFF skips locked provider sapi-locked and routes to sapi-open
    currentLock = { disabledProviderApiIds: ['sapi-locked'] };
    await h.service.handleBuyerRecharge(
      { method: 'GET', headers: {}, socket: { remoteAddress: '127.0.0.1' } },
      {},
      new URL('http://localhost/webservices/api/recharge?api_token=tok_ok&number=9876543210&amount=100&operator=AT&ref_id=R_PROV_1'),
    );
    assert.deepStrictEqual(hitProviders, ['sapi-open']);
    assert.strictEqual(h.responses[3].code, 200);
    assert.strictEqual(h.responses[3].body.status, 'SUCCESS');
  });

  it('Enforces Wallet Debit OFF on Wallet Exchange and Manual Wallet Adjustment OFF in index.js', async () => {
    const exPage = createUserWalletExchangePage({
      db: { query: async () => ({ rows: [], rowCount: 0 }) },
      formatMinorUnits: () => '0.00',
      sendJson: () => {},
      httpError: (msg, code = 400) => Object.assign(new Error(msg), { statusCode: code }),
      getEmergencyLockSettings: async () => ({ walletDebitOff: true, reason: 'Debit paused' }),
    });

    async function* bodyStream() {
      yield JSON.stringify({ amount: 50, fromWallet: 'seller', toWallet: 'buyer' });
    }
    await assert.rejects(
      () => exPage.handleUserWalletExchange(bodyStream(), {}, { id: 'u-1', role: 'user' }),
      (err) => err.statusCode === 503 && /Debit paused/i.test(err.message),
    );

    const indexSource = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
    assert.ok(indexSource.includes("url.pathname === '/admin/settings/emergency-lock'"), 'Admin Emergency Lock route must be wired');
    assert.ok(indexSource.includes('emergencyLock.manualWalletAdjustmentOff'), 'Manual wallet adjustment must enforce manualWalletAdjustmentOff');
    assert.ok(indexSource.includes('emergencyLock.walletDebitOff'), 'Payout request and manual debit must enforce walletDebitOff');
  });
});
