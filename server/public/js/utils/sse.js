/**
 * Self-healing EventSource for the dashboard's live stream (/api/events).
 *
 * Why not just rely on EventSource's native reconnect:
 *  - A stream can die SILENTLY (half-open TCP after laptop sleep, Wi-Fi/VPN
 *    switch, Tailscale re-route, a frozen background tab). The browser keeps
 *    readyState OPEN forever, the badge keeps saying "Live" and no event ever
 *    arrives again — only a page reload helped. The server sends a ping every
 *    15s (server/src/api/sse.ts SSE_PING_MS); if nothing at all arrives for
 *    STALE_MS we tear the stream down and open a fresh one.
 *  - When the browser gives up (readyState CLOSED: HTTP error, 401/503 during a
 *    restart) we reconnect ourselves with a short capped backoff — forever.
 *  - Browsers allow only 6 HTTP/1.1 connections per origin. Every open dashboard
 *    tab pins one with its stream, so with a handful of tabs the next tab (and
 *    its API calls) hangs on "Connecting…". A tab hidden for HIDDEN_RELEASE_MS
 *    releases its stream and reconnects the moment it becomes visible again.
 *  - Coming back online / to the tab / from sleep triggers an immediate check.
 *  - handlers.onReconnect fires after every connection that follows a gap, so
 *    the page can re-fetch whatever it missed instead of needing a reload.
 *
 * SHARED mode (default where SharedWorker exists): the stream itself lives in
 * sse-shared-worker.js and is shared by every dashboard tab of this browser, so
 * N tabs cost ONE connection instead of N. With one EventSource per tab, six
 * open tabs used up all six HTTP/1.1 slots of the origin and every API call of
 * every tab queued forever ("disconnects", only fixed by closing/reloading
 * tabs). If the worker can't start or stops answering, this falls back to the
 * DIRECT per-tab EventSource below (with hidden-tab release as the mitigation).
 *
 * The worker can vanish without a word (Chrome kills it with a discarded tab, or
 * terminates it while the page sits in the back/forward cache); a port to a dead
 * worker just stays silent. So the tab pings the worker whenever it has been
 * quiet for 10s and re-attaches to a fresh worker if a ping goes unanswered for
 * 5s, on waking up after 20s of silence, and on every back/forward-cache
 * restore. A badge never says "Live" without a frame for STALE_MS.
 * Hover the badge (or run app.sse.diagnostics()) to see the last drops.
 */
class SSEClient {
  constructor(url, handlers = {}, opts = {}) {
    this.url = url;
    this.handlers = handlers;
    this.eventSource = null;
    this.reconnectTimeout = null;
    this.watchdog = null;
    this.hiddenTimer = null;
    this.reconnectDelay = 1000;
    this.maxReconnectDelay = opts.maxReconnectDelay || 8000;
    // 2.5 server pings (15s) of total silence = dead stream.
    this.staleMs = opts.staleMs || 40000;
    this.hiddenReleaseMs = opts.hiddenReleaseMs ?? 60000;
    this.lastFrameAt = 0;
    this.everConnected = false;
    this.needsResync = false;
    this.released = false;
    this.status = null;
    // v2: the tab<->worker protocol gained ping/pong. A new name keeps new tabs off
    // a still-running v1 worker (a SharedWorker lives as long as any tab uses it).
    this.workerName = opts.workerName || 'cowork-sse-v2';
    this.workerUrl = opts.workerUrl || 'js/utils/sse-shared-worker.js?v=2';
    this.mode = (opts.shared !== false && typeof SharedWorker !== 'undefined') ? 'shared' : 'direct';
    this.port = null;
    this.lastWorkerMsgAt = 0;
    this.attachedAt = 0;
    this.pingSentAt = 0;
    this.reattachCount = 0;
    this.history = [];
    this.reconnects = 0;
    this.connectedSince = 0;
    this._installLifecycleHooks();
  }

  connect() {
    if (this.mode === 'shared') return this._connectShared();
    this._connectDirect();
  }

