import { useMemo } from 'react';
import type { Point } from '../types';
import { shareOnPlan, trackAscent } from '../lib/live';
import type { TrackerState } from '../lib/live';
import { toGPX, downloadText } from '../lib/gpx';
import { formatDistance, formatDuration } from '../lib/geo';

/** The route as it was when the ride started — live updates don't change it. */
export interface RidePlan {
  name: string;
  distanceM: number;
  timeS: number;
  ascentM: number;
  coords: number[][];
  cum: number[];
  waypoints: (Point | null)[];
}

export interface FinishedRide { tracker: TrackerState; plan: RidePlan; remainingM: number }

interface Props { ride: FinishedRide; onClose: () => void }

const ARRIVED_M = 100;

const kmh = (m: number, s: number) => (s > 0 ? (m / s) * 3.6 : 0);
const signed = (v: number, text: string) => (v > 0 ? `+${text}` : v < 0 ? `−${text}` : '±0');

export default function RideSummary({ ride, onClose }: Props) {
  const { tracker, plan, remainingM } = ride;
  const moved = tracker.track.length > 1;
  const sec = tracker.movingMs / 1000;
  const ascent = useMemo(() => trackAscent(tracker.eles), [tracker.eles]);
  const onPlan = useMemo(() => shareOnPlan(tracker.track, plan.coords, plan.cum), [tracker.track, plan]);

  const planKmh = kmh(plan.distanceM, plan.timeS), rideKmh = kmh(tracker.ridden, sec);
  const dKm = Math.round((tracker.ridden - plan.distanceM) / 100) / 10;
  const dMin = Math.round((sec - plan.timeS) / 60);
  const dKmh = Math.round((rideKmh - planKmh) * 10) / 10;
  const dAscent = ascent === null ? 0 : Math.round(ascent - plan.ascentM);
  const rows: [label: string, planned: string, ridden: string, diff: string][] = [
    ['Distance', `${(plan.distanceM / 1000).toFixed(1)} km`, `${(tracker.ridden / 1000).toFixed(1)} km`, signed(dKm, `${Math.abs(dKm).toFixed(1)} km`)],
    ['Moving time', formatDuration(plan.timeS), formatDuration(sec), signed(dMin, formatDuration(Math.abs(dMin) * 60))],
    ['Average', `${planKmh.toFixed(1)} km/h`, `${rideKmh.toFixed(1)} km/h`, signed(dKmh, Math.abs(dKmh).toFixed(1))],
    ['Climb', `${plan.ascentM} m`, ascent === null ? '–' : `${Math.round(ascent)} m`, ascent === null ? '' : signed(dAscent, `${Math.abs(dAscent)} m`)],
  ];

  const save = () => {
    const stamp = new Date(tracker.times[0] ?? Date.now()).toISOString().slice(0, 16).replace(/[:T]/g, '-');
    downloadText(`zurichvelo-ride-${stamp}.gpx`, toGPX(`Ride · ${plan.name}`, tracker.track, { times: tracker.times }));
  };
  return (
    <div className="fixed inset-0 z-[800] flex items-center justify-center bg-[rgba(28,31,38,0.35)] p-4" onClick={onClose}>
      <div className="bg-paper rounded-2xl shadow-card p-6 w-full max-w-md" onClick={e => e.stopPropagation()} role="dialog" aria-label="Ride summary">
        <div className="font-mono text-[10px] tracking-[0.18em] uppercase text-ink-muted mb-1">Ride finished</div>
        {moved ? (
          <>
            <h3 className="font-display text-[24px] tracking-tight mb-3">Nice <em className="italic text-alpine">ride</em>.</h3>
            <table className="w-full font-mono text-[12.5px] mb-4">
              <thead>
                <tr className="text-[9px] uppercase text-ink-muted text-right">
                  <td />
                  <th className="font-normal pb-1.5">Planned</th><th className="font-normal pb-1.5">Ridden</th><th className="font-normal pb-1.5">Diff</th>
                </tr>
              </thead>
              <tbody>
                {rows.map(([label, planned, ridden, diff]) => (
                  <tr key={label} className="border-t border-line-soft text-right">
                    <th scope="row" className="py-2 text-left font-normal text-[11px] text-ink-soft">{label}</th>
                    <td className="text-ink-soft">{planned}</td>
                    <td className="font-medium">{ridden}</td>
                    <td className="text-[11px] text-ink-muted">{diff}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="mb-5 text-[12px] text-ink-soft">
              {Math.round(onPlan * 100)}% of your ride followed the planned route ({plan.name}).
              {remainingM > ARRIVED_M && ` You stopped ${formatDistance(remainingM)} before the destination.`}
            </p>
          </>
        ) : (
          <>
            <h3 className="font-display text-[24px] tracking-tight mb-2">No movement recorded</h3>
            <p className="mb-5 text-[13px] text-ink-soft">Your position didn’t really change, so there’s nothing to compare with the plan.</p>
          </>
        )}
        <div className="flex gap-2">
          {moved && <button onClick={save} className="flex-1 bg-ink text-paper font-mono text-[11px] tracking-[0.15em] uppercase px-4 py-2.5 rounded hover:bg-alpine cursor-pointer">Save GPX</button>}
          <button onClick={onClose} className="flex-1 border border-line font-mono text-[11px] tracking-[0.15em] uppercase px-4 py-2.5 rounded hover:bg-paper-2 cursor-pointer">Close</button>
        </div>
        {moved && <p className="mt-3 text-[11px] text-ink-muted">Your track stays on this device unless you save it.</p>}
      </div>
    </div>
  );
}
