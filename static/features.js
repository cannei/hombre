/* ─── Features added for Honcho v3.7.0: Dreams, Search, Configuration, Session peers ───
 * Loaded after app.js; relies on its globals (App, Modal).
 * Every Honcho call goes through App.api -> /api/* -> Hombre's proxy -> /v3/*.
 */

const esc = (s) => App.escapeHtml(String(s ?? ''));
const escA = (s) => App.escapeAttr(String(s ?? ''));

const NoWorkspace = (el) => {
  el.innerHTML = '<div class="empty-state"><h3>No workspace selected</h3></div>';
};

/* ═════════════════════════ Dreams ═════════════════════════ */
const DreamsTab = {
  page: 1,
  size: 15,
  filterObserver: '',
  _poll: null,

  statusBadge(s) {
    const cls = s === 'completed' ? 'badge-green' : 'badge-accent';
    const color = (s === 'failed' || s === 'interrupted') ? 'style="background:var(--destructive-bg,rgba(220,60,60,.15));color:var(--destructive)"' : '';
    return `<span class="badge ${cls}" ${color}>${esc(s)}</span>`;
  },

  async render(el) {
    const ws = App.state.workspace;
    if (!ws) return NoWorkspace(el);
    this.page = 1;
    this.filterObserver = '';
    const peers = App.state.peers;
    const peerOpts = (blank) => `<option value="">${esc(blank)}</option>` +
      peers.map(p => `<option value="${escA(p.id)}">${esc(p.id)}</option>`).join('');

    el.innerHTML = `
      <div class="tab-header">
        <h2>Dreams</h2>
        <p>Background consolidation runs: what each one created, removed and changed on the peer card</p>
      </div>
      <div class="card" style="margin-bottom:16px">
        <div class="card-header"><div><div class="card-title">Run a dream</div>
          <div class="card-subtitle">"Card refresh" only rewrites the peer card. "Omni" reasons over conclusions and may skip the card.</div></div></div>
        <div class="search-bar" style="flex-wrap:wrap">
          <select class="input" id="dream-observer" aria-label="Observer peer" style="max-width:200px">${peerOpts('Observer peer…')}</select>
          <select class="input" id="dream-observed" aria-label="Observed peer" style="max-width:200px">${peerOpts('About: itself')}</select>
          <select class="input" id="dream-type" aria-label="Dream type" style="max-width:180px">
            <option value="card_refresh">Card refresh</option>
            <option value="omni">Omni (full)</option>
          </select>
          <label class="text-xs text-muted" style="display:flex;align-items:center;gap:6px">
            <input type="checkbox" id="dream-rebuild"> Rebuild card from conclusions</label>
          <button class="btn btn-primary" id="dream-run">Run dream</button>
        </div>
        <div class="search-bar mt-2" style="flex-wrap:wrap;padding-top:10px;border-top:1px solid var(--border)">
          <label class="text-xs text-muted" style="display:flex;align-items:center;gap:6px">
            <input type="checkbox" id="dream-all-ws"> All workspaces</label>
          <button class="btn btn-ghost btn-sm" id="dream-run-missing">Run for peers without a card</button>
          <button class="btn btn-ghost btn-sm" id="dream-run-all">Run for all peers</button>
        </div>
      </div>
      <div class="search-bar">
        <select class="input" id="dream-filter" aria-label="Filter by observer" style="max-width:240px">${peerOpts('All observers')}</select>
        <button class="btn btn-ghost" id="dream-refresh">Refresh</button>
        <span class="text-xs text-muted" id="dream-total"></span>
      </div>
      <div id="dream-list"><div class="loading-overlay"><div class="spinner"></div> Loading…</div></div>
    `;

    document.getElementById('dream-filter').addEventListener('change', (e) => {
      this.filterObserver = e.target.value; this.page = 1; this.load();
    });
    document.getElementById('dream-refresh').addEventListener('click', () => this.load());
    document.getElementById('dream-run').addEventListener('click', () => this.run());
    document.getElementById('dream-run-missing').addEventListener('click', () => this.runBatch(true));
    document.getElementById('dream-run-all').addEventListener('click', () => {
      const allWs = document.getElementById('dream-all-ws').checked;
      const scope = allWs ? 'all workspaces' : `workspace "${App.state.workspace?.id}"`;
      Modal.confirm('Run dreams for all peers', `Schedule dreams for every observed peer in ${scope}?`, async () => {
        Modal.close();
        await this.runBatch(false);
      }, 'Run');
    });
    await this.load();
  },

  async run() {
    const ws = App.state.workspace;
    const observer = document.getElementById('dream-observer').value;
    if (!observer) { App.toast('Choose an observer peer', 'warning'); return; }
    const observed = document.getElementById('dream-observed').value;
    const dreamType = document.getElementById('dream-type').value;
    const rebuild = document.getElementById('dream-rebuild').checked;
    const btn = document.getElementById('dream-run');
    btn.disabled = true;
    try {
      await App.api('sync/trigger', {
        body: {
          workspace_id: ws.id, observer, observed: observed || undefined,
          dream_type: dreamType, rebuild: rebuild && dreamType === 'card_refresh',
        },
      });
      App.toast('Dream scheduled', 'success');
      this.page = 1;
      setTimeout(() => this.load(), 1500);
    } catch (e) {
      App.toast(`Failed: ${e.message}`, 'error');
    } finally {
      btn.disabled = false;
    }
  },

  async runBatch(onlyMissing) {
    const ws = App.state.workspace;
    const dreamType = document.getElementById('dream-type').value;
    const rebuild = document.getElementById('dream-rebuild').checked;
    const allWs = document.getElementById('dream-all-ws').checked;
    const btnMissing = document.getElementById('dream-run-missing');
    const btnAll = document.getElementById('dream-run-all');
    btnMissing.disabled = true;
    btnAll.disabled = true;
    try {
      const res = await App.api('sync/trigger-batch', {
        body: {
          workspace_id: allWs ? undefined : ws.id,
          dream_type: dreamType,
          rebuild,
          only_missing_cards: onlyMissing,
        },
      });
      const errNote = res.errors?.length ? `, ${res.errors.length} error(s)` : '';
      App.toast(`Scheduled ${res.scheduled_count}, skipped ${res.skipped_count}${errNote}`, res.errors?.length ? 'warning' : 'success');
      this.page = 1;
      setTimeout(() => this.load(), 1500);
    } catch (e) {
      App.toast(`Batch failed: ${e.message}`, 'error');
    } finally {
      btnMissing.disabled = false;
      btnAll.disabled = false;
    }
  },

  async load() {
    const ws = App.state.workspace;
    const box = document.getElementById('dream-list');
    if (!box || !ws) return;
    clearTimeout(this._poll);
    const request = this._request = {}; // a newer load makes this one's answer stale
    const body = {};
    if (this.filterObserver) body.observer_id = this.filterObserver;
    let data;
    try {
      data = await App.api(`workspaces/${ws.id}/dreams/list?page=${this.page}&size=${this.size}`, { body });
    } catch (e) {
      if (this._request !== request) return;
      const msg = (e.status === 404 || e.status === 405 || e.status === 501)
        ? 'Dreams are not supported by the connected Honcho server version.'
        : `Failed to load dreams: ${esc(e.message)}`;
      box.innerHTML = `<div class="text-sm text-muted">${msg}</div>`;
      return;
    }
    if (this._request !== request || !box.isConnected) return;
    const items = data.items || [];
    const totalEl = document.getElementById('dream-total');
    if (totalEl) totalEl.textContent = `${data.total ?? items.length} run${data.total === 1 ? '' : 's'}`;
    if (items.length === 0) {
      box.innerHTML = '<div class="empty-state"><h3>No dreams yet</h3><p>Dreams run automatically after enough new conclusions, or run one above.</p></div>';
      return;
    }
    const dur = (r) => {
      if (!r.finished_at) return r.status === 'running' ? 'running…' : '—';
      const sec = Math.max(0, Math.round((new Date(r.finished_at) - new Date(r.started_at)) / 1000));
      return sec < 60 ? `${sec}s` : `${Math.floor(sec / 60)}m ${sec % 60}s`;
    };
    box.innerHTML = `
      <div class="table-wrap"><table>
        <thead><tr><th>Started</th><th>Observer → Observed</th><th>Type</th><th>Status</th>
          <th>Created</th><th>Removed</th><th>Card</th><th>Time</th></tr></thead>
        <tbody>
          ${items.map(r => `
            <tr class="clickable" data-run="${escA(r.id)}">
              <td class="mono">${esc(App.formatDateTime(r.started_at))}</td>
              <td><code>${esc(r.observer_id)}</code> → <code>${esc(r.observed_id)}</code></td>
              <td>${esc(r.dream_type || '—')}<div class="text-xs text-muted">${esc(r.trigger_reason || '')}</div></td>
              <td>${this.statusBadge(r.status)}</td>
              <td class="mono">+${esc(r.created_count)}</td>
              <td class="mono">−${esc(r.removed_count)}</td>
              <td>${r.peer_card_updated ? '<span class="badge badge-green">updated</span>' : '<span class="text-muted">—</span>'}</td>
              <td class="mono">${esc(dur(r))}</td>
            </tr>
            <tr class="hidden" id="dream-detail-${escA(r.id)}"><td colspan="8"><div class="expand-content"></div></td></tr>`).join('')}
        </tbody></table></div>
      ${data.pages > 1 ? `<div class="flex gap-2 mt-3" style="align-items:center">
          <button class="btn btn-ghost btn-sm" id="dream-prev" ${this.page <= 1 ? 'disabled' : ''}>Prev</button>
          <span class="text-xs text-muted">Page ${esc(data.page)} of ${esc(data.pages)}</span>
          <button class="btn btn-ghost btn-sm" id="dream-next" ${this.page >= data.pages ? 'disabled' : ''}>Next</button></div>` : ''}
    `;
    box.querySelectorAll('tr[data-run]').forEach(tr =>
      tr.addEventListener('click', () => this.toggleDetail(tr.dataset.run)));
    document.getElementById('dream-prev')?.addEventListener('click', () => { this.page--; this.load(); });
    document.getElementById('dream-next')?.addEventListener('click', () => { this.page++; this.load(); });

    // Keep refreshing while anything is still running.
    if (items.some(r => r.status === 'running')) {
      this._poll = setTimeout(() => {
        if (document.getElementById('dream-list')) this.load();
      }, 5000);
    }
  },

  async toggleDetail(runId) {
    const row = document.getElementById(`dream-detail-${runId}`);
    if (!row) return;
    if (!row.classList.contains('hidden')) { row.classList.add('hidden'); return; }
    row.classList.remove('hidden');
    const box = row.querySelector('.expand-content');
    box.innerHTML = '<div class="loading-overlay"><div class="spinner"></div></div>';
    const ws = App.state.workspace;
    try {
      const d = await App.api(`workspaces/${ws.id}/dreams/${runId}`, { method: 'GET' });
      const created = d.created || [];
      const removed = d.removed || [];
      const level = (l) => l ? `<span class="badge badge-accent">${esc(l)}</span> ` : '';
      let html = '';
      html += `<div class="text-xs font-medium text-muted mb-2">Created (${created.length})</div>`;
      html += created.length
        ? `<div class="peer-card-list">${created.map(c => `<div class="peer-card-item">${level(c.conclusion?.level)}${esc(c.conclusion?.content ?? '(content unavailable)')}${c.specialist ? ` <span class="text-xs text-muted">· ${esc(c.specialist)}</span>` : ''}</div>`).join('')}</div>`
        : '<div class="text-sm text-muted">Nothing created</div>';
      html += `<div class="text-xs font-medium text-muted mb-2 mt-3">Removed (${removed.length})</div>`;
      html += removed.length
        ? `<div class="peer-card-list">${removed.map(c => `<div class="peer-card-item" style="text-decoration:line-through;opacity:.8">${level(c.level)}${esc(c.content)}</div>`).join('')}</div>`
        : '<div class="text-sm text-muted">Nothing removed</div>';
      if (d.peer_card) {
        const before = d.peer_card.before || [];
        const after = d.peer_card.after || [];
        const added = after.filter(x => !before.includes(x));
        const gone = before.filter(x => !after.includes(x));
        html += '<div class="text-xs font-medium text-muted mb-2 mt-3">Peer card change</div><div class="peer-card-list">';
        html += added.map(x => `<div class="peer-card-item" style="border-color:var(--green)">+ ${esc(x)}</div>`).join('');
        html += gone.map(x => `<div class="peer-card-item" style="text-decoration:line-through;opacity:.8">− ${esc(x)}</div>`).join('');
        const same = after.filter(x => before.includes(x));
        html += same.map(x => `<div class="peer-card-item">${esc(x)}</div>`).join('');
        html += '</div>';
      }
      box.innerHTML = html;
    } catch (e) {
      box.innerHTML = `<div class="text-sm text-muted">Failed to load run: ${esc(e.message)}</div>`;
    }
  },
};

