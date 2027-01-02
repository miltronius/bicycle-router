import { useMemo, useState } from 'react';
import type { RefObject } from 'react';
import type { Route } from '../types';
import type { TrackerState } from '../lib/live';
import { findClimbs, remainingAscent } from '../lib/live';
import { nextTurns, parseTurns } from '../lib/turns';
import { estimateRide } from '../lib/physics';
import type { RiderSettings } from '../lib/physics';
import type { GeoFix } from '../hooks/useGeolocation';
import type { PoiOnRoute } from '../App';
import { POI_BY_ID } from '../lib/poi';
import type { Poi, PoiCategory } from '../lib/poi';
import { formatDistance } from '../lib/geo';
import type { LiveView } from './MapView';

interface Props {
  route: Route;
  tracker: TrackerState;
  fix: GeoFix | null;
  rider: RiderSettings;
  pois: PoiOnRoute[];
  rerouting: boolean;
  notice: string | null;
  view: LiveView;
  following: boolean;
  /** Minutes between route updates from the current position; 0 = off. */
  updateMin: number;
  destination: string;
  hudRef: RefObject<HTMLDivElement | null>;
  onViewChange: (v: LiveView) => void;
  onUpdateMinChange: (m: number) => void;
  onUpdateNow: () => void;
  poiCats: PoiCategory[];
  onPoiCatsChange: (c: PoiCategory[]) => void;
  onAddPoi: (p: Poi) => void;
  onStop: () => void;
  onRecenter: () => void;
}

const QUICK: PoiCategory[] = ['water', 'repair', 'food', 'toilets', 'charging', 'shop'];
const UPDATE_OPTIONS = [0, 1, 2, 5, 10];
const VIEWS: [LiveView, string][] = [['nav', '▲ Navigate'], ['overview', '⤢ Overview']];

