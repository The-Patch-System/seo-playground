// Patch fork: monitors the wrong-city check skips.
//
// The check (grid-location-check.ts) treats a top-5 listing more than 150 km from the grid point as a
// bad DataForSEO answer. That holds for grids in or near a town. A grid that is deliberately centered
// far from any clinic (a mobile practice whose map has always been centered where Semrush placed it,
// e.g. the middle of Nevada) gets real results from the nearest city, which is more than 150 km away,
// so every point is flagged and the run is held as wrong_city_persistent with nothing to report.
// Exempting the monitor keeps those results as they are: the target is not in the top 20 anywhere,
// so the points show "20+", the same as Semrush MRT.
import { getControlDb, getDbForProject, getProjects } from '@/lib/db';

function exemptRows(): Array<{ series_id: string; reason: string }> {
  return getControlDb().prepare('SELECT series_id, reason FROM grid_wrong_city_exempt').all() as Array<{ series_id: string; reason: string }>;
}

export function isWrongCityExempt(seriesId: string | null | undefined): boolean {
  if (!seriesId) return false;
  return !!getControlDb().prepare('SELECT 1 FROM grid_wrong_city_exempt WHERE series_id = ?').get(seriesId);
}

export function listWrongCityExempt(): Array<{ monitor_id: string; reason: string }> {
  return exemptRows().map((r) => ({ monitor_id: r.series_id, reason: r.reason }));
}

/**
 * Adds or removes monitors. Exempting a monitor also clears the wrong_city_persistent flags on its
 * runs, so each run's safety is computed from its own points again. Returns how many flags it cleared.
 */
export function setWrongCityExempt(monitorIds: string[], reason: string, exempt: boolean): { cleared: number } {
  const control = getControlDb();
  control.transaction(() => {
    for (const id of monitorIds) {
      if (exempt) control.prepare('INSERT OR REPLACE INTO grid_wrong_city_exempt (series_id, reason, created_at) VALUES (?, ?, ?)').run(id, reason, Date.now());
      else control.prepare('DELETE FROM grid_wrong_city_exempt WHERE series_id = ?').run(id);
    }
  })();
  if (!exempt) return { cleared: 0 };
  let cleared = 0;
  for (const project of getProjects()) {
    const db = getDbForProject(project.id);
    const remove = db.prepare(`DELETE FROM grid_run_safety WHERE reason = 'wrong_city_persistent'
      AND run_id IN (SELECT id FROM grid_searches WHERE series_id = ?)`);
    db.transaction(() => {
      for (const id of monitorIds) cleared += remove.run(id).changes;
    })();
  }
  return { cleared };
}
