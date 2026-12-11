'use client';

import { useActionState, useEffect, useState, useTransition, type FormEvent } from 'react';
import { Pause, Play, Plus, Settings } from 'lucide-react';
import {
  addClientAction, addKeywordAction, changeRadiusAction, deleteKeywordAction, deleteLocationAction, pauseScansAction, resumeScansAction, runNowAction,
  updateScheduleAction, type ActionState,
} from '../clients/actions';
import Modal, { BTN_DANGER, BTN_PRIMARY, BTN_SECONDARY, FormMessage, INPUT, LABEL, useKeepFormAction } from './Modal';
import ScheduleFields, { type ScheduleDefaults } from './ScheduleFields';
import { RADIUS_OPTIONS_MI } from '@/lib/grid-radius';

const EMPTY: ActionState = {};

export function AddClientButton() {
  return (
    <Modal title="Add client" triggerClassName={BTN_PRIMARY} trigger={<><Plus className="h-4 w-4" aria-hidden="true" />Add client</>}>
      {() => <AddClientForm />}
    </Modal>
  );
}

function AddClientForm() {
  const [state, action, pending] = useKeepFormAction(addClientAction, EMPTY);
  return (
    <form onSubmit={action} className="flex flex-col gap-3">
      <p className="text-sm text-slate-600 dark:text-slate-400">One client per clinic website. Multi-location clinics are one client with several locations.</p>
      <div>
        <label htmlFor="client-name" className={LABEL}>Client name</label>
        <input id="client-name" name="name" required autoFocus placeholder="Example PT & Wellness" className={INPUT} />
      </div>
      <div>
        <label htmlFor="client-domain" className={LABEL}>Website domain</label>
        <input id="client-domain" name="domain" required placeholder="example-pt.com" className={INPUT} />
      </div>
      <FormMessage state={state} />
      <button type="submit" disabled={pending} className={BTN_PRIMARY}>{pending ? 'Adding…' : 'Add client'}</button>
    </form>
  );
}

/** What adding a keyword will do, shown on the review step. */
export interface AddKeywordSummary {
  gridText: string;
  scheduleText: string;
  costText: string;
}

export function AddKeywordButton({ projectId, locationId, locationLabel, summary }: {
  projectId: string; locationId: string; locationLabel: string; summary: AddKeywordSummary;
}) {
  return (
    <Modal title={`Add keyword to ${locationLabel}`} trigger={<><Plus className="h-4 w-4" aria-hidden="true" />Add keyword</>}>
      {() => <AddKeywordForm projectId={projectId} locationId={locationId} locationLabel={locationLabel} summary={summary} />}
    </Modal>
  );
}

function AddKeywordForm({ projectId, locationId, locationLabel, summary }: {
  projectId: string; locationId: string; locationLabel: string; summary: AddKeywordSummary;
}) {
  const [state, dispatch, pending] = useActionState(addKeywordAction.bind(null, projectId, locationId), EMPTY);
  const [, startTransition] = useTransition();
  const [keyword, setKeyword] = useState('');
  const [reviewing, setReviewing] = useState(false);
  const trimmed = keyword.replace(/\s+/g, ' ').trim();

  // After a keyword is added, clear the field for the next one; an error goes back to editing.
  useEffect(() => {
    if (state.message) { setKeyword(''); setReviewing(false); }
    if (state.error) setReviewing(false);
  }, [state]);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!trimmed) return;
    if (!reviewing) { setReviewing(true); return; }
    const formData = new FormData();
    formData.set('keyword', trimmed);
    startTransition(() => dispatch(formData));
  };

  return (
    <form onSubmit={submit} className="flex flex-col gap-3">
      {!reviewing ? (
        <>
          <div>
            <label htmlFor="new-keyword" className={LABEL}>Keyword</label>
            <input id="new-keyword" value={keyword} onChange={(e) => setKeyword(e.target.value)} required autoFocus placeholder="sports physical therapy" className={INPUT} />
          </div>
          <FormMessage state={state} />
          <button type="submit" disabled={!trimmed} className={BTN_PRIMARY}>Review</button>
        </>
      ) : (
        <>
          <div className="rounded-xl border border-blue-200 bg-blue-50 p-3.5 text-sm text-blue-950 dark:border-blue-900 dark:bg-blue-950 dark:text-blue-100">
            <p className="font-black">Add &ldquo;{trimmed}&rdquo; to {locationLabel}?</p>
            <ul className="mt-2 list-disc space-y-1 pl-5">
              <li>Same grid as the location: {summary.gridText}.</li>
              <li>The first scan <strong>starts right away</strong> ({summary.costText}) and becomes this keyword&apos;s starting point.</li>
              <li>After that it runs with the location&apos;s other keywords: {summary.scheduleText}.</li>
            </ul>
          </div>
          <div className="flex gap-2">
            <button type="submit" disabled={pending} className={BTN_PRIMARY}>{pending ? 'Adding…' : 'Add keyword and start scan'}</button>
            <button type="button" disabled={pending} onClick={() => setReviewing(false)} className={BTN_SECONDARY}>Back</button>
          </div>
        </>
      )}
    </form>
  );
}

