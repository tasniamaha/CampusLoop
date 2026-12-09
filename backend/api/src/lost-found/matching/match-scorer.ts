// Lost-and-found match scoring (project.md §7). Pure functions with no database access, so the
// service and the evaluation in test/matching/ measure the same code. Nothing here may come from
// test/matching/ (src-independence.spec.ts enforces it).
//
// Each candidate gets points per signal, out of these weights (total 100):
//   text 35        TF-IDF cosine of title + description, IDF smoothed as ln((N+1)/(df+1)) + 1 over
//                  the request's documents (the query plus every candidate)
//   category 25    exact match on the fixed list (LOST_FOUND_CATEGORIES): full on a match, half
//                  when either side is 'other' (unknown, like colour 'other'), 0 otherwise
//   attributes 15  colour and brand, half each: full on a match, half when either side is
//                  unknown, 0 on a conflict
//   location 15    Dice overlap of significant location words; half when either side has none.
//                  A limitation: different names for one place (LH-A, Lecture Hall A) do not
//                  match until the Campus normalisation decision adds zones
//   time 10        full when the lost and found windows overlap, then a linear decay to 0 over
//                  TIME_DECAY_DAYS after the lost window ends; 0 when found before it starts
//
// Explanations quote only public report fields (shared title and description words, colour,
// brand). They describe similarity and never claim ownership or proof.

export const MATCH_WEIGHTS = { text: 35, category: 25, attributes: 15, location: 15, time: 10 } as const;
export type MatchSignal = keyof typeof MATCH_WEIGHTS;

/** matches() returns at most this many candidates. */
export const MATCH_LIMIT = 20;
/** A found date this many days or more after the lost window ends earns no time points. */
export const TIME_DECAY_DAYS = 7;

/**
 * A DISPLAY threshold, not a filter: matches scoring at least this are flagged `strong` and shown
 * as likely matches; weaker ones are still returned (project.md §12). Chosen by the rule in
 * docs/matching-eval.md (Minimum score).
 */
export const MIN_MATCH_SCORE = 31;

export const isStrongMatch = (score: number) => score >= MIN_MATCH_SCORE;

const DAY_MS = 86_400_000;
const QUOTED_TERMS = 3;

export type MatchableReport = {
  /** 'lost' or 'found'. The time signal reads the lost window from whichever side is lost. */
  type: string;
  title: string;
  description: string;
  category: string;
  location: string;
  /** YYYY-MM-DD, the start of the window. */
  itemDate: string;
  /** YYYY-MM-DD, or null for a single day. */
  itemDateTo: string | null;
  color: string | null;
  brand: string | null;
  createdAt: Date | string;
  id: string;
};

export type MatchBreakdown = { signal: MatchSignal; weight: number; points: number; explanation: string };
/** strong: score >= MIN_MATCH_SCORE (display only; weaker matches are returned too). */
export type ScoredMatch<T> = { candidate: T; score: number; strong: boolean; reasons: string[]; breakdown: MatchBreakdown[] };

/** How the found date relates to the lost window. */
export type TimeRelation = { kind: 'before' } | { kind: 'overlap' } | { kind: 'after'; gap: number };

/**
 * Each signal's share of its weight, 0 to 1, before weighting; the time signal as its raw
 * relation, so a caller can try another decay (timeFraction). points = weight x fraction.
 */
export type SignalFractions = { text: number; category: number; attributes: number; location: number; time: TimeRelation };

/** fraction: the share of the signal's weight earned, 0 to 1. */
type SignalResult = { fraction: number; explanation: string; reason?: string };

// Function words that carry no item information. Short on purpose: IDF already discounts words
// that appear in most reports.
const TEXT_STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'has', 'have', 'i', 'in', 'is', 'it',
  'its', 'me', 'my', 'of', 'on', 'or', 'our', 'that', 'the', 'this', 'to', 'was', 'were', 'with',
]);

// Words that say where in or around a place, not which place. "a" and "b" stay: they name halls.
const LOCATION_STOPWORDS = new Set([
  'the', 'of', 'at', 'in', 'on', 'by', 'to', 'and', 'near', 'next', 'outside', 'inside', 'opposite',
  'behind', 'beside', 'front', 'room', 'floor', 'ground', 'area', 'side', 'corner',
]);

const words = (value: string) => value.toLocaleLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
const textTerms = (report: MatchableReport) =>
  words(`${report.title} ${report.description}`).filter((word) => !TEXT_STOPWORDS.has(word));
const locationTerms = (location: string) => new Set(words(location).filter((word) => !LOCATION_STOPWORDS.has(word)));
const normaliseCategory = (value: string) => value.trim().toLocaleLowerCase().replace(/\s+/g, ' ');
const normaliseBrand = (value: string | null) => (value ?? '').toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
const knownColor = (value: string | null) => {
  const color = (value ?? '').trim().toLocaleLowerCase();
  return color && color !== 'other' ? color : null;
};
const day = (date: string) => Date.parse(`${date}T00:00:00Z`) / DAY_MS;
const round2 = (value: number) => Math.round(value * 100) / 100;

