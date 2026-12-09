/**
 * Reconnect-stall watchdog for agent CLIs (codex first and foremost).
 *
 * WHY: `codex exec` retries a dropped model stream itself and says so on stderr
 * ("ERROR: Reconnecting... 2/5"). When one of those retries hangs (no response,
 * no further reconnect line, no error) the process sits idle but alive, and the
 * only thing that ever ended it was the task's wall-clock timeout (taskTimeoutMs,
 * 50 min). Observed on local-codex-gpt-6.1-sol, task f1ccda3f: claimed 21:00:04,
 * the codex rollout got the user prompt and NOT ONE model response, stderr's last
 * lines were "Reconnecting... 1/5" / "2/5", then 50 min of silence → "TIMEOUT".
 *
 * A run that is silent after a reconnect line is a hung network retry, not a slow
 * model: a healthy retry prints the next reconnect line, an error, or real output.
 * The watchdog arms only on a reconnect line and disarms on any other output, so
 * a model that thinks silently for a long time is never killed by it.
 */

/** codex: "ERROR: Reconnecting... 2/5" (also tolerates "reconnecting 2/5"). */
export const RECONNECT_LINE_RE = /reconnecting\.*\s*\d+\s*\/\s*\d+/i;

/** Default silence allowed after a reconnect line before the run is declared hung.
 *  codex's own stream idle timeout is 5 min, so a live retry loop speaks again
 *  well inside 10. */
export const DEFAULT_RECONNECT_STALL_MS = 600_000;

export interface ReconnectStallWatchdog {
  /** Feed every stdout/stderr chunk the agent writes. */
  feed(chunk: string): void;
  /** Stop for good (process exited / timed out). */
  stop(): void;
}

/**
 * `stallMs <= 0` disables the watchdog (feed/stop become no-ops).
 * `onStall(reason)` fires once, with a one-line reason starting "STALLED".
 */
export function createReconnectStallWatchdog(stallMs: number, onStall: (reason: string) => void): ReconnectStallWatchdog {
  let timer: NodeJS.Timeout | null = null;
  let done = stallMs <= 0;
  let lastLine = '';
  const disarm = () => { if (timer) { clearTimeout(timer); timer = null; } };
  return {
    feed(chunk: string) {
      if (done || !chunk) return;
      const lines = chunk.split(/\r?\n/).filter(l => l.trim());
      if (!lines.length) return;
      const last = lines[lines.length - 1];
      disarm();
      // Arm only when the newest thing the agent said is a reconnect notice.
      if (!RECONNECT_LINE_RE.test(last)) return;
      lastLine = last.trim();
      timer = setTimeout(() => {
        timer = null;
        if (done) return;
        done = true;
        onStall(`STALLED: no output for ${Math.round(stallMs / 1000)}s after "${lastLine}" — the agent's model connection hung mid-retry`);
      }, stallMs);
      timer.unref?.();
    },
    stop() { done = true; disarm(); }
  };
}
