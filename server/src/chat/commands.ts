/**
 * One text grammar for every chat platform. Discord slash-command options are
 * flattened into the same text before parsing, so the service sees one shape.
 *
 *   help
 *   whoami
 *   run <prompt>
 *   status [task-id]          (no id = your most recent chat tasks)
 *   answer <task-id> [#n] <text>
 *
 * Accepted decorations: a leading "/" (Telegram/Discord style), a "@BotName"
 * suffix on the command (Telegram groups), a leading "cowork" word, and Teams
 * `<at>Bot</at>` mention markup.
 */

export type ChatCommand =
  | { kind: 'help' }
  | { kind: 'whoami' }
  | { kind: 'run'; prompt: string }
  | { kind: 'status'; taskId?: string }
  | { kind: 'answer'; taskId: string; answers: Array<{ field?: number; text: string }> }
  | { kind: 'unknown'; text: string }
  | { kind: 'error'; message: string };

const MAX_PROMPT = 8000;

export function stripMentions(text: string): string {
  return text
    .replace(/<at>[^<]*<\/at>/gi, ' ')     // Teams mention markup
    .replace(/&nbsp;/gi, ' ')
    .replace(/<[^>]+>/g, ' ')              // any other HTML Teams wraps text in
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

export function parseCommand(raw: string): ChatCommand {
  let text = stripMentions(String(raw || '')).trim();
  if (!text) return { kind: 'help' };
  text = text.replace(/^\/+/, '');
  // "cowork run …" / "/cowork status" — the prefix is optional everywhere.
  text = text.replace(/^cowork(@\S+)?\s+/i, '');
  const m = /^(\S+)\s*([\s\S]*)$/.exec(text);
  if (!m) return { kind: 'help' };
  const verb = m[1].replace(/@\S+$/, '').toLowerCase();   // "/run@CoworkBot" → run
  const rest = m[2].trim();
  switch (verb) {
    case 'help': case 'start': case '?':
      return { kind: 'help' };
    case 'whoami': case 'id':
      return { kind: 'whoami' };
    case 'run': case 'task': case 'new': {
      if (!rest) return { kind: 'error', message: 'Usage: run <what you want done>' };
      if (rest.length > MAX_PROMPT) return { kind: 'error', message: `Prompt too long (${rest.length} chars, max ${MAX_PROMPT}).` };
      return { kind: 'run', prompt: rest };
    }
    case 'status': case 'list': {
      const id = rest.split(/\s+/)[0];
      return id ? { kind: 'status', taskId: id } : { kind: 'status' };
    }
    case 'answer': case 'reply': {
      const am = /^(\S+)\s+([\s\S]+)$/.exec(rest);
      if (!am) return { kind: 'error', message: 'Usage: answer <task-id> [#n] <your answer>' };
      const body = am[2].trim();
      // "#1 blue #2 tomorrow" answers several questions at once; plain text answers the first open one.
      if (/^#\d+$/.test(body)) return { kind: 'error', message: 'Usage: answer <task-id> #n <your answer>' };
      if (!/^#\d+\s/.test(body)) return { kind: 'answer', taskId: am[1], answers: [{ text: body }] };
      const answers: Array<{ field: number; text: string }> = [];
      for (const seg of body.split(/(?:^|\s+)(?=#\d+\s)/)) {
        const sm = /^#(\d+)\s+([\s\S]*)$/.exec(seg.trim());
        if (!sm || !sm[2].trim()) return { kind: 'error', message: 'Usage: answer <task-id> #1 <answer> #2 <answer>' };
        answers.push({ field: Number(sm[1]), text: sm[2].trim() });
      }
      return { kind: 'answer', taskId: am[1], answers };
    }
    default:
      return { kind: 'unknown', text };
  }
}

export const HELP_TEXT = [
  'Cowork commands:',
  '  run <prompt> — create a task',
  '  status [task-id] — task status (no id: your recent tasks)',
  '  answer <task-id> <text> — answer the agent\'s question',
  '  answer <task-id> #1 <text> #2 <text> — answer several questions (one at a time also works)',
  '  whoami — show your user id (an operator adds it to the allowlist)',
].join('\n');
