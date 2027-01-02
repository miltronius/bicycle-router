import { describe, it, expect } from 'vitest';
import {
  initialTracker, updateTracker, shouldReroute, remainingAscent, findClimbs, OFF_ROUTE_MS,
  rematch, remainingStops, rerouteReason, shareOnPlan, trackAscent,
} from '../live';
import type { Fix, TrackerState } from '../live';
import { cumulativeDistances, haversine } from '../geo';
import { coords } from './fixture';

const cum = cumulativeDistances(coords);
const fixAt = (lat: number, lng: number, t: number) => ({ lat, lng, accuracy: 5, timestamp: t });

describe('live tracker', () => {
  it('tracks progress and moving distance along the route', () => {
    let s = initialTracker();
    s = updateTracker(s, fixAt(coords[0][1], coords[0][0], 0), coords, cum);
    s = updateTracker(s, fixAt(coords[2][1], coords[2][0], 40000 / 2), coords, cum);
    s = updateTracker(s, fixAt(coords[4][1], coords[4][0], 40000), coords, cum);
    expect(s.distAlong).toBeCloseTo(cum[4], 0);
    expect(s.offRouteSince).toBeNull();
    expect(s.track).toHaveLength(3);
    expect(s.ridden).toBeCloseTo(cum[4], -1);
    expect(s.movingMs).toBe(40000);
  });
  it('flags off-route after the grace period and freezes progress', () => {
    let s = updateTracker(initialTracker(), fixAt(coords[3][1], coords[3][0], 0), coords, cum);
    const farLng = coords[3][0] + 0.002; // ~150 m east
    s = updateTracker(s, fixAt(coords[5][1], farLng, 1000), coords, cum);
    expect(s.offRouteSince).toBe(1000);
    expect(s.distAlong).toBeCloseTo(cum[3], 0);
    expect(shouldReroute(s, 1000 + OFF_ROUTE_MS - 1)).toBe(false);
    expect(shouldReroute(s, 1000 + OFF_ROUTE_MS)).toBe(true);
    s = updateTracker(s, fixAt(coords[6][1], coords[6][0], 2000), coords, cum);
    expect(s.offRouteSince).toBeNull();
  });
});

const ride = (fixes: Fix[], s: TrackerState = initialTracker()) => fixes.reduce((st, f) => updateTracker(st, f, coords, cum), s);
const M_LAT = 1 / 111195; // degrees of latitude per metre
/** A fix `north` / `east` metres from the route start. */
const at = (north: number, east: number, t: number, extra: Partial<Fix> = {}): Fix =>
  ({ lat: coords[0][1] + north * M_LAT, lng: coords[0][0] + (east * M_LAT) / Math.cos((47.38 * Math.PI) / 180), accuracy: 5, timestamp: t, speed: null, ...extra });

describe('movement detection', () => {
  it('ignores a laptop jumping between Wi-Fi positions (the 148 km/h bug)', () => {
    // 41 m in one second, then standing still
    const s = ride([at(0, 0, 0, { accuracy: 35 }), at(41, 0, 1000, { accuracy: 35 }), at(41, 0, 5000, { accuracy: 35 }), at(0, 0, 9000, { accuracy: 35 })]);
    expect(s.ridden).toBe(0);
    expect(s.movingMs).toBe(0);
    expect(s.speed).toBe(0);
    expect(s.track).toHaveLength(0);
  });
  it('ignores jumps back and forth even when they exceed the reported accuracy', () => {
    const fixes = Array.from({ length: 60 }, (_, i) => at(i % 2 ? 90 : 0, 0, i * 10000, { accuracy: 20 }));
    expect(ride(fixes).ridden).toBe(0);
  });
  it('ignores noise around a fixed spot for ten minutes', () => {
    // Deterministic pseudo-random jitter of up to ±12 m at 10 m reported accuracy
    let seed = 7;
    const rnd = () => { seed = (seed * 16807) % 2147483647; return (seed / 2147483647 - 0.5) * 24; };
    expect(ride(Array.from({ length: 600 }, (_, i) => at(rnd(), rnd(), i * 1000, { accuracy: 10 }))).ridden).toBe(0);
  });
  it('trusts a device that reports standing still', () => {
    expect(ride([0, 1, 2, 3].map(i => at(i * 30, 0, i * 5000, { speed: 0 }))).ridden).toBe(0);
  });
  it.each([2, 5, 12])('measures a steady ride at %i m/s without double counting', v => {
    const s = ride(Array.from({ length: 121 }, (_, i) => at(i * v, 0, i * 1000)));
    expect(s.ridden / (v * 120)).toBeGreaterThan(0.9);
    expect(s.ridden / (v * 120)).toBeLessThan(1.01);
    expect(s.ridden / (s.movingMs / 1000)).toBeCloseTo(v, 1);
    expect(s.speed).toBeCloseTo(v, 1);
  });
  it('skips a single outlier mid-ride', () => {
    const s = ride(Array.from({ length: 61 }, (_, i) => at(i * 5, i === 30 ? 400 : 0, i * 1000)));
    expect(s.ridden).toBeGreaterThan(270);
    expect(s.ridden).toBeLessThan(305);
  });
  it('faces along the route, or the way the rider actually moves', () => {
    expect(ride([at(100, 0, 0)]).course).toBeCloseTo(0, 0);
    const back = ride(Array.from({ length: 10 }, (_, i) => at(300 - i * 15, 0, i * 3000)));
    expect(back.course).toBeCloseTo(180, 0);
  });
});

