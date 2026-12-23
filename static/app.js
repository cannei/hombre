const App = {
  state: {
    activeTab: 'overview',
    routeArgs: [], // what follows the tab in the URL: #/peers/alice/chat -> ['alice', 'chat']
    workspace: null,
    workspaces: [],
    peers: [],
    sessions: [],
    hidden: { peers: [], messages: [] }, // soft-deleted IDs of this workspace
    sessionPage: 1,
    sessionPageSize: 50,
    conclusionPage: 1,
    conclusionPageSize: 25,
    user: null,
    supabaseConfigured: false,
  },

  async init() {
    window.addEventListener('hashchange', () => this.route());
    this.bindEventDelegation();
    this.bindWorkspaceSelect();
    await this.checkSupabaseAuth();
    await this.loadWorkspaces();
    this.initSyncIndicator();
    await this.loadPeersAndSessions();
    this.route();
  },

  /* The URL decides what is shown: #/<tab>/<args>. Reload, Back and links all go
     through route(); to show something, change the URL with go(). */
  href(...parts) {
    return `#/${parts.map(encodeURIComponent).join('/')}`;
  },

  go(...parts) {
    const hash = this.href(...parts);
    if (location.hash === hash) this.route();
    else location.hash = hash; // fires hashchange
  },

  /* Notes a choice made inside the shown tab, without rendering it again. */
  noteRoute(...parts) {
    history.replaceState(null, '', this.href(...parts));
    this.state.routeArgs = parts.slice(1);
  },

  route() {
    let parts = [];
    try { parts = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean).map(decodeURIComponent); } catch {}
    const known = parts[0] && document.querySelector(`.nav-item[data-tab="${CSS.escape(parts[0])}"]`);
    const tab = known ? parts[0] : 'overview';
    const sameTab = this.state.activeTab === tab;
    this.state.activeTab = tab;
    this.state.routeArgs = known ? parts.slice(1) : [];
    document.querySelectorAll('.nav-item').forEach(n => {
      const active = n.dataset.tab === tab;
      n.classList.toggle('active', active);
      if (active) n.setAttribute('aria-current', 'page');
      else n.removeAttribute('aria-current');
    });
    Modal.close();
    // Opening another peer keeps the list, its search and its scroll position.
    if (sameTab && tab === 'peers' && document.getElementById('peer-panel')) PeersTab.showPanel();
    else this.renderTab(tab);
  },

  /* The peer to start with: the one in the URL, else the last one used here, else the first. */
  startPeer() {
    const has = (id) => this.state.peers.some(p => p.id === id);
    const last = localStorage.getItem(`hombre_peer:${this.state.workspace?.id}`);
    return [this.state.routeArgs[0], last].find(has) || this.state.peers[0]?.id || '';
  },

  rememberPeer(id) {
    if (id) localStorage.setItem(`hombre_peer:${this.state.workspace.id}`, id);
  },

  bindEventDelegation() {
    document.getElementById('main-content').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-action]');
      if (!btn) return;
      const action = btn.dataset.action;
      const id = btn.dataset.id;
      if (action === 'toggle-messages') SessionsTab.toggleMessages(id);
      else if (action === 'toggle-summary') SessionsTab.toggleSummary(id);
      else if (action === 'search-conclusions') ConclusionsTab.search();
      else if (action === 'send-chat') ChatTab.send();
      else if (action === 'load-more-messages') MessagesTab.loadMore();
      else if (action === 'delete-conclusion') ConclusionsTab.deleteItem(id);
      else if (action === 'delete-message') MessagesTab.deleteItem(id);
      else if (action === 'delete-peer') PeersTab.deletePeer(id);
      else if (action === 'restore-hidden') App.restoreHidden(id, id === 'peer' ? App.state.hidden.peers : MessagesTab.hiddenHere());
      else if (action === 'compare-peers') PeersTab.openCompare();
      else if (action === 'sessions-page-goto') { const p = parseInt(btn.dataset.page, 10); if (!isNaN(p)) SessionsTab.goToPage(p); }
      else if (action === 'conclusions-page-goto') { const p = parseInt(btn.dataset.page, 10); if (!isNaN(p)) ConclusionsTab.goToPage(p); }
      else if (action === 'view-trash') ConclusionsTab.viewTrash();
      else if (action === 'restore-conclusion') ConclusionsTab.restoreItem(id);
      else if (action === 'permanent-delete-conclusion') ConclusionsTab.permanentDeleteItem(id);
      else if (action === 'sync-trigger') SettingsTab.triggerSync();
      else if (action === 'sync-refresh') SettingsTab.refreshSyncStatus();
      else if (action === 'log-start') HonchoLogs.start();
      else if (action === 'log-stop') HonchoLogs.stop();
      else if (action === 'log-clear') HonchoLogs.clear();
      else if (action === 'log-download') HonchoLogs.download();
    });

    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (document.querySelector('.modal-overlay')) Modal.close();
      // Not while typing: Escape must not throw away a half-written card or question.
      else if (this.state.activeTab === 'peers' && this.state.routeArgs.length && !e.target.closest?.('input, textarea, select')) this.go('peers');
    });

    document.getElementById('modal-root').addEventListener('click', (e) => {
      const overlay = e.target.closest('.modal-overlay');
      if (e.target === overlay) { Modal.close(); return; }
      const btn = e.target.closest('[data-action]');
      if (!btn) return;
      const action = btn.dataset.action;
      const id = btn.dataset.id;
      if (action === 'restore-conclusion') ConclusionsTab.restoreItem(id);
      else if (action === 'permanent-delete-conclusion') ConclusionsTab.permanentDeleteItem(id);
    });

    document.querySelector('.sidebar-footer').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-action]');
      if (!btn) return;
      const action = btn.dataset.action;
      if (action === 'show-login') App.showLogin();
      else if (action === 'logout') App.logout();
    });
  },

  bindWorkspaceSelect() {
    const select = document.getElementById('workspace-select');
    select.addEventListener('change', () =>
      this.selectWorkspace(this.state.workspaces.find(w => w.id === select.value) || null));

    document.querySelector('[data-action="create-workspace"]').addEventListener('click', () => {
      const label = document.createElement('label');
      label.textContent = 'Workspace ID';
      const input = document.createElement('input');
      input.type = 'text';
      input.id = 'modal-input';
      input.className = 'input mt-2';
      input.placeholder = 'e.g. my-workspace';
      Modal.show('Create Workspace', [label, input], async () => {
        const id = document.getElementById('modal-input').value.trim();
        if (!id) return;
        await App.api('workspaces', { body: { id } });
        Modal.close();
        await App.loadWorkspaces();
        await App.selectWorkspace(App.state.workspaces.find(w => w.id === id) || App.state.workspace);
      });
    });
  },

  /* The only way to change workspace: everything that belongs to the old one goes with it. */
  async selectWorkspace(ws) {
    // A peer or session in the URL belongs to the old workspace.
    if (ws?.id !== this.state.workspace?.id) this.noteRoute(this.state.activeTab);
    this.state.workspace = ws;
    this.state.peers = [];
    this.state.sessions = [];
    this.state.hidden = { peers: [], messages: [] };
    this.state.sessionPage = 1;
    this.state.conclusionPage = 1;
    if (ws) localStorage.setItem('hombre_workspace', ws.id);
    else localStorage.removeItem('hombre_workspace');
    this.renderWorkspaceSelect();
    this.refreshSyncIndicator();
    await this.loadPeersAndSessions();
    if (this.state.workspace === ws) this.renderTab(this.state.activeTab);
  },

  async checkSupabaseAuth() {
    try {
      const token = localStorage.getItem('hombre_auth_token');
      const headers = token ? { Authorization: `Bearer ${token}` } : {};
      const r = await fetch('/api/auth/status', { headers, cache: 'no-store' });
      if (!r.ok) {
        this.state.supabaseConfigured = false;
        this.state.user = null;
      } else {
        const d = await r.json();
        this.state.supabaseConfigured = d.supabase_configured ?? d.configured ?? false;
        this.state.user = d.user || null;
      }
    } catch {
      this.state.supabaseConfigured = false;
      this.state.user = null;
    }
    this.updateAuthUI();
  },

  async loadWorkspaces() {
    try {
      const d = await this.api('workspaces/list/all', { body: {} });
      this.state.workspaces = d.workspaces || [];
      const wanted = this.state.workspace?.id || localStorage.getItem('hombre_workspace');
      this.state.workspace = this.state.workspaces.find(w => w.id === wanted) || this.state.workspaces[0] || null;
    } catch (err) {
      // Keep what is on screen: a failed request does not mean there are no workspaces.
      this.toast(`Could not load workspaces: ${this.errorText(err)}`, 'error');
    }
    this.renderWorkspaceSelect();
  },

  renderWorkspaceSelect() {
    const select = document.getElementById('workspace-select');
    const wsId = this.state.workspace?.id || '';
    select.innerHTML = this.state.workspaces.length === 0
      ? '<option value="">No workspaces</option>'
      : this.state.workspaces.map(w => `<option value="${this.escapeHtml(w.id)}" ${w.id === wsId ? 'selected' : ''}>${this.escapeHtml(w.id)}</option>`).join('');
  },

  async loadPeersAndSessions() {
    try {
      await Promise.all([this.loadPeers(), this.loadSessions()]);
    } catch (err) {
      this.toast(`Could not load peers and sessions: ${this.errorText(err)}`, 'error');
    }
  },

  /* Loaders throw on failure and ignore an answer for a workspace no longer selected. */
  async loadPeers() {
    const ws = this.state.workspace;
    if (!ws) return;
    const [data, hidden] = await Promise.all([
      this.api(`workspaces/${ws.id}/peers/list/all`, { body: {} }),
      // If this fails, keep hiding what was hidden before.
      this.api('soft-delete/list', { method: 'GET' }).catch(() => null),
    ]);
    if (this.state.workspace !== ws) return;
    const ids = (items) => (items || []).filter(x => x.workspace_id === ws.id).map(x => x.id);
    if (hidden) this.state.hidden = { peers: ids(hidden.peers), messages: ids(hidden.messages) };
    this.state.peers = (data.peers || []).filter(p => !this.state.hidden.peers.includes(p.id));
  },

  async loadSessions() {
    const ws = this.state.workspace;
    if (!ws) return;
    const data = await this.api(`workspaces/${ws.id}/sessions/list/all`, { body: {} });
    if (this.state.workspace === ws) this.state.sessions = data.sessions || [];
  },

  renderTab(tab) {
    // Clean up Honcho log stream when re-rendering (DOM will be cleared)
    HonchoLogs.stop();
    ChatTab.stop();
    // A new element per render: a slow request of the previous tab then writes
    // into a detached element instead of over the tab now shown.
    const main = document.createElement('div');
    main.className = 'tab-view';
    document.getElementById('main-content').replaceChildren(main);
    switch (tab) {
      case 'overview': OverviewTab.render(main); break;
      case 'peers': PeersTab.render(main); break;
      case 'sessions': SessionsTab.render(main); break;
      case 'chat': ChatTab.render(main); break;
      case 'conclusions': ConclusionsTab.render(main); break;
      case 'messages': MessagesTab.render(main); break;
      case 'dreams': DreamsTab.render(main); break;
      case 'search': SearchTab.render(main); break;
      case 'config': ConfigTab.render(main); break;
      case 'settings': SettingsTab.render(main); break;
      case 'logs': LogsTab.render(main); break;
    }
  },

  /* Every request goes through here, so every request carries the sign-in token.
     Returns the raw Response; throws an Error with .status when it is not ok. */
  async request(path, opts = {}) {
    const method = opts.method || 'POST';
    const isFormData = opts.body instanceof FormData;
    const headers = isFormData ? {} : { 'Content-Type': 'application/json' };
    const token = localStorage.getItem('hombre_auth_token');
    if (token) headers.Authorization = `Bearer ${token}`;
    const fetchOpts = { method, headers, cache: 'no-store', signal: opts.signal };
    if (opts.body !== undefined && !['GET', 'HEAD', 'OPTIONS'].includes(method)) {
      fetchOpts.body = isFormData ? opts.body : JSON.stringify(opts.body);
    }
    const r = await fetch(`/api/${path}`, fetchOpts);
    if (!r.ok) {
      let msg = `API error: ${r.status}`;
      try {
        const e = await r.json();
        const d = e.detail || e.error;
        // FastAPI validation errors are a list of {loc, msg}
        if (Array.isArray(d)) msg = d.map(x => `${(x.loc || []).slice(1).join('.')}: ${x.msg}`).join('; ');
        else if (d) msg = String(d);
      } catch {}
      const err = new Error(msg);
      err.status = r.status;
      throw err;
    }
    return r;
  },

  async api(path, opts = {}) {
    const r = await this.request(path, opts);
    if (r.status === 204 || r.status === 205) return null;
    return r.json();
  },

  /* Calls onData with the data of each server-sent event until the stream ends. */
  async readEvents(response, onData) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const take = (line) => {
      line = line.replace(/\r$/, '');
      if (line.startsWith('data:')) onData(line.slice(5).replace(/^ /, ''));
      else if (line && !/^(:|event:|id:|retry:)/.test(line)) onData(line); // plain text body
    };
    for (;;) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      const lines = buffer.split('\n');
      buffer = done ? '' : lines.pop();
      lines.forEach(take);
      if (done) return;
    }
  },

  /* ─── Auth Methods ─── */
  showLogin() {
    if (!this.state.supabaseConfigured) {
      this.toast('Supabase auth is not configured', 'warning');
      return;
    }

    const emailLabel = document.createElement('label');
    emailLabel.textContent = 'Email';
    const emailInput = document.createElement('input');
    emailInput.type = 'email';
    emailInput.id = 'modal-email';
    emailInput.className = 'input mt-2';
    emailInput.placeholder = 'you@example.com';

    const passLabel = document.createElement('label');
    passLabel.className = 'mt-3';
    passLabel.textContent = 'Password';
    const passInput = document.createElement('input');
    passInput.type = 'password';
    passInput.id = 'modal-password';
    passInput.className = 'input mt-2';
    passInput.placeholder = 'Your password';

    const divider = document.createElement('div');
    divider.className = 'mt-3 mb-2';
    divider.style.cssText = 'display:flex;align-items:center;gap:8px;color:var(--text-dim);font-size:11px';
    divider.innerHTML = '<span style="flex:1;border-top:1px solid var(--border)"></span><span>or</span><span style="flex:1;border-top:1px solid var(--border)"></span>';

    const magicBtn = document.createElement('button');
    magicBtn.className = 'btn btn-ghost w-full mt-2';
    magicBtn.textContent = 'Send Magic Link';
    magicBtn.addEventListener('click', () => this.sendMagicLink());

    Modal.show('Sign In', [emailLabel, emailInput, passLabel, passInput, divider, magicBtn], () => this.loginWithEmail());
  },

  async loginWithEmail() {
    const email = document.getElementById('modal-email')?.value.trim();
    const password = document.getElementById('modal-password')?.value;
    if (!email || !password) {
      this.toast('Email and password are required', 'warning');
      return;
    }

    try {
      const data = await this.api('auth/login', { body: { email, password } });
      if (data.token) {
        localStorage.setItem('hombre_auth_token', data.token);
      }
      this.state.user = data.user || { email };
      this.updateAuthUI();
      Modal.close();
      this.toast('Signed in successfully', 'success');
      // Nothing could be loaded before signing in.
      await this.loadWorkspaces();
      await this.selectWorkspace(this.state.workspace);
    } catch (e) {
      this.toast(`Login failed: ${e.message}`, 'error');
    }
  },

  async sendMagicLink() {
    const email = document.getElementById('modal-email')?.value.trim();
    if (!email) {
      this.toast('Enter your email first', 'warning');
      return;
    }

    try {
      await this.api('auth/magic-link', { body: { email } });
      this.toast('Magic link sent! Check your inbox.', 'success');
    } catch (e) {
      this.toast(`Failed to send magic link: ${e.message}`, 'error');
    }
  },

  async logout() {
    try {
      await this.api('auth/logout', { body: {} });
    } catch {}
    localStorage.removeItem('hombre_auth_token');
    this.state.user = null;
    this.updateAuthUI();
    this.toast('Signed out', 'info');
  },

  updateAuthUI() {
    const container = document.getElementById('auth-section');
    if (!container) return;

    container.classList.toggle('hidden', !this.state.supabaseConfigured);
    if (!this.state.supabaseConfigured) return;
    if (!this.state.user) {
      container.innerHTML = '<button class="btn btn-primary btn-sm w-full" data-action="show-login">Sign In</button>';
      return;
    }

    const email = typeof this.state.user === 'string'
      ? this.state.user
      : (this.state.user.email || this.state.user.id || 'user');
    const initials = email.charAt(0).toUpperCase();

    container.innerHTML = `
      <div class="auth-user">
        <div class="auth-avatar">${this.escapeHtml(initials)}</div>
        <span class="auth-name">${this.escapeHtml(email)}</span>
      </div>
      <div class="text-xs text-muted mb-2" style="text-align:center">
        Supabase Auth
      </div>
      <button class="btn btn-ghost btn-sm w-full" data-action="logout">Sign Out</button>
    `;
  },

  formatDate(iso) {
    if (!iso) return '—';
    return new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  },

  formatDateTime(iso) {
    if (!iso) return '—';
    return new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  },

  escapeHtml(s) {
    return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  },

  escapeAttr(s) {
    return String(s ?? '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  },

  /* ─── Shared Pagination Helper ─── */
  renderPaginationControls(currentPage, totalPages, totalItems, tabName, label) {
    if (totalPages <= 1) return '';
    label = label || tabName;
    const prevDisabled = currentPage <= 1;
    const nextDisabled = currentPage >= totalPages;

    // Calculate page number window (max 5, centered on currentPage)
    const maxVisible = 5;
    const half = Math.floor(maxVisible / 2);
    let start = Math.max(1, currentPage - half);
    let end = Math.min(totalPages, start + maxVisible - 1);
    if (end - start + 1 < maxVisible) {
      start = Math.max(1, end - maxVisible + 1);
    }

    // Exclude page 1 and last page from number buttons (covered by « / »)
    // unless they are the current page
    const pages = [];
    for (let p = start; p <= end; p++) {
      if (p === 1 && currentPage !== 1) continue;
      if (p === totalPages && currentPage !== totalPages) continue;
      pages.push(p);
    }

    let html = '<div class="pagination-controls">';
    // « first page
    html += `<button class="btn btn-ghost btn-sm" data-action="${tabName}-page-goto" data-page="1" ${prevDisabled ? 'disabled' : ''} aria-label="First page">\u00AB</button>`;
    // ‹ previous
    html += `<button class="btn btn-ghost btn-sm" data-action="${tabName}-page-goto" data-page="${currentPage - 1}" ${prevDisabled ? 'disabled' : ''} aria-label="Previous page">\u2039</button>`;
    // page numbers
    for (const p of pages) {
      html += `<button class="page-btn${p === currentPage ? ' active' : ''}" data-action="${tabName}-page-goto" data-page="${p}">${p}</button>`;
    }
    // › next
    html += `<button class="btn btn-ghost btn-sm" data-action="${tabName}-page-goto" data-page="${currentPage + 1}" ${nextDisabled ? 'disabled' : ''} aria-label="Next page">\u203A</button>`;
    // » last page
    html += `<button class="btn btn-ghost btn-sm" data-action="${tabName}-page-goto" data-page="${totalPages}" ${nextDisabled ? 'disabled' : ''} aria-label="Last page">\u00BB</button>`;
    // info
    html += `<span class="pagination-info text-sm text-muted">Page ${currentPage} of ${totalPages} (${totalItems} total ${label})</span>`;
    html += '</div>';
    return html;
  },

  /* ─── Error Helpers ─── */
  errorText(err) {
    if (err?.status === 429) return 'too many requests, try again in a moment';
    return err?.message || 'unknown error';
  },

  /* ─── Toast Notifications ─── */
  toast(message, type = 'info') {
    let container = document.querySelector('.toast-container');
    if (!container) {
      container = document.createElement('div');
      container.className = 'toast-container';
      document.body.appendChild(container);
    }

    const toast = document.createElement('div');
    toast.className = `toast toast-${type}`;
    toast.textContent = message;
    container.appendChild(toast);

    setTimeout(() => {
      toast.classList.add('toast-exit');
      toast.addEventListener('animationend', () => toast.remove());
    }, 3000);
  },

  /* ─── Soft Delete ─── */
  async softDelete(type, id) {
    const ws = this.state.workspace;
    if (!ws) return;
    try {
      await this.api('soft-delete', { body: { type, id, workspace_id: ws.id } });
      const list = this.state.hidden[`${type}s`];
      if (list && !list.includes(id)) list.push(id);
      this.toast(`${type.charAt(0).toUpperCase() + type.slice(1)} hidden in Hombre`, 'success');
      return true;
    } catch (e) {
      this.toast(`Delete failed: ${e.message}`, 'error');
      return false;
    }
  },

  /* Line under a list that says how many items are hidden and brings them back. */
  hiddenNote(type, count) {
    if (!count) return '';
    return `<div class="text-xs text-muted mt-3">${count} hidden ${type}${count === 1 ? '' : 's'}
      <button class="btn btn-ghost btn-sm" data-action="restore-hidden" data-id="${type}">Show again</button></div>`;
  },

  async restoreHidden(type, ids) {
    const ws = this.state.workspace;
    const hidden = this.state.hidden;
    let restored = 0;
    try {
      for (const id of [...ids]) {
        try {
          await this.api('soft-delete/restore', { body: { type, id, workspace_id: ws.id } });
        } catch (e) {
          if (e.status !== 404) throw e; // 404: already restored elsewhere
        }
        hidden[`${type}s`] = hidden[`${type}s`].filter(x => x !== id);
        restored += 1;
      }
      this.toast(`${restored} ${type}${restored === 1 ? '' : 's'} restored`, 'success');
    } catch (e) {
      this.toast(`Restored ${restored} of ${ids.length}: ${this.errorText(e)}`, 'error');
    }
    if (this.state.workspace !== ws) return;
    await this.loadPeersAndSessions();
    this.renderTab(this.state.activeTab);
  },

  /* ─── Sync Indicator (Sidebar) ─── */
  _syncTimer: null,       // next refresh
  _syncTickTimer: null,   // "updated Xs ago" label
  _syncRequest: null,     // newest refresh; an older one's answer is dropped
  _syncLastUpdate: null,
  _syncFailures: 0,

  initSyncIndicator() {
    clearInterval(this._syncTickTimer);
    const existing = document.getElementById('sidebar-sync-indicator');
    if (existing) existing.remove();

    const indicator = document.createElement('div');
    indicator.id = 'sidebar-sync-indicator';
    indicator.innerHTML = `
      <div class="sidebar-sync-row">
        <span id="sidebar-conn-icon" class="sidebar-sync-icon is-idle" aria-hidden="true">…</span>
        <span id="sidebar-conn-dot" class="sidebar-sync-dot"></span>
        <span id="sidebar-conn-text" class="sidebar-sync-row-text">Checking...</span>
      </div>
      <div class="sidebar-sync-row">
        <span id="sidebar-sync-icon" class="sidebar-sync-icon is-idle" aria-hidden="true">…</span>
        <span id="sidebar-sync-dot" class="sidebar-sync-dot"></span>
        <span id="sidebar-sync-text" class="sidebar-sync-row-text">Checking sync...</span>
      </div>
      <div class="sidebar-sync-progress-wrap">
        <div class="sidebar-sync-progress-track">
          <div id="sidebar-sync-progress-fill" class="sidebar-sync-progress-fill"></div>
        </div>
        <div class="sidebar-sync-progress-meta">
          <span id="sidebar-sync-progress-pct" class="sidebar-sync-progress-pct">0%</span>
          <span id="sidebar-sync-progress-counts" class="sidebar-sync-progress-counts">— pending</span>
        </div>
      </div>
      <div class="sidebar-sync-footer">
        <span id="sidebar-sync-updated" class="sidebar-sync-updated">Updating…</span>
        <button id="sidebar-sync-refresh-btn" class="btn btn-ghost btn-sm sidebar-sync-refresh-btn" data-action="sync-refresh" title="Refresh sync status" aria-label="Refresh sync status">
          <svg class="sidebar-sync-refresh-icon" viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <polyline points="23 4 23 10 17 10"></polyline>
            <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"></path>
          </svg>
          <span>Refresh</span>
        </button>
      </div>
      <div id="sidebar-sync-actions" class="sidebar-sync-actions">
        <button class="btn btn-ghost btn-sm w-full" data-action="sync-trigger" style="font-size:11px;padding:4px 8px">Sync Now</button>
      </div>
    `;

    const footer = document.querySelector('.sidebar-footer');
    footer.parentNode.insertBefore(indicator, footer);

    // Event delegation for sync actions
    indicator.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-action]');
      if (!btn || btn.disabled) return;
      const action = btn.dataset.action;
      if (action === 'sync-trigger') SettingsTab.triggerSync();
      else if (action === 'sync-refresh') this.refreshSyncIndicator();
    });

    this.refreshSyncIndicator();
    this._syncTickTimer = setInterval(() => this._tickSyncIndicator(), 1000);
  },

  _tickSyncIndicator() {
    const el = document.getElementById('sidebar-sync-updated');
    if (!el) return;
    if (!this._syncLastUpdate) {
      el.textContent = 'Updating…';
      el.classList.add('is-stale');
      return;
    }
    const ageSec = Math.floor((Date.now() - this._syncLastUpdate) / 1000);
    let label;
    if (ageSec < 5) label = 'just now';
    else if (ageSec < 60) label = `${ageSec}s ago`;
    else label = `${Math.floor(ageSec / 60)}m ago`;
    el.textContent = `Updated ${label}`;
    el.classList.toggle('is-stale', ageSec > 60);
  },

  /* Asks Honcho for the queue status and shows it. That one request also tells
     whether Hombre and Honcho can be reached. */
  async refreshSyncIndicator() {
    const indicator = document.getElementById('sidebar-sync-indicator');
    if (!indicator) return;
    clearTimeout(this._syncTimer);
    const ws = this.state.workspace;
    const request = this._syncRequest = {};
    const busy = (on) => {
      indicator.classList.toggle('is-loading', on);
      document.getElementById('sidebar-sync-refresh-btn').classList.toggle('is-loading', on);
    };

    let view;
    if (!ws) {
      view = { conn: 'no-workspace', sync: 'no-workspace', counts: 'Select a workspace to begin' };
    } else {
      busy(true);
      try {
        view = this._syncView(await this.api(`sync/status/${ws.id}`, { method: 'GET' }));
      } catch (err) {
        view = this._syncErrorView(err);
      }
    }
    if (this._syncRequest !== request) return; // a newer refresh took over
    busy(false);

    this._setIndicatorState('conn', view.conn);
    this._setIndicatorState('sync', view.sync, view);
    const fill = document.getElementById('sidebar-sync-progress-fill');
    fill.style.width = `${(view.pct ?? 0).toFixed(1)}%`;
    fill.classList.toggle('is-pending', view.sync === 'syncing');
    fill.classList.toggle('is-done', view.sync === 'all-synced' || view.sync === 'failed-units');
    document.getElementById('sidebar-sync-progress-pct').textContent = view.pct === undefined ? '—' : `${Math.round(view.pct)}%`;
    const counts = document.getElementById('sidebar-sync-progress-counts');
    if (counts.textContent !== view.counts) {
      counts.textContent = view.counts;
      counts.classList.remove('pulse-update');
      void counts.offsetWidth; // restart the animation
      counts.classList.add('pulse-update');
    }

    // 30s; while failing 60s, then 120s.
    this._syncFailures = view.failed_request ? this._syncFailures + 1 : 0;
    if (!view.failed_request) this._syncLastUpdate = Date.now();
    this._tickSyncIndicator();
    this._syncTimer = setTimeout(() => this.refreshSyncIndicator(), 30000 * Math.min(4, 2 ** this._syncFailures));
  },

  _syncView(data) {
    const n = (key) => parseInt(data[key] ?? 0, 10) || 0;
    const total = n('total_work_units');
    const completed = n('completed_work_units');
    const pending = n('pending_work_units');
    // Honcho v3.9.0+ counts failed units apart from completed ones and keeps
    // them in the total (30 days by default). Older servers omit the field.
    const failed = n('failed_work_units');
    const sync = pending || n('in_progress_work_units') ? 'syncing'
      : failed ? 'failed-units'
      : total ? 'all-synced' : 'idle';
    return {
      conn: 'connected', sync, failed,
      pct: total ? Math.min(100, ((completed + failed) / total) * 100) : undefined,
      counts: total
        ? `${completed} / ${total}  ·  ${pending} pending${failed ? `  ·  ${failed} failed` : ''}`
        : 'No work queued',
    };
  },

  _syncErrorView(err) {
    const view = (conn, sync, counts) => ({ conn, sync, counts, failed_request: true });
    if (navigator.onLine === false) return view('offline', 'offline', 'You are offline');
    if (!err.status) return view('unreachable', 'offline', 'Hombre is unreachable');
    if ([502, 503, 504].includes(err.status)) return view('honcho-down', 'offline', 'Honcho is unreachable');
    return view('connected', 'error', `Sync status: ${this.errorText(err)}`);
  },

  /* Centralized state setter for the two sidebar rows (conn, sync).
     Color is one signal; the icon is the primary accessibility signal.
     Pairs dot color class, icon character + class, and visible text. */
  _INDICATOR_STATES: {
    conn: {
      'no-workspace': { dot: 'is-idle',     icon: 'is-idle',     glyph: '○', text: 'No workspace' },
      'connected':    { dot: 'is-blue',     icon: 'is-synced',   glyph: '✓', text: 'Connected' },
      'honcho-down':  { dot: 'is-error',    icon: 'is-error',    glyph: '⚠', text: 'Honcho unreachable' },
      'unreachable':  { dot: 'is-error',    icon: 'is-error',    glyph: '⚠', text: 'Unreachable' },
      'offline':      { dot: 'is-offline',  icon: 'is-offline',  glyph: '⚠', text: 'Offline' },
    },
    sync: {
      'no-workspace': { dot: 'is-idle',     icon: 'is-idle',     glyph: '○', text: 'No workspace' },
      'syncing':      { dot: 'is-amber',    icon: 'is-syncing',  glyph: '⟳', text: 'Syncing' },
      'all-synced':   { dot: 'is-blue',     icon: 'is-synced',   glyph: '✓', text: 'All synced' },
      'failed-units': { dot: 'is-amber',    icon: 'is-error',    glyph: '⚠', text: (ctx) => `Done, ${ctx.failed} failed` },
      'idle':         { dot: 'is-idle',     icon: 'is-idle',     glyph: '○', text: 'Idle' },
      'offline':      { dot: 'is-offline',  icon: 'is-offline',  glyph: '⚠', text: 'Offline' },
      'error':        { dot: 'is-error',    icon: 'is-error',    glyph: '⚠', text: 'Sync error' },
    },
  },

  _setIndicatorState(indicator, stateKey, ctx = {}) {
    const cfg = this._INDICATOR_STATES[indicator]?.[stateKey];
    if (!cfg) return;
    const dot = document.getElementById(`sidebar-${indicator}-dot`);
    const icon = document.getElementById(`sidebar-${indicator}-icon`);
    const text = document.getElementById(`sidebar-${indicator}-text`);
    if (!dot || !text) return;

    // Clear all state classes so previously-set state never bleeds in.
    dot.classList.remove('is-blue', 'is-amber', 'is-offline', 'is-error', 'is-idle');
    if (icon) icon.classList.remove('is-synced', 'is-syncing', 'is-offline', 'is-error', 'is-idle');

    dot.classList.add(cfg.dot);
    if (icon) {
      icon.textContent = cfg.glyph;
      icon.classList.add(cfg.icon);
    }
    text.textContent = typeof cfg.text === 'function' ? cfg.text(ctx) : cfg.text;
  },

};

