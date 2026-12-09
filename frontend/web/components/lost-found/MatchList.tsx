'use client';

import Link from 'next/link';
import { useId, useState } from 'react';
import PhotoThumbnails from './PhotoThumbnails';
import { reportMeta, type Match } from '../../lib/lost-found-api';
import { barPercent, pointsLabel, signalLabel, splitMatches, weakerToggleLabel } from '../../lib/match-display';

/**
 * Matches for the reporter's own open report: strong ones as "Likely matches", the rest behind a
 * collapsed toggle (project.md §12; the server decides which are strong). Each card explains its
 * score signal by signal behind "Why this match?". The score is a similarity score, not a
 * probability, so it is shown after the title and kept less prominent than the grouping.
 */
export default function MatchList({ items }: { items: Match[] }) {
  const { likely, weaker } = splitMatches(items);
  const [showWeaker, setShowWeaker] = useState(false);
  const weakerId = useId();

  if (items.length === 0) return <p className="mt-2 text-sm text-slate-500">No likely matches found yet.</p>;

  return (
    <div className="mt-3 space-y-4">
      <div>
        <h3 className="text-sm font-semibold text-slate-900">Likely matches</h3>
        {likely.length === 0 ? (
          <p className="mt-1 text-sm text-slate-500">No likely matches yet.</p>
        ) : (
          <ul className="mt-2 space-y-3">
            {likely.map((match) => <MatchCard key={match.report.id} match={match} />)}
          </ul>
        )}
      </div>

      {weaker.length > 0 && (
        <div>
          <button
            type="button"
            aria-expanded={showWeaker}
            aria-controls={weakerId}
            onClick={() => setShowWeaker((open) => !open)}
            className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm font-medium text-slate-700 hover:bg-slate-50"
          >
            {weakerToggleLabel(weaker.length, showWeaker)}
          </button>
          <ul id={weakerId} hidden={!showWeaker} className="mt-2 space-y-3">
            {weaker.map((match) => <MatchCard key={match.report.id} match={match} muted />)}
          </ul>
        </div>
      )}
    </div>
  );
}

function MatchCard({ match, muted = false }: { match: Match; muted?: boolean }) {
  return (
    <li className={`rounded-lg p-3 ${muted ? 'border border-slate-200 bg-white text-slate-600' : 'bg-slate-50'}`}>
      <p className={muted ? 'font-medium text-slate-700' : 'font-medium text-slate-900'}>
        <Link href={`/lost-found/${match.report.id}`} className="hover:text-emerald-800 hover:underline">{match.report.title}</Link>
      </p>
      <p className="text-xs text-slate-500">Match score: {match.score}/100</p>
      <p className="mt-1 text-sm text-slate-600">{reportMeta(match.report)}</p>
      <PhotoThumbnails photos={match.report.photos} title={match.report.title} size="h-16 w-16" />
      <details className="mt-2">
        <summary className="cursor-pointer text-sm font-medium text-emerald-800">Why this match?</summary>
        <ul className="mt-2 space-y-2">
          {match.breakdown.map((b) => (
            <li key={b.signal}>
              <p className="flex items-baseline justify-between gap-3 text-sm">
                <span className="font-medium text-slate-700">{signalLabel(b.signal)}</span>
                <span className="text-xs text-slate-500">{pointsLabel(b)} points</span>
              </p>
              {/* The bar repeats the points above, so screen readers skip it. */}
              <div aria-hidden="true" className="mt-1 h-1.5 rounded-full bg-slate-200">
                <div className={`h-1.5 rounded-full ${muted ? 'bg-slate-400' : 'bg-emerald-600'}`} style={{ width: `${barPercent(b)}%` }} />
              </div>
              <p className="mt-1 text-xs text-slate-500">{b.explanation}</p>
            </li>
          ))}
        </ul>
      </details>
    </li>
  );
}