describe('live route updates', () => {
  const origin = { lat: coords[0][1], lng: coords[0][0], t: 0 };
  const MIN = 60000;
  it('updates on the interval once the rider has moved', () => {
    const s = initialTracker();
    expect(rerouteReason(s, at(500, 0, 5 * MIN), origin, 5 * MIN, 1500)).toBe('interval');
    expect(rerouteReason(s, at(500, 0, 4 * MIN), origin, 5 * MIN, 1500)).toBeNull();
    expect(rerouteReason(s, at(20, 0, 9 * MIN), origin, 5 * MIN, 1500)).toBeNull();
    expect(rerouteReason(s, at(500, 0, 9 * MIN), origin, 0, 1500)).toBeNull();
    expect(rerouteReason(s, at(500, 0, 9 * MIN), origin, 5 * MIN, 100)).toBeNull();
  });
  it('reroutes off the line, but not repeatedly from the same spot', () => {
    const s = { ...initialTracker(), offRouteSince: 0 };
    expect(rerouteReason(s, at(0, 200, 10000), null, 0, 1500)).toBe('off-route');
    expect(rerouteReason(s, at(0, 20, 10 * MIN), origin, 5 * MIN, 1500)).toBeNull();
    expect(rerouteReason(s, at(0, 200, 10 * MIN), origin, 0, 1500)).toBe('off-route');
  });
  it('rematch starts the new route at the rider and clears off-route', () => {
    const s = rematch({ ...initialTracker(), distAlong: 1800, offRouteSince: 5 }, at(200, 0, 0), coords, cum);
    expect(s.distAlong).toBeCloseTo(200, 0);
    expect(s.offRouteSince).toBeNull();
  });
  it('remainingStops drops passed stops but always keeps the destination', () => {
    const p = (i: number, name: string) => ({ lat: coords[i][1], lng: coords[i][0], name });
    expect(remainingStops([p(0, 'A'), p(5, 'B'), p(15, 'C'), p(20, 'D')], coords, cum, cum[8]).map(x => x.name)).toEqual(['C', 'D']);
    // Out and back: the destination is also the start
    const loop = [...coords, ...coords.slice(0, -1).reverse()];
    expect(remainingStops([p(0, 'Home'), p(20, 'Top'), p(0, 'Home')], loop, cumulativeDistances(loop), cum[10]).map(x => x.name)).toEqual(['Top', 'Home']);
  });
});

describe('planned vs ridden', () => {
  const r = (v: number) => ({ v, src: 'route' as const });
  const g = (v: number) => ({ v, src: 'gps' as const });
  it('trackAscent ignores small wobbles and jumps between height sources', () => {
    expect(trackAscent([r(400), r(405), r(402), r(412), r(430), r(420), r(436)])).toBe(46);
    expect(trackAscent([r(400), g(450), g(452), r(401)])).toBe(0);
    expect(trackAscent([null, null])).toBeNull();
  });
  it('shareOnPlan measures how much of the ride followed the plan', () => {
    const off = (i: number) => [coords[i][0] + 0.003, coords[i][1]];
    expect(shareOnPlan(coords, coords, cum)).toBe(1);
    const half = shareOnPlan([...coords.slice(0, 11), ...[11, 12, 13, 14, 15, 16, 17, 18, 19, 20].map(off)], coords, cum);
    expect(half).toBeGreaterThan(0.4);
    expect(half).toBeLessThan(0.6);
    expect(haversine(coords[11], off(11))).toBeGreaterThan(200);
  });
});

describe('profile helpers', () => {
  const prof = [0, 200, 400, 600, 800, 1000].map((d, i) => ({ distance: d, elevation: [400, 410, 430, 450, 450, 440][i], lat: 0, lon: 0 }));
  it('remainingAscent interpolates the current position', () => {
    expect(remainingAscent(prof, 0)).toBe(50);
    expect(remainingAscent(prof, 300)).toBeCloseTo(30, 5);
    expect(remainingAscent(prof, 700)).toBe(0);
  });
  it('findClimbs finds the sustained climb', () => {
    const c = findClimbs(prof, 0.04, 300);
    expect(c).toHaveLength(1);
    expect(c[0]).toMatchObject({ start: 0, end: 600, gain: 50 });
  });
});
