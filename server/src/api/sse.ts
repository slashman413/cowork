import type { Request, Response } from 'express';
import type { EventBus } from '../core/events.js';

/**
 * Keepalive cadence. The dashboard client (public/js/utils/sse.js) treats a
 * stream that has been silent for ~2.5 pings as dead and reconnects, so this
 * value and the client's STALE_MS must move together.
 */
export const SSE_PING_MS = 15000;

/**
 * A client that stops reading (half-open TCP after sleep/network change, a
 * frozen tab) makes every res.write() pile up in Node's buffer. Past this many
 * bytes the stream is hopeless — drop it so it doesn't grow without bound; the
 * client's own watchdog reconnects if it is in fact still alive.
 */
export const SSE_MAX_BUFFERED_BYTES = 4 * 1024 * 1024;

export function createSSEHandler(eventBus: EventBus) {
  // One listener per open dashboard tab: lift the EventEmitter's default cap of
  // 10 so many tabs don't trigger a MaxListenersExceededWarning.
  eventBus.setMaxListeners(0);

  return (req: Request, res: Response) => {
    // Long-lived stream: never let an idle/socket timeout cut it, turn on TCP
    // keepalive so a dead peer is eventually noticed by the kernel, and send
    // small frames right away.
    req.socket.setTimeout(0);
    req.socket.setKeepAlive(true, SSE_PING_MS);
    req.socket.setNoDelay(true);

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    // Defense-in-depth: if the dashboard is ever fronted by nginx (or any proxy
    // that buffers responses), buffering an SSE stream makes the browser sit on
    // "Connecting…" until the buffer fills — which lines up with a stalled 30s ping.
    // This header disables that buffering; it is harmless when served directly.
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    let closed = false;
    const send = (chunk: string) => {
      if (closed || res.writableEnded || res.destroyed) return;
      try {
        res.write(chunk);
      } catch {
        cleanup();
        return;
      }
      if (res.writableLength > SSE_MAX_BUFFERED_BYTES) {
        cleanup();
        res.destroy();
      }
    };

    const onEvent = (event: any) => {
      let data: string;
      try {
        data = JSON.stringify(event);
      } catch {
        return; // never let one unserializable payload break the stream (or the emitter)
      }
      send(`data: ${data}\n\n`);
    };

    // Tell the browser's native EventSource reconnect to retry fast (3s) after a
    // dropped stream, instead of leaning on its longer implementation default.
    send('retry: 3000\n\n');
    send(`data: ${JSON.stringify({ type: 'connected', timestamp: new Date().toISOString() })}\n\n`);

    eventBus.on('*', onEvent);

    const keepalive = setInterval(() => {
      send(`data: ${JSON.stringify({ type: 'ping', timestamp: new Date().toISOString() })}\n\n`);
    }, SSE_PING_MS);

    function cleanup() {
      if (closed) return;
      closed = true;
      clearInterval(keepalive);
      eventBus.off('*', onEvent);
    }

    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);
  };
}
