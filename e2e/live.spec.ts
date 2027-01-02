import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';

// Live mode with a scripted GPS: fixes carry their own timestamps, so a
// half-hour ride takes a second. With VITE_MOCK=1 the "Fastest" route is a
// straight line from A to B with turns at vertices 12, 30 and 45 (of 60).
const A = { lat: 47.3773, lng: 8.5374 }, B = { lat: 47.2752, lng: 8.4528 };
const LENGTH_M = 13000;
const T0 = Date.UTC(2027, 0, 2, 9);

interface FixOpts { accuracy?: number; east?: number }

type GpsWindow = { pushFix: (f: unknown) => void };

/** Put the rider `m` metres along the route, `sec` seconds into the ride. */
async function fix(page: Page, m: number, sec: number, { accuracy = 5, east = 0 }: FixOpts = {}) {
  const t = m / LENGTH_M;
  await page.evaluate(async f => {
    (window as unknown as GpsWindow).pushFix(f);
    // Let React process this fix before the next one arrives
    await new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r())));
  }, {
    timestamp: T0 + sec * 1000,
    coords: {
      latitude: A.lat + (B.lat - A.lat) * t, longitude: A.lng + (B.lng - A.lng) * t + east / 75300,
      accuracy, speed: null, heading: null, altitude: null, altitudeAccuracy: null,
    },
  });
}

async function startRide(page: Page) {
  await page.goto('/?wp=47.37730,8.53740~Start|47.27520,8.45280~End&p=fastbike');
  await expect(page.locator('.route-card.active')).toContainText('Fastest');
  await page.getByRole('button', { name: '▶ Start ride', exact: true }).click();
  await expect(page.locator('.live-hud')).toBeVisible();
}

const rotation = (page: Page) => page.locator('.leaflet-container').evaluate(el => (el as HTMLElement).style.transform);

test.beforeEach(async ({ page }) => {
  await page.route(/tile|wmts|arcgisonline|basemaps|waymarkedtrails/, r => r.abort());
  await page.addInitScript(() => {
    const watchers = new Map<number, (p: unknown) => void>();
    let id = 0;
    Object.defineProperty(navigator, 'geolocation', { value: {
      watchPosition: (ok: (p: unknown) => void) => { watchers.set(++id, ok); return id; },
      clearWatch: (i: number) => watchers.delete(i),
    } });
    (window as unknown as GpsWindow).pushFix = f => watchers.forEach(w => w(f));
  });
});

test('a laptop on a desk records no ride', async ({ page }) => {
  await startRide(page);
  const jumps = [0, 41, 41, 0, 38, 0];
  for (let i = 0; i < jumps.length; i++) await fix(page, jumps[i], i * 2, { accuracy: 35 });
  await expect(page.locator('.live-hud')).toContainText('0km/h');
  await page.getByRole('button', { name: '■ End ride' }).click();
  const dialog = page.getByRole('dialog', { name: 'Ride summary' });
  await expect(dialog).toContainText('No movement recorded');
  await expect(dialog.getByRole('button', { name: 'Save GPX' })).toHaveCount(0);
});

test('navigate view turns the map heading-up and announces turns; overview shows the whole route', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  await startRide(page);
  for (let i = 0; i <= 5; i++) await fix(page, 1000 + i * 50, i * 10);
  await expect(page.locator('.turn-banner')).toContainText('Turn right');
  await expect(page.locator('.nav-arrow')).toBeVisible();
  await expect(page.locator('.live-hud')).toContainText('18km/h');
  expect(await rotation(page)).toMatch(/rotate\(15\d/); // the route heads south-south-west (~209°)

  await page.getByRole('button', { name: '⤢ Overview' }).click();
  await expect(page.locator('.nav-arrow')).toHaveCount(0);
  expect(await rotation(page)).toBe('');
  await page.waitForTimeout(600); // zoom animation
  const map = (await page.locator('.area-map').boundingBox())!;
  const hud = (await page.locator('.live-hud').boundingBox())!;
  for (const el of [page.locator('.marker-pin.b'), page.locator('.user-dot')]) {
    const box = (await el.boundingBox())!;
    expect(box.x).toBeGreaterThan(map.x);
    expect(box.y).toBeGreaterThan(map.y);
    expect(box.y + box.height).toBeLessThan(map.y + map.height);
    const underHud = box.x + box.width > hud.x && box.x < hud.x + hud.width && box.y + box.height > hud.y && box.y < hud.y + hud.height;
    expect(underHud).toBe(false);
  }
  expect(errors).toEqual([]);
});

