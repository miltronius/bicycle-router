import { describe, it, expect } from 'vitest';
import { nextTurns, parseTurns } from '../turns';
import { cumulativeDistances } from '../geo';
import { coords, fixture } from './fixture';

const cum = cumulativeDistances(coords);
const withHints = (voicehints?: number[][]) => {
  const g = structuredClone(fixture);
  g.features[0].properties.voicehints = voicehints;
  return g;
};

describe('turn instructions', () => {
  it('parses BRouter hints and skips "continue"', () => {
    const turns = parseTurns(withHints([[2, 1, 0, 100, 0], [5, 2, 0, 50, -85], [10, 13, 3, 0, 60], [999, 5, 0, 0, 90]]), cum);
    expect(turns.map(t => t.label)).toEqual(['Turn left', 'Roundabout, exit 3']);
    expect(turns[0]).toMatchObject({ dist: cum[5], angle: -90 });
  });
  it('copes with routes without hints', () => {
    expect(parseTurns(withHints(), cum)).toEqual([]);
    expect(nextTurns([], 0)).toEqual({ next: null, then: null });
  });
  it('announces a quick follow-up turn', () => {
    const t = (dist: number) => ({ dist, label: String(dist), angle: 0 });
    const turns = [t(100), t(140), t(500)];
    expect(nextTurns(turns, 0)).toEqual({ next: turns[0], then: turns[1] });
    expect(nextTurns(turns, 120)).toEqual({ next: turns[1], then: null });
    expect(nextTurns(turns, 600).next).toBeNull();
  });
});
