// Report-only weight grid search and minimum-score sweep for the §7 scorer (docs/matching-eval.md).
// Production weights are not changed by anything here.
//
// Signal fractions come from the production scorer (signalFractions), computed once per query.
// A configuration is then scored with the same arithmetic as scoreCandidates (weight x fraction,
// summed in signal order, Math.round) and ranked as rankMatches ranks (score >= threshold, highest
// first, then newest, then id; cut to MATCH_LIMIT). grid.spec.ts checks both against production.

import {
  MATCH_LIMIT, MATCH_WEIGHTS, signalFractions, timeFraction, type MatchSignal,
} from '../../src/lost-found/matching/match-scorer.js';
import { mean, percentile } from './metrics.js';
import type { EvalQuery, EvalReport } from './types.js';

export type Weights = Readonly<Record<MatchSignal, number>>;
export const TIME_VARIANTS = [7, 14, 21] as const;
export type DecayDays = (typeof TIME_VARIANTS)[number];
export type Config = { weights: Weights; decayDays: DecayDays };

export const PRODUCTION: Config = { weights: MATCH_WEIGHTS, decayDays: 7 };
const SIGNALS: readonly MatchSignal[] = ['text', 'category', 'attributes', 'location', 'time'];

/** The grid, fixed before any results: multiples of 5 summing to 100, within these bounds. */
export const GRID_BOUNDS: Readonly<Record<MatchSignal, readonly [number, number]>> = {
  text: [20, 60], category: [0, 40], attributes: [0, 30], location: [0, 30], time: [0, 20],
};

export function gridConfigs(): Config[] {
  const range = ([lo, hi]: readonly [number, number]) => Array.from({ length: (hi - lo) / 5 + 1 }, (_, i) => lo + i * 5);
  const configs: Config[] = [];
  for (const decayDays of TIME_VARIANTS) {
    for (const text of range(GRID_BOUNDS.text)) for (const category of range(GRID_BOUNDS.category)) {
      for (const attributes of range(GRID_BOUNDS.attributes)) for (const location of range(GRID_BOUNDS.location)) {
        const time = 100 - text - category - attributes - location;
        if (time < GRID_BOUNDS.time[0] || time > GRID_BOUNDS.time[1]) continue;
        configs.push({ weights: { text, category, attributes, location, time }, decayDays });
      }
    }
  }
  return configs;
}

/** One query's candidates with their fractions, precomputed. */
export type Prepared = {
  queryId: string;
  relevant: ReadonlySet<string>;
  ids: string[];
  createdAt: number[];
  /** fractions[signal][i]; time per decay variant. */
  fractions: Record<Exclude<MatchSignal, 'time'>, Float64Array>;
  time: Record<DecayDays, Float64Array>;
};

/** Candidates as the eval's §7 system passes them: the pool minus the query, typed found. */
export function prepare(query: EvalQuery, pool: readonly EvalReport[]): Prepared {
  const candidates = pool.filter((c) => c.id !== query.report.id).map((c) => ({ ...c, type: 'found' }));
  const f = signalFractions({ ...query.report, type: 'lost' }, candidates);
  const column = (pick: (i: number) => number) => Float64Array.from(f, (_, i) => pick(i));
  return {
    queryId: query.id,
    relevant: new Set(query.relevant),
    ids: candidates.map((c) => c.id),
    createdAt: candidates.map((c) => Date.parse(c.createdAt)),
    fractions: {
      text: column((i) => f[i].text),
      category: column((i) => f[i].category),
      attributes: column((i) => f[i].attributes),
      location: column((i) => f[i].location),
    },
    time: {
      7: column((i) => timeFraction(f[i].time, 7)),
      14: column((i) => timeFraction(f[i].time, 14)),
      21: column((i) => timeFraction(f[i].time, 21)),
    },
  };
}

/** Integer scores exactly as scoreCandidates computes them. */
export function scores(p: Prepared, config: Config): Int32Array {
  const w = config.weights;
  const time = p.time[config.decayDays];
  const out = new Int32Array(p.ids.length);
  for (let i = 0; i < out.length; i++) {
    const points = [
      w.text * p.fractions.text[i],
      w.category * p.fractions.category[i],
      w.attributes * p.fractions.attributes[i],
      w.location * p.fractions.location[i],
      w.time * time[i],
    ];
    out[i] = Math.round(points.reduce((sum, value) => sum + value, 0));
  }
  return out;
}

/** a ranks before b, as rankMatches orders them. */
const before = (p: Prepared, s: Int32Array, a: number, b: number) =>
  s[a] > s[b] || (s[a] === s[b] && (p.createdAt[a] > p.createdAt[b] || (p.createdAt[a] === p.createdAt[b] && p.ids[a] < p.ids[b])));

