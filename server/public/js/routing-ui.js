/*
 * Cowork v2.0 routing UI (V2-UI-UX-RECOMMENDATIONS R1–R3, R9, R10).
 * Plain browser globals, no build step: loaded before app.js and used by every view.
 *
 *   CoworkRouting.status()                    → cached GET /api/orchestration/status
 *   CoworkRouting.sectionHTML(task, attempts)  → the task-card "Routing" section (R1)
 *   CoworkRouting.controlHTML(prefix, opts)    → the shared Auto-first routing control (R2)
 *   CoworkRouting.bindControl(root, prefix)    → wire its "Change ▸" / exact-agent toggles
 *   CoworkRouting.readControl(root, prefix)    → { agent, requirements?, continuedFromAgent? }
 *   CoworkRouting.applyToContext(ctx, sel)     → merge a readControl() result into a task context
 *
 * Copy rules: say "agent", "Auto", "trial", "quality bar"; never "chain", "affinity", "rung".
 */
(function () {
  const escH = (s) => String(s ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

  /** Registry role id → plain label (server/config/capabilities.json roles). */
  const ROLE_LABELS = {
    feature: 'Feature work', 'bug-fix': 'Bug fix', 'perf-issue': 'Performance issue', research: 'Research',
    prose: 'Writing', hardest: 'Hardest tasks', mechanical: 'Mechanical work', orchestrator: 'Orchestration',
    'goal-achiever': 'Goal step', 'goal-judger': 'Goal review', 'goal-attention': 'Goal check-in',
    'spec-judge': 'Spec review', router: 'Routing', sharpener: 'Brief sharpening', generalist: 'General work',
    video: 'Video', 'eval-harness': 'Evaluation',
  };
  const roleLabel = (r) => ROLE_LABELS[r] || (r ? String(r).replace(/[-_]/g, ' ').replace(/^./, c => c.toUpperCase()) : '');
  const SOURCE_LABELS = { router: 'router', keyword: 'keyword match', internal: 'Cowork', 'migrated-pin': 'your earlier agent pick', template: 'template' };
  const FAMILIES = [['', 'No preference'], ['claude', 'Claude'], ['gemini', 'Gemini'], ['gpt', 'GPT'], ['qwen', 'qwen']];

  /** Short agent label: "local-agy-gemini-4-hydrogen" → "gemini-4-hydrogen (agy)". */
  function agentShort(id) {
    const m = /^(local|remote)-(cc|agy|codex|dsh|hermes|script|ollama)-(.+)$/.exec(String(id || ''));
    if (!m) return String(id || '');
    const exec = { cc: 'claude' }[m[2]] || m[2];
    return `${m[3]} (${exec})`;
  }

  // ── status (R3.1) ──────────────────────────────────────────────────────────
  let statusCache = null, statusAt = 0, statusP = null;
  async function status(force = false) {
    if (!force && statusCache && Date.now() - statusAt < 60_000) return statusCache;
    if (statusP) return statusP;
    statusP = (async () => {
      try { statusCache = await window.api.get('/orchestration/status'); statusAt = Date.now(); }
      catch { statusCache = statusCache || null; }
      finally { statusP = null; }
      return statusCache;
    })();
    return statusP;
  }
  const cachedStatus = () => statusCache;

  // ── R1: task-card Routing section ────────────────────────────────────────
  /**
   * @param task      the task (context.route / requirements / legacyPin / agent)
   * @param attempts  [{agent, reason, ok, final}] — agents actually tried (failedAgents + the one that ran)
   */
  function sectionHTML(task, attempts = []) {
    const c = (task && task.context) || {};
    const route = c.route && Array.isArray(c.route.chain) ? c.route : null;
    const req = c.requirements && typeof c.requirements === 'object' ? c.requirements : null;
    const honoredPin = typeof c.agent === 'string' && c.agent.trim() && c.agentAuto !== true ? c.agent : '';
    const legacyPin = typeof c.legacyPin === 'string' ? c.legacyPin : (req && req.source === 'migrated-pin' ? (req.affinity?.continueFromAgent || '') : '');
    const failover = attempts.length > 1 || (attempts.length === 1 && !attempts[0].ok);
    if (!route && !req && !honoredPin && !legacyPin && !failover) return '';

    const tried = new Map(attempts.map(a => [a.agent, a]));
    const planned = route ? route.chain : [];
    // One list: planned order (greyed when never tried) + anything tried outside the plan.
    const rows = planned.map(id => ({ agent: id, ...(tried.get(id) || { untried: true }) }));
    for (const a of attempts) if (!planned.includes(a.agent)) rows.push(a);

    const badges = [];
    badges.push(route ? '<span class="dsh-tag is-business" title="Cowork picked the agent">🤖 Auto · v2</span>'
      : honoredPin ? '<span class="dsh-tag is-warn" title="An exact agent was chosen, so automatic routing was skipped">📌 Pinned</span>'
        : '<span class="dsh-tag">Legacy routing</span>');
    if (route?.explored) badges.push('<span class="dsh-tag is-business" title="About 1 in 20 tasks lets a less-proven agent go first, so Cowork keeps learning. Never used for reviews or the hardest tasks.">🧪 Trial</span>');
    if (route?.belowBar) badges.push('<span class="dsh-tag is-warn" title="No agent met the quality bar for this kind of work">⚠ Below bar</span>');
    if (legacyPin) badges.push('<span class="dsh-tag" title="Your exact-agent pick was kept as a preference">📌→ preference</span>');

    const meta = [];
    if (req?.role) meta.push(`Role: <b>${escH(roleLabel(req.role))}</b>`);
    if (req?.budget) meta.push(`Budget: ${escH(req.budget)}`);
    if (req?.source) meta.push(`Picked by: ${escH(SOURCE_LABELS[req.source] || req.source)}`);
    const local = (req?.constraints || []).some(k => k.kind === 'location' && k.value === 'local');
    if (local) meta.push('Must run on this machine');
    if (req?.affinity?.preferFamily) meta.push(`Prefers ${escH(req.affinity.preferFamily)}`);
    if (route?.registryVersion) meta.push(`<span style="color:var(--dsw-label-caption)">registry ${escH(route.registryVersion)}</span>`);

    const notes = [];
    if (honoredPin) notes.push(`Pinned to <b>${escH(agentShort(honoredPin))}</b> (Auto skipped).`);
    if (legacyPin) notes.push(`You asked for <b>${escH(agentShort(legacyPin))}</b>; Cowork kept it as a preference.`);
    if (route?.explored) notes.push('This task was one of the ~5% trial runs that give a less-proven agent a chance, so the first agent is not the top scorer.');
    if (route?.belowBar) notes.push('No agent met the quality bar for this kind of work. The closest ones were used.');

    const settled = ['done', 'failed', 'cancelled'].includes(task?.status);
    const rowHTML = rows.map((r, i) => {
      const cls = r.untried ? '' : r.ok ? ' is-success' : r.final ? ' is-business' : ' is-error';
      const mark = r.untried ? '○' : r.ok ? '✓' : r.final ? '●' : '✗';
      const trial = route?.explored && i === 0 && planned[0] === r.agent ? ' 🧪' : '';
      return `<div class="routing-rung${r.untried ? ' is-untried' : ''}" style="display:flex;align-items:center;gap:8px;font-size:12.5px${r.untried ? ';opacity:.55' : ''}">
          <span style="width:14px;text-align:right;color:var(--dsw-label-caption);font-variant-numeric:tabular-nums">${i + 1}</span>
          <span class="dsh-tag${cls}" title="${escH(r.agent)}">${mark} ${escH(agentShort(r.agent))}${trial}</span>
          ${r.untried ? `<span style="color:var(--dsw-label-caption)">${settled ? 'not needed' : 'next if needed'}</span>` : r.reason ? `<span style="color:var(--dsw-label-tertiary)">${escH(r.reason)}</span>` : ''}
        </div>`;
    }).join('');

    const reasons = Array.isArray(route?.reasons) ? route.reasons : [];
    const quiet = !route?.explored && !route?.belowBar && !failover && !legacyPin;
    const head = route ? `Auto → ${escH(agentShort(rows.find(r => !r.untried)?.agent || planned[0] || ''))}${req?.role ? ` · ${escH(roleLabel(req.role))}` : ''}` : '';
    return `<div class="dsh-section routing-section" data-routing-section>
      <div class="dsh-section-label">Routing <span style="margin-left:auto;display:inline-flex;gap:4px">${badges.join('')}</span></div>
      <details class="routing-details"${quiet ? '' : ' open'}>
        <summary style="cursor:pointer;font-size:12.5px;color:var(--dsw-label-secondary)">${head || (honoredPin ? `Pinned → ${escH(agentShort(honoredPin))}` : 'Agents tried')}</summary>
        ${meta.length ? `<div class="routing-meta" style="font-size:12px;color:var(--dsw-label-tertiary);margin:6px 0">${meta.join(' · ')}</div>` : ''}
        ${notes.map(n => `<div class="routing-note" style="font-size:12.5px;margin:4px 0">${n}</div>`).join('')}
        ${rows.length ? `<div style="display:flex;flex-direction:column;gap:5px;margin-top:6px">${rowHTML}</div>` : ''}
        ${reasons.length ? `<details class="routing-reasons" style="margin-top:6px"><summary style="cursor:pointer;font-size:12px;color:var(--dsw-label-tertiary)">Show scores</summary>
          <ul style="margin:4px 0 0;padding-left:18px;font-size:12px;font-family:var(--dsw-font-mono,monospace)">${reasons.map(r => `<li>${escH(r)}</li>`).join('')}</ul></details>` : ''}
      </details>
    </div>`;
  }

  // ── R3: phase-out cue for exact-agent picks ───────────────────────────────
  function deprecationBannerHTML(st) {
    if (!st || st.mode !== 'on') return '';
    if (st.pinPolicy === 'convert') {
      const when = st.sunset ? new Date(st.sunset).toLocaleDateString() : 'soon';
      return `<div class="dsh-callout is-warn routing-pin-banner" style="font-size:12.5px">Picking an exact agent stops working on <b>${escH(when)}</b>. Cowork keeps your choice as a preference until then.</div>`;
    }
    return '';
  }

  window.addEventListener('cowork:pin-deprecated', (e) => {
    const sunset = e.detail?.sunset ? new Date(e.detail.sunset).toLocaleDateString() : '';
    try { window.app?.toast?.('exact agent is being phased out', `Cowork kept your agent pick as a preference${sunset ? `; exact picks stop working on ${sunset}` : ''}.`); } catch { /* ignore */ }
  });

  /** Mirror of server validateAutoRoute (src/api/orchestration.ts) for instant feedback. */
  function validateAutoRoute(ar) {
    if (ar === undefined || ar === null) return [];
    if (typeof ar !== 'object' || Array.isArray(ar)) return ['Routing settings must be an object'];
    const e = [];
    if (ar.mode !== undefined && !['off', 'shadow', 'on'].includes(ar.mode)) e.push(`Automatic routing must be off, shadow or on (got ${JSON.stringify(ar.mode)})`);
    if (ar.legacyPins !== undefined && !['honor', 'convert', 'reject'].includes(ar.legacyPins)) e.push(`Exact-agent picks must be honor, convert or reject (got ${JSON.stringify(ar.legacyPins)})`);
    if (ar.p2ShippedAt !== undefined && ar.p2ShippedAt !== null && ar.p2ShippedAt !== '' && !(typeof ar.p2ShippedAt === 'string' && Number.isFinite(Date.parse(ar.p2ShippedAt)))) e.push('Phase-out start must be a date');
    if (ar.deprecationDays !== undefined && !(Number.isInteger(ar.deprecationDays) && ar.deprecationDays >= 0 && ar.deprecationDays <= 365)) e.push('Days until block must be a whole number 0-365');
    if (ar.explorePct !== undefined && !(typeof ar.explorePct === 'number' && ar.explorePct >= 0 && ar.explorePct <= 5)) e.push('Trial share must be 0-5%');
    if (ar.personaScope !== undefined && !['all', 'roster-models'].includes(ar.personaScope)) e.push('Personas must be all or roster-models');
    return e;
  }

  window.CoworkRouting = { status, cachedStatus, sectionHTML, deprecationBannerHTML, validateAutoRoute, roleLabel, agentShort, ROLE_LABELS, FAMILIES, escH };
})();
