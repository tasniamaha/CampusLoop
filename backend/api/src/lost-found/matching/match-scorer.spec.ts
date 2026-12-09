import { describe, expect, it } from 'vitest';
import {
  isStrongMatch, MATCH_LIMIT, MATCH_WEIGHTS, MIN_MATCH_SCORE, rankMatches, scoreCandidates, signalFractions, timeFraction,
  type MatchableReport,
} from './match-scorer.js';

const base: MatchableReport = {
  id: 'lost', type: 'lost', title: 'Lost water bottle', description: 'Steel bottle with a dent on the lid',
  category: 'bottles-containers', location: 'Central Library', itemDate: '2026-10-10', itemDateTo: null,
  color: null, brand: null, createdAt: '2026-10-10T12:00:00Z',
};
const found = (overrides: Partial<MatchableReport> = {}): MatchableReport => ({
  ...base, id: 'found', type: 'found', title: 'Found water bottle', createdAt: '2026-10-11T09:00:00Z', ...overrides,
});
const signal = (query: MatchableReport, candidate: MatchableReport, name: string) =>
  scoreCandidates(query, [candidate])[0].breakdown.find((b) => b.signal === name)!;

describe('match scorer', () => {
  it('uses the production weights 35/25/15/15/10', () => {
    expect(MATCH_WEIGHTS).toEqual({ text: 35, category: 25, attributes: 15, location: 15, time: 10 });
    expect(Object.values(MATCH_WEIGHTS).reduce((a, b) => a + b, 0)).toBe(100);
    expect(MATCH_LIMIT).toBe(20);
  });

  it('reports one breakdown entry per signal whose points add up to the score', () => {
    const [match] = scoreCandidates(base, [found({ color: 'blue', category: 'bags', location: 'library entrance' })]);
    expect(match.breakdown.map((b) => b.signal)).toEqual(['text', 'category', 'attributes', 'location', 'time']);
    for (const b of match.breakdown) {
      expect(b.points).toBeGreaterThanOrEqual(0);
      expect(b.points).toBeLessThanOrEqual(b.weight);
    }
    const sum = match.breakdown.reduce((total, b) => total + b.points, 0);
    expect(Math.abs(sum - match.score)).toBeLessThanOrEqual(1);
  });

  describe('strong (display threshold)', () => {
    it('is 31, and flags exactly the scores at or above it', () => {
      expect(MIN_MATCH_SCORE).toBe(31);
      expect(isStrongMatch(30)).toBe(false);
      expect(isStrongMatch(31)).toBe(true);
      expect(isStrongMatch(32)).toBe(true);
    });

    it('scoreCandidates sets strong from the rounded score', () => {
      const candidates = [
        found(),
        found({ title: 'Umbrella', description: 'Black umbrella', category: 'umbrellas', location: 'Gym', itemDate: '2026-09-01' }),
      ];
      for (const match of scoreCandidates(base, candidates)) expect(match.strong).toBe(match.score >= MIN_MATCH_SCORE);
    });

    it('rankMatches still returns weak matches (score 1 to 30) and drops only score 0', () => {
      // Nothing in common but unknown colour and brand (half of the attribute points): above 0, under 31.
      const weak = found({
        id: 'weak', title: 'Umbrella', description: 'Black umbrella', category: 'umbrellas', location: 'Gym', itemDate: '2026-09-01',
      });
      const [match] = rankMatches(base, [weak]);
      expect(match.candidate.id).toBe('weak');
      expect(match.score).toBeGreaterThan(0);
      expect(match.score).toBeLessThan(MIN_MATCH_SCORE);
      expect(match.strong).toBe(false);
    });
  });

  describe('signalFractions', () => {
    it('weight x fraction gives the breakdown points, signal by signal', () => {
      const candidates = [
        found({ color: 'blue', brand: 'Milton', category: 'bags', location: 'library entrance', itemDate: '2026-10-13' }),
        found({ category: 'other', location: 'somewhere', itemDate: '2026-10-01' }),
        found({ title: 'Umbrella', description: 'Black umbrella', itemDate: '2026-10-10' }),
      ];
      const query = { ...base, color: 'blue', brand: 'milton' };
      const fractions = signalFractions(query, candidates);
      const scored = scoreCandidates(query, candidates);
      fractions.forEach((f, i) => {
        const expected = { ...f, time: timeFraction(f.time) };
        for (const b of scored[i].breakdown) {
          expect(Math.round(MATCH_WEIGHTS[b.signal] * expected[b.signal] * 100) / 100).toBe(b.points);
        }
      });
      expect(fractions.map((f) => f.time)).toEqual([{ kind: 'after', gap: 3 }, { kind: 'before' }, { kind: 'overlap' }]);
    });

    it('timeFraction: 0 before, 1 on overlap, then a linear decay over the given days', () => {
      expect(timeFraction({ kind: 'before' }, 21)).toBe(0);
      expect(timeFraction({ kind: 'overlap' }, 7)).toBe(1);
      expect(timeFraction({ kind: 'after', gap: 7 })).toBe(0);
      expect(timeFraction({ kind: 'after', gap: 7 }, 14)).toBe(0.5);
      expect(timeFraction({ kind: 'after', gap: 21 }, 21)).toBe(0);
      expect(timeFraction({ kind: 'after', gap: 3 }, 21)).toBeCloseTo(1 - 3 / 21, 12);
    });
  });

  describe('text', () => {
    it('gives rare shared words more weight than common ones (smoothed IDF)', () => {
      const query = { ...base, title: 'bottle', description: 'dent' };
      const common = Array.from({ length: 8 }, (_, i) => found({ id: `c${i}`, title: 'bottle', description: `x${i}` }));
      const withDent = found({ id: 'dent', title: 'mug', description: 'dent' });
      const withBottle = found({ id: 'bottle', title: 'bottle', description: 'other' });
      const scored = new Map(scoreCandidates(query, [...common, withDent, withBottle]).map((m) => [m.candidate.id, m]));
      const text = (id: string) => scored.get(id)!.breakdown[0].points;
      expect(text('dent')).toBeGreaterThan(text('bottle'));
    });

    it('scores 0 and explains it when no words are shared, ignoring stopwords', () => {
      const result = signal({ ...base, title: 'the phone', description: 'with a case' }, found({ title: 'the umbrella', description: 'with a handle' }), 'text');
      expect(result).toMatchObject({ points: 0, explanation: 'No description words in common' });
    });

    it('quotes up to three shared words from the public text', () => {
      const result = signal(base, found({ description: 'Steel bottle, dent on the lid' }), 'text');
      expect(result.explanation).toMatch(/^Both mention /);
      expect(result.explanation.replace('Both mention ', '').split(', ').length).toBeLessThanOrEqual(3);
    });
  });

  it('gives full points for the same list category and 0 for a different one, ignoring case and spaces', () => {
    expect(signal(base, found({ category: ' Bottles-Containers ' }), 'category')).toMatchObject({ points: 25, explanation: 'Same category' });
    expect(signal(base, found({ category: 'electronics' }), 'category')).toMatchObject({ points: 0, explanation: 'Different categories' });
  });

  it('treats the category "other" on either side as unknown: half points', () => {
    expect(signal(base, found({ category: 'other' }), 'category')).toMatchObject({ points: 12.5, explanation: 'Category is Other on at least one report' });
    expect(signal({ ...base, category: 'other' }, found(), 'category').points).toBe(12.5);
    expect(signal({ ...base, category: 'other' }, found({ category: 'other' }), 'category').points).toBe(12.5);
  });

  describe('attributes', () => {
    const attrs = (q: Partial<MatchableReport>, c: Partial<MatchableReport>) => signal({ ...base, ...q }, found(c), 'attributes');

    it('gives full points on a match, half when either side is unknown and 0 on a conflict', () => {
      expect(attrs({ color: 'blue', brand: 'Hydro Flask' }, { color: 'Blue', brand: 'hydroflask' }).points).toBe(15);
      expect(attrs({}, {}).points).toBe(7.5);
      expect(attrs({ color: 'blue', brand: 'Milton' }, { color: null, brand: null }).points).toBe(7.5);
      expect(attrs({ color: 'blue', brand: 'Milton' }, { color: 'red', brand: 'Cello' }).points).toBe(0);
      expect(attrs({ color: 'blue', brand: 'Milton' }, { color: 'blue', brand: null }).points).toBe(7.5 + 3.75);
    });

    it('treats the colour "other" as unknown', () => {
      expect(attrs({ color: 'other' }, { color: 'other' }).points).toBe(7.5);
    });

    it('quotes colour and brand in the explanation', () => {
      expect(attrs({ color: 'blue', brand: 'Milton' }, { color: 'blue', brand: 'Milton' }).explanation).toBe('Both blue; both Milton');
      expect(attrs({ color: 'blue', brand: 'Milton' }, { color: 'red', brand: 'Cello' }).explanation)
        .toBe('Different colours (blue and red); different brands (Milton and Cello)');
    });
  });

  describe('location', () => {
    const loc = (a: string, b: string) => signal({ ...base, location: a }, found({ location: b }), 'location');

    it('ignores words such as room, floor, near and the', () => {
      expect(loc('Central Library', 'near the central library, ground floor').points).toBe(15);
    });

    it('keeps hall letters, so Lecture Hall A and B only partly match', () => {
      expect(loc('Lecture Hall A', 'Lecture Hall B').points).toBeCloseTo(15 * (4 / 6), 5);
    });

    it('gives half points when a location has no significant words, 0 when nothing is shared', () => {
      expect(loc('near the room', 'Central Library').points).toBe(7.5);
      expect(loc('Gymnasium', 'Central Library').points).toBe(0);
    });
  });

  describe('time', () => {
    const time = (lost: Partial<MatchableReport>, f: Partial<MatchableReport>) => signal({ ...base, ...lost }, found(f), 'time');

    it('gives full points when the windows overlap', () => {
      expect(time({ itemDate: '2026-10-08', itemDateTo: '2026-10-12' }, { itemDate: '2026-10-12' }).points).toBe(10);
      expect(time({ itemDate: '2026-10-10' }, { itemDate: '2026-10-09', itemDateTo: '2026-10-10' }).points).toBe(10);
    });

    it('decays linearly over 7 days after the lost window ends', () => {
      expect(time({}, { itemDate: '2026-10-11' }).points).toBeCloseTo(10 * (6 / 7), 1);
      expect(time({}, { itemDate: '2026-10-13' }).points).toBeCloseTo(10 * (4 / 7), 1);
      expect(time({}, { itemDate: '2026-10-17' }).points).toBe(0);
    });

    it('gives 0 when the item was found before the lost window starts', () => {
      expect(time({ itemDate: '2026-10-10' }, { itemDate: '2026-10-09' })).toMatchObject({ points: 0, explanation: 'Found before the item was lost' });
    });

    it('reads the lost window from whichever side is lost', () => {
      const foundQuery = { ...base, type: 'found', itemDate: '2026-10-12' };
      const lostCandidate = { ...base, id: 'l', type: 'lost', itemDate: '2026-10-10' };
      expect(signal(foundQuery, lostCandidate, 'time').points).toBeCloseTo(10 * (5 / 7), 1);
      expect(signal({ ...foundQuery, itemDate: '2026-10-09' }, lostCandidate, 'time').points).toBe(0);
    });
  });

  describe('rankMatches', () => {
    it('sorts by score, then newest first, and cuts to the limit', () => {
      const candidates = Array.from({ length: 30 }, (_, i) => found({ id: `f${String(i).padStart(2, '0')}`, createdAt: `2026-10-${String(i + 1).padStart(2, '0')}T00:00:00Z` }));
      candidates.push(found({ id: 'best', color: null, description: base.description, title: base.title }));
      const ranked = rankMatches(base, candidates);
      expect(ranked).toHaveLength(MATCH_LIMIT);
      expect(ranked[0].candidate.id).toBe('best');
      expect(ranked.slice(1, 4).map((m) => m.candidate.id)).toEqual(['f29', 'f28', 'f27']);
    });

    it('drops candidates that score 0', () => {
      const nothing = found({
        title: 'Umbrella', description: 'Folding', category: 'umbrellas', location: 'Gymnasium',
        itemDate: '2026-09-01', color: 'red', brand: 'Cello',
      });
      expect(rankMatches({ ...base, color: 'blue', brand: 'Milton' }, [nothing])).toEqual([]);
    });
  });
});
