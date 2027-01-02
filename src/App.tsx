import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { DEFAULT_POINT_A, DEFAULT_POINT_B, DEFAULT_PROFILE_KEYS, PROFILES, SIMPLE_MAP_ID } from './constants';
import type { Point, HoverLatLng, Route } from './types';
import MapView from './components/MapView';
import type { ColorBy, LiveView } from './components/MapView';
import Sidebar from './components/Sidebar';
import ElevationPanel from './components/ElevationPanel';
import LiveHUD from './components/LiveHUD';
import RideSummary from './components/RideSummary';
import type { FinishedRide, RidePlan } from './components/RideSummary';
import { useRoutes } from './hooks/useRoutes';
import { useGeolocation } from './hooks/useGeolocation';
import { useWakeLock } from './hooks/useWakeLock';
import { reverseGeocode } from './services/geocode';
import { fetchPoisAlong } from './services/overpass';
import { decodeState, encodeState, inBounds } from './lib/url';
import { load, save } from './lib/storage';
import { formatLatLng, pointAtDistance, snapToLine } from './lib/geo';
import { DEFAULT_RIDER, estimateRide } from './lib/physics';
import type { RiderSettings } from './lib/physics';
import { POI_CATEGORIES } from './lib/poi';
import type { Poi, PoiCategory } from './lib/poi';
import { initialTracker, rematch, remainingStops, rerouteReason, updateTracker } from './lib/live';
import type { RouteOrigin, TrackerState } from './lib/live';

export type PaceMode = 'brouter' | 'mine';
export interface PoiOnRoute extends Poi { distAlong: number; offset: number }

function initialWaypoints(): (Point | null)[] {
  const fromUrl = decodeState(window.location.search).waypoints;
  if (fromUrl) return fromUrl;
  const last = load<Point[] | null>('zv.waypoints', null);
  if (Array.isArray(last) && last.length >= 2 && last.every(w => w && inBounds(w.lat, w.lng))) return last;
  return [DEFAULT_POINT_A, DEFAULT_POINT_B];
}

