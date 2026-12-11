import type { PersonaCard } from '../types.js';

/**
 * Deterministic goal/intent-aware persona picker — the orchestrator's fallback
 * when the LLM router is unavailable, silent, or names no valid division/slug.
 *
 * Separates a task brief into:
 *   - primary goal / deliverable intent (title, explicit goal/continuation
 *     instructions, action-deliverable clause) — weighted 1.45×
 *   - supporting body text (non-boilerplate description) — weighted 1.0×
 *   - secondary / incidental context (product-subject modifiers after
 *     "for our / about our / announcing", Background/Notes/Acceptance sections) —
 *     weighted 0.45×
 * while stripping boilerplate sections (# How to verify, # Attached input files,
 * # Timebox, # Context, # Cowork Operating Rules), fenced code blocks, raw file
 * paths/URLs, and negated/out-of-scope ("do not ...") clauses.
 *
 * Scores every installed persona by IDF-weighted token overlap + strong-token
 * coverage (preventing narrow specialists like "Blockchain Security Auditor" or
 * "Healthcare Customer Service" from hijacking unrelated briefs), and returns
 * the best one only when it clears MIN_SCORE with primary/body evidence.
 */

const RAW_STOP = (
  'a an and are as at be by for from has have in into is it its of on or that the this to was were will with ' +
  'you your we our i me my task tasks please make made making build built building use using used need want should can could would do does done get ' +
  'new add added adding create created creating update updated updating fix fixed fixing fixes all any each more most some such than then them they their there these those via per ' +
  'not no yes also just like only very over under about after before when where which who why how what ' +
  'work works working worked help helping run running say hello world thing things stuff good best better high great ' +
  'ensure ensuring focus focused focusing driven based modern comprehensive effective quality professional senior lead ' +
  'expert specialist specializing specialized agent agents engineer engineering developer development manager management strategist analyst'
).split(/\s+/);

const STOP = new Set(RAW_STOP);

/** Tiny consistent English stemmer: preserves -ss/-us/-is endings, keeps silent-e
 *  singular/plural pairs aligned ("databases" == "database"), and aligns common
 *  derivational forms ("optimize"/"optimizer"/"optimization", "deploy"/"deployment"). */
function stem(t: string): string {
  if (t.length <= 3 || /[^a-z]/.test(t)) return t;
  let w = t;
  // 1. Plural normalization (preserve -ss, -us, -is such as business, access, express, postgres, analysis).
  if (w.length > 4 && w.endsWith('ies')) {
    w = w.slice(0, -3) + 'y';
  } else if (w.length > 5 && /(?:ss|x|z|ch|sh)es$/.test(w)) {
    w = w.slice(0, -2);
  } else if (w.length > 3 && w.endsWith('s') && !/(?:ss|us|is)$/.test(w)) {
    w = w.slice(0, -1);
  }
  // 2. Derivational suffixes (only when stem stays >= 4 chars).
  if (w.length > 5) {
    if (w.endsWith('ization') || w.endsWith('isation')) {
      if (w.length - 5 >= 4) w = w.slice(0, -5); // optimization -> optimiz
    } else {
      for (const suf of ['ation', 'ator', 'ating', 'ate', 'ement', 'ment', 'ity', 'ing', 'er', 'or', 'ed']) {
        if (w.endsWith(suf) && w.length - suf.length >= 4) {
          w = w.slice(0, -suf.length);
          // Collapse doubled final consonant after -ing/-ed/-er (e.g. debugging -> debug, planning -> plan).
          if ((suf === 'ing' || suf === 'ed' || suf === 'er') && w.length >= 4 && w[w.length - 1] === w[w.length - 2] && !/[lsz]$/.test(w)) {
            w = w.slice(0, -1);
          }
          break;
        }
      }
    }
  }
  // 3. Trailing silent 'e' on longer words so "optimize"/"optimizing" and "database"/"databases" align.
  if (w.length >= 6 && w.endsWith('e') && !/(?:ee|ie|ye)$/.test(w)) {
    w = w.slice(0, -1);
  }
  return w;
}