/* ═════════════════════════ Search ═════════════════════════ */
const SearchTab = {
  render(el) {
    const ws = App.state.workspace;
    if (!ws) return NoWorkspace(el);
    el.innerHTML = `
      <div class="tab-header"><h2>Search</h2><p>Search messages across the workspace, a peer or a session</p></div>
      <div class="search-bar" style="flex-wrap:wrap">
        <select class="input" id="search-scope" aria-label="Scope" style="max-width:160px">
          <option value="workspace">Workspace</option><option value="peer">Peer</option><option value="session">Session</option>
        </select>
        <select class="input hidden" id="search-peer" aria-label="Peer" style="max-width:200px">
          ${App.state.peers.map(p => `<option value="${escA(p.id)}">${esc(p.id)}</option>`).join('')}</select>
        <select class="input hidden" id="search-session" aria-label="Session" style="max-width:200px">
          ${App.state.sessions.map(s => `<option value="${escA(s.id)}">${esc(s.id)}</option>`).join('')}</select>
        <input type="text" class="input" id="search-query" placeholder="Search messages…" aria-label="Search query">
        <select class="input" id="search-limit" aria-label="Limit" style="max-width:100px">
          <option>10</option><option selected>25</option><option>50</option><option>100</option></select>
        <button class="btn btn-primary" id="search-go">Search</button>
      </div>
      <div id="search-results"><div class="empty-state"><h3>Enter a query</h3></div></div>
    `;
    const scope = document.getElementById('search-scope');
    scope.addEventListener('change', () => {
      document.getElementById('search-peer').classList.toggle('hidden', scope.value !== 'peer');
      document.getElementById('search-session').classList.toggle('hidden', scope.value !== 'session');
    });
    document.getElementById('search-go').addEventListener('click', () => this.go());
    document.getElementById('search-query').addEventListener('keydown', (e) => { if (e.key === 'Enter') this.go(); });
  },

  async go() {
    const ws = App.state.workspace;
    const query = document.getElementById('search-query').value.trim();
    if (!query) return;
    const scope = document.getElementById('search-scope').value;
    const limit = parseInt(document.getElementById('search-limit').value, 10);
    let path = `workspaces/${ws.id}/search`;
    if (scope === 'peer') {
      const id = document.getElementById('search-peer').value;
      if (!id) { App.toast('This workspace has no peers', 'warning'); return; }
      path = `workspaces/${ws.id}/peers/${encodeURIComponent(id)}/search`;
    } else if (scope === 'session') {
      const id = document.getElementById('search-session').value;
      if (!id) { App.toast('This workspace has no sessions', 'warning'); return; }
      path = `workspaces/${ws.id}/sessions/${encodeURIComponent(id)}/search`;
    }
    const box = document.getElementById('search-results');
    box.innerHTML = '<div class="loading-overlay"><div class="spinner"></div> Searching…</div>';
    try {
      const results = await App.api(path, { body: { query, limit } });
      const items = Array.isArray(results) ? results : (results.items || []);
      if (!items.length) { box.innerHTML = '<div class="empty-state"><h3>No matches</h3></div>'; return; }
      box.innerHTML = `<div class="text-xs text-muted mb-2">${items.length} result${items.length === 1 ? '' : 's'}</div>
        <div class="peer-card-list">${items.map(m => `
          <div class="peer-card-item">
            <div class="text-xs text-muted" style="margin-bottom:4px">
              <code>${esc(m.peer_id)}</code> · session <code>${esc(m.session_id)}</code> · ${esc(App.formatDateTime(m.created_at))}</div>
            <div style="white-space:pre-wrap">${esc(m.content)}</div>
          </div>`).join('')}</div>`;
    } catch (e) {
      const msg = (e.status === 404 || e.status === 405 || e.status === 501)
        ? 'Search is not supported by the connected Honcho server version.'
        : `Search failed: ${esc(e.message)}`;
      box.innerHTML = `<div class="text-sm text-muted">${msg}</div>`;
    }
  },
};

