// Lost-and-found category labels (lib/lost-found-api.ts). npm test.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

const { CATEGORIES, categoryLabel, reportMeta } = await import('../lib/lost-found-api.ts');

describe('lost-and-found categories', () => {
  it('offers the 13 list values the API accepts, ending with other', () => {
    assert.deepEqual(CATEGORIES.map((c) => c.value), [
      'electronics', 'id-cards', 'keys', 'wallets', 'bags', 'clothing', 'eyewear',
      'watches-jewellery', 'bottles-containers', 'books-stationery', 'documents', 'umbrellas', 'other',
    ]);
  });

  it('shows the label for a list value and any other value as it is', () => {
    assert.equal(categoryLabel('bottles-containers'), 'Bottles and lunch boxes');
    assert.equal(categoryLabel('umbrellas'), 'Umbrellas');
    assert.equal(categoryLabel('Something else'), 'Something else');
  });

  it('uses the label in the report summary line', () => {
    const meta = reportMeta({ category: 'id-cards', color: 'blue', brand: null, location: 'Library', itemDate: '2026-10-01', itemDateTo: null });
    assert.equal(meta, 'ID and cards · Blue · Library · 2026-10-01');
  });
});
