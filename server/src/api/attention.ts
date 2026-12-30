import { Router } from 'express';
import { ATTENTION_META, ATTENTION_RANK, ATTENTION_STATES, type AttentionState } from '../core/attention.js';
import type { AttentionService } from '../core/attention-service.js';

/**
 * REST surface of the Attention Hub (ADR attention-hub §6).
 *
 *   GET  /attention?workspaceId=&states=needs-you,failed&all=1&limit=50
 *        → AttentionSnapshot: what needs a person, across every workspace.
 *          Default: every needs-you item + unseen failed/concerns/done results.
 *          all=1 also lists results already seen.
 *   GET  /attention/meta    → the state vocabulary, rank, labels and icons
 *   POST /attention/seen    { marks: [{ subject, revision }] } → { applied, ignored }
 *        A mark for a revision that is no longer current is ignored.
 *   POST /attention/unseen  { subject } → { ok }   ("mark as unread")
 */
export function createAttentionRouter(attention: AttentionService): Router {
  const router = Router();

  router.get('/attention/meta', (_req, res) => {
    res.json({ states: ATTENTION_STATES, rank: ATTENTION_RANK, meta: ATTENTION_META });
  });

  router.get('/attention', (req, res) => {
    let states: AttentionState[] | undefined;
    if (typeof req.query.states === 'string' && req.query.states.trim()) {
      const asked = req.query.states.split(',').map(s => s.trim()).filter(Boolean);
      const bad = asked.filter(s => !(ATTENTION_STATES as readonly string[]).includes(s));
      if (bad.length) return res.status(400).json({ error: `Unknown state(s): ${bad.join(', ')}. Valid: ${ATTENTION_STATES.join(', ')}` });
      states = asked as AttentionState[];
    }
    const limit = Number(req.query.limit);
    res.json(attention.snapshot({
      ...(typeof req.query.workspaceId === 'string' && req.query.workspaceId ? { workspaceId: req.query.workspaceId } : {}),
      ...(states?.length ? { states } : {}),
      includeSeen: req.query.all === '1' || req.query.all === 'true',
      ...(Number.isFinite(limit) && limit > 0 ? { limit } : {}),
    }));
  });

  router.post('/attention/seen', (req, res) => {
    const marks = Array.isArray(req.body?.marks) ? req.body.marks : null;
    if (!marks) return res.status(400).json({ error: 'Body must be { marks: [{ subject, revision }] }' });
    const by = typeof req.body?.by === 'string' && req.body.by.trim() ? req.body.by.trim().slice(0, 64) : 'dashboard';
    res.json(attention.markSeen(marks, by));
  });

  router.post('/attention/unseen', (req, res) => {
    const subject = req.body?.subject;
    if (typeof subject !== 'string') return res.status(400).json({ error: 'Body must be { subject }' });
    res.json({ ok: attention.markUnseen(subject) });
  });

  return router;
}
