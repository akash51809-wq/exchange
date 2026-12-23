'use strict';

const { escapeHtml } = require('../lib/page-utils');
const { renderUserNavigation } = require('../config/user-panel-menu');
const { addPanelChrome } = require('../lib/panel-chrome');
const { getWalletMode } = require('../lib/wallet-helper');

module.exports = function createUserSettingPage({ db, readJson, checkSameOrigin, sendJson, httpError, invalidateUserSessionsFromCache }) {

  async function sendUserSettingPage(user, response) {
    const walletMode = await getWalletMode(db).catch(() => 'single');
    const navigation = renderUserNavigation(walletMode, '/user/setting')
      .replace('horizontal-mainwrapper container clearfix', 'horizontal-mainwrapper container-fluid px-2 clearfix');

    const userRes = await db.query(
      'SELECT id, username, name, business_name, email, gst_type, api_token_prefix, api_token_hash, api_token_revoked_at, created_at FROM users WHERE id = $1 AND deleted_at IS NULL',
      [user.id],
    );
    const u = userRes.rows[0] || {};
    const currentGstType = u.gst_type === 'P2A' || u.gst_type === 'P2P' ? u.gst_type : '';
    const isLocked = Boolean(currentGstType);
    const hasActiveApiToken = Boolean(u.api_token_hash && !u.api_token_revoked_at);
    const tokenPrefix = u.api_token_prefix || '';

    const html = `<!DOCTYPE html>
<html lang="en" dir="ltr">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Account &amp; GST Setting - Exchange</title>
  <link rel="stylesheet" href="/assets/plugins/bootstrap/css/bootstrap.css">
  <link rel="stylesheet" href="/assets/css/style.css">
  <link rel="stylesheet" href="/assets/css/dark.css">
  <link rel="stylesheet" href="/assets/css/skins.css">
  <link rel="stylesheet" href="/assets/css/icons.css">
  <style>
    body { background-color: #f0f3f8; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
    .page-container { padding: 14px 18px 40px; }
    .gst-option-card {
      border: 2px solid #e2e8f0;
      border-radius: 8px;
      padding: 14px 16px;
      cursor: pointer;
      background: #ffffff;
      transition: all 0.15s ease;
      display: flex;
      align-items: center;
      gap: 12px;
      margin-bottom: 0;
    }
    .gst-option-card:hover { border-color: #3b82f6; background: #f8fafc; }
    .gst-option-card.selected { border-color: #2563eb; background: #eff6ff; }
    .quick-link-card {
      border: 1px solid #e2e8f0;
      border-radius: 8px;
      padding: 12px 14px;
      background: #fff;
      display: flex;
      align-items: center;
      justify-content: space-between;
      text-decoration: none !important;
      color: #1e293b;
      transition: all 0.15s;
      margin-bottom: 10px;
    }
    .quick-link-card:hover { border-color: #3b82f6; background: #f8fafc; color: #1d4ed8; }
  </style>
</head>
<body>
  <div class="page">
    <div class="page-main">
      ${navigation}
      <div class="page-container">
        <div class="d-flex justify-content-between align-items-center mb-3 flex-wrap">
          <div>
            <h4 class="page-title mb-0 text-dark"><i class="fa fa-cogs mr-2 text-primary"></i> Account &amp; GST Type Setting</h4>
            <div class="small text-muted">Configure your P2A / P2P account mode for margins, available stock, and recharge routing.</div>
          </div>
        </div>

        <div id="settingAlert" class="alert" style="display:none;"></div>

        <div class="row">
          <div class="col-lg-7 col-md-12 mb-3">
            <div class="card shadow-sm border-0">
              <div class="card-header bg-white border-bottom py-3 d-flex justify-content-between align-items-center">
                <h5 class="card-title mb-0 font-weight-bold text-dark" style="font-size:15px;">
                  <i class="fa fa-tags text-primary mr-1"></i> GST Type (P2A / P2P)
                </h5>
                ${isLocked
                  ? `<span class="badge ${currentGstType === 'P2A' ? 'badge-primary' : 'badge-info'} px-3 py-1" style="font-size:12px;"><i class="fa fa-lock mr-1"></i> ${escapeHtml(currentGstType)}</span>`
                  : `<span class="badge badge-warning text-dark px-2 py-1"><i class="fa fa-exclamation-circle mr-1"></i> Selection Required</span>`
                }
              </div>
              <div class="card-body">
                <div class="row mb-3 small">
                  <div class="col-sm-6 mb-1"><strong>Company / Name:</strong> ${escapeHtml(u.business_name || u.name || '-')}</div>
                  <div class="col-sm-6 mb-1"><strong>User ID:</strong> <code class="font-weight-bold">${escapeHtml(u.username || '-')}</code></div>
                </div>

                ${isLocked ? `
                  <div class="alert alert-light border mb-0">
                    <div class="d-flex align-items-center justify-content-between flex-wrap">
                      <div>
                        <div class="font-weight-bold text-dark mb-1">
                          Selected GST Type:
                          <span class="badge ${currentGstType === 'P2A' ? 'badge-primary' : 'badge-info'} ml-1 px-2 py-1">${escapeHtml(currentGstType)}</span>
                        </div>
                        <div class="small text-muted">
                          <i class="fa fa-lock mr-1"></i> Your Buyer Margin, Seller Margin, Available Stock, and Recharges are active under <strong>${escapeHtml(currentGstType)}</strong>. Contact Admin to change.
                        </div>
                      </div>
                    </div>
                  </div>
                ` : `
                  <div class="alert alert-warning py-2 small mb-3">
                    <i class="fa fa-info-circle mr-1"></i> Please select <strong>P2A</strong> or <strong>P2P</strong>. Once saved, it cannot be changed by user and applies to all your Buyer/Seller margins and recharges.
                  </div>
                  <form id="gstTypeForm">
                    <div class="row mb-3">
                      <div class="col-sm-6 mb-2 mb-sm-0">
                        <label class="gst-option-card" id="cardP2A">
                          <input type="radio" name="gstType" value="P2A" required>
                          <div>
                            <div class="font-weight-bold text-dark"><span class="badge badge-primary mr-1">P2A</span> Principal to Agent</div>
                            <div class="small text-muted">Use P2A margins &amp; P2A stock pool</div>
                          </div>
                        </label>
                      </div>
                      <div class="col-sm-6">
                        <label class="gst-option-card" id="cardP2P">
                          <input type="radio" name="gstType" value="P2P" required>
                          <div>
                            <div class="font-weight-bold text-dark"><span class="badge badge-info mr-1">P2P</span> Principal to Principal</div>
                            <div class="small text-muted">Use P2P margins &amp; P2P stock pool</div>
                          </div>
                        </label>
                      </div>
                    </div>
                    <button type="submit" class="btn btn-primary btn-sm px-4 font-weight-bold" id="btnSaveGstType">
                      <i class="fa fa-save mr-1"></i> Save GST Type
                    </button>
                  </form>
                `}
              </div>
            </div>

            <!-- Buyer API Token Management (SHA-256 Hashed) -->
            <div class="card shadow-sm border-0 mt-3">
              <div class="card-header bg-white border-bottom py-3 d-flex justify-content-between align-items-center">
                <h5 class="card-title mb-0 font-weight-bold text-dark" style="font-size:15px;">
                  <i class="fa fa-key text-primary mr-1"></i> API Token Management (SHA-256 Protected)
                </h5>
                <span id="tokenStatusBadge" class="badge ${hasActiveApiToken ? 'badge-success' : 'badge-danger'} px-3 py-1" style="font-size:12px;">
                  ${hasActiveApiToken ? `Active (${escapeHtml(tokenPrefix || 'Hashed')})` : (u.api_token_revoked_at ? 'Revoked' : 'Not Generated')}
                </span>
              </div>
              <div class="card-body">
                <div class="alert alert-info py-2 small mb-3">
                  <i class="fa fa-shield mr-1"></i> Security Policy: API tokens are stored ONLY as <strong>SHA-256 hashes</strong> in the database. You can pass your token via URL parameter <code>?api_token=...</code> or <code>Authorization: Bearer &lt;token&gt;</code> header.
                </div>
                <div id="tokenAlertBox" class="alert" style="display:none;"></div>
                <div id="newTokenRevealBox" class="alert alert-success border mb-3" style="display:none;">
                  <div class="font-weight-bold mb-1"><i class="fa fa-check-circle mr-1"></i> New API Token Generated (Copy now — it will not be shown again):</div>
                  <div class="input-group input-group-sm">
                    <input type="text" id="revealedApiToken" class="form-control font-monospace font-weight-bold bg-white" readonly>
                    <div class="input-group-append">
                      <button type="button" class="btn btn-dark" id="btnCopyNewApiToken"><i class="fa fa-copy mr-1"></i> Copy</button>
                    </div>
                  </div>
                </div>
                <div class="d-flex flex-wrap" style="gap:8px;">
                  <button type="button" class="btn btn-primary btn-sm font-weight-bold" id="btnRegenerateApiToken">
                    <i class="fa fa-refresh mr-1"></i> Regenerate API Token
                  </button>
                  <button type="button" class="btn btn-outline-danger btn-sm font-weight-bold" id="btnRevokeApiToken" ${hasActiveApiToken ? '' : 'disabled'}>
                    <i class="fa fa-ban mr-1"></i> Revoke API Token
                  </button>
                </div>
                <div class="mt-3 p-2 bg-light border rounded small font-monospace">
                  <div><strong>URL Example:</strong> /webservices/api/recharge?username=${escapeHtml(u.username || '')}&amp;api_token=YOUR_API_TOKEN&amp;number=...</div>
                  <div class="mt-1"><strong>Header Option:</strong> Authorization: Bearer YOUR_API_TOKEN</div>
                </div>
              </div>
            </div>
          </div>

          <div class="col-lg-5 col-md-12">
            <div class="card shadow-sm border-0">
              <div class="card-header bg-white border-bottom py-3">
                <h5 class="card-title mb-0 font-weight-bold text-dark" style="font-size:15px;">
                  <i class="fa fa-sliders text-secondary mr-1"></i> Quick Settings
                </h5>
              </div>
              <div class="card-body pb-2">
                <a href="/kyc" class="quick-link-card">
                  <span><i class="fa fa-id-card text-primary mr-2"></i> <strong>KYC Verification</strong></span>
                  <i class="fa fa-chevron-right text-muted small"></i>
                </a>
                <a href="/setting/ip-setting" class="quick-link-card">
                  <span><i class="fa fa-shield text-success mr-2"></i> <strong>IP Whitelist Setting</strong></span>
                  <i class="fa fa-chevron-right text-muted small"></i>
                </a>
                <a href="/setting/add-callback" class="quick-link-card">
                  <span><i class="fa fa-link text-info mr-2"></i> <strong>Callback URL Setting</strong></span>
                  <i class="fa fa-chevron-right text-muted small"></i>
                </a>
                <a href="/setting/error-list" class="quick-link-card">
                  <span><i class="fa fa-exclamation-triangle text-warning mr-2"></i> <strong>API Error Code List</strong></span>
                  <i class="fa fa-chevron-right text-muted small"></i>
                </a>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>

  <script src="/assets/js/jquery-3.5.1.min.js"></script>
  <script src="/assets/plugins/bootstrap/js/bootstrap.min.js"></script>
  <script src="/assets/plugins/horizontal-menu/horizontal.js"></script>
  <script src="/auth-client.js"></script>
  <script>
    (function() {
      const form = document.getElementById('gstTypeForm');
      if (!form) return;
      const radios = form.querySelectorAll('input[name="gstType"]');
      radios.forEach(r => r.addEventListener('change', () => {
        document.getElementById('cardP2A').classList.toggle('selected', r.value === 'P2A' && r.checked);
        document.getElementById('cardP2P').classList.toggle('selected', r.value === 'P2P' && r.checked);
      }));

      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const checked = form.querySelector('input[name="gstType"]:checked');
        const alertEl = document.getElementById('settingAlert');
        const btn = document.getElementById('btnSaveGstType');
        if (!checked) {
          alertEl.className = 'alert alert-danger font-weight-bold';
          alertEl.textContent = 'Please select P2A or P2P.';
          alertEl.style.display = 'block';
          return;
        }
        if (!window.confirm('Confirm selecting ' + checked.value + '? Once saved, this cannot be changed from user settings.')) {
          return;
        }
        btn.disabled = true;
        btn.innerHTML = '<i class="fa fa-spinner fa-spin mr-1"></i> Saving...';
        try {
          const res = await fetch('/api/user/setting/gst-type', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify({ gstType: checked.value }),
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || 'Failed to save GST Type.');
          window.location.reload();
        } catch (err) {
          alertEl.className = 'alert alert-danger font-weight-bold';
          alertEl.textContent = err.message;
          alertEl.style.display = 'block';
          btn.disabled = false;
          btn.innerHTML = '<i class="fa fa-save mr-1"></i> Save GST Type';
        }
      });
    })();

    (function() {
      const regenBtn = document.getElementById('btnRegenerateApiToken');
      const revokeBtn = document.getElementById('btnRevokeApiToken');
      const alertBox = document.getElementById('tokenAlertBox');
      const revealBox = document.getElementById('newTokenRevealBox');
      const revealInput = document.getElementById('revealedApiToken');
      const badge = document.getElementById('tokenStatusBadge');
      const copyBtn = document.getElementById('btnCopyNewApiToken');

      function showTokenAlert(msg, type) {
        if (!alertBox) return;
        alertBox.className = 'alert alert-' + type + ' py-2 small font-weight-bold';
        alertBox.textContent = msg;
        alertBox.style.display = 'block';
      }

      if (copyBtn && revealInput) {
        copyBtn.addEventListener('click', () => {
          revealInput.select();
          navigator.clipboard.writeText(revealInput.value).then(() => {
            copyBtn.innerHTML = '<i class="fa fa-check"></i> Copied';
            setTimeout(() => { copyBtn.innerHTML = '<i class="fa fa-copy mr-1"></i> Copy'; }, 2000);
          }).catch(() => {});
        });
      }

      if (regenBtn) {
        regenBtn.addEventListener('click', async () => {
          if (!window.confirm('Generate a new API token? Any previous token will immediately stop working.')) return;
          regenBtn.disabled = true;
          if (alertBox) alertBox.style.display = 'none';
          try {
            const res = await fetch('/api/user/api-token/regenerate', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              credentials: 'same-origin',
              body: '{}',
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Failed to regenerate API token.');
            if (revealInput && revealBox) {
              revealInput.value = data.apiToken || '';
              revealBox.style.display = 'block';
            }
            if (badge) {
              badge.className = 'badge badge-success px-3 py-1';
              badge.textContent = 'Active (' + (data.prefix || 'Hashed') + ')';
            }
            if (revokeBtn) revokeBtn.disabled = false;
            showTokenAlert(data.message || 'API Token regenerated.', 'info');
          } catch (err) {
            showTokenAlert(err.message, 'danger');
          } finally {
            regenBtn.disabled = false;
          }
        });
      }

      if (revokeBtn) {
        revokeBtn.addEventListener('click', async () => {
          if (!window.confirm('Revoke your API token now? All Buyer API requests will fail until you generate a new token.')) return;
          revokeBtn.disabled = true;
          if (alertBox) alertBox.style.display = 'none';
          try {
            const res = await fetch('/api/user/api-token/revoke', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              credentials: 'same-origin',
              body: '{}',
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Failed to revoke API token.');
            if (revealBox) revealBox.style.display = 'none';
            if (badge) {
              badge.className = 'badge badge-danger px-3 py-1';
              badge.textContent = 'Revoked';
            }
            showTokenAlert(data.message || 'API Token revoked.', 'warning');
          } catch (err) {
            showTokenAlert(err.message, 'danger');
            revokeBtn.disabled = false;
          }
        });
      }
    })();
  </script>
</body>
</html>`;

    const finalHtml = await addPanelChrome(html, {
      role: 'user',
      userId: user.id,
      db,
      currentPath: '/user/setting',
    });
    response.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'referrer-policy': 'no-referrer',
      'content-security-policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none';",
    });
    response.end(finalHtml);
  }

  async function handleSaveUserGstType(request, response, user) {
    checkSameOrigin(request);
    if (!user || user.role !== 'user') throw httpError('User access required.', 403);
    const input = await readJson(request);
    const gstType = String(input.gstType || '').trim().toUpperCase();
    if (!['P2A', 'P2P'].includes(gstType)) {
      throw httpError('Please select a valid GST Type (P2A or P2P).', 400);
    }

    const client = await db.connect();
    try {
      await client.query('BEGIN');
      const curRes = await client.query(
        'SELECT gst_type FROM users WHERE id = $1 AND deleted_at IS NULL FOR UPDATE',
        [user.id],
      );
      if (!curRes.rowCount) throw httpError('User not found.', 404);
      const existing = curRes.rows[0].gst_type;
      if (existing && ['P2A', 'P2P'].includes(existing)) {
        throw httpError(`GST Type is already locked to ${existing}. Contact Admin to change it.`, 403);
      }

      await client.query(
        'UPDATE users SET gst_type = $2, updated_at = now() WHERE id = $1',
        [user.id, gstType],
      );
      await client.query(
        'UPDATE buyer_margin_settings SET gst_type = $2, updated_at = now() WHERE user_id = $1 AND gst_type IS NULL',
        [user.id, gstType],
      );
      await client.query(
        'UPDATE seller_margin_settings SET gst_type = $2, updated_at = now() WHERE user_id = $1 AND gst_type IS NULL',
        [user.id, gstType],
      );
      await client.query('COMMIT');
      if (typeof invalidateUserSessionsFromCache === 'function') {
        invalidateUserSessionsFromCache(user.id);
      }
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }

    sendJson(response, 200, { ok: true, gstType, message: `GST Type saved as ${gstType}.` });
  }

  return { sendUserSettingPage, handleSaveUserGstType };
};
