'use strict';

const { escapeHtml } = require('../lib/page-utils');
const { renderAdminNavigation } = require('../config/admin-panel-menu');
const { addPanelChrome } = require('../lib/panel-chrome');
const {
  hasAnyEmergencyLock,
  normalizeEmergencyLockConfig,
} = require('../lib/emergency-lock');

const COMMON_SERVICES = [
  'Mobile Recharge',
  'DTH',
  'Postpaid',
  'Electricity',
  'Gas',
  'Water',
  'Broadband',
  'Fastag',
];

module.exports = function createAdminEmergencyLockPage({
  db,
  emergencyLockService,
  sendJson,
}) {
  async function loadControlOptions() {
    const [usersRes, opsRes, apisRes] = await Promise.all([
      db.query(
        `SELECT id, username, name, business_name, status, api_token_hash, api_token_prefix, api_token_revoked_at
         FROM users
         WHERE role = 'user' AND deleted_at IS NULL
         ORDER BY username ASC
         LIMIT 500`,
      ).catch(() => ({ rows: [] })),
      db.query(
        `SELECT id, operator_name, operator_code, service_type, status
         FROM operator_definitions
         WHERE deleted_at IS NULL
         ORDER BY service_type ASC, operator_name ASC
         LIMIT 500`,
      ).catch(() => ({ rows: [] })),
      db.query(
        `SELECT s.id, s.name, s.short_name, s.services, s.is_active, s.is_admin_approved,
                u.username AS seller_username, u.name AS seller_name
         FROM seller_api_settings s
         LEFT JOIN users u ON u.id = s.user_id
         WHERE s.deleted_at IS NULL
         ORDER BY s.name ASC
         LIMIT 500`,
      ).catch(() => ({ rows: [] })),
    ]);

    const serviceSet = new Map();
    for (const s of COMMON_SERVICES) {
      serviceSet.set(s.toLowerCase(), s);
    }
    for (const op of opsRes.rows || []) {
      const st = String(op.service_type || '').trim();
      if (st && !serviceSet.has(st.toLowerCase())) {
        serviceSet.set(st.toLowerCase(), st);
      }
    }

    return {
      users: (usersRes.rows || []).map((u) => ({
        id: String(u.id),
        username: u.username || '',
        name: u.name || '',
        businessName: u.business_name || '',
        status: u.status || 'active',
        apiTokenHash: u.api_token_hash || '',
        apiTokenPrefix: u.api_token_prefix || '',
        apiTokenRevoked: Boolean(u.api_token_revoked_at),
      })),
      services: Array.from(serviceSet.entries()).map(([key, label]) => ({ key, label })),
      operators: (opsRes.rows || []).map((op) => ({
        id: String(op.id),
        name: op.operator_name || '',
        code: op.operator_code || '',
        serviceType: op.service_type || 'General',
        status: op.status || 'active',
      })),
      providerApis: (apisRes.rows || []).map((api) => ({
        id: String(api.id),
        name: api.name || api.short_name || 'Seller API',
        services: api.services || '',
        sellerUsername: api.seller_username || '',
        sellerName: api.seller_name || '',
        isActive: Boolean(api.is_active),
        isAdminApproved: Boolean(api.is_admin_approved),
      })),
    };
  }

  async function handleGetEmergencyLock(request, response) {
    const [config, options] = await Promise.all([
      emergencyLockService.getEmergencyLockSettings({ bypassCache: true }),
      loadControlOptions(),
    ]);
    return sendJson(response, 200, {
      ok: true,
      config,
      anyActive: hasAnyEmergencyLock(config),
      options,
    });
  }

  async function handleSaveEmergencyLock(request, response, admin, input) {
    const saved = await emergencyLockService.saveEmergencyLockSettings(input || {}, {
      adminUserId: admin?.id || null,
      adminUsername: admin?.username || admin?.email || 'admin',
    });
    return sendJson(response, 200, {
      ok: true,
      config: saved,
      anyActive: hasAnyEmergencyLock(saved),
      message: hasAnyEmergencyLock(saved)
        ? 'Emergency Lock settings updated & enforced immediately.'
        : 'All Emergency Locks cleared. System is now running normally.',
    });
  }

  async function sendAdminEmergencyLockPage(admin, response) {
    const [rawConfig, options] = await Promise.all([
      emergencyLockService.getEmergencyLockSettings({ bypassCache: true }),
      loadControlOptions(),
    ]);
    const config = normalizeEmergencyLockConfig(rawConfig);
    const anyLocked = hasAnyEmergencyLock(config);

    const userSet = new Set(config.disabledApiUserIds.map((x) => x.toLowerCase()));
    const serviceSet = new Set(config.disabledServices.map((x) => x.toLowerCase()));
    const opSet = new Set(config.disabledOperatorIds.map((x) => x.toLowerCase()));
    const opCodeSet = new Set((config.disabledOperatorCodes || []).map((x) => x.toLowerCase()));
    const providerSet = new Set(config.disabledProviderApiIds.map((x) => x.toLowerCase()));

    const userRowsHtml = options.users.map((u) => {
      const checked = userSet.has(u.id.toLowerCase()) || userSet.has(u.username.toLowerCase()) ? 'checked' : '';
      const maskedToken = (!u.apiTokenRevoked && u.apiTokenPrefix) ? u.apiTokenPrefix : (u.apiTokenRevoked ? 'Revoked' : 'No Token');
      const lockTarget = (!u.apiTokenRevoked && u.apiTokenHash) ? u.apiTokenHash : '';
      return `
        <tr class="filter-user-row" data-search="${escapeHtml(`${u.username} ${u.name} ${u.businessName} ${u.apiTokenPrefix}`.toLowerCase())}">
          <td class="text-center" style="width:42px;">
            <input type="checkbox" class="chk-lock-user" value="${escapeHtml(u.id)}" ${checked}>
          </td>
          <td>
            <strong>${escapeHtml(u.username)}</strong>
            <div class="small text-muted">${escapeHtml(u.name)}${u.businessName ? ' • ' + escapeHtml(u.businessName) : ''}</div>
          </td>
          <td class="small font-monospace">
            ${escapeHtml(maskedToken)}
            ${lockTarget ? `<button type="button" class="btn btn-xs btn-outline-danger ml-1 btn-add-key-lock" data-key="${escapeHtml(lockTarget)}" title="Add this API Key SHA-256 Hash to Key Lock"><i class="fa fa-key"></i> Lock Key</button>` : ''}
          </td>
          <td class="text-center">
            <span class="badge ${u.status === 'active' ? 'badge-success' : 'badge-secondary'}">${escapeHtml(u.status)}</span>
          </td>
        </tr>
      `;
    }).join('');

    const serviceCheckboxesHtml = options.services.map((s) => {
      const checked = serviceSet.has(s.key) ? 'checked' : '';
      return `
        <div class="col-md-3 col-sm-4 col-6 mb-2">
          <label class="service-chip d-flex align-items-center p-2 border rounded mb-0 ${checked ? 'border-danger bg-light' : ''}">
            <input type="checkbox" class="chk-lock-service mr-2" value="${escapeHtml(s.key)}" ${checked}>
            <span class="font-weight-bold small">${escapeHtml(s.label)}</span>
          </label>
        </div>
      `;
    }).join('');

    const operatorRowsHtml = options.operators.map((op) => {
      const checked = (opSet.has(op.id.toLowerCase()) || (op.code && opCodeSet.has(op.code.toLowerCase()))) ? 'checked' : '';
      return `
        <tr class="filter-op-row" data-search="${escapeHtml(`${op.name} ${op.code} ${op.serviceType}`.toLowerCase())}">
          <td class="text-center" style="width:42px;">
            <input type="checkbox" class="chk-lock-operator" value="${escapeHtml(op.id)}" data-code="${escapeHtml(op.code)}" ${checked}>
          </td>
          <td><strong>${escapeHtml(op.name)}</strong></td>
          <td class="font-monospace small">${escapeHtml(op.code)}</td>
          <td class="small">${escapeHtml(op.serviceType)}</td>
          <td class="text-center"><span class="badge ${op.status === 'active' ? 'badge-success' : 'badge-secondary'}">${escapeHtml(op.status)}</span></td>
        </tr>
      `;
    }).join('');

    const providerRowsHtml = options.providerApis.map((api) => {
      const checked = providerSet.has(api.id.toLowerCase()) ? 'checked' : '';
      return `
        <tr class="filter-provider-row" data-search="${escapeHtml(`${api.name} ${api.sellerUsername} ${api.sellerName} ${api.services}`.toLowerCase())}">
          <td class="text-center" style="width:42px;">
            <input type="checkbox" class="chk-lock-provider" value="${escapeHtml(api.id)}" ${checked}>
          </td>
          <td>
            <strong>${escapeHtml(api.name)}</strong>
            ${api.services ? `<div class="small text-muted">${escapeHtml(api.services)}</div>` : ''}
          </td>
          <td class="small">${escapeHtml(api.sellerUsername || '-')} <span class="text-muted">${api.sellerName ? `(${escapeHtml(api.sellerName)})` : ''}</span></td>
          <td class="text-center">
            <span class="badge ${api.isActive && api.isAdminApproved ? 'badge-success' : 'badge-warning text-dark'}">
              ${api.isActive && api.isAdminApproved ? 'Active & Approved' : 'Inactive / Pending'}
            </span>
          </td>
        </tr>
      `;
    }).join('');

    const html = `<!DOCTYPE html>
<html lang="en" dir="ltr">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Emergency Lock Controls - Exchange Admin</title>
  <link rel="stylesheet" href="/assets/plugins/bootstrap/css/bootstrap.css">
  <link rel="stylesheet" href="/assets/css/style.css">
  <link rel="stylesheet" href="/assets/css/dark.css">
  <link rel="stylesheet" href="/assets/css/skins.css">
  <link rel="stylesheet" href="/assets/css/icons.css">
  <style>
    body { background: #f1f5f9; }
    .lock-banner-active { background: linear-gradient(135deg, #991b1b, #dc2626); color: #fff; border-radius: 10px; }
    .lock-banner-normal { background: linear-gradient(135deg, #065f46, #10b981); color: #fff; border-radius: 10px; }
    .lock-switch-card { border-left: 4px solid #cbd5e1; transition: all .2s; }
    .lock-switch-card.is-locked { border-left-color: #dc2626; background: #fef2f2; }
    .scroll-table-box { max-height: 290px; overflow-y: auto; border: 1px solid #e2e8f0; border-radius: 6px; }
    .service-chip { cursor: pointer; transition: all .15s; }
    .service-chip:hover { background: #f8fafc; }
    .compact-switch { position: relative; display: inline-block; width: 46px; height: 24px; margin: 0; }
    .compact-switch input { opacity: 0; width: 0; height: 0; }
    .compact-slider { position: absolute; cursor: pointer; inset: 0; background: #cbd5e1; transition: .25s; border-radius: 24px; }
    .compact-slider:before { position: absolute; content: ""; height: 18px; width: 18px; left: 3px; bottom: 3px; background: #fff; transition: .25s; border-radius: 50%; }
    .compact-switch input:checked + .compact-slider { background: #dc2626; }
    .compact-switch input:checked + .compact-slider:before { transform: translateX(22px); }
  </style>
</head>
<body>
  <div class="page">
    <div class="page-main">
      ${renderAdminNavigation('/admin/settings/emergency-lock')}
      <main class="main-content">
        <div class="container-fluid px-3 py-3">

          <div id="emergencyStatusBanner" class="p-3 mb-3 d-flex justify-content-between align-items-center flex-wrap gap-2 shadow-sm ${anyLocked ? 'lock-banner-active' : 'lock-banner-normal'}">
            <div>
              <h4 class="mb-1 font-weight-bold text-white">
                <i class="fa fa-exclamation-triangle mr-2"></i>
                Emergency Lock Control Center
              </h4>
              <div id="emergencyStatusText" class="small" style="opacity:0.95;">
                ${anyLocked
                  ? 'EMERGENCY LOCK ACTIVE — Selected APIs, Services, Operators, Providers, or Wallet operations are currently blocked.'
                  : 'All Systems Operational — No Emergency Locks currently active.'}
              </div>
            </div>
            <div class="d-flex align-items-center gap-2">
              <button type="button" id="btnUnlockAll" class="btn btn-light btn-sm font-weight-bold mr-2">
                <i class="fa fa-unlock mr-1 text-success"></i> Unlock All (Reset)
              </button>
              <button type="button" id="btnSaveEmergencyLock" class="btn btn-warning btn-sm font-weight-bold text-dark shadow-sm">
                <i class="fa fa-shield mr-1"></i> Save &amp; Enforce Locks
              </button>
            </div>
          </div>

          <div id="lockSaveAlert" class="alert" style="display:none;"></div>

          <!-- Master & Wallet Kill Switches -->
          <div class="row mb-3">
            <div class="col-md-4 mb-2">
              <div class="card shadow-sm h-100 lock-switch-card ${config.allIncomingApiOff ? 'is-locked' : ''}" id="cardAllIncomingApiOff">
                <div class="card-body d-flex justify-content-between align-items-start">
                  <div class="pr-2">
                    <h6 class="font-weight-bold text-dark mb-1"><i class="fa fa-plug text-danger mr-1"></i> All Incoming API OFF</h6>
                    <p class="small text-muted mb-0">Immediately blocks ALL incoming Buyer API requests (Recharge, Status, Balance, Dispute, Operator, Lookup).</p>
                  </div>
                  <div class="text-center">
                    <label class="compact-switch">
                      <input type="checkbox" id="allIncomingApiOff" ${config.allIncomingApiOff ? 'checked' : ''}>
                      <span class="compact-slider"></span>
                    </label>
                    <div id="badgeAllIncomingApiOff" class="badge mt-1 ${config.allIncomingApiOff ? 'badge-danger' : 'badge-success'}">${config.allIncomingApiOff ? 'LOCKED (OFF)' : 'ACTIVE'}</div>
                  </div>
                </div>
              </div>
            </div>

            <div class="col-md-4 mb-2">
              <div class="card shadow-sm h-100 lock-switch-card ${config.walletDebitOff ? 'is-locked' : ''}" id="cardWalletDebitOff">
                <div class="card-body d-flex justify-content-between align-items-start">
                  <div class="pr-2">
                    <h6 class="font-weight-bold text-dark mb-1"><i class="fa fa-credit-card text-danger mr-1"></i> Wallet Debit OFF</h6>
                    <p class="small text-muted mb-0">Freezes all outgoing wallet debits (API Recharge debits, User Payout/Redeem debits, Wallet Exchange &amp; Manual debits).</p>
                  </div>
                  <div class="text-center">
                    <label class="compact-switch">
                      <input type="checkbox" id="walletDebitOff" ${config.walletDebitOff ? 'checked' : ''}>
                      <span class="compact-slider"></span>
                    </label>
                    <div id="badgeWalletDebitOff" class="badge mt-1 ${config.walletDebitOff ? 'badge-danger' : 'badge-success'}">${config.walletDebitOff ? 'LOCKED (OFF)' : 'ACTIVE'}</div>
                  </div>
                </div>
              </div>
            </div>

            <div class="col-md-4 mb-2">
              <div class="card shadow-sm h-100 lock-switch-card ${config.manualWalletAdjustmentOff ? 'is-locked' : ''}" id="cardManualWalletAdjustmentOff">
                <div class="card-body d-flex justify-content-between align-items-start">
                  <div class="pr-2">
                    <h6 class="font-weight-bold text-dark mb-1"><i class="fa fa-pencil-square-o text-danger mr-1"></i> Manual Wallet Adjustment OFF</h6>
                    <p class="small text-muted mb-0">Blocks Admin Manual Wallet Credit/Debit adjustments on List of Wallet Update.</p>
                  </div>
                  <div class="text-center">
                    <label class="compact-switch">
                      <input type="checkbox" id="manualWalletAdjustmentOff" ${config.manualWalletAdjustmentOff ? 'checked' : ''}>
                      <span class="compact-slider"></span>
                    </label>
                    <div id="badgeManualWalletAdjustmentOff" class="badge mt-1 ${config.manualWalletAdjustmentOff ? 'badge-danger' : 'badge-success'}">${config.manualWalletAdjustmentOff ? 'LOCKED (OFF)' : 'ACTIVE'}</div>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <!-- Reason Input -->
          <div class="card shadow-sm mb-3">
            <div class="card-body py-2">
              <div class="form-row align-items-center">
                <label for="emergencyReason" class="col-sm-3 col-form-label font-weight-bold small mb-0">
                  <i class="fa fa-commenting-o text-primary mr-1"></i> Lock Reason / API Notice (Optional)
                </label>
                <div class="col-sm-9">
                  <input type="text" id="emergencyReason" class="form-control form-control-sm" maxlength="300" placeholder="e.g. Scheduled bank/upstream maintenance — please retry shortly" value="${escapeHtml(config.reason)}">
                </div>
              </div>
            </div>
          </div>

          <!-- Granular Controls Row 1: Specific Service OFF + Specific API Key OFF -->
          <div class="row mb-3">
            <div class="col-lg-6 mb-3 mb-lg-0">
              <div class="card shadow-sm h-100">
                <div class="card-header bg-white py-2 d-flex justify-content-between align-items-center">
                  <h6 class="mb-0 font-weight-bold text-dark"><i class="fa fa-cubes text-danger mr-1"></i> Specific Service OFF (<span id="countLockedServices">${config.disabledServices.length}</span>)</h6>
                  <button type="button" class="btn btn-xs btn-outline-secondary" id="btnClearServices">Clear All</button>
                </div>
                <div class="card-body">
                  <div class="row">
                    ${serviceCheckboxesHtml}
                  </div>
                </div>
              </div>
            </div>

            <div class="col-lg-6">
              <div class="card shadow-sm h-100">
                <div class="card-header bg-white py-2 d-flex justify-content-between align-items-center">
                  <h6 class="mb-0 font-weight-bold text-dark"><i class="fa fa-key text-danger mr-1"></i> Specific API Key OFF (<span id="countLockedKeys">${config.disabledApiKeys.length}</span>)</h6>
                  <button type="button" class="btn btn-xs btn-outline-secondary" id="btnClearKeys">Clear All</button>
                </div>
                <div class="card-body">
                  <label class="small text-muted mb-1">Enter API Key SHA-256 hashes (or raw keys) to block (one per line or comma-separated):</label>
                  <textarea id="disabledApiKeysText" class="form-control font-monospace small" rows="4" placeholder="sha256_hash_or_tok_...">${escapeHtml(config.disabledApiKeys.join('\n'))}</textarea>
                </div>
              </div>
            </div>
          </div>

          <!-- Granular Controls Row 2: Specific API User OFF + Specific Operator OFF -->
          <div class="row mb-3">
            <div class="col-lg-6 mb-3 mb-lg-0">
              <div class="card shadow-sm h-100">
                <div class="card-header bg-white py-2 d-flex justify-content-between align-items-center">
                  <h6 class="mb-0 font-weight-bold text-dark"><i class="fa fa-user-times text-danger mr-1"></i> Specific API User OFF (<span id="countLockedUsers">${config.disabledApiUserIds.length}</span>)</h6>
                  <input type="search" id="searchLockUsers" class="form-control form-control-sm" style="max-width:200px;" placeholder="Search user...">
                </div>
                <div class="card-body p-2">
                  <div class="scroll-table-box">
                    <table class="table table-sm table-hover mb-0">
                      <thead class="thead-light">
                        <tr>
                          <th class="text-center">OFF</th>
                          <th>User</th>
                          <th>API Token</th>
                          <th class="text-center">Status</th>
                        </tr>
                      </thead>
                      <tbody>
                        ${userRowsHtml || '<tr><td colspan="4" class="text-center text-muted py-3">No API users found</td></tr>'}
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>
            </div>

            <div class="col-lg-6">
              <div class="card shadow-sm h-100">
                <div class="card-header bg-white py-2 d-flex justify-content-between align-items-center">
                  <h6 class="mb-0 font-weight-bold text-dark"><i class="fa fa-signal text-danger mr-1"></i> Specific Operator OFF (<span id="countLockedOperators">${config.disabledOperatorIds.length}</span>)</h6>
                  <input type="search" id="searchLockOperators" class="form-control form-control-sm" style="max-width:200px;" placeholder="Search operator...">
                </div>
                <div class="card-body p-2">
                  <div class="scroll-table-box">
                    <table class="table table-sm table-hover mb-0">
                      <thead class="thead-light">
                        <tr>
                          <th class="text-center">OFF</th>
                          <th>Operator</th>
                          <th>Code</th>
                          <th>Service</th>
                          <th class="text-center">Status</th>
                        </tr>
                      </thead>
                      <tbody>
                        ${operatorRowsHtml || '<tr><td colspan="5" class="text-center text-muted py-3">No operators found</td></tr>'}
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <!-- Granular Controls Row 3: Specific Provider API OFF -->
          <div class="row mb-4">
            <div class="col-12">
              <div class="card shadow-sm">
                <div class="card-header bg-white py-2 d-flex justify-content-between align-items-center">
                  <h6 class="mb-0 font-weight-bold text-dark"><i class="fa fa-server text-danger mr-1"></i> Specific Provider API OFF (<span id="countLockedProviders">${config.disabledProviderApiIds.length}</span>)</h6>
                  <input type="search" id="searchLockProviders" class="form-control form-control-sm" style="max-width:240px;" placeholder="Search provider API...">
                </div>
                <div class="card-body p-2">
                  <div class="scroll-table-box">
                    <table class="table table-sm table-hover mb-0">
                      <thead class="thead-light">
                        <tr>
                          <th class="text-center">OFF</th>
                          <th>Provider API Name</th>
                          <th>Seller Account</th>
                          <th class="text-center">Status</th>
                        </tr>
                      </thead>
                      <tbody>
                        ${providerRowsHtml || '<tr><td colspan="4" class="text-center text-muted py-3">No seller provider APIs found</td></tr>'}
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>
            </div>
          </div>

        </div>
      </main>
    </div>
  </div>

  <script src="/assets/js/jquery-3.5.1.min.js"></script>
  <script src="/assets/plugins/bootstrap/js/bootstrap.min.js"></script>
  <script src="/assets/plugins/horizontal-menu/horizontal.js"></script>
  <script src="/auth-client.js"></script>
  <script>
  (function() {
    function wireSearch(inputId, rowSelector) {
      const inp = document.getElementById(inputId);
      if (!inp) return;
      inp.addEventListener('input', () => {
        const q = inp.value.trim().toLowerCase();
        document.querySelectorAll(rowSelector).forEach((tr) => {
          const hay = tr.dataset.search || '';
          tr.style.display = (!q || hay.includes(q)) ? '' : 'none';
        });
      });
    }
    wireSearch('searchLockUsers', '.filter-user-row');
    wireSearch('searchLockOperators', '.filter-op-row');
    wireSearch('searchLockProviders', '.filter-provider-row');

    function syncSwitchCard(cbId, cardId, badgeId) {
      const cb = document.getElementById(cbId);
      const card = document.getElementById(cardId);
      const badge = document.getElementById(badgeId);
      if (!cb || !card || !badge) return;
      const update = () => {
        card.classList.toggle('is-locked', cb.checked);
        badge.className = 'badge mt-1 ' + (cb.checked ? 'badge-danger' : 'badge-success');
        badge.textContent = cb.checked ? 'LOCKED (OFF)' : 'ACTIVE';
      };
      cb.addEventListener('change', update);
    }
    syncSwitchCard('allIncomingApiOff', 'cardAllIncomingApiOff', 'badgeAllIncomingApiOff');
    syncSwitchCard('walletDebitOff', 'cardWalletDebitOff', 'badgeWalletDebitOff');
    syncSwitchCard('manualWalletAdjustmentOff', 'cardManualWalletAdjustmentOff', 'badgeManualWalletAdjustmentOff');

    function refreshCounts() {
      document.getElementById('countLockedUsers').textContent = document.querySelectorAll('.chk-lock-user:checked').length;
      document.getElementById('countLockedServices').textContent = document.querySelectorAll('.chk-lock-service:checked').length;
      document.getElementById('countLockedOperators').textContent = document.querySelectorAll('.chk-lock-operator:checked').length;
      document.getElementById('countLockedProviders').textContent = document.querySelectorAll('.chk-lock-provider:checked').length;
      const keys = (document.getElementById('disabledApiKeysText').value || '').split(/[\\r\\n,;]+/).map(s => s.trim()).filter(Boolean);
      document.getElementById('countLockedKeys').textContent = keys.length;
    }

    document.querySelectorAll('.chk-lock-user, .chk-lock-service, .chk-lock-operator, .chk-lock-provider').forEach((el) => {
      el.addEventListener('change', refreshCounts);
    });
    document.getElementById('disabledApiKeysText').addEventListener('input', refreshCounts);

    document.querySelectorAll('.btn-add-key-lock').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.dataset.key;
        if (!key) return;
        const area = document.getElementById('disabledApiKeysText');
        const list = area.value.split(/[\\r\\n,;]+/).map(s => s.trim()).filter(Boolean);
        if (!list.includes(key)) {
          list.push(key);
          area.value = list.join('\\n');
          refreshCounts();
        }
      });
    });

    document.getElementById('btnClearServices').addEventListener('click', () => {
      document.querySelectorAll('.chk-lock-service').forEach(cb => { cb.checked = false; });
      refreshCounts();
    });
    document.getElementById('btnClearKeys').addEventListener('click', () => {
      document.getElementById('disabledApiKeysText').value = '';
      refreshCounts();
    });

    async function savePayload(payload) {
      const alertBox = document.getElementById('lockSaveAlert');
      const btnSave = document.getElementById('btnSaveEmergencyLock');
      btnSave.disabled = true;
      btnSave.innerHTML = '<i class="fa fa-spinner fa-spin mr-1"></i> Saving...';
      try {
        const res = await fetch('/api/admin/settings/emergency-lock', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify(payload),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || data.message || 'Failed to save Emergency Lock settings.');
        alertBox.className = 'alert ' + (data.anyActive ? 'alert-danger font-weight-bold' : 'alert-success font-weight-bold');
        alertBox.textContent = '✓ ' + (data.message || 'Saved successfully');
        alertBox.style.display = 'block';
        const banner = document.getElementById('emergencyStatusBanner');
        const bannerTxt = document.getElementById('emergencyStatusText');
        banner.className = 'p-3 mb-3 d-flex justify-content-between align-items-center flex-wrap gap-2 shadow-sm ' + (data.anyActive ? 'lock-banner-active' : 'lock-banner-normal');
        bannerTxt.textContent = data.anyActive
          ? 'EMERGENCY LOCK ACTIVE — Selected APIs, Services, Operators, Providers, or Wallet operations are currently blocked.'
          : 'All Systems Operational — No Emergency Locks currently active.';
      } catch (err) {
        alertBox.className = 'alert alert-danger font-weight-bold';
        alertBox.textContent = '✗ ' + err.message;
        alertBox.style.display = 'block';
      } finally {
        btnSave.disabled = false;
        btnSave.innerHTML = '<i class="fa fa-shield mr-1"></i> Save &amp; Enforce Locks';
      }
    }

    document.getElementById('btnSaveEmergencyLock').addEventListener('click', () => {
      const payload = {
        allIncomingApiOff: document.getElementById('allIncomingApiOff').checked,
        walletDebitOff: document.getElementById('walletDebitOff').checked,
        manualWalletAdjustmentOff: document.getElementById('manualWalletAdjustmentOff').checked,
        disabledApiUserIds: Array.from(document.querySelectorAll('.chk-lock-user:checked')).map(cb => cb.value),
        disabledApiKeys: (document.getElementById('disabledApiKeysText').value || '').split(/[\\r\\n,;]+/).map(s => s.trim()).filter(Boolean),
        disabledServices: Array.from(document.querySelectorAll('.chk-lock-service:checked')).map(cb => cb.value),
        disabledOperatorIds: Array.from(document.querySelectorAll('.chk-lock-operator:checked')).map(cb => cb.value),
        disabledOperatorCodes: Array.from(document.querySelectorAll('.chk-lock-operator:checked')).map(cb => cb.dataset.code || '').filter(Boolean),
        disabledProviderApiIds: Array.from(document.querySelectorAll('.chk-lock-provider:checked')).map(cb => cb.value),
        reason: (document.getElementById('emergencyReason').value || '').trim(),
      };
      savePayload(payload);
    });

    document.getElementById('btnUnlockAll').addEventListener('click', () => {
      document.getElementById('allIncomingApiOff').checked = false;
      document.getElementById('walletDebitOff').checked = false;
      document.getElementById('manualWalletAdjustmentOff').checked = false;
      ['allIncomingApiOff', 'walletDebitOff', 'manualWalletAdjustmentOff'].forEach(id => {
        document.getElementById(id).dispatchEvent(new Event('change'));
      });
      document.querySelectorAll('.chk-lock-user, .chk-lock-service, .chk-lock-operator, .chk-lock-provider').forEach(cb => { cb.checked = false; });
      document.getElementById('disabledApiKeysText').value = '';
      document.getElementById('emergencyReason').value = '';
      refreshCounts();
      savePayload({
        allIncomingApiOff: false,
        walletDebitOff: false,
        manualWalletAdjustmentOff: false,
        disabledApiUserIds: [],
        disabledApiKeys: [],
        disabledServices: [],
        disabledOperatorIds: [],
        disabledProviderApiIds: [],
        reason: '',
      });
    });
  })();
  </script>
</body>
</html>`;

    response.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'referrer-policy': 'no-referrer',
      'content-security-policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none';",
    });
    response.end(await addPanelChrome(html, { role: 'admin', currentPath: '/admin/settings/emergency-lock' }));
  }

  return {
    sendAdminEmergencyLockPage,
    handleGetEmergencyLock,
    handleSaveEmergencyLock,
  };
};