/** Term frequencies with sublinear scaling, 1 + ln(count). */
function termFrequencies(terms: string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const term of terms) counts.set(term, (counts.get(term) ?? 0) + 1);
  for (const [term, count] of counts) counts.set(term, 1 + Math.log(count));
  return counts;
}

type Vector = { weights: Map<string, number>; norm: number };

function vectorise(tf: Map<string, number>, idf: (term: string) => number): Vector {
  const weights = new Map<string, number>();
  let squares = 0;
  for (const [term, value] of tf) {
    const weight = value * idf(term);
    weights.set(term, weight);
    squares += weight * weight;
  }
  return { weights, norm: Math.sqrt(squares) };
}

function textSignal(query: Vector, candidate: Vector): SignalResult {
  if (!query.norm || !candidate.norm) return { fraction: 0, explanation: 'No description words in common' };
  const shared: [string, number][] = [];
  let dot = 0;
  for (const [term, weight] of query.weights) {
    const other = candidate.weights.get(term);
    if (other === undefined) continue;
    dot += weight * other;
    shared.push([term, weight * other]);
  }
  if (!shared.length) return { fraction: 0, explanation: 'No description words in common' };
  const quoted = shared.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, QUOTED_TERMS).map(([term]) => term);
  return {
    fraction: Math.min(1, dot / (query.norm * candidate.norm)),
    explanation: `Both mention ${quoted.join(', ')}`,
    reason: 'Similar description keywords',
  };
}

function categorySignal(query: MatchableReport, candidate: MatchableReport): SignalResult {
  const [a, b] = [normaliseCategory(query.category), normaliseCategory(candidate.category)];
  if (a === 'other' || b === 'other') {
    return { fraction: 0.5, explanation: 'Category is Other on at least one report' };
  }
  return a === b
    ? { fraction: 1, explanation: 'Same category', reason: 'Same category' }
    : { fraction: 0, explanation: 'Different categories' };
}

function attributeSignal(query: MatchableReport, candidate: MatchableReport): SignalResult {
  // Colour and brand are half each: a match earns the half, an unknown side half of it.
  const half = 0.5;
  const parts: string[] = [];
  const reasons: string[] = [];
  let fraction = 0;

  const [a, b] = [knownColor(query.color), knownColor(candidate.color)];
  if (!a || !b) {
    fraction += half / 2;
    parts.push('colour missing on at least one report');
  } else if (a === b) {
    fraction += half;
    parts.push(`both ${a}`);
    reasons.push('Same colour');
  } else {
    parts.push(`different colours (${a} and ${b})`);
  }

  const [x, y] = [normaliseBrand(query.brand), normaliseBrand(candidate.brand)];
  if (!x || !y) {
    fraction += half / 2;
    parts.push('brand missing on at least one report');
  } else if (x === y) {
    fraction += half;
    parts.push(`both ${candidate.brand!.trim()}`);
    reasons.push('Same brand');
  } else {
    parts.push(`different brands (${query.brand!.trim()} and ${candidate.brand!.trim()})`);
  }

  const explanation = parts.join('; ');
  return {
    fraction,
    explanation: explanation.charAt(0).toLocaleUpperCase() + explanation.slice(1),
    ...(reasons.length ? { reason: reasons.length === 2 ? 'Same colour and brand' : reasons[0] } : {}),
  };
}

function locationSignal(query: Set<string>, candidate: Set<string>): SignalResult {
  if (!query.size || !candidate.size) {
    return { fraction: 0.5, explanation: 'Location too vague to compare' };
  }
  let shared = 0;
  for (const term of query) if (candidate.has(term)) shared++;
  if (!shared) return { fraction: 0, explanation: 'Locations have no words in common' };
  const dice = (2 * shared) / (query.size + candidate.size);
  return {
    fraction: dice,
    explanation: dice === 1 ? 'Same location wording' : 'Locations share some words',
    reason: 'Similar location',
  };
}

function timeRelation(query: MatchableReport, candidate: MatchableReport): TimeRelation {
  const [lost, found] = query.type === 'lost' ? [query, candidate] : [candidate, query];
  const lostStart = day(lost.itemDate);
  const lostEnd = day(lost.itemDateTo ?? lost.itemDate);
  const foundStart = day(found.itemDate);
  const foundEnd = day(found.itemDateTo ?? found.itemDate);
  if (foundEnd < lostStart) return { kind: 'before' };
  if (foundStart <= lostEnd) return { kind: 'overlap' };
  return { kind: 'after', gap: foundStart - lostEnd };
}