/**
 * Type-to-confirm, then "Are you sure?": a delete needs the exact name and a second, deliberate click.
 * The server checks the typed name again.
 */
function DeleteConfirm({ expected, what, detail, action }: {
  expected: string;
  /** e.g. "location", "keyword" */
  what: string;
  detail: string;
  action: (state: ActionState, formData: FormData) => Promise<ActionState>;
}) {
  const [state, dispatch, pending] = useActionState(action, EMPTY);
  const [, startTransition] = useTransition();
  const [typed, setTyped] = useState('');
  const [armed, setArmed] = useState(false);
  const matches = typed.trim().toLowerCase() === expected.trim().toLowerCase();
  const inputId = `confirm-delete-${what}`;

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!matches) return;
    if (!armed) { setArmed(true); return; }
    const formData = new FormData();
    formData.set('confirm', typed);
    startTransition(() => dispatch(formData));
  };

  return (
    <section className="flex flex-col gap-3 rounded-xl border border-red-200 p-4 dark:border-red-900">
      <h3 className="text-sm font-black text-red-800 dark:text-red-300">Delete {what}</h3>
      <p className="text-sm text-slate-700 dark:text-slate-300">{detail} This can&apos;t be undone.</p>
      <form onSubmit={submit} className="flex flex-col gap-2">
        <label htmlFor={inputId} className={LABEL}>Type <span className="font-black">{expected}</span> to confirm</label>
        <input id={inputId} value={typed} onChange={(e) => { setTyped(e.target.value); setArmed(false); }} autoComplete="off" className={INPUT} />
        <FormMessage state={state} />
        {!armed ? (
          <button type="submit" disabled={!matches} className={`${BTN_DANGER} self-start`}>Delete {what}</button>
        ) : (
          <div role="alertdialog" aria-label={`Confirm deleting this ${what}`} className="flex flex-col gap-2 rounded-xl bg-red-50 p-3 dark:bg-red-950">
            <p className="text-sm font-black text-red-900 dark:text-red-200">Are you sure? This permanently deletes the {what} and its scan history.</p>
            <div className="flex gap-2">
              <button type="submit" disabled={pending} autoFocus className={BTN_DANGER}>{pending ? 'Deleting…' : 'Yes, delete permanently'}</button>
              <button type="button" disabled={pending} onClick={() => setArmed(false)} className={BTN_SECONDARY}>Cancel</button>
            </div>
          </div>
        )}
      </form>
    </section>
  );
}

export interface KeywordSettingsProps {
  projectId: string;
  locationId: string;
  seriesId: string;
  keyword: string;
  locationLabel: string;
  locationHref: string;
  details: Array<{ label: string; value: string }>;
  scheduleText: string;
  onlyKeyword: boolean;
}

