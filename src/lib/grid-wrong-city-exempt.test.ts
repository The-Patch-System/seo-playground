// Patch fork: exempting a monitor from the wrong-city check clears its runs' wrong_city_persistent flags.
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'grid-wce-test-'));
process.env.DB_PATH = path.join(tmpDir, 'test.db');

import { getDbForProject, saveGridSearchPendingForProject, type GridSearchEntry } from './db';
import { isWrongCityExempt, listWrongCityExempt, setWrongCityExempt } from './grid-wrong-city-exempt';

afterAll(() => { fs.rmSync(tmpDir, { recursive: true, force: true }); });

const entry = (id: string, series: string): GridSearchEntry => ({
  id, series_id: series, ts: 1, keyword: 'pt', target: 'Us (cid:1)', center: '38.5,-117', grid_size: 1,
  spacing_km: 1, language: 'English', status: 'pending', queue_mode: 'standard',
});

function flag(runId: string, reason: string) {
  getDbForProject('default').prepare('INSERT OR REPLACE INTO grid_run_safety (run_id, report_safe, reason, evidence, updated_at) VALUES (?, 0, ?, NULL, ?)')
    .run(runId, reason, Date.now());
}
const flags = () => getDbForProject('default').prepare('SELECT run_id, reason FROM grid_run_safety ORDER BY run_id').all();

describe('wrong-city exemption', () => {
  it('lists, checks and removes exempt monitors', () => {
    expect(isWrongCityExempt('grid-a')).toBe(false);
    setWrongCityExempt(['grid-a'], 'remote center', true);
    expect(isWrongCityExempt('grid-a')).toBe(true);
    expect(listWrongCityExempt()).toEqual([{ monitor_id: 'grid-a', reason: 'remote center' }]);
    setWrongCityExempt(['grid-a'], '', false);
    expect(isWrongCityExempt('grid-a')).toBe(false);
    expect(isWrongCityExempt(null)).toBe(false);
  });

  it("clears only the exempted monitor's wrong_city_persistent flags", () => {
    saveGridSearchPendingForProject('default', entry('run-x', 'grid-x'), [{ task_id: 't', row: 0, col: 0, lat: 1, lng: 1 }]);
    saveGridSearchPendingForProject('default', entry('run-x2', 'grid-x'), [{ task_id: 't', row: 0, col: 0, lat: 1, lng: 1 }]);
    saveGridSearchPendingForProject('default', entry('run-y', 'grid-y'), [{ task_id: 't', row: 0, col: 0, lat: 1, lng: 1 }]);
    flag('run-x', 'wrong_city_persistent');
    flag('run-x2', 'too_many_failed');
    flag('run-y', 'wrong_city_persistent');
    expect(setWrongCityExempt(['grid-x'], 'remote center', true)).toEqual({ cleared: 1 });
    expect(flags()).toEqual([{ run_id: 'run-x2', reason: 'too_many_failed' }, { run_id: 'run-y', reason: 'wrong_city_persistent' }]);
  });
});
