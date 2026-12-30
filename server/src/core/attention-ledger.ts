/**
 * AttentionLedger: the SOLE owner of "a person has seen this". One small JSON
 * map in the status dir: subject → the revision that was on screen. A subject is
 * unseen when it is notable and its current revision has no mark — so a new
 * question round or a new result makes it unread again without anyone clearing
 * anything (ADR attention-hub §4.2). Losing the file loses no work: the next boot
 * re-runs the first-boot baseline (AttentionService.baselineFirstRun).
 */
import fs from 'fs';
import path from 'path';

export type AttentionSubject = `task:${string}` | `goal:${string}`;

export interface SeenMark {
  revision: string;
  at: string;
  /** Who marked it: 'dashboard' | 'chat' | 'mcp:<agent>'. Recorded so seen state can become per-person later. */
  by?: string;
}

export function isAttentionSubject(v: unknown): v is AttentionSubject {
  return typeof v === 'string' && /^(task|goal):[A-Za-z0-9._-]{1,128}$/.test(v);
}

export class AttentionLedger {
  private marks = new Map<string, SeenMark>();
  /** True when no ledger file existed at start (first boot after the upgrade). */
  readonly fresh: boolean;

  constructor(private readonly file: string) {
    this.fresh = !fs.existsSync(file);
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (raw && typeof raw === 'object' && raw.marks && typeof raw.marks === 'object') {
        for (const [k, v] of Object.entries(raw.marks as Record<string, SeenMark>)) {
          if (isAttentionSubject(k) && v && typeof v.revision === 'string') this.marks.set(k, v);
        }
      }
    } catch (e: any) {
      if (e?.code !== 'ENOENT') console.error(`AttentionLedger: could not read ${file} (${e?.message}); starting with nothing seen`);
    }
  }

  isSeen(subject: string, revision: string): boolean {
    return this.marks.get(subject)?.revision === revision;
  }

  get(subject: string): SeenMark | undefined {
    const m = this.marks.get(subject);
    return m ? { ...m } : undefined;
  }

  /** Records each mark; returns the subjects whose mark changed. */
  markSeen(marks: Array<{ subject: AttentionSubject; revision: string }>, by?: string): AttentionSubject[] {
    const changed: AttentionSubject[] = [];
    const at = new Date().toISOString();
    for (const { subject, revision } of marks) {
      if (!isAttentionSubject(subject) || typeof revision !== 'string' || !revision) continue;
      if (this.marks.get(subject)?.revision === revision) continue;
      this.marks.set(subject, { revision, at, ...(by ? { by } : {}) });
      changed.push(subject);
    }
    if (changed.length) this.save();
    return changed;
  }

  /** "Mark as unread": drops the mark. Returns true when one existed. */
  markUnseen(subject: AttentionSubject): boolean {
    if (!this.marks.delete(subject)) return false;
    this.save();
    return true;
  }

  /** Drops marks for subjects that no longer exist. Returns how many were dropped. */
  prune(live: ReadonlySet<string>): number {
    let n = 0;
    for (const k of [...this.marks.keys()]) if (!live.has(k)) { this.marks.delete(k); n++; }
    if (n) this.save();
    return n;
  }

  size(): number { return this.marks.size; }

  /** Persist now (creates the file even when there are no marks). */
  flush(): void { this.save(); }

  private save(): void {
    const dir = path.dirname(this.file);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `.${path.basename(this.file)}.${process.pid}.${Date.now()}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, marks: Object.fromEntries(this.marks) }, null, 1));
    fs.renameSync(tmp, this.file);
  }
}
