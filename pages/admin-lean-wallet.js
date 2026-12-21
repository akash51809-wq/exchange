'use strict';

const { escapeHtml } = require('../lib/page-utils');
const { renderAdminNavigation } = require('../config/admin-panel-menu');
const { addPanelChrome } = require('../lib/panel-chrome');
const { createAdminLeanHold, releaseSingleLeanHold } = require('../lib/wallet-helper');

module.exports = function createAdminLeanWalletPage({ db, formatMinorUnits, readJson, checkSameOrigin, sendJson, httpError }) {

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

  function typeBadge(t) {
    switch (t) {
      case 'dispute': return '<span class="badge badge-warning text-dark">Pending Complaint</span>';
      case 'refund_penalty': return '<span class="badge badge-danger">Refund Retention</span>';
      case 'p2a_seller_gst': return '<span class="badge badge-primary">P2A Seller GST</span>';
      case 'p2a_buyer_gst': return '<span class="badge badge-info">P2A Buyer GST</span>';
      default: return '<span class="badge badge-dark">Admin Hold</span>';
    }
  }

  async function sendAdminLeanWalletPage(admin, response, searchParams = new URLSearchParams()) {
    const defaultMonth = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
    }).format(new Date()).slice(0, 7);
    const rawMonth = String(searchParams.get('month') || defaultMonth).trim();
    const monthFilter = rawMonth === 'all' ? 'all' : (/^\d{4}-\d{2}$/.test(rawMonth) ? rawMonth : defaultMonth);
    const selectedUserId = String(searchParams.get('userId') || '').trim();
    const statusFilter = String(searchParams.get('status') || 'active').trim().toLowerCase();
    const typeFilter = String(searchParams.get('type') || 'all').trim().toLowerCase();
    const search = String(searchParams.get('search') || '').trim().slice(0, 80);

    const usersRes = await db.query(
      `SELECT u.id, u.username, u.name, u.gst_type,
              COALESCE(w.lean_balance_minor, w.lien_balance_minor, 0)::bigint AS wallet_lean_minor
       FROM users u
       LEFT JOIN wallets w ON w.user_id = u.id AND w.currency = 'INR'
       WHERE u.role = 'user' AND u.deleted_at IS NULL
       ORDER BY COALESCE(w.lean_balance_minor, w.lien_balance_minor, 0) DESC, u.username ASC`
    );

    const rows = [];
    // Push filters into SQL WHERE clauses so LIMIT 500 does not truncate older filtered records
    const hConds = ['l.amount_minor > 0'];
    const hVals = [];
    const hAdd = (v) => { hVals.push(v); return `$${hVals.length}`; };
    if (statusFilter !== 'all' && ['active', 'released', 'deducted'].includes(statusFilter)) {
      hConds.push(`l.status = ${hAdd(statusFilter)}`);
    }
    if (typeFilter !== 'all' && ['p2a_seller_gst', 'p2a_buyer_gst', 'admin_hold'].includes(typeFilter)) {
      hConds.push(`l.hold_type = ${hAdd(typeFilter)}`);
    } else if (typeFilter === 'dispute' || typeFilter === 'refund_penalty') {
      hConds.push('FALSE');
    }
    if (monthFilter !== 'all') {
      hConds.push(`COALESCE(NULLIF(l.month_year, ''), to_char(timezone('Asia/Kolkata', l.created_at), 'YYYY-MM')) = ${hAdd(monthFilter)}`);
    }
    if (selectedUserId && /^[0-9a-f-]{36}$/i.test(selectedUserId)) {
      hConds.push(`l.user_id = ${hAdd(selectedUserId)}`);
    }
    if (search) {
      const sPat = hAdd(`%${search}%`);
      hConds.push(`(u.username ILIKE ${sPat} OR u.name ILIKE ${sPat} OR COALESCE(l.month_year, '') ILIKE ${sPat})`);
    }
    const hWhere = hConds.length ? `WHERE ${hConds.join(' AND ')}` : '';

    try {
      const r1 = await db.query(
        `SELECT l.id, l.user_id, l.hold_type, l.wallet_scope, l.reference_type, l.reference_id, l.month_year,
                l.base_amount_minor, l.commission_percent, l.commission_minor, l.taxable_minor, l.gst_minor, l.tds_minor,
                l.amount_minor, l.status, l.release_note, l.released_at, l.created_at,
                u.username, u.name AS user_name, u.gst_type,
                'lean_wallet_holds' AS source_table
         FROM lean_wallet_holds l
         JOIN users u ON u.id = l.user_id
         ${hWhere}
         ORDER BY l.created_at DESC
         LIMIT 500`,
        hVals
      );
      rows.push(...r1.rows);
    } catch (_) {}

    const sConds = [];
    const sVals = [];
    const sAdd = (v) => { sVals.push(v); return `$${sVals.length}`; };
    if (statusFilter !== 'all' && ['active', 'released', 'deducted'].includes(statusFilter)) {
      sConds.push(`l.status = ${sAdd(statusFilter)}`);
    }
    if (typeFilter === 'dispute' || typeFilter === 'refund_penalty') {
      sConds.push(`l.lien_type = ${sAdd(typeFilter)}`);
    } else if (typeFilter !== 'all') {
      sConds.push('FALSE');
    }
    if (monthFilter !== 'all') {
      sConds.push(`to_char(timezone('Asia/Kolkata', l.created_at), 'YYYY-MM') = ${sAdd(monthFilter)}`);
    }
    if (selectedUserId && /^[0-9a-f-]{36}$/i.test(selectedUserId)) {
      sConds.push(`l.seller_user_id = ${sAdd(selectedUserId)}`);
    }
    if (search) {
      const sPat = sAdd(`%${search}%`);
      sConds.push(`(u.username ILIKE ${sPat} OR u.name ILIKE ${sPat})`);
    }
    const sWhere = sConds.length ? `WHERE ${sConds.join(' AND ')}` : '';

    try {
      const r2 = await db.query(
        `SELECT l.id, l.seller_user_id AS user_id, l.lien_type AS hold_type, 'seller' AS wallet_scope,
                'recharge_order' AS reference_type, l.order_id AS reference_id, NULL::text AS month_year,
                l.base_recharge_minor AS base_amount_minor, 0::numeric AS commission_percent,
                0::bigint AS commission_minor, 0::bigint AS taxable_minor, 0::bigint AS gst_minor, 0::bigint AS tds_minor,
                l.amount_minor, l.status, l.release_reason AS release_note, l.released_at, l.created_at,
                l.expires_at, l.multiplier,
                u.username, u.name AS user_name, u.gst_type,
                'seller_wallet_liens' AS source_table
         FROM seller_wallet_liens l
         JOIN users u ON u.id = l.seller_user_id
         ${sWhere}
         ORDER BY l.created_at DESC
         LIMIT 500`,
        sVals
      );
      rows.push(...r2.rows);
    } catch (_) {}

    rows.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
    const filtered = rows;

    let activeTotalMinor = 0n;
    let activeGstMinor = 0n;
    let activeDisputeMinor = 0n;
    try {
      const [hSum, sSum] = await Promise.all([
        db.query(
          `SELECT COALESCE(SUM(amount_minor), 0) AS total_active,
                  COALESCE(SUM(amount_minor) FILTER (WHERE hold_type IN ('p2a_seller_gst', 'p2a_buyer_gst')), 0) AS gst_active
           FROM lean_wallet_holds WHERE status = 'active'`
        ),
        db.query(
          `SELECT COALESCE(SUM(amount_minor), 0) AS dispute_active
           FROM seller_wallet_liens WHERE status = 'active'`
        ),
      ]);
      activeGstMinor = BigInt(hSum.rows[0]?.gst_active || 0);
      activeDisputeMinor = BigInt(sSum.rows[0]?.dispute_active || 0);
      activeTotalMinor = BigInt(hSum.rows[0]?.total_active || 0) + activeDisputeMinor;
    } catch (_) {}

    const userOptions = usersRes.rows.map((u) =>
      `<option value="${u.id}">${escapeHtml(u.name || u.username)} (@${escapeHtml(u.username)})${u.gst_type ? ` [${u.gst_type}]` : ''}</option>`
    ).join('');

    // Build All-Users Summary List (every active user + their current Lean Wallet balance & period entries)
    const userMap = new Map();
    for (const u of usersRes.rows || []) {
      const uid = String(u.id);
      if (search) {
        const sLower = search.toLowerCase();
        if (!String(u.username || '').toLowerCase().includes(sLower) && !String(u.name || '').toLowerCase().includes(sLower)) {
          continue;
        }
      }
      userMap.set(uid, {
        userId: uid,
        username: u.username,
        userName: u.name,
        gstType: u.gst_type || 'P2A',
        walletLeanMinor: BigInt(u.wallet_lean_minor || 0),
        totalMinor: 0n,
        activeMinor: 0n,
        count: 0,
      });
    }
    for (const r of filtered) {
      const uid = String(r.user_id);
      if (!userMap.has(uid)) continue;
      const uEntry = userMap.get(uid);
      const amt = BigInt(r.amount_minor || 0);
      uEntry.totalMinor += amt;
      if (r.status === 'active') uEntry.activeMinor += amt;
      uEntry.count += 1;
    }
    const userSummaryList = Array.from(userMap.values()).sort((a, b) => (b.walletLeanMinor > a.walletLeanMinor ? 1 : b.walletLeanMinor < a.walletLeanMinor ? -1 : 0));
    const userSummaryRowsHtml = userSummaryList.map((u, idx) => {
      const detailUrl = `/admin/payment/lean-wallet?month=${encodeURIComponent(monthFilter)}&status=${encodeURIComponent(statusFilter)}&type=${encodeURIComponent(typeFilter)}&userId=${encodeURIComponent(u.userId)}`;
      const displayLean = u.activeMinor > 0n ? u.activeMinor : u.walletLeanMinor;
      return `
        <tr style="cursor:pointer;" onclick="window.location='${detailUrl}'">
          <td class="text-center text-muted font-weight-bold">${idx + 1}</td>
          <td>
            <a href="${detailUrl}" class="font-weight-bold text-primary">${escapeHtml(u.userName || u.username)}</a>
            <small class="text-muted d-block">@${escapeHtml(u.username)} <span class="badge badge-light border">${escapeHtml(u.gstType)}</span></small>
          </td>
          <td class="text-center font-weight-bold">${u.count}</td>
          <td class="text-right font-weight-bold ${displayLean > 0n ? 'text-danger' : 'text-muted'}">₹${formatMinorUnits(displayLean)}</td>
          <td class="text-right font-weight-bold text-dark">₹${formatMinorUnits(u.totalMinor)}</td>
          <td class="text-center">
            <a href="${detailUrl}" class="btn btn-xs btn-outline-primary font-weight-bold">Open Ledger &rarr;</a>
          </td>
        </tr>`;
    }).join('');

    const rowsHtml = filtered.map((r, i) => {
      const isActive = r.status === 'active';
      const statusBadge = isActive
        ? '<span class="badge badge-warning text-dark">Active (Held)</span>'
        : (r.status === 'released' ? '<span class="badge badge-success">Released</span>' : '<span class="badge badge-secondary">Deducted</span>');
      let info = escapeHtml(r.release_note || '-');
      if (r.hold_type === 'p2a_seller_gst') {
        info = `Redeem: ₹${formatMinorUnits(r.base_amount_minor || 0)} | Comm: ₹${formatMinorUnits(r.commission_minor || 0)} | Taxable: ₹${formatMinorUnits(r.taxable_minor || 0)} | TDS (2%): ₹${formatMinorUnits(r.tds_minor || 0)}`;
      } else if (r.hold_type === 'p2a_buyer_gst') {
        info = `Billing: ₹${formatMinorUnits(r.base_amount_minor || 0)} | Comm (${Number(r.commission_percent || 0).toFixed(2)}%): ₹${formatMinorUnits(r.commission_minor || 0)} | Month: ${escapeHtml(r.month_year || '-')}`;
      } else if (r.hold_type === 'dispute' || r.hold_type === 'refund_penalty') {
        info = `Recharge: ₹${formatMinorUnits(r.base_amount_minor || 0)} (${Number(r.multiplier || 1).toFixed(1)}x)${r.expires_at ? ` · Exp: ${escapeHtml(formatDateTime(r.expires_at))}` : ''}`;
      }
      return `
        <tr>
          <td class="text-center font-weight-bold text-muted">${i + 1}</td>
          <td class="small font-monospace" style="white-space:nowrap;">${escapeHtml(formatDateTime(r.created_at))}</td>
          <td>
            <div class="font-weight-bold text-dark">${escapeHtml(r.user_name || r.username)}</div>
            <div class="small text-muted font-monospace">@${escapeHtml(r.username)} ${r.gst_type ? `<span class="badge badge-light border">${escapeHtml(r.gst_type)}</span>` : ''}</div>
          </td>
          <td>${typeBadge(r.hold_type)}<div class="small text-muted text-uppercase mt-1">${escapeHtml(r.wallet_scope || 'seller')}</div></td>
          <td class="small">${info}</td>
          <td class="text-right font-weight-bold font-monospace ${isActive ? 'text-danger' : 'text-muted'}" style="font-size:14px;">₹${formatMinorUnits(r.amount_minor || 0)}</td>
          <td class="text-center">${statusBadge}</td>
          <td class="text-center">
            ${isActive ? `
              <button type="button" class="btn btn-xs btn-success font-weight-bold btn-release-hold" data-id="${escapeHtml(r.id)}" data-source="${escapeHtml(r.source_table)}" data-amount="${formatMinorUnits(r.amount_minor || 0)}">
                <i class="fa fa-unlock mr-1"></i> Release
              </button>
            ` : `<span class="small text-muted">${r.released_at ? escapeHtml(formatDateTime(r.released_at)) : 'Closed'}</span>`}
          </td>
        </tr>
      `;
    }).join('');

    const html = `<!DOCTYPE html>
<html lang="en" dir="ltr">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Lean Wallet Management - Exchange Admin</title>
  <link rel="stylesheet" href="/assets/plugins/bootstrap/css/bootstrap.css">
  <link rel="stylesheet" href="/assets/css/style.css">
  <link rel="stylesheet" href="/assets/css/dark.css">
  <link rel="stylesheet" href="/assets/css/skins.css">
  <link rel="stylesheet" href="/assets/css/icons.css">
  <style>
    body { background:#f1f5f9; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; }
    .page-container { padding: 16px 20px 50px; }
    .btn-xs { padding: 3px 9px; font-size: 11px; border-radius: 4px; }
  </style>
</head>
<body>
<div class="page">
  <div class="page-main">
    ${renderAdminNavigation('/admin/payment/lean-wallet')}
    <div class="page-container">
      <div class="d-flex justify-content-between align-items-center flex-wrap gap-2 mb-3">
        <div>
          <h4 class="font-weight-bold text-dark mb-1"><i class="fa fa-lock text-warning mr-2"></i> Lean Wallet Holds &amp; Releases</h4>
          <div class="small text-muted">View, place manual holds, and manually release Seller/Buyer GST &amp; dispute holds across users.</div>
        </div>
        <button type="button" class="btn btn-sm btn-warning font-weight-bold text-dark" data-toggle="modal" data-target="#manualHoldModal">
          <i class="fa fa-plus-circle mr-1"></i> Add Manual Lean Hold
        </button>
      </div>

      <div class="row mb-3">
        <div class="col-md-4 mb-2"><div class="card border-left border-warning p-3"><div class="small font-weight-bold text-muted text-uppercase">Total Active Lean Holds</div><h3 class="mb-0 text-warning font-monospace font-weight-bold">₹${formatMinorUnits(activeTotalMinor)}</h3></div></div>
        <div class="col-md-4 mb-2"><div class="card border-left border-primary p-3"><div class="small font-weight-bold text-muted text-uppercase">Active P2A GST Holds</div><h3 class="mb-0 text-primary font-monospace font-weight-bold">₹${formatMinorUnits(activeGstMinor)}</h3></div></div>
        <div class="col-md-4 mb-2"><div class="card border-left border-danger p-3"><div class="small font-weight-bold text-muted text-uppercase">Active Dispute &amp; Penalty Holds</div><h3 class="mb-0 text-danger font-monospace font-weight-bold">₹${formatMinorUnits(activeDisputeMinor)}</h3></div></div>
      </div>

      <div id="leanAlert" class="alert" style="display:none;"></div>

      <div class="card shadow-sm border-0 mb-3">
        <div class="card-body py-2 px-3">
          <form method="GET" action="/admin/payment/lean-wallet" class="form-inline flex-wrap" style="gap:10px;">
            <input type="month" name="month" class="form-control form-control-sm" value="${monthFilter === 'all' ? '' : escapeHtml(monthFilter)}" title="Select Month">
            <input type="text" name="search" class="form-control form-control-sm" placeholder="Username / Name..." value="${escapeHtml(search)}">
            <select name="type" class="form-control form-control-sm">
              <option value="all"${typeFilter === 'all' ? ' selected' : ''}>All Categories</option>
              <option value="p2a_seller_gst"${typeFilter === 'p2a_seller_gst' ? ' selected' : ''}>P2A Seller GST</option>
              <option value="p2a_buyer_gst"${typeFilter === 'p2a_buyer_gst' ? ' selected' : ''}>P2A Buyer GST</option>
              <option value="dispute"${typeFilter === 'dispute' ? ' selected' : ''}>Pending Complaint</option>
              <option value="refund_penalty"${typeFilter === 'refund_penalty' ? ' selected' : ''}>Refund Retention</option>
              <option value="admin_hold"${typeFilter === 'admin_hold' ? ' selected' : ''}>Admin Manual Hold</option>
            </select>
            <select name="status" class="form-control form-control-sm">
              <option value="active"${statusFilter === 'active' ? ' selected' : ''}>Active (Held)</option>
              <option value="released"${statusFilter === 'released' ? ' selected' : ''}>Released</option>
              <option value="deducted"${statusFilter === 'deducted' ? ' selected' : ''}>Deducted</option>
              <option value="all"${statusFilter === 'all' ? ' selected' : ''}>All Statuses</option>
            </select>
            <button type="submit" class="btn btn-sm btn-primary font-weight-bold">Filter</button>
            <a href="/admin/payment/lean-wallet" class="btn btn-sm btn-outline-secondary">Reset</a>
            <a href="/admin/payment/lean-wallet?month=all&status=${encodeURIComponent(statusFilter)}&type=${encodeURIComponent(typeFilter)}" class="btn btn-sm btn-outline-info">All Months</a>
          </form>
        </div>
      </div>

      ${!selectedUserId ? `
      <div class="card shadow-sm border-0 mb-3">
        <div class="card-header bg-white py-2 d-flex justify-content-between align-items-center">
          <h6 class="mb-0 font-weight-bold text-dark"><i class="fa fa-users text-primary mr-1"></i> Users Lean Wallet Summary (${monthFilter === 'all' ? 'All Months' : escapeHtml(monthFilter)})</h6>
          <small class="text-muted">Click any user to view full date-wise billing/redeem/complaint lean details</small>
        </div>
        <div class="table-responsive">
          <table class="table table-bordered table-sm table-hover mb-0">
            <thead class="thead-light">
              <tr>
                <th class="text-center">#</th>
                <th>User</th>
                <th class="text-center">Entries</th>
                <th class="text-right">Active Lean</th>
                <th class="text-right">Total Lean</th>
                <th class="text-center">Action</th>
              </tr>
            </thead>
            <tbody>
              ${userSummaryRowsHtml || '<tr><td colspan="6" class="text-center py-4 text-muted font-weight-bold">No users have Lean Wallet holds for this filter.</td></tr>'}
            </tbody>
          </table>
        </div>
      </div>
      ` : `
      <div class="alert alert-info py-2 px-3 d-flex justify-content-between align-items-center mb-3">
        <span><strong>Showing Detailed Lean Report for Selected User</strong> (${monthFilter === 'all' ? 'All Months' : escapeHtml(monthFilter)})</span>
        <a href="/admin/payment/lean-wallet?month=${encodeURIComponent(monthFilter)}&status=${encodeURIComponent(statusFilter)}&type=${encodeURIComponent(typeFilter)}" class="btn btn-sm btn-light border font-weight-bold">&larr; Back to All Users</a>
      </div>
      `}

      <div class="card shadow-sm border-0" ${!selectedUserId ? 'style="display:none;"' : ''}>
        <div class="table-responsive">
          <table class="table table-bordered table-sm table-hover mb-0">
            <thead class="thead-light">
              <tr>
                <th class="text-center">#</th>
                <th>Created At</th>
                <th>User</th>
                <th>Category</th>
                <th>Calculation / Reason</th>
                <th class="text-right">Amount</th>
                <th class="text-center">Status</th>
                <th class="text-center">Action</th>
              </tr>
            </thead>
            <tbody>
              ${rowsHtml || '<tr><td colspan="8" class="text-center py-4 text-muted font-weight-bold">No matching Lean Wallet holds found.</td></tr>'}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  </div>
</div>

<div class="modal fade" id="manualHoldModal" tabindex="-1" aria-hidden="true">
  <div class="modal-dialog">
    <div class="modal-content">
      <form id="manualHoldForm">
        <div class="modal-header bg-light">
          <h5 class="modal-title font-weight-bold">Hold Balance in User Lean Wallet</h5>
          <button type="button" class="close" data-dismiss="modal">&times;</button>
        </div>
        <div class="modal-body">
          <div class="form-group">
            <label class="small font-weight-bold">Select User *</label>
            <select id="holdUserId" class="form-control form-control-sm" required>
              <option value="">Choose user...</option>
              ${userOptions}
            </select>
          </div>
          <div class="form-row">
            <div class="col-6 form-group">
              <label class="small font-weight-bold">Wallet Scope *</label>
              <select id="holdScope" class="form-control form-control-sm">
                <option value="seller">Seller Wallet</option>
                <option value="buyer">Buyer Wallet</option>
                <option value="general">General (Both)</option>
              </select>
            </div>
            <div class="col-6 form-group">
              <label class="small font-weight-bold">Hold Amount (₹) *</label>
              <input type="number" step="0.01" min="0.01" id="holdAmount" class="form-control form-control-sm" required placeholder="0.00">
            </div>
          </div>
          <div class="form-group mb-0">
            <label class="small font-weight-bold">Reason / Note *</label>
            <input type="text" id="holdReason" class="form-control form-control-sm" required maxlength="200" placeholder="Reason for holding amount">
          </div>
        </div>
        <div class="modal-footer bg-light">
          <button type="button" class="btn btn-sm btn-secondary" data-dismiss="modal">Cancel</button>
          <button type="submit" class="btn btn-sm btn-warning font-weight-bold text-dark" id="btnSaveHold">Hold Amount</button>
        </div>
      </form>
    </div>
  </div>
</div>

<script src="/assets/js/jquery-3.5.1.min.js"></script>
<script src="/assets/plugins/bootstrap/js/bootstrap.min.js"></script>
<script src="/auth-client.js"></script>
<script>
  const alertEl = document.getElementById('leanAlert');
  document.getElementById('manualHoldForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = document.getElementById('btnSaveHold');
    btn.disabled = true;
    try {
      const res = await fetch('/api/admin/lean-wallet/hold', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({
          userId: document.getElementById('holdUserId').value,
          walletScope: document.getElementById('holdScope').value,
          amount: document.getElementById('holdAmount').value,
          reason: document.getElementById('holdReason').value,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to hold balance');
      window.location.reload();
    } catch (err) {
      alertEl.className = 'alert alert-danger font-weight-bold';
      alertEl.textContent = err.message;
      alertEl.style.display = 'block';
      btn.disabled = false;
    }
  });

  document.querySelectorAll('.btn-release-hold').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!window.confirm('Release held amount ₹' + btn.dataset.amount + ' from user Lean Wallet?')) return;
      const reasonInput = window.prompt('Release note / reason (optional):', 'Manually released by Admin (GST Input Credit / Verified)');
      if (reasonInput === null) return;
      const reason = reasonInput.trim() || 'Manually released by Admin';
      btn.disabled = true;
      try {
        const res = await fetch('/api/admin/lean-wallet/release', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({
            id: btn.dataset.id,
            sourceTable: btn.dataset.source,
            reason,
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed to release hold');
        window.location.reload();
      } catch (err) {
        alertEl.className = 'alert alert-danger font-weight-bold';
        alertEl.textContent = err.message;
        alertEl.style.display = 'block';
        btn.disabled = false;
      }
    });
  });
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
    response.end(await addPanelChrome(html, { role: 'admin', currentPath: '/admin/payment/lean-wallet' }));
  }

  async function handleAdminCreateLeanHold(request, response, admin) {
    checkSameOrigin(request);
    if (!admin || admin.role !== 'admin') throw httpError('admin access required', 403);
    const input = await readJson(request);
    const userId = String(input.userId || '').trim();
    const walletScope = String(input.walletScope || 'seller').trim().toLowerCase();
    const amtStr = String(input.amount ?? '').trim();
    const reason = String(input.reason || 'Manual hold by Admin').trim().slice(0, 255);
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(userId)) {
      throw httpError('Valid User ID is required.', 400);
    }
    if (!['seller', 'buyer', 'general'].includes(walletScope)) {
      throw httpError('Invalid wallet scope. Must be seller, buyer, or general.', 400);
    }
    if (!/^\d+(\.\d{1,2})?$/.test(amtStr)) {
      throw httpError('Enter a valid positive amount (max 2 decimal places).', 400);
    }
    const [wPart, fPart = ''] = amtStr.split('.');
    const amountMinor = (BigInt(wPart) * 100n) + BigInt(fPart.padEnd(2, '0'));
    if (amountMinor <= 0n || amountMinor > 1000000000n) {
      throw httpError('Hold amount must be between ₹0.01 and ₹1,00,00,000.00.', 400);
    }

    const client = await db.connect();
    try {
      await client.query('BEGIN');
      const uChk = await client.query("SELECT id FROM users WHERE id = $1 AND role = 'user' AND deleted_at IS NULL", [userId]);
      if (!uChk.rowCount) throw httpError('Active user not found.', 404);
      await client.query("INSERT INTO wallets (user_id, currency) VALUES ($1, 'INR') ON CONFLICT (user_id, currency) DO NOTHING", [userId]);
      const res = await createAdminLeanHold(client, { userId, walletScope, amountMinor, reason, adminId: admin.id });
      await client.query('COMMIT');
      sendJson(response, 200, { ok: true, holdId: res.holdId, totalLeanMinor: res.totalLeanMinor.toString(), message: 'Amount held in user Lean Wallet.' });
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  }

  async function handleAdminReleaseLeanHold(request, response, admin) {
    checkSameOrigin(request);
    if (!admin || admin.role !== 'admin') throw httpError('admin access required', 403);
    const input = await readJson(request);
    const holdId = String(input.id || '').trim();
    const sourceTable = String(input.sourceTable || 'lean_wallet_holds').trim();
    const reason = String(input.reason || 'Manually released by Admin').trim().slice(0, 255);
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(holdId)) {
      throw httpError('Valid Hold ID is required.', 400);
    }
    if (!['lean_wallet_holds', 'seller_wallet_liens'].includes(sourceTable)) {
      throw httpError('Invalid hold source table.', 400);
    }

    const client = await db.connect();
    try {
      await client.query('BEGIN');
      const released = await releaseSingleLeanHold(client, { holdId, sourceTable, releasedBy: admin.id, reason });
      if (!released) throw httpError('Active hold record not found or already released.', 404);
      await client.query('COMMIT');
      sendJson(response, 200, { ok: true, releasedMinor: released.amountMinor.toString(), message: 'Lean Wallet hold released successfully.' });
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  }

  return { sendAdminLeanWalletPage, handleAdminCreateLeanHold, handleAdminReleaseLeanHold };
};
