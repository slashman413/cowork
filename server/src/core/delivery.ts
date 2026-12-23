/**
 * Delivery policy: a standing "verify → commit → PR → reviewed merge + sync →
 * redeploy" instruction a workspace (or one session, or one task) carries, so
 * the user stops typing it on every turn.
 *
 * The agent still runs git, the PR and the deploy itself. It already does that
 * well. The server owns two things: the policy, rendered into the prompt as one
 * ordered checklist, and the proof. Each stage must be reported as a
 * `DELIVERY: <stage> — <evidence>` line. A STATUS: DONE result that is missing a
 * stage, or whose evidence does not look like that stage's proof (no PR URL, no
 * commit SHA), is downgraded to DONE_WITH_CONCERNS. A gap is not a pass.
 *
 * Pure helpers. workspaces.ts resolves the policy onto `task.context.delivery`.
 * The dispatcher renders the prompt and checks the result.
 */
import { extractPrUrls } from './pr-automation.js';
import type { DeliveryPolicy, DeliveryStage, SessionDelivery } from '../types.js';

/** Ordered: choosing a stage implies every stage before it. */
export const DELIVERY_STAGES = ['verify', 'commit', 'pr', 'merge', 'deploy'] as const satisfies readonly DeliveryStage[];
export type { DeliveryPolicy, DeliveryStage, SessionDelivery };

const BRANCH_RE = /^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]{1,100}$/;
const MAX_CMD = 500;

function cleanCmd(v: unknown, field: string): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') throw new Error(`delivery.${field} must be a string`);
  const s = v.trim();
  if (!s) return undefined;
  if (s.length > MAX_CMD) throw new Error(`delivery.${field} is longer than ${MAX_CMD} characters`);
  if (/[\r\n]/.test(s)) throw new Error(`delivery.${field} must be a single line`);
  // Rendered inside a markdown code span in the prompt; a backtick would break out of it.
  if (s.includes('`')) throw new Error(`delivery.${field} must not contain backticks`);
  return s;
}

/**
 * Validate untrusted input (API body, task context) into a DeliveryPolicy.
 * Throws with a field-specific message on invalid input. Callers at a user
 * boundary surface it, and the dispatcher uses {@link readDeliveryPolicy}.
 */
export function parseDeliveryPolicy(v: unknown): DeliveryPolicy {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('delivery must be an object');
  const o = v as Record<string, unknown>;
  if (typeof o.through !== 'string' || !(DELIVERY_STAGES as readonly string[]).includes(o.through)) {
    throw new Error(`delivery.through must be one of ${DELIVERY_STAGES.join(', ')}`);
  }
  const through = o.through as DeliveryStage;
  const policy: DeliveryPolicy = { through };
  const verifyCommand = cleanCmd(o.verifyCommand, 'verifyCommand');
  const deployCommand = cleanCmd(o.deployCommand, 'deployCommand');
  const liveCheck = cleanCmd(o.liveCheck, 'liveCheck');
  const targetBranch = cleanCmd(o.targetBranch, 'targetBranch');
  if (targetBranch !== undefined && !BRANCH_RE.test(targetBranch)) throw new Error('delivery.targetBranch is not a valid branch name');
  if (through === 'deploy' && !deployCommand) throw new Error('delivery.deployCommand is required when delivery.through is "deploy"');
  if (verifyCommand) policy.verifyCommand = verifyCommand;
  if (targetBranch) policy.targetBranch = targetBranch;
  if (deployCommand) policy.deployCommand = deployCommand;
  if (liveCheck) policy.liveCheck = liveCheck;
  return policy;
}

/** Non-throwing read for stored/trusted-ish data (task context): null when absent or invalid. */
export function readDeliveryPolicy(v: unknown): DeliveryPolicy | null {
  if (v === undefined || v === null) return null;
  try { return parseDeliveryPolicy(v); } catch { return null; }
}

/** Session input: `'off'` disables, `null` clears the override (inherit), else a policy. */
export function parseSessionDelivery(v: unknown): SessionDelivery | null {
  if (v === null) return null;
  if (v === 'off') return 'off';
  return parseDeliveryPolicy(v);
}

/** The policy a session turn runs under: the session's own setting wins, else the workspace's. */
export function resolveDeliveryPolicy(
  ws: { delivery?: DeliveryPolicy },
  session?: { delivery?: SessionDelivery },
): DeliveryPolicy | null {
  const s = session?.delivery;
  if (s === 'off') return null;
  if (s) return readDeliveryPolicy(s);
  return readDeliveryPolicy(ws.delivery);
}

/** The stages a policy requires, in order. */
export function stagesThrough(p: DeliveryPolicy): DeliveryStage[] {
  return DELIVERY_STAGES.slice(0, DELIVERY_STAGES.indexOf(p.through) + 1);
}

/** What counts as proof for each stage, shown to the agent and checked on the result. */
const STAGE_PROOF: Record<DeliveryStage, { example: string; check: (evidence: string) => boolean; need: string }> = {
  verify: { example: '<command> → <observed pass/fail counts>', check: e => e.length > 0, need: 'the command and its observed result' },
  commit: { example: '<commit sha>', check: e => /\b[0-9a-f]{7,40}\b/i.test(e), need: 'a commit SHA' },
  pr: { example: '<PR URL>', check: e => extractPrUrls(e).length > 0, need: 'a PR URL' },
  merge: { example: '<merge commit sha> (reviewed by <who>, <target> synced)', check: e => /\b[0-9a-f]{7,40}\b/i.test(e), need: 'the merge commit SHA' },
  deploy: { example: '<what you observed live, e.g. health check + running SHA>', check: e => e.length > 0, need: 'what was observed live' },
};

