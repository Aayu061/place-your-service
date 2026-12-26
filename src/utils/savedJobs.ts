/*
 * The job list and the opened jobs of today and tomorrow, kept on the phone so that they open without internet.
 * Records hold customer data: never log them. They belong to one technician and go at sign-out. Only the fields
 * named below are kept: no sign-in token, no price, no payment.
 */
import { technicianApi, TechExistingReportRef, TechJob } from '@/services/technicianApi';
import { addDaysIstIso, getIstTodayIso } from './date';
import { deleteRecords, techStore } from './reportDraftStore';

type Asset = NonNullable<TechJob['ac_assets']>;

export interface SavedJob {
  schedule: TechJob;
  siteAssets: Asset[];
  suggestedReportNumber: string;
  /** The server already has a report for this job: there is no form to fill. */
  filedNumber?: string;
  /** Taken from the job list: the site's AC units are not known. */
  listOnly?: boolean;
  savedAt: number;
}

interface Saved {
  savedAt: number;
  /** A list: the day it is of. */
  date?: string;
  jobs?: TechJob[];
  job?: SavedJob;
}

const store = () => techStore<Saved>('jobs');
const signedIn = (technicianId: string) =>
  technicianApi.getToken() !== null && technicianApi.getStoredTech()?.id === technicianId;

/** Today and tomorrow in India. Checked when a copy is saved and again when it is read. */
function isCurrent(date: string | undefined): boolean {
  const today = getIstTodayIso();
  const day = date?.slice(0, 10);
  return day === today || day === addDaysIstIso(today, 1);
}

const pick = <T extends object>(from: T | null | undefined, keys: readonly (keyof T)[]): T | null | undefined =>
  from && (Object.fromEntries(keys.filter((key) => key in from).map((key) => [key, from[key]])) as T);

const assetOnly = (asset: Asset) =>
  pick(asset, ['id', 'brand', 'model_number', 'room_location', 'asset_tag', 'serial_number', 'tonnage', 'refrigerant_type'])!;

const reportOnly = <T extends { report_number?: string; reportNumber?: string; status?: string; id?: string }>(r: T) => ({
  id: r.id ?? '',
  report_number: r.report_number || r.reportNumber || '',
  status: r.status ?? '',
});

function jobOnly(job: TechJob): TechJob {
  return {
    ...pick(job, [
      'id', 'schedule_number', 'status', 'scheduled_date', 'start_time', 'end_time', 'planned_service_type',
      'amc_id', 'service_request_id',
    ])!,
    customers: pick(job.customers, ['id', 'name', 'phone']),
    sites: pick(job.sites, ['id', 'site_name', 'address', 'city', 'landmark', 'pincode']),
    ac_assets: job.ac_assets && assetOnly(job.ac_assets),
    service_requests: pick(job.service_requests, ['id', 'issue_category', 'description']),
    service_reports: job.service_reports?.map(reportOnly),
    existingReport: job.existingReport && reportOnly(job.existingReport),
  };
}

const listId = (date: string) => `list|${date}`;
const jobId = (scheduleId: string) => `job|${scheduleId}`;

/** A phone that cannot keep or read the copy only means there is none. */
const quietly = <R>(work: Promise<R>, instead: R): Promise<R> => work.catch(() => instead);

export async function saveJobList(technicianId: string, date: string, jobs: TechJob[]): Promise<void> {
  if (!isCurrent(date) || !signedIn(technicianId)) return;
  const kept = jobs.filter((job) => job.scheduled_date?.slice(0, 10) === date).map(jobOnly);
  await quietly(store().put(technicianId, listId(date), { savedAt: Date.now(), date, jobs: kept }), 0);
}

export async function readJobList(technicianId: string, date: string): Promise<{ jobs: TechJob[]; savedAt: number } | null> {
  if (!isCurrent(date)) return null;
  const record = await quietly(store().get(technicianId, listId(date)), null);
  if (!record?.value.jobs) return null;
  return { jobs: record.value.jobs.filter((job) => isCurrent(job.scheduled_date)), savedAt: record.value.savedAt };
}

