import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { normalizePortal, PortalStore, PORTAL_TEMPLATE } from './portal-config.js';

/**
 * portal.json is operator-edited by hand and hot-reloaded, so the loader must
 * (a) keep good cards when one entry is bad, (b) never let a malformed unit /
 * url / icon through to the UI or systemctl, and (c) keep serving the last good
 * catalog when the file is mid-edit and fails to parse.
 */

const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'portal-')), 'portal.json');

test('repo default portal.json is valid and lists the example services', () => {
  const view = normalizePortal(JSON.parse(fs.readFileSync(PORTAL_TEMPLATE, 'utf-8')), PORTAL_TEMPLATE);
  assert.deepEqual(view.errors, []);
  for (const k of ['obsidian', 'dsh-web', 'firecrawl']) {
    assert.ok(view.services[k], `missing default service ${k}`);
  }
  assert.deepEqual(Object.keys(view.services).sort(), ['dsh-web', 'firecrawl', 'obsidian']);
  assert.equal(view.services.obsidian.url, '/obsidian.html');
});

test('bad entries are dropped or stripped with an error; good ones survive', () => {
  const view = normalizePortal({
    accent: 'red',
    categories: ['Dev', 42, ''],
    services: {
      good: { url: 'http://localhost:1', icon: 'git-fork', order: 2, probe: false },
      tls: { url: 'https://localhost:2', caCert: '~/certs/ca.crt' },
      self: { url: '/obsidian.html' },
      evil: { url: 'javascript:alert(1)' },
      nourl: { label: 'x' },
      badunit: { url: 'http://localhost:2', unit: 'x; rm -rf /', icon: '<svg>' },
      'bad key!': { url: 'http://localhost:3' },
    },
  }, 'mem');
  assert.equal(view.accent, '#2563EB');
  assert.deepEqual(view.categories, ['Dev']);
  assert.deepEqual(Object.keys(view.services).sort(), ['badunit', 'good', 'self', 'tls']);
  assert.equal(view.services.good.order, 2);
  assert.equal(view.services.good.probe, false);
  assert.equal(view.services.badunit.unit, undefined);
  assert.equal(view.services.badunit.icon, undefined);
  assert.equal(view.services.tls.caCert, '~/certs/ca.crt');
  assert.equal(view.errors.length, 6);
});

test('store seeds from the template + legacy config.services, then hot-reloads', () => {
  const file = tmpFile();
  const store = new PortalStore(file, { firecrawl: { url: 'http://localhost:9999', enabled: true } });
  const first = store.get();
  assert.equal(first.services.firecrawl.url, 'http://localhost:9999'); // legacy wins
  assert.equal(first.services.firecrawl.label, 'Firecrawl');           // template fields kept
  assert.ok(first.services.obsidian);

  fs.writeFileSync(file, JSON.stringify({ services: { only: { url: 'http://localhost:1' } } }));
  fs.utimesSync(file, new Date(), new Date(Date.now() + 5000)); // force an mtime change
  assert.deepEqual(Object.keys(store.get().services), ['only']);
});

test('a parse error keeps serving the last good catalog and reports it', () => {
  const file = tmpFile();
  fs.writeFileSync(file, JSON.stringify({ services: { a: { url: 'http://localhost:1' } } }));
  const store = new PortalStore(file);
  assert.ok(store.get().services.a);
  fs.writeFileSync(file, '{ "services": ');
  fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));
  const view = store.get();
  assert.ok(view.services.a);
  assert.equal(view.errors.length, 1);
});

test('plugin backend: proxy or module, validated; bad backends are dropped with an error', () => {
  const view = normalizePortal({
    services: {
      prox: { url: '/prox.html', backend: { proxy: 'http://127.0.0.1:8791/api/', tokenFile: '~/.config/t.token' } },
      mod: { url: '/mod.html', backend: { module: 'mod/.server/index.mjs', options: { bin: '/usr/bin/x', n: 2 } } },
      both: { url: '/b.html', backend: { proxy: 'http://127.0.0.1:1', module: 'b/.server/index.mjs' } },
      neither: { url: '/n.html', backend: {} },
      ftp: { url: '/f.html', backend: { proxy: 'ftp://127.0.0.1/' } },
      escape: { url: '/e.html', backend: { module: '../../etc/evil.mjs' } },
      abs: { url: '/a.html', backend: { module: '/tmp/evil.mjs' } },
      notjs: { url: '/j.html', backend: { module: 'j/.server/index.ts' } },
      badopts: { url: '/o.html', backend: { module: 'o/.server/index.mjs', options: [1] } },
    },
  }, 'mem');
  assert.deepEqual(view.services.prox.backend, { proxy: 'http://127.0.0.1:8791/api', tokenFile: '~/.config/t.token' });
  assert.deepEqual(view.services.mod.backend, { module: 'mod/.server/index.mjs', options: { bin: '/usr/bin/x', n: 2 } });
  // The card itself survives a bad backend; only the backend is dropped.
  for (const k of ['both', 'neither', 'ftp', 'escape', 'abs', 'notjs', 'badopts']) {
    assert.ok(view.services[k], `${k} card kept`);
    assert.equal(view.services[k].backend, undefined, `${k} backend dropped`);
  }
  assert.equal(view.errors.filter((e) => e.includes('backend')).length, 7);
});

test('localUrl is validated like url and invalid values are dropped with an error', () => {
  const view = normalizePortal({
    services: {
      dsh: {
        url: 'https://cowork-host.example.ts.net:7788',
        localUrl: 'http://localhost:7788',
      },
      badLocal: {
        url: 'https://cowork-host.example.ts.net:8082',
        localUrl: 'javascript:alert(1)',
      },
    },
  }, 'mem');
  assert.equal(view.services.dsh.localUrl, 'http://localhost:7788');
  assert.equal(view.services.badLocal.url, 'https://cowork-host.example.ts.net:8082');
  assert.equal(view.services.badLocal.localUrl, undefined);
  assert.equal(view.errors.length, 1);
  assert.match(view.errors[0], /localUrl/);
});
