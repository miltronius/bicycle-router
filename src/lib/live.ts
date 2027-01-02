// Live mode (#6): pure tracking logic — snap fixes to the route, measure
// real movement (ignoring GPS / Wi-Fi jitter), detect off-route, decide when to
// refresh the route, and find what's coming next.

import { bearing, haversine, pointAtDistance, snapToLine } from './geo';
import type { ElevationPoint, Point } from '../types';

export const OFF_ROUTE_M = 40;
export const OFF_ROUTE_MS = 8000;

/** Shortest displacement (m) that counts as movement, even with a perfect fix. */
const MIN_MOVE_M = 10;
/** Below this (m/s) the rider is standing still or drifting. */
const MIN_SPEED = 1;
/** Above this (m/s, 90 km/h) a position change is a location jump, not riding. */
const MAX_SPEED = 25;
/** Device-reported speed (m/s) treated as standing still. */
const STILL_SPEED = 0.5;
/** Give up waiting for a move after this long and measure from here instead. */
const ANCHOR_MAX_MS = 60000;
/** Without a confirmed move for this long, show 0 km/h. */
const SPEED_STALE_MS = 10000;

export interface Fix {
  lat: number;
  lng: number;
  accuracy: number;
  timestamp: number;
  /** m/s from the device; null / undefined when unknown (e.g. laptops). */
  speed?: number | null;
  heading?: number | null;
  altitude?: number | null;
}

/** Elevation with its source — GPS and map heights use different zero levels. */
export interface Ele { v: number; src: 'route' | 'gps' }

interface Spot { p: number[]; t: number; accuracy: number; ele: Ele | null }
interface Move { from: Spot; to: Spot; d: number; dt: number; heading: number }

export interface TrackerState {
  segIdx: number | undefined;
  distAlong: number;
  offset: number;
  offRouteSince: number | null;
  /** Recorded ride: [lon, lat] + timestamps (ms) + elevation per point. */
  track: number[][];
  times: number[];
  eles: (Ele | null)[];
  /** Time (ms) and distance (m) of confirmed movement only. */
  movingMs: number;
  ridden: number;
  /** Current speed (m/s); null before the first fix. */
  speed: number | null;
  /** Travel direction (° from north); null until known. */
  course: number | null;
  // Movement detection internals
  anchor: Spot | null;
  /** A move waiting for a second one in a similar direction to confirm it. */
  pending: Move | null;
  lastMove: Move | null;
}

export function initialTracker(): TrackerState {
  return {
    segIdx: undefined, distAlong: 0, offset: 0, offRouteSince: null,
    track: [], times: [], eles: [], movingMs: 0, ridden: 0, speed: null, course: null,
    anchor: null, pending: null, lastMove: null,
  };
}

const angleDiff = (a: number, b: number) => Math.abs(((a - b + 540) % 360) - 180);

type Movement = Pick<TrackerState, 'anchor' | 'pending' | 'lastMove' | 'track' | 'times' | 'eles' | 'movingMs' | 'ridden'>;

/**
 * Distance and time only count once the position has left the uncertainty radius
 * of the last anchor, at a plausible speed, and a second move confirms the
 * direction. A device on a desk jumps around its true position, so its "moves"
 * are too short, too fast, or reverse straight away.
 */
function trackMovement(s: TrackerState, here: Spot, deviceSpeed: number | null): Movement {
  const { anchor, pending, lastMove, track, times, eles, movingMs, ridden } = s;
  const same: Movement = { anchor, pending, lastMove, track, times, eles, movingMs, ridden };
  const restart: Movement = { ...same, anchor: here, pending: null, lastMove: null };
  if (!anchor) return restart;
  const dt = here.t - anchor.t;
  if (dt <= 0) return same;
  if (deviceSpeed !== null && deviceSpeed < STILL_SPEED) return restart;

  const d = haversine(anchor.p, here.p);
  if (d < Math.max(MIN_MOVE_M, anchor.accuracy + here.accuracy)) return dt > ANCHOR_MAX_MS ? restart : same;
  const v = d / (dt / 1000);
  if (v > MAX_SPEED) return same;      // outlier — wait for the next fix
  if (v < MIN_SPEED) return restart;   // drift

  const move: Move = { from: anchor, to: here, d, dt, heading: bearing(anchor.p, here.p) };
  const previous = pending ?? lastMove;
  if (!previous || angleDiff(previous.heading, move.heading) > 90) {
    return { ...same, anchor: here, pending: move, lastMove: null };
  }
  const out: Movement = { ...same, anchor: here, pending: null, lastMove: move, track: [...track], times: [...times], eles: [...eles] };
  for (const m of pending ? [pending, move] : [move]) {
    for (const spot of [m.from, m.to]) {
      if (out.times.length && spot.t <= out.times[out.times.length - 1]) continue;
      out.track.push(spot.p); out.times.push(spot.t); out.eles.push(spot.ele);
    }
    out.ridden += m.d;
    out.movingMs += m.dt;
  }
  return out;
}

