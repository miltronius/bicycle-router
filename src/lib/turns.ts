// Turn instructions for live navigation, from BRouter's `voicehints` table.

import type { BRouterGeoJSON } from '../types';

export interface Turn {
  /** Distance along the route (m). */
  dist: number;
  label: string;
  /** Arrow rotation in degrees: 0 = straight on, negative = left. */
  angle: number;
}

// BRouter command index → label + arrow angle. 1 (continue) and 12/16 are not turns.
const COMMANDS: Record<number, [string, number]> = {
  2:  ['Turn left', -90],
  3:  ['Slight left', -45],
  4:  ['Sharp left', -135],
  5:  ['Turn right', 90],
  6:  ['Slight right', 45],
  7:  ['Sharp right', 135],
  8:  ['Keep left', -30],
  9:  ['Keep right', 30],
  10: ['Make a U-turn', 180],
  11: ['Make a U-turn', 180],
  15: ['Make a U-turn', 180],
  17: ['Exit left', -45],
  18: ['Exit right', 45],
};

export function parseTurns(geojson: BRouterGeoJSON, cum: number[]): Turn[] {
  const turns: Turn[] = [];
  for (const [idx, cmd, exit, , angle] of geojson.features[0].properties.voicehints ?? []) {
    const dist = cum[idx];
    if (dist === undefined) continue;
    if (cmd === 13 || cmd === 14) {
      turns.push({ dist, label: exit ? `Roundabout, exit ${Math.abs(exit)}` : 'Roundabout', angle: Math.max(-135, Math.min(135, angle ?? 0)) });
    } else if (COMMANDS[cmd]) {
      turns.push({ dist, label: COMMANDS[cmd][0], angle: COMMANDS[cmd][1] });
    }
  }
  return turns;
}

/** The next turn, plus the one after it when it follows within `thenWithin` metres. */
export function nextTurns(turns: Turn[], distAlong: number, thenWithin = 60): { next: Turn | null; then: Turn | null } {
  const i = turns.findIndex(t => t.dist > distAlong - 5);
  if (i < 0) return { next: null, then: null };
  const then = turns[i + 1];
  return { next: turns[i], then: then && then.dist - turns[i].dist <= thenWithin ? then : null };
}
