import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { QueryRunner } from 'typeorm';
import { AddLostFoundCategoryList1793900000000 } from '../../src/database/migrations/1793900000000-AddLostFoundCategoryList.js';
import {
  applyCategoryMap, byValue, HUMAN_BY_REPORT, humanOverride, isListCategory, MIGRATION_TABLE,
  SYNTHETIC_BY_KIND, syntheticOverride,
} from './category-map.js';
import { KINDS } from './catalog.js';
import { generateSyntheticWithKinds } from './generate-synthetic.js';
import type { EvalDataset, EvalReport } from './types.js';

const load = (name: string) =>
  JSON.parse(readFileSync(fileURLToPath(new URL(`./data/${name}.json`, import.meta.url)), 'utf8')) as EvalDataset;
const synthetic = load('synthetic');
const human = load('human');
const reportsOf = (d: EvalDataset): EvalReport[] => [...d.queries.map((q) => q.report), ...d.pool];

/** The value -> category pairs in the SQL the migration actually runs. */
async function migrationPairs(): Promise<Map<string, string>> {
  const sql: string[] = [];
  const runner = { query: async (statement: string) => void sql.push(statement) } as unknown as QueryRunner;
  await new AddLostFoundCategoryList1793900000000().up(runner);
  const pairs = new Map<string, string>();
  for (const [, list, category] of sql.join('\n').matchAll(/WHEN LOWER\(TRIM\(`category`\)\) IN \(([^)]*)\) THEN '([^']+)'/g)) {
    for (const raw of list.split(', ')) pairs.set(raw.slice(1, -1), category);
  }
  return pairs;
}

describe('eval category map', () => {
  it('copies the migration table exactly', async () => {
    const copied = new Map(Object.entries(MIGRATION_TABLE).flatMap(([category, raws]) => raws.map((raw) => [raw, category] as const)));
    expect(copied).toEqual(await migrationPairs());
  });

  it('maps by LOWER(TRIM()) like the migration, and anything unlisted to other', () => {
    expect(byValue('  Electronics ')).toBe('electronics');
    expect(byValue('Mobile phone')).toBe('electronics');
    expect(byValue('Personal items')).toBe('other');
  });

  it('every output of both sets, with and without overrides, is a list category', () => {
    const { kinds } = generateSyntheticWithKinds();
    for (const mapped of [
      applyCategoryMap(synthetic).dataset,
      applyCategoryMap(synthetic, syntheticOverride(kinds)).dataset,
      applyCategoryMap(human).dataset,
      applyCategoryMap(human, humanOverride).dataset,
    ]) {
      for (const report of reportsOf(mapped)) expect(isListCategory(report.category), report.id).toBe(true);
    }
  });

  it('the per-kind table covers every generator kind with a list category', () => {
    expect(Object.keys(SYNTHETIC_BY_KIND).sort()).toEqual(KINDS.map((k) => k.key).sort());
    for (const value of Object.values(SYNTHETIC_BY_KIND)) {
      expect(isListCategory(value)).toBe(true);
      expect(value).not.toBe('other');
    }
  });

  it('the generator knows the kind of every synthetic report', () => {
    const { dataset, kinds } = generateSyntheticWithKinds();
    expect(dataset).toEqual(synthetic);
    for (const report of reportsOf(synthetic)) expect(kinds.has(report.id), report.id).toBe(true);
  });

  it('overrides only reports that byValue sends to other', () => {
    const { kinds } = generateSyntheticWithKinds();
    const { changes } = applyCategoryMap(synthetic, syntheticOverride(kinds));
    for (const change of changes) {
      if (change.source === 'override') expect(byValue(change.from)).toBe('other');
      else expect(change.to).toBe(byValue(change.from));
    }
    expect(changes.some((c) => c.source === 'override')).toBe(true);
    expect(changes.some((c) => c.source === 'other')).toBe(false);
  });

  it('hand-written overrides name existing reports that byValue sends to other', () => {
    const byId = new Map(reportsOf(human).map((r) => [r.id, r]));
    for (const [id, category] of Object.entries(HUMAN_BY_REPORT)) {
      const report = byId.get(id);
      expect(report, id).toBeDefined();
      expect(byValue(report!.category)).toBe('other');
      expect(isListCategory(category)).toBe(true);
    }
  });

  it('never mutates the loaded dataset', () => {
    const before = JSON.stringify(synthetic);
    applyCategoryMap(synthetic, () => 'electronics');
    expect(JSON.stringify(synthetic)).toBe(before);
  });
});