  // ── shared mode ────────────────────────────────────────────────────────
  /** Attach to the shared worker. `fresh` drops the current port and makes a new
   *  SharedWorker object: needed when the old worker may be gone (restored from
   *  the back/forward cache, stopped answering), because posting to the port of
   *  a terminated worker fails silently and nothing would ever arrive again. */
  _connectShared(fresh = false) {
    this.released = false;
    if (this.port && !fresh) { this._post('hello'); this._ping(); return; }
    // No 'bye' here: when the worker is alive and this was its only tab, a bye
    // would make it drop the stream just before our new hello arrives.
    this._dropPort(false);
    let worker;
    try {
      worker = new SharedWorker(this.workerUrl, { name: this.workerName });
    } catch (e) {
      return this._fallbackToDirect('SharedWorker unavailable: ' + (e && e.message));
    }
    const port = worker.port;
    worker.onerror = () => { if (port === this.port) this._fallbackToDirect('SharedWorker failed to load'); };
    this.port = port;
    port.onmessage = (m) => { if (port === this.port) this._onWorkerMessage(m.data || {}); };
    port.start();
    this.lastWorkerMsgAt = 0;
    this.attachedAt = Date.now();
    this.pingSentAt = 0;
    if (this.status !== 'connected') this.updateStatus('connecting');
    this._post('hello');
    clearInterval(this.watchdog);
    this.watchdog = setInterval(() => this._checkShared(), 3000);
  }

  _dropPort(sayBye = true) {
    if (!this.port) return;
    const port = this.port;
    this.port = null;
    if (sayBye) { try { port.postMessage({ cmd: 'bye' }); } catch (e) { /* ignore */ } }
    port.onmessage = null;
    try { port.close(); } catch (e) { /* ignore */ }
  }

  _onWorkerMessage(msg) {
    if (this.mode !== 'shared') return;
    this.lastWorkerMsgAt = Date.now();
    this.pingSentAt = 0;
    if (msg.type === 'frame') {
      this.reattachCount = 0;
      this._markAlive();
      try {
        const data = JSON.parse(msg.data);
        if (this.handlers.onMessage) this.handlers.onMessage(data);
        if (data.type && this.handlers[data.type]) this.handlers[data.type](data.payload);
      } catch (error) {
        console.error('Error parsing SSE message:', error);
      }
    } else if (msg.type === 'pong') {
      // Only proves the worker is alive (lastWorkerMsgAt above). The stream itself
      // is judged by the frames it relays (server ping every 15s).
    } else if (msg.type === 'status') {
      if (msg.status === 'connected') { this._markAlive(); return; }
      if (msg.status && msg.status !== this.status) {
        if (this.everConnected) this.needsResync = true;
        this._log('worker: ' + msg.status + (msg.reason ? ' (' + msg.reason + ')' : ''));
        this.updateStatus(msg.status);
      }
    }
  }

  _ping() {
    if (!this.port || this.pingSentAt) return;
    this.pingSentAt = Date.now();
    this._post('ping');
  }

  /**
   * Liveness of the worker AND of the stream, every 3s:
   *  - the worker answers hello/ping immediately, so no answer within a few
   *    seconds = the worker is gone (killed with a discarded tab, terminated
   *    while this page sat in the back/forward cache, crashed). Re-attach to a
   *    fresh worker; if that fails too, fall back to a per-tab stream.
   *  - frames arrive at least every 15s (server ping). If none has arrived for
   *    staleMs the badge must not keep saying "Live": show "Connecting…" and ask
   *    the worker to reconnect (it also does this itself).
   */
  _checkShared() {
    if (this.mode !== 'shared' || !this.port) return;
    const now = Date.now();
    if (!this.lastWorkerMsgAt) {
      if (now - this.attachedAt > 6000) this._reattachOrFallback('SharedWorker did not answer');
      return;
    }
    if (this.pingSentAt && now - this.pingSentAt > 5000) {
      return this._reattachOrFallback('SharedWorker stopped answering');
    }
    if (now - this.lastWorkerMsgAt > 10000) this._ping();
    const sinceFrame = now - this.lastFrameAt;
    if (this.status === 'connected' && sinceFrame > this.staleMs) {
      this._log('no frame for ' + Math.round(sinceFrame / 1000) + 's; asking worker to reconnect');
      this.needsResync = true;
      this.updateStatus('connecting');
      this._post('reconnect');
    }
  }