/* ═════════════════════════ Configuration ═════════════════════════
 * Honcho replaces `configuration` wholesale on PUT, so we start from the
 * object Honcho returned, change only the keys this form manages, and send
 * the whole object back (unknown keys are preserved).
 */
const ConfigTab = {
  scope: 'workspace',
  targetId: '',
  current: null,

  // [path, label, kind]; kind: tri | int:min:max
  FIELDS: [
    ['reasoning.enabled', 'Reasoning (deriver) enabled', 'tri'],
    ['peer_card.use', 'Use peer card in answers', 'tri'],
    ['peer_card.create', 'Create / update peer card', 'tri'],
    ['summary.enabled', 'Summaries enabled', 'tri'],
    ['summary.messages_per_short_summary', 'Messages per short summary', 'int:1:100'],
    ['summary.messages_per_long_summary', 'Messages per long summary', 'int:1:500'],
    ['dream.enabled', 'Dreaming enabled', 'tri'],
  ],
  INSTRUCTIONS: [
    ['custom_instructions', 'General'],
    ['reasoning.custom_instructions', 'Reasoning'],
    ['peer_card.custom_instructions', 'Peer card'],
    ['summary.custom_instructions', 'Summary'],
    ['dream.custom_instructions', 'Dream'],
    ['dialectic.custom_instructions', 'Dialectic (chat)'],
  ],

  getPath(obj, path) {
    return path.split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), obj);
  },
  setPath(obj, path, value) {
    const keys = path.split('.');
    let o = obj;
    for (let i = 0; i < keys.length - 1; i++) {
      if (typeof o[keys[i]] !== 'object' || o[keys[i]] === null) o[keys[i]] = {};
      o = o[keys[i]];
    }
    const last = keys[keys.length - 1];
    if (value === undefined) delete o[last]; else o[last] = value;
  },
  prune(obj) {
    for (const k of Object.keys(obj)) {
      const v = obj[k];
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        this.prune(v);
        if (Object.keys(v).length === 0) delete obj[k];
      } else if (v === null || v === undefined) {
        delete obj[k];
      }
    }
    return obj;
  },

  async render(el) {
    const ws = App.state.workspace;
    if (!ws) return NoWorkspace(el);
    this.scope = 'workspace';
    this.targetId = '';
    el.innerHTML = `
      <div class="tab-header"><h2>Configuration</h2>
        <p>Per-workspace, per-peer and per-session switches. The most specific level wins; "Inherit" falls through to the next level and then to Honcho's global settings.</p></div>
      <div class="search-bar">
        <select class="input" id="cfg-scope" aria-label="Level" style="max-width:160px">
          <option value="workspace">Workspace</option><option value="peer">Peer</option><option value="session">Session</option></select>
        <select class="input hidden" id="cfg-target" aria-label="Target" style="max-width:260px"></select>
      </div>
      <div id="cfg-form"><div class="loading-overlay"><div class="spinner"></div></div></div>`;
    const scopeSel = document.getElementById('cfg-scope');
    const targetSel = document.getElementById('cfg-target');
    scopeSel.addEventListener('change', async () => {
      this.scope = scopeSel.value;
      if (this.scope === 'workspace') {
        targetSel.classList.add('hidden'); this.targetId = '';
      } else {
        const list = this.scope === 'peer' ? App.state.peers : App.state.sessions;
        targetSel.innerHTML = list.length
          ? list.map(x => `<option value="${escA(x.id)}">${esc(x.id)}</option>`).join('')
          : '<option value="">(none)</option>';
        targetSel.classList.remove('hidden');
        this.targetId = targetSel.value;
      }
      await this.loadForm();
    });
    targetSel.addEventListener('change', async () => { this.targetId = targetSel.value; await this.loadForm(); });
    await this.loadForm();
  },

  async fetchCurrent() {
    const ws = App.state.workspace;
    if (this.scope !== 'workspace' && !this.targetId) return null;
    const id = this.scope === 'workspace' ? ws.id : this.targetId;
    const path = this.scope === 'workspace' ? 'workspaces/list' :
      `workspaces/${encodeURIComponent(ws.id)}/${this.scope === 'peer' ? 'peers' : 'sessions'}/list`;
    for (let page = 1; page <= 10000; page++) {
      const data = await App.api(`${path}?page=${page}&size=100`, { body: {} });
      if (!Array.isArray(data.items)) throw new Error('Invalid list response');
      const item = data.items.find(x => x.id === id);
      if (item) return item.configuration || {};
      if (!data.items.length || page >= data.pages) break;
    }
    throw new Error('Resource not found; configuration was not loaded');
  },

  async loadForm() {
    const box = document.getElementById('cfg-form');
    if (!box) return;
    box.innerHTML = '<div class="loading-overlay"><div class="spinner"></div></div>';
    // Another level or target may be picked while this loads. Showing its form with
    // this configuration would save one peer's settings onto another.
    const request = this._request = {};
    let cfg;
    try { cfg = await this.fetchCurrent(); } catch (e) {
      if (this._request !== request) return;
      box.innerHTML = `<div class="text-sm text-muted">Failed to load: ${esc(e.message)}</div>`; return;
    }
    if (this._request !== request || !box.isConnected) return;
    if (cfg === null) { box.innerHTML = '<div class="empty-state"><h3>Nothing to configure</h3></div>'; return; }
    this.current = JSON.parse(JSON.stringify(cfg));

    if (this.scope === 'peer') {
      const v = this.current.observe_me;
      box.innerHTML = `<div class="card"><div class="settings-field">
        <label>Observe this peer (form a representation of them)</label>
        ${this.triSelect('cfg-observe_me', v)}
        <div class="text-xs text-muted" style="margin-top:2px">Off = Honcho never reasons about this peer. Typical for assistant peers.</div></div>
        <div class="flex gap-2 mt-3"><button class="btn btn-primary" id="cfg-save">Save</button></div></div>`;
      document.getElementById('cfg-save').addEventListener('click', () => this.savePeer());
      return;
    }

    const rows = this.FIELDS.map(([path, label, kind]) => {
      const v = this.getPath(this.current, path);
      let control;
      if (kind === 'tri') control = this.triSelect(`cfg-${path}`, v);
      else {
        const [, min, max] = kind.split(':');
        control = `<input type="number" class="input" id="cfg-${escA(path)}" min="${min}" max="${max}" value="${escA(v ?? '')}" placeholder="Inherit">`;
      }
      return `<div class="settings-field"><label>${esc(label)}</label>${control}</div>`;
    }).join('');
    const instr = this.INSTRUCTIONS.map(([path, label]) => `
      <div class="settings-field"><label>${esc(label)} instructions</label>
        <textarea class="input" id="cfg-${escA(path)}" rows="2" style="width:100%" placeholder="Inherit"></textarea></div>`).join('');
    box.innerHTML = `<div class="card">
      <div class="flex flex-col gap-2">${rows}</div>
      <div class="accordion mt-3" id="cfg-instr"><div class="accordion-header" id="cfg-instr-head">
        <span>Custom instructions</span>
        <svg class="chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M6 9l6 6 6-6"/></svg></div>
        <div class="accordion-body"><div class="accordion-content"><div class="flex flex-col gap-2">${instr}</div></div></div></div>
      <div class="flex gap-2 mt-3"><button class="btn btn-primary" id="cfg-save">Save</button>
        <button class="btn btn-ghost" id="cfg-clear">Reset all to inherit</button></div></div>`;
    // Textareas get their value via the DOM (no HTML-injection through templates).
    this.INSTRUCTIONS.forEach(([path]) => {
      document.getElementById(`cfg-${path}`).value = this.getPath(this.current, path) ?? '';
    });
    document.getElementById('cfg-instr-head').addEventListener('click', () =>
      document.getElementById('cfg-instr').classList.toggle('open'));
    document.getElementById('cfg-save').addEventListener('click', () => this.saveStructured());
    document.getElementById('cfg-clear').addEventListener('click', () => {
      Modal.confirm('Reset configuration', `Clear every explicit setting at the ${this.scope} level so it inherits again?`, async () => {
        await this.put({});
        Modal.close();
        this.loadForm();
      }, 'Reset');
    });
  },

  triSelect(id, v) {
    const cur = v === true ? 'true' : v === false ? 'false' : '';
    return `<select class="input" id="${escA(id)}">
      <option value=""${cur === '' ? ' selected' : ''}>Inherit</option>
      <option value="true"${cur === 'true' ? ' selected' : ''}>On</option>
      <option value="false"${cur === 'false' ? ' selected' : ''}>Off</option></select>`;
  },
  readTri(id) {
    const v = document.getElementById(id).value;
    return v === 'true' ? true : v === 'false' ? false : undefined;
  },

  async put(configuration) {
    const ws = App.state.workspace;
    let path = `workspaces/${ws.id}`;
    if (this.scope === 'peer') path += `/peers/${encodeURIComponent(this.targetId)}`;
    if (this.scope === 'session') path += `/sessions/${encodeURIComponent(this.targetId)}`;
    return App.api(path, { method: 'PUT', body: { configuration } });
  },

  async saveStructured() {
    const next = JSON.parse(JSON.stringify(this.current));
    for (const [path, , kind] of this.FIELDS) {
      const el = document.getElementById(`cfg-${path}`);
      if (kind === 'tri') this.setPath(next, path, this.readTri(`cfg-${path}`));
      else {
        const [, min, max] = kind.split(':');
        const raw = el.value.trim();
        if (raw === '') this.setPath(next, path, undefined);
        else {
          const n = Number(raw);
          if (!Number.isInteger(n) || n < Number(min) || n > Number(max)) {
            App.toast(`${path}: whole number ${min}-${max}`, 'error'); return;
          }
          this.setPath(next, path, n);
        }
      }
    }
    for (const [path] of this.INSTRUCTIONS) {
      const v = document.getElementById(`cfg-${path}`).value.trim();
      this.setPath(next, path, v === '' ? undefined : v);
    }
    await this.save(next);
  },

  async savePeer() {
    const next = JSON.parse(JSON.stringify(this.current));
    const v = this.readTri('cfg-observe_me');
    if (v === undefined) delete next.observe_me; else next.observe_me = v;
    await this.save(next);
  },

  async save(next) {
    try {
      await this.put(this.prune(next));
      App.toast('Configuration saved', 'success');
      await this.loadForm();
    } catch (e) {
      App.toast(`Save failed: ${e.message}`, 'error');
    }
  },
};

