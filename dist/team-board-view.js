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

  function renderEntry(entry) {
    const fields = Object.entries(entry).map(([key, value]) =>
      `<strong>${esc(key)}</strong> ${esc(value)}`);
    return '<p>' + fields.join(' · ') + '</p>';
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
          <strong>🟢 LIVE:</strong> Bảng hợp lệ, dữ liệu còn hạn.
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
              <span>Scope: <code>${esc(t.scope.join(', '))}</code></span>
              <span>Lease: ${t.leaseUntil ? esc(t.leaseUntil) + (t.leaseExpired ? ' (Hết hạn)' : '') : 'N/A'}</span>
              <span>ACK: ${t.ackCoverage.length ? esc(t.ackCoverage.join(', ')) : 'Chưa có'}</span>
              ${(t.unblocks || []).map(e => `<p>Gỡ chặn · ${esc(e.by)} · ${esc(e.at)} · ${esc(e.reason)}</p>`).join('')}
              ${t.handoff ? renderEntry(t.handoff) : ''}
              ${(t.entries || []).map(renderEntry).join('')}
            </div>
          </li>`).join('')}
        </ul>
      </div>`).join('');

    return `${banner}${meta}
      <div class="team-section"><h3>Thành viên đội Muse</h3>${membersHtml}</div>
      <div class="team-section"><h3>Công việc theo trạng thái</h3>${groups || '<p class="team-empty">Chưa có công việc nào.</p>'}</div>`;
  }

  return { renderTeamBoardHtml };
});