export function updateTracker(s: TrackerState, fix: Fix, coords: number[][], cum: number[]): TrackerState {
  const p = [fix.lng, fix.lat];
  // Search near the last match first; fall back to the full line if we seem lost.
  let snap = snapToLine(p, coords, cum, s.segIdx, 300);
  if (!snap || snap.offset > OFF_ROUTE_M * 2) snap = snapToLine(p, coords, cum) ?? snap;
  const tolerance = Math.max(OFF_ROUTE_M, fix.accuracy);
  const off = !!snap && snap.offset > tolerance;
  const distAlong = snap && !off ? snap.distAlong : s.distAlong;

  const routeEle = !off && snap ? pointAtDistance(coords, cum, distAlong)[2] : undefined;
  const ele: Ele | null = routeEle !== undefined ? { v: routeEle, src: 'route' }
    : fix.altitude != null ? { v: fix.altitude, src: 'gps' } : null;
  const deviceSpeed = fix.speed ?? null;
  const moved = trackMovement(s, { p, t: fix.timestamp, accuracy: fix.accuracy, ele }, deviceSpeed);

  const last = moved.lastMove;
  const speed = deviceSpeed ?? (last && fix.timestamp - last.to.t <= SPEED_STALE_MS ? last.d / (last.dt / 1000) : 0);

  // On the route, face along it unless the rider is clearly going the other way.
  const gpsHeading = fix.heading != null && deviceSpeed !== null && deviceSpeed > MIN_SPEED ? fix.heading : last?.heading ?? null;
  const total = cum[cum.length - 1] ?? 0;
  // Measured over a stretch around the rider, so a small jog doesn't swing the map
  const ahead = Math.min(total, distAlong + 35);
  const routeHeading = snap && !off && ahead - distAlong > 5
    ? bearing(pointAtDistance(coords, cum, distAlong - 15), pointAtDistance(coords, cum, ahead)) : null;
  const course = routeHeading !== null && (gpsHeading === null || angleDiff(routeHeading, gpsHeading) < 100)
    ? routeHeading : gpsHeading ?? s.course;

  return {
    segIdx: snap?.segIdx,
    distAlong,
    offset: snap?.offset ?? 0,
    offRouteSince: off ? (s.offRouteSince ?? fix.timestamp) : null,
    speed, course,
    ...moved,
  };
}

/** Match the last known position to a new route geometry (after a reroute or a new stop). */
export function rematch(s: TrackerState, fix: Pick<Fix, 'lat' | 'lng' | 'accuracy'> | null, coords: number[][], cum: number[]): TrackerState {
  const snap = fix && snapToLine([fix.lng, fix.lat], coords, cum);
  const on = !!fix && !!snap && snap.offset <= Math.max(OFF_ROUTE_M, fix.accuracy);
  return { ...s, segIdx: on ? snap.segIdx : undefined, distAlong: on ? snap.distAlong : 0, offset: snap?.offset ?? 0, offRouteSince: null };
}

export function shouldReroute(s: TrackerState, now: number): boolean {
  return s.offRouteSince !== null && now - s.offRouteSince >= OFF_ROUTE_MS;
}

/** Where and when the live route was last calculated from the rider's position. */
export interface RouteOrigin { lat: number; lng: number; t: number }

export const REROUTE_COOLDOWN_MS = 30000;
const REROUTE_MIN_MOVE_M = 50;
const REFRESH_MIN_MOVE_M = 100;
const REFRESH_MIN_REMAINING_M = 200;

/**
 * Should the route be recalculated from the current position?
 * 'off-route' after leaving the line, 'interval' every `intervalMs` (0 = never).
 * Both need the rider to have actually moved since the last calculation, so a
 * parked device doesn't keep querying BRouter.
 */
