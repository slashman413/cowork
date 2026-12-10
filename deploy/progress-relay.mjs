// Live progress relay for the pull client (remote-agent-client.mjs).
//
// The local dispatcher streams an agent's stdout/stderr into
// artifacts/<id>/progress.log, which GET /api/inbox/:id/progress tails for the
// in-progress card. A task claimed by the pull client runs on the client's machine,
// so nothing reached that file until the run ended. `codex exec` writes its whole
// activity log (reasoning notes, commands, results) to stderr and only the final
// answer to stdout, and the client kept both in memory until exit. The card
// therefore sat on "Running — no output captured yet…" for the whole run.
//
// This relay appends every output chunk to a local progress.log and, every
// `intervalMs` while new output exists, uploads the file's tail with `upload(buf)`
// (the client POSTs it to /api/artifacts/<id>/progress.log). Uploads never overlap,
// and stop() waits for the last one, so a late tail upload cannot overwrite the full
// log that the client uploads with the other artifacts after the run.
import { appendFileSync, writeFileSync, openSync, readSync, closeSync, statSync } from 'node:fs';

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07/g;

export function createProgressRelay({ file, upload, intervalMs = 5000, maxBytes = 64 * 1024, header = '' }) {
  let dirty = false;
  let inflight = null;
  let stopped = false;
  try { writeFileSync(file, header); dirty = !!header; } catch { /* best-effort */ }

  const tail = () => {
    const size = statSync(file).size;
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(size - start);
    const fd = openSync(file, 'r');
    try { readSync(fd, buf, 0, buf.length, start); } finally { closeSync(fd); }
    return buf;
  };
  const flush = () => {
    if (inflight || !dirty) return inflight || Promise.resolve();
    dirty = false;
    let buf;
    try { buf = tail(); } catch { return Promise.resolve(); }
    if (!buf.length) return Promise.resolve();
    inflight = Promise.resolve()
      .then(() => upload(buf))
      .catch(() => { /* best-effort: next tick retries with fresher output */ })
      .finally(() => { inflight = null; });
    return inflight;
  };
  const timer = setInterval(() => { if (!stopped) flush(); }, intervalMs);
  timer.unref?.();
  // First upload right away so the header shows before the first interval.
  flush();

  return {
    write(chunk) {
      if (stopped) return;
      const s = String(chunk).replace(ANSI_RE, '');
      if (!s) return;
      try { appendFileSync(file, s); dirty = true; } catch { /* best-effort */ }
    },
    // Stop the timer and wait for an upload in flight (no new upload is started).
    async stop() {
      stopped = true;
      clearInterval(timer);
      if (inflight) await inflight;
    },
    flush,
  };
}