export default function LiveHUD({
  route, tracker, fix, rider, pois, rerouting, notice, view, following, updateMin, destination, hudRef, poiCats,
  onViewChange, onUpdateMinChange, onUpdateNow, onPoiCatsChange, onAddPoi, onStop, onRecenter,
}: Props) {
  const [more, setMore] = useState(false);
  const total = route.cum[route.cum.length - 1] ?? route.summary.lengthM;
  const remaining = Math.max(0, total - tracker.distAlong);
  const climbs = useMemo(() => findClimbs(route.profilePoints), [route.profilePoints]);
  const est = useMemo(() => estimateRide(route.profilePoints, rider), [route.profilePoints, rider]);

  const turns = useMemo(() => parseTurns(route.data, route.cum), [route.data, route.cum]);
  const { next, then } = nextTurns(turns, tracker.distAlong);
  const toNext = next ? next.dist - tracker.distAlong : remaining;

  const speedKmh = tracker.speed !== null ? tracker.speed * 3.6 : null;
  // ETA: blend the model with the rider's actual moving average once they've ridden a bit
  const modelKmh = est.avgKmh || 18;
  const actualKmh = tracker.movingMs > 60000 ? (tracker.ridden / (tracker.movingMs / 1000)) * 3.6 : null;
  const etaKmh = actualKmh ? 0.6 * actualKmh + 0.4 * modelKmh : modelKmh;
  const etaSec = remaining / (etaKmh / 3.6);
  const eta = new Date(Date.now() + etaSec * 1000);
  const climbLeft = remainingAscent(route.profilePoints, tracker.distAlong);

  const nextClimb = climbs.find(c => c.end > tracker.distAlong);
  const ahead = pois.filter(p => p.distAlong > tracker.distAlong - 20);
  const offRoute = tracker.offRouteSince !== null;
  const status = offRoute ? (rerouting ? '⟳ Recalculating route…' : `⚠ Off route · ${Math.round(tracker.offset)} m away`) : null;
  // `ridden` keeps counting across route updates, unlike the distance along the current route
  const progress = tracker.ridden + remaining > 0 ? tracker.ridden / (tracker.ridden + remaining) : 0;

  const toggleCat = (c: PoiCategory) => {
    if (!poiCats.includes(c)) onPoiCatsChange([...poiCats, c]);
  };

  return (
    <div className="md:fixed md:z-[700] md:top-3 md:right-3 md:w-[380px] md:flex md:flex-col md:gap-2">
      {view === 'nav' && (
        <div className="turn-banner fixed z-[700] top-2 left-2 right-2 md:static bg-ink text-paper rounded-2xl shadow-card p-3.5 flex items-center gap-3.5" aria-live="polite">
          <svg viewBox="0 0 24 24" width="40" height="40" className="shrink-0" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round"
               style={{ transform: `rotate(${!offRoute && next ? next.angle : 0}deg)` }} aria-hidden="true">
            {offRoute ? <path d="M12 4v10M12 19v.5" /> : <path d="M12 20V4M5.5 10.5 12 4l6.5 6.5" />}
          </svg>
          <div className="min-w-0">
            <div className="font-mono text-[22px] font-medium leading-tight">
              {offRoute ? 'Off route' : toNext < 15 ? 'Now' : formatDistance(toNext)}
            </div>
            <div className="text-[14px] truncate">
              {offRoute ? (rerouting ? 'Recalculating…' : `${Math.round(tracker.offset)} m from the route`)
                : next ? <>{next.label}{then && <span className="opacity-60"> · then {then.label.toLowerCase()}</span>}</>
                : toNext < 15 ? `You’ve arrived at ${destination}` : `to ${destination}`}
            </div>
          </div>
        </div>
      )}
      <div ref={hudRef} className="live-hud fixed z-[700] left-2 right-2 bottom-2 md:static bg-ink text-paper rounded-2xl shadow-card p-3.5 max-h-[60vh] overflow-y-auto">
        {view === 'overview' && status && (
          <div className="mb-2 px-2.5 py-1.5 rounded-md bg-alpine text-paper font-mono text-[11px] tracking-wide">{status}</div>
        )}
        <div className="grid grid-cols-4 gap-2 text-center">
          <Stat value={speedKmh !== null ? speedKmh.toFixed(0) : '–'} unit="km/h" label="speed" big />
          <Stat value={formatDistance(remaining).split(' ')[0]} unit={formatDistance(remaining).split(' ')[1]} label="to go" big />
          <Stat value={eta.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })} unit="" label="arrive" big />
          <Stat value={String(Math.round(climbLeft))} unit="m ↑" label="climb left" big />
        </div>

        {/* Progress bar */}
        <div className="mt-3 h-1.5 bg-[rgba(255,255,255,0.15)] rounded-full overflow-hidden">
          <div className="h-full rounded-full transition-all" style={{ width: `${Math.min(100, progress * 100)}%`, background: route.color }} />
        </div>

        {more && <>
        {/* Next notable */}
        <div className="mt-2.5 flex flex-col gap-1 font-mono text-[11px] text-[rgba(244,239,230,0.85)]">
          {nextClimb && (
            <div>
              ⛰ {nextClimb.start > tracker.distAlong
                ? `Climb in ${formatDistance(nextClimb.start - tracker.distAlong)}: `
                : 'Climbing: '}
              {formatDistance(nextClimb.end - nextClimb.start)} at {(nextClimb.avgGrade * 100).toFixed(0)}% (+{Math.round(nextClimb.gain)} m)
            </div>
          )}
          {ahead.slice(0, 2).map(p => (
            <div key={p.id} className="flex items-center gap-2">
              <span className="flex-1 truncate">{POI_BY_ID[p.category].icon} {p.name} in {formatDistance(Math.max(0, p.distAlong - tracker.distAlong))}</span>
              <button onClick={() => onAddPoi(p)} className="px-1.5 py-0.5 rounded border border-[rgba(244,239,230,0.3)] hover:bg-paper hover:text-ink cursor-pointer">+ stop</button>
            </div>
          ))}
        </div>

        {/* Find closest (#10) */}
        <div className="mt-2.5 flex flex-wrap gap-1">
          {QUICK.map(c => {
            const next = ahead.find(p => p.category === c);
            return (
              <button
                key={c}
                onClick={() => (next ? onAddPoi(next) : toggleCat(c))}
                title={next ? `Add ${next.name} as a stop` : `Search for ${POI_BY_ID[c].label}`}
                className="font-mono text-[10px] px-2 py-1 rounded-full bg-[rgba(255,255,255,0.1)] hover:bg-[rgba(255,255,255,0.2)] cursor-pointer"
              >
                {POI_BY_ID[c].icon} {next ? formatDistance(next.distAlong - tracker.distAlong) : poiCats.includes(c) ? '—' : 'find'}
              </button>
            );
          })}
        </div>

        {/* Periodic route update from the current position */}
        <div className="mt-3 flex flex-wrap items-center gap-1 font-mono text-[10px]" role="group" aria-label="Update route automatically">
          <span className="opacity-70 mr-1">Update route every</span>
          {UPDATE_OPTIONS.map(m => (
            <button key={m} onClick={() => onUpdateMinChange(m)} aria-pressed={updateMin === m}
                    className={`px-2 py-1 rounded-full cursor-pointer ${updateMin === m ? 'bg-paper text-ink' : 'bg-[rgba(255,255,255,0.1)] hover:bg-[rgba(255,255,255,0.2)]'}`}>
              {m === 0 ? 'off' : `${m} min`}
            </button>
          ))}
          <button onClick={onUpdateNow} disabled={!fix || rerouting}
                  className="px-2 py-1 rounded-full border border-[rgba(244,239,230,0.3)] hover:bg-paper hover:text-ink cursor-pointer disabled:opacity-40">⟳ now</button>
        </div>
        </>}

        <div className="mt-3 flex gap-1 p-1 rounded-lg bg-[rgba(255,255,255,0.08)]" role="group" aria-label="Map view">
          {VIEWS.map(([v, label]) => (
            <button key={v} onClick={() => onViewChange(v)} aria-pressed={view === v}
                    className={`flex-1 py-2 rounded-md font-mono text-[11px] tracking-[0.08em] cursor-pointer ${view === v ? 'bg-paper text-ink' : 'hover:bg-[rgba(255,255,255,0.1)]'}`}>
              {label}
            </button>
          ))}
        </div>
        <div className="mt-2 flex gap-2">
          {!following && <button onClick={onRecenter} className="flex-1 py-2.5 rounded-lg bg-via font-mono text-[11px] uppercase tracking-[0.1em] cursor-pointer">◎ Recenter</button>}
          <button onClick={() => setMore(m => !m)} aria-expanded={more} className="flex-1 py-2.5 rounded-lg bg-[rgba(255,255,255,0.12)] font-mono text-[11px] uppercase tracking-[0.1em] cursor-pointer">{more ? '▾ Less' : '▴ More'}</button>
          <button onClick={onStop} className="flex-1 py-2.5 rounded-lg bg-alpine font-mono text-[11px] uppercase tracking-[0.1em] cursor-pointer">■ End ride</button>
        </div>
        {(!fix || notice) && (
          <p className="mt-2 font-mono text-[10px] text-[rgba(244,239,230,0.7)]" role="status">{notice ?? 'Waiting for GPS… (allow location access)'}</p>
        )}
      </div>
    </div>
  );
}

function Stat({ value, unit, label, big }: { value: string; unit: string; label: string; big?: boolean }) {
  return (
    <div>
      <div className={`font-mono ${big ? 'text-[20px]' : 'text-[15px]'} font-medium leading-tight`}>
        {value}<span className="text-[10px] font-normal opacity-70 ml-0.5">{unit}</span>
      </div>
      <div className="font-mono text-[8.5px] tracking-[0.15em] uppercase opacity-60">{label}</div>
    </div>
  );
}
