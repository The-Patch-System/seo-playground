// Patch fork (Dec 2026): weekly scans. Every monitor moves to one cadence (weekly, same weekday, same
// clinic time), and the reporting API returns a period's best-day run and median average-day map.
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'grid-weekly-test-'));
process.env.DB_PATH = path.join(tmpDir, 'test.db');

import {
  createProject, getGridScheduleForProject, gridSeriesId, saveGridSchedule, saveImportedGridRunForProject, setAllGridScheduleCadence,
  type GridPoint, type GridSearchEntry,
} from './db';
import { createMonitor } from './grid-import';
import { getMonitorPeriod } from './grid-report';

afterAll(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

const DAY = 86_400_000;
let seq = 0;
const project = () => createProject({ name: `C${++seq}`, domain: `c${seq}-${Math.random().toString(36).slice(2)}.com`, defaultLocation: '', defaultLanguage: 'English', defaultCoordinates: '', rankTrackerDepth: '100' }).id;
const localParts = (ts: number, timeZone: string) => new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(ts));

describe('setAllGridScheduleCadence', () => {
  it('previews, then moves every monthly schedule to weekly Wednesdays at noon in each clinic\'s own time zone', () => {
    const p = project();
    const base = { keyword: 'pt', target: 'Us (cid:1)', grid_size: 9, spacing_km: 2, language: 'English', queue_mode: 'standard' as const, frequency: 'monthly' as const, weekday: 15, time_of_day: '12:00' };
    saveGridSchedule({ ...base, series_id: 'grid-east', center: '40,-75', time_zone: 'America/New_York' }, p);
    saveGridSchedule({ ...base, series_id: 'grid-west', center: '34,-118', time_zone: 'America/Los_Angeles' }, p);

    const preview = setAllGridScheduleCadence({ frequency: 'weekly', weekday: 3 }, false);
    expect(preview.changed.map((c) => c.monitor_id).sort()).toEqual(['grid-east', 'grid-west']);
    expect(getGridScheduleForProject(p, 'grid-east')?.frequency).toBe('monthly');

    const applied = setAllGridScheduleCadence({ frequency: 'weekly', weekday: 3 }, true);
    expect(applied.changed).toHaveLength(2);
    for (const [id, tz] of [['grid-east', 'America/New_York'], ['grid-west', 'America/Los_Angeles']] as const) {
      const s = getGridScheduleForProject(p, id)!;
      expect(s).toMatchObject({ frequency: 'weekly', weekday: 3, time_of_day: '12:00', time_zone: tz });
      expect(localParts(s.next_run_at, tz)).toMatch(/^Wed,? 12:00$/);
      expect(s.next_run_at - Date.now()).toBeLessThanOrEqual(7 * DAY);
    }
    // Running it again changes nothing.
    expect(setAllGridScheduleCadence({ frequency: 'weekly', weekday: 3 }, true)).toMatchObject({ changed: [], unchanged: 2 });
  });

  it('never touches the Default Project (one-time scans only)', () => {
    const before = setAllGridScheduleCadence({ frequency: 'weekly', weekday: 3 }, false);
    expect(before.changed.every((c) => c.project_id !== 'default')).toBe(true);
  });
});

describe('new monitors default to weekly', () => {
  it('a monitor created through the Reporting API is weekly on Wednesday; day_of_month alone still means monthly', () => {
    const p = project();
    const weekly = createMonitor({ keyword: 'chiro', business: { name: 'W', cid: '11' }, center: { lat: 40.1, lng: -75.1 }, project: p });
    expect(weekly.schedule).toMatchObject({ frequency: 'weekly', weekday: 3, time_of_day: '12:00' });
    const monthly = createMonitor({ keyword: 'chiro', business: { name: 'M', cid: '12' }, center: { lat: 40.2, lng: -75.2 }, project: p, schedule: { day_of_month: 15 } });
    expect(monthly.schedule).toMatchObject({ frequency: 'monthly', weekday: 15 });
  });
});

