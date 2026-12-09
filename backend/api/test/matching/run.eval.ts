// npm run eval:matching. Scores every system on the frozen synthetic set and the hand-written set,
// measures in-process scorer latency at several pool sizes, and writes docs/matching-eval.md.

import { readFileSync, writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { fileURLToPath } from 'node:url';
import { MIN_MATCH_SCORE } from '../../src/lost-found/matching/match-scorer.js';
import { applyCategoryMap, humanOverride, syntheticOverride, type CategoryChange } from './category-map.js';
import { generateDistractors, generateSyntheticWithKinds, SYNTHETIC_SEED } from './generate-synthetic.js';
import {
  describeConfig, distance, droppedRelevant, GRID_BOUNDS, gridConfigs, highestLosslessThreshold, prepare, PRODUCTION,
  searchGrid, summarise, TIME_VARIANTS, type Config, type Prepared,
} from './grid.js';
import { mean, percentile, recallAt, reciprocalRank, score, type Scores } from './metrics.js';
import { keywordBaseline, PREVIOUS_TAKE, section7Scorer, SYSTEMS } from './systems.js';
import { rankAll, type EvalDataset, type EvalQuery, type EvalReport, type MatchSystem } from './types.js';

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const load = (path: string) => JSON.parse(readFileSync(here(path), 'utf8')) as EvalDataset;

const POOL_SIZES = [300, 1000, 5000] as const;
const WARMUP_PASSES = 2;
const TIMED_PASSES = 5;
const MIN_TAG_QUERIES = 5;

type Ranked = { query: EvalQuery; ranked: string[] };

function run(system: MatchSystem, queries: readonly EvalQuery[], pool: readonly EvalReport[]): Ranked[] {
  return queries.map((query) => ({ query, ranked: rankAll(system, query.report, pool) }));
}

const toScores = (rows: Ranked[]): Scores => score(rows.map((r) => ({ ranked: r.ranked, relevant: r.query.relevant })));

function latency(system: MatchSystem, queries: readonly EvalQuery[], pool: readonly EvalReport[]) {
  // The database-side selection is done once, outside the timed region.
  const candidates = system.select ? system.select(pool) : pool;
  for (let pass = 0; pass < WARMUP_PASSES; pass++) for (const q of queries) system.rank(q.report, candidates);
  const samples: number[] = [];
  for (let pass = 0; pass < TIMED_PASSES; pass++) {
    for (const q of queries) {
      const start = performance.now();
      system.rank(q.report, candidates);
      samples.push(performance.now() - start);
    }
  }
  return { p50: percentile(samples, 50), p95: percentile(samples, 95), samples: samples.length };
}

const f3 = (value: number) => value.toFixed(3);
const ms = (value: number) => value.toFixed(2);
const row = (cells: (string | number)[]) => `| ${cells.join(' | ')} |`;

/** `extra`: additional named rows (diagnostics), shown after the systems. */
function scoreTable(results: Map<MatchSystem, Scores>, extra: readonly (readonly [string, Scores])[] = []): string[] {
  const ceiling = [...results.values()][0].ceilingP5;
  const rows: (readonly [string, Scores])[] = [...[...results].map(([system, s]) => [system.name, s] as const), ...extra];
  return [
    row(['System', 'P@5', 'R@5', 'MRR']),
    row(['---', '---:', '---:', '---:']),
    ...rows.map(([name, s]) => row([name, f3(s.precision5), f3(s.recall5), f3(s.mrr)])),
    '',
    `Best possible P@5 on these queries: ${f3(ceiling)} (most queries have one relevant report, so a perfect ranking scores 0.2 on them).`,
  ];
}

const LOWER_BOUND = '§7 scorer, (a) other stays other: lower bound';
const FREE_TEXT = '§7 scorer, free-text categories (diagnostic)';
const TABLE_ONLY = '§7 scorer, migration table only, no chosen categories (diagnostic)';

it('writes docs/matching-eval.md', () => {
  const rawSynthetic = load('./data/synthetic.json');
  const rawHuman = load('./data/human.json');

  // Every system sees list categories (category-map.ts). Synthetic headline: (b) the per-kind
  // choice. (a) and the raw free text are scored for the §7 scorer only, as extra rows.
  const { kinds } = generateSyntheticWithKinds();
  const upper = applyCategoryMap(rawSynthetic, syntheticOverride(kinds));
  const lower = applyCategoryMap(rawSynthetic);
  const mappedHuman = applyCategoryMap(rawHuman, humanOverride);
  const tableOnlyHuman = applyCategoryMap(rawHuman).dataset;
  const synthetic = upper.dataset;
  const human = mappedHuman.dataset;
  const splitOf = (d: EvalDataset, split: EvalQuery['split']) => d.queries.filter((q) => q.split === split);
  const tuning = splitOf(synthetic, 'tuning');
  const test = splitOf(synthetic, 'test');

  const byTest = new Map<MatchSystem, Ranked[]>();
  const sets = { tuning: new Map<MatchSystem, Scores>(), test: new Map<MatchSystem, Scores>(), human: new Map<MatchSystem, Scores>() };
  for (const system of SYSTEMS) {
    const testRuns = run(system, test, synthetic.pool);
    byTest.set(system, testRuns);
    sets.test.set(system, toScores(testRuns));
    sets.tuning.set(system, toScores(run(system, tuning, synthetic.pool)));
    sets.human.set(system, toScores(run(system, human.queries, human.pool)));
  }
  const scorerOn = (d: EvalDataset, queries: readonly EvalQuery[]) => toScores(run(section7Scorer, queries, d.pool));
  const extraRows = {
    test: [
      [LOWER_BOUND, scorerOn(lower.dataset, splitOf(lower.dataset, 'test'))],
      [FREE_TEXT, scorerOn(rawSynthetic, splitOf(rawSynthetic, 'test'))],
    ] as const,
    tuning: [
      [LOWER_BOUND, scorerOn(lower.dataset, splitOf(lower.dataset, 'tuning'))],
      [FREE_TEXT, scorerOn(rawSynthetic, splitOf(rawSynthetic, 'tuning'))],
    ] as const,
    human: [
      [TABLE_ONLY, scorerOn(tableOnlyHuman, tableOnlyHuman.queries)],
      [FREE_TEXT, scorerOn(rawHuman, rawHuman.queries)],
    ] as const,
  };
  const humanTableOnly = extraRows.human[0][1];

  // ---- Weight grid search and minimum score: report only; production weights do not change. ----
  // Every choice uses the synthetic TUNING half; the test half and the hand-written set are scored
  // only after the choice is made.
  const prepareAll = (queries: readonly EvalQuery[], pool: readonly EvalReport[]) => queries.map((q) => prepare(q, pool));
  const lowerTuning = splitOf(lower.dataset, 'tuning');
  const lowerTest = splitOf(lower.dataset, 'test');
  const grid = {
    tuneB: prepareAll(tuning, synthetic.pool),
    testB: prepareAll(test, synthetic.pool),
    tuneA: prepareAll(lowerTuning, lower.dataset.pool),
    testA: prepareAll(lowerTest, lower.dataset.pool),
    human: prepareAll(human.queries, human.pool),
  };
  const configs = gridConfigs();
  const searched = searchGrid(grid.tuneB, configs);
  const best = searched[0];
  const sameConfig = (a: Config, b: Config) => a.decayDays === b.decayDays && distance(a.weights, b.weights) === 0;
  const productionPlace = searched.findIndex((r) => sameConfig(r.config, PRODUCTION)) + 1;
  const nearBest = searched.filter((r) => best.tuning.mrr - r.tuning.mrr <= 0.025 + 1e-12).length;
  const bestPerVariant = TIME_VARIANTS.map((days) => searched.find((r) => r.config.decayDays === days)!);
  const [prodTest, bestTest] = [summarise(grid.testB, PRODUCTION), summarise(grid.testB, best.config)];
  const [prodHuman, bestHuman] = [summarise(grid.human, PRODUCTION), summarise(grid.human, best.config)];
  const signed = (value: number) => `${value >= 0 ? '+' : ''}${f3(value)}`;
  const spread = (values: number[]) => `${Math.min(...values)}–${Math.max(...values)}`;
  const topCategory = spread(searched.slice(0, 10).map((r) => r.config.weights.category));
  const topTime = spread(searched.slice(0, 10).map((r) => r.config.weights.time));
  const lowerCategory = searched.slice(0, 10).filter((r) => r.config.weights.category < PRODUCTION.weights.category).length;
  const higherTime = searched.slice(0, 10).filter((r) => r.config.weights.time > PRODUCTION.weights.time).length;
  const gridRow = (label: string, config: Config) => {
    const [tu, te, hu] = [summarise(grid.tuneB, config), summarise(grid.testB, config), summarise(grid.human, config)];
    return row([label, describeConfig(config), f3(tu.r5), f3(tu.mrr), f3(te.r5), f3(te.mrr), f3(hu.r5), f3(hu.mrr)]);
  };

  const thresholdB = highestLosslessThreshold(grid.tuneB, PRODUCTION);
  const thresholdA = highestLosslessThreshold(grid.tuneA, PRODUCTION);
  const chosenThreshold = Math.min(thresholdA, thresholdB);
  const decidedBy = thresholdA === thresholdB ? 'both (equal)' : thresholdA < thresholdB ? '(a), the lower bound' : '(b), the upper bound';
  const thresholdRow = (label: string, prepared: readonly Prepared[]) => {
    const [now, at] = [summarise(prepared, PRODUCTION, 1), summarise(prepared, PRODUCTION, chosenThreshold)];
    return row([
      label, `${f3(now.r5)} → ${f3(at.r5)}`, `${f3(now.mrr)} → ${f3(at.mrr)}`,
      `${now.medianShown} → ${at.medianShown}`, `${now.p90Shown} → ${at.p90Shown}`, `${now.noSuggestions} → ${at.noSuggestions}`,
    ]);
  };
  const dropped = (label: string, prepared: readonly Prepared[]) => {
    const list = droppedRelevant(prepared, PRODUCTION, chosenThreshold);
    return `- ${label}: ${list.length ? list.map((d) => `${d.queryId} → ${d.id} (score ${d.score})`).join('; ') : 'none'}.`;
  };

  /** "n reports kept by the migration table, m chosen, k left as other" for one mapping. */
  const mappingCounts = (changes: readonly CategoryChange[]) => {
    const n = (source: CategoryChange['source']) => changes.filter((c) => c.source === source).length;
    return `${changes.length} reports: ${n('value')} mapped by the migration table, ${n('override')} chosen, ${n('other')} left as other`;
  };
  const otherValues = (changes: readonly CategoryChange[]) =>
    [...new Set(changes.filter((c) => c.source !== 'value').map((c) => c.from.trim().toLowerCase()))].sort().join(', ');

  // Per-tag breakdown on the synthetic test half.
  const tags = [...new Set(test.flatMap((q) => q.tags))].sort();
  const tagRows = tags.map((tag) => {
    const n = test.filter((q) => q.tags.includes(tag)).length;
    const cells = SYSTEMS.flatMap((system) => {
      if (n < MIN_TAG_QUERIES) return ['–', '–'];
      const rows = byTest.get(system)!.filter((r) => r.query.tags.includes(tag));
      return [f3(mean(rows.map((r) => recallAt(r.ranked, r.query.relevant, 5)))), f3(mean(rows.map((r) => reciprocalRank(r.ranked, r.query.relevant))))];
    });
    return row([tag, n, ...cells]);
  });

  // Latency: the synthetic pool, grown with unlabelled distractors.
  const extra = generateDistractors(Math.max(...POOL_SIZES) - synthetic.pool.length, SYNTHETIC_SEED + 1);
  const latencyRows = SYSTEMS.map((system) => {
    const cells = POOL_SIZES.flatMap((size) => {
      const pool = [...synthetic.pool, ...extra.slice(0, size - synthetic.pool.length)];
      const { p50, p95 } = latency(system, test, pool);
      return [ms(p50), ms(p95)];
    });
    return row([system.name, ...cells]);
  });

  const tagCounts = (dataset: EvalDataset) => {
    const counts = new Map<string, number>();
    for (const q of dataset.queries) for (const t of q.tags) counts.set(t, (counts.get(t) ?? 0) + 1);
    return [...counts].sort(([a], [b]) => a.localeCompare(b)).map(([t, n]) => `\`${t}\` ${n}`).join(', ');
  };
  const relevantCount = (dataset: EvalDataset) => dataset.queries.reduce((sum, q) => sum + q.relevant.length, 0);

  // How much of each half the current newest-100 cap can reach at all.
  const newest = new Set(
    [...synthetic.pool].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)).slice(0, PREVIOUS_TAKE).map((r) => r.id),
  );
  const reach = (queries: readonly EvalQuery[]) => {
    const relevant = queries.flatMap((q) => q.relevant);
    const reachable = relevant.filter((id) => newest.has(id)).length;
    const anyReachable = queries.filter((q) => q.relevant.some((id) => newest.has(id))).length;
    return (
      `**Why the previous algorithm scores so low:** it only scores the ${PREVIOUS_TAKE} newest open reports, so once a campus ` +
      `has more than ${PREVIOUS_TAKE} open reports, older ones are never considered. This pool has ${synthetic.pool.length}: ` +
      `${reachable} of these queries' ${relevant.length} relevant reports are among the newest ${PREVIOUS_TAKE}, and ` +
      `${anyReachable} of ${queries.length} queries have at least one. The row measures that cap, not the quality of its ` +
      `scoring. **The no-cap row is the fair comparison for scoring quality.**`
    );
  };

  // A generated comparison, so the summary can never claim more than the tables show.
  const compare = (label: string, results: Map<MatchSystem, Scores>) => {
    const [ours, base] = [results.get(section7Scorer)!, results.get(keywordBaseline)!];
    const word = (a: number, b: number) => (a > b ? 'higher' : a < b ? 'lower' : 'equal');
    return `- ${label}: R@5 ${f3(ours.recall5)} vs ${f3(base.recall5)} (${word(ours.recall5, base.recall5)}), ` +
      `MRR ${f3(ours.mrr)} vs ${f3(base.mrr)} (${word(ours.mrr, base.mrr)}).`;
  };

  const lines = [
    '# Lost-and-found matching evaluation',
    '',
    '> Generated by `npm run eval:matching` from `backend/api/test/matching/`. Do not edit by hand.',
    '>',
    '> **The synthetic results are measured on synthetic, template-generated data.** They show how the systems compare on',
    '> the noise the generator models, not how they perform on real campus reports. Its noise tags were designed alongside',
    '> the scorer features, so gains on those tags are optimistic. **The hand-written set is the credibility check**; its',
    '> relevance was reviewed by the project owner and Claude on 2026-11-15, after the §7 results were seen (see below).',
    '',
    'project.md §7 and §11: Precision@5, Recall@5 and Mean Reciprocal Rank against a keyword-only baseline, plus latency.',
    '',
    '**§7 scorer against the keyword baseline** (generated from the tables below):',
    '',
    compare('Synthetic test half, (b) per-kind choice', sets.test),
    compare('Synthetic tuning half, (b) per-kind choice', sets.tuning),
    compare('Hand-written set', sets.human),
    '',
    'Every system sees the fixed category list, mapped at load time (see Category mapping under Datasets). The synthetic',
    'headline uses **(b) the per-kind choice, an upper bound**: both sides of a match always get the same category, so',
    'it is optimistic. Each synthetic table also shows **(a) other stays other, the lower bound**, and the §7 scorer on',
    'the original free-text categories as a diagnostic.',
    '',
    `**No improvement over the baseline is claimed on the hand-written set.** Its R@5 and MRR lead is about one query's`,
    `worth (one query moves MRR by up to ${f3(1 / human.queries.length)}). With the migration table alone and none of the 16 chosen categories, the`,
    `scorer's MRR is ${f3(humanTableOnly.mrr)} against the baseline's ${f3(sets.human.get(keywordBaseline)!.mrr)}; the chosen categories, which were not blind, add`,
    `${f3(sets.human.get(section7Scorer)!.mrr - humanTableOnly.mrr)}. The table-only result is not independent of the test data either: the migration table was`,
    'written from the category values in these sets (see Category mapping under Datasets). On synthetic data the scorer',
    'leads even at the lower bound (a), but that data is optimistic (see the note at the top).',
    '',
    'What the hand-written results show (**written by hand after these results were seen**, on 2026-12-09; no weights',
    'were changed on that set). The free-text misses described before this mapping (the relevant report filed under a',
    'different category word, such as Bottle and Personal items, or Clothes and Clothing) are gone: the relevant report',
    'is now in the top 5 for all 20 queries. It is first for 13. The other 7:',
    '',
    '- "Lost my student ID" (3rd): the relevant report is filed under Documents, the query under ID card. That is a',
    '  real disagreement the fixed list keeps, and two other ID-card reports outrank it.',
    '- "Blue Milton water bottle" (4th), "Denim jacket" (4th) and "Pencil case" (3rd): other items in the same category',
    '  outrank it, including a "Denim jacket found" hard negative.',
    '- "Lost glasses" (2nd, below sunglasses) and "lost my jbl hedphones" (2nd, below JBL earbuds): look-alike items in the',
    '  same category.',
    '- "Lost Redmi phone" (2nd): a generic found phone outranks it. The scorer has no brand-alias list (Redmi and',
    '  Xiaomi), by design.',
    '',
    '## Results',
    '',
    `### Synthetic set, test half (${test.length} queries) — SYNTHETIC`,
    '',
    ...scoreTable(sets.test, extraRows.test),
    '',
    reach(test),
    '',
    `### Synthetic set, tuning half (${tuning.length} queries) — SYNTHETIC`,
    '',
    'Reported for completeness. Any weight tuning uses this half only, so the test half above is the number to quote.',
    'The planned grid search tunes on this half with (b) the per-kind choice.',
    '',
    ...scoreTable(sets.tuning, extraRows.tuning),
    '',
    reach(tuning),
    '',
    `### Hand-written set (${human.queries.length} queries): credibility check, relevance reviewed 2026-11-15`,
    '',
    `Label status: ${human.labelStatus}`,
    '',
    'The review was held **after the §7 scorer results above had been seen**, so it is not blind to them. No label',
    'changed; see the review record under Datasets.',
    '',
    ...scoreTable(sets.human, extraRows.human),
    '',
    `The pool has ${human.pool.length} reports, so the newest-${PREVIOUS_TAKE} cap does not bite here and the previous and`,
    'no-cap rows are identical. With so few queries, MRR is the most telling column.',
    '',
    'The "migration table only" row is not independent of this set: the table was written from the category values in',
    'both eval sets, so it covers exactly the values they contain. Unseen free-text variants would fall to `other`.',
    '',
    '### Synthetic test half by tag — SYNTHETIC',
    '',
    `R@5 and MRR on the test queries that carry each tag. Tags on fewer than ${MIN_TAG_QUERIES} test queries show –.`,
    'The tags were designed alongside the planned scorer features (colour, brand, time window, location wording), so a',
    'gain on a tag here is optimistic. Check any such gain against the hand-written set.',
    '',
    row(['Tag', 'Queries', ...SYSTEMS.flatMap((s) => [`${s.name} R@5`, `${s.name} MRR`])]),
    row(['---', '---:', ...SYSTEMS.flatMap(() => ['---:', '---:'])]),
    ...tagRows,
    '',
    '### Scorer latency (ms per query)',
    '',
    `In-process scoring and ranking time for one query over the candidates the system scores, on the ${test.length} synthetic`,
    `test queries (${WARMUP_PASSES} warm-up passes, then ${TIMED_PASSES} timed passes: ${test.length * TIMED_PASSES} samples per cell).`,
    'Database and HTTP time are not included. Pools above 300 add unlabelled synthetic distractors. The §7 scorer',
    'tokenises every candidate and builds an IDF table per request, so its time grows linearly with the pool.',
    '',
    row(['System', ...POOL_SIZES.flatMap((n) => [`${n} p50`, `${n} p95`])]),
    row(['---', ...POOL_SIZES.flatMap(() => ['---:', '---:'])]),
    ...latencyRows,
    '',
    `Measured on Node ${process.version}, ${process.platform}, ${cpus()[0]?.model.trim() ?? 'unknown CPU'}, under Vitest in a single worker.`,
    `The previous algorithm scores only the ${PREVIOUS_TAKE} newest candidates, so its time stays flat as the pool grows; the`,
    `database's ORDER BY createdAt DESC LIMIT ${PREVIOUS_TAKE} that picks them is not timed.`,
    '',
    '## Weight grid search (report only)',
    '',
    '**Production weights do not change because of this section.** It shows what other weights would have done, for',
    'the project owner to decide on. Every choice below is made on the synthetic **tuning** half mapped with (b); the',
    'test half and the hand-written set are scored only for the one configuration the rule picks, never used to pick.',
    '',
    `- **${configs.length} configurations** were tried: weights in steps of 5 summing to 100 (text ${GRID_BOUNDS.text.join('–')},`,
    `  category ${GRID_BOUNDS.category.join('–')}, attributes ${GRID_BOUNDS.attributes.join('–')}, location ${GRID_BOUNDS.location.join('–')}, time ${GRID_BOUNDS.time.join('–')}), each with three time signals:`,
    '  0 when found before the lost window, full when the windows overlap, then a linear decay to 0 over 7 days',
    '  (production), 14 days or 21 days after the window.',
    '- **Selection rule, fixed before any results:** highest tuning-half MRR, then higher R@5, then the configuration',
    '  closest to production (L1 distance on the weights, then the shorter decay).',
    `- **Overfitting risk:** the best of ${configs.length} configurations on ${tuning.length} queries is biased upwards. ${nearBest} configurations`,
    `  (${((100 * nearBest) / configs.length).toFixed(1)}% of the grid) are within 0.025 MRR, one query's worth, of the best: the more there are, the more the exact winner is noise.`,
    `  Production ranks ${productionPlace} of ${configs.length} on the tuning half.`,
    '',
    row(['', 'Configuration (text/category/attributes/location/time)', 'Tuning R@5', 'Tuning MRR', 'Test R@5', 'Test MRR', 'Hand-written R@5', 'Hand-written MRR']),
    row(['---', '---', '---:', '---:', '---:', '---:', '---:', '---:']),
    gridRow('Production', PRODUCTION),
    gridRow('Best on tuning', best.config),
    '',
    'Synthetic columns use (b), the upper bound. With 40 test and 20 hand-written queries, a difference under about',
    '0.025 (test) or 0.050 (hand-written) MRR is one query.',
    '',
    `**Decision (2026-12-09, by the project owner, after seeing these results): production weights 35/25/15/15/10 are`,
    `kept.** Tuning on the synthetic tuning half did not transfer to the held-out sets: on the test half the best tuned`,
    `configuration changes R@5 by ${signed(bestTest.r5 - prodTest.r5)} and MRR by ${signed(bestTest.mrr - prodTest.mrr)}; on the hand-written set MRR changes by`,
    `${signed(bestHuman.mrr - prodHuman.mrr)}, ${Math.abs(bestHuman.mrr - prodHuman.mrr) <= 1 / human.queries.length ? 'within one query' : 'more than one query'}. The clearest pattern in the top 10: ${lowerCategory} of 10 give`,
    `category less weight than production's ${PRODUCTION.weights.category} (range ${topCategory}), and ${higherTime} of 10 give time more than its ${PRODUCTION.weights.time} (range ${topTime}).`,
    '',
    '**Top 10 on the tuning half** (tuning results only; the test half and hand-written set are not looked at for these):',
    '',
    row(['#', 'Configuration', 'P@5', 'R@5', 'MRR']),
    row(['---:', '---', '---:', '---:', '---:']),
    ...searched.slice(0, 10).map((r, i) => row([i + 1, describeConfig(r.config), f3(r.tuning.p5), f3(r.tuning.r5), f3(r.tuning.mrr)])),
    '',
    '**Best per time signal** (tuning results only):',
    '',
    row(['Time decay', 'Best configuration', 'R@5', 'MRR']),
    row(['---', '---', '---:', '---:']),
    ...bestPerVariant.map((r) => row([`${r.config.decayDays} days`, describeConfig(r.config), f3(r.tuning.r5), f3(r.tuning.mrr)])),
    '',
    '## Minimum score',
    '',
    'Production shows every candidate scoring above 0 (up to 20). A minimum score would hide weak suggestions. With',
    'production weights, thresholds 1 to 100 were swept on the synthetic **tuning** half.',
    '',
    '- **Rule, fixed before any results:** the highest threshold at which tuning-half R@5 and MRR are unchanged from',
    '  threshold 1 (no recall may be lost), found under both (a) and (b); the **lower** of the two is chosen, because (b)',
    '  gives both sides of a match the same category and so scores relevant reports unrealistically high.',
    `- Tuning half (b): highest lossless threshold **${thresholdB}**. Tuning half (a): **${thresholdA}**. Chosen: **${chosenThreshold}**, decided by ${decidedBy}.`,
    '',
    `Effect of threshold ${chosenThreshold} against today (threshold 1), production weights:`,
    '',
    row(['Set', 'R@5', 'MRR', 'Median shown', '90th pct shown', 'Queries with none']),
    row(['---', '---:', '---:', '---:', '---:', '---:']),
    thresholdRow('Synthetic tuning (b)', grid.tuneB),
    thresholdRow('Synthetic tuning (a)', grid.tuneA),
    thresholdRow('Synthetic test (b)', grid.testB),
    thresholdRow('Synthetic test (a)', grid.testA),
    thresholdRow('Hand-written', grid.human),
    '',
    `Relevant reports the threshold would hide (score below ${chosenThreshold}):`,
    '',
    dropped('Synthetic test (b)', grid.testB),
    dropped('Synthetic test (a)', grid.testA),
    dropped('Hand-written', grid.human),
    '',
    `**Decision (2026-12-09, by the project owner, after seeing the held-out results):** the rule chose ${chosenThreshold}, but`,
    `held-out test (a) has ${droppedRelevant(grid.testA, PRODUCTION, chosenThreshold).length} relevant reports below it, and real reports will be noisier than (a). So it ships as a`,
    '**display threshold, not a filter**: the API still returns up to 20 candidates scoring above 0, each flagged',
    '`strong` when its score reaches the threshold; the UI shows strong ones as "Likely matches" and the rest behind',
    '"Show N weaker matches" (project.md §12).',
    MIN_MATCH_SCORE === chosenThreshold
      ? `Production uses \`MIN_MATCH_SCORE = ${MIN_MATCH_SCORE}\`, the value this rule chose.`
      : `**Mismatch:** production uses \`MIN_MATCH_SCORE = ${MIN_MATCH_SCORE}\`, but this run of the rule chose ${chosenThreshold}. Review before relying on either.`,
    '',
    '## Datasets',
    '',
    '**Both sets are frozen.** Any future change to either file must be explained in this section.',
    '',
    `**Synthetic** (\`test/matching/data/synthetic.json\`, frozen). ${synthetic.description}`,
    `${relevantCount(synthetic)} relevant reports in all. Split ${tuning.length}/${test.length} into tuning and test with the same seed.`,
    '',
    '- Each generated item yields one LOST report (the query) and one or two FOUND reports of the same item (relevant).',
    '- Noise, applied independently to each side: noun synonyms and paraphrased templates, typos, colour words instead',
    '  of the colour field value, missing colour or brand, brand aliases and case variants, a finder recording a',
    '  neighbouring colour, free-text category variants, different wordings of the same place, vague locations, time',
    '  windows, finders reporting days later, and owners whose window starts after the real date.',
    '- Hard negatives: the same kind in another colour, another brand, a look-alike kind (glasses and sunglasses,',
    '  earbuds and headphones), the same item found weeks before the loss, another item at the same place and day, and',
    '  similarly named places (Lecture Hall A and B).',
    '- Labels are true by construction. `dataset.spec.ts` fails if the generator no longer reproduces the committed file.',
    '',
    `Query tags: ${tagCounts(synthetic)}.`,
    '',
    `**Hand-written** (\`test/matching/data/human.json\`, frozen; credibility check, relevance reviewed 2026-11-15). ${human.description} ${relevantCount(human)} relevant reports.`,
    'Written separately from the generator in free-form wording, including abbreviations (LH-A), aliases (HP and',
    'Hewlett-Packard, Redmi and Xiaomi), colour clashes (a gold frame in a brown case), typos and a found date before the',
    "owner's window.",
    '',
    `Query tags: ${tagCounts(human)}.`,
    '',
    '### Category mapping (fixed category list)',
    '',
    'Reports now pick from a fixed list of 13 categories (migration 1793900000000, project.md §12). The frozen files',
    'keep their free-text categories; `test/matching/category-map.ts` maps them when the eval loads them, and',
    '`category-map.spec.ts` checks the map. **Neither JSON file changed.**',
    '',
    '1. **By value:** the migration\'s own table (copied, and checked against the SQL the migration runs), so a value',
    '   lands where the migration put it in the database. A calculator filed under Stationery and one filed under',
    '   Electronics still land in different categories, as they would for two real users.',
    '   **The table was written from the category values in both eval sets** (the development database had one',
    '   report), so it covers exactly the values the sets contain. It is not independent of the test data: free-text',
    '   variants it has not seen would fall to `other`. In production, new reports pick their category from the',
    '   dropdown, so this table only affects legacy rows and the frozen eval sets.',
    `2. **Values the table sends to other** (${otherValues(upper.changes)}) stand for something a user picking from the`,
    '   list would rarely choose `other` for, so each such report gets a chosen category:',
    '   - **Synthetic:** one choice per generator kind (`SYNTHETIC_BY_KIND`), written and shown to the project owner',
    '     before the eval was run on mapped data. Both sides of a match get the same choice, so (b) is an **upper',
    '     bound**; (a), which leaves them as `other`, is the **lower bound**. The `category-differs` tag still describes',
    '     the original free text.',
    '   - **Hand-written** (`HUMAN_BY_REPORT`): proposed by AI assistants (Claude in chat for 14 reports, Claude Code',
    '     for the 2 sunglasses reports), both of which had seen the hand-written results, from each report\'s title and',
    '     description only; reviewed and accepted by the project owner, who had also seen the misses. **Not blind.**',
    '     13 of the 16 are unambiguous. The judgement calls: "Lanyard found" (a lanyard with keys attached) as `keys`,',
    '     where `id-cards` or `other` would also be defensible; and "Food container found" and "Food container" (plastic',
    '     food containers) as `bottles-containers`, the closest list category rather than a literal fit.',
    '',
    `- Synthetic (b): ${mappingCounts(upper.changes)}.`,
    `- Synthetic (a): ${mappingCounts(lower.changes)}.`,
    `- Hand-written: ${mappingCounts(mappedHuman.changes)}.`,
    '',
    '### Relevance review of the hand-written set (2026-11-15)',
    '',
    'Reviewed jointly by the project owner and Claude. **It took place after the §7 scorer results had been seen.**',
    'The only change to `human.json` is its `labelStatus` text; no query, report or label changed.',
    '',
    '- **Borderline candidates left out of the answer key:** h-q19: h-f38; h-q20: h-f40. Both stay non-relevant.',
    '- **Owner doubts kept as relevant:** h-q04, h-q07, h-q10, h-q11, h-q13, h-q15, h-q17 and h-q19. The doubts concern',
    '  claim proof (whether the finder could confirm ownership), not whether the reports describe the same item, so the',
    '  labelled answers stay relevant for matching.',
    '- **10 owner-proposed additions rejected for a hard conflict:**',
    '  - found 6 to 40 days before the loss: h-f47, h-f54, h-f56, h-f73, h-f94, h-f80;',
    '  - contradicting brand, item type or colour: h-f50, h-f78, h-f34, h-f84.',
    '',
    '## Method',
    '',
    '- **Relevance** is binary: a FOUND report is relevant to a LOST query when it describes the same physical item.',
    '- **Ranking** is the list a system actually returns, after its own filtering. A relevant report it drops or never',
    '  considers is a miss: it lowers R@5 and, if it is the only one, sets the reciprocal rank to 0.',
    '- **P@5** = relevant reports in the top 5 / 5. **R@5** = relevant reports in the top 5 / all relevant reports.',
    '  **MRR** = mean of 1 / rank of the first relevant report. Means are over queries.',
    '- Campus and type filters (project.md §7) are applied before ranking, so every pool here is one campus of open',
    '  FOUND reports. All pool reports are treated as open at the same time.',
    '',
    '### Systems',
    '',
    ...SYSTEMS.map((s) => `- **${s.name}**: ${s.description}`),
    '',
    '## Limitations',
    '',
    '- **Not independent.** The synthetic set and the systems are written by the same author, and the noise tags were',
    '  designed alongside the planned scorer features, so synthetic gains (per-tag gains above all) are optimistic. The',
    '  set was frozen before the §7 scorer was written, and its weights are the production weights, not tuned on it.',
    '- **Independence in code.** The scorer in `src/` shares no colour, synonym or brand-alias lists with',
    '  `test/matching/`; `src-independence.spec.ts` fails if anything in `src/` imports from it.',
    `- **The hand-written set is the credibility check**, but it has only ${human.queries.length} queries, so one`,
    `  query moves its MRR by up to ${f3(1 / human.queries.length)}. Its relevance review came after the §7 results were seen.`,
    '- **Location** is compared by shared words only. Different names for one place (LH-A and Lecture Hall A) do not',
    '  match; campus zones wait for the Campus normalisation decision.',
    '- **No synonym or alias lists** in the scorer (by design): noun synonyms and brand aliases (Redmi and Xiaomi) score',
    '  only through any other words the reports share.',
    '- One campus, all reports open at once, and no churn: real pools change while a report is open.',
    '- Latency covers in-process scoring only, on one machine.',
    '',
    '## Reproduce',
    '',
    '```bash',
    'cd backend/api',
    'npm run eval:matching            # rewrites this file',
    'npm run eval:matching:generate   # rewrites the frozen synthetic set (only on purpose)',
    '```',
    '',
  ];

  writeFileSync(here('../../docs/matching-eval.md'), lines.join('\n'));
  for (const [name, results] of Object.entries(sets)) {
    for (const [system, s] of results) console.log(`${name.padEnd(6)} ${system.name.padEnd(20)} P@5 ${f3(s.precision5)}  R@5 ${f3(s.recall5)}  MRR ${f3(s.mrr)}`);
  }
});
