import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { applyCategoryMap, humanOverride, syntheticOverride } from './category-map.js';
import { generateSyntheticWithKinds } from './generate-synthetic.js';
import {
  evaluateQuery, GRID_BOUNDS, gridConfigs, prepare, PRODUCTION, rankedIds, type Config,
} from './grid.js';
import { precisionAt, recallAt, reciprocalRank } from './metrics.js';
import { section7Scorer } from './systems.js';
import { rankAll, type EvalDataset } from './types.js';

const load = (name: string) =>
  JSON.parse(readFileSync(fileURLToPath(new URL(`./data/${name}.json`, import.meta.url)), 'utf8')) as EvalDataset;
const { kinds } = generateSyntheticWithKinds();
const sets: Record<string, EvalDataset> = {
  'synthetic (b)': applyCategoryMap(load('synthetic'), syntheticOverride(kinds)).dataset,
  'synthetic (a)': applyCategoryMap(load('synthetic')).dataset,
  'hand-written': applyCategoryMap(load('human'), humanOverride).dataset,
};

describe('grid', () => {
  it('has 4,737 configurations within the bounds, all summing to 100, production among them', () => {
    const configs = gridConfigs();
    expect(configs).toHaveLength(4737);
    for (const { weights } of configs) {
      expect(Object.values(weights).reduce((a, b) => a + b, 0)).toBe(100);
      for (const [signal, [lo, hi]] of Object.entries(GRID_BOUNDS)) {
        const w = weights[signal as keyof typeof weights];
        expect(w >= lo && w <= hi && w % 5 === 0).toBe(true);
      }
    }
    expect(configs.some((c) => JSON.stringify(c) === JSON.stringify({ weights: { ...PRODUCTION.weights }, decayDays: 7 }))).toBe(true);
  });

  it.each(Object.keys(sets))('reproduces the production ranking exactly on every %s query', (name) => {
    const d = sets[name];
    for (const q of d.queries) {
      expect(rankedIds(prepare(q, d.pool), PRODUCTION), q.id).toEqual(rankAll(section7Scorer, q.report, d.pool));
    }
  });

  const others: [Config, number][] = [
    [PRODUCTION, 1],
    [PRODUCTION, 40],
    [{ weights: { text: 60, category: 0, attributes: 30, location: 0, time: 10 }, decayDays: 21 }, 1],
    [{ weights: { text: 20, category: 40, attributes: 0, location: 30, time: 10 }, decayDays: 14 }, 55],
  ];
  it.each(others)('counted metrics equal the sorted ranking for %o at threshold %i', (config, threshold) => {
    for (const d of Object.values(sets)) {
      for (const q of d.queries) {
        const p = prepare(q, d.pool);
        const ranked = rankedIds(p, config, threshold);
        const counted = evaluateQuery(p, config, threshold);
        expect(counted.p5).toBeCloseTo(precisionAt(ranked, q.relevant, 5), 12);
        expect(counted.r5).toBeCloseTo(recallAt(ranked, q.relevant, 5), 12);
        expect(counted.rr).toBeCloseTo(reciprocalRank(ranked, q.relevant), 12);
        expect(counted.shown).toBe(ranked.length);
      }
    }
  });
});
