// Patch fork (Dec 2026): pausing a location's scans keeps its maps and history; the worker never claims a paused schedule.
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'grid-pause-test-'));
process.env.DB_PATH = path.join(tmpDir, 'test.db');

import { claimDueGridSchedules, createProject, getDbForProject, gridSeriesId, saveImportedGridRunForProject, type GridPoint } from './db';
import { listMonitors } from './grid-report';
import {
  addKeywordToLocation, addLocation, changeLocationRadius, deleteLocation, listLocations, pauseLocationScans, requestRunNow, resumeLocationScans,
} from './grid-locations-db';
import { describeSchedule, locationStatus, sharedSchedule } from './grid-locations';

afterAll(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 9, 15); // a Wednesday
let seq = 0;

function setup() {
  const p = createProject({ name: `Pause ${++seq}`, domain: `pause-${seq}-${Math.random().toString(36).slice(2)}.com`, defaultLocation: '', defaultLanguage: 'English', defaultCoordinates: '', rankTrackerDepth: '100' }).id;
  const { locationId, series_ids } = addLocation(p, {
    business: { name: 'Paused PT', cid: `9${seq}` }, center: { lat: 40, lng: -75 }, keywords: ['physical therapy', 'chiropractor'], spacing_km: 2.0117,
  }, NOW - 30 * DAY, { firstScanNow: false });
  // One finished scan so there's history to keep.
  const loc = listLocations(p)[0];
  const m = loc.monitors[0];
  const pts: GridPoint[] = Array.from({ length: 81 }, (_, i) => ({ row: Math.floor(i / 9), col: i % 9, rank: 4, items: [] }));
  saveImportedGridRunForProject(p, {
    id: `run-pause-${seq}`, series_id: gridSeriesId(m.keyword, m.center, m.grid_size, m.spacing_km, m.target, m.language), ts: NOW - 7 * DAY,
    keyword: m.keyword, target: m.target, center: m.center, grid_size: 9, spacing_km: m.spacing_km, language: 'English', status: 'done', queue_mode: 'standard',
  }, pts, true);
  getDbForProject(p).prepare('UPDATE grid_schedules SET created_at = ?, updated_at = ?').run(NOW - 30 * DAY, NOW - 30 * DAY);
  return { p, locationId, series_ids };
}

const mine = (p: string, now: number) => claimDueGridSchedules(now).filter((c) => c.projectId === p);

describe('pause scans', () => {
  it('stops the worker claiming the location, even a slot that was already due, and keeps history', () => {
    const { p, locationId } = setup();
    getDbForProject(p).prepare('UPDATE grid_schedules SET next_run_at = ?').run(NOW - 1000);
    expect(pauseLocationScans(p, locationId, NOW)).toEqual({ changed: 2, unchanged: 0 });
    expect(mine(p, NOW + 60_000)).toHaveLength(0);
    expect(mine(p, NOW + 30 * DAY)).toHaveLength(0);
    const [loc] = listLocations(p);
    expect(loc.monitors).toHaveLength(2);
    expect(loc.monitors[0].doneRuns + loc.monitors[1].doneRuns).toBe(1);
    expect(locationStatus(loc.monitors).status).toBe('paused');
    const shared = sharedSchedule(loc.monitors);
    expect(shared.paused).toBe(true);
    expect(shared.nextRunAt).toBeNull();
    expect(describeSchedule(shared.schedule)).toMatch(/^Scans paused \(was Weekly, Wednesdays/);
    // Pausing twice is a no-op.
    expect(pauseLocationScans(p, locationId, NOW + 1)).toEqual({ changed: 0, unchanged: 2 });
  });

  it('refuses Run now, Add keyword and Change radius while paused, but still allows Delete location', () => {
    const { p, locationId } = setup();
    pauseLocationScans(p, locationId, NOW);
    const run = requestRunNow(p, locationId, null, NOW);
    expect(run.queued).toEqual([]);
    expect(run.skipped[0].reason).toMatch(/paused/);
    expect(() => addKeywordToLocation(p, locationId, 'sports rehab', NOW)).toThrow(/paused/);
    expect(() => changeLocationRadius(p, locationId, 10, NOW)).toThrow(/paused/);
    // A stale due slot kept from before the pause doesn't count as "queued".
    getDbForProject(p).prepare('UPDATE grid_schedules SET next_run_at = ?').run(NOW - 1000);
    expect(deleteLocation(p, locationId, NOW).schedules).toBe(2);
  });

  it('resume goes back to the saved schedule from the next regular slot, without making up missed scans', () => {
    const { p, locationId } = setup();
    pauseLocationScans(p, locationId, NOW - 20 * DAY);
    getDbForProject(p).prepare('UPDATE grid_schedules SET next_run_at = ?').run(NOW - 14 * DAY);
    expect(resumeLocationScans(p, locationId, NOW)).toEqual({ changed: 2, unchanged: 0 });
    expect(mine(p, NOW + 1000)).toHaveLength(0);
    const [loc] = listLocations(p);
    expect(locationStatus(loc.monitors).status).not.toBe('paused');
    const next = sharedSchedule(loc.monitors).nextRunAt!;
    expect(next).toBeGreaterThan(NOW);
    expect(next - NOW).toBeLessThanOrEqual(7 * DAY);
    expect(new Date(next).getUTCDay()).toBe(3);
    expect(mine(p, next + 1000)).toHaveLength(2);
  });

  it('shows paused in the reporting API with no next run', () => {
    const { p, locationId } = setup();
    pauseLocationScans(p, locationId, NOW);
    const monitors = listMonitors({ project: p });
    expect(monitors).toHaveLength(2);
    for (const m of monitors) expect(m.schedule).toMatchObject({ paused: true, paused_at: new Date(NOW).toISOString(), next_run_at: null });
    resumeLocationScans(p, locationId, NOW + 1000);
    for (const m of listMonitors({ project: p })) expect(m.schedule).toMatchObject({ paused: false, paused_at: null });
  });
});
