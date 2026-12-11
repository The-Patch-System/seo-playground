// Patch fork: read-only Geo-grid data for the reporting API (/api/v1/geo-grid/*).
// Reads every project, so one API call covers all clients. Field names mirror the
// Semrush Map Rank Tracker API where it helps (positions[], metrics, top competitors)
// so the reporting agent can swap sources with a thin adapter.
import { getProjects, getDbForProject, entryFromGridRow, type GridPoint, type GridSearchEntry, type Project } from './db';
import { parseTargetCid, reconcileGridPoints } from './grid-target';
import { rescannedAt, runSafety } from './grid-rescan';
import { readRadiusLinks } from './grid-radius-change';
import { radiusMiForSpacing } from './grid-radius';

const COLUMNS = 'id, ts, series_id, keyword, target, center, grid_size, spacing_km, language, cost, status, queue_mode, pinned';

type GridRow = Parameters<typeof entryFromGridRow>[0] & { pinned?: number };
type GridRowWithResults = GridRow & { results: string | null };

interface ScheduleRow {
  series_id: string; frequency: string; weekday: number | null; time_of_day: string; time_zone: string; next_run_at: number;
  paused_at: number | null;
}

function center(value: string) {
  const [lat, lng] = value.split(',').map(Number);
  return { lat, lng };
}

function businessOf(entry: GridSearchEntry) {
  const cid = parseTargetCid(entry.target);
  return {
    cid,
    name: entry.target.replace(/\s*\(cid:\s*\d+\)\s*$/i, '').trim(),
    // For a listing picked from the map search the grid is centered on the listing itself.
    coordinates: cid ? center(entry.center) : null,
  };
}

/**
 * Patch fork: Semrush MRT's average position. Every point counts and a point outside the
 * top 20 counts as 21 (MRT's own rule), unlike average_rank which only averages found points.
 * Failed points are left out. CS OS stores this so map pack history matches the Semrush era.
 */
export function mrtAveragePosition(points: GridPoint[]): number | null {
  // Patch fork: a truncated point where the target's rank is unknown is left out like a failed point.
  const scanned = points.filter((p) => !p.failed && !p.rank_unresolved);
  if (!scanned.length) return null;
  return Math.round((scanned.reduce((s, p) => s + Math.min(p.rank ?? 21, 21), 0) / scanned.length) * 10000) / 10000;
}

function summaryOf(entry: GridSearchEntry, points?: GridPoint[]) {
  const s = entry.summary;
  if (!s) return null;
  return {
    visibility: s.ato, average_rank: s.avgRank, top3: s.top3Count, found: s.foundCount, total: s.totalPoints,
    mrt_average_position: points ? mrtAveragePosition(points) : null,
  };
}

function pointCoords(entry: GridSearchEntry, point: GridPoint) {
  if (point.lat != null && point.lng != null) return { lat: point.lat, lng: point.lng };
  const c = center(entry.center);
  const half = Math.floor(entry.grid_size / 2);
  const latDeg = entry.spacing_km / 111.32;
  const lngDeg = entry.spacing_km / (111.32 * Math.cos(c.lat * Math.PI / 180));
  return { lat: c.lat + (half - point.row) * latDeg, lng: c.lng + (point.col - half) * lngDeg };
}

function scheduleOf(row: ScheduleRow | undefined) {
  if (!row) return null;
  return {
    frequency: row.frequency,
    day_of_week: row.frequency === 'weekly' ? row.weekday : null,
    day_of_month: row.frequency === 'monthly' ? row.weekday : null,
    time_of_day: row.time_of_day,
    time_zone: row.time_zone,
    /** Patch fork: a paused map keeps its history but doesn't scan, so it has no next run. */
    paused: row.paused_at != null,
    paused_at: row.paused_at != null ? new Date(row.paused_at).toISOString() : null,
    next_run_at: row.paused_at != null ? null : new Date(row.next_run_at).toISOString(),
  };
}

function parsePoints(json: string | null, target: string): GridPoint[] {
  try { return reconcileGridPoints(JSON.parse(json ?? '[]') as GridPoint[], target); } catch { return []; }
}

/** Same share-of-voice formula as the dashboard's visibility score: rank 1 = 100%, unranked = 0%. */
function shareOfVoice(ranks: Array<number | null>, total: number) {
  if (total === 0) return 0;
  return Math.round((ranks.reduce<number>((sum, rank) => sum + (21 - Math.min(rank ?? 21, 21)), 0) / (total * 20)) * 100);
}

