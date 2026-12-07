import { redirect } from 'next/navigation';
import { getBrandSettings } from '@/lib/brand-server';
import {
  getActiveProject, getCredentials, getSetting, getGridMonitorsLatest, getGridEntry, getGridEntryForProject, saveGridSearchForProject,
  saveGridSearchPendingForProject, getGridResults, getGridSeriesHistory, getGridSchedule, getGridScheduleForProject, saveGridSchedule, gridSeriesId,
  type GridSearchEntry, type GridPoint, type GridQueueMode,
} from '@/lib/db';
import { gridRunProjectError, isOneTimeOnlyProject } from '@/lib/grid-guardrails';
import { DEFAULT_GRID_SIZE, DEFAULT_RADIUS_MI, DEFAULT_SCHEDULE_FREQUENCY, DEFAULT_SCHEDULE_TIME, DEFAULT_SCHEDULE_WEEKDAY, radiusMiForSpacing, spacingKmForRadius } from '@/lib/grid-radius';
import { timeZoneForCenter } from '@/lib/grid-timezone';
import LocalFinderForm from '../local-finder/LocalFinderForm';
import GridPending from '../local-finder/GridPending';
import GridTimeline from '../local-finder/GridTimeline';
import type { GridPositionTrendPoint } from '../local-finder/GridPositionTrend';
import type { GridMapSnapshot } from '../local-finder/GridSnapshotMapPanel';
import HistorySidebar from '@/components/HistorySidebar';
import DeleteMonitorButton from '../local-finder/DeleteMonitorButton';
import { fetchGridSearch, postGridTasksQueue, stableGridId } from '../local-finder/grid-api';

interface SearchParams {
  keyword?: string;
  location_coordinate?: string;
  language?: string;
  grid_size?: string;
  spacing_km?: string;
  grid_target?: string;
  grid_history_id?: string;
  queue_mode?: string;
  schedule_monthly?: string;
  /** Patch fork: the project the form (or Run now link) was rendered with. */
  project_id?: string;
  /** Patch fork: set by updateGridSchedule to the project the schedule control was rendered with, when it no longer matches. */
  schedule_error?: string;
}

function formatDate(ts: number) {
  return new Date(ts).toLocaleString('en-GB', {
    day: 'numeric', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit', hour12: false,
  });
}

function gridRerunUrl(entry: { keyword: string; center: string; grid_size: number; spacing_km: number; target: string; language: string; queue_mode: string }, projectId: string, basePath = '/dashboard/geo-grid') {
  const p = new URLSearchParams({
    keyword: entry.keyword,
    location_coordinate: entry.center,
    grid_size: String(entry.grid_size),
    spacing_km: String(entry.spacing_km),
    grid_target: entry.target,
    language: entry.language,
    queue_mode: entry.queue_mode,
    mode: 'grid',
    project_id: projectId,
  });
  return `${basePath}?${p.toString()}`;
}