/**
 * The time signal's fraction: 0 when found before the lost window, 1 when the windows overlap,
 * then a linear decay to 0 over `decayDays` after the lost window ends.
 */
export function timeFraction(relation: TimeRelation, decayDays = TIME_DECAY_DAYS): number {
  if (relation.kind === 'before') return 0;
  if (relation.kind === 'overlap') return 1;
  return relation.gap >= decayDays ? 0 : 1 - relation.gap / decayDays;
}

function timeSignal(relation: TimeRelation): SignalResult {
  if (relation.kind === 'before') return { fraction: 0, explanation: 'Found before the item was lost' };
  if (relation.kind === 'overlap') return { fraction: 1, explanation: 'Dates overlap', reason: 'Dates overlap' };
  const { gap } = relation;
  if (gap >= TIME_DECAY_DAYS) return { fraction: 0, explanation: `Found ${gap} days after the lost date` };
  return {
    fraction: timeFraction(relation),
    explanation: `Found ${gap} ${gap === 1 ? 'day' : 'days'} after the lost date`,
    reason: `Found within ${TIME_DECAY_DAYS} days of the loss`,
  };
}

type Analysed = { signals: [MatchSignal, SignalResult][]; time: TimeRelation };

/**
 * Every signal for every candidate. Each report is tokenised once; the IDF table is built from
 * the query and all candidates of this request. Results are in candidate order.
 */
function analyse(query: MatchableReport, candidates: readonly MatchableReport[]): Analysed[] {
  const queryTf = termFrequencies(textTerms(query));
  const candidateTfs = candidates.map((candidate) => termFrequencies(textTerms(candidate)));

  const df = new Map<string, number>();
  for (const tf of [queryTf, ...candidateTfs]) for (const term of tf.keys()) df.set(term, (df.get(term) ?? 0) + 1);
  const documents = candidates.length + 1;
  const idf = (term: string) => Math.log((documents + 1) / ((df.get(term) ?? 0) + 1)) + 1;

  const queryVector = vectorise(queryTf, idf);
  const queryLocation = locationTerms(query.location);

  return candidates.map((candidate, i) => {
    const time = timeRelation(query, candidate);
    return {
      time,
      signals: [
        ['text', textSignal(queryVector, vectorise(candidateTfs[i], idf))],
        ['category', categorySignal(query, candidate)],
        ['attributes', attributeSignal(query, candidate)],
        ['location', locationSignal(queryLocation, locationTerms(candidate.location))],
        ['time', timeSignal(time)],
      ],
    };
  });
}

/**
 * Each candidate's unweighted signal fractions, in candidate order: what the evaluation needs to
 * try other weights or time decays without rescoring. Production scoring is scoreCandidates.
 */
export function signalFractions(query: MatchableReport, candidates: readonly MatchableReport[]): SignalFractions[] {
  return analyse(query, candidates).map(({ signals, time }) => {
    const fraction = (signal: MatchSignal) => signals.find(([name]) => name === signal)![1].fraction;
    return { text: fraction('text'), category: fraction('category'), attributes: fraction('attributes'), location: fraction('location'), time };
  });
}

/**
 * Scores every candidate against the query with MATCH_WEIGHTS: each signal earns
 * weight x fraction points. Returns results in candidate order.
 */
export function scoreCandidates<T extends MatchableReport>(query: MatchableReport, candidates: readonly T[]): ScoredMatch<T>[] {
  return analyse(query, candidates).map(({ signals }, i) => {
    const points = signals.map(([signal, result]) => MATCH_WEIGHTS[signal] * result.fraction);
    const total = points.reduce((sum, value) => sum + value, 0);
    const score = Math.round(total);
    return {
      candidate: candidates[i],
      score,
      strong: isStrongMatch(score),
      reasons: signals.flatMap(([, result]) => (result.reason ? [result.reason] : [])),
      breakdown: signals.map(([signal, result], j) => ({
        signal, weight: MATCH_WEIGHTS[signal], points: round2(points[j]), explanation: result.explanation,
      })),
    };
  });
}

const createdAtMs = (value: Date | string) => (value instanceof Date ? value.getTime() : Date.parse(value));

/**
 * The ranking matches() returns: candidates with a positive score, highest first, then newest
 * first, then by id so ties are stable, cut to `limit`.
 */
export function rankMatches<T extends MatchableReport>(query: MatchableReport, candidates: readonly T[], limit = MATCH_LIMIT): ScoredMatch<T>[] {
  return scoreCandidates(query, candidates)
    .filter((match) => match.score > 0)
    .sort((a, b) =>
      b.score - a.score
      || createdAtMs(b.candidate.createdAt) - createdAtMs(a.candidate.createdAt)
      || a.candidate.id.localeCompare(b.candidate.id))
    .slice(0, limit);
}