function topCompetitors(points: GridPoint[], limit = 10) {
  const byBusiness = new Map<string, { title: string; domain: string | null; cid: string | null; rating: number | null; reviews: number | null; is_target: boolean; ranks: number[] }>();
  for (const point of points) {
    const seen = new Set<string>();
    for (const item of point.items ?? []) {
      const key = item.cid ?? item.title;
      if (seen.has(key)) continue;
      seen.add(key);
      const current = byBusiness.get(key) ?? {
        title: item.title, domain: item.domain ?? null, cid: item.cid ?? null,
        rating: item.rating_value ?? null, reviews: item.rating_votes ?? null, is_target: item.is_target, ranks: [],
      };
      current.ranks.push(item.rank_group);
      current.is_target ||= item.is_target;
      byBusiness.set(key, current);
    }
  }
  return [...byBusiness.values()]
    .map((b) => ({
      business: { cid: b.cid, name: b.title, domain: b.domain, rating: b.rating, reviews: b.reviews },
      is_target: b.is_target,
      average_position: Math.round((b.ranks.reduce((s, r) => s + r, 0) / b.ranks.length) * 10) / 10,
      share_of_voice: shareOfVoice(b.ranks, points.length),
      found_points: b.ranks.length,
    }))
    .sort((a, b) => b.share_of_voice - a.share_of_voice || a.average_position - b.average_position)
    .slice(0, limit);
}

/** Patch fork: point-level data quality for a run (see PATCH.md, "Wrong-city check"). */
function qualityOf(points: GridPoint[]) {
  return {
    points: points.length,
    failed_points: points.filter((p) => p.failed).length,
    wrong_city_failed: points.filter((p) => p.failed && p.failed_reason === 'wrong_city').length,
    unresolved_points: points.filter((p) => p.location_status === 'unresolved').length,
    rank_unresolved_points: points.filter((p) => p.rank_unresolved).length,
    wrong_city_rechecks: points.reduce((s, p) => s + (p.rechecks ?? []).filter((r) => r.reason === 'wrong_city').length, 0),
  };
}

function runHeader(project: Project, entry: GridSearchEntry, pinned = false, points?: GridPoint[]) {
  // Patch fork: only a finished run has a verdict; pending/failed runs report null, not a provisional true.
  const safety = points && entry.status === 'done' ? runSafety(project.id, entry.id, points, entry.grid_size) : null;
  return {
    run_id: entry.id,
    /** Patch fork: the monitor's starting-point scan, kept forever by retention. */
    pinned,
    monitor_id: entry.series_id,
    run_at: new Date(entry.ts).toISOString(),
    status: entry.status,
    project: { id: project.id, name: project.name },
    keyword: entry.keyword,
    target: entry.target,
    business: businessOf(entry),
    center: center(entry.center),
    grid_size: entry.grid_size,
    spacing_km: entry.spacing_km,
    language: entry.language,
    cost: entry.cost ?? null,
    summary: summaryOf(entry, points),
    /** Patch fork: when this run's points were replaced by an in-place re-scan (its date is unchanged). */
    rescanned_at: rescannedAt(project.id, entry.id),
    /** Patch fork: false when the run's numbers shouldn't be reported (see report_safe_reason). */
    report_safe: safety ? safety.report_safe : null,
    report_safe_reason: safety ? safety.reason : null,
    quality: points ? qualityOf(points) : null,
  };
}