/* ═════════════════════════ Session peers ═════════════════════════ */
const SessionPeers = {
  async load(sessionId) {
    const box = document.getElementById(`session-peers-${sessionId}`);
    if (!box) return;
    const ws = App.state.workspace;
    box.innerHTML = '<div class="loading-overlay"><div class="spinner"></div></div>';
    let members;
    try {
      const data = await App.api(`workspaces/${ws.id}/sessions/${encodeURIComponent(sessionId)}/peers`, { method: 'GET' });
      members = data.items || [];
    } catch (e) {
      box.innerHTML = `<div class="text-sm text-muted">Failed to load peers: ${esc(e.message)}</div>`; return;
    }
    let cfgs;
    try {
      cfgs = await Promise.all(members.map(p =>
        App.api(`workspaces/${ws.id}/sessions/${encodeURIComponent(sessionId)}/peers/${encodeURIComponent(p.id)}/config`, { method: 'GET' })));
    } catch (e) {
      box.innerHTML = `<div class="text-sm text-muted">Failed to load peer settings: ${esc(e.message)}</div>`;
      return;
    }
    const memberIds = new Set(members.map(p => p.id));
    const addable = App.state.peers.filter(p => !memberIds.has(p.id));

    box.innerHTML = `
      <div class="text-xs font-medium text-muted mb-2">Peers in this session</div>
      ${members.length ? `<div class="table-wrap"><table>
        <thead><tr><th>Peer</th><th>Observe me</th><th>Observe others</th><th></th></tr></thead><tbody>
        ${members.map((p, i) => `<tr>
          <td><code>${esc(p.id)}</code></td>
          <td>${ConfigTab.triSelect(`sp-me-${sessionId}-${i}`, cfgs[i]?.observe_me).replace('<select ', `<select data-peer="${escA(p.id)}" data-field="observe_me" `)}</td>
          <td>${ConfigTab.triSelect(`sp-others-${sessionId}-${i}`, cfgs[i]?.observe_others).replace('<select ', `<select data-peer="${escA(p.id)}" data-field="observe_others" `)}</td>
          <td><button class="btn btn-ghost btn-sm" data-remove="${escA(p.id)}" style="color:var(--destructive)">Remove</button></td></tr>`).join('')}
        </tbody></table></div>` : '<div class="text-sm text-muted">No peers in this session</div>'}
      <div class="flex gap-2 mt-2" style="align-items:center">
        <select class="input" id="sp-add-${escA(sessionId)}" style="max-width:220px" ${addable.length ? '' : 'disabled'}>
          ${addable.length ? addable.map(p => `<option value="${escA(p.id)}">${esc(p.id)}</option>`).join('') : '<option>(all peers added)</option>'}</select>
        <button class="btn btn-ghost btn-sm" id="sp-add-btn-${escA(sessionId)}" ${addable.length ? '' : 'disabled'}>Add peer</button>
      </div>`;

    box.querySelectorAll('select[data-peer]').forEach(select => {
      select.addEventListener('change', async () => {
        const row = select.closest('tr');
        const controls = row.querySelectorAll('select[data-peer]');
        controls.forEach(control => { control.disabled = true; });
        const body = {};
        row.querySelectorAll('select[data-field]').forEach(control => {
          body[control.dataset.field] = control.value === '' ? null : control.value === 'true';
        });
        try {
          await App.api(`workspaces/${ws.id}/sessions/${encodeURIComponent(sessionId)}/peers/${encodeURIComponent(select.dataset.peer)}/config`, { method: 'PUT', body });
          App.toast('Saved', 'success');
          await this.load(sessionId);
        } catch (e) {
          App.toast(`Save failed: ${e.message}`, 'error');
          await this.load(sessionId);
        }
      });
    });
    box.querySelectorAll('[data-remove]').forEach(btn => btn.addEventListener('click', () => {
      const peer = btn.dataset.remove;
      Modal.confirm('Remove peer', `Remove "${peer}" from session "${sessionId}"? Its messages are kept.`, async () => {
        try {
          await App.api(`workspaces/${ws.id}/sessions/${encodeURIComponent(sessionId)}/peers`, { method: 'DELETE', body: [peer] });
          Modal.close(); this.load(sessionId);
        } catch (e) { Modal.close(); App.toast(`Remove failed: ${e.message}`, 'error'); }
      }, 'Remove');
    }));
    document.getElementById(`sp-add-btn-${sessionId}`)?.addEventListener('click', async () => {
      const peer = document.getElementById(`sp-add-${sessionId}`).value;
      if (!peer) return;
      try {
        await App.api(`workspaces/${ws.id}/sessions/${encodeURIComponent(sessionId)}/peers`, { body: { [peer]: {} } });
        this.load(sessionId);
      } catch (e) { App.toast(`Add failed: ${e.message}`, 'error'); }
    });
  },
};