/* ─── Modal ─── */
const Modal = {
  show(title, bodyParts, onConfirm, { confirmText = 'Confirm', confirmClass = 'btn btn-primary' } = {}) {
    const root = document.getElementById('modal-root');
    root.innerHTML = '';
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'modal-title');

    const modal = document.createElement('div');
    modal.className = 'modal';

    const h3 = document.createElement('h3');
    h3.id = 'modal-title';
    h3.textContent = title;
    modal.appendChild(h3);

    const body = document.createElement('div');
    body.className = 'modal-body';
    if (bodyParts instanceof Node) bodyParts = [bodyParts];
    if (typeof bodyParts === 'string') {
      const p = document.createElement('p');
      p.textContent = bodyParts;
      body.appendChild(p);
    } else {
      bodyParts.forEach(node => body.appendChild(node));
    }
    modal.appendChild(body);

    const actions = document.createElement('div');
    actions.className = 'modal-actions';

    const cancelBtn = document.createElement('button');
    cancelBtn.className = 'btn btn-ghost';
    cancelBtn.textContent = 'Cancel';
    cancelBtn.addEventListener('click', () => Modal.close());
    actions.appendChild(cancelBtn);

    const confirmBtn = document.createElement('button');
    confirmBtn.className = confirmClass;
    confirmBtn.textContent = confirmText;
    confirmBtn.addEventListener('click', async () => {
      confirmBtn.disabled = true;
      try {
        await onConfirm();
      } catch (e) {
        App.toast(App.errorText(e), 'error');
      } finally {
        confirmBtn.disabled = false;
      }
    });
    actions.appendChild(confirmBtn);

    modal.appendChild(actions);
    overlay.appendChild(modal);
    root.appendChild(overlay);

    const input = root.querySelector('#modal-input');
    if (input) {
      input.focus();
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') confirmBtn.click(); // disabled while running, so no double submit
      });
    }
  },

  confirm(title, bodyParts, onConfirm, confirmText = 'Delete') {
    this.show(title, bodyParts, onConfirm, { confirmText, confirmClass: 'btn btn-danger' });
  },

  close() {
    document.getElementById('modal-root').innerHTML = '';
  }
};