describe('getMonitorPeriod', () => {
  const size = 3;
  const grid = (rank: (i: number) => number | null, extra: (i: number) => Partial<GridPoint> = () => ({})): GridPoint[] =>
    Array.from({ length: size * size }, (_, i) => ({ row: Math.floor(i / size), col: i % size, rank: rank(i), items: [], raw_count: 20, ...extra(i) }));
  const p = project();
  const series = gridSeriesId('pt', '40,-75', size, 1, 'Us (cid:1)', 'English');
  const T0 = Date.UTC(2026, 11, 1, 17);
  const seed = (id: string, ts: number, pts: GridPoint[]) => {
    const entry: GridSearchEntry = { id, series_id: series, ts, keyword: 'pt', target: 'Us (cid:1)', center: '40,-75', grid_size: size, spacing_km: 1, language: 'English', status: 'done', queue_mode: 'standard' };
    saveImportedGridRunForProject(p, entry, pts);
  };
  seed('w1', T0, grid(() => 8));
  seed('w2', T0 + 7 * DAY, grid(() => 2));             // freak all-green day: best day, but not the average
  seed('w3', T0 + 14 * DAY, grid((i) => (i === 0 ? null : 9)));
  seed('w4', T0 + 21 * DAY, grid(() => 7, (i) => (i === 4 ? { failed: true, failed_reason: 'wrong_city', rank: null } : {}))); // unsafe: excluded
  seed('old', T0 - 40 * DAY, grid(() => 1));           // outside the period

  it('picks the best run, a median average map, and leaves out unsafe and out-of-period runs', () => {
    const result = getMonitorPeriod(series, { from: T0 - DAY, to: T0 + 30 * DAY })!;
    expect(result.runs_used.map((r) => r.run_id)).toEqual(['w1', 'w2', 'w3']);
    expect(result.excluded).toEqual([expect.objectContaining({ run_id: 'w4', report_safe: false, report_safe_reason: 'wrong_city_persistent' })]);
    expect(result.best?.run_id).toBe('w2');
    // Median of 8, 2, 9 = 8 at most points; at point 0 it's median of 8, 2, 21 = 8.
    expect(result.average!.points.every((pt) => pt.rank === 8)).toBe(true);
    expect(result.average!.points[0]).toMatchObject({ row: 0, col: 0, scans: 3 });
    expect(result.average!.positions[0]).toMatchObject({ point: { id: 'r0c0' }, position: 8 });
    expect(result.average!.summary).toMatchObject({ total: 9, found: 9, top3: 0, mrt_average_position: 8 });
  });

  it('shows a point outside the top 20 in most runs as 20+ (rank null, position omitted), never blank', () => {
    const p2 = project();
    const s2 = gridSeriesId('pt', '41,-75', size, 1, 'Us (cid:1)', 'English');
    const mk = (id: string, ts: number, pts: GridPoint[]) => saveImportedGridRunForProject(p2, { id, series_id: s2, ts, keyword: 'pt', target: 'Us (cid:1)', center: '41,-75', grid_size: size, spacing_km: 1, language: 'English', status: 'done', queue_mode: 'standard' }, pts);
    mk('a', T0, grid(() => null));
    mk('b', T0 + DAY, grid(() => null));
    mk('c', T0 + 2 * DAY, grid(() => 4));
    const result = getMonitorPeriod(s2, { from: T0 - DAY, to: T0 + 5 * DAY })!;
    expect(result.average!.points.every((pt) => pt.rank === null)).toBe(true);
    expect(result.average!.positions.every((pos) => !('position' in pos))).toBe(true);
    expect(result.best?.run_id).toBe('c');
  });

  it('returns null maps (not an error) when the period has no usable run, and null for an unknown monitor', () => {
    const result = getMonitorPeriod(series, { from: T0 + 100 * DAY, to: T0 + 130 * DAY })!;
    expect(result).toMatchObject({ best: null, average: null, runs_used: [] });
    expect(getMonitorPeriod('grid-nope', { from: 0, to: Date.now() })).toBeNull();
  });
});