export function listMonitors(filter: { q?: string; cid?: string; project?: string } = {}) {
  const q = filter.q?.trim().toLowerCase();
  const monitors = [];
  for (const project of getProjects()) {
    if (filter.project && filter.project !== project.id) continue;
    const db = getDbForProject(project.id);
    const rows = db.prepare(`SELECT ${COLUMNS} FROM grid_searches ORDER BY ts DESC`).all() as GridRow[];
    const scheduleRows = db.prepare('SELECT series_id, keyword, target, center, grid_size, spacing_km, language, frequency, weekday, time_of_day, time_zone, next_run_at, paused_at FROM grid_schedules')
      .all() as Array<ScheduleRow & { keyword: string; target: string; center: string; grid_size: number; spacing_km: number; language: string }>;
    const schedules = new Map(scheduleRows.map((row) => [row.series_id, row]));
    const bySeries = new Map<string, GridSearchEntry[]>();
    for (const row of rows) {
      const entry = entryFromGridRow(row);
      bySeries.set(entry.series_id, [...(bySeries.get(entry.series_id) ?? []), entry]);
    }
    // Patch fork: radius changes. A retired map points to its replacement and the replacement back.
    const links = readRadiusLinks(db, new Set([...bySeries.keys(), ...schedules.keys()]));
    const radiusFields = (seriesId: string, gridSize: number, spacingKm: number) => {
      const out = schedules.has(seriesId) ? undefined : links.byOld.get(seriesId);
      const into = links.byNew.get(seriesId);
      return {
        radius_mi: radiusMiForSpacing(spacingKm, gridSize),
        /** The map that replaced this one after a radius change (this one no longer scans), else null. */
        replaced_by: out ? out.new_series_id : null,
        retired_at: out ? new Date(out.changed_at).toISOString() : null,
        /** The map this one replaced after a radius change, else null. */
        replaces: into ? into.old_series_id : null,
      };
    };
    for (const [seriesId, runs] of bySeries) {
      const first = runs[0];
      if (q && !`${first.keyword} ${first.target}`.toLowerCase().includes(q)) continue;
      if (filter.cid && parseTargetCid(first.target) !== filter.cid) continue;
      const latestDone = runs.find((run) => run.status === 'done');
      const latestRun = latestDone ? getRun(latestDone.id, project.id, { points: false }) : null;
      monitors.push({
        monitor_id: seriesId,
        project: { id: project.id, name: project.name, domain: project.domain },
        keyword: first.keyword,
        target: first.target,
        business: businessOf(first),
        center: center(first.center),
        grid_size: first.grid_size,
        spacing_km: first.spacing_km,
        ...radiusFields(seriesId, first.grid_size, first.spacing_km),
        language: first.language,
        schedule: scheduleOf(schedules.get(seriesId)),
        runs: runs.length,
        report_dates: runs.filter((run) => run.status === 'done').map((run) => new Date(run.ts).toISOString()).reverse(),
        latest_run: latestRun,
        /** Patch fork: the monitor's flag is its latest finished run's. */
        report_safe: latestRun ? latestRun.report_safe : null,
        report_safe_reason: latestRun ? latestRun.report_safe_reason : null,
      });
    }
    // Patch fork: a monitor created through the API is scheduled before its first run.
    for (const row of scheduleRows) {
      if (bySeries.has(row.series_id)) continue;
      if (q && !`${row.keyword} ${row.target}`.toLowerCase().includes(q)) continue;
      if (filter.cid && parseTargetCid(row.target) !== filter.cid) continue;
      const pseudo = { ...row, id: '', ts: 0, cost: null, status: 'done', queue_mode: 'standard' };
      const entry = entryFromGridRow(pseudo);
      monitors.push({
        monitor_id: row.series_id,
        project: { id: project.id, name: project.name, domain: project.domain },
        keyword: row.keyword,
        target: row.target,
        business: businessOf(entry),
        center: center(row.center),
        grid_size: row.grid_size,
        spacing_km: row.spacing_km,
        ...radiusFields(row.series_id, row.grid_size, row.spacing_km),
        language: row.language,
        schedule: scheduleOf(row),
        runs: 0,
        report_dates: [],
        latest_run: null,
        report_safe: null,
        report_safe_reason: null,
      });
    }
  }
  return monitors;
}

function findRow(runId: string, projectId?: string): { project: Project; row: GridRowWithResults } | null {
  for (const project of getProjects()) {
    if (projectId && projectId !== project.id) continue;
    const row = getDbForProject(project.id).prepare(`SELECT ${COLUMNS}, results FROM grid_searches WHERE id = ?`).get(runId) as GridRowWithResults | undefined;
    if (row) return { project, row };
  }
  return null;
}

function previousDonePoints(project: Project, entry: GridSearchEntry): GridPoint[] | null {
  const row = getDbForProject(project.id)
    .prepare("SELECT results FROM grid_searches WHERE series_id = ? AND ts < ? AND status = 'done' ORDER BY ts DESC LIMIT 1")
    .get(entry.series_id, entry.ts) as { results: string | null } | undefined;
  return row ? parsePoints(row.results, entry.target) : null;
}

