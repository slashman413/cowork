import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { EventBus } from '../core/events.js';
import { createSSEHandler } from './sse.js';

function start(bus: EventBus) {
  const app = express();
  app.get('/api/events', createSSEHandler(bus));
  const server = http.createServer(app);
  return new Promise<http.Server>((r) => server.listen(0, '127.0.0.1', () => r(server)));
}

function open(server: http.Server) {
  const { port } = server.address() as AddressInfo;
  return new Promise<{ req: http.ClientRequest; res: http.IncomingMessage; frames: string[] }>((resolve, reject) => {
    const frames: string[] = [];
    const req = http.get({ host: '127.0.0.1', port, path: '/api/events' }, (res) => {
      res.setEncoding('utf8');
      res.on('data', (c: string) => frames.push(c));
      resolve({ req, res, frames });
    });
    req.on('error', reject);
  });
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('SSE: streams events, and a closed client releases its bus listener', async () => {
  const bus = new EventBus();
  const server = await start(bus);
  try {
    const c = await open(server);
    assert.equal(c.res.headers['content-type'], 'text/event-stream');
    await wait(50);
    assert.equal(bus.listenerCount('*'), 1);
    bus.emitHeartbeat('w1', 'idle');
    await wait(50);
    const all = c.frames.join('');
    assert.match(all, /retry: 3000/);
    assert.match(all, /"type":"connected"/);
    assert.match(all, /"type":"heartbeat"/);
    c.req.destroy();
    await wait(100);
    assert.equal(bus.listenerCount('*'), 0, 'listener must be removed on disconnect');
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('SSE: an unserializable payload does not break the stream or the emitter', async () => {
  const bus = new EventBus();
  const server = await start(bus);
  try {
    const c = await open(server);
    await wait(50);
    const circular: any = {}; circular.self = circular;
    assert.doesNotThrow(() => bus.emit('*', circular));
    bus.emitHeartbeat('w2', 'idle');
    await wait(50);
    assert.match(c.frames.join(''), /"workerId":"w2"/);
    c.req.destroy();
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('SSE: more than 10 concurrent streams do not trip the max-listeners warning', async () => {
  const bus = new EventBus();
  const server = await start(bus);
  const warnings: Error[] = [];
  const onWarn = (w: Error) => warnings.push(w);
  process.on('warning', onWarn);
  try {
    const clients = await Promise.all(Array.from({ length: 12 }, () => open(server)));
    await wait(50);
    assert.equal(bus.listenerCount('*'), 12);
    assert.equal(warnings.filter((w) => w.name === 'MaxListenersExceededWarning').length, 0);
    clients.forEach((c) => c.req.destroy());
  } finally {
    process.off('warning', onWarn);
    server.closeAllConnections();
    server.close();
  }
});