function stageInstruction(stage: DeliveryStage, p: DeliveryPolicy, target: string): string {
  switch (stage) {
    case 'verify':
      return p.verifyCommand
        ? `**verify** — run \`${p.verifyCommand}\` and read its output. Fix every failure before going on.`
        : `**verify** — run the repo's documented build and test commands and read their output. Fix every failure before going on.`;
    case 'commit':
      return `**commit** — on a new branch off an up-to-date \`${target}\` (never commit to \`${target}\` directly), stage only the files this change touched, and commit.`;
    case 'pr':
      return `**pr** — push the branch and open a pull request into \`${target}\`.`;
    case 'merge':
      return `**merge** — get an independent review of the PR's diff from a reviewer that did not write it (a fresh subagent, or the code-review skill). On FAIL, fix it, re-verify, push, and review again. Merge only the head that passed review. Then sync: check out \`${target}\` locally and fast-forward it to the merge commit.`;
    case 'deploy': {
      const live = p.liveCheck ? ` Prove it is live with \`${p.liveCheck}\`.` : ' Prove it is live by checking what is actually running.';
      return `**deploy** — from the synced \`${target}\`, run \`${p.deployCommand}\`.${live} If the deploy only finishes after this run ends (for example, it waits for the server to go idle), end with WAITING_ON_BACKGROUND naming it, and report the live check on the re-run.`;
    }
  }
}

/** Prompt section for a task running under a delivery policy. */
export function renderDeliveryPrompt(p: DeliveryPolicy): string[] {
  const target = p.targetBranch || 'main';
  const stages = stagesThrough(p);
  const lines = [
    `# Delivery (standing policy: carry every code change through \`${p.through}\`)`,
    `The user set this once so they don't have to repeat it on every task. If this task changes tracked files in the repository, do every step below in order without being asked. Stop at the first step that fails and report it (STATUS: BLOCKED if you cannot clear it).`,
  ];
  stages.forEach((s, i) => lines.push(`${i + 1}. ${stageInstruction(s, p, target)}`));
  lines.push(
    `Report one line per step in your EVIDENCE, with the proof:`,
    '```',
    ...stages.map(s => `DELIVERY: ${s} — ${STAGE_PROOF[s].example}`),
    '```',
    `If this task changes no tracked files, write \`DELIVERY: skipped — <why>\` instead. A STATUS: DONE result with a missing or unproven step is recorded as DONE_WITH_CONCERNS.`,
    ``,
  );
  return lines;
}

/**
 * Context fields for a task that runs under `policy`: the policy plus its
 * rendered checklist. Stamped when the task is CREATED so that a remote client,
 * which builds its own prompt and can claim the task before any dispatcher tick,
 * is always shown the checklist it will be held to.
 */
export function deliveryContext(policy: DeliveryPolicy): { delivery: DeliveryPolicy; deliveryPrompt: string } {
  return { delivery: policy, deliveryPrompt: renderDeliveryPrompt(policy).join('\n') };
}

export interface DeliveryReport {
  /** Evidence text per reported stage (last line wins). */
  stages: Partial<Record<DeliveryStage, string>>;
  /** Set when the agent reported `DELIVERY: skipped — <why>`. */
  skipped?: string;
}

const DELIVERY_LINE = /^\s*(?:[-*+]\s+)?\**\s*DELIVERY\s*\**\s*:\s*\**\s*([a-z]+)\b\**\s*(?:[—–:-]+\s*)?(.*)$/i;

export function parseDeliveryReport(text: string): DeliveryReport {
  const out: DeliveryReport = { stages: {} };
  for (const line of (text || '').split('\n')) {
    const m = line.match(DELIVERY_LINE);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const evidence = m[2].replace(/`/g, '').trim().slice(0, 500);
    if (key === 'skipped') out.skipped = evidence || 'no reason given';
    else if ((DELIVERY_STAGES as readonly string[]).includes(key)) out.stages[key as DeliveryStage] = evidence;
  }
  return out;
}

export interface DeliveryGap { stage: DeliveryStage; problem: string }

/** The required stages a result does not prove. Empty means delivered, or explicitly skipped. */
export function deliveryGaps(p: DeliveryPolicy, report: DeliveryReport): DeliveryGap[] {
  if (report.skipped !== undefined) return [];
  const gaps: DeliveryGap[] = [];
  for (const stage of stagesThrough(p)) {
    const ev = report.stages[stage];
    if (ev === undefined) gaps.push({ stage, problem: 'not reported' });
    // The template line echoed back verbatim ("<commit sha>") is not proof either.
    else if (ev === STAGE_PROOF[stage].example || !STAGE_PROOF[stage].check(ev)) gaps.push({ stage, problem: `no proof (needs ${STAGE_PROOF[stage].need})` });
  }
  return gaps;
}

export function describeDeliveryGaps(gaps: readonly DeliveryGap[]): string {
  return `Delivery gap: ${gaps.map(g => `${g.stage} ${g.problem}`).join('; ')} (a gap is not a pass).`;
}