export default function App() {
  const urlState = useMemo(() => decodeState(window.location.search), []);

  // ── Planning state ──────────────────────────────────────────────
  const [waypoints, setWaypoints]   = useState<(Point | null)[]>(initialWaypoints);
  const [profileKeys, setProfileKeys] = useState<string[]>(() => {
    const keys = load<string[]>('zv.profiles', DEFAULT_PROFILE_KEYS).filter(k => PROFILES.some(p => p.key === k));
    return keys.length ? keys : DEFAULT_PROFILE_KEYS;
  });
  const [preferredProfile, setPreferredProfile] = useState<string | undefined>(urlState.profile);
  const [activeRouteIdx, setActiveRouteIdx] = useState(0);
  const [rider, setRider]           = useState<RiderSettings>(() => load('zv.rider', DEFAULT_RIDER));
  const [paceMode, setPaceMode]     = useState<PaceMode>(() => load<PaceMode>('zv.pace', 'mine'));
  const [colorBy, setColorBy]       = useState<ColorBy>('profile');
  const [baseMap, setBaseMap]       = useState<string>(() => urlState.map ?? load('zv.basemap', 'auto'));
  const [overlays, setOverlays]     = useState<string[]>(() => load<string[]>('zv.overlays', []));
  const [poiCats, setPoiCats]       = useState<PoiCategory[]>(() =>
    load<PoiCategory[]>('zv.poicats', POI_CATEGORIES.filter(c => c.default).map(c => c.id)));
  const [pois, setPois]             = useState<Poi[]>([]);
  const [poiStatus, setPoiStatus]   = useState<'idle' | 'loading' | 'error'>('idle');

  // ── UI state ────────────────────────────────────────────────────
  const [hoverLatLng, setHoverLatLng] = useState<HoverLatLng | null>(null);
  const [flashMsg, setFlashMsg]     = useState<string | null>(null);
  const [sidebarWidth, setSidebarWidth] = useState(340);
  const [elevationHeight, setElevationHeight] = useState(170);
  const [mobileSheetOpen, setMobileSheetOpen] = useState(false);

  // ── Location & live mode ────────────────────────────────────────
  const [locating, setLocating]     = useState(false);
  const [recenterNonce, setRecenterNonce] = useState(0);
  const [live, setLive]             = useState(false);
  const [liveProfile, setLiveProfile] = useState<string | null>(null);
  const [tracker, setTracker]       = useState<TrackerState>(initialTracker);
  const [liveView, setLiveView]     = useState<LiveView>('nav');
  const [following, setFollowing]   = useState(true); // false after the rider pans the map away
  const [updateMin, setUpdateMin]   = useState<number>(() => load('zv.liveUpdate', 5)); // 0 = off
  const [ridePlan, setRidePlan]     = useState<RidePlan | null>(null);
  const [finishedRide, setFinishedRide] = useState<FinishedRide | null>(null);
  /** Where the live route was last calculated from. */
  const routeOriginRef = useRef<RouteOrigin | null>(null);
  const hudRef = useRef<HTMLDivElement>(null);
  /** Flips synchronously on start/stop: a reroute effect still pending when the ride ends must not replace the restored plan. */
  const ridingRef = useRef(false);

  const { fix, error: geoError } = useGeolocation(locating || live);
  useWakeLock(live);

  const effectiveProfiles = live && liveProfile ? [liveProfile] : profileKeys;
  const { routes, loading, error } = useRoutes(waypoints, effectiveProfiles, live);

  const activeRoute: Route | null = routes[activeRouteIdx] ?? routes[0] ?? null;

  // Refs mirror state so stable callbacks can read current values without stale closures
  const waypointsRef = useRef(waypoints);
  useEffect(() => { waypointsRef.current = waypoints; }, [waypoints]);

  // Select the preferred profile when a new set of routes arrives
  const preferredRef = useRef(preferredProfile);
  useEffect(() => { preferredRef.current = preferredProfile; }, [preferredProfile]);
  useEffect(() => {
    const i = routes.findIndex(r => r.key === preferredRef.current);
    setActiveRouteIdx(i >= 0 ? i : 0);
  }, [routes]);

  // ── Persistence & shareable URL (#8) ────────────────────────────
  useEffect(() => { save('zv.rider', rider); }, [rider]);
  useEffect(() => { save('zv.pace', paceMode); }, [paceMode]);
  useEffect(() => { save('zv.profiles', profileKeys); }, [profileKeys]);
  useEffect(() => { save('zv.basemap', baseMap); }, [baseMap]);
  useEffect(() => { save('zv.overlays', overlays); }, [overlays]);
  useEffect(() => { save('zv.poicats', poiCats); }, [poiCats]);
  useEffect(() => { save('zv.liveUpdate', updateMin); }, [updateMin]);
  useEffect(() => {
    if (live) return; // don't spam the URL with live reroutes
    const complete = waypoints.every(Boolean) ? (waypoints as Point[]) : undefined;
    if (complete) save('zv.waypoints', complete);
    const qs = encodeState({ waypoints: complete, profile: activeRoute?.key, map: baseMap !== 'auto' ? baseMap : undefined });
    window.history.replaceState(null, '', `${window.location.pathname}${qs}${window.location.hash}`);
  }, [waypoints, activeRoute?.key, baseMap, live]);

  // Auto-clear flash message after 2.4 s
  useEffect(() => {
    if (!flashMsg) return;
    const t = setTimeout(() => setFlashMsg(null), 2400);
    return () => clearTimeout(t);
  }, [flashMsg]);

  // ── POIs along the active route (#10) ───────────────────────────
  const routeSig = activeRoute?.signature;
  useEffect(() => {
    if (!activeRoute || poiCats.length === 0) { setPois([]); setPoiStatus('idle'); return; }
    const ctrl = new AbortController();
    setPoiStatus('loading');
    // Small delay so quick route switching doesn't fire a query each time
    const t = setTimeout(() => {
      fetchPoisAlong(activeRoute.signature, activeRoute.data.features[0].geometry.coordinates, poiCats, 150, ctrl.signal)
        .then(p => { setPois(p); setPoiStatus('idle'); })
        .catch(e => { if ((e as Error).name !== 'AbortError') setPoiStatus('error'); });
    }, 600);
    return () => { clearTimeout(t); ctrl.abort(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- re-query only when the track or categories change
  }, [routeSig, poiCats]);

  const poisOnRoute = useMemo<PoiOnRoute[]>(() => {
    if (!activeRoute) return [];
    const coords = activeRoute.data.features[0].geometry.coordinates;
    return pois
      .map(p => {
        const s = snapToLine([p.lng, p.lat], coords, activeRoute.cum);
        return { ...p, distAlong: s?.distAlong ?? 0, offset: s?.offset ?? 0 };
      })
      .sort((a, b) => a.distAlong - b.distAlong);
  }, [pois, activeRoute]);

  // ── Waypoint editing ────────────────────────────────────────────
  const setWaypointAt = useCallback((idx: number, p: Point | null) => {
    setWaypoints(w => w.map((x, i) => (i === idx ? p : x)));
  }, []);

  /** Set coordinates now, replace the name when reverse geocoding resolves (if unchanged). */
  const placeWithGeocode = useCallback((idx: number, lat: number, lng: number) => {
    setWaypointAt(idx, { lat, lng, name: formatLatLng(lat, lng) });
    reverseGeocode(lat, lng).then(name =>
      setWaypoints(w => w.map((x, i) => (i === idx && x?.lat === lat && x?.lng === lng ? { ...x, name } : x))),
    );
  }, [setWaypointAt]);

  const handleMapClick = useCallback((lat: number, lng: number) => {
    const idx = waypointsRef.current.findIndex(w => w === null);
    if (idx >= 0) placeWithGeocode(idx, lat, lng);
    else setFlashMsg('All stops set — drag a pin, or add a stop.');
  }, [placeWithGeocode]);

  const handleDragEnd = useCallback((idx: number, lat: number, lng: number) => {
    placeWithGeocode(idx, lat, lng);
  }, [placeWithGeocode]);

  const handleAddStop = useCallback(() => {
    setWaypoints(w => (w.length >= 10 ? w : [...w.slice(0, -1), null, w[w.length - 1]]));
    setFlashMsg('Click the map or search to place the new stop.');
  }, []);

  const handleRemoveStop = useCallback((idx: number) => {
    setWaypoints(w => (w.length > 2 ? w.filter((_, i) => i !== idx) : w.map((x, i) => (i === idx ? null : x))));
  }, []);

  const handleMoveStop = useCallback((idx: number, dir: -1 | 1) => {
    setWaypoints(w => {
      const j = idx + dir;
      if (j < 0 || j >= w.length) return w;
      const c = w.slice();
      [c[idx], c[j]] = [c[j], c[idx]];
      return c;
    });
  }, []);

  const handleReverse = useCallback(() => setWaypoints(w => w.slice().reverse()), []);

  /** Insert a point as a stop at the position matching its distance along the active route. */
  const insertStopAlongRoute = useCallback((p: Point) => {
    const route = activeRoute;
    setWaypoints(w => {
      if (!route || !w.every(Boolean)) return [...w.slice(0, -1), p, w[w.length - 1]];
      const coords = route.data.features[0].geometry.coordinates;
      const along = (q: Point) => snapToLine([q.lng, q.lat], coords, route.cum)?.distAlong ?? 0;
      const d = along(p);
      const pts = w as Point[];
      let at = pts.length - 1;
      for (let i = 1; i < pts.length; i++) if (along(pts[i]) > d) { at = i; break; }
      return [...pts.slice(0, at), p, ...pts.slice(at)];
    });
    setFlashMsg(`Added “${p.name}” as a stop.`);
  }, [activeRoute]);

  const handleAddPoi = useCallback((poi: Poi) => {
    insertStopAlongRoute({ lat: poi.lat, lng: poi.lng, name: poi.name });
  }, [insertStopAlongRoute]);

  // ── My location (#3) ────────────────────────────────────────────
  const handleLocate = useCallback(() => {
    setLocating(true);
    setRecenterNonce(n => n + 1);
  }, []);

  const handleUseLocationAsStart = useCallback(() => {
    if (!fix) return;
    if (!inBounds(fix.lat, fix.lng)) { setFlashMsg('You seem to be outside Switzerland.'); return; }
    setWaypoints(w => [{ lat: fix.lat, lng: fix.lng, name: 'My location' }, ...w.slice(1)]);
  }, [fix]);

  useEffect(() => { if (geoError) setFlashMsg(geoError); }, [geoError]);

  // ── Live mode (#6) ──────────────────────────────────────────────
  const startLive = useCallback((idx: number) => {
    const r = routes[idx];
    if (!r) return;
    const est = estimateRide(r.profilePoints, rider);
    setRidePlan({
      name: r.name,
      distanceM: r.summary.lengthM,
      timeS: paceMode === 'mine' && est.timeS > 0 ? est.timeS : r.summary.timeS,
      ascentM: r.summary.ascentM,
      coords: r.data.features[0].geometry.coordinates,
      cum: r.cum,
      waypoints: waypointsRef.current,
    });
    setActiveRouteIdx(idx);
    setPreferredProfile(r.key);
    setLiveProfile(r.key);
    setTracker(initialTracker());
    routeOriginRef.current = null;
    setLiveView('nav');
    setFollowing(true);
    setFinishedRide(null);
    ridingRef.current = true;
    setLive(true);
    setMobileSheetOpen(false);
  }, [routes, rider, paceMode]);

  const stopLive = useCallback(() => {
    ridingRef.current = false;
    setLive(false);
    setLiveProfile(null);
    if (!ridePlan) return;
    const total = activeRoute?.cum[activeRoute.cum.length - 1] ?? 0;
    setFinishedRide({ tracker, plan: ridePlan, remainingM: Math.max(0, total - tracker.distAlong) });
    setWaypoints(ridePlan.waypoints); // live updates replaced the start — bring the plan back
  }, [tracker, ridePlan, activeRoute]);

  const changeLiveView = useCallback((v: LiveView) => { setLiveView(v); setFollowing(true); }, []);

  // Match the rider to the new geometry when the route changes (reroute / new stop)
  const fixRef = useRef(fix);
  useEffect(() => { fixRef.current = fix; }, [fix]);
  useEffect(() => {
    if (!activeRoute) return;
    setTracker(t => rematch(t, fixRef.current, activeRoute.data.features[0].geometry.coordinates, activeRoute.cum));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only when the track itself changes
  }, [routeSig]);

  // Feed GPS fixes into the tracker
  useEffect(() => {
    if (!live || !fix || !activeRoute) return;
    setTracker(t => updateTracker(t, fix, activeRoute.data.features[0].geometry.coordinates, activeRoute.cum));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- run per fix only
  }, [fix, live]);

  /** Recalculate from the current position through the stops still ahead. */
  const updateLiveRoute = useCallback((message: string) => {
    if (!ridingRef.current || !fix || !activeRoute) return;
    routeOriginRef.current = { lat: fix.lat, lng: fix.lng, t: fix.timestamp };
    const pts = waypointsRef.current.filter(Boolean) as Point[];
    const rest = remainingStops(pts, activeRoute.data.features[0].geometry.coordinates, activeRoute.cum, tracker.distAlong);
    setWaypoints([{ lat: fix.lat, lng: fix.lng, name: 'My position' }, ...rest]);
    setFlashMsg(message);
  }, [fix, activeRoute, tracker.distAlong]);

  // Reroute when off the line, and refresh the route on the chosen interval
  useEffect(() => {
    if (!live || !fix || !activeRoute || loading) return;
    // The interval counts from the first fix, not from the epoch
    const origin = routeOriginRef.current;
    const total = activeRoute.cum[activeRoute.cum.length - 1] ?? 0;
    const reason = rerouteReason(tracker, fix, origin, origin ? updateMin * 60000 : 0, total - tracker.distAlong);
    if (reason) updateLiveRoute(reason === 'off-route' ? 'Off route — recalculating…' : 'Updating route from your position…');
    else if (!origin && tracker.offRouteSince === null) routeOriginRef.current = { lat: fix.lat, lng: fix.lng, t: fix.timestamp };
  }, [tracker, fix, live, activeRoute, loading, updateMin, updateLiveRoute]);

  useEffect(() => {
    if (live && error) setFlashMsg('Couldn’t update the route — keeping the current one.');
  }, [live, error]);

  // While on the route, show the rider on the line rather than at the raw GPS position
  const navPos = useMemo(() => {
    if (!live || !fix) return null;
    if (activeRoute && tracker.segIdx !== undefined && tracker.offRouteSince === null) {
      const [lng, lat] = pointAtDistance(activeRoute.data.features[0].geometry.coordinates, activeRoute.cum, tracker.distAlong);
      return { lat, lng };
    }
    return { lat: fix.lat, lng: fix.lng };
  }, [live, fix, activeRoute, tracker.segIdx, tracker.offRouteSince, tracker.distAlong]);

  // ── Panel resizing (pointer events → mouse + touch + pen) ────────
  const startDrag = useCallback((e: React.PointerEvent, onMove: (dx: number, dy: number) => void) => {
    e.preventDefault();
    const sx = e.clientX, sy = e.clientY;
    const move = (ev: PointerEvent) => onMove(ev.clientX - sx, ev.clientY - sy);
    const up = () => {
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', up);
      document.removeEventListener('pointercancel', up);
    };
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', up);
    document.addEventListener('pointercancel', up);
  }, []);

  const handleSidebarResizeStart = useCallback((e: React.PointerEvent) => {
    const w0 = sidebarWidth;
    startDrag(e, dx => setSidebarWidth(Math.min(600, Math.max(260, w0 + dx))));
  }, [sidebarWidth, startDrag]);

  const handleElevationResizeStart = useCallback((e: React.PointerEvent) => {
    const h0 = elevationHeight;
    startDrag(e, (_dx, dy) => setElevationHeight(Math.min(400, Math.max(80, h0 - dy))));
  }, [elevationHeight, startDrag]);

  const handleSelectRoute = useCallback((idx: number) => {
    setActiveRouteIdx(idx);
    if (routes[idx]) setPreferredProfile(routes[idx].key);
  }, [routes]);

  const handleCopyLink = useCallback(() => {
    void navigator.clipboard?.writeText(window.location.href).then(
      () => setFlashMsg('Link copied to clipboard.'),
      () => setFlashMsg('Could not copy — use the address bar.'),
    );
  }, []);

  // Derived status text for the mode indicator in the sidebar
  const modeText = useMemo<string | null>(() => {
    if (flashMsg) return flashMsg;
    const idx = waypoints.findIndex(w => w === null);
    if (idx === 0) return 'Click the map to set your starting point';
    if (idx === waypoints.length - 1) return 'Now click to set your destination';
    if (idx > 0) return `Click the map to place stop ${String.fromCharCode(65 + idx)}`;
    return null;
  }, [waypoints, flashMsg]);

  return (
    <div
      className={`app${live ? ` is-live live-${liveView}` : ''}`}
      style={{
        '--sidebar-width':   `${sidebarWidth}px`,
        '--elevation-height': `${elevationHeight}px`,
      } as React.CSSProperties}
    >
      <Sidebar
        waypoints={waypoints}
        routes={routes}
        activeRouteIdx={activeRouteIdx}
        loading={loading}
        error={error}
        modeText={modeText}
        mobileSheetOpen={mobileSheetOpen}
        rider={rider}
        paceMode={paceMode}
        profileKeys={profileKeys}
        colorBy={colorBy}
        baseMap={baseMap}
        overlays={overlays}
        poiCats={poiCats}
        poisOnRoute={poisOnRoute}
        poiStatus={poiStatus}
        hasFix={!!fix}
        onSetWaypoint={setWaypointAt}
        onRemoveStop={handleRemoveStop}
        onMoveStop={handleMoveStop}
        onAddStop={handleAddStop}
        onReverse={handleReverse}
        onUseLocation={handleUseLocationAsStart}
        onLocate={handleLocate}
        onCopyLink={handleCopyLink}
        onSelectRoute={idx => { handleSelectRoute(idx); setMobileSheetOpen(false); }}
        onStartLive={startLive}
        onRiderChange={setRider}
        onPaceModeChange={setPaceMode}
        onProfileKeysChange={setProfileKeys}
        onColorByChange={setColorBy}
        onBaseMapChange={setBaseMap}
        onOverlaysChange={setOverlays}
        onPoiCatsChange={setPoiCats}
        onAddPoi={handleAddPoi}
        onHoverPoi={p => setHoverLatLng(p ? { lat: p.lat, lon: p.lng } : null)}
        onMobileOpen={() => setMobileSheetOpen(true)}
        onMobileClose={() => setMobileSheetOpen(false)}
      />
      <div className="sidebar-resize-handle" onPointerDown={handleSidebarResizeStart} />
      {/* Mobile backdrop — tapping the map while the sheet is open closes it */}
      {mobileSheetOpen && (
        <div className="fixed inset-0 z-299 md:hidden" onClick={() => setMobileSheetOpen(false)} />
      )}
      {/* Mobile bottom controls — hidden on desktop, when the sheet is open, and in live mode */}
      {!mobileSheetOpen && !live && (
        routes.length > 0 ? (
          <button
            onClick={() => setMobileSheetOpen(true)}
            className="fixed bottom-5 left-4 z-200 md:hidden flex items-center gap-2 bg-paper border border-line-soft rounded-full pl-2.5 pr-4 py-2 shadow-card cursor-pointer"
          >
            <span className="w-3 h-3 rounded-full shrink-0" style={{ background: activeRoute?.color }} />
            <span className="font-mono text-[11px] tracking-[0.12em] text-ink">{activeRoute?.name}</span>
          </button>
        ) : (
          <button
            onClick={() => setMobileSheetOpen(true)}
            className="fixed bottom-5 left-1/2 -translate-x-1/2 z-200 md:hidden bg-ink text-paper font-mono text-[11px] tracking-[0.15em] uppercase px-5 py-3 rounded-full shadow-card hover:bg-alpine transition-colors cursor-pointer flex items-center gap-2"
          >
            <svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor"><path d="M1 4h14v1.5H1zm0 4h14v1.5H1zm0 4h9v1.5H1z"/></svg>
            Plan route
          </button>
        )
      )}
      <MapView
        waypoints={waypoints}
        routes={routes}
        activeRoute={activeRoute}
        activeRouteIdx={activeRouteIdx}
        hoverLatLng={hoverLatLng}
        colorBy={colorBy}
        baseMap={live && liveView === 'nav' ? SIMPLE_MAP_ID : baseMap}
        overlays={overlays}
        pois={poisOnRoute}
        userFix={fix}
        recenterNonce={recenterNonce}
        live={live}
        camera={live && following ? liveView : 'free'}
        navPos={navPos}
        course={tracker.course}
        hudRef={hudRef}
        onUserPan={() => setFollowing(false)}
        onMapClick={handleMapClick}
        onDragEnd={handleDragEnd}
        onRouteClick={handleSelectRoute}
        onLocate={handleLocate}
        onAddPoi={handleAddPoi}
      />
      {live && activeRoute && (
        <LiveHUD
          route={activeRoute}
          tracker={tracker}
          fix={fix}
          rider={rider}
          pois={poisOnRoute}
          rerouting={loading}
          notice={flashMsg}
          view={liveView}
          following={following}
          updateMin={updateMin}
          destination={waypoints[waypoints.length - 1]?.name ?? 'destination'}
          hudRef={hudRef}
          onViewChange={changeLiveView}
          onUpdateMinChange={setUpdateMin}
          onUpdateNow={() => updateLiveRoute('Updating route from your position…')}
          poiCats={poiCats}
          onPoiCatsChange={setPoiCats}
          onAddPoi={handleAddPoi}
          onStop={stopLive}
          onRecenter={() => setFollowing(true)}
        />
      )}
      {finishedRide && !live && (
        <RideSummary ride={finishedRide} onClose={() => setFinishedRide(null)} />
      )}
      <ElevationPanel
        route={activeRoute}
        rider={rider}
        progressDist={live ? tracker.distAlong : null}
        onHoverChange={setHoverLatLng}
        onResizeStart={handleElevationResizeStart}
      />
    </div>
  );
}
