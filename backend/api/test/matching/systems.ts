// Ranking systems compared by the matching evaluation. Each takes a LOST query and the FOUND pool
// (campus and type filters already applied) and returns candidate ids in the order the system
// would return them.

import { rankMatches } from '../../src/lost-found/matching/match-scorer.js';
import type { EvalReport, MatchSystem } from './types.js';

const words = (value: string) =>
  new Set(value.toLocaleLowerCase().split(/[^\p{L}\p{N}]+/u).filter((word) => word.length >= 3));

const newestFirst = (a: EvalReport, b: EvalReport) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();

/**
 * project.md §7 keyword-only baseline: the number of distinct shared words (3+ letters) in title
 * and description. Nothing else. Zero-overlap candidates are dropped; ties go to the newest report.
 */
export const keywordBaseline: MatchSystem = {
  name: 'keyword baseline',
  description: 'Shared distinct words (3+ letters) in title and description; ties newest first.',
  rank(query, candidates) {
    const queryWords = words(`${query.title} ${query.description}`);
    return candidates
      .filter((candidate) => candidate.id !== query.id)
      .map((candidate) => {
        const candidateWords = words(`${candidate.title} ${candidate.description}`);
        return { candidate, shared: [...queryWords].filter((word) => candidateWords.has(word)).length };
      })
      .filter((entry) => entry.shared > 0)
      .sort((a, b) => b.shared - a.shared || newestFirst(a.candidate, b.candidate))
      .map((entry) => entry.candidate.id);
  },
};

/** The candidate cap the previous LostFoundService.matches() had, up to commit 7e0063d. */
export const PREVIOUS_TAKE = 100;

/**
 * The per-candidate scoring of the previous LostFoundService.matches() (a105fd3 to 7e0063d), copied
 * verbatim so it can still be measured after the §7 scorer replaced it. As in the service, the
 * query's words and date are computed once per query. Until the replacement, a spec checked this
 * copy against the live service on 20 queries.
 */
export function previousScorer(report: EvalReport): (candidate: EvalReport) => { score: number; reasons: string[] } {
  const reportWords = words(`${report.title} ${report.description}`);
  const reportDate = new Date(`${report.itemDate}T00:00:00Z`).getTime();
  return (candidate) => {
    const candidateWords = words(`${candidate.title} ${candidate.description}`);
    const sharedWords = [...reportWords].filter((word) => candidateWords.has(word)).length;
    const sameLocation = candidate.location.trim().toLocaleLowerCase() === report.location.trim().toLocaleLowerCase();
    const candidateDate = new Date(`${candidate.itemDate}T00:00:00Z`).getTime();
    const daysApart = Math.abs(reportDate - candidateDate) / 86_400_000;
    const sameCategory = candidate.category.trim().toLocaleLowerCase() === report.category.trim().toLocaleLowerCase();
    const score = Math.min(sharedWords * 15, 35)
      + (sameLocation ? 30 : 0)
      + (sameCategory ? 20 : 0)
      + (daysApart <= 1 ? 15 : daysApart <= 3 ? 8 : 0);
    const reasons = [
      ...(sharedWords ? ['Similar description keywords'] : []),
      ...(sameLocation ? ['Same reported location'] : []),
      ...(sameCategory ? ['Same category'] : []),
      ...(daysApart <= 3 ? ['Dates are within 3 days'] : []),
    ];
    return { score, reasons };
  };
}

function rankByPreviousScore(query: EvalReport, candidates: readonly EvalReport[]): string[] {
  const scoreOf = previousScorer(query);
  return candidates
    .filter((candidate) => candidate.id !== query.id)
    .map((candidate) => ({ candidate, score: scoreOf(candidate).score }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || newestFirst(a.candidate, b.candidate))
    .map((entry) => entry.candidate.id);
}

/**
 * The previous production algorithm end to end: the database returned the PREVIOUS_TAKE newest
 * open candidates (ORDER BY createdAt DESC LIMIT 100), and the service scored them, kept score > 0
 * and sorted by score, newest first on ties.
 */
export const previousAlgorithm: MatchSystem = {
  name: 'previous algorithm',
  description: `The matches() algorithm before the §7 scorer (a105fd3 to 7e0063d): newest ${PREVIOUS_TAKE} candidates only, crude weights 35/30/20/15.`,
  select: (pool) => [...pool].sort(newestFirst).slice(0, PREVIOUS_TAKE),
  rank: rankByPreviousScore,
};

/**
 * Diagnostic only, not a production system: the previous scoring over the whole pool, without the
 * newest-100 cap. Separates the cost of the cap from the cost of the crude weights.
 */
export const previousScoringUncapped: MatchSystem = {
  name: 'previous, no cap (diagnostic)',
  description: 'The previous scoring over every candidate, without the newest-100 cap: the fair comparison for scoring quality. Not a production system.',
  rank: rankByPreviousScore,
};

/**
 * The production §7 scorer, called exactly as LostFoundService.matches() calls it: every open
 * candidate scored, the top MATCH_LIMIT (20) returned. The eval adds the report types, which the
 * dataset leaves implicit (queries are LOST, the pool is FOUND).
 */
export const section7Scorer: MatchSystem = {
  name: '§7 scorer',
  description: 'Production scorer in src/lost-found/matching/match-scorer.ts: TF-IDF text 35, category 25, colour and brand 15, location words 15, time window 10; every candidate scored, top 20 returned.',
  rank: (query, candidates) =>
    rankMatches(
      { ...query, type: 'lost' },
      candidates.filter((candidate) => candidate.id !== query.id).map((candidate) => ({ ...candidate, type: 'found' })),
    ).map((match) => match.candidate.id),
};

export const SYSTEMS: readonly MatchSystem[] = [keywordBaseline, previousAlgorithm, previousScoringUncapped, section7Scorer];