/* ─── Export/Import Helpers ─── */
const ExportImport = {
  async exportWorkspace(wsId) {
    const btn = document.getElementById('export-workspace-btn');
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Exporting...';
    }

    try {
      const data = await App.api(`export/workspace/${encodeURIComponent(wsId)}`, { body: {} });
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `hombre-export-${wsId}-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
      if (data.warnings?.length) App.toast(`Export is incomplete: ${data.warnings.length} session(s) could not be read. See "warnings" in the file.`, 'warning');

      if (btn) {
        btn.textContent = 'Exported!';
        setTimeout(() => { btn.textContent = 'Export Workspace'; btn.disabled = false; }, 2000);
      }
    } catch (e) {
      if (btn) {
        btn.textContent = 'Failed';
        setTimeout(() => { btn.textContent = 'Export Workspace'; btn.disabled = false; }, 2000);
      }
      App.toast(`Export failed: ${e.message}`, 'error');
    }
  },

  async importWorkspace(file) {
    const formData = new FormData();
    formData.append('file', file);

    try {
      return await App.api('export/import/workspace', { body: formData });
    } catch (e) {
      App.toast(`Import preview failed: ${e.message}`, 'error');
      return null;
    }
  },

  async confirmImport(workspaceId, data, strategy, idMapping) {
    try {
      return await App.api('export/import/confirm', {
        body: {
          workspace_id: workspaceId,
          data: data,
          conflict_strategy: strategy,
          id_mapping: idMapping || {},
        },
      });
    } catch (e) {
      App.toast(`Import failed: ${e.message}`, 'error');
      return null;
    }
  },

  showImportPreview(preview) {
    const conflictItems = [];
    if (preview.conflicts.peer_conflicts.length > 0) {
      conflictItems.push(`<div class="mb-2"><strong>Peer conflicts:</strong> ${preview.conflicts.peer_conflicts.map(id => `<code>${App.escapeHtml(id)}</code>`).join(', ')}</div>`);
    }
    if (preview.conflicts.session_conflicts.length > 0) {
      conflictItems.push(`<div class="mb-2"><strong>Session conflicts:</strong> ${preview.conflicts.session_conflicts.map(id => `<code>${App.escapeHtml(id)}</code>`).join(', ')}</div>`);
    }
    if (preview.conflicts.workspace_exists) {
      conflictItems.push(`<div class="mb-2"><strong>Note:</strong> Target workspace <code>${App.escapeHtml(preview.source_workspace)}</code> already exists</div>`);
    }

    const bodyParts = [];
    const summary = document.createElement('div');
    summary.innerHTML = `
      <div class="mb-3">
        <div class="text-sm text-muted mb-2">Export from <code>${App.escapeHtml(preview.source_workspace)}</code> (${App.formatDate(preview.export_date)})</div>
        <div class="flex gap-4">
          <div><strong>${preview.summary.peers}</strong> peers</div>
          <div><strong>${preview.summary.sessions}</strong> sessions</div>
          <div><strong>${preview.summary.conclusions}</strong> conclusions</div>
          <div><strong>${preview.summary.message_sessions}</strong> message sessions</div>
        </div>
      </div>
    `;
    bodyParts.push(summary);

    if (preview.conflicts.has_conflicts) {
      const conflicts = document.createElement('div');
      conflicts.className = 'mb-3';
      conflicts.innerHTML = `
        <div class="text-sm font-medium mb-2" style="color:var(--amber)">Conflicts Detected</div>
        ${conflictItems.join('')}
        <div class="text-xs text-muted mt-2">Choose a conflict resolution strategy below.</div>
      `;
      bodyParts.push(conflicts);
    } else {
      const noConflicts = document.createElement('div');
      noConflicts.className = 'mb-3';
      noConflicts.innerHTML = '<div class="text-sm" style="color:var(--green)">No conflicts detected. Ready to import.</div>';
      bodyParts.push(noConflicts);
    }

    // Strategy selector
    const strategyDiv = document.createElement('div');
    strategyDiv.innerHTML = `
      <label class="text-xs font-medium text-muted mb-1">Conflict Resolution</label>
      <select class="input mt-1" id="import-strategy">
        <option value="skip">Skip conflicting resources</option>
        <option value="rename">Rename with -imported suffix</option>
      </select>
    `;
    bodyParts.push(strategyDiv);

    Modal.show('Import Preview', bodyParts, async () => {
      const strategy = document.getElementById('import-strategy').value;
      Modal.close();

      // Show progress
      const progressDiv = document.createElement('div');
      progressDiv.innerHTML = '<div class="loading-overlay"><div class="spinner"></div> Importing...</div>';
      document.getElementById('modal-root').appendChild(progressDiv);

      const result = await ExportImport.confirmImport(preview.source_workspace, preview.data, strategy);
      progressDiv.remove();

      if (result) {
        const notesHtml = result.notes.length > 0
          ? `<div class="mt-3"><div class="text-xs text-muted mb-1">Notes</div>${result.notes.map(n => `<div class="text-xs mb-1">- ${App.escapeHtml(n)}</div>`).join('')}</div>`
          : '';

        const resultParts = [];
        const resultDiv = document.createElement('div');
        resultDiv.innerHTML = `
          <div class="mb-2">
            <strong>${result.imported.peers_created.length}</strong> peers created,
            <strong>${result.imported.peers_skipped.length}</strong> skipped
          </div>
          <div class="mb-2">
            <strong>${result.imported.sessions_created.length}</strong> sessions created,
            <strong>${result.imported.sessions_skipped.length}</strong> skipped
          </div>
          ${result.imported.errors.length > 0 ? `<div class="mb-2" style="color:var(--destructive)">${result.imported.errors.length} errors<br>${result.imported.errors.slice(0, 5).map(x => App.escapeHtml(x)).join('<br>')}</div>` : ''}
          ${notesHtml}
        `;
        resultParts.push(resultDiv);

        Modal.show('Import Complete', resultParts, () => {
          Modal.close();
          App.loadWorkspaces().then(() => App.selectWorkspace(App.state.workspace));
        }, { confirmText: 'Done' });
      }
    }, { confirmText: 'Import', confirmClass: 'btn btn-primary' });
  }
};

/* ─── Overview Tab ─── */
const OverviewTab = {
  async render(el) {
    el.innerHTML = `
      <div class="tab-header">
        <h2>Overview</h2>
        <p>What is stored and what happened last</p>
      </div>
      <div class="loading-overlay"><div class="spinner"></div> Loading...</div>
    `;

    const ws = App.state.workspace;
    if (!ws) {
      el.innerHTML = `
        <div class="tab-header"><h2>Overview</h2></div>
        <div class="empty-state">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><path d="M12 8v4"/><path d="M12 16h.01"/></svg>
          <h3>No workspaces found</h3>
          <p>Create one with "+ New", or check the connection status in the sidebar</p>
        </div>`;
      return;
    }

    // Each part fails on its own: null shows as unavailable, never as zero.
    const list = (kind, query) => App.api(`workspaces/${ws.id}/${kind}/list?${query}`, { body: {} }).catch(() => null);
    const [peers, sessions, conclusions, dreams, queue] = await Promise.all([
      list('peers', 'size=1'),
      list('sessions', 'size=5&reverse=true'),
      list('conclusions', 'size=1'),
      list('dreams', 'size=5'),
      App.api(`sync/status/${ws.id}`, { method: 'GET' }).then(d => App._syncView(d), () => null),
    ]);
    if (!el.isConnected) return;

    const stat = (tab, label, data) => `
        <a class="stat-card" href="${App.href(tab)}">
          <div class="stat-label">${label}</div>
          <div class="stat-value">${data?.total ?? '—'}</div>
        </a>`;
    const recent = (title, tab, data, empty, row) => `
        <div class="card">
          <div class="card-header">
            <div class="card-title">${title}</div>
            <a class="text-xs" href="${App.href(tab)}">View all</a>
          </div>
          ${!data ? '<div class="text-sm text-muted">Not available from this Honcho server right now</div>'
            : data.items?.length ? `<div class="recent-list">${data.items.map(row).join('')}</div>`
            : `<div class="text-sm text-muted">${empty}</div>`}
        </div>`;

    el.innerHTML = `
      <div class="tab-header">
        <h2>Overview</h2>
        <p>What is stored in <code>${App.escapeHtml(ws.id)}</code> and what happened last</p>
      </div>
      <div class="stats-grid">
        ${stat('peers', 'Peers', peers)}
        ${stat('sessions', 'Sessions', sessions)}
        ${stat('conclusions', 'Conclusions', conclusions)}
        <div class="stat-card">
          <div class="stat-label">Background work</div>
          <div class="stat-value ${queue?.failed ? 'is-failed' : ''}">${!queue ? '—' : queue.failed ? `${queue.failed} failed` : queue.sync === 'syncing' ? 'Running' : 'Up to date'}</div>
          <div class="text-xs text-muted">${queue ? App.escapeHtml(queue.counts) : 'Status unavailable'}</div>
          ${queue?.failed ? `<a class="text-xs" href="${App.href('logs')}">Open logs</a>` : ''}
        </div>
      </div>
      <div class="overview-columns">
        ${recent('Newest sessions', 'sessions', sessions, 'No sessions yet', s => `
          <a class="recent-item" href="${App.href('messages', s.id)}">
            <code>${App.escapeHtml(s.id)}</code>
            <span class="text-xs text-muted">${App.formatDateTime(s.created_at)}</span>
          </a>`)}
        ${recent('Latest dreams', 'dreams', dreams, 'No dreams yet. They run after enough new conclusions.', r => `
          <a class="recent-item" href="${App.href('dreams')}">
            <span><code>${App.escapeHtml(r.observer_id)}</code> ${DreamsTab.statusBadge(r.status)}</span>
            <span class="text-xs text-muted">${App.formatDateTime(r.started_at)}</span>
          </a>`)}
      </div>
      <div class="card">
        <div class="card-header">
          <div>
            <div class="card-title">All Workspaces</div>
            <div class="card-subtitle">${App.state.workspaces.length} total</div>
          </div>
        </div>
        <div class="table-wrap">
          <table>
            <thead><tr><th>ID</th><th>Created</th><th></th></tr></thead>
            <tbody>
              ${App.state.workspaces.map(w => `
                <tr>
                  <td><code>${App.escapeHtml(w.id)}</code></td>
                  <td class="mono">${App.formatDate(w.created_at)}</td>
                  <td>
                    <button class="btn btn-ghost btn-sm" data-action="delete-workspace" data-id="${App.escapeAttr(w.id)}">Delete</button>
                  </td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      </div>
      <div class="card">
        <div class="card-header">
          <div>
            <div class="card-title">Export / Import</div>
            <div class="card-subtitle">Backup and restore workspace data</div>
          </div>
        </div>
        <div class="flex gap-2 p-3">
          <button class="btn btn-primary" id="export-workspace-btn">Export Workspace</button>
          <button class="btn btn-ghost" id="import-workspace-btn">Import Workspace</button>
          <input type="file" id="import-file-input" accept=".json" style="display:none">
        </div>
      </div>
    `;

    el.querySelectorAll('[data-action="delete-workspace"]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const wsId = btn.dataset.id;
        Modal.confirm('Delete Workspace', `Delete workspace "${wsId}"? This action cannot be undone.`, async () => {
          try {
            await App.api(`workspaces/${wsId}`, { method: 'DELETE' });
            Modal.close();
            App.state.workspaces = App.state.workspaces.filter(w => w.id !== wsId);
            const current = App.state.workspace;
            await App.selectWorkspace(current?.id === wsId ? App.state.workspaces[0] || null : current);
          } catch (e) {
            Modal.close();
            App.toast(`Delete failed: ${e.message}`, 'error');
          }
        });
      });
    });

    // Export/Import handlers
    const exportBtn = document.getElementById('export-workspace-btn');
    const importBtn = document.getElementById('import-workspace-btn');
    const fileInput = document.getElementById('import-file-input');

    if (exportBtn) {
      exportBtn.addEventListener('click', () => ExportImport.exportWorkspace(ws.id));
    }

    if (importBtn) {
      importBtn.addEventListener('click', () => fileInput.click());
    }

    if (fileInput) {
      fileInput.addEventListener('change', async (e) => {
        const file = e.target.files[0];
        if (!file) return;
        fileInput.value = '';

        const preview = await ExportImport.importWorkspace(file);
        if (preview) {
          ExportImport.showImportPreview(preview);
        }
      });
    }
  }
};