export function getRun(runId: string, projectId?: string, options: { points?: boolean; competitors?: boolean } = {}) {
  const { points: includePoints = true, competitors: includeCompetitors = true } = options;
  const found = findRow(runId, projectId);
  if (!found) return null;
  const entry = entryFromGridRow(found.row);
  const points = parsePoints(found.row.results, entry.target);
  const header = runHeader(found.project, entry, found.row.pinned === 1, points);
  if (!includePoints) return header;
  const previous = previousDonePoints(found.project, entry);
  const previousRank = new Map((previous ?? []).map((p) => [`${p.row}:${p.col}`, p.rank]));
  return {
    ...header,
    previous_run_compared: previous !== null,
    points: points.map((point) => ({
      row: point.row,
      col: point.col,
      ...pointCoords(entry, point),
      rank: point.rank,
      // Patch fork: provenance and data-quality fields (additive).
      task_id: point.task_id ?? null,
      check_url: point.check_url ?? null,
      failed: point.failed ?? false,
      failed_reason: point.failed_reason ?? null,
      rank_unresolved: point.rank_unresolved ?? false,
      ...(includeCompetitors ? {
        results: (point.items ?? []).map((item) => ({
          rank: item.rank_group, title: item.title, domain: item.domain ?? null, cid: item.cid ?? null,
          rating: item.rating_value ?? null, reviews: item.rating_votes ?? null, is_target: item.is_target,
        })),
      } : {}),
    })),
    // Semrush MRT heatmap shape: position omitted when not in the top 20; diff < 0 = improved.
    positions: points.map((point) => {
      const before = previousRank.get(`${point.row}:${point.col}`);
      return {
        point: { id: `r${point.row}c${point.col}`, coordinates: pointCoords(entry, point) },
        ...(point.rank != null ? { position: point.rank } : {}),
        ...(point.rank != null && before != null ? { diff: point.rank - before } : {}),
      };
    }),
    top_competitors: topCompetitors(points),
  };
}

export function getMonitorRuns(monitorId: string, projectId?: string) {
  for (const project of getProjects()) {
    if (projectId && projectId !== project.id) continue;
    const rows = getDbForProject(project.id).prepare(`SELECT ${COLUMNS}, results FROM grid_searches WHERE series_id = ? ORDER BY ts DESC`).all(monitorId) as GridRowWithResults[];
    if (!rows.length) continue;
    const runs = rows.map((row) => runHeader(project, entryFromGridRow(row), row.pinned === 1, parsePoints(row.results, row.target)));
    const done = runs.filter((run) => run.status === 'done' && run.summary).reverse();
    const latest = runs.find((run) => run.status === 'done');
    return {
      /** Patch fork: the monitor's flag is its latest finished run's. */
      report_safe: latest ? latest.report_safe : null,
      report_safe_reason: latest ? latest.report_safe_reason : null,
      runs,
      // Semrush MRT metrics shape, keyed by ISO date (oldest first).
      metrics: {
        average_positions: Object.fromEntries(done.map((run) => [run.run_at, run.summary!.average_rank])),
        share_of_voices: Object.fromEntries(done.map((run) => [run.run_at, run.summary!.visibility])),
        // Patch fork: Semrush MRT-style average position (unranked = 21), used by the CS OS map pack sync.
        mrt_average_positions: Object.fromEntries(done.map((run) => [run.run_at, run.summary!.mrt_average_position])),
      },
    };
  }
  return null;
}

/**
 * Patch fork (Dec 2026): a monitor's maps over a period, for the monthly report's "best day" and
 * "average day" (weekly scans replaced one monthly snapshot).
 * - Runs flagged not safe to report (report_safe false) are left out and listed in `excluded`.
 * - best: the run with the lowest Semrush-style average position (outside the top 20 = 21); ties go
 *   to more top-3 points, then the newer run. Same payload as GET /runs/{run_id}.
 * - average: one map whose rank at each point is the MEDIAN of that point's ranks across the runs
 *   (outside the top 20 counts as 21; failed or unresolved points are skipped at that point). The median
 *   keeps a single freak scan (all green or all red) from moving the map. A median of 21, or a point
 *   with no usable scan, shows as 20+ (rank null), never blank.
 */
function top3Of(points: GridPoint[]): number {
  return points.filter((p) => !p.failed && p.rank != null && p.rank <= 3).length;
}

