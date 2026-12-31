(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.renderTeamBoardHtml = factory().renderTeamBoardHtml;
  }
})(typeof self !== 'undefined' ? self : this, function () {
  function esc(val) {
    return String(val ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function renderTeamBoardHtml(state) {
    if (!state || !state.ok) {
      const msg = (state && state.error) ? state.error : 'Không thể tải dữ liệu bảng điều phối.';
      return `<div class="team-banner team-banner-error" role="alert">
        <strong>⛔ Lỗi bảng điều phối (Chế độ khóa an toàn):</strong> ${esc(msg)}
      </div>`;
    }

    const banner = state.blocked
      ? `<div class="team-banner team-banner-blocked" role="alert">
          <strong>🔒 ĐANG KHÓA GHI (Fail-closed):</strong>
          <ul>${(state.blockReasons || []).map((r) => `<li>${esc(r)}</li>`).join('')}</ul>
        </div>`
      : `<div class="team-banner team-banner-live">
          <strong>🟢 LIVE:</strong> Bảng hợp lệ, dữ liệu còn hạn, chỉ đọc (Read-only).
        </div>`;

    const meta = `<div class="team-meta">
      <span><strong>Nguồn duy nhất:</strong> <code>${esc(state.source?.label || 'missing')}</code> ${state.source?.ok ? '✅' : '⛔'}</span>
      <span><strong>Revision:</strong> ${esc(state.version ?? 'N/A')}</span>
      <span><strong>Hạn tươi (freshUntil):</strong> ${state.freshUntil ? esc(new Date(state.freshUntil).toISOString()) : 'N/A'}</span>
    </div>`;

    const membersHtml = (state.agents || []).length
      ? `<table class="team-table">
          <thead><tr><th>Thành viên (chuẩn hóa)</th><th>Vai trò</th><th>Board ACK (riêng biệt)</th><th>Heartbeat / Liveness (riêng biệt)</th></tr></thead>
          <tbody>
            ${state.agents.map((a) => `<tr>
              <td><code>${esc(a.id)}</code></td>
              <td>${esc(a.role)}</td>
              <td>${a.ack?.acked ? `✅ Đã ACK v${esc(a.ack.version)} (${a.ack.taskIds.length} task)` : '⏳ Chưa ACK'}</td>
              <td>${a.heartbeat?.alive ? '💓 Đang hoạt động (Alive)' : '💤 Không có heartbeat'}</td>
            </tr>`).join('')}
          </tbody>
        </table>`
      : '<p class="team-empty">Chưa có thành viên nào.</p>';

    const groups = Object.entries(state.tasksByStatus || {})
      .filter(([, list]) => Array.isArray(list) && list.length > 0)
      .map(([status, list]) => `<div class="team-status-group">
        <h4>${esc(status)} (${list.length})</h4>
        <ul class="team-task-list">
          ${list.map((t) => `<li class="team-task-item">
            <strong>${esc(t.id)}</strong> — ${esc(t.title)}
            <div class="team-task-meta">
              <span>Owner: <code>${esc(t.owner || 'unassigned')}</code></span>
              <span>Lease: ${t.leaseUntil ? esc(t.leaseUntil) + (t.leaseExpired ? ' (Hết hạn)' : '') : 'N/A'}</span>
              <span>ACK: ${t.ackCoverage.length ? esc(t.ackCoverage.join(', ')) : 'Chưa có'}</span>
            </div>
            ${status === 'blocked' ? `<div class="team-unblock-row" style="margin-top:8px;display:flex;gap:8px;flex-wrap:wrap;">
              <input type="text" id="teamUnblockReason-${esc(t.id)}" placeholder="Lý do gỡ vướng..." ${state.blocked ? 'disabled' : ''} />
              <button type="button" class="btn-secondary" onclick="unblockTeamTask('${esc(t.id)}')" ${state.blocked ? 'disabled' : ''}>🔓 Gỡ vướng</button>
            </div>` : ''}
          </li>`).join('')}
        </ul>
      </div>`).join('');

    const ledgerHtml = Array.isArray(state.ledgerTail) && state.ledgerTail.length
      ? `<ul class="team-ledger-list">${state.ledgerTail.map((e) => `<li>#${esc(e.seq)} [v${esc(e.revision)}] <code>${esc(e.actor)}</code> <strong>${esc(e.action)}</strong> ${esc(e.taskId || '')} ${e.note ? `— ${esc(e.note)}` : ''}</li>`).join('')}</ul>`
      : '<p class="team-empty">Chưa có nhật ký ledger.</p>';

    const dis = state.blocked ? 'disabled' : '';
    const allTasks = Object.values(state.tasksByStatus || {}).flat();
    const taskOpts = allTasks.map((t) => `<option value="${esc(t.id)}">${esc(t.id)} (${esc(t.status)})</option>`).join('');
    const actionPanel = `<div class="team-section team-action-panel" data-expected-revision="${esc(state.version ?? '')}">
      <h3>⚡ Bảng thao tác điều phối (expectedRevision: ${esc(state.version ?? 'N/A')})</h3>
      <div class="team-identity-lock" style="margin-bottom:10px;display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
        <label><strong>Danh tính khóa phiên:</strong></label>
        <select id="teamActorSelect">
          <option value="muse.mrbit">muse.mrbit (team_lead)</option>
          <option value="muse.h">muse.h (member)</option>
          <option value="muse.sro">muse.sro (member)</option>
        </select>
        <button type="button" id="btnLockTeamIdentity" class="btn-secondary" onclick="toggleTeamIdentityLock()">🔒 Khóa danh tính</button>
        <span id="teamActionResult" class="team-action-result"></span>
      </div>
      <div class="team-forms-grid" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:10px;">
        <div class="team-form-card"><strong>Tạo Brief</strong>
          <input id="briefId" placeholder="ID (vd: T-006)" ${dis} />
          <input id="briefGoal" placeholder="Mục tiêu (goal)" ${dis} />
          <input id="briefScope" placeholder="Scope (vd: api/,public/)" ${dis} />
          <input id="briefAcceptance" placeholder="Tiêu chí nghiệm thu" ${dis} />
          <input id="briefEvidence" placeholder="Bằng chứng yêu cầu" ${dis} />
          <button type="button" class="btn-secondary" onclick="submitTeamAction('brief')" ${dis}>➕ Tạo Brief</button>
        </div>
        <div class="team-form-card"><strong>ACK &amp; Heartbeat</strong>
          <input id="ackTaskIds" placeholder="Task IDs (vd: T-003,T-005)" ${dis} />
          <button type="button" class="btn-secondary" onclick="submitTeamAction('ack')" ${dis}>✅ Gửi ACK</button>
          <button type="button" class="btn-secondary" onclick="submitTeamAction('heartbeat')" ${dis}>💓 Gửi Heartbeat</button>
        </div>
        <div class="team-form-card"><strong>Claim / Báo vướng / Gỡ vướng</strong>
          <select id="actionTaskId" ${dis}>${taskOpts}</select>
          <input id="claimScope" placeholder="Scope claim (tùy chọn)" ${dis} />
          <input id="claimLease" type="number" value="120" min="1" ${dis} />
          <button type="button" class="btn-secondary" onclick="submitTeamAction('claim')" ${dis}>📌 Claim</button>
          <input id="actionReason" placeholder="Lý do vướng / gỡ vướng" ${dis} />
          <button type="button" class="btn-secondary" onclick="submitTeamAction('block')" ${dis}>🚧 Báo vướng</button>
          <button type="button" class="btn-secondary" onclick="submitTeamAction('unblock')" ${dis}>🔓 Gỡ vướng</button>
        </div>
        <div class="team-form-card"><strong>Cross-Review Verdict</strong>
          <select id="verdictType" ${dis}><option value="approve">approve</option><option value="request_changes">request_changes</option><option value="block">block</option></select>
          <input id="verdictEvidence" placeholder="Bằng chứng review (bắt buộc)" ${dis} />
          <button type="button" class="btn-secondary" onclick="submitTeamAction('verdict')" ${dis}>📝 Gửi Verdict</button>
          <button type="button" class="btn-secondary" onclick="submitTeamAction('confirm_done')" ${dis}>🏁 Lead Confirm Done</button>
        </div>
      </div>
    </div>`;

    return `${banner}${meta}${actionPanel}
      <div class="team-section"><h3>Thành viên đội Muse</h3>${membersHtml}</div>
      <div class="team-section"><h3>Công việc theo trạng thái</h3>${groups || '<p class="team-empty">Chưa có công việc nào.</p>'}</div>
      <div class="team-section"><h3>Nhật ký Ledger gần nhất</h3>${ledgerHtml}</div>`;
  }

  return { renderTeamBoardHtml };
});
