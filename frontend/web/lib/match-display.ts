// Pure helpers for showing lost-and-found matches. The API decides which matches are strong
// (score >= its display threshold, project.md §12); the UI only groups them.

export type MatchSignal = 'text' | 'category' | 'attributes' | 'location' | 'time';
export type MatchBreakdown = { signal: MatchSignal; weight: number; points: number; explanation: string };

/** Splits matches into likely (strong) and weaker ones, keeping the API's order within each. */
export function splitMatches<T extends { strong: boolean }>(items: readonly T[]): { likely: T[]; weaker: T[] } {
  return { likely: items.filter((m) => m.strong), weaker: items.filter((m) => !m.strong) };
}

export const SIGNAL_LABEL: Record<MatchSignal, string> = {
  text: 'Description',
  category: 'Category',
  attributes: 'Colour and brand',
  location: 'Location',
  time: 'Date',
};

export const signalLabel = (signal: string) => SIGNAL_LABEL[signal as MatchSignal] ?? signal;

const trim = (value: number) => (Number.isInteger(value) ? String(value) : value.toFixed(1).replace(/\.0$/, ''));

/** "28 of 35": the points a signal earned out of its weight, at most one decimal. */
export const pointsLabel = (b: Pick<MatchBreakdown, 'points' | 'weight'>) => `${trim(b.points)} of ${b.weight}`;

/** Bar width for a signal, 0 to 100 (percent of its own weight). */
export const barPercent = (b: Pick<MatchBreakdown, 'points' | 'weight'>) =>
  b.weight > 0 ? Math.max(0, Math.min(100, Math.round((b.points / b.weight) * 100))) : 0;

export const weakerToggleLabel = (count: number, open: boolean) =>
  `${open ? 'Hide' : 'Show'} ${count} weaker ${count === 1 ? 'match' : 'matches'}`;
