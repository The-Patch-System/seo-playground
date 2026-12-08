import { NextRequest, NextResponse } from 'next/server';
import { requireApiKey } from '@/lib/api-auth';
import { setAllGridScheduleCadence, type GridScheduleFrequency } from '@/lib/db';
import { DEFAULT_SCHEDULE_FREQUENCY, DEFAULT_SCHEDULE_WEEKDAY } from '@/lib/grid-radius';

export const dynamic = 'force-dynamic';

/**
 * Patch fork (Dec 2026): POST /api/v1/geo-grid/schedules moves every scheduled monitor to one cadence.
 * Body: { action?: "preview" | "apply", frequency?: "weekly" | "monthly" | "daily", weekday?: number, time_of_day?: "HH:MM" }.
 * Defaults to weekly on Wednesday (weekday 3); time_of_day is kept per monitor unless given. Time zones are
 * never changed (each map runs at its clinic's local time). "preview" (the default) writes nothing.
 */
export async function POST(request: NextRequest) {
  const denied = requireApiKey(request);
  if (denied) return denied;
  let body: { action?: string; frequency?: string; weekday?: number; time_of_day?: string };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Body must be JSON.' }, { status: 400 });
  }
  const action = body.action ?? 'preview';
  if (action !== 'preview' && action !== 'apply') return NextResponse.json({ error: 'action must be "preview" or "apply".' }, { status: 400 });
  const frequency = (body.frequency ?? DEFAULT_SCHEDULE_FREQUENCY) as GridScheduleFrequency;
  if (!['daily', 'weekly', 'monthly'].includes(frequency)) return NextResponse.json({ error: 'frequency must be daily, weekly or monthly.' }, { status: 400 });
  let weekday: number | null = null;
  if (frequency === 'weekly') {
    weekday = body.weekday ?? DEFAULT_SCHEDULE_WEEKDAY;
    if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) return NextResponse.json({ error: 'weekday must be 0-6 (0 = Sunday).' }, { status: 400 });
  } else if (frequency === 'monthly') {
    weekday = body.weekday ?? 15;
    if (!Number.isInteger(weekday) || weekday < 1 || weekday > 28) return NextResponse.json({ error: 'For monthly, weekday is the day of month (1-28).' }, { status: 400 });
  }
  if (body.time_of_day !== undefined && !/^([01]\d|2[0-3]):[0-5]\d$/.test(body.time_of_day)) {
    return NextResponse.json({ error: 'time_of_day must be HH:MM (24 h).' }, { status: 400 });
  }
  const result = setAllGridScheduleCadence({ frequency, weekday, time_of_day: body.time_of_day }, action === 'apply');
  return NextResponse.json({
    action, applied: action === 'apply', cadence: { frequency, weekday, time_of_day: body.time_of_day ?? 'kept per monitor' },
    changed_count: result.changed.length, unchanged_count: result.unchanged,
    changed: result.changed.map((c) => ({ ...c, next_run_at: new Date(c.next_run_at).toISOString() })),
  });
}