const STOP_STEMS = new Set(RAW_STOP.map(stem));

/** Generic role-title suffixes that describe a persona's seniority/archetype rather
 *  than an action-defining intent or narrow domain qualifier. Action-defining nouns
 *  like "tester", "reviewer", "writer", "designer", and "translator" are intentionally
 *  NOT exempted here so e.g. "API Tester" does not hijack a non-testing REST API
 *  bug-fix task with full domain coverage. */
const ROLE_SUFFIX_STEMS = new Set(
  (
    'architect automator maintainer optimizer responder auditor builder creator ' +
    'consultant coordinator operator advisor coach mentor steward guardian synthesist ' +
    'researcher benchmarker collector checker analyzer generator injector navigator curator scripter'
  ).split(/\s+/).map(stem)
);

/** Extract normalized tokens from ASCII + CJK text, splitting hyphenated/dotted compounds
 *  so "front-end" matches "frontend", "server-side" matches "server", and "node.js" matches "node". */
export function tokens(text: string): string[] {
  const s = String(text || '').toLowerCase();
  const out: string[] = [];
  const pushAscii = (raw: string) => {
    const clean = raw.replace(/\.+$/, '');
    if (clean.length <= 1 || STOP.has(clean)) return;
    const st = stem(clean);
    if (st.length <= 1 || STOP.has(st) || STOP_STEMS.has(st)) return;
    out.push(st);
  };

  const ascii = s.match(/[a-z0-9][a-z0-9+#.-]*[a-z0-9+#]|[a-z0-9]/g) || [];
  for (const raw of ascii) {
    pushAscii(raw);
    if (raw.includes('-') || raw.includes('.')) {
      const parts = raw.split(/[-.]+/).filter(Boolean);
      for (const p of parts) pushAscii(p);
      // Emit joined form for 2-part hyphenated compounds (front-end -> frontend, real-time -> realtime).
      if (raw.includes('-') && !raw.includes('.') && parts.length === 2) {
        pushAscii(parts.join(''));
      }
    }
  }

  // CJK character bigrams so Chinese/Japanese/Korean personas (e.g. 小红书, 小程序, 快手) match CJK briefs.
  const cjkRuns = s.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]{2,}/g) || [];
  for (const run of cjkRuns) {
    for (let i = 0; i < run.length - 1; i++) {
      out.push(run.slice(i, i + 2));
    }
  }
  return out;
}

export interface PromptIntent {
  /** Primary goal / deliverable intent (title, explicit goal/continuation sections). */
  primaryText: string;
  /** Supporting non-boilerplate description text. */
  bodyText: string;
  /** Secondary / incidental context (product-subject modifiers, Background/Notes/Acceptance sections). */
  secondaryText: string;
  /** Cleaned concise text suitable for LLM routing prompts (primary first, boilerplate stripped). */
  cleanedText: string;
}

