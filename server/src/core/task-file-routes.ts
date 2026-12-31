import fs from 'fs';
import path from 'path';
import express from 'express';
import type { Express, Request, Response } from 'express';
import type { Task } from '../types.js';
import { OUTPUTS_SUBDIR } from './artifact-lint.js';

/** The slice of Store these routes use (tests pass a stub). */
export interface TaskFileStore {
  getTask(id: string): Task | null | undefined;
  saveTask(task: Task): void;
  listInputs(taskId: string): string[];
  inputsPath(taskId: string): string | null;
  inputFilePath(taskId: string, file: string): string | null;
}

function isTaskId(id: string): boolean {
  return !!id && id !== '.' && id !== '..' && !/[\\/\0]/.test(id);
}

/**
 * Directory of `taskId` under `root`, or null when the id is not a plain name.
 * path.basename('..') is '..', so basename() alone lets `%2e%2e` select the
 * runtime dir's PARENT, which holds config.json and the hub key.
 */
function taskDirIn(root: string, taskId: string): string | null {
  return isTaskId(taskId) ? path.resolve(root, taskId) : null;
}

/**
 * Send `file`, already checked to be a regular file strictly inside `dir`.
 * `send` refuses any path containing a dot-segment. Passing `dir` as its root
 * applies that rule to the part the client asked for (a task's .env stays
 * unserved) and not to where the runtime dir lives (~/.cowork/artifacts), which
 * is what an absolute path does.
 */
function sendTaskFile(req: Request, res: Response, dir: string, file: string): void {
  const rel = path.relative(dir, file);
  const done = (err?: any) => {
    if (!err || res.headersSent) return;
    const status = Number(err.status) || 500;
    if (status >= 500) console.error(`task file send failed: ${file}: ${err.message}`);
    res.removeHeader('Content-Disposition');
    res.status(status).json({ error: status === 404 ? 'not found' : 'send failed' });
  };
  // ?inline=1 serves without Content-Disposition: attachment, so <video>/<img>
  // on a page play in place (send() handles Range for seeking).
  if (req.query.inline === '1') res.sendFile(rel, { root: dir }, done);
  else res.download(rel, path.basename(file), { root: dir }, done);
}

