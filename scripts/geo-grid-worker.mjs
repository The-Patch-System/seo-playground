import { readFile } from 'node:fs/promises';

const interval = Math.max(Number.parseInt(process.env.GEO_GRID_WORKER_INTERVAL_MS ?? '60000', 10) || 60000, 10_000);
// Patch fork: the start check is a cheap query, so it runs more often and maps start within ~15 s of their slot.
const startInterval = Math.max(Number.parseInt(process.env.GEO_GRID_START_INTERVAL_MS ?? '15000', 10) || 15000, 5_000);
const appUrl = (process.env.GEO_GRID_WORKER_URL ?? `http://127.0.0.1:${process.env.PORT ?? '3000'}`).replace(/\/$/, '');
const endpoint = `${appUrl}/api/cron/geo-grid`;

async function getSecret() {
  if (process.env.CRON_SECRET?.trim()) return process.env.CRON_SECRET.trim();
  if (!process.env.CRON_SECRET_FILE) return null;
  try {
    return (await readFile(process.env.CRON_SECRET_FILE, 'utf8')).trim() || null;
  } catch {
    return null;
  }
}

// Patch fork: two independent loops. "start" claims and posts every due scheduled map at its slot
// (fast); "collect" polls DataForSEO for results (can take many minutes after a weekly run). Separate
// loops mean a long collection never delays a start, so maps start at their slot like Semrush MRT.
function loop(phase, timeoutMs) {
  let running = false;
  return async function run() {
    if (running) return;
    running = true;
    try {
      const secret = await getSecret();
      if (!secret) {
        console.error('[geo-grid-worker] No CRON_SECRET or CRON_SECRET_FILE is available; retrying shortly.');
        return;
      }
      const response = await fetch(`${endpoint}?phase=${phase}`, {
        headers: { Authorization: `Bearer ${secret}` },
        // Aborting early only hides the result: the server keeps working either way.
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) {
        console.error(`[geo-grid-worker] ${response.status} during the ${phase} phase.`);
        return;
      }
      const result = await response.json();
      if (result.busy) return;
      if (phase === 'start' && (result.due || result.started?.length || result.failed?.length)) {
        console.info(`[geo-grid-worker] start: due=${result.due ?? 0} started=${result.started?.length ?? 0} failed=${result.failed?.length ?? 0} retries=${result.gridRetries ?? 0}`);
      }
      if (phase === 'collect' && (result.pendingChecked || result.completed)) {
        console.info(`[geo-grid-worker] collect: checked=${result.pendingChecked ?? 0} completed=${result.completed ?? 0} errors=${result.gridCollectErrors ?? 0}`);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      console.error(`[geo-grid-worker] ${phase}: ${message}`);
    } finally {
      running = false;
    }
  };
}

const runStart = loop('start', 10 * 60_000);
const runCollect = loop('collect', 60 * 60_000);
console.info(`[geo-grid-worker] Checking ${endpoint}: starts every ${Math.round(startInterval / 1000)} s, collection every ${Math.round(interval / 1000)} s.`);
void runStart();
void runCollect();
const startTimer = setInterval(() => void runStart(), startInterval);
const timer = setInterval(() => void runCollect(), interval);

function stop() {
  clearInterval(startTimer);
  clearInterval(timer);
  process.exit(0);
}

process.once('SIGINT', stop);
process.once('SIGTERM', stop);
