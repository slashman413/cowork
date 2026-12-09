import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Config } from '../types.js';

/** Fill the `{{LOCAL_AGENTS}}` placeholder in CONVENTIONS.md with the enabled
 *  `local-*` agents in the live config (script agents excluded, since they
 *  can't take free-form tasks). The `local-` prefix names the machine. */
export function renderConventions(
  text: string,
  agents: Record<string, { exec?: string; disabled?: boolean }> | undefined,
): string {
  if (!text.includes('{{LOCAL_AGENTS}}')) return text;
  const ids = Object.entries(agents || {})
    .filter(([id, a]) => id.startsWith('local-') && !a?.disabled && a?.exec !== 'script')
    .map(([id]) => '`' + id + '`');
  return text.split('{{LOCAL_AGENTS}}').join(ids.length ? ids.join(', ') : '(none configured)');
}

/** The repo's CONVENTIONS.md, read fresh and rendered for this server's live
 *  agents. Handed to pull clients on claim_task so a long-running client never
 *  prepends a stale copy it cached at startup (task 641d0fb2). '' if absent. */
export function liveConventions(config: Config): string {
  let text = '';
  try { text = readFileSync(join(config.paths.artifacts, '..', 'CONVENTIONS.md'), 'utf-8').trim(); }
  catch { return ''; }
  return renderConventions(text, config.orchestration?.agents as any);
}