/** GET/POST /api/artifacts, GET/POST /api/outputs and GET /api/inputs. */
export function registerTaskFileRoutes(app: Express, artifactsRoot: string, store: TaskFileStore): void {
  // `skipTop` names top-level entries to leave out (the artifacts listing skips
  // outputs/, which is served on its own by the /api/outputs routes).
  function listFilesRecursive(dir: string, base = '', skipTop: string[] = []): string[] {
    let results: string[] = [];
    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name.startsWith('.') || entry.name === '__pycache__') continue;
        if (!base && skipTop.includes(entry.name)) continue;
        const rel = base ? `${base}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          results.push(...listFilesRecursive(path.join(dir, entry.name), rel));
        } else if (entry.isFile()) {
          results.push(rel);
        }
      }
    } catch {}
    return results.sort();
  }

  app.get('/api/artifacts/:taskId', (req, res) => {
    const dir = taskDirIn(artifactsRoot, req.params.taskId);
    if (!dir || !fs.existsSync(dir)) return res.json([]);
    res.json(listFilesRecursive(dir, '', [OUTPUTS_SUBDIR]));
  });
  app.get('/api/artifacts/:taskId/*file', (req, res) => {
    const taskId = req.params.taskId;
    const rawFile = Array.isArray(req.params.file) ? req.params.file.join('/') : String(req.params.file || '');
    const taskDir = taskDirIn(artifactsRoot, taskId);
    if (!taskDir) return res.status(403).json({ error: 'forbidden' });
    const file = path.resolve(taskDir, rawFile);

    // Path traversal guard: must be strictly inside taskDir
    if (!file.startsWith(taskDir + path.sep)) {
      return res.status(403).json({ error: 'forbidden' });
    }

    // The dashboard opens a task's RESULT in the markdown viewer via the artifacts
    // route with the synthetic name "result.md". The local dispatcher writes a real
    // result.md to the artifacts dir, so prefer that on disk; but for tasks with no
    // file (remote agents, older runs) fall back to the task record's result text
    // rather than 404ing the chip.
    if (rawFile === 'result.md' && !fs.existsSync(file)) {
      const task = store.getTask(taskId);
      if (task && task.result) {
        res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename="result.md"');
        return res.send(`# ${task.title || task.id}\n\n${task.result}\n`);
      }
    }
    if (!fs.existsSync(file)) return res.status(404).json({ error: 'not found' });

    let st: fs.Stats;
    try {
      st = fs.statSync(file);
    } catch {
      return res.status(404).json({ error: 'not found' });
    }
    if (!st.isFile()) return res.status(400).json({ error: 'not a file' });

    sendTaskFile(req, res, taskDir, file);
  });
  // Upload — a REMOTE agent client pushes each file it produced into the task's
  // artifacts dir (the local dispatcher collects them from disk instead). Raw
  // binary body so any size/type streams; path-guarded; stamps task.artifacts so
  // the inbox card lists it, and /api/artifacts/:taskId already serves it live.
  app.post('/api/artifacts/:taskId/*file', express.raw({ type: '*/*', limit: '256mb' }), (req, res) => {
    try {
      const taskId = req.params.taskId;
      const rawFile = Array.isArray(req.params.file) ? req.params.file.join('/') : String(req.params.file || '');
      if (!rawFile || rawFile === '.' || rawFile === '..') throw new Error('invalid filename');
      const taskDir = taskDirIn(artifactsRoot, taskId);
      if (!taskDir) throw new Error('invalid task id');
      const dest = path.resolve(taskDir, rawFile);
      if (!dest.startsWith(taskDir + path.sep)) throw new Error('path escape');
      const body = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body || '');
      if (!body.length) throw new Error('empty body');
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, body);
      const task = store.getTask(taskId);
      if (task) {
        task.artifacts = [...new Set([...(task.artifacts || []), rawFile])];
        store.saveTask(task);
      }
      res.json({ ok: true, taskId, file: rawFile, bytes: body.length });
    } catch (e: any) { res.status(400).json({ error: e.message }); }
  });

  // ── Task OUTPUTS (final deliverables in artifacts/<id>/outputs/) ───────────
  // Same layout + guards as the artifacts routes; the dashboard lists these in
  // their own OUTPUTS section, after RESULT and before the working ARTIFACTS.
  const outputsDir = (taskId: string): string | null => {
    const taskDir = taskDirIn(artifactsRoot, taskId);
    return taskDir && path.join(taskDir, OUTPUTS_SUBDIR);
  };
  app.get('/api/outputs/:taskId', (req, res) => {
    const dir = outputsDir(req.params.taskId);
    if (!dir || !fs.existsSync(dir)) return res.json([]);
    res.json(listFilesRecursive(dir));
  });
  app.get('/api/outputs/:taskId/*file', (req, res) => {
    const dir = outputsDir(req.params.taskId);
    if (!dir) return res.status(403).json({ error: 'forbidden' });
    const rawFile = Array.isArray(req.params.file) ? req.params.file.join('/') : String(req.params.file || '');
    const file = path.resolve(dir, rawFile);
    if (!file.startsWith(dir + path.sep)) return res.status(403).json({ error: 'forbidden' });
    let st: fs.Stats;
    try { st = fs.statSync(file); } catch { return res.status(404).json({ error: 'not found' }); }
    if (!st.isFile()) return res.status(400).json({ error: 'not a file' });
    sendTaskFile(req, res, dir, file);
  });
  // Upload — a REMOTE agent client pushes each file from its outputs/ folder.
  app.post('/api/outputs/:taskId/*file', express.raw({ type: '*/*', limit: '256mb' }), (req, res) => {
    try {
      const taskId = req.params.taskId;
      const rawFile = Array.isArray(req.params.file) ? req.params.file.join('/') : String(req.params.file || '');
      if (!rawFile || rawFile === '.' || rawFile === '..') throw new Error('invalid filename');
      const dir = outputsDir(taskId);
      if (!dir) throw new Error('invalid task id');
      const dest = path.resolve(dir, rawFile);
      if (!dest.startsWith(dir + path.sep)) throw new Error('path escape');
      const body = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body || '');
      if (!body.length) throw new Error('empty body');
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, body);
      const task = store.getTask(taskId);
      if (task) {
        task.outputs = [...new Set([...(task.outputs || []), rawFile])];
        store.saveTask(task);
      }
      res.json({ ok: true, taskId, file: rawFile, bytes: body.length });
    } catch (e: any) { res.status(400).json({ error: e.message }); }
  });

  // List / download a task's attached input files (path-guarded in the store).
  app.get('/api/inputs/:taskId', (req, res) =>
    res.json(isTaskId(req.params.taskId) ? store.listInputs(req.params.taskId) : []));
  app.get('/api/inputs/:taskId/*file', (req, res) => {
    const rawFile = Array.isArray(req.params.file) ? req.params.file.join('/') : String(req.params.file || '');
    // The dashboard opens a task's own brief in the markdown viewer via the
    // inputs route with the synthetic name "description.md" — serve it straight
    // from the task record rather than requiring a real file on disk.
    if (rawFile === 'description.md') {
      const task = store.getTask(req.params.taskId);
      if (task && task.description) {
        res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename="description.md"');
        return res.send(task.description);
      }
    }
    const dir = isTaskId(req.params.taskId) ? store.inputsPath(req.params.taskId) : null;
    const file = dir ? store.inputFilePath(req.params.taskId, rawFile) : null;
    if (!dir || !file) return res.status(404).json({ error: 'not found' });
    // ?inline=1 lets the session transcript show attached images as thumbnails.
    // Inputs are person-uploaded, so sandbox the response: an uploaded SVG/HTML
    // opened inline cannot run script against the dashboard origin.
    if (req.query.inline === '1') {
      res.setHeader('Content-Security-Policy', 'sandbox');
      res.setHeader('X-Content-Type-Options', 'nosniff');
    }
    sendTaskFile(req, res, dir, file);
  });
}
