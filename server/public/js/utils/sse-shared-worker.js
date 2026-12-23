/**
 * SharedWorker that owns the dashboard's ONE live stream (/api/events) for every
 * open dashboard tab of this origin in this browser profile.
 *
 * Why: browsers allow only 6 concurrent HTTP/1.1 connections per origin, and the
 * dashboard is served over HTTP/1.1. With one EventSource per tab, six open tabs
 * pin all six slots forever: every other request of the origin — page loads, API
 * fetches, the 7th tab's stream — queues behind them, the badge sits on
 * "Connecting…" and nothing recovers until a tab is closed or reloaded. Sharing a
 * single stream through this worker keeps the dashboard at one long-lived
 * connection no matter how many tabs or windows are open.
 *
 * Protocol (port.postMessage):
 *   tab → worker  {cmd:'hello'}   register this port (sent on connect / bfcache restore)
 *                 {cmd:'bye'}     unregister (pagehide)
 *                 {cmd:'check'}   tab woke up / came online: verify the stream now
 *                 {cmd:'reconnect'} tab saw silence: force a fresh stream
 *                 {cmd:'ping'}    liveness probe; answered at once with a pong
 *   worker → tab  {type:'status', status}  connecting | connected | disconnected
 *                 {type:'frame', data}     raw `data:` payload of one SSE message
 *                 {type:'pong', status}    reply to ping (proves the worker is alive)
 *
 * The tab treats an unanswered ping as a dead worker (terminated with a discarded
 * tab, or while the page sat in the back/forward cache) and re-attaches.
 *
 * Self-healing rules mirror public/js/utils/sse.js (direct mode): the server pings
 * every 15s; 40s of total silence = dead stream → reconnect; a CLOSED stream is
 * retried with a 1s→8s capped backoff, forever.
 */
const URL_ = new URL('../../api/events', self.location.href).pathname;
const STALE_MS = 40000;
const MAX_DELAY = 8000;

const ports = new Set();
let es = null;
let status = 'connecting';
let lastFrameAt = 0;
let delay = 1000;
let retryTimer = null;
let watchdog = null;

function broadcast(msg) {
  for (const p of ports) {
    try { p.postMessage(msg); } catch { ports.delete(p); }
  }
}

function setStatus(s) {
  if (s === status) return;
  status = s;
  broadcast({ type: 'status', status: s });
}

function teardown() {
  clearTimeout(retryTimer);
  retryTimer = null;
  if (es) {
    const old = es;
    es = null;
    old.onopen = old.onmessage = old.onerror = null;
    old.close();
  }
}

function connect() {
  teardown();
  if (!ports.size) { stopWatchdog(); return; }
  setStatus('connecting');
  let s;
  try { s = new EventSource(URL_); } catch { scheduleReconnect(); return; }
  es = s;
  lastFrameAt = Date.now();
  s.onopen = () => { if (s === es) alive(); };
  s.onmessage = (ev) => {
    if (s !== es) return;
    alive();
    broadcast({ type: 'frame', data: ev.data });
  };
  s.onerror = () => {
    if (s !== es) return;
    if (s.readyState === EventSource.CONNECTING) { setStatus('connecting'); return; }
    teardown();
    setStatus('disconnected');
    scheduleReconnect();
  };
  startWatchdog();
}

function alive() {
  lastFrameAt = Date.now();
  if (status !== 'connected') {
    delay = 1000;
    setStatus('connected');
  }
}

function scheduleReconnect() {
  clearTimeout(retryTimer);
  retryTimer = setTimeout(() => { retryTimer = null; connect(); }, delay);
  delay = Math.min(delay * 2, MAX_DELAY);
}

function check() {
  if (!ports.size) return;
  if (!es) { if (!retryTimer) scheduleReconnect(); return; }
  if (es.readyState === EventSource.CLOSED || Date.now() - lastFrameAt > STALE_MS) connect();
}

function startWatchdog() {
  if (!watchdog) watchdog = setInterval(check, 5000);
}

function stopWatchdog() {
  clearInterval(watchdog);
  watchdog = null;
}

self.onconnect = (e) => {
  const port = e.ports[0];
  port.onmessage = (m) => {
    const cmd = m.data && m.data.cmd;
    if (cmd === 'hello') {
      ports.add(port);
      port.postMessage({ type: 'status', status });
      if (!es && !retryTimer) connect();
    } else if (cmd === 'bye') {
      ports.delete(port);
      if (!ports.size) { teardown(); stopWatchdog(); status = 'connecting'; }
    } else if (cmd === 'check') {
      delay = 1000;
      if (!es && retryTimer) { clearTimeout(retryTimer); retryTimer = null; connect(); } else check();
    } else if (cmd === 'ping') {
      // A ping also re-registers the port: a tab restored from the back/forward
      // cache said 'bye' on the way in and must get frames again.
      ports.add(port);
      port.postMessage({ type: 'pong', status });
      if (!es && !retryTimer) connect(); else check();
    } else if (cmd === 'reconnect') {
      delay = 1000;
      connect();
    }
  };
  port.start();
};