export default async function GeoGridPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const creds = getCredentials();
  const params = await searchParams;
  const gridHistoryId = params.grid_history_id;
  const project = getActiveProject();
  const oneTimeOnly = isOneTimeOnlyProject(project.id);

  const defaultLanguage = getSetting('default_language') ?? 'English';
  const defaultCoordinates = getSetting('default_coordinates') ?? '';
  const defaultDomain = getSetting('default_domain') ?? '';
  const brand = getBrandSettings();
  const brandName = brand.name;
  const brandLogoUrl = brand.logo ?? undefined;

  let gridResults: GridPoint[] | null = null;
  let gridEntry: GridSearchEntry | null = null;
  let gridPending: { id: string; totalPoints: number; queueMode: GridQueueMode } | null = null;
  let gridError: string | null = params.schedule_error ? gridRunProjectError(params.schedule_error, project, 'save') : null;

  // Load from history
  if (gridHistoryId) {
    const entry = getGridEntry(gridHistoryId);
    if (!entry) {
      gridError = 'Monitor not found.';
    } else if (entry.status === 'pending') {
      gridEntry = entry;
      gridPending = { id: entry.id, totalPoints: entry.grid_size ** 2, queueMode: entry.queue_mode };
    } else {
      gridResults = getGridResults(gridHistoryId);
      gridEntry = entry;
    }
  }

  // Fresh grid search
  if (!gridHistoryId && params.keyword?.trim() && params.location_coordinate && params.grid_target) {
    // Patch fork: refuse before the dedupe check and before any DataForSEO call when the scan
    // wasn't started from a form showing the project it would be saved to.
    const projectError = gridRunProjectError(params.project_id, project);
    if (projectError) {
      gridError = projectError;
    } else if (!creds) {
      gridError = 'DataForSEO credentials missing. Configure them in Settings.';
    } else {
      const gridSize = Math.min(Math.max(parseInt(params.grid_size ?? String(DEFAULT_GRID_SIZE), 10), 3), 11);
      const requestedSpacing = parseFloat(params.spacing_km ?? '');
      const spacingKm = Number.isFinite(requestedSpacing) && requestedSpacing > 0 ? requestedSpacing : spacingKmForRadius(DEFAULT_RADIUS_MI, gridSize);
      const queueMode = (['live', 'priority', 'standard'].includes(params.queue_mode ?? '') ? params.queue_mode : 'standard') as GridQueueMode;
      const language = params.language ?? defaultLanguage;
      const seriesId = gridSeriesId(
        params.keyword, params.location_coordinate, gridSize, spacingKm, params.grid_target, language,
      );

      const id = stableGridId(
        params.keyword, params.location_coordinate, gridSize, spacingKm, params.grid_target, queueMode,
      );

      // Patch fork: every read and write below names project.id, so a project switch during a
      // long live scan can't file the billed results under another project.
      if (!getGridEntryForProject(project.id, id)) {
        const baseEntry: GridSearchEntry = {
          id, ts: Date.now(),
          series_id: seriesId,
          keyword: params.keyword,
          target: params.grid_target,
          center: params.location_coordinate,
          grid_size: gridSize,
          spacing_km: spacingKm,
          language,
          status: 'done',
          queue_mode: queueMode,
        };

        if (queueMode === 'live') {
          const result = await fetchGridSearch(
            params.keyword, params.location_coordinate,
            gridSize, spacingKm, params.language ?? defaultLanguage,
            params.grid_target, creds.login, creds.pass,
          );
          if (result.error) {
            gridError = result.error;
          } else {
            saveGridSearchForProject(project.id, { ...baseEntry, cost: result.cost }, result.results);
          }
        } else {
          const result = await postGridTasksQueue(
            params.keyword, params.location_coordinate,
            gridSize, spacingKm, params.language ?? defaultLanguage,
            creds.login, creds.pass, queueMode,
          );
          if (result.error) gridError = result.error;
          // A failure after some chunks were posted still leaves billed tasks to collect. Patch fork:
          // count accepted tasks, since refused ones are kept as retry-pending points.
          if (result.accepted > 0) {
            saveGridSearchPendingForProject(project.id, { ...baseEntry, status: 'pending', cost: result.cost }, result.taskPoints);
          }
        }
      }

      // Patch fork: schedule the monthly scan at setup, at noon in the clinic's time zone. Outside the
      // new-entry block so ticking monthly on a re-run inside the dedupe window still schedules it.
      // Never in a one-time-only project (saveGridSchedule refuses those too).
      if (!gridError && params.schedule_monthly === '1' && !oneTimeOnly && !getGridScheduleForProject(project.id, seriesId)) {
        saveGridSchedule({
          series_id: seriesId, keyword: params.keyword, target: params.grid_target, center: params.location_coordinate,
          grid_size: gridSize, spacing_km: spacingKm, language, queue_mode: 'standard', frequency: DEFAULT_SCHEDULE_FREQUENCY,
          weekday: DEFAULT_SCHEDULE_WEEKDAY, time_of_day: DEFAULT_SCHEDULE_TIME,
          time_zone: timeZoneForCenter(params.location_coordinate) ?? 'America/New_York',
        }, project.id);
      }

      // Redirect to a stable history-id URL so every subsequent poll / router.refresh() looks up
      // this exact entry by id instead of recomputing stableGridId() — which is time-windowed and
      // would otherwise mint a new id (and restart the whole grid from scratch) once enough time
      // has passed, which is exactly what happens on long-running standard/priority queue searches.
      if (!gridError) {
        redirect(`/dashboard/geo-grid?grid_history_id=${id}#results`);
      }
    }
  }

  // Patch fork: one row per monitor with no cap (upstream listed only the newest 100 runs).
  const latestBySeries = getGridMonitorsLatest();
  const seriesRuns = gridEntry ? getGridSeriesHistory(gridEntry.series_id) : [];
  const selectedRunIndex = seriesRuns.findIndex((run) => run.id === gridEntry?.id);
  const previousRun = selectedRunIndex >= 0 ? seriesRuns[selectedRunIndex + 1] : undefined;
  const previousResults = previousRun?.status === 'done' ? getGridResults(previousRun.id) : null;
  const gridSchedule = gridEntry ? getGridSchedule(gridEntry.series_id) : null;
  const completedSeriesRuns = seriesRuns.filter((run) => run.status === 'done');
  const mapSnapshots: GridMapSnapshot[] = completedSeriesRuns.map((run, index) => {
    const precedingRun = completedSeriesRuns[index + 1];
    return {
      id: run.id,
      ts: run.ts,
      status: run.status,
      visibility: run.summary?.ato ?? null,
      cost: run.cost,
      results: getGridResults(run.id) ?? [],
      previousResults: precedingRun ? getGridResults(precedingRun.id) : null,
    };
  });
  const trend: GridPositionTrendPoint[] = seriesRuns
    .slice()
    .reverse()
    .flatMap((run) => {
      if (run.status !== 'done') return [];
      const points = getGridResults(run.id);
      if (!points) return [];
      const total = run.grid_size ** 2;
      return [{
        id: run.id,
        ts: run.ts,
        total,
        top3: points.filter((point) => point.rank !== null && point.rank <= 3).length,
        top4To7: points.filter((point) => point.rank !== null && point.rank >= 4 && point.rank <= 7).length,
        top8To10: points.filter((point) => point.rank !== null && point.rank >= 8 && point.rank <= 10).length,
        top11Plus: points.filter((point) => point.rank !== null && point.rank >= 11).length,
      }];
    });

  const formDefaults = {
    keyword: (params.keyword ?? gridEntry?.keyword ?? '').toString(),
    location: '',
    locationCoordinate: (params.location_coordinate ?? gridEntry?.center ?? '').toString(),
    defaultCenter: defaultCoordinates,
    language: (params.language ?? gridEntry?.language ?? defaultLanguage).toString(),
    device: 'desktop',
    os: 'windows',
    depth: '20',
    minRating: '',
    timeFilter: '',
    gridMode: true,
    forceGridMode: true,
    gridSize: (params.grid_size ?? gridEntry?.grid_size ?? DEFAULT_GRID_SIZE).toString(),
    spacingKm: (params.spacing_km ?? gridEntry?.spacing_km ?? '').toString(),
    gridTarget: (params.grid_target ?? gridEntry?.target ?? defaultDomain).toString(),
    queueMode: (params.queue_mode ?? gridEntry?.queue_mode ?? 'standard').toString(),
  };

  const monitorItems = latestBySeries.map((entry) => {
    const isActive = entry.series_id === gridEntry?.series_id;
    const isPending = entry.status === 'pending';
    return (
      <div key={entry.id} className={`px-5 py-3.5 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors ${isActive ? 'bg-blue-50 dark:bg-blue-950' : ''}`}>
        <a href={`/dashboard/geo-grid?grid_history_id=${entry.id}#results`} className="block min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <p className={`text-sm font-bold truncate ${isActive ? 'text-blue-700' : 'text-slate-800 dark:text-slate-200'}`}>
              {entry.keyword}
            </p>
            <span className="text-[10px] font-black text-slate-400 bg-slate-100 dark:bg-slate-800 px-1.5 py-0.5 rounded shrink-0">{entry.grid_size}×{entry.grid_size}</span>
            {isPending && (
              <span className="text-[10px] font-black text-amber-600 bg-amber-50 border border-amber-200 px-1.5 py-0.5 rounded shrink-0">Pending</span>
            )}
          </div>
          <p className="text-[11px] text-slate-400 mt-0.5 truncate">
            {entry.target} · {radiusMiForSpacing(entry.spacing_km, entry.grid_size)} mi radius
            {entry.cost !== undefined ? ` · $${entry.cost.toFixed(4)}` : ''}
          </p>
          {entry.summary && (
            <div className="flex items-center gap-2 mt-1.5">
              <div className="flex-1 h-1.5 bg-slate-100 dark:bg-slate-800 rounded-full overflow-hidden">
                <div className="h-full bg-emerald-500" style={{ width: `${entry.summary.ato}%` }} />
              </div>
              <span className="text-[10px] font-black text-emerald-600 tabular-nums shrink-0">{entry.summary.ato}%</span>
              <span className="text-[10px] text-slate-400 shrink-0">
                {entry.summary.avgRank !== null ? `avg #${entry.summary.avgRank}` : 'not found'} · {entry.summary.foundCount}/{entry.summary.totalPoints}
              </span>
            </div>
          )}
        </a>
        <div className="flex items-center justify-between gap-3 mt-1.5">
          <span className="text-[11px] text-slate-400">{formatDate(entry.ts)}</span>
          <div className="flex items-center gap-3">
          <DeleteMonitorButton runId={entry.id} compact />
          <a
            href={gridRerunUrl(entry, project.id)}
            className="text-[10px] font-black uppercase tracking-widest text-emerald-600 hover:text-emerald-800 transition-colors"
            title="Run this monitor now"
          >
            Run now ↻
          </a>
          </div>
        </div>
      </div>
    );
  });

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-black text-slate-900 dark:text-white tracking-tight">Geo-grid monitors</h1>
        <p className="text-sm text-slate-400 mt-1">Track a keyword and target domain across a location, then revisit its map over time.</p>
      </div>

      <div className="flex flex-col lg:flex-row gap-6 items-start">
        <div className="flex-1 min-w-0 space-y-6">
          <details className="group rounded-2xl border border-dashed border-blue-200 bg-blue-50/40 p-5 dark:border-blue-900/70 dark:bg-blue-950/20" open={latestBySeries.length === 0 || !!gridError}>
            <summary className="cursor-pointer list-none">
              <div className="flex items-center justify-between gap-4">
                <div>
                  <p className="text-sm font-black text-slate-900 dark:text-white">Add a location and keyword to monitor</p>
                  <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">Choose the map center, keyword, and target domain or business.</p>
                </div>
                <span className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-blue-600 text-lg font-medium text-white transition-transform group-open:rotate-45">+</span>
              </div>
            </summary>
            <div className="mt-5 border-t border-blue-100 pt-5 dark:border-blue-900/60"><LocalFinderForm defaults={formDefaults} projectId={project.id} projectName={project.name} oneTimeOnly={oneTimeOnly} /></div>
          </details>

          {!gridEntry && !gridError && latestBySeries.length > 0 && (
            <section aria-labelledby="monitor-list-title">
              <div className="flex items-end justify-between gap-4">
                <div>
                  <p className="text-[10px] font-black uppercase tracking-[0.18em] text-blue-600 dark:text-blue-400">Your monitoring</p>
                  <h2 id="monitor-list-title" className="mt-1 text-xl font-black tracking-tight text-slate-900 dark:text-white">Keyword &amp; location pairs</h2>
                </div>
                <span className="text-xs font-bold tabular-nums text-slate-400">{latestBySeries.length} active</span>
              </div>
              <div className="mt-4 grid gap-3 sm:grid-cols-2">
                {latestBySeries.map((entry) => (
                  <a key={entry.id} href={`/dashboard/geo-grid?grid_history_id=${entry.id}#results`} className="group relative overflow-hidden rounded-2xl border border-slate-200 bg-white p-5 transition-all hover:-translate-y-0.5 hover:border-blue-300 hover:shadow-lg hover:shadow-blue-950/5 dark:border-slate-800 dark:bg-slate-900 dark:hover:border-blue-800">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0"><p className="truncate text-base font-black text-slate-900 dark:text-white">{entry.keyword}</p><p className="mt-1 truncate text-xs font-semibold text-blue-600 dark:text-blue-400">{entry.target}</p></div>
                      <span className="shrink-0 rounded-md bg-slate-100 px-2 py-1 text-[10px] font-black tabular-nums text-slate-500 dark:bg-slate-800 dark:text-slate-400">{entry.grid_size}×{entry.grid_size}</span>
                    </div>
                    <div className="mt-5 flex items-end justify-between gap-3 border-t border-slate-100 pt-3 dark:border-slate-800">
                      <div className="text-[11px] text-slate-400"><p>{entry.center}</p><p className="mt-0.5">Last run {formatDate(entry.ts)}</p></div>
                      {entry.summary ? <div className="text-right"><p className="text-lg font-black tabular-nums text-emerald-600">{entry.summary.ato}%</p><p className="text-[10px] font-bold uppercase tracking-wider text-slate-400">visibility</p></div> : <p className="text-[10px] font-black uppercase tracking-widest text-amber-600">Processing</p>}
                    </div>
                    <span className="mt-4 block text-[10px] font-black uppercase tracking-widest text-slate-400 transition-colors group-hover:text-blue-600">Open monitor →</span>
                  </a>
                ))}
              </div>
            </section>
          )}

          <div id="results">
            {gridError && (
              <div className="bg-red-50 border border-red-100 text-red-600 text-sm rounded-xl px-4 py-3">{gridError}</div>
            )}
            {gridPending && gridEntry && (
              <GridPending
                searchId={gridPending.id}
                projectId={project.id}
                totalPoints={gridPending.totalPoints}
                queueMode={gridPending.queueMode}
                keyword={gridEntry.keyword}
                target={gridEntry.target}
                gridSize={gridEntry.grid_size}
                startedAt={gridEntry.ts}
              />
            )}
            {gridResults && gridEntry && (
              <>
                <GridTimeline
                  entry={gridEntry}
                  results={gridResults}
                  previousResults={previousResults}
                  snapshots={mapSnapshots}
                  schedule={gridSchedule}
                  brandName={brandName}
                  brandLogoUrl={brandLogoUrl}
                  brandColor={brand.color}
                  brandFooter={brand.footer}
                  brandStyle={brand}
                  trend={trend}
                  clinicTimeZone={timeZoneForCenter(gridEntry.center)}
                  projectId={project.id}
                  oneTimeOnly={oneTimeOnly}
                />
              </>
            )}
          </div>
        </div>

        {gridEntry && latestBySeries.length > 0 && (
          <HistorySidebar title="Monitors" items={monitorItems} />
        )}
      </div>
    </div>
  );
}
