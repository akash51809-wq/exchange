'use strict';

const { escapeHtml, useFullWidthContainers } = require('../lib/page-utils');
const { renderUserNavigation } = require('../config/user-panel-menu');
const { addPanelChrome } = require('../lib/panel-chrome');
const { getSellerAvailableBalances, formatRupees } = require('../lib/wallet-helper');

module.exports = function createUserLeanWalletPage({ db, formatMinorUnits }) {

  function formatDateTime(iso) {
    if (!iso) return '-';
    try {
      return new Date(iso).toLocaleString('en-IN', {
        timeZone: 'Asia/Kolkata',
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hour12: true,
      });
    } catch {
      return String(iso).slice(0, 19);
    }
  }

  function getHoldTypeBadge(holdType) {
    switch (holdType) {
      case 'dispute':
        return '<span class="badge badge-warning text-dark"><i class="fa fa-gavel mr-1"></i> Pending Complaint</span>';
      case 'refund_penalty':
        return '<span class="badge badge-danger"><i class="fa fa-undo mr-1"></i> Refund Retention Lien</span>';
      case 'p2a_seller_gst':
        return '<span class="badge badge-primary"><i class="fa fa-percent mr-1"></i> P2A Seller GST Hold</span>';
      case 'p2a_buyer_gst':
        return '<span class="badge badge-info"><i class="fa fa-shopping-cart mr-1"></i> P2A Buyer GST Hold</span>';
      case 'admin_hold':
      default:
        return '<span class="badge badge-dark"><i class="fa fa-shield mr-1"></i> Admin Hold</span>';
    }
  }

  async function sendUserLeanWalletPage(user, response, searchParams = new URLSearchParams()) {
    const balanceData = await getSellerAvailableBalances(db, user.id);
    const walletMode = balanceData.walletMode || 'single';
    const navigation = renderUserNavigation(walletMode, '/wallet/lean').replace(
      'horizontal-mainwrapper container clearfix',
      'horizontal-mainwrapper container-fluid px-2 clearfix',
    );

    const statusFilter = String(searchParams.get('status') || 'all').trim().toLowerCase();
    const typeFilter = String(searchParams.get('type') || 'all').trim().toLowerCase();

    // Query combined Lean Wallet items (seller_wallet_liens + lean_wallet_holds) with SQL filters before LIMIT
    const rows = [];
    const dispConds = ['seller_user_id = $1'];
    const dispVals = [user.id];
    if (statusFilter !== 'all' && ['active', 'released', 'deducted'].includes(statusFilter)) {
      dispVals.push(statusFilter);
      dispConds.push(`status = $${dispVals.length}`);
    }
    if (typeFilter === 'dispute' || typeFilter === 'refund_penalty') {
      dispVals.push(typeFilter);
      dispConds.push(`lien_type = $${dispVals.length}`);
    } else if (typeFilter !== 'all') {
      dispConds.push('FALSE');
    }

    try {
      const disputeRes = await db.query(
        `SELECT id, order_id AS reference_id, 'recharge_order' AS reference_type, lien_type AS hold_type,
                'seller' AS wallet_scope, base_recharge_minor AS base_amount_minor, multiplier,
                amount_minor, status, expires_at, released_at, release_reason AS release_note, created_at
         FROM seller_wallet_liens
         WHERE ${dispConds.join(' AND ')}
         ORDER BY created_at DESC
         LIMIT 200`,
        dispVals,
      );
      for (const r of disputeRes.rows) {
        rows.push({
          ...r,
          source: 'dispute_system',
        });
      }
    } catch (_) {}

    const holdConds = ['user_id = $1', 'amount_minor > 0'];
    const holdVals = [user.id];
    if (statusFilter !== 'all' && ['active', 'released', 'deducted'].includes(statusFilter)) {
      holdVals.push(statusFilter);
      holdConds.push(`status = $${holdVals.length}`);
    }
    if (typeFilter !== 'all' && ['p2a_seller_gst', 'p2a_buyer_gst', 'admin_hold'].includes(typeFilter)) {
      holdVals.push(typeFilter);
      holdConds.push(`hold_type = $${holdVals.length}`);
    } else if (typeFilter === 'dispute' || typeFilter === 'refund_penalty') {
      holdConds.push('FALSE');
    }

    try {
      const extraRes = await db.query(
        `SELECT id, reference_id, reference_type, hold_type, wallet_scope, month_year,
                base_amount_minor, commission_percent, commission_minor, taxable_minor, gst_minor, tds_minor,
                amount_minor, status, released_at, release_note, created_at
         FROM lean_wallet_holds
         WHERE ${holdConds.join(' AND ')}
         ORDER BY created_at DESC
         LIMIT 300`,
        holdVals,
      );
      for (const r of extraRes.rows) {
        rows.push({
          ...r,
          source: 'lean_hold',
        });
      }
    } catch (_) {}

    rows.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
    const filteredRows = rows;

    const b = balanceData.breakdown || {};
    const totalLeanStr = balanceData.formatted.leanBalance || balanceData.formatted.activeLien || '0.00';
    const disputeStr = formatRupees(b.disputeMinor || 0n);
    const refundPenaltyStr = formatRupees(b.refundPenaltyMinor || 0n);
    const gstHoldStr = formatRupees((b.sellerGstHoldMinor || 0n) + (b.buyerGstHoldMinor || 0n));
    const adminHoldStr = formatRupees(b.adminHoldMinor || 0n);

    const tableRowsHtml = filteredRows.map((row, idx) => {
      const amtStr = formatMinorUnits(row.amount_minor || 0);
      let statusBadge = '<span class="badge badge-warning text-dark"><i class="fa fa-lock mr-1"></i> Active (Held)</span>';
      if (row.status === 'released') {
        statusBadge = '<span class="badge badge-success"><i class="fa fa-unlock mr-1"></i> Released</span>';
      } else if (row.status === 'deducted') {
        statusBadge = '<span class="badge badge-secondary">Converted / Settled</span>';
      }

      let detailText = escapeHtml(row.release_note || '-');
      if (row.hold_type === 'dispute') {
        detailText = `Complaint Multiplier: <strong>${Number(row.multiplier || 1).toFixed(1)}x</strong> on ₹${formatMinorUnits(row.base_amount_minor || 0)}`;
        if (row.release_note) detailText += `<div class="text-muted">${escapeHtml(row.release_note)}</div>`;
      } else if (row.hold_type === 'refund_penalty') {
        detailText = `Refund Multiplier: <strong>${Number(row.multiplier || 1).toFixed(1)}x</strong> on ₹${formatMinorUnits(row.base_amount_minor || 0)}`;
        if (row.expires_at) detailText += `<div class="text-info">Auto Release: ${escapeHtml(formatDateTime(row.expires_at))}</div>`;
      } else if (row.hold_type === 'p2a_seller_gst') {
        detailText = `Redeem: ₹${formatMinorUnits(row.base_amount_minor || 0)} · Comm (${Number(row.commission_percent || 0).toFixed(2)}%): ₹${formatMinorUnits(row.commission_minor || 0)} · Taxable: ₹${formatMinorUnits(row.taxable_minor || 0)} · TDS (2%): ₹${formatMinorUnits(row.tds_minor || 0)}`;
        if (row.month_year) detailText += `<div class="text-muted">Month: ${escapeHtml(row.month_year)} (Manual Admin Release as Input Credit)</div>`;
      } else if (row.hold_type === 'p2a_buyer_gst') {
        detailText = `Billing: ₹${formatMinorUnits(row.base_amount_minor || 0)} · Comm (${Number(row.commission_percent || 0).toFixed(2)}%): ₹${formatMinorUnits(row.commission_minor || 0)} · Month: ${escapeHtml(row.month_year || '-')}`;
        if (row.status === 'active') {
          detailText += `<div><a href="/invoice/buyer-commission-invoice" class="text-primary font-weight-bold">Upload Commission Invoice to Release &rarr;</a></div>`;
        }
      }

      return `
        <tr>
          <td class="text-center text-muted font-weight-bold">${idx + 1}</td>
          <td class="small font-monospace" style="white-space:nowrap;">${escapeHtml(formatDateTime(row.created_at))}</td>
          <td>${getHoldTypeBadge(row.hold_type)}<div class="small text-muted text-uppercase mt-1">Scope: ${escapeHtml(row.wallet_scope || 'seller')}</div></td>
          <td class="small font-monospace">${row.reference_id ? escapeHtml(String(row.reference_id).slice(0, 12)) + '...' : (row.month_year || 'Manual')}</td>
          <td class="small">${detailText}</td>
          <td class="text-right font-weight-bold font-monospace ${row.status === 'active' ? 'text-warning' : 'text-muted'}" style="font-size:14px;">₹${amtStr}</td>
          <td class="text-center">${statusBadge}</td>
          <td class="small text-muted">${row.released_at ? escapeHtml(formatDateTime(row.released_at)) : (row.expires_at ? 'Expires ' + escapeHtml(formatDateTime(row.expires_at)) : 'Manual Release')}</td>
        </tr>
      `;
    }).join('');

    const html = `<!DOCTYPE html>
<html lang="en" dir="ltr">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Lean Wallet - Exchange</title>
  <link rel="stylesheet" href="/assets/plugins/bootstrap/css/bootstrap.css">
  <link rel="stylesheet" href="/assets/css/style.css">
  <link rel="stylesheet" href="/assets/css/dark.css">
  <link rel="stylesheet" href="/assets/css/skins.css">
  <link rel="stylesheet" href="/assets/css/icons.css">
  <style>
    body { background-color: #f1f5f9; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
    .page-container { padding: 16px 20px 50px; }
    .kpi-card { background:#fff; border-radius:10px; border:1px solid #e2e8f0; padding:16px 18px; box-shadow:0 2px 8px rgba(0,0,0,0.04); height:100%; }
    .kpi-card.border-amber { border-left: 5px solid #f59e0b; }
    .kpi-card.border-red { border-left: 5px solid #ef4444; }
    .kpi-card.border-blue { border-left: 5px solid #2563eb; }
    .kpi-card.border-dark { border-left: 5px solid #334155; }
    .table th { background:#f8fafc; font-size:11.5px; text-transform:uppercase; color:#475569; white-space:nowrap; }
    .table td { vertical-align:middle; font-size:12.5px; }
  </style>
</head>
<body>
<div class="page">
  <div class="page-main">
    ${navigation}
    <div class="page-container">
      <div class="d-flex justify-content-between align-items-center flex-wrap gap-2 mb-3">
        <div>
          <h4 class="font-weight-bold text-dark mb-1">
            <i class="fa fa-lock text-warning mr-2"></i> Lean Wallet (Held Balance Ledger)
          </h4>
          <div class="small text-muted">
            Held balance from Pending Complaints, Refund Retention Penalties, P2A GST Holds, and Admin Manual Holds.
          </div>
        </div>
        <div class="d-flex gap-2">
          <a href="/invoice/buyer-commission-invoice" class="btn btn-sm btn-outline-primary font-weight-bold mr-2">
            <i class="fa fa-upload mr-1"></i> Buyer Commission Invoice
          </a>
          <a href="/invoice/seller-gst-invoice" class="btn btn-sm btn-outline-secondary font-weight-bold">
            <i class="fa fa-file-text-o mr-1"></i> Seller GST Invoice
          </a>
        </div>
      </div>

      <div class="row mb-3">
        <div class="col-xl-3 col-md-6 mb-3">
          <div class="kpi-card border-amber">
            <div class="small font-weight-bold text-uppercase text-muted">Total Lean Wallet Hold</div>
            <h3 class="font-weight-bold text-warning font-monospace mb-1 mt-1">₹${totalLeanStr}</h3>
            <div class="small text-muted">Total balance currently on hold across wallets</div>
          </div>
        </div>
        <div class="col-xl-3 col-md-6 mb-3">
          <div class="kpi-card border-red">
            <div class="small font-weight-bold text-uppercase text-muted">Complaints &amp; Refund Penalty</div>
            <h4 class="font-weight-bold text-danger font-monospace mb-1 mt-1">₹${formatRupees((b.disputeMinor || 0n) + (b.refundPenaltyMinor || 0n))}</h4>
            <div class="small text-muted">Dispute: ₹${disputeStr} (${balanceData.policy.disputeLienMultiplier}x) | Penalty: ₹${refundPenaltyStr} (${balanceData.policy.disputeRefundLienMultiplier}x / ${balanceData.policy.disputeRefundLienDays}d)</div>
          </div>
        </div>
        <div class="col-xl-3 col-md-6 mb-3">
          <div class="kpi-card border-blue">
            <div class="small font-weight-bold text-uppercase text-muted">P2A GST Hold (18% Reverse)</div>
            <h4 class="font-weight-bold text-primary font-monospace mb-1 mt-1">₹${gstHoldStr}</h4>
            <div class="small text-muted">Seller Redeem GST: ₹${formatRupees(b.sellerGstHoldMinor || 0n)} | Buyer Billing GST: ₹${formatRupees(b.buyerGstHoldMinor || 0n)}</div>
          </div>
        </div>
        <div class="col-xl-3 col-md-6 mb-3">
          <div class="kpi-card border-dark">
            <div class="small font-weight-bold text-uppercase text-muted">Admin Manual Hold</div>
            <h4 class="font-weight-bold text-dark font-monospace mb-1 mt-1">₹${adminHoldStr}</h4>
            <div class="small text-muted">Usable Buyer: ₹${balanceData.formatted.usableBuyer} | Redeemable Seller: ₹${balanceData.formatted.availableForRedeem}</div>
          </div>
        </div>
      </div>

      <div class="card shadow-sm border-0 mb-3">
        <div class="card-body py-2 px-3">
          <form method="GET" action="/wallet/lean" class="form-inline flex-wrap" style="gap:10px;">
            <label class="small font-weight-bold text-muted">Type:</label>
            <select name="type" class="form-control form-control-sm">
              <option value="all"${typeFilter === 'all' ? ' selected' : ''}>All Types</option>
              <option value="dispute"${typeFilter === 'dispute' ? ' selected' : ''}>Pending Complaint</option>
              <option value="refund_penalty"${typeFilter === 'refund_penalty' ? ' selected' : ''}>Refund Retention Lien</option>
              <option value="p2a_seller_gst"${typeFilter === 'p2a_seller_gst' ? ' selected' : ''}>P2A Seller GST Hold</option>
              <option value="p2a_buyer_gst"${typeFilter === 'p2a_buyer_gst' ? ' selected' : ''}>P2A Buyer GST Hold</option>
              <option value="admin_hold"${typeFilter === 'admin_hold' ? ' selected' : ''}>Admin Manual Hold</option>
            </select>
            <label class="small font-weight-bold text-muted">Status:</label>
            <select name="status" class="form-control form-control-sm">
              <option value="all"${statusFilter === 'all' ? ' selected' : ''}>All</option>
              <option value="active"${statusFilter === 'active' ? ' selected' : ''}>Active (Held)</option>
              <option value="released"${statusFilter === 'released' ? ' selected' : ''}>Released</option>
              <option value="deducted"${statusFilter === 'deducted' ? ' selected' : ''}>Settled</option>
            </select>
            <button type="submit" class="btn btn-sm btn-primary font-weight-bold"><i class="fa fa-filter mr-1"></i> Filter</button>
            <a href="/wallet/lean" class="btn btn-sm btn-outline-secondary">Reset</a>
          </form>
        </div>
      </div>

      <div class="card shadow-sm border-0">
        <div class="card-header bg-white py-3">
          <h5 class="mb-0 font-weight-bold text-dark"><i class="fa fa-list mr-2 text-warning"></i> Lean Wallet Hold History (${filteredRows.length})</h5>
        </div>
        <div class="table-responsive">
          <table class="table table-bordered table-hover mb-0">
            <thead>
              <tr>
                <th class="text-center" style="width:45px;">#</th>
                <th>Date (IST)</th>
                <th>Hold Category</th>
                <th>Reference</th>
                <th>Calculation &amp; Details</th>
                <th class="text-right">Hold Amount</th>
                <th class="text-center">Status</th>
                <th>Release / Expiry</th>
              </tr>
            </thead>
            <tbody>
              ${tableRowsHtml || '<tr><td colspan="8" class="text-center py-4 text-muted font-weight-bold">No Lean Wallet holds found.</td></tr>'}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  </div>
</div>
<script src="/assets/js/jquery-3.5.1.min.js"></script>
<script src="/assets/plugins/bootstrap/js/bootstrap.min.js"></script>
<script src="/assets/plugins/horizontal-menu/horizontal.js"></script>
<script src="/auth-client.js"></script>
</body>
</html>`;

    const fullHtml = useFullWidthContainers(html);
    response.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'referrer-policy': 'no-referrer',
      'content-security-policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none';",
    });
    response.end(await addPanelChrome(fullHtml, { role: 'user', userId: user.id, db, currentPath: '/wallet/lean' }));
  }

  return { sendUserLeanWalletPage };
};