const BOILERPLATE_HEADING = /^(?:cowork\s+operating\s+rules|how\s+to\s+verify|verification|attached\s+input\s+files|input\s+files|timebox|context|prior\s+progress|progress|evidence|status|output\s+location|where\s+output\s+goes)\b/i;
const GOAL_HEADING = /^(?:additional\s+instructions(?:\s+for\s+this\s+continuation)?|goal|goals|objective|objectives|primary\s+goal|intent|request|task|deliverable|deliverables)\b/i;
const SECONDARY_HEADING = /^(?:background|notes|references|examples|acceptance\s+criteria|constraints|appendix|history|previous\s+run)\b/i;
const CONTINUATION_BOILERPLATE_LINE = /^(?:this\s+task\s+continues\s+a\s+previous\s+run|its\s+result\s+and\s+every\s+output\s+file\s+it\s+produced\s+are\s+attached|the\s+requester\s+attached\s+these\s+files|the\s+task\s+is\s+done\s+only\s+when\s+every\s+item\s+below\s+holds)/i;
const SUBJECT_MODIFIER_RE = /\b(?:(?:for|about|covering|highlighting)(?:\s+(?:our|the|a|an|my|this))?|announcing(?:\s+(?:our|the|a|an|my|this))?)\b/i;
const NEGATED_CLAUSE_RE = /(?:^|[.;!\n])\s*(?:do\s+not|don['’]t|never|avoid|skip|out\s+of\s+scope\s*:?|not\s+(?:a|an|the|about|for|implementing|writing|building|modifying))\b[^.;!\n]*/gi;
const INLINE_NEGATION_RE = /\b(?:instead\s+of|rather\s+than|excluding|without\s+(?:touching|changing|modifying|implementing|using))\b[^.;!\n]*/gi;

function stripNoise(s: string): string {
  return s
    // Strip fenced code blocks (code snippets, JSON, logs, verification commands).
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/~~~[\s\S]*?~~~/g, ' ')
    // Strip URLs and absolute/Windows file paths so filenames don't inject false domains.
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/(?:^|[\s(`'"])(?:\/[a-z0-9._-]+){2,}(?=$|[\s)`'",:;])/gi, ' ')
    .replace(/(?:^|[\s(`'"])[a-z]:\\[^\s)`'"]+/gi, ' ');
}

function stripNegations(s: string): string {
  return s
    .replace(NEGATED_CLAUSE_RE, ' ')
    .replace(INLINE_NEGATION_RE, ' ');
}

/**
 * Decompose a raw task prompt into primary goal/intent, supporting body, and
 * secondary/incidental context while stripping Cowork boilerplate, code fences,
 * file paths, and negated ("do not ...") clauses.
 */
export function extractPromptIntent(raw: string): PromptIntent {
  const withoutFences = stripNoise(String(raw || ''));
  const lines = withoutFences.split(/\r?\n/);

  const primaryParts: string[] = [];
  const bodyParts: string[] = [];
  const secondaryParts: string[] = [];

  const pushTitleOrGoal = (rawGoal: string) => {
    const cleanGoal = stripNegations(rawGoal).trim();
    if (!cleanGoal) return;
    const modMatch = SUBJECT_MODIFIER_RE.exec(cleanGoal);
    if (modMatch && modMatch.index > 0) {
      const left = cleanGoal.slice(0, modMatch.index).trim();
      const right = cleanGoal.slice(modMatch.index).trim();
      // Only split when the left-hand side names a real deliverable/action (>= 2 meaningful tokens).
      if (tokens(left).length >= 2 && right) {
        primaryParts.push(left);
        secondaryParts.push(right);
        return;
      }
    }
    primaryParts.push(cleanGoal);
  };

  // 1. First non-empty non-rule line is the task title (primary goal).
  let startIdx = 0;
  while (startIdx < lines.length && (!lines[startIdx].trim() || /^-{3,}$/.test(lines[startIdx].trim()))) {
    startIdx++;
  }
  if (startIdx < lines.length) {
    let titleLine = lines[startIdx].trim();
    if (!/^#{1,6}\s+/.test(titleLine) || !BOILERPLATE_HEADING.test(titleLine.replace(/^#{1,6}\s+/, ''))) {
      titleLine = titleLine
        .replace(/^#{1,6}\s+/, '')
        .replace(/^(?:task|continue|follow[- ]?up)\s*:\s*/i, '')
        .trim();
      if (titleLine) pushTitleOrGoal(titleLine);
      startIdx++;
    }
  }

  // 2. Partition remaining lines by markdown headings and inline labels.
  let mode: 'body' | 'primary' | 'secondary' | 'drop' = 'body';
  for (let i = startIdx; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed || /^-{3,}$/.test(trimmed)) continue;

    const headingMatch = trimmed.match(/^#{1,6}\s+(.+)$/);
    if (headingMatch) {
      const h = headingMatch[1].trim();
      if (BOILERPLATE_HEADING.test(h)) { mode = 'drop'; continue; }
      if (GOAL_HEADING.test(h)) {
        mode = 'primary';
        // Preserve inline payload on goal headings such as "# Task: Design a dark-mode dashboard UI".
        const colonIdx = h.indexOf(':');
        if (colonIdx !== -1) {
          const payload = h.slice(colonIdx + 1).replace(/^(?:continue|follow[- ]?up)\s*:\s*/i, '').trim();
          if (payload) pushTitleOrGoal(payload);
        }
        continue;
      }
      if (SECONDARY_HEADING.test(h)) { mode = 'secondary'; continue; }
      mode = 'body';
      bodyParts.push(stripNegations(h));
      continue;
    }

    if (mode === 'drop') continue;
    if (CONTINUATION_BOILERPLATE_LINE.test(trimmed)) continue;

    // Inline "Background: ..." / "Context: ..." lines are secondary context.
    if (/^(?:background|context|note|notes|example|examples)\s*:/i.test(trimmed)) {
      const clean = stripNegations(trimmed.replace(/^(?:background|context|note|notes|example|examples)\s*:\s*/i, '')).trim();
      if (clean) secondaryParts.push(clean);
      continue;
    }
    // Inline "Goal: ..." / "Objective: ..." / "Intent: ..." lines are primary intent.
    if (/^(?:goal|objective|intent|deliverable|primary\s+goal)\s*:/i.test(trimmed)) {
      const clean = stripNegations(trimmed.replace(/^(?:goal|objective|intent|deliverable|primary\s+goal)\s*:\s*/i, '')).trim();
      if (clean) primaryParts.push(clean);
      continue;
    }

    const clean = stripNegations(trimmed).trim();
    if (!clean) continue;
    if (mode === 'primary') primaryParts.push(clean);
    else if (mode === 'secondary') secondaryParts.push(clean);
    else bodyParts.push(clean);
  }

  const primaryText = primaryParts.join('\n').trim();
  const bodyText = bodyParts.join('\n').trim();
  const secondaryText = secondaryParts.join('\n').trim();
  const cleanedText = [primaryText, bodyText, secondaryText].filter(Boolean).join('\n');
  return { primaryText, bodyText, secondaryText, cleanedText };
}

/** High-precision technical shorthands and bilingual domain synonyms expanded on briefs only. */
const TOKEN_ALIASES: Record<string, string[]> = {
  k8s: ['kubernetes', 'devops', 'infrastructure'],
  kubernet: ['devops', 'infrastructure'],
  kubernetes: ['devops', 'infrastructure'],
  docker: ['devops', 'infrastructure'],
  terraform: ['devops', 'infrastructure'],
  helm: ['devops', 'infrastructure'],
  ansible: ['devops', 'infrastructure'],
  cicd: ['ci', 'cd', 'devops'],
  tailwind: ['frontend', 'css', 'ui'],
  nextjs: ['frontend', 'react'],
  'next.js': ['frontend', 'react'],
  svelte: ['frontend', 'ui'],
  react: ['frontend'],
  vue: ['frontend'],
  angular: ['frontend'],
  express: ['backend', 'api'],
  fastify: ['backend', 'api'],
  nestjs: ['backend', 'api'],
  rest: ['api', 'backend'],
  graphql: ['api', 'backend'],
  grpc: ['api', 'backend'],
  postgres: ['postgresql', 'database'],
  postgresql: ['database', 'sql'],
  pg: ['postgresql', 'database'],
  mysql: ['database', 'sql'],
  sqlite: ['database', 'sql'],
  mongodb: ['database'],
  e2e: ['end-to-end', 'automation', 'testing'],
  playwright: ['automation', 'testing'],
  cypress: ['automation', 'testing'],
  vitest: ['testing', 'automation'],
  jest: ['testing', 'automation'],
  pytest: ['testing', 'automation'],
  a11y: ['accessibility', 'wcag'],
  nginx: ['infrastructure', 'server', 'reliability'],
  systemd: ['infrastructure', 'server', 'reliability'],
  linux: ['infrastructure', 'server'],
  oauth2: ['oauth', 'identity', 'access'],
  oidc: ['identity', 'access'],
  saml: ['identity', 'access'],
  sso: ['identity', 'access'],
  rbac: ['identity', 'access'],
  pr: ['pull', 'request', 'code', 'review'],
  perf: ['performance', 'optimization'],
  infra: ['infrastructure'],
  auth: ['authentication', 'identity'],
  blog: ['content', 'seo'],
  docs: ['documentation', 'technical', 'writer'],
  documentation: ['technical', 'writer'],
  readme: ['documentation', 'technical', 'writer'],
};

const CJK_ALIASES: Array<[RegExp, string[]]> = [
  [/後端|后端/, ['backend', 'server']],
  [/前端/, ['frontend', 'ui']],
  [/資料庫|数据库/, ['database', 'sql']],
  [/索引|查詢|查询/, ['index', 'query', 'database']],
  [/效能|性能/, ['performance', 'optimization']],
  [/安全|資安|漏洞/, ['security']],
  [/測試|测试/, ['testing', 'qa']],
  [/部落格|博客/, ['blog', 'content', 'seo']],
  [/文章|文案|撰寫|撰写/, ['content', 'copy']],
  [/內容|内容/, ['content', 'editorial']],
  [/排程|時程|时程|行事曆|日历/, ['calendar', 'editorial']],
  [/社群|社交/, ['social', 'community', 'campaign']],
  [/部署|運維|运维/, ['devops', 'deployment', 'infrastructure']],
  [/設計|设计|介面|界面/, ['design', 'ui']],
  [/行銷|营销|推廣|推广/, ['marketing', 'campaign', 'growth']],
  [/產品|产品/, ['product']],
  [/財務|财务|預算|预算/, ['finance', 'financial']],
  [/法務|合規|合规/, ['legal', 'compliance']],
  [/會議|会议|紀要|纪要/, ['meeting', 'notes']],
];

function expandBriefAliases(rawText: string, directTokens: Set<string>): Set<string> {
  const expanded = new Set<string>();
  const addWords = (words: string[]) => {
    for (const w of words) {
      for (const t of tokens(w)) {
        if (!directTokens.has(t)) expanded.add(t);
      }
    }
  };
  for (const t of directTokens) {
    const mapped = TOKEN_ALIASES[t];
    if (mapped) addWords(mapped);
  }
  // Check raw ASCII words too (before stemming) for exact alias keys like "k8s", "pr", "pg", "rest".
  for (const m of rawText.toLowerCase().match(/[a-z0-9][a-z0-9+#.-]*[a-z0-9+#]|[a-z0-9]/g) || []) {
    const mapped = TOKEN_ALIASES[m];
    if (mapped) addWords(mapped);
  }
  for (const [re, words] of CJK_ALIASES) {
    if (re.test(rawText)) addWords(words);
  }
  return expanded;
}

/** Strip leading "<division>-" prefix from slug so division prefixes don't inflate
 *  every persona in a division with a +3 strong-token bonus. */
function slugRolePart(p: PersonaCard): string {
  const slug = String(p.slug || '').toLowerCase();
  const div = String(p.division || '').toLowerCase();
  if (div && slug.startsWith(`${div}-`) && slug.length > div.length + 1) {
    return slug.slice(div.length + 1);
  }
  return slug;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasWordBoundaryPhrase(text: string, phrase: string): boolean {
  if (!phrase || !phrase.includes(' ')) return false;
  const re = new RegExp(`(?<![a-z0-9])${escapeRegExp(phrase)}(?![a-z0-9])`, 'i');
  return re.test(text);
}

interface PersonaIndex {
  strong: Set<string>;
  weak: Set<string>;
  phrase: string;
}

function indexPersona(p: PersonaCard): PersonaIndex {
  const strong = new Set([...tokens(p.name), ...tokens(slugRolePart(p).replace(/-/g, ' '))]);
  const weak = new Set<string>();
  for (const t of [...tokens(p.description || ''), ...tokens(p.vibe || '')]) {
    if (!strong.has(t)) weak.add(t);
  }
  return { strong, weak, phrase: String(p.name || '').toLowerCase().trim() };
}

function buildIdf(indexed: PersonaIndex[]): Map<string, number> | undefined {
  const n = indexed.length;
  if (n < 10) return undefined;
  const df = new Map<string, number>();
  for (const idx of indexed) {
    const seen = new Set<string>([...idx.strong, ...idx.weak]);
    for (const t of seen) df.set(t, (df.get(t) || 0) + 1);
  }
  const denom = Math.log((n + 1) / 15);
  const idf = new Map<string, number>();
  for (const [t, count] of df.entries()) {
    const raw = Math.log((n + 1) / (count + 1)) / denom;
    idf.set(t, Math.max(0.5, Math.min(2.2, raw)));
  }
  return idf;
}

interface DetailedScore {
  score: number;
  strongScore: number;
  strongHits: number;
  strongTotal: number;
  strongCoverage: number;
  qualTotal: number;
  unmatchedNicheQuals: number;
  directHits: number;
  coreHits: number;
  matchedCount: number;
  phraseMatched: boolean;
  weakSize: number;
}

function scoreDetailed(
  briefTokens: Set<string>,
  briefText: string,
  idx: PersonaIndex,
  opts?: {
    idf?: Map<string, number>;
    primaryTokens?: Set<string>;
    bodyTokens?: Set<string>;
    secondaryTokens?: Set<string>;
    aliasTokens?: Set<string>;
    secondaryAliasTokens?: Set<string>;
    coreText?: string;
  }
): DetailedScore {
  const idf = opts?.idf;
  const primaryTokens = opts?.primaryTokens;
  const bodyTokens = opts?.bodyTokens;
  const secondaryTokens = opts?.secondaryTokens;
  const aliasTokens = opts?.aliasTokens;
  const secondaryAliasTokens = opts?.secondaryAliasTokens;
  const weightOf = (t: string): number => idf?.get(t) ?? 1;
  // Mild length normalization prevents 1000-char vibes from soaking up accidental matches.
  const weakScale = idx.weak.size > 35 ? Math.sqrt(35 / idx.weak.size) : 1;

  let strongScore = 0;
  let weakScore = 0;
  let strongHits = 0;
  let qualIdfTotal = 0;
  let qualIdfMatched = 0;
  let unmatchedNicheQuals = 0;
  let qualTotal = 0;
  let qualHits = 0;
  let directHits = 0;
  let coreHits = 0;
  let matchedCount = 0;

  const hasTiered = !!(primaryTokens || bodyTokens || secondaryTokens);

  for (const t of idx.strong) {
    const w = weightOf(t);
    const isQual = !ROLE_SUFFIX_STEMS.has(t);
    if (isQual) { qualTotal++; qualIdfTotal += w; }
    let matchedRatio = 0;
    if (hasTiered) {
      if (primaryTokens?.has(t)) {
        strongScore += 3 * w * 1.45;
        strongHits++;
        matchedRatio = 1;
        directHits++;
        coreHits++;
        matchedCount++;
      } else if (bodyTokens?.has(t)) {
        strongScore += 3 * w;
        strongHits++;
        matchedRatio = 1;
        directHits++;
        coreHits++;
        matchedCount++;
      } else if (aliasTokens?.has(t)) {
        strongScore += 3 * 0.7 * w;
        strongHits++;
        matchedRatio = 0.85;
        coreHits++;
        matchedCount++;
      } else if (secondaryTokens?.has(t)) {
        strongScore += 3 * 0.45 * w;
        strongHits++;
        matchedRatio = 0.45;
        directHits++;
        matchedCount++;
      } else if (secondaryAliasTokens?.has(t)) {
        strongScore += 3 * 0.3 * w;
        strongHits++;
        matchedRatio = 0.3;
        matchedCount++;
      }
    } else if (briefTokens.has(t)) {
      strongScore += 3 * w;
      strongHits++;
      matchedRatio = 1;
      directHits++;
      coreHits++;
      matchedCount++;
    } else if (aliasTokens?.has(t)) {
      strongScore += 3 * 0.7 * w;
      strongHits++;
      matchedRatio = 0.85;
      coreHits++;
      matchedCount++;
    }
    if (isQual) {
      if (matchedRatio > 0) {
        qualHits++;
        qualIdfMatched += w * matchedRatio;
      } else if (idf && w >= 1.5) {
        unmatchedNicheQuals++;
      }
    }
  }

  for (const t of idx.weak) {
    const w = weightOf(t);
    if (hasTiered) {
      if (primaryTokens?.has(t)) {
        weakScore += 1 * w * 1.45 * weakScale;
        directHits++;
        coreHits++;
        matchedCount++;
      } else if (bodyTokens?.has(t)) {
        weakScore += 1 * w * weakScale;
        directHits++;
        coreHits++;
        matchedCount++;
      } else if (aliasTokens?.has(t)) {
        weakScore += 1 * 0.65 * w * weakScale;
        coreHits++;
        matchedCount++;
      } else if (secondaryTokens?.has(t)) {
        weakScore += 1 * 0.45 * w * weakScale;
        directHits++;
        matchedCount++;
      } else if (secondaryAliasTokens?.has(t)) {
        weakScore += 1 * 0.3 * w * weakScale;
        matchedCount++;
      }
    } else if (briefTokens.has(t)) {
      weakScore += 1 * w * weakScale;
      directHits++;
      coreHits++;
      matchedCount++;
    } else if (aliasTokens?.has(t)) {
      weakScore += 1 * 0.65 * w * weakScale;
      coreHits++;
      matchedCount++;
    }
  }

  const phraseText = opts?.coreText ?? briefText;
  const phraseMatched = hasWordBoundaryPhrase(phraseText, idx.phrase);
  const strongCoverage = qualIdfTotal > 0 ? Math.min(1, qualIdfMatched / qualIdfTotal) : 1;

  // Narrow-specialist domain-qualifier coverage guard: when a specialist's defining
  // domain qualifiers (e.g. "blockchain" in "Blockchain Security Auditor", "healthcare"
  // in "Healthcare Customer Service", "document" in "Legal Document Review") are absent
  // from the prompt, scale down its score so it doesn't hijack broader/unrelated tasks.
  // Generic role suffixes ("architect", "automator", "maintainer") are excluded from
  // this penalty so "Backend Architect" or "Infrastructure Maintainer" still match cleanly.
  let coverageFactor = 1;
  if (hasTiered && !phraseMatched) {
    if (qualTotal >= 2 && strongHits > 0 && strongCoverage < 0.99) {
      coverageFactor = 0.45 + 0.55 * strongCoverage;
      if (unmatchedNicheQuals > 0) coverageFactor *= 0.65;
    } else if (idx.strong.size >= 1 && strongHits === 0) {
      coverageFactor = 0.8;
    }
  }

  const score = (strongScore + weakScore) * coverageFactor + (phraseMatched ? 6 : 0);
  return {
    score,
    strongScore: strongScore * coverageFactor,
    strongHits,
    strongTotal: idx.strong.size,
    strongCoverage,
    qualTotal,
    unmatchedNicheQuals,
    directHits,
    coreHits,
    matchedCount,
    phraseMatched,
    weakSize: idx.weak.size,
  };
}

export const MIN_SCORE = 4;

export interface PersonaMatch { slug: string; division?: string; name: string; score: number }

export function scorePersona(briefTokens: Set<string>, briefText: string, p: PersonaCard): number {
  return scoreDetailed(briefTokens, briefText, indexPersona(p)).score;
}

export function matchPersona(brief: string, personas: PersonaCard[], minScore = MIN_SCORE): PersonaMatch | null {
  if (!personas?.length) return null;
  const raw = String(brief || '');
  const intent = extractPromptIntent(raw);

  const primaryTokens = new Set(tokens(intent.primaryText));
  const bodyTokens = new Set(tokens(intent.bodyText));
  const secondaryTokens = new Set(tokens(intent.secondaryText));
  const coreTokens = new Set<string>([...primaryTokens, ...bodyTokens]);
  const allDirect = new Set<string>([...coreTokens, ...secondaryTokens]);

  const coreRaw = [intent.primaryText, intent.bodyText].filter(Boolean).join('\n');
  const aliasTokens = expandBriefAliases(coreRaw, coreTokens);
  const secondaryAliasTokens = expandBriefAliases(intent.secondaryText, allDirect);
  if (!coreTokens.size && !aliasTokens.size) return null;

  const coreTextLower = coreRaw.toLowerCase();
  const fullTextLower = intent.cleanedText.toLowerCase();

  const indexed = personas.map(indexPersona);
  const idf = buildIdf(indexed);

  let best: { match: PersonaMatch; detail: DetailedScore } | null = null;
  for (let i = 0; i < personas.length; i++) {
    const p = personas[i];
    const detail = scoreDetailed(allDirect, fullTextLower, indexed[i], {
      idf,
      primaryTokens,
      bodyTokens,
      secondaryTokens,
      aliasTokens,
      secondaryAliasTokens,
      coreText: coreTextLower,
    });
    if (detail.score <= 0) continue;

    // Goal-alignment evidence guard:
    // 1. Must have at least one match in the primary/body goal (never match solely on
    //    incidental background/subject-matter text).
    // 2. Must have >=2 matched tokens, an exact phrase match in primary/body, OR a
    //    single direct strong hit covering the persona's full role title (e.g. "SEO").
    // 3. When zero strong role-title tokens match, require >=3 core hits so accidental
    //    weak-word overlap on a vague brief falls back to generalist.
    // 4. For narrow multi-token specialist titles:
    //    - If strongTotal >= 3, reject if only 1 strong token matched with <0.62 coverage
    //      and no phrase match (e.g. "legal" alone in "Coordinate Q3 launch across engineering,
    //      marketing, and legal").
    //    - If qualTotal >= 2 and only 1 strong token matched while a rare/niche domain
    //      qualifier (IDF >= 1.5) is missing with <0.55 coverage (e.g. "note" alone matching
    //      "Meeting Notes Specialist" when "meeting" is absent), reject as a homonym mismatch.
    const hasCoreAnchor = detail.phraseMatched || detail.coreHits >= 1;
    const hasEvidence = detail.phraseMatched
      || (detail.strongHits > 0 && detail.matchedCount >= 2)
      || (detail.strongHits === 0 && detail.coreHits >= 3)
      || (detail.directHits >= 1 && detail.strongTotal > 0 && detail.strongHits === detail.strongTotal && detail.strongScore >= minScore);
    const tooNarrowMismatch = !detail.phraseMatched && (
      (detail.strongTotal >= 3 && detail.strongHits <= 1 && detail.strongCoverage < 0.62)
      || (detail.qualTotal >= 2 && detail.strongHits <= 1 && detail.unmatchedNicheQuals >= 1 && detail.strongCoverage < 0.55 && detail.directHits <= 2)
    );
    if (!hasCoreAnchor || !hasEvidence || tooNarrowMismatch) continue;

    const better = !best
      || detail.score > best.detail.score + 1e-6
      || (Math.abs(detail.score - best.detail.score) <= 1e-6 && (
        detail.strongCoverage > best.detail.strongCoverage + 1e-6
        || (Math.abs(detail.strongCoverage - best.detail.strongCoverage) <= 1e-6 && (
          detail.strongScore > best.detail.strongScore + 1e-6
          || (Math.abs(detail.strongScore - best.detail.strongScore) <= 1e-6 && (
            detail.directHits > best.detail.directHits
            || (detail.directHits === best.detail.directHits && detail.weakSize < best.detail.weakSize)
          ))
        ))
      ));
    if (better) {
      best = {
        match: { slug: p.slug, division: p.division, name: p.name, score: Math.round(detail.score * 100) / 100 },
        detail,
      };
    }
  }
  return best && best.detail.score >= minScore ? best.match : null;
}
