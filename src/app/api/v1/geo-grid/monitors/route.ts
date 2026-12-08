import { NextRequest, NextResponse } from 'next/server';
import { requireApiKey } from '@/lib/api-auth';
import { listMonitors } from '@/lib/grid-report';
import { getListingAddresses } from '@/lib/grid-addresses';
import { createMonitor, MonitorInputError, type CreateMonitorInput } from '@/lib/grid-import';

export const dynamic = 'force-dynamic';

/** GET /api/v1/geo-grid/monitors?q=&cid=&project= : every monitor with its latest completed run summary. */
export async function GET(request: NextRequest) {
  const denied = requireApiKey(request);
  if (denied) return denied;
  const params = request.nextUrl.searchParams;
  const monitors = listMonitors({ q: params.get('q') ?? undefined, cid: params.get('cid') ?? undefined, project: params.get('project') ?? undefined });
  // Patch fork: the listing's street address (null until the worker has looked it up), as on the Location page.
  const addresses = getListingAddresses(monitors.map((m) => m.business.cid));
  return NextResponse.json({
    monitors: monitors.map((m) => {
      const found = m.business.cid ? addresses.get(m.business.cid) : undefined;
      return { ...m, business: { ...m.business, address: found?.address || null, address_status: found?.status ?? null } };
    }),
  });
}

/**
 * Patch fork: POST /api/v1/geo-grid/monitors creates a monitor without running a scan:
 * it saves the weekly schedule (noon clinic time, Wednesdays by default) and imports any past
 * runs given in `runs[]` (e.g. copied from Semrush MRT). Safe to repeat for the same location.
 */
export async function POST(request: NextRequest) {
  const denied = requireApiKey(request);
  if (denied) return denied;
  let body: CreateMonitorInput;
  try {
    body = await request.json() as CreateMonitorInput;
  } catch {
    return NextResponse.json({ error: 'Body must be JSON.' }, { status: 400 });
  }
  try {
    return NextResponse.json(createMonitor(body), { status: 201 });
  } catch (error) {
    if (error instanceof MonitorInputError) return NextResponse.json({ error: error.message }, { status: 400 });
    throw error;
  }
}