  _reattachOrFallback(reason) {
    this.reattachCount = (this.reattachCount || 0) + 1;
    if (this.reattachCount > 2) return this._fallbackToDirect(reason);
    this._log(reason + '; re-attaching to a fresh SharedWorker');
    if (this.everConnected) this.needsResync = true;
    this._connectShared(true);
  }

  _fallbackToDirect(reason) {
    if (this.mode !== 'shared') return;
    console.warn('SSE: ' + reason + '; using a per-tab stream instead.');
    this._log(reason + '; falling back to a per-tab stream');
    this.mode = 'direct';
    clearInterval(this.watchdog);
    this.watchdog = null;
    this._dropPort();
    if (this.everConnected) this.needsResync = true;
    this._connectDirect();
  }

  _post(cmd) {
    if (this.port) { try { this.port.postMessage({ cmd }); } catch (e) { /* ignore */ } }
  }

  /** Small ring buffer of connection events, shown in the badge tooltip and
   *  available as app.sse.diagnostics() in the console. */
  _log(event) {
    const entry = new Date().toTimeString().slice(0, 8) + ' ' + event;
    this.history.push(entry);
    if (this.history.length > 40) this.history.shift();
  }

  diagnostics() {
    return {
      mode: this.mode,
      status: this.status,
      connectedSince: this.connectedSince ? new Date(this.connectedSince).toTimeString().slice(0, 8) : null,
      reconnects: this.reconnects,
      lastFrameSecondsAgo: this.lastFrameAt ? Math.round((Date.now() - this.lastFrameAt) / 1000) : null,
      history: this.history.slice()
    };
  }

  // ── direct mode (one EventSource in this tab) ──────────────────────────
  _connectDirect() {
    this._teardown();
    this.released = false;
    this.updateStatus('connecting');
    let es;
    try {
      es = new EventSource(this.url);
    } catch (e) {
      this.scheduleReconnect();
      return;
    }
    this.eventSource = es;
    this.lastFrameAt = Date.now();

    es.onopen = () => {
      if (es !== this.eventSource) return;
      this._markAlive();
    };

    es.onmessage = (event) => {
      if (es !== this.eventSource) return;
      this._markAlive();
      try {
        const data = JSON.parse(event.data);
        if (this.handlers.onMessage) this.handlers.onMessage(data);
        if (data.type && this.handlers[data.type]) {
          this.handlers[data.type](data.payload);
        }
      } catch (error) {
        console.error('Error parsing SSE message:', error);
      }
    };

    es.onerror = () => {
      if (es !== this.eventSource) return;
      // Any error means we may have missed events — resync on the next open.
      if (this.everConnected) this.needsResync = true;
      if (es.readyState === EventSource.CONNECTING) {
        // Native reconnect in progress (uses the server's `retry: 3000`). The
        // watchdog still covers us if it never succeeds.
        this.updateStatus('connecting');
        return;
      }
      // CLOSED: the browser gave up for good. Take over.
      this._log('stream closed by the browser; retrying');
      this._teardown();
      this.updateStatus('disconnected');
      this.scheduleReconnect();
    };

    this._startWatchdog();
  }

  _markAlive() {
    this.lastFrameAt = Date.now();
    if (this.status === 'connected') return;
    this.reconnectDelay = 1000;
    clearTimeout(this.reconnectTimeout);
    this.updateStatus('connected');
    const isReconnect = this.everConnected;
    this.connectedSince = Date.now();
    if (isReconnect) this.reconnects++;
    this._log((isReconnect ? 'reconnected' : 'connected') + ' (' + this.mode + ')');
    this.everConnected = true;
    if (this.handlers.onConnect) this.handlers.onConnect();
    if (isReconnect && this.needsResync && this.handlers.onReconnect) {
      this.needsResync = false;
      try { this.handlers.onReconnect(); } catch (e) { console.error('SSE onReconnect failed:', e); }
    }
    this.needsResync = false;
  }

  _startWatchdog() {
    clearInterval(this.watchdog);
    this.watchdog = setInterval(() => this.checkHealth(), 5000);
  }