export async function saveJobDetail(
  technicianId: string,
  detail: {
    schedule: TechJob;
    existingReport?: TechExistingReportRef | null;
    suggestedReportNumber?: string;
    siteAssets?: Asset[];
  },
): Promise<void> {
  const { schedule, existingReport } = detail;
  if (!isCurrent(schedule.scheduled_date) || !signedIn(technicianId)) return;
  const savedAt = Date.now();
  const job: SavedJob = {
    schedule: jobOnly(schedule),
    siteAssets: (detail.siteAssets ?? []).map(assetOnly),
    suggestedReportNumber: detail.suggestedReportNumber ?? '',
    ...(existingReport ? { filedNumber: reportOnly(existingReport).report_number } : {}),
    savedAt,
  };
  await quietly(store().put(technicianId, jobId(schedule.id), { savedAt, job }), 0);
}

/** The opened job, or else what the saved list knows of it. */
export async function readJobDetail(technicianId: string, scheduleId: string): Promise<SavedJob | null> {
  const record = await quietly(store().get(technicianId, jobId(scheduleId)), null);
  const job = record?.value.job;
  if (job) return isCurrent(job.schedule.scheduled_date) ? job : null;
  for (const date of [getIstTodayIso(), addDaysIstIso(getIstTodayIso(), 1)]) {
    const list = await readJobList(technicianId, date);
    const listed = list?.jobs.find((j) => j.id === scheduleId);
    if (!listed) continue;
    const filed = listed.service_reports?.[0] ?? listed.existingReport;
    return {
      schedule: listed,
      siteAssets: listed.ac_assets ? [listed.ac_assets] : [],
      suggestedReportNumber: '',
      listOnly: true,
      ...(filed ? { filedNumber: filed.report_number } : {}),
      savedAt: list!.savedAt,
    };
  }
  return null;
}

/** Changes a job wherever it is saved. null removes it. */
async function changeSavedJob(
  technicianId: string,
  scheduleId: string,
  next: (job: TechJob) => TechJob | null,
  detail: (job: SavedJob) => SavedJob,
): Promise<void> {
  const records = await quietly(store().list(technicianId), []);
  for (const { id } of records) {
    await quietly(
      store().update(technicianId, id, (value) => {
        if (value?.job?.schedule.id === scheduleId) {
          const schedule = next(value.job.schedule);
          return schedule ? { ...value, job: { ...detail(value.job), schedule } } : null;
        }
        if (!value?.jobs?.some((job) => job.id === scheduleId)) return undefined;
        return { ...value, jobs: value.jobs.flatMap((job) => (job.id === scheduleId ? (next(job) ?? []) : job)) };
      }),
      null,
    );
  }
}

/** The server no longer gives this job to this technician. */
export const forgetJob = (technicianId: string, scheduleId: string) =>
  changeSavedJob(technicianId, scheduleId, () => null, (job) => job);

export const noteJobStatus = (technicianId: string, scheduleId: string, status: string) =>
  changeSavedJob(technicianId, scheduleId, (job) => ({ ...job, status }), (job) => job);

/** The server has confirmed this report: the saved job must not offer an empty form again. */
export const markJobFiled = (technicianId: string, scheduleId: string, reportNumber: string) =>
  changeSavedJob(
    technicianId,
    scheduleId,
    (job) => ({ ...job, service_reports: [{ id: '', report_number: reportNumber, status: 'SUBMITTED' }] }),
    (job) => ({ ...job, filedNumber: reportNumber }),
  );

/** At sign-out, everyone's; at sign-in, everyone's but the one signing in. */
export async function clearSavedJobs(keepTechnicianId?: string): Promise<void> {
  await quietly(deleteRecords('jobs', (record) => record.technicianId !== keepTechnicianId), undefined);
}

export async function deleteOldSavedJobs(): Promise<void> {
  await quietly(
    deleteRecords<Saved>('jobs', ({ value }) => !isCurrent(value.date ?? value.job?.schedule.scheduled_date)),
    undefined,
  );
}
