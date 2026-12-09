import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { NextRequest, NextResponse } from 'next/server';
import {
  claimDueGridSchedules, claimDueRankTrackerSchedules, claimDuePromptTrackerSchedules, getCredentials, getGridScheduleForProject, getPendingGridEntriesForProject,
  getProjects, getTrackedKeywordsForProject, getTrackedPrompts, pruneGridHistoryForProject, retryClaimedGridSchedule, retryClaimedRankTrackerSchedule, saveGridSearchPendingForProject, type GridSearchEntry,
} from '@/lib/db';
import { runPromptChecks } from '@/lib/prompt-tracker';
import { postGridTasksQueue } from '@/app/dashboard/local-finder/grid-api';
import { collectGridProgress, mapLimited } from '@/lib/grid-progress';
import { advanceRescans, newRescanCounters } from '@/lib/grid-rescan';
import { notifyGridAlert } from '@/lib/grid-alerts';
import { fillMissingListingAddresses } from '@/lib/grid-addresses';
import { collectRankProgress } from '@/lib/rank-progress';
import { queueStandardRankChecksForProject } from '@/lib/rank-queue';

export const dynamic = 'force-dynamic';

function getCronSecret() {
  if (process.env.CRON_SECRET?.trim()) return process.env.CRON_SECRET.trim();
  if (!process.env.CRON_SECRET_FILE) return null;
  try {
    return readFileSync(process.env.CRON_SECRET_FILE, 'utf8').trim() || null;
  } catch {
    return null;
  }
}

function isAuthorized(request: NextRequest) {
  const secret = getCronSecret();
  if (!secret) return false;
  const token = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '') ?? request.headers.get('x-cron-secret');
  return token === secret;
}

// Patch fork: starting scheduled runs and collecting results are two phases with their own lock, so a
// long collection (tens of thousands of task_get calls after a weekly run) never delays the next start.
// The worker calls ?phase=start and ?phase=collect on separate loops; no phase runs both (old behaviour).
let startInProgress = false;
let collectInProgress = false;

// Patch fork: Semrush MRT starts every scheduled map at its slot. Every due monitor is claimed in the
// same pass (cap only as a runaway backstop) and posted GEO_GRID_START_CONCURRENCY at a time. DataForSEO
// allows 2,000 calls a minute and 30 at once; one map is one call (81 tasks), collection uses 10 more.
const MAX_GRID_CLAIMS_PER_PASS = Math.max(1, Number.parseInt(process.env.GEO_GRID_MAX_CLAIMS_PER_PASS ?? '2000', 10) || 2000);
const START_CONCURRENCY = Math.min(15, Math.max(1, Number.parseInt(process.env.GEO_GRID_START_CONCURRENCY ?? '10', 10) || 10));
// Patch fork: retention (starting-point scan + last ~6 months) is OFF by default so no map scans are deleted.
// Set GRID_RETENTION_ENABLED=true on the app service to turn it back on. When on, it runs at most once a day.
let lastPruneAt = 0;

/**
 * Invoke this endpoint every 5–15 minutes from the platform scheduler. It claims
 * all due schedules before posting them to DataForSEO, so overlapping cron calls
 * cannot produce duplicate Geo-grid or Rank Tracker runs.
 */