  /** Reconnect now if the stream is dead or has gone silent. */
  checkHealth() {
    if (this.released) return;
    const es = this.eventSource;
    if (!es) {
      if (!this.reconnectTimeout) this.scheduleReconnect();
      return;
    }
    const silentFor = Date.now() - this.lastFrameAt;
    if (es.readyState === EventSource.CLOSED || silentFor > this.staleMs) {
      if (this.everConnected) this.needsResync = true;
      this._log(es.readyState === EventSource.CLOSED ? 'stream closed; reconnecting' : 'no frame for ' + Math.round(silentFor / 1000) + 's; reconnecting');
      this.connect();
    }
  }

  scheduleReconnect() {
    clearTimeout(this.reconnectTimeout);
    this.reconnectTimeout = setTimeout(() => {
      this.reconnectTimeout = null;
      this.connect();
    }, this.reconnectDelay);
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, this.maxReconnectDelay);
  }

  _installLifecycleHooks() {
    if (typeof window === 'undefined' || this._hooked) return;
    this._hooked = true;
    const wake = () => {
      if (this.mode === 'shared') {
        // Timers of a hidden/frozen tab barely run, so nothing has been checked
        // for a while: if the worker has been quiet, don't wait for a ping
        // round-trip, attach afresh now (same worker if it is alive).
        const quietFor = Date.now() - Math.max(this.lastWorkerMsgAt, this.attachedAt);
        if (!this.port || quietFor > 20000) {
          if (this.everConnected) this.needsResync = true;
          this._log('tab woke up after ' + Math.round(quietFor / 1000) + 's without word from the worker');
          return this._connectShared(true);
        }
        this._post('check');
        this._ping();
        return;
      }
      if (this.released) { this.needsResync = true; this.connect(); return; }
      this.reconnectDelay = 1000;
      this.checkHealth();
    };
    window.addEventListener('online', () => {
      this.reconnectDelay = 1000;
      if (this.everConnected) this.needsResync = true;
      if (this.mode === 'shared') { this._post('reconnect'); return; }
      this.connect();
    });
    window.addEventListener('focus', wake);
    // bfcache: tell the worker this tab is gone / back, so it never streams to a
    // frozen page and drops the connection when no live tab is left.
    window.addEventListener('pagehide', () => { if (this.mode === 'shared') this._post('bye'); });
    window.addEventListener('pageshow', (e) => {
      if (!e.persisted) return;
      this.needsResync = true;
      this._log('restored from back/forward cache');
      // The worker may have been terminated while this page was cached (it was
      // told 'bye' and may have had no other tab): attach to a fresh one.
      if (this.mode === 'shared') { this._connectShared(true); return; }
      this.connect();
    });
    // Page Lifecycle: a frozen background tab (Memory Saver / energy saver) gets
    // 'resume' when it thaws; timers were stopped meanwhile, so check right away.
    document.addEventListener('resume', wake);
    document.addEventListener('visibilitychange', () => {
      clearTimeout(this.hiddenTimer);
      if (document.visibilityState === 'visible') { wake(); return; }
      // Shared mode holds one connection for all tabs, so a hidden tab has no
      // slot of its own to give back.
      if (this.mode !== 'shared' && this.hiddenReleaseMs > 0) {
        this.hiddenTimer = setTimeout(() => this.release(), this.hiddenReleaseMs);
      }
    });
  }

  /** Free this tab's connection slot while hidden; reconnects on visibility. */
  release() {
    if (this.mode === 'shared' || document.visibilityState === 'visible') return;
    this._teardown();
    this.released = true;
    this.needsResync = true;
    this.updateStatus('connecting');
  }

  _teardown() {
    clearInterval(this.watchdog);
    this.watchdog = null;
    clearTimeout(this.reconnectTimeout);
    this.reconnectTimeout = null;
    if (this.eventSource) {
      const es = this.eventSource;
      this.eventSource = null;
      es.onopen = es.onmessage = es.onerror = null;
      es.close();
    }
  }

  updateStatus(status) {
    this.status = status;
    if (this.handlers.onStatusChange) {
      this.handlers.onStatusChange(status);
    }
  }

  disconnect() {
    this._dropPort();
    this._teardown();
    clearTimeout(this.hiddenTimer);
    this.released = true;
    this.updateStatus('disconnected');
  }
}

window.SSEClient = SSEClient;
