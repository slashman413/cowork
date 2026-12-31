import fs from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import { canonicalizeUrlPath } from './auth.js';

/**
 * Portal page plugins: host-specific web pages (login relays, operator tools)
 * that live OUTSIDE the repo, under ~/.cowork/portal-pages/<id>/ (override with
 * COWORK_PORTAL_PAGES). server/public only carries the built-in pages that ship
 * with cowork (dashboard, Obsidian viewer, Integrations); this server knows no
 * plugin page by name.
 *
 *   ~/.cowork/portal-pages/
 *     <id>/                  ← one plugin = one directory
 *       <page>.html          → served as /<page>.html
 *       <id>/status.json     → runtime files its relay service writes
 *     <old>.disabled/        ← renamed *.disabled (or .dot-dir) = not served
 *
 * Every enabled plugin directory is served at the site root, after the built-in
 * static files, so existing URLs (bookmarks, portal.json cards, relay services'
 * status files) keep working unchanged. A built-in file always wins a name clash;
 * between plugins, the alphabetically first directory wins. The listing is
 * re-read when the directory's mtime changes, so adding or disabling a page takes
 * effect without a restart.
 *
 * Plugins are operator-installed files on this host and run same-origin (they
 * may call /api with the dashboard's cookie) — unlike /plugins/<id>, which
 * serves third-party integrations inside a CSP sandbox.
 */

export function activePortalPagesDir(): string {
  const p = process.env.COWORK_PORTAL_PAGES;
  if (p) return p.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : p;
  return path.join(os.homedir(), '.cowork', 'portal-pages');
}

export interface PortalPage {
  id: string;
  root: string;
}

const PAGE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export function listPortalPages(dir: string): PortalPage[] {
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
  catch { return []; }
  return entries
    .filter((e) => e.isDirectory() && PAGE_ID_RE.test(e.name) && !e.name.endsWith('.disabled'))
    .map((e) => e.name)
    .sort()
    .map((id) => ({ id, root: path.join(dir, id) }));
}

/** URL prefixes owned by the server itself; a page plugin must never answer them. */
const RESERVED = /^\/(?:api|mcp|plugins|login|access|hooks)(?:\/|$)/i;

export interface PortalPagesOptions {
  /**
   * Optional auth gate applied before touching any plugin directory.
   * When set, every non-reserved GET/HEAD request reaching portal-pages
   * (HTML pages, screenshots, QR codes, logs, status files, scripts, and
   * percent-encoded paths) must satisfy it before any bytes are served.
   */
  auth?: express.RequestHandler;
}

export function portalPagesMiddleware(dir: string, opts: PortalPagesOptions = {}): express.RequestHandler {
  let cache: { mtimeMs: number; pages: PortalPage[] } | null = null;
  const handlers = new Map<string, express.RequestHandler>();

  const pages = (): PortalPage[] => {
    let mtimeMs = -1;
    try { mtimeMs = fs.statSync(dir).mtimeMs; } catch { /* missing dir → no pages */ }
    if (!cache || cache.mtimeMs !== mtimeMs) cache = { mtimeMs, pages: mtimeMs < 0 ? [] : listPortalPages(dir) };
    return cache.pages;
  };
  const handlerFor = (root: string): express.RequestHandler => {
    let h = handlers.get(root);
    if (!h) {
      h = express.static(root, { dotfiles: 'ignore', fallthrough: true, redirect: false });
      handlers.set(root, h);
    }
    return h;
  };

  return (req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    const canonical = canonicalizeUrlPath(req.path);
    if (canonical !== null && RESERVED.test(canonical)) return next();

    const serve = () => {
      if (canonical === null) return next();
      const list = pages();
      let i = 0;
      const step = (err?: unknown): void => {
        if (err) return next(err);
        if (i >= list.length) return next();
        handlerFor(list[i++].root)(req, res, step);
      };
      step();
    };

    if (opts.auth) {
      opts.auth(req, res, serve);
      return;
    }
    serve();
  };
}