/** The returned list: score >= threshold, ranked, cut to MATCH_LIMIT. */
export function rankedIds(p: Prepared, config: Config, threshold = 1, s = scores(p, config)): string[] {
  const kept = [...s.keys()].filter((i) => s[i] >= threshold);
  kept.sort((a, b) => (before(p, s, a, b) ? -1 : before(p, s, b, a) ? 1 : 0));
  return kept.slice(0, MATCH_LIMIT).map((i) => p.ids[i]);
}

export type QueryResult = { p5: number; r5: number; rr: number; shown: number; relevantRanks: (number | null)[] };

/** Metrics for one query without sorting: each relevant report's rank is 1 + those ranked before it. */
export function evaluateQuery(p: Prepared, config: Config, threshold = 1, s = scores(p, config)): QueryResult {
  let kept = 0;
  for (let i = 0; i < s.length; i++) if (s[i] >= threshold) kept++;
  const relevantRanks: (number | null)[] = [];
  for (let r = 0; r < p.ids.length; r++) {
    if (!p.relevant.has(p.ids[r])) continue;
    if (s[r] < threshold) { relevantRanks.push(null); continue; }
    let rank = 1;
    for (let i = 0; i < s.length; i++) if (i !== r && s[i] >= threshold && before(p, s, i, r)) rank++;
    relevantRanks.push(rank <= MATCH_LIMIT ? rank : null);
  }
  const inTop5 = relevantRanks.filter((rank) => rank !== null && rank <= 5).length;
  const first = Math.min(...relevantRanks.map((rank) => rank ?? Infinity));
  return {
    p5: inTop5 / 5,
    r5: inTop5 / p.relevant.size,
    rr: Number.isFinite(first) ? 1 / first : 0,
    shown: Math.min(kept, MATCH_LIMIT),
    relevantRanks,
  };
}

export type Summary = { p5: number; r5: number; mrr: number; medianShown: number; p90Shown: number; noSuggestions: number };

export function summarise(prepared: readonly Prepared[], config: Config, threshold = 1): Summary {
  const results = prepared.map((p) => evaluateQuery(p, config, threshold));
  const shown = results.map((r) => r.shown);
  return {
    p5: mean(results.map((r) => r.p5)),
    r5: mean(results.map((r) => r.r5)),
    mrr: mean(results.map((r) => r.rr)),
    medianShown: percentile(shown, 50),
    p90Shown: percentile(shown, 90),
    noSuggestions: shown.filter((n) => n === 0).length,
  };
}

/** L1 distance between weight vectors, for the tie-break towards production. */
export const distance = (a: Weights, b: Weights) => SIGNALS.reduce((sum, s) => sum + Math.abs(a[s] - b[s]), 0);

export type Ranked = { config: Config; tuning: Summary };

/**
 * Every configuration scored on the tuning queries, best first: highest MRR, then R@5, then the
 * closest to production (weights, then the shorter time decay). The order is fixed in advance.
 */
export function searchGrid(tuning: readonly Prepared[], configs = gridConfigs()): Ranked[] {
  return configs
    .map((config) => ({ config, tuning: summarise(tuning, config) }))
    .sort((a, b) =>
      b.tuning.mrr - a.tuning.mrr
      || b.tuning.r5 - a.tuning.r5
      || distance(a.config.weights, PRODUCTION.weights) - distance(b.config.weights, PRODUCTION.weights)
      || a.config.decayDays - b.config.decayDays);
}

export const MAX_THRESHOLD = 100;

/**
 * The highest threshold (1 to MAX_THRESHOLD) at which R@5 and MRR on these queries are unchanged
 * from threshold 1 (X = 0: no recall may be lost).
 */
export function highestLosslessThreshold(prepared: readonly Prepared[], config: Config): number {
  const base = summarise(prepared, config, 1);
  const same = (a: number, b: number) => Math.abs(a - b) < 1e-12;
  let best = 1;
  for (let t = 2; t <= MAX_THRESHOLD; t++) {
    const s = summarise(prepared, config, t);
    if (same(s.r5, base.r5) && same(s.mrr, base.mrr)) best = t;
  }
  return best;
}

/** Relevant reports that a threshold drops (score below t), with their scores. */
export function droppedRelevant(prepared: readonly Prepared[], config: Config, threshold: number): { queryId: string; id: string; score: number }[] {
  return prepared.flatMap((p) => {
    const s = scores(p, config);
    return p.ids.flatMap((id, i) => (p.relevant.has(id) && s[i] < threshold ? [{ queryId: p.queryId, id, score: s[i] }] : []));
  });
}

export const describeConfig = (c: Config) =>
  `${SIGNALS.map((s) => c.weights[s]).join('/')}, time decay ${c.decayDays} days`;