export function getMonitorPeriod(monitorId: string, period: { from: number; to: number }, projectId?: string) {
  for (const project of getProjects()) {
    if (projectId && projectId !== project.id) continue;
    const rows = getDbForProject(project.id).prepare(`SELECT ${COLUMNS}, results FROM grid_searches
      WHERE series_id = ? AND status = 'done' AND ts >= ? AND ts <= ? ORDER BY ts ASC`).all(monitorId, period.from, period.to) as GridRowWithResults[];
    const exists = rows.length > 0 || getDbForProject(project.id).prepare('SELECT 1 FROM grid_searches WHERE series_id = ? UNION SELECT 1 FROM grid_schedules WHERE series_id = ? LIMIT 1').get(monitorId, monitorId);
    if (!exists) continue;

    const scans = rows.map((row) => {
      const entry = entryFromGridRow(row);
      const points = parsePoints(row.results, entry.target);
      return { entry, points, header: runHeader(project, entry, row.pinned === 1, points) };
    });
    const brief = (s: typeof scans[number]) => ({
      run_id: s.entry.id, run_at: s.header.run_at, mrt_average_position: s.header.summary?.mrt_average_position ?? null,
      top3: top3Of(s.points), report_safe: s.header.report_safe, report_safe_reason: s.header.report_safe_reason,
    });
    const used = scans.filter((s) => s.header.report_safe !== false && mrtAveragePosition(s.points) !== null);
    const excluded = scans.filter((s) => !used.includes(s));
    const base = {
      monitor_id: monitorId,
      project: { id: project.id, name: project.name },
      period: { from: new Date(period.from).toISOString(), to: new Date(period.to).toISOString() },
      runs_used: used.map(brief),
      excluded: excluded.map(brief),
    };
    if (!used.length) return { ...base, best: null, average: null };

    const ranked = [...used].sort((a, b) => (mrtAveragePosition(a.points)! - mrtAveragePosition(b.points)!)
      || (top3Of(b.points) - top3Of(a.points)) || (b.entry.ts - a.entry.ts));
    const best = getRun(ranked[0].entry.id, project.id);

    const latest = used[used.length - 1].entry;
    const size = latest.grid_size;
    const byPoint = new Map<string, number[]>();
    const coords = new Map<string, { lat: number; lng: number }>();
    for (const s of used) {
      for (const p of s.points) {
        const key = `${p.row}:${p.col}`;
        if (!coords.has(key)) coords.set(key, pointCoords(s.entry, p));
        if (p.failed || p.rank_unresolved) continue;
        byPoint.set(key, [...(byPoint.get(key) ?? []), Math.min(p.rank ?? 21, 21)]);
      }
    }
    const median = (values: number[]) => {
      const sorted = [...values].sort((x, y) => x - y);
      const mid = Math.floor(sorted.length / 2);
      return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    };
    const points: Array<{ row: number; col: number; lat: number; lng: number; rank: number | null; scans: number }> = [];
    for (let row = 0; row < size; row += 1) {
      for (let col = 0; col < size; col += 1) {
        const key = `${row}:${col}`;
        const values = byPoint.get(key) ?? [];
        const m = values.length ? Math.round(median(values)) : 21;
        points.push({ row, col, ...(coords.get(key) ?? pointCoords(latest, { row, col } as GridPoint)), rank: m >= 21 ? null : m, scans: values.length });
      }
    }
    const ranks = points.map((p) => p.rank);
    const found = ranks.filter((r): r is number => r != null);
    const average = {
      method: 'median rank per point across runs_used (outside top 20 = 21; 21 shows as 20+)',
      runs: used.length,
      center: center(latest.center), grid_size: size, spacing_km: latest.spacing_km, keyword: latest.keyword, business: businessOf(latest),
      summary: {
        visibility: shareOfVoice(ranks, points.length),
        average_rank: found.length ? Math.round((found.reduce((s, r) => s + r, 0) / found.length) * 10) / 10 : null,
        top3: found.filter((r) => r <= 3).length,
        found: found.length,
        total: points.length,
        mrt_average_position: Math.round((ranks.reduce<number>((s, r) => s + (r ?? 21), 0) / points.length) * 10000) / 10000,
      },
      points,
      // Semrush MRT heatmap shape, as on a run (no diff: an average has no previous run).
      positions: points.map((p) => ({ point: { id: `r${p.row}c${p.col}`, coordinates: { lat: p.lat, lng: p.lng } }, ...(p.rank != null ? { position: p.rank } : {}) })),
    };
    return { ...base, best, average };
  }
  return null;
}