export function KeywordSettingsButton(props: KeywordSettingsProps) {
  return (
    <Modal title="Keyword settings" wide trigger={<><Settings className="h-4 w-4" aria-hidden="true" />Settings</>}>
      {() => (
        <div className="flex flex-col gap-5">
          <section className="flex flex-col gap-2">
            <h3 className="text-sm font-black">&ldquo;{props.keyword}&rdquo;</h3>
            <dl className="grid grid-cols-[140px_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-sm">
              {props.details.map((d) => (
                <div key={d.label} className="contents">
                  <dt className="font-bold text-slate-600 dark:text-slate-400">{d.label}</dt>
                  <dd className="break-words text-slate-900 dark:text-slate-100">{d.value}</dd>
                </div>
              ))}
            </dl>
          </section>
          <section className="flex flex-col gap-1.5 border-t border-slate-100 pt-4 dark:border-slate-800">
            <h3 className="text-sm font-black">Schedule</h3>
            <p className="text-sm text-slate-700 dark:text-slate-300">{props.scheduleText}</p>
            <p className="text-xs text-slate-500">
              Keywords at a location run together, so the schedule is set for the whole location.{' '}
              <a href={props.locationHref} className="font-bold text-blue-600 hover:text-blue-800">Change it in {props.locationLabel} settings</a>
            </p>
          </section>
          <DeleteConfirm
            expected={props.keyword}
            what="keyword"
            detail={`Deletes "${props.keyword}" from ${props.locationLabel}, with every past scan (the starting point too) and its schedule.${props.onlyKeyword ? ` It's the only keyword here, so ${props.locationLabel} goes away too.` : ''}`}
            action={deleteKeywordAction.bind(null, props.projectId, props.locationId, props.seriesId)}
          />
        </div>
      )}
    </Modal>
  );
}

/**
 * Change radius: pick a radius, review what it means for reporting, then confirm. Use it case by case,
 * e.g. 1.5 mi for a clinic in a dense city where 5 mi reaches areas its patients don't come from.
 */
function ChangeRadiusForm({ projectId, locationId, radiusMi, scheduledKeywords, mapCostText }: {
  projectId: string; locationId: string; radiusMi: number | null; scheduledKeywords: number; mapCostText: string;
}) {
  const [state, dispatch, pending] = useActionState(changeRadiusAction.bind(null, projectId, locationId), EMPTY);
  const [, startTransition] = useTransition();
  const [radius, setRadius] = useState('');
  const [reviewing, setReviewing] = useState(false);
  const maps = scheduledKeywords === 1 ? 'map' : 'maps';

  useEffect(() => {
    if (state.message) { setRadius(''); setReviewing(false); }
    if (state.error) setReviewing(false);
  }, [state]);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!radius) return;
    if (!reviewing) { setReviewing(true); return; }
    const formData = new FormData();
    formData.set('radius_mi', radius);
    startTransition(() => dispatch(formData));
  };

  return (
    <form onSubmit={submit} className="mt-1 flex flex-col gap-3">
      {!reviewing ? (
        <>
          <div>
            <label htmlFor="change-radius" className={LABEL}>Change radius</label>
            <select id="change-radius" value={radius} onChange={(e) => setRadius(e.target.value)} className={INPUT}>
              <option value="">Pick a new radius…</option>
              {RADIUS_OPTIONS_MI.filter((r) => r !== radiusMi).map((r) => <option key={r} value={String(r)}>{r} mi</option>)}
            </select>
            <p className="mt-1 text-xs text-slate-500">Only for clients where {radiusMi ?? 5} mi doesn&apos;t fit, e.g. a dense city where the outer grid reaches areas patients don&apos;t come from.</p>
          </div>
          <FormMessage state={state} />
          <button type="submit" disabled={!radius} className={`${BTN_SECONDARY} self-start`}>Review</button>
        </>
      ) : (
        <>
          <div className="rounded-xl border border-amber-200 bg-amber-50 p-3.5 text-sm text-amber-950 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-100">
            <p className="font-black">Move {scheduledKeywords === 1 ? 'this location\'s map' : `all ${scheduledKeywords} ${maps}`} {radiusMi != null ? `from ${radiusMi} mi ` : ''}to {radius} mi?</p>
            <ul className="mt-2 list-disc space-y-1 pl-5">
              <li><strong>No data is lost.</strong> Every past scan stays viewable under Past maps.</li>
              <li><strong>The trend starts over.</strong> A {radius} mi map can&apos;t be compared with the old one, so its first scan becomes the new starting point. Don&apos;t put month-over-month numbers from before and after the switch side by side in a report.</li>
              <li><strong>Expect the numbers to jump.</strong> A tighter grid usually shows a better average rank because it drops the far edges. That reflects the area that matters, not an SEO win.</li>
              <li><strong>The old {maps} stop scanning.</strong> Reports and the API move to the new {maps} once {scheduledKeywords === 1 ? 'its' : 'their'} first scan is in.</li>
              <li>The first {scheduledKeywords === 1 ? 'scan starts' : 'scans start'} <strong>right away</strong> ({mapCostText} per map), then {scheduledKeywords === 1 ? 'it keeps' : 'they keep'} the current schedule.</li>
            </ul>
          </div>
          <FormMessage state={state} />
          <div className="flex gap-2">
            <button type="submit" disabled={pending} className={BTN_PRIMARY}>{pending ? 'Changing…' : `Change to ${radius} mi and start scan`}</button>
            <button type="button" disabled={pending} onClick={() => setReviewing(false)} className={BTN_SECONDARY}>Back</button>
          </div>
        </>
      )}
    </form>
  );
}

