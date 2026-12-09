import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

const { splitMatches, signalLabel, pointsLabel, barPercent, weakerToggleLabel } = await import('../lib/match-display.ts');

describe('splitMatches', () => {
  it('groups by the server strong flag and keeps the API order in each group', () => {
    const items = [
      { id: 'a', score: 90, strong: true },
      { id: 'b', score: 30, strong: false },
      { id: 'c', score: 31, strong: true },
      { id: 'd', score: 5, strong: false },
    ];
    const { likely, weaker } = splitMatches(items);
    assert.deepEqual(likely.map((m) => m.id), ['a', 'c']);
    assert.deepEqual(weaker.map((m) => m.id), ['b', 'd']);
  });

  it('trusts the flag, not the score, so the threshold lives in one place (the API)', () => {
    const { likely } = splitMatches([{ id: 'x', score: 99, strong: false }]);
    assert.equal(likely.length, 0);
  });

  it('handles no matches, only strong and only weaker', () => {
    assert.deepEqual(splitMatches([]), { likely: [], weaker: [] });
    assert.equal(splitMatches([{ strong: true }]).weaker.length, 0);
    assert.equal(splitMatches([{ strong: false }]).likely.length, 0);
  });
});

describe('match breakdown display', () => {
  it('labels every signal the API sends, and passes unknown ones through', () => {
    assert.deepEqual(
      ['text', 'category', 'attributes', 'location', 'time'].map(signalLabel),
      ['Description', 'Category', 'Colour and brand', 'Location', 'Date'],
    );
    assert.equal(signalLabel('future-signal'), 'future-signal');
  });

  it('shows points out of the weight with at most one decimal', () => {
    assert.equal(pointsLabel({ points: 35, weight: 35 }), '35 of 35');
    assert.equal(pointsLabel({ points: 12.5, weight: 25 }), '12.5 of 25');
    assert.equal(pointsLabel({ points: 28.37, weight: 35 }), '28.4 of 35');
    assert.equal(pointsLabel({ points: 0, weight: 10 }), '0 of 10');
  });

  it('bar width is the share of the signal weight, clamped to 0..100', () => {
    assert.equal(barPercent({ points: 12.5, weight: 25 }), 50);
    assert.equal(barPercent({ points: 0, weight: 10 }), 0);
    assert.equal(barPercent({ points: 15, weight: 15 }), 100);
    assert.equal(barPercent({ points: 5, weight: 0 }), 0);
  });

  it('the weaker toggle says how many and whether it opens or closes', () => {
    assert.equal(weakerToggleLabel(1, false), 'Show 1 weaker match');
    assert.equal(weakerToggleLabel(4, false), 'Show 4 weaker matches');
    assert.equal(weakerToggleLabel(4, true), 'Hide 4 weaker matches');
  });
});