export async function GET(request: NextRequest) {
  if (!getCronSecret()) {
    return NextResponse.json({ error: 'The Geo-grid worker secret is not configured.' }, { status: 503 });
  }
  if (!isAuthorized(request)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const credentials = getCredentials();
  if (!credentials) return NextResponse.json({ error: 'DataForSEO credentials are not configured.' }, { status: 503 });

  const phase = request.nextUrl.searchParams.get('phase');
  if (phase === 'start') {
    if (startInProgress) return NextResponse.json({ busy: true, phase });
    startInProgress = true;
    try { return NextResponse.json({ phase, ...(await runStarts(credentials)) }); } finally { startInProgress = false; }
  }
  if (phase === 'collect') {
    if (collectInProgress) return NextResponse.json({ busy: true, phase });
    collectInProgress = true;
    try { return NextResponse.json({ phase, ...(await runCollect(credentials)) }); } finally { collectInProgress = false; }
  }
  if (startInProgress || collectInProgress) return NextResponse.json({ busy: true });
  startInProgress = true;
  collectInProgress = true;
  try {
    const starts = await runStarts(credentials);
    startInProgress = false;
    return NextResponse.json({ ...starts, ...(await runCollect(credentials)) });
  } finally {
    startInProgress = false;
    collectInProgress = false;
  }
}

async function runStarts(credentials: { login: string; pass: string }) {
  const due = claimDueGridSchedules(Date.now(), MAX_GRID_CLAIMS_PER_PASS);
  const started: string[] = [];
  const failed: Array<{ seriesId: string; error: string }> = [];

  let gridRetries = 0;
  await mapLimited(due, START_CONCURRENCY, async (schedule) => {
    try {
      // Patch fork: at the weekly burst a claimed map can wait minutes for its turn. If its schedule
      // was removed meanwhile (keyword deleted, or retired by a radius change), don't scan or bill it.
      if (!getGridScheduleForProject(schedule.projectId, schedule.series_id)) return;
      const result = await postGridTasksQueue(
        schedule.keyword, schedule.center, schedule.grid_size, schedule.spacing_km, schedule.language,
        credentials.login, credentials.pass, schedule.queue_mode === 'priority' ? 'priority' : 'standard', schedule.series_id,
      );
      if (result.error) failed.push({ seriesId: schedule.series_id, error: result.error });
      const alertBase = {
        project_id: schedule.projectId, monitor_id: schedule.series_id,
        detail: { error: result.error ?? null, slot: new Date(schedule.scheduled_at).toISOString(), unclear_posts: schedule.unclear_posts + (result.unclear ? 1 : 0) },
      };
      // Patch fork: count accepted tasks, not task points (refused tasks are kept as retry-pending points).
      if (result.accepted === 0) {
        if (result.unclear) {
          // Patch fork: the answer was unclear (timeout, 5xx, odd body), so DataForSEO may have queued and
          // billed these tasks with no task id for us to collect. One retry, then stop; both are alerted.
          const retrying = retryClaimedGridSchedule(schedule.projectId, schedule, Date.now(), undefined, true);
          if (retrying) gridRetries += 1;
          void notifyGridAlert({ kind: 'scheduled_start_unclear', reason: retrying ? 'unclear_post_retrying' : 'unclear_post_stopped', ...alertBase });
          return;
        }
        // Refused (or never sent): nothing was queued or billed, so the slot can safely be attempted again.
        if (retryClaimedGridSchedule(schedule.projectId, schedule)) gridRetries += 1;
        else void notifyGridAlert({ kind: 'scheduled_start_failed', reason: 'retry_window_used', ...alertBase });
        return;
      }
      // Patch fork: some tasks were accepted, but others got an unclear answer: the run will end
      // incomplete (and alert as unsafe then); raise it now too.
      if (result.unclear) void notifyGridAlert({ kind: 'scheduled_start_unclear', reason: 'unclear_post_partial', ...alertBase });
      // A partial post is kept as-is: re-posting would bill the queued points twice.
      const entry: GridSearchEntry = {
        id: randomUUID(),
        series_id: schedule.series_id,
        ts: Date.now(),
        keyword: schedule.keyword,
        target: schedule.target,
        center: schedule.center,
        grid_size: schedule.grid_size,
        spacing_km: schedule.spacing_km,
        language: schedule.language,
        status: 'pending',
        queue_mode: schedule.queue_mode,
        cost: result.cost,
      };
      saveGridSearchPendingForProject(schedule.projectId, entry, result.taskPoints);
      started.push(entry.id);
    } catch (error) {
      // postGridTasksQueue reports API failures itself, so this is a local failure after
      // posting; retrying would bill the same points again.
      const message = error instanceof Error ? error.message : 'Could not start grid run.';
      failed.push({ seriesId: schedule.series_id, error: message });
      // Patch fork: billed tasks may now have no run to land in; never silent.
      void notifyGridAlert({ kind: 'scheduled_start_unclear', reason: 'start_error', project_id: schedule.projectId, monitor_id: schedule.series_id, detail: { error: message } });
    }
  });

  // Patch fork: the worker only prints a count, so name each failed start (monitor and reason) in the logs.
  for (const f of failed) console.error(`[geo-grid] scheduled run for monitor ${f.seriesId} did not start cleanly: ${f.error}`);
  return { due: due.length, started, failed, gridRetries };
}

async function runCollect(credentials: { login: string; pass: string }) {
  const dueRankSchedules = claimDueRankTrackerSchedules();

  let rankScheduled = 0;
  let rankScheduleRetries = 0;
  for (const schedule of dueRankSchedules) {
    try {
      const result = await queueStandardRankChecksForProject(
        schedule.projectId,
        getTrackedKeywordsForProject(schedule.projectId),
        credentials,
        parseInt(schedule.depth, 10) || 20,
      );
      rankScheduled += result.queued;
      if (result.failed) {
        retryClaimedRankTrackerSchedule(schedule.projectId, schedule.nextRunAt);
        rankScheduleRetries += 1;
      }
    } catch {
      retryClaimedRankTrackerSchedule(schedule.projectId, schedule.nextRunAt);
      rankScheduleRetries += 1;
    }
  }

  let pendingChecked = 0;
  let completed = 0;
  let rankPendingChecked = 0;
  let rankCompleted = 0;
  let rankFailed = 0;
  // Patch fork (temporary): in-place re-scans. Starts are paced across all projects per pass.
  const rescans = newRescanCounters();
  let rescanErrors = 0;
  let gridCollectErrors = 0;
  for (const project of getProjects()) {
    const pending = getPendingGridEntriesForProject(project.id);
    for (const entry of pending) {
      try {
        const status = await collectGridProgress(project.id, entry, credentials);
        pendingChecked += 1;
        if (status.status === 'done') completed += 1;
      } catch (error) {
        // Patch fork: DataForSEO failures are handled inside collectGridProgress, so this is a local
        // failure (e.g. unreadable stored data). The run stays pending and is retried next pass, but it
        // is counted and logged, not skipped silently.
        gridCollectErrors += 1;
        console.error(`[geo-grid] collecting run ${entry.id} (project ${project.id}) failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    try {
      await advanceRescans(project.id, credentials, rescans);
    } catch (error) {
      // Per-run errors are counted inside advanceRescans; this is a failure of the whole project step.
      rescanErrors += 1;
      console.error(`[geo-grid] re-scan pass failed for project ${project.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      const rankProgress = await collectRankProgress(project.id, credentials);
      rankPendingChecked += rankProgress.pending;
      rankCompleted += rankProgress.completed;
      rankFailed += rankProgress.failed;
    } catch {
      // A temporary API failure leaves local rank tasks pending for the next worker pass.
    }
  }

  // Prompt Tracker checks are synchronous (no task polling), so each due project runs to completion here.
  // A failed run is not retried: the calls already made would be billed again.
  const duePromptSchedules = claimDuePromptTrackerSchedules();
  let promptRuns = 0;
  let promptRunsFailed = 0;
  for (const schedule of duePromptSchedules) {
    try {
      const summary = await runPromptChecks(getTrackedPrompts(schedule.projectId), credentials, schedule.projectId);
      promptRuns += summary.ran;
      promptRunsFailed += summary.failed;
    } catch {
      promptRunsFailed += 1;
    }
  }

  // Patch fork: fill in missing location addresses a few at a time (display only, about $0.01 each).
  const addresses = await fillMissingListingAddresses(credentials);

  let gridRunsPruned = 0;
  if (process.env.GRID_RETENTION_ENABLED === 'true' && Date.now() - lastPruneAt > 86_400_000) {
    lastPruneAt = Date.now();
    for (const project of getProjects()) {
      try {
        gridRunsPruned += pruneGridHistoryForProject(project.id);
      } catch {
        // Retention is housekeeping; a failure here must not affect scans.
      }
    }
  }

  return {
    pendingChecked, completed, gridCollectErrors, gridRunsPruned,
    rescans: {
      started: rescans.started, collected: rescans.collected, swapped: rescans.swapped, held: rescans.held, orphaned: rescans.orphaned,
      errors: rescans.errors + rescanErrors,
    },
    rankSchedulesDue: dueRankSchedules.length, rankScheduled, rankScheduleRetries, rankPendingChecked, rankCompleted, rankFailed,
    promptSchedulesDue: duePromptSchedules.length, promptRuns, promptRunsFailed,
    addresses,
  };
}