/** Run now for one keyword (seriesId) or the whole location (null). */
export function RunNowButton({ projectId, locationId, seriesId, label }: { projectId: string; locationId: string; seriesId: string | null; label: string }) {
  const [state, setState] = useState<ActionState>(EMPTY);
  const [pending, startTransition] = useTransition();
  return (
    <div className="relative">
      <button
        type="button"
        disabled={pending}
        className={BTN_SECONDARY}
        onClick={() => startTransition(async () => setState(await runNowAction(projectId, locationId, seriesId)))}
      >
        <Play className="h-4 w-4" aria-hidden="true" />{pending ? 'Queuing…' : label}
      </button>
      {(state.error || state.message) && (
        <div className="absolute right-0 top-full z-40 mt-2 w-80">
          <FormMessage state={state} />
        </div>
      )}
    </div>
  );
}

export interface LocationSettingsProps {
  projectId: string;
  locationId: string;
  locationName: string;
  locationLabel: string;
  schedule: ScheduleDefaults | null;
  timeZone: string;
  gridText: string;
  keywordCount: number;
  /** Maps retired by a radius change, deleted with the location. */
  pastMapCount: number;
  oneTimeOnly: boolean;
  /** The radius the location's maps share, or null when they differ. */
  radiusMi: number | null;
  /** Scheduled keywords (each gets a new map on a radius change). */
  scheduledKeywords: number;
  /** "about $0.10" for one scan of one map. */
  mapCostText: string;
  /** Every scheduled keyword here is paused. */
  paused: boolean;
}

export function LocationSettingsButton(props: LocationSettingsProps) {
  return (
    <Modal title={`${props.locationLabel} settings`} wide trigger={<><Settings className="h-4 w-4" aria-hidden="true" />Settings</>}>
      {() => <LocationSettings {...props} />}
    </Modal>
  );
}

/**
 * Pause / resume scans. Pausing is for a client who drops SEO: scheduled scans stop, but the maps, every
 * past scan (the starting point too) and the schedule settings are kept, unlike Delete location.
 */
function PauseScans({ projectId, locationId, paused, scheduledKeywords }: { projectId: string; locationId: string; paused: boolean; scheduledKeywords: number }) {
  const [state, dispatch, pending] = useActionState((paused ? resumeScansAction : pauseScansAction).bind(null, projectId, locationId), EMPTY);
  const [, startTransition] = useTransition();
  const [armed, setArmed] = useState(false);
  const keywords = scheduledKeywords === 1 ? 'keyword' : `all ${scheduledKeywords} keywords`;

  useEffect(() => { setArmed(false); }, [paused, state]);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!paused && !armed) { setArmed(true); return; }
    startTransition(() => dispatch());
  };

  return (
    <section className="flex flex-col gap-2 border-t border-slate-100 pt-4 dark:border-slate-800">
      <h3 className="text-sm font-black">{paused ? 'Scans paused' : 'Pause scans'}</h3>
      <p className="text-sm text-slate-600 dark:text-slate-400">
        {paused
          ? 'No scheduled scans run here. Every past scan is kept. Resuming picks the saved schedule back up from the next regular slot; missed weeks aren\'t made up.'
          : 'For a client who drops SEO: stops the scheduled scans for this location but keeps every past scan (the starting point too) and the schedule settings. You can resume any time.'}
      </p>
      <form onSubmit={submit} className="flex flex-col gap-2">
        <FormMessage state={state} />
        {paused ? (
          <button type="submit" disabled={pending} className={`${BTN_PRIMARY} self-start`}><Play className="h-4 w-4" aria-hidden="true" />{pending ? 'Resuming…' : 'Resume scans'}</button>
        ) : !armed ? (
          <button type="submit" className={`${BTN_SECONDARY} self-start`}><Pause className="h-4 w-4" aria-hidden="true" />Pause scans</button>
        ) : (
          <div role="alertdialog" aria-label="Confirm pausing scans" className="flex flex-col gap-2 rounded-xl bg-amber-50 p-3 dark:bg-amber-950">
            <p className="text-sm font-black text-amber-900 dark:text-amber-200">Pause scans for {keywords} here? A scan already running still finishes.</p>
            <div className="flex gap-2">
              <button type="submit" disabled={pending} autoFocus className={BTN_PRIMARY}>{pending ? 'Pausing…' : 'Yes, pause scans'}</button>
              <button type="button" disabled={pending} onClick={() => setArmed(false)} className={BTN_SECONDARY}>Cancel</button>
            </div>
          </div>
        )}
      </form>
    </section>
  );
}