export function rerouteReason(s: TrackerState, fix: Fix, last: RouteOrigin | null, intervalMs: number, remainingM: number): 'off-route' | 'interval' | null {
  const since = last ? fix.timestamp - last.t : Infinity;
  const moved = last ? haversine([last.lng, last.lat], [fix.lng, fix.lat]) - fix.accuracy : Infinity;
  if (shouldReroute(s, fix.timestamp)) return since >= REROUTE_COOLDOWN_MS && moved >= REROUTE_MIN_MOVE_M ? 'off-route' : null;
  if (intervalMs > 0 && since >= intervalMs && moved >= REFRESH_MIN_MOVE_M && remainingM > REFRESH_MIN_REMAINING_M) return 'interval';
  return null;
}

/**
 * Stops still ahead of the rider. Stops are matched in order, so a loop that
 * ends where it started keeps its destination.
 */
export function remainingStops(pts: Point[], coords: number[][], cum: number[], distAlong: number): Point[] {
  let from = 0;
  const ahead = pts.slice(1, -1).filter(p => {
    const s = snapToLine([p.lng, p.lat], coords.slice(from), cum.slice(from));
    if (!s) return true;
    from += s.segIdx;
    return s.distAlong > distAlong + 30;
  });
  return [...ahead, pts[pts.length - 1]];
}

/** Climb (m) with the same 10 m hysteresis BRouter uses, ignoring jumps between sources. */
export function trackAscent(eles: (Ele | null)[]): number | null {
  let gain = 0, low = 0;
  let src: Ele['src'] | null = null;
  let known = 0;
  for (const e of eles) {
    if (!e) { src = null; continue; }
    if (e.src !== src) { src = e.src; low = e.v; continue; }
    known++;
    if (e.v < low) low = e.v;
    else if (e.v - low >= 10) { gain += e.v - low; low = e.v; }
  }
  return known > 0 ? gain : null;
}

/** Share (0–1) of the ridden track that stayed within `tolerance` metres of the plan. */
export function shareOnPlan(track: number[][], plan: number[][], planCum: number[], tolerance = OFF_ROUTE_M): number {
  let on = 0, total = 0;
  for (let i = 1; i < track.length; i++) {
    const a = track[i - 1], b = track[i];
    const d = haversine(a, b);
    const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    total += d;
    if ((snapToLine(mid, plan, planCum)?.offset ?? Infinity) <= tolerance) on += d;
  }
  return total > 0 ? on / total : 0;
}

/** Positive elevation gain (m) remaining after `fromDist`. */
export function remainingAscent(profile: ElevationPoint[], fromDist: number): number {
  let gain = 0;
  for (let i = 1; i < profile.length; i++) {
    if (profile[i].distance <= fromDist) continue;
    const prev = profile[i - 1];
    const startEle = prev.distance >= fromDist ? prev.elevation
      : prev.elevation + (profile[i].elevation - prev.elevation) * ((fromDist - prev.distance) / (profile[i].distance - prev.distance || 1));
    const diff = profile[i].elevation - startEle;
    if (diff > 0) gain += diff;
  }
  return gain;
}

export interface Climb { start: number; end: number; gain: number; avgGrade: number }

/**
 * Find sustained climbs: stretches ≥ minLen m averaging ≥ minGrade.
 * Uses the profile points directly (BRouter message rows are already coarse).
 */
export function findClimbs(profile: ElevationPoint[], minGrade = 0.04, minLen = 300): Climb[] {
  const climbs: Climb[] = [];
  let i = 0;
  while (i < profile.length - 1) {
    // Extend while each step is uphill-ish (≥ 1 %), then test the aggregate
    let j = i;
    while (j < profile.length - 1) {
      const a = profile[j], b = profile[j + 1];
      const g = (b.elevation - a.elevation) / Math.max(1, b.distance - a.distance);
      if (g < 0.01) break;
      j++;
    }
    if (j > i) {
      const len = profile[j].distance - profile[i].distance;
      const gain = profile[j].elevation - profile[i].elevation;
      if (len >= minLen && gain / len >= minGrade) {
        climbs.push({ start: profile[i].distance, end: profile[j].distance, gain, avgGrade: gain / len });
      }
      i = j;
    } else {
      i++;
    }
  }
  return climbs;
}
