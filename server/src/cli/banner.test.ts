import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { COWORK_GITHUB_REPO_URL, formatStartupBanner } from './banner.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(HERE, '../../public');

test('formatStartupBanner includes trusted domain endpoints and GitHub star CTA', () => {
  const lines = formatStartupBanner({
    host: '0.0.0.0',
    port: 6868,
    trustedDomain: 'cowork.tailnet.ts.net',
  });
  const text = lines.join('\n');

  assert.match(text, /Multi-Agent Cowork MCP Server Started/);
  assert.match(text, /https:\/\/cowork\.tailnet\.ts\.net:6868\//);
  assert.match(text, /http:\/\/localhost:6868\//);
  assert.ok(text.includes(COWORK_GITHUB_REPO_URL));
  assert.ok(text.includes(`Star on GitHub: ${COWORK_GITHUB_REPO_URL}`));
});

test('formatStartupBanner includes local HTTP/TLS endpoints and GitHub star CTA', () => {
  const httpText = formatStartupBanner({ host: '127.0.0.1', port: 6868, tls: false }).join('\n');
  assert.match(httpText, /http:\/\/127\.0\.0\.1:6868\/api/);
  assert.ok(httpText.includes(COWORK_GITHUB_REPO_URL));

  const httpsText = formatStartupBanner({ host: '0.0.0.0', port: 6868, tls: true }).join('\n');
  assert.match(httpsText, /https:\/\/0\.0\.0\.0:6868\/mcp/);
  assert.ok(httpsText.includes(COWORK_GITHUB_REPO_URL));
});

test('web dashboard header includes a non-intrusive GitHub star CTA link', () => {
  const html = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(PUBLIC_DIR, 'css/style.css'), 'utf8');

  const repoUrl = COWORK_GITHUB_REPO_URL.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  assert.match(
    html,
    new RegExp(`<header class="topbar">[\\s\\S]*?<div class="header-actions">[\\s\\S]*?<a id="github-star-cta" class="header-star-cta" href="${repoUrl}" target="_blank" rel="noopener noreferrer"`),
  );
  assert.match(html, /data-lucide="star"/);
  assert.match(css, /\.header-star-cta\s*\{/);
  assert.match(css, /\.header-star-cta:hover\s*\{/);
});