test('dragging the map pauses following until Recenter', async ({ page }) => {
  await startRide(page);
  for (let i = 0; i <= 3; i++) await fix(page, 1000 + i * 50, i * 10);
  await expect(page.locator('.nav-arrow')).toBeVisible();
  const map = (await page.locator('.area-map').boundingBox())!;
  const x = map.x + map.width * 0.3, y = map.y + map.height * 0.45;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 60, y + 40, { steps: 5 });
  await page.mouse.up();
  await expect(page.locator('.nav-arrow')).toHaveCount(0);
  await page.getByRole('button', { name: '◎ Recenter' }).click();
  await expect(page.locator('.nav-arrow')).toBeVisible();
});

test('updates the route on the interval, then compares planned and ridden', async ({ page }) => {
  await startRide(page);
  await page.getByRole('button', { name: '▴ More' }).click();
  await page.getByRole('button', { name: '2 min', exact: true }).click();
  // 5 m/s along the route; the update is due at 120 s
  for (let s = 0; s <= 110; s += 10) await fix(page, s * 5, s);
  const startPin = () => page.locator('.leaflet-marker-icon', { has: page.locator('.marker-pin.a') }).getAttribute('title');
  expect(await startPin()).toBe('Start');
  await fix(page, 600, 120);
  await expect.poll(startPin).toBe('My position');
  await expect(page.locator('.live-hud')).not.toContainText('Recalculating');
  for (let s = 130; s <= 200; s += 10) await fix(page, s * 5, s);

  // Leave the route: the detour counts as ridden, but not as on plan
  for (let i = 1; i <= 8; i++) await fix(page, 1000, 200 + i * 10, { east: i * 50 });
  await page.getByRole('button', { name: '■ End ride' }).click();
  const dialog = page.getByRole('dialog', { name: 'Ride summary' });
  await expect(dialog.getByRole('row', { name: /Distance/ })).toContainText('1.4 km');
  await expect(dialog.getByRole('row', { name: /Average/ })).toContainText('18.0 km/h');
  await expect(dialog).toContainText(/7\d% of your ride followed the planned route/);
  await expect(dialog).toContainText(/You stopped .* km before the destination/);
  await dialog.getByRole('button', { name: 'Close' }).click();
  // The original plan is back
  await expect(page).toHaveURL(/wp=47\.37730%2C8\.53740|wp=47\.37730,8\.53740/);
  await expect(page.locator('.route-card')).toHaveCount(5);
});

test('ending the ride while a reroute starts still restores the plan', async ({ page }) => {
  // The reroute runs in a React effect just after the fix, so try the click at several moments around it
  for (let delay = 0; delay < 6; delay++) {
    await startRide(page);
    for (let i = 1; i <= 3; i++) await fix(page, 1000 + i * 50, i * 10);
    await fix(page, 1200, 100, { east: 300 });
    await page.evaluate(async ({ f, delay }) => {
      const end = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('End ride'))!;
      (window as unknown as GpsWindow).pushFix(f);
      const { port1, port2 } = new MessageChannel();
      for (let n = 0; n < delay; n++) await new Promise(r => { port1.onmessage = r; port2.postMessage(0); });
      end.click();
    }, { delay, f: { timestamp: T0 + 110000, coords: { latitude: 47.3675, longitude: 8.5340, accuracy: 5, speed: null, heading: null, altitude: null } } });
    await expect(page.getByRole('dialog', { name: 'Ride summary' })).toBeVisible();
    await expect(page.locator('.route-card')).toHaveCount(5);
    expect(new URL(page.url()).searchParams.get('wp'), `click after ${delay} tasks`).toMatch(/^47\.37730,8\.53740/);
  }
});
