import type { AgentConfig } from '../types.js';

/**
 * Persona routing for pinned agents.
 *
 * An unpinned task always goes through the two-stage router (division → persona).
 * A task PINNED to an agent used to skip it and run with no persona at all. Frontier
 * models cope with a bare brief; a small local model (qwen3.8-27b, …) does much
 * better with a specialist persona framing the job. So when the pinned agent runs a
 * small model, the dispatcher routes the task first (the router only writes
 * context.persona/division + work role; the agent pin is untouched) and then runs it
 * on the pinned agent with that persona.
 *
 * Per-agent override: AgentConfig.personaRouting = 'always' | 'never'.
 */

/** Models at or under this many billion parameters count as "small". */
export const SMALL_MODEL_MAX_B = 70;

/**
 * Parameter count in billions parsed from a model id ("qwen3.8-27b" → 27,
 * "mixtral-8x22b" → 176, "qwen3-235b-a22b" → 235), or null.
 *
 * Requires a non-alphanumeric boundary before the count so MoE active-param
 * suffixes ("a22b") and letter-prefixed revision tags ("v2b", "0205b") are not
 * misparsed as small total parameter counts.
 */
export function modelParamsB(model: string | undefined): number | null {
  const s = String(model || '');
  if (!s) return null;
  // MoE expert×size notation (e.g. "mixtral-8x7b" → 56, "mixtral-8x22b" → 176).
  const moe = [...s.matchAll(/(?<![a-z0-9.])([1-9]\d*)x(0\.\d+|[1-9]\d*(?:\.\d+)?)b(?![a-z0-9])/gi)];
  if (moe.length) {
    const m = moe[moe.length - 1];
    const total = Number(m[1]) * Number(m[2]);
    if (Number.isFinite(total) && total > 0) return total;
  }
  const ms = [...s.matchAll(/(?<![a-z0-9.])(0\.\d+|[1-9]\d*(?:\.\d+)?)b(?![a-z0-9])/gi)];
  if (!ms.length) return null;
  const nums = ms.map(m => Number(m[1])).filter(n => Number.isFinite(n) && n > 0);
  if (!nums.length) return null;
  return Math.max(...nums);
}

/** Whether a task pinned to this agent should still get a router-picked persona. */
export function wantsPersonaRouting(
  agent: Pick<AgentConfig, 'model' | 'personaRouting' | 'exec'> | undefined,
  agentId?: string
): boolean {
  if (!agent) return false;
  if (agent.personaRouting === 'always') return true;
  if (agent.personaRouting === 'never') return false;
  // Script pipelines don't consume an LLM persona system prompt.
  if (agent.exec === 'script') return false;
  const b = modelParamsB(agent.model) ?? modelParamsB(agentId);
  return b !== null && b <= SMALL_MODEL_MAX_B;
}