/* ─── Peers Tab ─── */
const PeersTab = {
  async render(el) {
    el.innerHTML = `
      <div class="tab-header">
        <h2>Peers</h2>
        <p>All participants in this workspace</p>
      </div>
      <div class="loading-overlay"><div class="spinner"></div> Loading...</div>
    `;

    const ws = App.state.workspace;
    if (!ws) { el.innerHTML = '<div class="empty-state"><h3>No workspace selected</h3></div>'; return; }

    try {
      await App.loadPeers();
    } catch (e) {
      el.innerHTML = `<div class="tab-header"><h2>Peers</h2></div><div class="empty-state"><h3>Failed to load peers</h3><p>${App.escapeHtml(App.errorText(e))}</p></div>`;
      return;
    }
    if (!el.isConnected) return;

    if (App.state.peers.length === 0) {
      el.innerHTML = `
        <div class="tab-header">
          <h2>Peers</h2>
          <p>No peers yet</p>
        </div>
        <button class="btn btn-primary mb-3" id="create-peer-btn">+ New Peer</button>
        <div class="empty-state">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/></svg>
          <h3>No peers yet</h3>
          <p>Peers represent participants (humans or AI) in your workspace</p>
        </div>${App.hiddenNote('peer', App.state.hidden.peers.length)}`;
      document.getElementById('create-peer-btn').addEventListener('click', () => this.createPeer());
      return;
    }

    const compareBtnHtml = App.state.peers.length >= 2
      ? `<button class="btn btn-ghost" data-action="compare-peers">Compare</button>`
      : '';

    el.innerHTML = `
      <div class="tab-header">
        <div class="flex items-center justify-between">
          <div>
            <h2>Peers</h2>
            <p>${App.state.peers.length} participant${App.state.peers.length !== 1 ? 's' : ''}</p>
          </div>
          <div class="flex gap-2">
            ${compareBtnHtml}
            <button class="btn btn-primary" id="create-peer-btn">+ New Peer</button>
          </div>
        </div>
      </div>
      <div class="peers-layout">
        <div class="peers-list">
          <input type="search" class="input mb-3" id="peer-filter" placeholder="Find a peer..." aria-label="Find a peer">
          <div class="table-wrap">
            <table>
              <thead><tr><th>Peer ID</th><th>Created</th><th></th></tr></thead>
              <tbody id="peer-rows">
                ${App.state.peers.map(p => `
                  <tr class="clickable" data-peer="${App.escapeAttr(p.id)}">
                    <td><a href="${App.href('peers', p.id)}"><code>${App.escapeHtml(p.id)}</code></a>${p.merged_into ? ` <span class="badge badge-accent" title="Honcho linked this peer into another one">merged into ${App.escapeHtml(p.merged_into)}</span>` : ''}</td>
                    <td class="mono">${App.formatDate(p.created_at)}</td>
                    <td><button class="btn-delete-inline" data-action="delete-peer" data-id="${App.escapeAttr(p.id)}" title="Hide peer" aria-label="Hide peer ${App.escapeAttr(p.id)}">&times;</button></td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
          <div class="text-sm text-muted mt-3 hidden" id="peer-filter-empty">No peer matches</div>
          ${App.hiddenNote('peer', App.state.hidden.peers.length)}
        </div>
        <aside class="peer-panel hidden" id="peer-panel" aria-label="Peer details"></aside>
      </div>
    `;

    document.getElementById('create-peer-btn').addEventListener('click', () => this.createPeer());
    const rows = document.getElementById('peer-rows');
    rows.addEventListener('click', (e) => {
      const row = e.target.closest('tr[data-peer]');
      if (row && !e.target.closest('a, button')) App.go('peers', row.dataset.peer, ...App.state.routeArgs.slice(1, 2));
    });
    document.getElementById('peer-filter').addEventListener('input', (e) => {
      const q = e.target.value.trim().toLowerCase();
      let shown = 0;
      for (const row of rows.children) {
        const match = row.dataset.peer.toLowerCase().includes(q);
        row.classList.toggle('hidden', !match);
        if (match) shown += 1;
      }
      document.getElementById('peer-filter-empty').classList.toggle('hidden', shown > 0);
    });
    this.showPanel();
  },

  /* ─── Peer panel: everything about one peer, next to the list ─── */

  PANEL_TABS: { card: 'Card', conclusions: 'Conclusions', sessions: 'Sessions', chat: 'Chat' },

  /* Shows what the URL asks for: #/peers/<id>/<panel tab>. */
  showPanel() {
    ChatTab.stop();
    const [peerId, wanted] = App.state.routeArgs;
    const panel = document.getElementById('peer-panel');
    const known = App.state.peers.some(p => p.id === peerId);
    if (peerId && !known) {
      App.toast(`Peer "${peerId}" is hidden or not in this workspace`, 'warning');
      App.noteRoute('peers');
    }
    panel.classList.toggle('hidden', !known);
    document.querySelectorAll('#peer-rows tr').forEach(tr => tr.classList.toggle('is-selected', known && tr.dataset.peer === peerId));
    if (!known) { panel.replaceChildren(); return; }

    App.rememberPeer(peerId);
    const tab = Object.hasOwn(this.PANEL_TABS, wanted || '') ? wanted : 'card';
    panel.innerHTML = `
      <div class="peer-panel-header">
        <h3>${App.escapeHtml(peerId)}</h3>
        <a class="btn btn-ghost btn-sm" href="${App.href('peers')}" aria-label="Close peer details">&times;</a>
      </div>
      <nav class="panel-tabs" aria-label="Peer details">
        ${Object.entries(this.PANEL_TABS).map(([key, label]) =>
          `<a href="${App.href('peers', peerId, key)}" ${key === tab ? 'class="active" aria-current="page"' : ''}>${label}</a>`).join('')}
      </nav>
      <div class="peer-panel-body"></div>
    `;
    const body = panel.querySelector('.peer-panel-body');
    if (tab === 'card') this.renderCardTab(body, peerId);
    else if (tab === 'conclusions') ConclusionsTab.mount(body, peerId);
    else if (tab === 'sessions') this.renderSessionsTab(body, peerId);
    else ChatTab.mount(body.appendChild(document.createElement('div')), peerId);
  },

  async renderCardTab(el, peerId) {
    el.innerHTML = `
      <div class="text-xs font-medium text-muted mb-2">Peer Card</div>
      <div id="peer-card-${App.escapeAttr(peerId)}"></div>
      <div class="text-xs font-medium text-muted mb-2" style="margin-top:20px">Representation</div>
      <div class="representation-box"><div class="loading-overlay"><div class="spinner"></div></div></div>
    `;
    this.renderCardPanel(peerId);
    const box = el.querySelector('.representation-box');
    try {
      const repr = await App.api(`workspaces/${App.state.workspace.id}/peers/${peerId}/representation`, { body: {} });
      box.textContent = repr.representation || 'No representation yet';
    } catch (e) {
      box.textContent = `Failed to load: ${App.errorText(e)}`;
    }
  },

  async renderSessionsTab(el, peerId) {
    el.innerHTML = '<div class="loading-overlay"><div class="spinner"></div></div>';
    try {
      const data = await App.api(`workspaces/${App.state.workspace.id}/peers/${peerId}/sessions?size=50&reverse=true`, { body: {} });
      const items = data.items || [];
      el.innerHTML = items.length === 0 ? '<div class="text-sm text-muted">This peer is in no session</div>' : `
        <div class="text-sm text-muted mb-3">${data.total ?? items.length} session${data.total === 1 ? '' : 's'}${data.total > items.length ? `, newest ${items.length} shown` : ''}</div>
        <div class="recent-list">${items.map(s => `
          <a class="recent-item" href="${App.href('messages', s.id)}">
            <code>${App.escapeHtml(s.id)}</code>
            <span class="text-xs text-muted">${App.formatDateTime(s.created_at)}</span>
          </a>`).join('')}</div>`;
    } catch (e) {
      el.innerHTML = `<div class="text-sm text-muted">Failed to load sessions: ${App.escapeHtml(App.errorText(e))}</div>`;
    }
  },

  createPeer() {
    Modal.show('Create Peer', (() => {
      const label = document.createElement('label');
      label.textContent = 'Peer ID';
      const input = document.createElement('input');
      input.type = 'text';
      input.id = 'modal-input';
      input.className = 'input mt-2';
      input.placeholder = 'e.g. alice';
      return [label, input];
    })(), async () => {
      const id = document.getElementById('modal-input').value.trim();
      if (!id) return;
      const ws = App.state.workspace;
      await App.api(`workspaces/${ws.id}/peers`, { body: { id } });
      Modal.close();
      await App.loadPeersAndSessions();
      App.noteRoute('peers', id);
      App.renderTab('peers');
    });
  },

  deletePeer(id) {
    Modal.confirm('Hide Peer', `Hide peer "${id}"? Honcho cannot delete peers, so it stays there with its memory and only disappears from Hombre.`, async () => {
      if (!await App.softDelete('peer', id)) return;
      Modal.close();
      App.state.peers = App.state.peers.filter(p => p.id !== id);
      if (App.state.routeArgs[0] === id) App.noteRoute('peers');
      App.renderTab(App.state.activeTab);
    }, 'Hide');
  },

  openCompare() {
    const peers = App.state.peers;
    if (peers.length < 2) {
      App.toast('Need at least 2 peers to compare', 'warning');
      return;
    }

    const select1 = document.createElement('select');
    select1.className = 'input';
    select1.id = 'compare-peer-1';
    select1.innerHTML = `<option value="">Select peer...</option>${peers.map(p => `<option value="${App.escapeHtml(p.id)}">${App.escapeHtml(p.id)}</option>`).join('')}`;

    const select2 = document.createElement('select');
    select2.className = 'input';
    select2.id = 'compare-peer-2';
    select2.innerHTML = `<option value="">Select peer...</option>${peers.map(p => `<option value="${App.escapeHtml(p.id)}">${App.escapeHtml(p.id)}</option>`).join('')}`;

    const selectContainer = document.createElement('div');
    selectContainer.className = 'comparison-selects';
    selectContainer.appendChild(select1);
    selectContainer.appendChild(select2);

    const pane1 = document.createElement('div');
    pane1.className = 'comparison-pane';
    pane1.id = 'compare-pane-1';
    pane1.innerHTML = '<div class="text-sm text-muted">Select a peer above</div>';

    const pane2 = document.createElement('div');
    pane2.className = 'comparison-pane';
    pane2.id = 'compare-pane-2';
    pane2.innerHTML = '<div class="text-sm text-muted">Select a peer above</div>';

    const grid = document.createElement('div');
    grid.className = 'comparison-container';
    grid.appendChild(pane1);
    grid.appendChild(pane2);

    const container = document.createElement('div');
    container.appendChild(selectContainer);
    container.appendChild(grid);

    Modal.show('Compare Peers', container, () => { Modal.close(); });

    // Bind change events after modal is shown
    const loadPeer = async (peerId, paneId) => {
      const pane = document.getElementById(paneId);
      if (!peerId || !pane) {
        if (pane) pane.innerHTML = '<div class="text-sm text-muted">Select a peer above</div>';
        return;
      }
      const ws = App.state.workspace;
      pane.innerHTML = '<div class="loading-overlay"><div class="spinner"></div></div>';

      try {
        const [repr, card] = await Promise.all([
          App.api(`workspaces/${ws.id}/peers/${peerId}/representation`, { body: {} }),
          App.api(`workspaces/${ws.id}/peers/${peerId}/card`, { method: 'GET' }),
        ]);

        let html = `<div class="comparison-pane-header">${App.escapeHtml(peerId)}</div>`;
        html += `<div class="text-xs font-medium text-muted">Representation</div>`;
        html += `<div class="representation-box">${App.escapeHtml(repr.representation || 'No representation yet')}</div>`;
        html += `<div class="text-xs font-medium text-muted mt-2">Card</div>`;
        if (card.peer_card && card.peer_card.length > 0) {
          html += `<div class="peer-card-list">${card.peer_card.map(c => `<div class="peer-card-item">${App.escapeHtml(c)}</div>`).join('')}</div>`;
        } else {
          html += '<div class="text-sm text-muted">No card yet</div>';
        }
        pane.innerHTML = html;
      } catch {
        pane.innerHTML = '<div class="text-sm text-muted">Failed to load peer data</div>';
      }
    };

    select1.addEventListener('change', () => loadPeer(select1.value, 'compare-pane-1'));
    select2.addEventListener('change', () => loadPeer(select2.value, 'compare-pane-2'));
  },

  /* ─── Peer card: view / refresh / edit ─── */

  cardPath(peerId, target) {
    const ws = App.state.workspace;
    const q = target ? `?target=${encodeURIComponent(target)}` : '';
    return `workspaces/${ws.id}/peers/${peerId}/card${q}`;
  },

  currentTarget(peerId) {
    const sel = document.getElementById(`peer-card-target-${peerId}`);
    return sel ? sel.value : '';
  },

  renderCardPanel(peerId) {
    const cardBox = document.getElementById(`peer-card-${peerId}`);
    if (!cardBox) return;
    const others = App.state.peers.filter(p => p.id !== peerId);
    const prev = this.currentTarget(peerId);
    const options = [`<option value="">Own card</option>`]
      .concat(others.map(p => `<option value="${App.escapeAttr(p.id)}"${p.id === prev ? ' selected' : ''}>About ${App.escapeHtml(p.id)}</option>`))
      .join('');
    cardBox.innerHTML = `
      <div class="flex gap-2 mb-2" style="align-items:center;flex-wrap:wrap">
        <select class="input" id="peer-card-target-${App.escapeAttr(peerId)}" style="width:auto" title="Whose card, from this peer's perspective">${options}</select>
        <button class="btn btn-ghost btn-sm" id="peer-card-refresh-${App.escapeAttr(peerId)}" title="Ask Honcho to rebuild this card from conclusions">Refresh card</button>
        <button class="btn btn-ghost btn-sm" id="peer-card-edit-${App.escapeAttr(peerId)}">Edit</button>
      </div>
      <div id="peer-card-body-${App.escapeAttr(peerId)}"><div class="loading-overlay"><div class="spinner"></div></div></div>
    `;
    document.getElementById(`peer-card-target-${peerId}`).addEventListener('change', () => this.loadCard(peerId, true));
    document.getElementById(`peer-card-refresh-${peerId}`).addEventListener('click', () => this.refreshCard(peerId));
    document.getElementById(`peer-card-edit-${peerId}`).addEventListener('click', () => this.editCard(peerId));
    return this.loadCard(peerId);
  },

  /* An open editor is left alone, unless closeEditor is set (Save, Cancel, other target). */
  async loadCard(peerId, closeEditor = false) {
    const body = document.getElementById(`peer-card-body-${peerId}`);
    if (!body) return null;
    if (closeEditor) body.innerHTML = '<div class="text-sm text-muted">Loading...</div>';
    if (body.querySelector('textarea')) return null;
    const target = this.currentTarget(peerId);
    const workspaceId = App.state.workspace?.id;
    delete body.dataset.entries;
    try {
      const card = await App.api(this.cardPath(peerId, target), { method: 'GET' });
      if (document.getElementById(`peer-card-body-${peerId}`) !== body ||
          App.state.workspace?.id !== workspaceId || this.currentTarget(peerId) !== target ||
          body.querySelector('textarea')) return null;
      const entries = Array.isArray(card.peer_card) ? card.peer_card : [];
      body.dataset.entries = JSON.stringify(entries);
      body.innerHTML = entries.length > 0
        ? `<div class="peer-card-list">${entries.map(c => `<div class="peer-card-item">${App.escapeHtml(c)}</div>`).join('')}</div>`
        : '<div class="text-sm text-muted">No card yet. Use "Refresh card" to build one from conclusions, or "Edit" to write one.</div>';
      return entries;
    } catch {
      body.innerHTML = '<div class="text-sm text-muted">Failed to load</div>';
      return null;
    }
  },

  async refreshCard(peerId) {
    const ws = App.state.workspace;
    const btn = document.getElementById(`peer-card-refresh-${peerId}`);
    const target = this.currentTarget(peerId);
    const before = (document.getElementById(`peer-card-body-${peerId}`) || {}).dataset?.entries;
    if (btn) btn.disabled = true;
    try {
      // card_refresh only rewrites the card; the sync button's "omni" dream may skip it.
      await App.api('sync/trigger', {
        body: { workspace_id: ws.id, observer: peerId, observed: target || undefined, dream_type: 'card_refresh' },
      });
      App.toast('Card refresh started', 'success');
    } catch (e) {
      App.toast(`Card refresh failed: ${e.message}`, 'error');
      if (btn) btn.disabled = false;
      return;
    }
    // Poll for the card to change (the dream runs in the background).
    for (let i = 0; i < 18; i++) {
      await new Promise(r => setTimeout(r, 5000));
      const body = document.getElementById(`peer-card-body-${peerId}`);
      if (!body || App.state.workspace?.id !== ws.id || this.currentTarget(peerId) !== target || body.querySelector('textarea')) break;
      const entries = await this.loadCard(peerId);
      if (entries && JSON.stringify(entries) !== before) {
        App.toast('Card updated', 'success');
        break;
      }
    }
    if (btn) btn.disabled = false;
  },

  editCard(peerId) {
    const body = document.getElementById(`peer-card-body-${peerId}`);
    if (!body || !body.dataset.entries) {
      App.toast('Load the card successfully before editing', 'warning');
      return;
    }
    const target = this.currentTarget(peerId);
    let entries = [];
    try { entries = JSON.parse(body.dataset.entries); } catch { return; }
    body.innerHTML = `
      <textarea class="input" id="peer-card-text-${App.escapeAttr(peerId)}" rows="8" style="width:100%;font-family:monospace;font-size:12px" placeholder="One entry per line"></textarea>
      <div class="flex gap-2 mt-2">
        <button class="btn btn-primary btn-sm" id="peer-card-save-${App.escapeAttr(peerId)}">Save</button>
        <button class="btn btn-ghost btn-sm" id="peer-card-cancel-${App.escapeAttr(peerId)}">Cancel</button>
      </div>
    `;
    const ta = document.getElementById(`peer-card-text-${peerId}`);
    ta.value = entries.join('\n');
    document.getElementById(`peer-card-cancel-${peerId}`).addEventListener('click', () => this.loadCard(peerId, true));
    document.getElementById(`peer-card-save-${peerId}`).addEventListener('click', async () => {
      const lines = ta.value.split('\n').map(l => l.trim()).filter(Boolean);
      try {
        if (this.currentTarget(peerId) !== target) throw new Error('Card target changed; reopen the editor');
        await App.api(this.cardPath(peerId, target), { method: 'PUT', body: { peer_card: lines } });
        App.toast('Card saved', 'success');
      } catch (e) {
        App.toast(`Save failed: ${e.message}`, 'error');
        return;
      }
      this.loadCard(peerId, true);
    });
  }
};

/* ─── Sessions Tab ─── */
const SessionsTab = {
  async render(el) {
    el.innerHTML = `
      <div class="tab-header">
        <h2>Sessions</h2>
        <p>All conversation sessions</p>
      </div>
      <div class="loading-overlay"><div class="spinner"></div> Loading...</div>
    `;

    const ws = App.state.workspace;
    if (!ws) { el.innerHTML = '<div class="empty-state"><h3>No workspace selected</h3></div>'; return; }

    try {
      await App.loadSessions();
    } catch (e) {
      el.innerHTML = `<div class="tab-header"><h2>Sessions</h2></div><div class="empty-state"><h3>Failed to load sessions</h3><p>${App.escapeHtml(App.errorText(e))}</p></div>`;
      return;
    }
    if (!el.isConnected) return;

    if (App.state.sessions.length === 0) {
      el.innerHTML = `
        <div class="tab-header">
          <h2>Sessions</h2>
          <p>No sessions yet</p>
        </div>
        <button class="btn btn-primary mb-3" id="create-session-btn">+ New Session</button>
        <div class="empty-state">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>
          <h3>No sessions yet</h3>
          <p>Sessions are created when conversations begin between peers</p>
        </div>`;
      document.getElementById('create-session-btn').addEventListener('click', () => this.createSession());
      return;
    }

    const total = App.state.sessions.length;
    const totalPages = Math.max(1, Math.ceil(total / App.state.sessionPageSize));
    if (App.state.sessionPage > totalPages) App.state.sessionPage = totalPages;
    const pageStart = (App.state.sessionPage - 1) * App.state.sessionPageSize;
    const pageSessions = App.state.sessions.slice(pageStart, pageStart + App.state.sessionPageSize);

    el.innerHTML = `
      <div class="tab-header">
        <div class="flex items-center justify-between">
          <div>
            <h2>Sessions</h2>
            <p>${total} session${total !== 1 ? 's' : ''}</p>
          </div>
          <button class="btn btn-primary" id="create-session-btn">+ New Session</button>
        </div>
      </div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Session ID</th><th>Status</th><th>Created</th><th></th></tr></thead>
          <tbody>
            ${pageSessions.map(s => `
              <tr class="clickable" data-session="${App.escapeAttr(s.id)}">
                <td><code>${App.escapeHtml(s.id)}</code></td>
                <td><span class="badge ${s.is_active ? 'badge-green' : 'badge-accent'}">${s.is_active ? 'Active' : 'Inactive'}</span></td>
                <td class="mono">${App.formatDate(s.created_at)}</td>
                <td class="flex gap-2">
                  <button class="btn btn-ghost btn-sm" data-action="toggle-messages" data-id="${App.escapeAttr(s.id)}">Messages</button>
                  <button class="btn btn-ghost btn-sm" data-action="delete-session" data-id="${App.escapeAttr(s.id)}" style="color:var(--destructive)">Delete</button>
                </td>
              </tr>
              <tr class="hidden" id="session-expand-${App.escapeHtml(s.id)}">
                <td colspan="4">
                  <div class="expand-content">
                    <div class="flex items-center justify-between mb-3">
                      <div class="text-xs font-medium text-muted">Messages</div>
                      <div class="flex gap-2">
                        <button class="btn btn-ghost btn-sm" data-action="toggle-summary" data-id="${App.escapeAttr(s.id)}">Summary</button>
                      </div>
                    </div>
                    <div id="session-messages-${App.escapeHtml(s.id)}">
                      <div class="loading-overlay"><div class="spinner"></div></div>
                    </div>
                    <div id="session-summary-${App.escapeHtml(s.id)}" class="hidden mt-3"></div>
                    <div id="session-peers-${App.escapeHtml(s.id)}" class="mt-3"></div>
                  </div>
                </td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
      ${total > App.state.sessionPageSize ? App.renderPaginationControls(App.state.sessionPage, totalPages, total, 'sessions') : ''}
    `;

    document.getElementById('create-session-btn').addEventListener('click', () => this.createSession());

    el.querySelectorAll('[data-action="delete-session"]').forEach(btn => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const sessionId = btn.dataset.id;
        Modal.confirm('Delete Session', `Delete session "${sessionId}"? This action cannot be undone.`, async () => {
          try {
            await App.api(`workspaces/${ws.id}/sessions/${sessionId}`, { method: 'DELETE' });
            Modal.close();
            App.state.sessions = App.state.sessions.filter(s => s.id !== sessionId);
            App.renderTab(App.state.activeTab);
          } catch (err) {
            Modal.close();
            App.toast(`Delete failed: ${err.message}`, 'error');
          }
        });
      });
    });
  },

  goToPage(page) {
    const totalPages = Math.max(1, Math.ceil(App.state.sessions.length / App.state.sessionPageSize));
    App.state.sessionPage = Math.max(1, Math.min(page, totalPages));
    App.renderTab(App.state.activeTab);
  },

  createSession() {
    Modal.show('Create Session', (() => {
      const label = document.createElement('label');
      label.textContent = 'Session ID';
      const input = document.createElement('input');
      input.type = 'text';
      input.id = 'modal-input';
      input.className = 'input mt-2';
      input.placeholder = 'e.g. chat-001';
      return [label, input];
    })(), async () => {
      const id = document.getElementById('modal-input').value.trim();
      if (!id) return;
      const ws = App.state.workspace;
      await App.api(`workspaces/${ws.id}/sessions`, { body: { id } });
      Modal.close();
      await App.loadPeersAndSessions();
      App.renderTab(App.state.activeTab);
    });
  },

  async toggleMessages(sessionId) {
    const expandRow = document.getElementById(`session-expand-${sessionId}`);
    if (!expandRow) return;

    if (!expandRow.classList.contains('hidden')) {
      expandRow.classList.add('hidden');
      return;
    }

    expandRow.classList.remove('hidden');
    if (typeof SessionPeers !== 'undefined') SessionPeers.load(sessionId);
    const msgBox = document.getElementById(`session-messages-${sessionId}`);
    const ws = App.state.workspace;

    try {
      const data = await App.api(`workspaces/${ws.id}/sessions/${sessionId}/messages/list`, { body: {} });
      const messages = (data.items || []).filter(m => !App.state.hidden.messages.includes(m.id));

      if (messages.length === 0) {
        msgBox.innerHTML = '<div class="text-sm text-muted">No messages in this session</div>';
        return;
      }

      msgBox.innerHTML = `
        <div class="table-wrap" style="max-height:300px;overflow-y:auto">
          <table>
            <thead><tr><th>Peer</th><th>Content</th><th>Tokens</th><th>Time</th></tr></thead>
            <tbody>
              ${messages.map(m => `
                <tr>
                  <td><code>${App.escapeHtml(m.peer_id)}</code></td>
                  <td class="truncate" title="${App.escapeHtml(m.content)}">${App.escapeHtml(m.content.substring(0, 120))}${m.content.length > 120 ? '...' : ''}</td>
                  <td class="mono">${m.token_count || '—'}</td>
                  <td class="mono">${App.formatDateTime(m.created_at)}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      `;
    } catch {
      msgBox.innerHTML = '<div class="text-sm text-muted">Failed to load messages</div>';
    }
  },

  async toggleSummary(sessionId) {
    const summaryBox = document.getElementById(`session-summary-${sessionId}`);
    if (!summaryBox) return;

    if (!summaryBox.classList.contains('hidden')) {
      summaryBox.classList.add('hidden');
      return;
    }

    summaryBox.classList.remove('hidden');
    const ws = App.state.workspace;

    try {
      const data = await App.api(`workspaces/${ws.id}/sessions/${sessionId}/summaries`, { method: 'GET' });
      const parts = [];
      if (data.short_summary) {
        parts.push(`<div class="mb-2"><div class="text-xs font-medium text-muted mb-1">Short Summary</div><div class="representation-box">${App.escapeHtml(data.short_summary.content)}</div></div>`);
      }
      if (data.long_summary) {
        parts.push(`<div><div class="text-xs font-medium text-muted mb-1">Long Summary</div><div class="representation-box">${App.escapeHtml(data.long_summary.content)}</div></div>`);
      }
      summaryBox.innerHTML = parts.length > 0 ? parts.join('') : '<div class="text-sm text-muted">No summaries available</div>';
    } catch {
      summaryBox.innerHTML = '<div class="text-sm text-muted">Failed to load summaries</div>';
    }
  }
};

/* ─── Chat Tab ─── */
const ChatTab = {
  _abort: null, // set while an answer is streaming

  /* Leaving the tab ends the answer: there is nowhere left to show it. */
  stop() {
    this._abort?.abort();
    this._abort = null;
  },

  render(el) {
    el.innerHTML = `
      <div class="tab-header">
        <h2>Chat</h2>
        <p>Ask Honcho what it knows about a peer</p>
      </div>
      <div></div>
    `;
    this.mount(el.lastElementChild);
  },

  STARTERS: ['What do you know about this peer?', 'What does this peer like and dislike?', 'What has this peer been working on lately?'],

  /* Builds the chat in *el*. With *fixedPeer* (the peer panel) the peer is given
     and the options fold away; otherwise it can be picked beside the chat. */
  mount(el, fixedPeer = '') {
    const peerId = fixedPeer || App.startPeer();
    const option = (value, selected) => `<option value="${App.escapeAttr(value)}" ${value === selected ? 'selected' : ''}>${App.escapeHtml(value)}</option>`;
    const field = (id, label, control) => `<div class="chat-field"><label for="${id}">${label}</label>${control}</div>`;
    const options = `
      ${field('chat-session', 'Session', `<select class="input" id="chat-session">
        <option value="">All sessions</option>
        ${App.state.sessions.map(s => option(s.id)).join('')}
      </select>`)}
      ${field('chat-reasoning', 'Reasoning', `<select class="input" id="chat-reasoning">
        ${['minimal', 'low', 'medium', 'high', 'max'].map(r => `<option value="${r}" ${r === 'low' ? 'selected' : ''}>${r[0].toUpperCase()}${r.slice(1)}</option>`).join('')}
      </select>`)}
      <div class="chat-field hidden" id="chat-as-of-wrap">
        <label for="chat-as-of">Ask as of</label>
        <input type="date" class="input" id="chat-as-of">
        <div class="text-xs text-muted">Honcho treats this date as today. It does not limit which memories are read.</div>
      </div>`;
    el.className = fixedPeer ? 'chat-layout is-compact' : 'chat-layout';
    el.innerHTML = `
      <div class="chat-container">
        <div class="chat-messages" id="chat-messages" aria-live="polite">
          <div class="empty-state" style="padding:32px 0">
            <h3>Ask a question</h3>
            <div class="chat-starters">
              ${this.STARTERS.map(q => `<button class="btn btn-ghost btn-sm" data-starter>${q}</button>`).join('')}
            </div>
          </div>
        </div>
        <div class="chat-input-bar">
          <input type="text" class="input" id="chat-input" placeholder="What do you want to know?" aria-label="Chat message">
          <button class="btn btn-primary" id="chat-send" data-action="send-chat">Send</button>
        </div>
      </div>
      ${fixedPeer
        ? `<input type="hidden" id="chat-peer" value="${App.escapeAttr(peerId)}"><details class="chat-options"><summary>Options</summary>${options}</details>`
        : `<aside class="chat-options" aria-label="Chat options">
            ${field('chat-peer', 'Peer', `<select class="input" id="chat-peer">
              ${App.state.peers.length ? '' : '<option value="">No peers yet</option>'}
              ${App.state.peers.map(p => option(p.id, peerId)).join('')}
            </select>`)}
            ${options}
          </aside>`}
    `;

    // Older Honcho versions silently ignore as_of, so offer it only when supported.
    App.api('honcho/capabilities', { method: 'GET' }).then(caps => {
      if (caps?.features?.chat_as_of) {
        document.getElementById('chat-as-of-wrap')?.classList.remove('hidden');
      }
    }).catch(() => {});

    const peerSelect = document.getElementById('chat-peer');
    const input = document.getElementById('chat-input');
    const sendBtn = document.getElementById('chat-send');
    input.disabled = sendBtn.disabled = !peerId;
    el.querySelectorAll('[data-starter]').forEach(btn => {
      btn.disabled = !peerId;
      btn.addEventListener('click', () => { input.value = btn.textContent; this.send(); });
    });
    if (!fixedPeer) {
      peerSelect.addEventListener('change', () => {
        App.rememberPeer(peerSelect.value);
        App.go('chat', peerSelect.value); // a new conversation: answers about two peers must not mix
      });
    }

    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !sendBtn.disabled) {
        e.preventDefault();
        this.send();
      }
    });
  },

  async send() {
    if (this._abort) return;

    const peerId = document.getElementById('chat-peer').value;
    const sessionId = document.getElementById('chat-session').value || null;
    const reasoning = document.getElementById('chat-reasoning').value;
    const asOf = document.getElementById('chat-as-of').value;
    const input = document.getElementById('chat-input');
    const query = input.value.trim();
    if (!query || !peerId) return;

    input.value = '';
    this.addMessage('user', query);
    const abort = this._abort = new AbortController();
    const sendBtn = document.getElementById('chat-send');
    sendBtn.disabled = true;

    // Show typing indicator
    const typingEl = this.addMessage('assistant', '');
    typingEl.classList.add('typing');
    typingEl.innerHTML = '<span class="typing-dot"></span><span class="typing-dot"></span><span class="typing-dot"></span>';

    const ws = App.state.workspace;
    let content = '';
    let lastScroll = 0;
    const show = (text) => {
      typingEl.classList.remove('typing');
      typingEl.textContent = text;
    };

    try {
      const body = { query, stream: true, reasoning_level: reasoning };
      if (sessionId) body.session_id = sessionId;
      // Honcho uses only the UTC date; noon UTC keeps the chosen day.
      if (asOf) body.as_of = `${asOf}T12:00:00Z`;

      const response = await App.request(`workspaces/${ws.id}/peers/${peerId}/chat`, { body, signal: abort.signal });
      await App.readEvents(response, (data) => {
        if (data === '[DONE]') return;
        let chunk = data;
        try {
          const parsed = JSON.parse(data);
          if (parsed && typeof parsed === 'object') chunk = parsed.delta?.content || parsed.content || '';
        } catch {}
        if (!chunk) return;
        content += chunk;
        show(content);
        if (Date.now() - lastScroll > 100) {
          typingEl.scrollIntoView({ behavior: 'smooth', block: 'end' });
          lastScroll = Date.now();
        }
      });
      if (!content) show('(No response)');
    } catch (e) {
      if (abort.signal.aborted) return;
      show(`${content ? `${content}\n\n` : ''}Error: ${App.errorText(e)}`);
    } finally {
      if (this._abort === abort) {
        this._abort = null;
        sendBtn.disabled = false;
      }
    }
  },

  addMessage(role, content) {
    const container = document.getElementById('chat-messages');
    const empty = container.querySelector('.empty-state');
    if (empty) empty.remove();

    const el = document.createElement('div');
    el.className = `chat-msg ${role}`;
    el.textContent = content;
    container.appendChild(el);
    container.scrollTop = container.scrollHeight;
    return el;
  }
};

/* ─── Conclusions Tab ─── */
const ConclusionsTab = {
  state: {
    items: [],
    currentPeerId: null,
    currentQuery: null,
  },

  resetState() {
    this.state = { items: [], currentPeerId: null, currentQuery: null, truncated: false };
    App.state.conclusionPage = 1;
  },

  render(el) {
    el.innerHTML = `
      <div class="tab-header">
        <div class="flex items-center justify-between">
          <div>
            <h2>Conclusions</h2>
            <p>Reasoning and memories extracted by Honcho</p>
          </div>
          <button class="btn btn-ghost" data-action="view-trash">View Trash</button>
        </div>
      </div>
      <div></div>
    `;
    this.mount(el.lastElementChild);
  },

  /* Builds search and results in *el*, for *fixedPeer* (the peer panel) or for a peer picked here. */
  mount(el, fixedPeer = '') {
    const peerId = fixedPeer || App.startPeer();
    el.innerHTML = `
      <div class="search-bar">
        ${fixedPeer ? `<input type="hidden" id="conclusion-peer" value="${App.escapeAttr(peerId)}">` : `
        <select class="input" id="conclusion-peer" style="max-width:250px" aria-label="Select peer">
          ${App.state.peers.length ? '' : '<option value="">No peers yet</option>'}
          ${App.state.peers.map(p => `<option value="${App.escapeAttr(p.id)}" ${p.id === peerId ? 'selected' : ''}>${App.escapeHtml(p.id)}</option>`).join('')}
        </select>`}
        <input type="search" class="input" id="conclusion-search" placeholder="Search by word or meaning..." aria-label="Search conclusions" ${peerId ? '' : 'disabled'}>
        <button class="btn btn-primary" id="conclusion-search-btn" data-action="search-conclusions" ${peerId ? '' : 'disabled'}>Search</button>
      </div>
      <div id="conclusion-results">
        <div class="empty-state"><h3>No peers yet</h3><p>Conclusions appear once peers have talked</p></div>
      </div>
    `;
    document.getElementById('conclusion-search').addEventListener('keydown', (e) => { if (e.key === 'Enter') this.search(); });
    if (!fixedPeer) {
      const select = document.getElementById('conclusion-peer');
      select.addEventListener('change', () => {
        App.rememberPeer(select.value);
        App.noteRoute('conclusions', select.value);
        document.getElementById('conclusion-search').value = '';
        this.loadConclusions(select.value);
      });
    }
    if (peerId) this.loadConclusions(peerId);
  },

  loadConclusions(peerId) {
    return this.fetchInto(peerId, null, 'Loading...');
  },

  search() {
    const peerId = document.getElementById('conclusion-peer').value;
    const query = document.getElementById('conclusion-search').value.trim();
    if (!peerId) return undefined;
    if (!query) return this.loadConclusions(peerId);
    return this.fetchInto(peerId, query, 'Searching...');
  },

  /* Shows a peer's conclusions; with a query, text matches first and then the
     closest ones by meaning. A newer call replaces this.state, and an answer
     that belongs to an older state is dropped. */
  async fetchInto(peerId, query, label) {
    const ws = App.state.workspace;
    const results = document.getElementById('conclusion-results');
    if (!results) return;
    this.resetState();
    const state = this.state;
    state.currentPeerId = peerId;
    state.currentQuery = query;
    results.innerHTML = `<div class="loading-overlay"><div class="spinner"></div> ${label}</div>`;
    try {
      const [all, similar] = await Promise.all([
        App.api(`workspaces/${ws.id}/conclusions/list/all`, { body: { filters: { observer_id: peerId } } }),
        // Needs Honcho's embedding model; text matches still work without it.
        query ? App.api(`workspaces/${ws.id}/conclusions/query`, {
          body: { query, top_k: 25, filters: { observer: peerId, observed: peerId } },
        }).catch(() => []) : [],
      ]);
      if (this.state !== state) return;
      let items = all.conclusions || [];
      state.truncated = !!all.truncated;
      if (query) {
        const q = query.toLowerCase();
        items = items.filter(c => (c.content || '').toLowerCase().includes(q));
        const seen = new Set(items.map(c => c.id));
        items = items.concat((Array.isArray(similar) ? similar : []).filter(c => !seen.has(c.id)));
      }
      state.items = items;
      this.renderResults(results, items);
    } catch (e) {
      if (this.state !== state) return;
      results.innerHTML = `<div class="text-sm text-muted">Failed to load conclusions: ${App.escapeHtml(App.errorText(e))}</div>`;
    }
  },

  highlightKeyword(text, keyword) {
    if (!text || !keyword) return App.escapeHtml(text);
    const escaped = App.escapeHtml(text);
    const escapedKeyword = App.escapeHtml(keyword).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(`(${escapedKeyword})`, 'gi');
    return escaped.replace(regex, '<mark class="search-highlight">$1</mark>');
  },

  renderResults(container, items) {
    if (items.length === 0) {
      container.innerHTML = `
        <div class="empty-state">
          <h3>No conclusions found</h3>
          <p>${this.state.currentQuery ? 'Nothing matches this search' : "This peer has not drawn any conclusions yet"}</p>
        </div>`;
      return;
    }

    const query = this.state.currentQuery;
    const total = items.length;
    const pageSize = App.state.conclusionPageSize;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    if (App.state.conclusionPage > totalPages) App.state.conclusionPage = totalPages;
    const pageStart = (App.state.conclusionPage - 1) * pageSize;
    const pageItems = items.slice(pageStart, pageStart + pageSize);

    container.innerHTML = `
      <div class="text-sm text-muted mb-3">${total} conclusion${total !== 1 ? 's' : ''}${this.state.truncated ? ' (only the newest 5000 were read)' : ''}</div>
      <div class="flex flex-col gap-2" id="conclusion-list">
        ${pageItems.map((c, idx) => {
          const type = c.level || 'explicit'; // Honcho's own reasoning level
          const cid = c.id || `c-${idx + pageStart}`;
          const contentHtml = query ? this.highlightKeyword(c.content, query) : App.escapeHtml(c.content);
          return `
            <div class="card" data-conclusion-id="${App.escapeAttr(cid)}">
              <div class="card-header">
                <div class="flex items-center gap-2">
                  <span class="conclusion-type ${App.escapeAttr(type)}">
                    <span class="dot"></span>
                    ${App.escapeHtml(type)}
                  </span>
                  <span class="text-xs text-muted">${App.formatDate(c.created_at)}</span>
                </div>
                <button class="btn-delete-inline" data-action="delete-conclusion" data-id="${App.escapeAttr(cid)}" title="Delete conclusion">&times;</button>
              </div>
              <div style="font-size:12px;line-height:1.6;color:var(--text)">${contentHtml}</div>
              <div class="mt-2 flex gap-2">
                <span class="text-xs text-muted">Observer: <code>${App.escapeHtml(c.observer_id)}</code></span>
                <span class="text-xs text-muted">Observed: <code>${App.escapeHtml(c.observed_id)}</code></span>
              </div>
            </div>
          `;
        }).join('')}
      </div>
      ${total > pageSize ? App.renderPaginationControls(App.state.conclusionPage, totalPages, total, 'conclusions') : ''}
    `;
  },

  goToPage(page) {
    const total = this.state.items.length;
    const totalPages = Math.max(1, Math.ceil(total / App.state.conclusionPageSize));
    App.state.conclusionPage = Math.max(1, Math.min(page, totalPages));
    const results = document.getElementById('conclusion-results');
    if (results && this.state.items.length > 0) {
      this.renderResults(results, this.state.items);
      results.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  },

  deleteItem(id) {
    const ws = App.state.workspace;
    const state = this.state;
    Modal.confirm('Delete Conclusion', `Delete this conclusion from Honcho (${ws.id})? You can restore it from the trash.`, async () => {
      await App.api(`workspaces/${ws.id}/conclusions/${encodeURIComponent(id)}`, { method: 'DELETE' });
      Modal.close();
      App.toast('Conclusion moved to trash', 'success');
      if (this.state !== state) return;
      state.items = state.items.filter(c => c.id !== id);
      const results = document.getElementById('conclusion-results');
      if (results) this.renderResults(results, state.items);
    });
  },

  async viewTrash() {
    try {
      const data = await App.api('trash/conclusions', { method: 'GET' });
      const items = data.conclusions || [];

      if (items.length === 0) {
        const body = document.createElement('div');
        body.innerHTML = `
          <div class="empty-state" style="padding:32px 0">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="width:32px;height:32px"><path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
            <h3>Trash is empty</h3>
            <p>No deleted conclusions</p>
          </div>`;
        Modal.show('Trashed Conclusions', [body], () => Modal.close(), { confirmText: 'Close', confirmClass: 'btn btn-ghost' });
        return;
      }

      const container = document.createElement('div');
      container.className = 'trash-list';
      container.innerHTML = items.map(item => {
        const c = item.conclusion || {};
        const cid = c.id || 'unknown';
        const content = (c.content || '(no content)').substring(0, 200);
        const wid = item.workspace_id || '?';
        const deletedAt = item.deleted_at ? App.formatDateTime(item.deleted_at) : '—';
        const type = c.level || 'explicit';
        const isTruncated = content.length < (c.content || '').length;
        return `
          <div class="trash-item" data-trash-cid="${App.escapeAttr(cid)}">
            <div class="trash-item-meta">
              <span class="conclusion-type ${App.escapeAttr(type)}"><span class="dot"></span> ${App.escapeHtml(type)}</span>
              <span class="text-xs text-muted">from <code>${App.escapeHtml(wid)}</code></span>
              <span class="text-xs text-muted">${deletedAt}</span>
            </div>
            <div class="trash-item-content">${App.escapeHtml(content)}${isTruncated ? '...' : ''}</div>
            <div class="trash-item-actions">
              <button class="btn btn-restore btn-sm" data-action="restore-conclusion" data-id="${App.escapeAttr(cid)}">Restore</button>
              <button class="btn btn-danger-ghost btn-sm" data-action="permanent-delete-conclusion" data-id="${App.escapeAttr(cid)}">Delete Forever</button>
            </div>
          </div>
        `;
      }).join('');

      Modal.show('Trashed Conclusions', [container], () => Modal.close(), { confirmText: 'Close', confirmClass: 'btn btn-ghost' });
    } catch (e) {
      App.toast(`Failed to load trash: ${e.message}`, 'error');
    }
  },

  async restoreItem(id) {
    try {
      await App.api(`trash/conclusions/${encodeURIComponent(id)}/restore`, { method: 'POST' });
      App.toast('Conclusion restored', 'success');
      // Re-render the trash modal
      Modal.close();
      this.viewTrash();
    } catch (e) {
      App.toast(`Restore failed: ${e.message}`, 'error');
    }
  },

  async permanentDeleteItem(id) {
    Modal.confirm('Delete Forever', `Permanently delete this conclusion from trash? This cannot be undone.`, async () => {
      try {
        await App.api(`trash/conclusions/${encodeURIComponent(id)}`, { method: 'DELETE' });
        App.toast('Conclusion permanently deleted', 'success');
        Modal.close();
        // Re-render the trash modal
        this.viewTrash();
      } catch (e) {
        App.toast(`Delete failed: ${e.message}`, 'error');
      }
    });
  },
};

/* ─── Messages Tab ─── */
const MessagesTab = {
  state: { items: [], page: 0, pages: 0, sessionId: '', peerId: '' },

  async render(el) {
    this.state = { items: [], page: 0, pages: 0, sessionId: '', peerId: '' };
    const sessions = [...App.state.sessions].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    const wanted = App.state.routeArgs[0];
    const start = (sessions.find(s => s.id === wanted) || sessions[0])?.id;
    el.innerHTML = `
      <div class="tab-header">
        <h2>Messages</h2>
        <p>Browse messages across sessions</p>
      </div>
      <div class="search-bar">
        <select class="input" id="msg-session" style="max-width:300px" aria-label="Select session">
          ${sessions.length ? '' : '<option value="">No sessions yet</option>'}
          ${sessions.map(s => `<option value="${App.escapeAttr(s.id)}" ${s.id === start ? 'selected' : ''}>${App.escapeHtml(s.id)}</option>`).join('')}
        </select>
        <select class="input" id="msg-peer" style="max-width:200px" aria-label="Filter by peer">
          <option value="">All peers</option>
          ${App.state.peers.map(p => `<option value="${App.escapeHtml(p.id)}">${App.escapeHtml(p.id)}</option>`).join('')}
        </select>
      </div>
      <div id="msg-results">
        <div class="empty-state">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="width:32px;height:32px"><path d="M4 22h16a2 2 0 0 0 2-2V4a2 2 0 0 0-2-2H8a2 2 0 0 0-2 2v16a2 2 0 0 1-2 2Zm0 0a2 2 0 0 1-2-2v-9c0-1.1.9-2 2-2h2"/></svg>
          <h3>No sessions yet</h3>
          <p>Messages appear here once a session has some</p>
        </div>
      </div>
    `;
    const select = document.getElementById('msg-session');
    select.addEventListener('change', () => { App.noteRoute('messages', select.value); this.load(); });
    document.getElementById('msg-peer').addEventListener('change', () => this.load());
    this.load();
  },

  async load() {
    const sessionId = document.getElementById('msg-session').value;
    if (!sessionId) return;
    this.state = { items: [], page: 0, pages: 0, sessionId, peerId: document.getElementById('msg-peer').value };
    document.getElementById('msg-results').innerHTML = '<div class="loading-overlay"><div class="spinner"></div> Loading...</div>';
    await this.loadMore();
  },

  /* Loads the next page. Honcho pages with ?page= and ?size=. */
  async loadMore() {
    const state = this.state;
    const ws = App.state.workspace;
    const results = document.getElementById('msg-results');
    const button = results.querySelector('.btn-load-more');
    if (button) button.disabled = true;
    try {
      const data = await App.api(`workspaces/${ws.id}/sessions/${state.sessionId}/messages/list?page=${state.page + 1}&size=50`, {
        body: { filters: state.peerId ? { peer_id: state.peerId } : {} },
      });
      if (this.state !== state) return; // another load started meanwhile
      state.items = state.items.concat(data.items || []);
      state.page += 1;
      state.pages = data.pages ?? state.page;
      this.renderMessages(results);
    } catch (e) {
      if (this.state !== state) return;
      if (button) {
        button.disabled = false;
        App.toast(`Failed to load messages: ${App.errorText(e)}`, 'error');
      } else {
        results.innerHTML = `<div class="text-sm text-muted">Failed to load messages: ${App.escapeHtml(App.errorText(e))}</div>`;
      }
    }
  },

  /* Hidden messages among those loaded. */
  hiddenHere() {
    return this.state.items.map(m => m.id).filter(id => App.state.hidden.messages.includes(id));
  },

  renderMessages(container) {
    const hidden = this.hiddenHere();
    const messages = this.state.items.filter(m => !hidden.includes(m.id));
    const note = App.hiddenNote('message', hidden.length);
    const loadMoreHtml = this.state.page >= this.state.pages ? '' : `
      <div class="load-more-wrap">
        <button class="btn-load-more" data-action="load-more-messages">Load More</button>
      </div>
    `;
    if (messages.length === 0) {
      container.innerHTML = `<div class="text-sm text-muted">No messages found</div>${loadMoreHtml}${note}`;
      return;
    }

    container.innerHTML = `
      <div class="text-sm text-muted mb-3">${messages.length} message${messages.length !== 1 ? 's' : ''}</div>
      <div class="table-wrap" style="max-height:calc(100vh - 280px);overflow-y:auto">
        <table>
          <thead><tr><th>Peer</th><th>Content</th><th>Tokens</th><th>Time</th><th></th></tr></thead>
          <tbody>
            ${messages.map((m) => {
              const mid = m.id;
              return `
                <tr data-message-id="${App.escapeAttr(mid)}">
                  <td><code>${App.escapeHtml(m.peer_id)}</code></td>
                  <td class="truncate" title="${App.escapeHtml(m.content)}">${App.escapeHtml(m.content.substring(0, 150))}${m.content.length > 150 ? '...' : ''}</td>
                  <td class="mono">${m.token_count || '—'}</td>
                  <td class="mono">${App.formatDateTime(m.created_at)}</td>
                  <td>
                    <button class="btn-delete-inline" data-action="delete-message" data-id="${App.escapeAttr(mid)}" title="Hide message">&times;</button>
                  </td>
                </tr>
              `;
            }).join('')}
          </tbody>
        </table>
      </div>
      ${loadMoreHtml}${note}
    `;
  },

  deleteItem(id) {
    Modal.confirm('Hide Message', 'Hide this message? Honcho cannot delete single messages, so it stays there and only disappears from Hombre.', async () => {
      if (!await App.softDelete('message', id)) return;
      Modal.close();
      const results = document.getElementById('msg-results');
      if (results) this.renderMessages(results);
    }, 'Hide');
  }
};

/* ─── Honcho Logs ─── */
const HonchoLogs = {
  _abort: null, // set while a stream is open
  _level: '',   // level of the last line
  MAX_LINES: 5000,

  controlsHtml() {
    return `
      <div class="log-controls">
        <select id="log-container" class="input" style="max-width:290px" aria-label="Select container">
          <option value="deriver">Deriver (background worker)</option>
          <option value="api">API Server</option>
        </select>
        <button class="btn btn-primary btn-sm" id="log-start" data-action="log-start">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="width:12px;height:12px"><polygon points="5 3 19 12 5 21 5 3"/></svg>
          Start
        </button>
        <button class="btn btn-ghost btn-sm" id="log-stop" data-action="log-stop" disabled>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="width:12px;height:12px"><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg>
          Stop
        </button>
        <button class="btn btn-ghost btn-sm" id="log-clear" data-action="log-clear">Clear</button>
        <button class="btn btn-ghost btn-sm" data-action="log-download">Download</button>
        <select id="log-tail" class="input" style="max-width:180px" aria-label="Tail size">
          <option value="100">Last 100 lines</option>
          <option value="200" selected>Last 200 lines</option>
          <option value="500">Last 500 lines</option>
          <option value="1000">Last 1000 lines</option>
        </select>
      </div>
      <div class="log-controls">
        <input type="search" class="input" id="log-filter" placeholder="Filter lines..." aria-label="Filter log lines">
        <label class="log-errors-only"><input type="checkbox" id="log-errors-only"> Errors only</label>
      </div>
      <div id="log-output" class="log-output" tabindex="0" aria-label="Log output"></div>
    `;
  },

  /* Call once the controls are in the page. */
  bind() {
    const refilter = () => {
      const output = document.getElementById('log-output');
      for (const line of output.children) this.applyFilter(line);
      output.scrollTop = output.scrollHeight;
    };
    document.getElementById('log-filter').addEventListener('input', refilter);
    document.getElementById('log-errors-only').addEventListener('change', refilter);
    for (const id of ['log-container', 'log-tail']) {
      document.getElementById(id).addEventListener('change', () => { if (this._abort) this.start(); });
    }
  },

  applyFilter(line) {
    const text = document.getElementById('log-filter').value.trim().toLowerCase();
    const errorsOnly = document.getElementById('log-errors-only').checked;
    line.classList.toggle('hidden', !line.classList.contains('notice')
      && ((errorsOnly && !line.classList.contains('error')) || !line.textContent.toLowerCase().includes(text)));
  },

  /* A traceback is many lines and only some say "error": its other lines are
     indented, and take the level of the line above. */
  level(line, previous) {
    if (/\b(ERROR|CRITICAL|FATAL)\b|^Traceback|^[\w.]*(Error|Exception)\b/i.test(line)) return 'error';
    if (/\bWARN(ING)?\b/i.test(line)) return 'warning';
    return /^\s/.test(line) ? previous : '';
  },

  download() {
    const lines = [...document.getElementById('log-output').children].filter(l => !l.classList.contains('hidden'));
    if (!lines.length) { App.toast('No log lines to download', 'warning'); return; }
    const url = URL.createObjectURL(new Blob([lines.map(l => l.textContent).join('\n')], { type: 'text/plain' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `honcho-${document.getElementById('log-container').value}-${new Date().toISOString().slice(0, 19).replace(/:/g, '-')}.log`;
    a.click();
    URL.revokeObjectURL(url);
  },

  /* fetch, not EventSource: that cannot send the sign-in token, and reconnects
     (repeating the tail) each time a stopped container ends the stream. */
  async start() {
    const output = document.getElementById('log-output');
    if (!output) return;
    this.stop();
    const abort = this._abort = new AbortController();
    this.setRunning(true);
    output.innerHTML = '';
    const container = encodeURIComponent(document.getElementById('log-container').value);
    const tail = encodeURIComponent(document.getElementById('log-tail').value);
    try {
      const response = await App.request(`honcho/logs/${container}?tail=${tail}`, { method: 'GET', signal: abort.signal });
      await App.readEvents(response, (line) => this.append(output, line));
      this.append(output, '--- Stream ended. Click Start to reconnect. ---', 'warning notice');
    } catch (e) {
      if (!abort.signal.aborted) this.append(output, `--- Connection lost: ${App.errorText(e)} ---`, 'warning notice');
    }
    if (this._abort === abort) this.stop();
  },

  append(output, line, cls) {
    if (!line) return;
    const nearBottom = output.scrollHeight - output.scrollTop - output.clientHeight < 80;
    const div = document.createElement('div');
    this._level = cls ? '' : this.level(line, this._level);
    div.className = `log-line ${cls || this._level}`;
    div.textContent = line;
    output.appendChild(div);
    this.applyFilter(div);
    while (output.childElementCount > this.MAX_LINES) output.firstElementChild.remove();
    if (nearBottom) output.scrollTop = output.scrollHeight;
  },

  setRunning(on) {
    for (const [id, disabled] of [['log-start', on], ['log-stop', !on]]) {
      const el = document.getElementById(id);
      if (el) el.disabled = disabled;
    }
  },

  stop() {
    this._abort?.abort();
    this._abort = null;
    this.setRunning(false);
  },

  clear() {
    const output = document.getElementById('log-output');
    if (output) output.innerHTML = '';
  },
};

/* ─── Settings Tab ─── */
const SettingsTab = {
  dirty: {},
  users: [],
  merge: null, // the previewed merge: { source, target, strategy, result }

  async render(el) {
    el.innerHTML = `
      <div class="tab-header">
        <h2>Settings</h2>
        <p>Configure dashboard access and Honcho server models</p>
      </div>
      <div class="loading-overlay"><div class="spinner"></div> Loading settings...</div>
    `;

    const get = (path) => App.api(path, { method: 'GET' });
    const [settings, users, supabase] = await Promise.allSettled([
      get('settings/read'), get('settings/users'), get('settings/supabase'),
    ]);
    if (!el.isConnected) return;

    this.dirty = {};
    this.merge = null;
    this.setUsers(users.value?.users);
    // A section that failed to load must not be saved: blank fields would replace real data.
    this.usersError = users.reason && App.errorText(users.reason);
    this.supabaseError = supabase.reason && App.errorText(supabase.reason);
    this._supabaseConfigured = supabase.value?.configured || false;
    this._supabaseData = supabase.value?.supabase || {};

    // The other sections do not need Honcho's env file, so they always show.
    const NOTICES = {
      settings_not_configured: 'Honcho server settings are off: set HONCHO_ENV_PATH to the path of its .env file to edit them here.',
      env_file_not_found: 'Honcho server settings are unavailable: no file at HONCHO_ENV_PATH.',
    };
    this.honchoNotice = settings.status === 'fulfilled' ? ''
      : NOTICES[settings.reason.message] || `Honcho server settings failed to load: ${App.errorText(settings.reason)}`;
    this.renderSections(el, settings.value?.sections);
  },

  setUsers(users) {
    this.users = (users || []).map(u => ({
      username: u.username || '', role: u.role || 'viewer', password: '', _existing: true,
    }));
  },

  renderSections(el, sections) {
    const sectionDefs = [
      { key: 'llm', title: 'LLM Provider', icon: '🔑', expanded: true },
      { key: 'embeddings', title: 'Embeddings', icon: '📐', expanded: true },
      { key: 'memory', title: 'Memory & Dreaming', icon: '🧠', expanded: true },
      { key: 'deriver', title: 'Deriver (Background Worker)', icon: '⚙️', expanded: false },
      { key: 'dialectic', title: 'LLM Model (Dialectic)', icon: '💬', expanded: false },
      { key: 'summary', title: 'Summary', icon: '📝', expanded: false },
      { key: 'dream', title: 'Dream', icon: '💤', expanded: false },
      { key: 'advanced', title: 'Advanced (Read-only)', icon: '🔧', expanded: false },
    ];

    let html = '<div class="flex flex-col gap-2">';

    // Dashboard Credentials section (at the very top)
    html += this.renderCredentialsSection();

    // Supabase section
    html += this.renderSupabaseSection();

    if (!sections) html += `<div class="card text-sm text-muted">${App.escapeHtml(this.honchoNotice)}</div>`;
    for (const def of sections ? sectionDefs : []) {
      const sectionData = sections[def.key];
      const dirtyKeys = this.getSectionDirtyKeys(def.key, sectionData);
      const dirtyDot = dirtyKeys.length > 0 ? '<span class="settings-dirty-dot"></span>' : '';

      html += `
        <div class="accordion ${def.expanded ? 'open' : ''}" data-section="${def.key}">
          <div class="accordion-header" data-action="toggle-accordion">
            <div class="flex items-center gap-2">
              <span>${def.title}</span>
              ${dirtyDot}
            </div>
            <svg class="chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>
          </div>
          <div class="accordion-body">
            <div class="accordion-content">
              ${this.renderSectionFields(def.key, sectionData)}
            </div>
          </div>
        </div>
      `;
    }

    // Workspace Merge section (between advanced and sticky bar)
    html += this.renderMergeSection();

    // Sync section
    html += this.renderSyncSection();

    // Honcho Logs section
    html += this.renderHonchoLogsSection();

    html += !sections ? '</div>' : `
      <div class="settings-sticky-bar">
        <button class="btn btn-ghost" data-action="settings-backup">Create Backup</button>
        <button class="btn btn-ghost" data-action="settings-restore">Restore Backup</button>
        <button class="btn btn-primary" data-action="settings-apply" style="background:var(--green);color:var(--surface)">Save & Restart</button>
      </div>
    </div>`;

    el.innerHTML = html;
    this.bindEvents(el);
    this.updateDirtyIndicators(el);
  },

  loadError(message) {
    return `<div class="text-sm" style="color:var(--destructive);padding:8px 0">Failed to load: ${App.escapeHtml(message)}. Open Settings again to retry.</div>`;
  },

  credentialRows() {
    if (this.usersError) return this.loadError(this.usersError);
    if (this.users.length === 0) {
      return '<div class="text-sm text-muted" style="padding:8px 0">No users configured in Hombre. Set DASHBOARD_USER and DASHBOARD_PASSWORD (or DASHBOARD_USERS) to turn on the login.</div>';
    }
    return this.users.map((u, idx) => `
      <div class="credentials-row">
        <input type="text" class="input" placeholder="username" value="${App.escapeAttr(u.username)}" data-cred-field="username" aria-label="Username" ${u._existing ? 'readonly' : ''}>
        <select class="input" data-cred-field="role" aria-label="Role">
          ${['admin', 'editor', 'viewer'].map(r => `<option value="${r}" ${u.role === r ? 'selected' : ''}>${r[0].toUpperCase()}${r.slice(1)}</option>`).join('')}
        </select>
        <input type="password" class="input" placeholder="${u._existing ? 'unchanged' : 'at least 8 characters'}" value="${App.escapeAttr(u.password)}" data-cred-field="password" aria-label="Password" autocomplete="new-password">
        <button class="btn-delete-inline" data-action="credential-delete" data-credential-idx="${idx}" title="Remove user">&times;</button>
      </div>`).join('');
  },

  renderCredentialsSection() {
    return `
      <div class="accordion open" data-section="credentials">
        <div class="accordion-header" data-action="toggle-accordion">
          <div class="flex items-center gap-2">
            <span>🔐 Dashboard Access</span>
          </div>
          <svg class="chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>
        </div>
        <div class="accordion-body">
          <div class="accordion-content">
            <div class="credentials-list" id="credentials-list">
              ${this.credentialRows()}
            </div>
            <div class="flex gap-2 mt-3">
              <button class="btn btn-ghost" data-action="credential-add" ${this.usersError ? 'disabled' : ''}>+ Add User</button>
              <button class="btn btn-primary" data-action="credential-save" ${this.usersError ? 'disabled' : ''}>Save Credentials</button>
            </div>
          </div>
        </div>
      </div>
    `;
  },

  supabaseKeyHint(key) {
    return this._supabaseData[key] ? `${this._supabaseData[key]} (leave blank to keep)` : 'not set';
  },

  supabaseStatus() {
    return this._supabaseConfigured
      ? '<span class="status-dot status-dot-green"></span><span class="text-xs" style="color:var(--green)">Configured</span>'
      : '<span class="status-dot status-dot-gray"></span><span class="text-xs text-muted">Not Configured</span>';
  },

  renderSupabaseSection() {
    return `
      <div class="accordion" data-section="supabase">
        <div class="accordion-header" data-action="toggle-accordion">
          <div class="flex items-center gap-2">
            <span>⚡ Supabase</span>
            <span id="supabase-status" class="flex items-center gap-2">${this.supabaseStatus()}</span>
          </div>
          <svg class="chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>
        </div>
        <div class="accordion-body">
          <div class="accordion-content">
            <div class="text-xs text-muted mb-2">Supabase credentials for dashboard auth and database storage. Changes take effect immediately.</div>
            <div class="flex flex-col gap-2">
              <div class="settings-field">
                <label>Project URL</label>
                <input type="text" class="input" id="supabase-url" placeholder="https://your-project.supabase.co" value="${App.escapeAttr(this._supabaseData.SUPABASE_URL)}">
              </div>
              <div class="settings-field">
                <label>Anon Key (public)</label>
                <div class="settings-masked">
                  <input type="password" class="input" id="supabase-key" value="" placeholder="${App.escapeAttr(this.supabaseKeyHint('SUPABASE_KEY'))}">
                  <button class="settings-mask-toggle" data-action="toggle-mask" data-key="supabase-key">show</button>
                </div>
              </div>
              <div class="settings-field">
                <label>Service Role Key (secret)</label>
                <div class="settings-masked">
                  <input type="password" class="input" id="supabase-service-key" value="" placeholder="${App.escapeAttr(this.supabaseKeyHint('SUPABASE_SERVICE_KEY'))}">
                  <button class="settings-mask-toggle" data-action="toggle-mask" data-key="supabase-service-key">show</button>
                </div>
              </div>
            </div>
            <div class="flex gap-2 mt-3">
              <button class="btn btn-primary" data-action="supabase-save" ${this.supabaseError ? 'disabled' : ''}>Save Supabase Config</button>
            </div>
          </div>
        </div>
      </div>
    `;
  },

  getSectionDirtyKeys(sectionKey, sectionData) {
    if (!sectionData) return [];
    if (typeof sectionData === 'object' && !Array.isArray(sectionData)) {
      const keys = [];
      for (const [k, v] of Object.entries(sectionData)) {
        if (typeof v === 'object' && v !== null) {
          for (const [subK, subV] of Object.entries(v)) {
            if (this.dirty[subK] !== undefined && this.dirty[subK] !== subV) {
              keys.push(subK);
            }
          }
        } else {
          if (this.dirty[k] !== undefined && this.dirty[k] !== v) {
            keys.push(k);
          }
        }
      }
      return keys;
    }
    return [];
  },

  renderSectionFields(sectionKey, data) {
    if (!data) return '';

    if (sectionKey === 'dream') {
      let html = '';
      const groups = [
        { title: 'Deduction', prefix: 'DREAM_DEDUCTION' },
        { title: 'Induction', prefix: 'DREAM_INDUCTION' },
      ];
      for (const group of groups) {
        const groupData = {};
        for (const [k, v] of Object.entries(data)) {
          if (k.includes(group.prefix)) groupData[k] = v;
        }
        html += `
          <div class="mb-3">
            <div class="text-xs font-medium text-muted mb-2" style="text-transform:uppercase;letter-spacing:0.05em">${group.title}</div>
            <div class="flex flex-col gap-2">
              ${Object.entries(groupData).map(([key, val]) => this.renderField(key, val)).join('')}
            </div>
          </div>
        `;
      }
      return html;
    }

    if (typeof data === 'object' && !Array.isArray(data)) {
      return `<div class="flex flex-col gap-2">${Object.entries(data).map(([key, val]) => this.renderField(key, val)).join('')}</div>`;
    }

    return '';
  },

  addUser() {
    this.collectUsersFromDOM();
    this.users.push({ username: '', role: 'viewer', password: '', _existing: false });
    this.renderCredentialList();
  },

  deleteUser(idx) {
    this.collectUsersFromDOM();
    this.users.splice(idx, 1);
    this.renderCredentialList();
  },

  collectUsersFromDOM() {
    document.querySelectorAll('.credentials-row').forEach((row, idx) => {
      const value = (field) => row.querySelector(`[data-cred-field="${field}"]`).value;
      Object.assign(this.users[idx], { username: value('username').trim(), role: value('role'), password: value('password') });
    });
  },

  renderCredentialList() {
    const list = document.getElementById('credentials-list');
    if (list) list.innerHTML = this.credentialRows();
  },

  async saveUsers() {
    this.collectUsersFromDOM();
    const users = this.users.filter(u => u.username).map(u => ({
      username: u.username, role: u.role, ...(u.password ? { password: u.password } : {}),
    }));
    try {
      await App.api('settings/users', { body: { users } });
      this.setUsers(users);
      this.renderCredentialList();
      App.toast('Credentials saved', 'success');
    } catch (e) {
      App.toast(`Failed to save credentials: ${App.errorText(e)}`, 'error');
    }
  },

  /* The server only shows masked keys, so the key fields start blank and blank
     means "keep". Clearing the URL turns Supabase off. */
  async saveSupabase() {
    const value = (id) => document.getElementById(id).value.trim();
    const url = value('supabase-url');
    const body = { SUPABASE_URL: url };
    for (const [key, id] of [['SUPABASE_KEY', 'supabase-key'], ['SUPABASE_SERVICE_KEY', 'supabase-service-key']]) {
      if (!url) body[key] = '';
      else if (value(id)) body[key] = value(id);
    }
    try {
      await App.api('settings/supabase', { body });
      App.toast('Supabase config saved', 'success');
      // Only this section: the others may hold unsaved edits.
      const saved = await App.api('settings/supabase', { method: 'GET' });
      this._supabaseConfigured = saved.configured;
      this._supabaseData = saved.supabase || {};
      const status = document.getElementById('supabase-status');
      if (!status) return;
      status.innerHTML = this.supabaseStatus();
      for (const [key, id] of [['SUPABASE_KEY', 'supabase-key'], ['SUPABASE_SERVICE_KEY', 'supabase-service-key']]) {
        const input = document.getElementById(id);
        input.value = '';
        input.placeholder = this.supabaseKeyHint(key);
      }
    } catch (e) {
      App.toast(`Failed to save Supabase config: ${App.errorText(e)}`, 'error');
    }
  },

  renderMergeSection() {
    const workspaces = App.state.workspaces;
    const wsOptions = workspaces.map(w =>
      `<option value="${App.escapeAttr(w.id)}">${App.escapeHtml(w.id)}</option>`
    ).join('');

    const strategyOptions = [
      { value: 'skip', label: 'Skip (don\'t merge conflicting items)' },
      { value: 'rename', label: 'Rename (add -merged suffix)' },
    ];

    const strategyRadios = strategyOptions.map(opt => `
      <label class="merge-strategy-option">
        <input type="radio" name="merge-strategy" value="${opt.value}" ${opt.value === 'rename' ? 'checked' : ''}>
        <span>${opt.label}</span>
      </label>
    `).join('');

    return `
      <div class="accordion" data-section="merge">
        <div class="accordion-header" data-action="toggle-accordion">
          <div class="flex items-center gap-2">
            <span>🔀 Workspace Merge</span>
          </div>
          <svg class="chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>
        </div>
        <div class="accordion-body">
          <div class="accordion-content">
            <div class="merge-warning">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="width:16px;height:16px;flex-shrink:0"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>
              <span>Merging adds peers and sessions to the target and cannot be undone. Preview before executing.</span>
            </div>

            <div class="merge-fields">
              <div class="settings-field">
                <label>Source Workspace</label>
                <select class="input" id="merge-source-ws" aria-label="Source workspace">
                  <option value="">Select source...</option>
                  ${wsOptions}
                </select>
              </div>

              <div class="settings-field">
                <label>Target Workspace</label>
                <select class="input" id="merge-target-ws" aria-label="Target workspace">
                  <option value="">Select target...</option>
                  ${wsOptions}
                </select>
              </div>
            </div>

            <div class="settings-field">
              <label>Conflict Strategy</label>
              <div class="merge-strategy-list">
                ${strategyRadios}
              </div>
            </div>

            <div class="merge-actions">
              <button class="btn btn-ghost" data-action="merge-preview" id="merge-preview-btn">Preview Merge</button>
              <button class="btn btn-primary" data-action="merge-execute" id="merge-execute-btn" disabled style="background:var(--destructive);color:#fff">Execute Merge</button>
            </div>

            <div id="merge-preview-results"></div>
          </div>
        </div>
      </div>
    `;
  },

  renderMergePreview({ result, strategy }) {
    const strategyLabel = strategy === 'skip' ? 'skipped' : 'renamed with -merged suffix';
    const strategyAction = strategy === 'skip' ? 'will be skipped (not copied)' : 'will be renamed (id-merged)';
    const strategyActionSessions = strategy === 'skip' ? 'will be skipped (not copied)' : 'will be renamed (id-merged)';

    const nonConflicting = result.non_conflicting || [];
    const conflicts = result.conflicts || [];
    const conflictDetails = result.conflict_details || [];
    const sessionConflicts = result.session_conflicts || [];
    const sessionsNonConflicting = result.sessions_non_conflicting || 0;

    // Build conflict detail map for peer creation dates
    const detailMap = {};
    for (const d of conflictDetails) {
      detailMap[d.id] = d;
    }

    // Peer sections
    let peerCopyHtml = '';
    if (nonConflicting.length > 0) {
      const names = nonConflicting.map(id => `<code>${App.escapeHtml(id)}</code>`).join(', ');
      peerCopyHtml = `
        <div class="merge-preview-section">
          <div class="merge-preview-section-title" style="color:var(--green)">
            Would be copied (${nonConflicting.length})
          </div>
          <div class="merge-preview-id-list">${names}</div>
        </div>
      `;
    } else {
      peerCopyHtml = `
        <div class="merge-preview-section">
          <div class="merge-preview-section-title" style="color:var(--text-dim)">
            Would be copied (0)
          </div>
          <div class="text-xs text-muted">All source peers already exist in the target workspace</div>
        </div>
      `;
    }

    let peerConflictHtml = '';
    if (conflicts.length > 0) {
      const conflictEntries = conflicts.map(id => {
        const detail = detailMap[id];
        let meta = '';
        if (detail) {
          const srcDate = detail.source_created && detail.source_created !== 'unknown'
            ? `source created ${App.formatDate(detail.source_created)}` : '';
          const tgtDate = detail.target_created && detail.target_created !== 'unknown'
            ? `target created ${App.formatDate(detail.target_created)}` : '';
          const parts = [srcDate, tgtDate].filter(Boolean);
          if (parts.length > 0) meta = ` <span class="text-muted">(${parts.join(' / ')})</span>`;
        }
        return `<code>${App.escapeHtml(id)}</code>${meta}`;
      }).join('');

      peerConflictHtml = `
        <div class="merge-preview-section">
          <div class="merge-preview-section-title" style="color:var(--amber)">
            Conflicts (${conflicts.length})
          </div>
          <div class="merge-preview-id-list">${conflictEntries}</div>
          <div class="text-xs text-muted mt-1">
            These exist in both workspaces and ${strategyAction}.
          </div>
        </div>
      `;
    }

    // Session sections
    let sessionCopyHtml = `
      <div class="merge-preview-section">
        <div class="merge-preview-section-title" style="color:var(--green)">
          Would be copied (${sessionsNonConflicting})
        </div>
        ${sessionsNonConflicting === 0
          ? '<div class="text-xs text-muted">All source sessions already exist in the target workspace</div>'
          : `<div class="text-xs text-muted">${sessionsNonConflicting} session${sessionsNonConflicting !== 1 ? 's' : ''} unique to the source will be created in the target</div>`
        }
      </div>
    `;

    let sessionConflictHtml = '';
    if (sessionConflicts.length > 0) {
      const sessionNames = sessionConflicts.map(id => `<code>${App.escapeHtml(id)}</code>`).join(', ');
      sessionConflictHtml = `
        <div class="merge-preview-section">
          <div class="merge-preview-section-title" style="color:var(--amber)">
            Conflicts (${sessionConflicts.length})
          </div>
          <div class="merge-preview-id-list">${sessionNames}</div>
          <div class="text-xs text-muted mt-1">
            These exist in both workspaces and ${strategyActionSessions}.
          </div>
        </div>
      `;
    }

    // Summary stats line
    const totalWillCopy = nonConflicting.length + sessionsNonConflicting;
    const totalConflicts = conflicts.length + sessionConflicts.length;
    const totalWillSkipOrRename = totalConflicts;

    return `
      <div class="merge-preview-box">
        <div class="merge-preview-header">Preview Results</div>

        <div class="merge-preview-stats">
          <div class="merge-stat">
            <span class="merge-stat-label">Source:</span>
            <span>${result.source_peers || 0} peers, ${result.source_sessions || 0} sessions</span>
          </div>
          <div class="merge-stat">
            <span class="merge-stat-label">Target:</span>
            <span>${result.target_peers || 0} peers, ${result.target_sessions || 0} sessions</span>
          </div>
          <div class="merge-stat">
            <span class="merge-stat-label">Action:</span>
            <span>${totalWillCopy} item${totalWillCopy !== 1 ? 's' : ''} will be copied, ${totalWillSkipOrRename} conflict${totalWillSkipOrRename !== 1 ? 's' : ''} ${strategyLabel}</span>
          </div>
        </div>

        <div class="merge-preview-section-group">
          <div class="merge-preview-group-header">Peers</div>
          ${peerCopyHtml}
          ${peerConflictHtml}
        </div>

        <div class="merge-preview-section-group">
          <div class="merge-preview-group-header">Sessions</div>
          ${sessionCopyHtml}
          ${sessionConflictHtml}
        </div>

        <div class="merge-preview-note">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="width:14px;height:14px;flex-shrink:0"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>
          <span>Merge only copies peers and session structure. <strong>Messages, conclusions, and peer memory are NOT transferred.</strong></span>
        </div>
      </div>
    `;
  },

  /* Forgets the preview; a merge can only run exactly as previewed. */
  clearMergePreview() {
    this.merge = null;
    document.getElementById('merge-preview-results').innerHTML = '';
    document.getElementById('merge-execute-btn').disabled = true;
  },

  async previewMerge() {
    const source = document.getElementById('merge-source-ws').value;
    const target = document.getElementById('merge-target-ws').value;
    const strategy = document.querySelector('input[name="merge-strategy"]:checked').value;
    if (!source || !target) return App.toast('Select both source and target workspaces', 'warning');
    if (source === target) return App.toast('Source and target must be different', 'warning');

    this.clearMergePreview();
    const merge = this.merge = { source, target, strategy, result: null };
    const btn = document.getElementById('merge-preview-btn');
    const box = document.getElementById('merge-preview-results');
    btn.disabled = true;
    box.innerHTML = '<div class="loading-overlay"><div class="spinner"></div> Loading preview...</div>';
    try {
      const result = await App.api('workspaces/merge/preview', {
        body: { source_workspace_id: source, target_workspace_id: target, conflict_strategy: strategy },
      });
      if (this.merge !== merge) return undefined; // the selection changed meanwhile
      merge.result = result;
      box.innerHTML = this.renderMergePreview(merge);
      document.getElementById('merge-execute-btn').disabled = false;
    } catch (e) {
      if (this.merge === merge) {
        box.innerHTML = `<div class="text-sm" style="color:var(--destructive)">Preview failed: ${App.escapeHtml(App.errorText(e))}</div>`;
      }
    } finally {
      btn.disabled = false;
    }
    return undefined;
  },

  executeMerge() {
    const merge = this.merge;
    if (!merge?.result) return;
    Modal.confirm(
      'Execute Workspace Merge',
      `Merge "${merge.source}" into "${merge.target}" using "${merge.strategy}" strategy? This cannot be undone.`,
      async () => {
        Modal.close();
        this.clearMergePreview(); // running it twice would copy everything again
        const box = document.getElementById('merge-preview-results');
        box.innerHTML = '<div class="loading-overlay"><div class="spinner"></div> Merging workspaces...</div>';
        try {
          const r = await App.api('workspaces/merge', {
            body: { source_workspace_id: merge.source, target_workspace_id: merge.target, conflict_strategy: merge.strategy },
          });
          const errors = r.errors || [];
          box.innerHTML = `<div class="text-sm">Copied ${r.peers_copied} peers and ${r.sessions_copied} sessions, skipped ${r.peers_skipped + r.sessions_skipped}.</div>
            ${errors.length ? `<div class="text-sm" style="color:var(--destructive)">${errors.length} failed:<br>${errors.slice(0, 10).map(x => App.escapeHtml(x)).join('<br>')}</div>` : ''}`;
          App.toast(errors.length ? `Merge finished with ${errors.length} error(s)` : 'Merge completed', errors.length ? 'warning' : 'success');
          await App.loadPeersAndSessions();
        } catch (e) {
          box.innerHTML = `<div class="text-sm" style="color:var(--destructive)">Merge failed: ${App.escapeHtml(App.errorText(e))}. Part of it may have been copied; preview again before retrying.</div>`;
        }
      },
      'Merge'
    );
  },

  // Honcho v3.7.0 tunables: control type, label and help text.
  FIELD_META: {
    PEER_CARD_ENABLED: { type: 'bool', label: 'Peer cards enabled', help: 'Master switch. Cards are only written by dreams (card_refresh, or omni when the model decides to).' },
    DREAM_ENABLED: { type: 'bool', label: 'Dreaming enabled', help: 'Background consolidation that deduces/induces new conclusions.' },
    DREAM_ENABLED_TYPES: { type: 'text', label: 'Enabled dream types', help: 'JSON list. Only "omni" is scheduled automatically; "card_refresh" runs only when you trigger it (Dreams tab / Refresh card).' },
    DREAM_DOCUMENT_THRESHOLD: { type: 'int', min: 1, max: 1000, label: 'Conclusions before a dream', help: 'New conclusions needed to schedule a dream (1-1000, default 50).' },
    DREAM_IDLE_TIMEOUT_MINUTES: { type: 'int', min: 1, max: 1440, label: 'Idle minutes before a dream', help: 'Peer must be idle this long (default 60).' },
    DREAM_MIN_HOURS_BETWEEN_DREAMS: { type: 'int', min: 1, max: 72, label: 'Min hours between dreams', help: 'Cooldown per peer (default 8).' },
    DERIVER_ENABLED: { type: 'bool', label: 'Deriver enabled', help: 'Turns message processing into conclusions.' },
    DERIVER_WORKERS: { type: 'int', min: 1, max: 512, label: 'Workers', help: 'Concurrency per deriver process.' },
    DERIVER_FLUSH_ENABLED: { type: 'bool', label: 'Flush immediately', help: 'Process every message at once instead of batching (more, smaller model calls).' },
    DERIVER_REPRESENTATION_BATCH_MAX_AGE_SECONDS: { type: 'int', min: 0, max: 604800, label: 'Batch max age (s)', help: 'Wait at most this long for a batch to fill (default 1800).' },
    DERIVER_REPRESENTATION_BATCH_TARGET_INPUT_TOKENS: { type: 'int', min: 128, max: 16384, label: 'Batch target tokens', help: 'New-message tokens needed to process a batch (default 1024).' },
    SUMMARY_ENABLED: { type: 'bool', label: 'Summaries enabled', help: '' },
    SUMMARY_MESSAGES_PER_SHORT_SUMMARY: { type: 'int', min: 1, max: 100, label: 'Messages per short summary', help: 'Default 20.' },
    SUMMARY_MESSAGES_PER_LONG_SUMMARY: { type: 'int', min: 1, max: 500, label: 'Messages per long summary', help: 'Default 60.' },
  },

  renderField(key, value) {
    const meta = this.FIELD_META[key];
    if (meta) {
      const cur = this.dirty[key] !== undefined ? this.dirty[key] : value;
      const help = meta.help ? `<div class="text-xs text-muted" style="margin-top:2px">${App.escapeHtml(meta.help)}</div>` : '';
      let control;
      if (meta.type === 'bool') {
        const v = String(cur).toLowerCase();
        control = `<select class="input" data-key="${App.escapeAttr(key)}">
          <option value=""${v === '' ? ' selected' : ''}>Honcho default (unset)</option>
          <option value="true"${v === 'true' ? ' selected' : ''}>On</option>
          <option value="false"${v === 'false' ? ' selected' : ''}>Off</option></select>`;
      } else if (meta.type === 'int') {
        control = `<input type="number" class="input" data-key="${App.escapeAttr(key)}" min="${meta.min}" max="${meta.max}" value="${App.escapeAttr(cur)}" placeholder="Honcho default">`;
      } else {
        control = `<input type="text" class="input" data-key="${App.escapeAttr(key)}" value="${App.escapeAttr(cur)}" placeholder="Honcho default">`;
      }
      return `<div class="settings-field"><label>${App.escapeHtml(meta.label)}</label>${control}${help}</div>`;
    }
    const isApiKey = key.includes('API_KEY');
    const isUrl = key.includes('BASE_URL') || key.includes('CACHE_URL') || key.includes('DB_CONNECTION');
    const isNumber = key.includes('DIMENSIONS');
    const isReadonly = key.includes('DB_CONNECTION') || key.includes('CACHE_') || key.includes('VECTOR_STORE') || key === 'LOG_LEVEL' || key === 'AUTH_USE_AUTH';
    const displayValue = this.dirty[key] !== undefined ? this.dirty[key] : value;

    const label = key.split('__').pop().replace(/_/g, ' ');

    if (isApiKey) {
      // The server never returns key values; this is a write-only field.
      return `
        <div class="settings-field">
          <label>${App.escapeHtml(label)}</label>
          <div class="settings-masked">
            <input type="password" class="input" data-key="${App.escapeAttr(key)}" value="${App.escapeAttr(this.dirty[key] !== undefined ? this.dirty[key] : '')}" ${isReadonly ? 'readonly' : ''} placeholder="Leave blank to keep existing key">
            <button class="settings-mask-toggle" data-action="toggle-mask" data-key="${App.escapeAttr(key)}">show</button>
          </div>
        </div>
      `;
    }

    if (isNumber) {
      return `
        <div class="settings-field">
          <label>${App.escapeHtml(label)}</label>
          <input type="number" class="input" data-key="${App.escapeAttr(key)}" value="${App.escapeAttr(displayValue)}" ${isReadonly ? 'readonly' : ''}>
        </div>
      `;
    }

    if (isUrl || key.includes('MODEL') || key.includes('TRANSPORT')) {
      return `
        <div class="settings-field">
          <label>${App.escapeHtml(label)}</label>
          <input type="text" class="input" data-key="${App.escapeAttr(key)}" value="${App.escapeAttr(displayValue)}" ${isReadonly ? 'readonly' : ''} placeholder="${App.escapeAttr(key)}">
        </div>
      `;
    }

    return `
      <div class="settings-field">
        <label>${App.escapeHtml(label)}</label>
        <input type="text" class="input" data-key="${App.escapeAttr(key)}" value="${App.escapeAttr(displayValue)}" ${isReadonly ? 'readonly' : ''}>
      </div>
    `;
  },

  bindEvents(el) {
    el.querySelectorAll('[data-action="toggle-accordion"]').forEach(header => {
      header.setAttribute('role', 'button');
      header.setAttribute('tabindex', '0');
      const accordion = header.closest('.accordion');
      header.setAttribute('aria-expanded', accordion.classList.contains('open') ? 'true' : 'false');
      header.addEventListener('click', () => {
        accordion.classList.toggle('open');
        header.setAttribute('aria-expanded', accordion.classList.contains('open') ? 'true' : 'false');
      });
      header.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          accordion.classList.toggle('open');
          header.setAttribute('aria-expanded', accordion.classList.contains('open') ? 'true' : 'false');
        }
      });
    });

    el.querySelectorAll('[data-action="toggle-mask"]').forEach(btn => {
      btn.addEventListener('click', () => {
        const input = btn.parentElement.querySelector('input');
        if (input.type === 'password') {
          input.type = 'text';
          btn.textContent = 'hide';
        } else {
          input.type = 'password';
          btn.textContent = 'show';
        }
      });
    });

    el.querySelectorAll('input[data-key], select[data-key]').forEach(input => {
      input.addEventListener('input', () => {
        this.dirty[input.dataset.key] = input.value;
        this.updateDirtyIndicators(el);
      });
    });

    el.querySelector('[data-action="settings-apply"]')?.addEventListener('click', () => this.applyAndRestart(el));
    el.querySelector('[data-action="settings-backup"]')?.addEventListener('click', () => this.backup(el));
    el.querySelector('[data-action="settings-restore"]')?.addEventListener('click', () => this.restore(el));

    // Merge event handlers
    el.querySelector('[data-action="merge-preview"]')?.addEventListener('click', () => this.previewMerge());
    el.querySelector('[data-action="merge-execute"]')?.addEventListener('click', () => this.executeMerge());

    el.querySelectorAll('#merge-source-ws, #merge-target-ws, input[name="merge-strategy"]').forEach(input =>
      input.addEventListener('change', () => this.clearMergePreview()));

    HonchoLogs.bind();

    // Credentials event handlers
    el.querySelector('[data-action="credential-add"]')?.addEventListener('click', () => this.addUser());
    el.querySelector('[data-action="credential-save"]')?.addEventListener('click', () => this.saveUsers());

    // Supabase event handlers
    el.querySelector('[data-action="supabase-save"]')?.addEventListener('click', () => this.saveSupabase());

    el.querySelector('#credentials-list').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-action="credential-delete"]');
      if (btn) this.deleteUser(parseInt(btn.dataset.credentialIdx, 10));
    });
  },

  updateDirtyIndicators(el) {
    const dirtyCount = Object.keys(this.dirty).length;
    const applyBtn = el.querySelector('[data-action="settings-apply"]');
    if (applyBtn) applyBtn.disabled = dirtyCount === 0;
  },

  async applyAndRestart(el) {
    const applyBtn = el.querySelector('[data-action="settings-apply"]');
    // Never write an empty value for a typed tunable or an API key: Honcho refuses
    // to start on an empty bool/int, and the server blanks key fields.
    const keep = (k, v) => String(v).trim() === '' && (this.FIELD_META[k] || k.includes('API_KEY'));
    const entries = Object.entries(this.dirty);
    const skipped = entries.filter(([k, v]) => keep(k, v)).length;
    applyBtn.disabled = true;
    applyBtn.textContent = 'Saving...';
    try {
      await App.api('settings/write', { body: { settings: Object.fromEntries(entries.filter(([k, v]) => !keep(k, v))) } });
      this.dirty = {};
      if (skipped) App.toast(`${skipped} blank field(s) kept their old value. Remove them from Honcho's .env to use its defaults.`, 'warning');
      applyBtn.textContent = 'Restarting...';
      await this.restartHoncho('Saved');
    } catch (e) {
      App.toast(`Save failed: ${App.errorText(e).replace(/^invalid_value: /, '')}`, 'error');
    }
    applyBtn.textContent = 'Save & Restart';
    this.updateDirtyIndicators(el);
  },

  /* Restarts Honcho and waits until it answers. *done* names what already succeeded. */
  async restartHoncho(done) {
    try {
      await App.api('settings/restart', { body: {} });
    } catch (e) {
      App.toast(`${done}, but Hombre could not restart Honcho (${App.errorText(e)}). Restart it yourself to apply the change.`, 'warning');
      return;
    }
    for (let i = 0; i < 30; i++) {
      await new Promise(r => setTimeout(r, 2000));
      try {
        await App.api('workspaces/list?size=1', { body: {} });
        App.toast(`${done}. Honcho is back up.`, 'success');
        return;
      } catch {}
    }
    App.toast(`${done}, but Honcho has not answered for a minute. Check its logs.`, 'error');
  },

  async backup(el) {
    try {
      await App.api('settings/backup', { body: {} });
      const btn = el.querySelector('[data-action="settings-backup"]');
      btn.textContent = 'Backed up';
      setTimeout(() => { btn.textContent = 'Create Backup'; }, 2000);
    } catch (e) {
      App.toast(`Backup failed: ${e.message}`, 'error');
    }
  },

  async restore(el) {
    try {
      const data = await App.api('settings/backups', { method: 'GET' });
      const backups = data.backups || [];

      if (backups.length === 0) {
        App.toast('No backups found', 'warning');
        return;
      }

      // Build backup list for modal
      const listDiv = document.createElement('div');
      listDiv.className = 'backup-list';
      backups.forEach((b, idx) => {
        const item = document.createElement('label');
        item.className = 'backup-item';
        item.innerHTML = `
          <input type="radio" name="backup-pick" value="${App.escapeAttr(b.filename)}" ${idx === 0 ? 'checked' : ''}>
          <div class="backup-info">
            <div class="backup-name">${App.escapeHtml(b.filename)}</div>
            <div class="backup-meta">${App.formatDateTime(b.modified)} &middot; ${(b.size / 1024).toFixed(1)} KB</div>
          </div>
        `;
        listDiv.appendChild(item);
      });

      Modal.show('Restore Backup', [
        listDiv,
        (() => {
          const note = document.createElement('div');
          note.className = 'text-xs text-muted mt-2';
          note.textContent = 'Select a backup and confirm. The server will restart after restoring.';
          return note;
        })(),
      ], async () => {
        const selected = document.querySelector('input[name="backup-pick"]:checked');
        if (!selected) return;
        const filename = selected.value;

        Modal.close();

        try {
          await App.api('settings/restore', { body: { filename } });
        } catch (e) {
          App.toast(e.message === 'backup_is_not_honcho_env'
            ? 'This backup holds Hombre\'s own settings, not Honcho\'s. Nothing was changed.'
            : `Restore failed: ${App.errorText(e)}`, 'error');
          return;
        }
        App.toast('Backup restored, restarting Honcho...', 'info');
        await this.restartHoncho('Backup restored');
        if (el.isConnected) this.render(el);
      }, { confirmText: 'Restore' });
    } catch (e) {
      App.toast(`Failed to load backups: ${e.message}`, 'error');
    }
  },

  renderSyncSection() {
    return `
      <div class="accordion" data-section="sync">
        <div class="accordion-header" data-action="toggle-accordion">
          <div class="flex items-center gap-2">
            <span>🔄 Sync</span>
          </div>
          <svg class="chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>
        </div>
        <div class="accordion-body">
          <div class="accordion-content">
            <div class="text-xs text-muted mb-2">Manually trigger a sync to Honcho and monitor queue status.</div>
            <div class="flex gap-2 mb-3">
              <button class="btn btn-primary" data-action="sync-trigger" id="sync-trigger-btn">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="width:14px;height:14px"><path d="M21 12a9 9 0 0 1-9 9m9-9a9 9 0 0 0-9-9m9 9H3m9 9a9 9 0 0 1-9-9m9 9c1.66 0 3-4.03 3-9s-1.34-9-3-9m0 18c-1.66 0-3-4.03-3-9s1.34-9 3-9"/></svg>
                Sync Now
              </button>
              <button class="btn btn-ghost" data-action="sync-refresh" id="sync-refresh-btn">Refresh Status</button>
            </div>
            <div id="sync-status-display">
              <div class="sync-status-empty text-sm text-muted" style="padding:12px;text-align:center;border:1px dashed var(--border);border-radius:var(--radius-sm)">
                Click "Refresh Status" to check queue status
              </div>
            </div>
          </div>
        </div>
      </div>
    `;
  },

  renderHonchoLogsSection() {
    return `
      <div class="accordion" data-section="honcho-logs">
        <div class="accordion-header" data-action="toggle-accordion">
          <div class="flex items-center gap-2">
            <span>📋 Honcho Logs</span>
          </div>
          <svg class="chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>
        </div>
        <div class="accordion-body">
          <div class="accordion-content">
            <div class="text-xs text-muted mb-2">Live log viewer for Honcho Docker containers. Stream logs in real time via SSE.</div>
            ${HonchoLogs.controlsHtml()}
          </div>
        </div>
      </div>
    `;
  },

  async triggerSync() {
    const ws = App.state.workspace;
    if (!ws) {
      App.toast('No workspace selected', 'warning');
      return;
    }

    // Update all sync trigger buttons (sidebar + settings tab)
    const syncBtns = document.querySelectorAll('[data-action="sync-trigger"]');
    const originalContents = [];
    syncBtns.forEach(btn => {
      originalContents.push(btn.innerHTML);
      btn.disabled = true;
      btn.innerHTML = '<div class="spinner" style="width:14px;height:14px;border-width:1.5px"></div> Syncing...';
    });

    try {
      // Hombre picks the first peer Honcho can dream about.
      await App.api('sync/trigger', { body: { workspace_id: ws.id, dream_type: 'omni' } });
      App.toast('Sync triggered successfully', 'success');
      // Auto-refresh sidebar indicator and settings tab status
      setTimeout(() => {
        App.refreshSyncIndicator();
        SettingsTab.refreshSyncStatus();
      }, 2000);
    } catch (e) {
      App.toast(`Sync failed: ${e.message}`, 'error');
    } finally {
      syncBtns.forEach((btn, i) => {
        btn.disabled = false;
        btn.innerHTML = originalContents[i];
      });
    }
  },

  async refreshSyncStatus() {
    const ws = App.state.workspace;
    if (!ws) return;

    const display = document.getElementById('sync-status-display');
    if (!display) return;

    display.innerHTML = '<div class="loading-overlay" style="padding:24px 0"><div class="spinner"></div> Loading status...</div>';

    const refreshBtn = document.getElementById('sync-refresh-btn');
    if (refreshBtn) {
      refreshBtn.disabled = true;
      refreshBtn.innerHTML = '<div class="spinner" style="width:12px;height:12px;border-width:1.5px"></div> Refreshing...';
    }

    try {
      const data = await App.api(`sync/status/${ws.id}`, { method: 'GET' });

      // Honcho v3.x queue/status reports work-unit totals (no per-task-type split).
      const representationPending = data.pending_work_units ?? '—';
      const inProgress = data.in_progress_work_units ?? '—';
      const completed = data.completed_work_units ?? '—';
      const failed = data.failed_work_units; // Honcho v3.9.0+
      const lastSync = data.last_sync || data.last_dream || null;

      const formatPending = (val) => {
        if (val === '—' || val === null || val === undefined) return '<span class="text-muted">—</span>';
        const num = parseInt(val, 10);
        if (isNaN(num)) return `<span class="text-muted">${App.escapeHtml(String(val))}</span>`;
        if (num === 0) return '<span class="sync-pending-0">0</span>';
        if (num > 0) return `<span class="sync-pending-active">${num}</span>`;
        return `<span>${num}</span>`;
      };

      display.innerHTML = `
        <div class="sync-status-grid">
          ${lastSync ? `<div class="sync-status-item sync-full-width">
            <span class="sync-label">Last Sync</span>
            <span class="sync-value">${App.formatDateTime(lastSync)}</span>
          </div>` : ''}
          <div class="sync-status-item">
            <span class="sync-label">Pending</span>
            <span class="sync-value">${formatPending(representationPending)}</span>
          </div>
          <div class="sync-status-item">
            <span class="sync-label">In progress</span>
            <span class="sync-value">${formatPending(inProgress)}</span>
          </div>
          <div class="sync-status-item">
            <span class="sync-label">Completed</span>
            <span class="sync-value">${formatPending(completed)}</span>
          </div>
          ${failed !== undefined && failed !== null ? `<div class="sync-status-item">
            <span class="sync-label">Failed</span>
            <span class="sync-value">${formatPending(failed)}</span>
          </div>` : ''}
        </div>
      `;
    } catch (e) {
      display.innerHTML = `<div class="text-sm" style="color:var(--destructive);padding:12px;text-align:center">Failed to load status: ${App.escapeHtml(e.message)}</div>`;
    } finally {
      if (refreshBtn) {
        refreshBtn.disabled = false;
        refreshBtn.textContent = 'Refresh Status';
      }
    }
  },
};

/* ─── Logs Tab ─── */
const LogsTab = {
  render(el) {
    el.innerHTML = `
      <div class="tab-header">
        <h2>Honcho Logs</h2>
        <p>Live log viewer for Honcho Docker containers</p>
      </div>
      <div class="logs-view">${HonchoLogs.controlsHtml()}</div>
    `;
    HonchoLogs.bind();
    HonchoLogs.start();
  },
};

document.addEventListener('DOMContentLoaded', () => App.init());