function LocationSettings({ projectId, locationId, locationName, schedule, timeZone, gridText, keywordCount, pastMapCount, oneTimeOnly, radiusMi, scheduledKeywords, mapCostText, paused }: LocationSettingsProps) {
  const [saveState, save, saving] = useKeepFormAction(updateScheduleAction.bind(null, projectId, locationId), EMPTY);
  return (
    <div className="flex flex-col gap-5">
      <section className="flex flex-col gap-3">
        <h3 className="text-sm font-black">Schedule</h3>
        {oneTimeOnly ? (
          <p className="text-sm text-slate-600 dark:text-slate-400">This location only has one-time scans, which are never scheduled. To track it, add it as a location on the client&apos;s page.</p>
        ) : (
          <form onSubmit={save} className="flex flex-col gap-3">
            <p className="text-sm text-slate-600 dark:text-slate-400">
              Applies to every scheduled keyword at this location. Changing the day or time moves the next scan.
              {paused && ' Scans are paused, so saving keeps them paused until you resume.'}
            </p>
            <ScheduleFields
              defaults={schedule ?? { frequency: 'weekly', day: 3, time_of_day: '12:00', queue_mode: 'standard' }}
              timeZoneNote={`Clinic time (${timeZone})`}
            />
            <FormMessage state={saveState} />
            <button type="submit" disabled={saving} className={`${BTN_PRIMARY} self-start`}>{saving ? 'Saving…' : 'Save schedule'}</button>
          </form>
        )}
      </section>

      {!oneTimeOnly && <PauseScans projectId={projectId} locationId={locationId} paused={paused} scheduledKeywords={scheduledKeywords} />}

      <section className="flex flex-col gap-1.5 border-t border-slate-100 pt-4 dark:border-slate-800">
        <h3 className="text-sm font-black">Grid</h3>
        <p className="text-sm text-slate-700 dark:text-slate-300">{gridText}</p>
        {oneTimeOnly ? (
          <p className="text-xs text-slate-500">One-time scans keep the grid they ran with.</p>
        ) : paused ? (
          <p className="text-xs text-slate-500">Resume scans to change the radius (the new maps scan right away).</p>
        ) : (
          <ChangeRadiusForm projectId={projectId} locationId={locationId} radiusMi={radiusMi} scheduledKeywords={scheduledKeywords} mapCostText={mapCostText} />
        )}
      </section>

      <DeleteConfirm
        expected={locationName}
        what="location"
        detail={`Deletes all ${keywordCount} ${keywordCount === 1 ? 'keyword' : 'keywords'} at this location${pastMapCount ? ` and ${pastMapCount} past ${pastMapCount === 1 ? 'map' : 'maps'}` : ''}, every past scan (the starting points too) and the schedule.${oneTimeOnly ? '' : ' To stop scans but keep the history (e.g. the client dropped SEO), use Pause scans instead.'}`}
        action={deleteLocationAction.bind(null, projectId, locationId)}
      />
    </div>
  );
}
