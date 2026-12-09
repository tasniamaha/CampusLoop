// The eval's category layer: maps the frozen sets' free-text categories onto the fixed list
// (LOST_FOUND_CATEGORIES, migration 1793900000000) at load time. The JSON files are never changed.
//
// 1. BY_VALUE: the migration's own table, so a free-text value lands where the migration put the
//    same value in the database. Anything it does not list becomes 'other'.
// 2. A per-report override, only for reports BY_VALUE sends to 'other' (accessories, personal
//    items, others, kitchen): what a user picking from the list would choose for that item.
//    - Hand-written set: HUMAN_BY_REPORT, proposed by AI assistants and accepted by the project
//      owner, not blind (see docs/matching-eval.md).
//    - Synthetic set: SYNTHETIC_BY_KIND, one choice per generator kind, written before the eval
//      was run on the mapped data. Both sides of a match always get the same choice, so it is an
//      upper bound; the lower bound leaves those reports as 'other'.

import { LOST_FOUND_CATEGORIES, type LostFoundCategory } from '../../src/lost-found/lost-found-attributes.js';
import type { EvalDataset, EvalReport } from './types.js';

/**
 * Copied from migration 1793900000000-AddLostFoundCategoryList (CATEGORY_MAP), which cannot be
 * changed to export it. Keys are LOWER(TRIM(category)), as there.
 */
export const MIGRATION_TABLE: Record<Exclude<LostFoundCategory, 'other'>, readonly string[]> = {
  electronics: [
    'electronics', 'electronic', 'electronic devices', 'electronic device', 'devices', 'gadgets',
    'phone', 'phones', 'mobile', 'mobile phone', 'mobile phones', 'laptop', 'laptops', 'charger',
    'chargers', 'calculator', 'calculators', 'audio', 'headphones', 'earphones', 'earbuds', 'storage',
    'usb', 'pen drive',
  ],
  'id-cards': ['id card', 'id cards', 'id', 'card', 'cards', 'student id'],
  keys: ['key', 'keys'],
  wallets: ['wallet', 'wallets', 'purse', 'purses'],
  bags: ['bag', 'bags', 'backpack', 'backpacks'],
  clothing: ['clothing', 'clothes', 'apparel', 'jacket', 'jackets'],
  eyewear: ['eyewear', 'glasses', 'spectacles', 'sunglasses'],
  'watches-jewellery': ['watch', 'watches', 'jewellery', 'jewelry'],
  'bottles-containers': ['bottle', 'bottles', 'water bottle', 'flask', 'lunch box', 'tiffin', 'container', 'containers'],
  'books-stationery': ['book', 'books', 'notebook', 'notebooks', 'stationery'],
  documents: ['document', 'documents', 'papers'],
  umbrellas: ['umbrella', 'umbrellas'],
};

const BY_VALUE = new Map<string, LostFoundCategory>(
  Object.entries(MIGRATION_TABLE).flatMap(([category, raws]) => raws.map((raw) => [raw, category as LostFoundCategory] as const)),
);

/** What the migration would store for a free-text category. */
export function byValue(raw: string): LostFoundCategory {
  return BY_VALUE.get(raw.trim().toLowerCase()) ?? 'other';
}

/**
 * Synthetic set, by generator kind (catalog.ts key): the list category a user would pick for the
 * item. Used only where byValue gives 'other'. Written before the eval was run on mapped data.
 */
export const SYNTHETIC_BY_KIND: Readonly<Record<string, LostFoundCategory>> = {
  phone: 'electronics',
  laptop: 'electronics',
  earbuds: 'electronics',
  headphones: 'electronics',
  charger: 'electronics',
  powerbank: 'electronics',
  calculator: 'electronics',
  usb: 'electronics',
  watch: 'watches-jewellery',
  bottle: 'bottles-containers',
  umbrella: 'umbrellas',
  wallet: 'wallets',
  idcard: 'id-cards',
  keys: 'keys',
  backpack: 'bags',
  tote: 'bags',
  jacket: 'clothing',
  hoodie: 'clothing',
  glasses: 'eyewear',
  sunglasses: 'eyewear',
  notebook: 'books-stationery',
  textbook: 'books-stationery',
  pencilcase: 'books-stationery',
  lunchbox: 'bottles-containers',
};

/**
 * Hand-written set, by report id, for the 16 reports byValue sends to 'other'. Proposed by AI
 * assistants (Claude in chat, Claude Code) that had seen the hand-written results, from title and
 * description only; reviewed and accepted by the project owner. Not blind. Judgement calls:
 * h-f52 (lanyard with keys -> keys) and h-f23 / h-f71 (plastic food containers -> bottles-containers).
 */
export const HUMAN_BY_REPORT: Readonly<Record<string, LostFoundCategory>> = {
  'h-l08': 'eyewear', // Lost glasses
  'h-f62': 'eyewear', // Glasses found
  'h-l02': 'bottles-containers', // Blue Milton water bottle
  'h-f94': 'watches-jewellery', // Bracelet found
  'h-l12': 'bottles-containers', // Tiffin box
  'h-f23': 'bottles-containers', // Food container found (judgement call)
  'h-f52': 'keys', // Lanyard found, with keys (judgement call)
  'h-l16': 'watches-jewellery', // Lost watch
  'h-f56': 'umbrellas', // Folding umbrella found
  'h-f50': 'bottles-containers', // Blue flask found
  'h-f70': 'bottles-containers', // Lunch box found
  'h-f11': 'electronics', // Laptop adapter found in computer lab
  'h-l05': 'umbrellas', // Lost umbrella
  'h-f71': 'bottles-containers', // Food container (judgement call)
  'h-f91': 'eyewear', // Sunglasses found
  'h-f16': 'eyewear', // Found sunglasses
};

export const isListCategory = (value: string): value is LostFoundCategory =>
  (LOST_FOUND_CATEGORIES as readonly string[]).includes(value);

/** Each report's original free-text category and where the map put it. */
export type CategoryChange = { id: string; from: string; to: LostFoundCategory; source: 'value' | 'override' | 'other' };

/**
 * A copy of the dataset with every category mapped: byValue, then `override(report)` for the
 * reports byValue sends to 'other'. Pass no override for the lower bound. Never mutates `dataset`.
 */
export function applyCategoryMap(
  dataset: EvalDataset,
  override?: (report: EvalReport) => LostFoundCategory | undefined,
): { dataset: EvalDataset; changes: CategoryChange[] } {
  const changes: CategoryChange[] = [];
  const map = (report: EvalReport): EvalReport => {
    const mapped = byValue(report.category);
    const chosen = mapped === 'other' ? override?.(report) : undefined;
    const to = chosen ?? mapped;
    changes.push({ id: report.id, from: report.category, to, source: chosen ? 'override' : mapped === 'other' ? 'other' : 'value' });
    return { ...report, category: to };
  };
  return {
    dataset: {
      ...dataset,
      pool: dataset.pool.map(map),
      queries: dataset.queries.map((query) => ({ ...query, report: map(query.report) })),
    },
    changes,
  };
}

/** The override for the hand-written set. */
export const humanOverride = (report: EvalReport) => HUMAN_BY_REPORT[report.id];

/** The override for the synthetic set, from each report's generator kind. */
export const syntheticOverride = (kinds: ReadonlyMap<string, string>) => (report: EvalReport) => {
  const kind = kinds.get(report.id);
  return kind ? SYNTHETIC_BY_KIND[kind] : undefined;
};
