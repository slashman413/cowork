import fs from 'fs';
import path from 'path';
import type { Express } from 'express';

/**
 * Resolve a requested file inside a task's artifacts dir, or null if it is not
 * a regular file strictly inside that dir. Both the task dir and the file are
 * checked after realpath(), so `..` segments (encoded or not), a `..`/`.` task
 * id, NUL bytes and symlinks pointing elsewhere can never escape the task dir.
 */
export function resolveTaskArtifact(artifactsRoot: string, taskId: string, relFile: string): string | null {
  if (!taskId || taskId === '.' || taskId === '..' || /[\\/\0]/.test(taskId)) return null;
  if (!relFile || relFile.includes('\0')) return null;
  try {
    const root = fs.realpathSync(artifactsRoot);
    const taskDir = fs.realpathSync(path.join(root, taskId));
    if (path.dirname(taskDir) !== root) return null;
    const file = fs.realpathSync(path.resolve(taskDir, relFile));
    if (!file.startsWith(taskDir + path.sep)) return null;
    return fs.statSync(file).isFile() ? file : null;
  } catch {
    return null;
  }
}

/**
 * GET /api/inbox/:taskId/artifacts/*file — the URL the Projects view builds for
 * a turn's output/artifact chips. File names are encodeURIComponent()'d there,
 * so a nested output like `screenshots/x.png` arrives as `screenshots%2Fx.png`
 * inside one segment; Express decodes each wildcard segment, and joining them
 * with '/' restores the relative path either way. Served inline (the chips open
 * in a new tab) with a Content-Type from the extension; misses are JSON 404s.
 */
export function registerInboxArtifactRoutes(app: Express, artifactsRoot: string): void {
  app.get('/api/inbox/:taskId/artifacts/*file', (req, res) => {
    const rel = Array.isArray(req.params.file) ? req.params.file.join('/') : String(req.params.file || '');
    const file = resolveTaskArtifact(artifactsRoot, String(req.params.taskId || ''), rel);
    if (!file) return res.status(404).json({ error: 'not found' });
    res.sendFile(file, { dotfiles: 'allow' }, (err) => {
      if (err && !res.headersSent) res.status(500).json({ error: 'send failed' });
    });
  });
}
