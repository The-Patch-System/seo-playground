import { NextRequest, NextResponse } from 'next/server';
import { requireApiKey } from '@/lib/api-auth';
import { getMonitorPeriod } from '@/lib/grid-report';

export const dynamic = 'force-dynamic';

const DAY = 86_400_000;

function parseDate(value: string | null, endOfDay: boolean): number | null {
  if (!value) return null;
  const ts = /^\d{4}-\d{2}-\d{2}$/.test(value) ? Date.parse(`${value}T00:00:00Z`) + (endOfDay ? DAY - 1 : 0) : Date.parse(value);
  return Number.isFinite(ts) ? ts : null;
}

/**
 * Patch fork (Dec 2026): GET /api/v1/geo-grid/monitors/{monitor_id}/period?days=30 (or ?from=YYYY-MM-DD&to=YYYY-MM-DD)
 * : the best-day run and the average-day map (median per point) over the period, for monthly reports.
 * Default: the last 30 days, matching the reporting agent's date range.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const denied = requireApiKey(request);
  if (denied) return denied;
  const { id } = await params;
  const search = request.nextUrl.searchParams;
  const now = Date.now();
  const days = Number.parseInt(search.get('days') ?? '30', 10);
  if (!Number.isFinite(days) || days < 1 || days > 366) return NextResponse.json({ error: 'days must be 1-366.' }, { status: 400 });
  const to = parseDate(search.get('to'), true) ?? now;
  const from = parseDate(search.get('from'), false) ?? to - days * DAY;
  if (search.get('from') && parseDate(search.get('from'), false) === null) return NextResponse.json({ error: 'from must be a date (YYYY-MM-DD).' }, { status: 400 });
  if (search.get('to') && parseDate(search.get('to'), true) === null) return NextResponse.json({ error: 'to must be a date (YYYY-MM-DD).' }, { status: 400 });
  if (from > to) return NextResponse.json({ error: 'from is after to.' }, { status: 400 });
  const result = getMonitorPeriod(id, { from, to }, search.get('project') ?? undefined);
  if (!result) return NextResponse.json({ error: 'Monitor not found.' }, { status: 404 });
  return NextResponse.json(result);
}
