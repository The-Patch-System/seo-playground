// Patch fork (Dec 2026): changing a location's map radius.
//
// A map's radius is part of its series ID, and a 1.5 mi map can't be compared with a 5 mi one, so a
// radius change never edits a monitor. It starts a new monitor at the new radius and retires the old
// one: the old schedule is removed (its scans stay as history) and this table records the link, so
// the UI can show the old map as a past map and the reporting API can point readers to the new one.
import type Database from 'better-sqlite3';

/** Per project database. One row per retired monitor. */
export function initProjectRadiusSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS grid_radius_changes (
      old_series_id TEXT PRIMARY KEY,
      new_series_id TEXT NOT NULL,
      old_spacing_km REAL NOT NULL,
      new_spacing_km REAL NOT NULL,
      grid_size INTEGER NOT NULL,
      changed_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_grid_radius_changes_new ON grid_radius_changes(new_series_id);
  `);
}

export interface RadiusChangeRow {
  old_series_id: string;
  new_series_id: string;
  old_spacing_km: number;
  new_spacing_km: number;
  grid_size: number;
  changed_at: number;
}

export interface RadiusLinks {
  /** Retired monitor -> the change that replaced it. */
  byOld: Map<string, RadiusChangeRow>;
  /** New monitor -> the change that created it. */
  byNew: Map<string, RadiusChangeRow>;
}

/**
 * Every radius change in a project. A link only counts while the replacement still exists
 * (`existing`), so deleting the new map turns the old one back into a regular (unscheduled) map
 * instead of hiding it.
 */
export function readRadiusLinks(db: Database.Database, existing?: Set<string>): RadiusLinks {
  const rows = db.prepare('SELECT old_series_id, new_series_id, old_spacing_km, new_spacing_km, grid_size, changed_at FROM grid_radius_changes')
    .all() as RadiusChangeRow[];
  const byOld = new Map<string, RadiusChangeRow>();
  const byNew = new Map<string, RadiusChangeRow>();
  for (const row of rows) {
    if (existing && (!existing.has(row.new_series_id) || !existing.has(row.old_series_id))) continue;
    byOld.set(row.old_series_id, row);
    byNew.set(row.new_series_id, row);
  }
  return { byOld, byNew };
}
