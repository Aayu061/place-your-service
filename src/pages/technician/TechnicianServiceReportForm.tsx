import { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import {
  ArrowLeft,
  CheckCircle2,
  AlertCircle,
} from 'lucide-react';
import { technicianApi, TechJob, TechExistingReportRef } from '@/services/technicianApi';
import { ApiError, getApiErrorMessage } from '@/services/api/client';
import { formatSavedTime, getIstTodayIso } from '@/utils/date';
import { SavedJob, clearSavedJobs, forgetJob, readJobDetail, saveJobDetail } from '@/utils/savedJobs';
import { compressImageFileToJpeg } from '@/utils/mediaUpload';
import { PhotoSlot, dropPhoto, holdPhoto, ownsPhoto, takeOverPhoto } from '@/utils/photoUploads';
import { PhotoTile } from './PhotoTile';
import { Button } from '@/components/ui/Button';
import { mainButton, touchTarget } from './reportStyles';
import './tech.css';
import { usePhotoUploads } from './usePhotoUploads';
import { UpiQrCode } from '@/components/common/UpiQrCode';
import { COMPANY_BANK_DETAILS } from '@/config/companyPaymentDetails';
import {
  PM_SERVICE_TYPES,
  BREAKDOWN_REPAIR_TYPES,
  getBreakdownCategoryLabel,
} from '@/domain/breakdownTypes';
import { SignaturePad } from './SignaturePad';
import {
  ReportDraft,
  addToDraft,
  isPhotoMarked,
  loadDraft,
  markPhoto,
  toDataUrl,
  unmarkPhoto,
} from '@/utils/reportDraftStore';
import { useReportDraft } from './useReportDraft';
import { DraftNotice, SaveWarning } from './DraftNotice';
import {
  WaitingReport,
  getWaitingReport,
  onOutboxChange,
  otherNumberReason,
  NOT_THE_SAME_REPORT,
  halfSavedReason,
  listWaitingReports,
  sameContent,
  contentOf,
  queueReport,
  removeWaitingReport,
  sendReport,
  serverNumber,
  settleWaitingReport,
} from '@/utils/reportOutbox';
import { RemoveReportModal } from './RemoveReportModal';
import { WaitingReportCard } from './WaitingReportCard';

/** With a copy of the job on the phone, the server is waited for only this long. */
const SLOW_MS = 4000;

type JobDetail = Awaited<ReturnType<typeof technicianApi.getJobDetail>>;

/** The job from the server, or the copy on the phone when the server gives no answer. */
async function fetchJob(
  technicianId: string | null,
  scheduleId: string,
): Promise<{ detail?: JobDetail; copy?: SavedJob; later?: Promise<JobDetail> }> {
  const request = technicianApi.getJobDetail(scheduleId).then(
    (detail) => {
      if (technicianId) void saveJobDetail(technicianId, detail);
      return detail;
    },
    (error: unknown) => {
      const status = error instanceof ApiError ? error.statusCode : 0;
      if (technicianId && (status === 403 || status === 404)) void forgetJob(technicianId, scheduleId);
      if (status === 401) void clearSavedJobs();
      throw error;
    },
  );
  const copy = technicianId ? readJobDetail(technicianId, scheduleId) : Promise.resolve(null);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const slow = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), SLOW_MS);
    });
    const first = await Promise.race([request, slow]);
    if (first) return { detail: first };
    const saved = await copy;
    return saved ? { copy: saved, later: request } : { detail: await request };
  } catch (error) {
    const status = error instanceof ApiError ? error.statusCode : 0;
    const noAnswer = status === 0 || status === 408 || status === 429 || status >= 500;
    const saved = noAnswer ? await copy : null;
    if (saved) return { copy: saved };
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

const waitingNumbers = async (technicianId: string, scheduleId: string) =>
  (await listWaitingReports(technicianId))
    .filter((report) => report.scheduleId !== scheduleId)
    .map((report) => (report.payload.manualReportNumber ?? '').trim().toUpperCase());

/** The suggested number, counted up past those already waiting on this phone. */
function nextFree(suggested: string, taken: string[]): string {
  let number = suggested;
  while (taken.includes(number.toUpperCase()) && /\d$/.test(number)) {
    number = number.replace(/\d+$/, (digits) => String(Number(digits) + 1).padStart(digits.length, '0'));
  }
  return number;
}

const barButton = {
  ...mainButton,
  padding: '0 12px',
  borderRadius: 'var(--radius-md)',
  border: 'none',
  color: '#ffffff',
  fontWeight: 800,
  cursor: 'pointer',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  gap: '8px',
} as const;

type Field =
  | 'reportNumber' | 'reportedDate' | 'startTime' | 'endTime' | 'diagnosisFindings' | 'workPerformed'
  | 'technicianRemarks' | 'pendingItemDesc' | 'customerRep' | 'asset';
interface Problem {
  step: 1 | 2 | 3 | 4;
  field: Field;
  message: string;
  beside: string;
}

export interface TechnicianServiceReportFormProps {
  scheduleId: string;
  onBack: () => void;
  onSuccess: () => void;
  /** The portal's sign-out, which leads to the sign-in screen. */
  onSignIn?: () => void;
}

export function TechnicianServiceReportForm({
  scheduleId,
  onBack,
  onSuccess,
  onSignIn,
}: TechnicianServiceReportFormProps) {
  const [job, setJob] = useState<TechJob | null>(null);
  const [siteAssets, setSiteAssets] = useState<NonNullable<TechJob['ac_assets']>[]>([]);
  const [selectedAssetId, setSelectedAssetId] = useState<string>('');
  const [existingReport, setExistingReport] = useState<TechExistingReportRef | null>(null);
  const [isReadOnly, setIsReadOnly] = useState<boolean>(false);
  const [isLoading, setIsLoading] = useState(true);
  /** The job is the copy kept on the phone. */
  const [copy, setCopy] = useState<SavedJob | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Whose report this is: the technician signed in when the form opened, whatever another tab does later. */
  const [ownerId] = useState(() => technicianApi.getStoredTech()?.id ?? null);
  const [step, setStep] = useState<1 | 2 | 3 | 4>(1);
  /** Which way the last change of step went. None until there is one. */
  const [travel, setTravel] = useState({ step, way: '' });
  if (travel.step !== step) setTravel({ step, way: step > travel.step ? 'tech-step-forward' : 'tech-step-back' });
  /** The steps on which the technician has asked to go on: their wrong fields are marked. */
  const [checked, setChecked] = useState<ReadonlySet<number>>(new Set());
  /** The submitted report, while it is not sent. */
  const [unsent, setUnsent] = useState<WaitingReport | null>(null);
  const [isSending, setIsSending] = useState(false);
  const [givingUp, setGivingUp] = useState(false);
  /** The server has a report for this job and what is on the phone was not sent. */
  const [officeNotice, setOfficeNotice] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);

  // Form State
  const [reportNumber, setReportNumber] = useState('');
  const [assistantName, setAssistantName] = useState('');
  const [reportedDate, setReportedDate] = useState('');
  const [startTime, setStartTime] = useState('');
  const [endTime, setEndTime] = useState('');

  // Diagnostics & Asset Findings
  const [performedServiceType, setPerformedServiceType] = useState('DRY_SERVICE');
  const [filterCleaned, setFilterCleaned] = useState(false);
  const [coilJetWashed, setCoilJetWashed] = useState(false);
  const [drainCleared, setDrainCleared] = useState(false);
  const [electricalTightened, setElectricalTightened] = useState(false);

  // Gas recharge
  const [gasAdded, setGasAdded] = useState(false);
  const [gasType, setGasType] = useState('R32');
  const [gasQty, setGasQty] = useState('');

  // Outcome & Notes
  const [primaryOutcome, setPrimaryOutcome] = useState<'COMPLETED' | 'PENDING_PARTS' | 'PENDING_REPAIRS'>('COMPLETED');
  const [diagnosisFindings, setDiagnosisFindings] = useState('');
  const [workPerformed, setWorkPerformed] = useState('');
  const [technicianRemarks, setTechnicianRemarks] = useState('');
  const [pendingItemDesc, setPendingItemDesc] = useState('');

  // Customer Sign-off
  const [customerRep, setCustomerRep] = useState('');
  // The signature picture itself. "Digitally signed" is true only while there is one.
  const [signature, setSignature] = useState<string | null>(null);
  const isDigitallySigned = signature !== null;

  // Photo Evidence
  const [beforePhoto, setBeforePhoto] = useState<string | null>(null);
  const [afterPhoto, setAfterPhoto] = useState<string | null>(null);

  // Spot Billing & Payment Collection
  const [paymentCollected, setPaymentCollected] = useState(false);
  const [paymentMethod, setPaymentMethod] = useState<'UPI' | 'CASH' | 'CHEQUE' | 'NEFT'>('UPI');
  const [paymentAmount, setPaymentAmount] = useState<string>('');
  const [paymentReference, setPaymentReference] = useState<string>('');

  /** A photo still being read when the draft is discarded must not come back. */
  const discards = useRef(0);
  /** The latest choice for each photo wins; `reading` counts those not yet in the form. */
  const chosen = useRef({ before: 0, after: 0 });
  const reading = useRef(0);
  /** A photo chosen earlier never reached the draft: the app was closed meanwhile, or it could not be kept. */
  const [lost, setLost] = useState(() => ({
    before: ownerId !== null && isPhotoMarked(ownerId, scheduleId, 'before'),
    after: ownerId !== null && isPhotoMarked(ownerId, scheduleId, 'after'),
  }));
  const [form] = useState(() => {
    let settle!: () => void;
    /** Resolves once the form can hold a photo, or is closed. */
    const settled = new Promise<void>((resolve) => {
      settle = resolve;
    });
    return { settled, settle };
  });
  const slotKey = (slot: PhotoSlot) => `${ownerId}|${scheduleId}|${slot}`;

  // The app can be killed while the camera is open, so the mark is set before it opens.
  const markedEarlier = useRef({ before: false, after: false });
  /** A photo may be on its way from the camera. A browser without "cancel" never says it is not. */
  const cameraOpen = useRef(false);
  /** The report was confirmed meanwhile: the form says so instead of closing. */
  const sentRef = useRef(false);
  const [sentInCamera, setSentInCamera] = useState(false);
  const cameraOpened = (slot: PhotoSlot) => {
    cameraOpen.current = true;
    if (!ownerId) return;
    markedEarlier.current[slot] = isPhotoMarked(ownerId, scheduleId, slot);
    markPhoto(ownerId, scheduleId, slot);
  };
  /** No photo came of it. A mark that was there before is about another one, and stays. */
  const cameraCancelled = (slot: PhotoSlot) => {
    cameraOpen.current = false;
    if (ownerId && !markedEarlier.current[slot]) unmarkPhoto(ownerId, scheduleId, slot);
  };

  const applyPreset = (preset: 'PM_STANDARD' | 'GAS_LEAK' | 'BREAKDOWN_CHECK') => {
    if (preset === 'PM_STANDARD') {
      setFilterCleaned(true);
      setCoilJetWashed(true);
      setDrainCleared(true);
      setElectricalTightened(true);
      setGasAdded(false);
      setPrimaryOutcome('COMPLETED');
      setDiagnosisFindings('Filters washed, coils jet cleaned, drain line cleared.');
      setWorkPerformed('Full preventive maintenance servicing performed. Condenser & evaporator jet cleaned.');
    } else if (preset === 'GAS_LEAK') {
      setElectricalTightened(true);
      setGasAdded(true);
      setPrimaryOutcome('COMPLETED');
      setDiagnosisFindings('Refrigerant leak detected and pressure tested.');
      setWorkPerformed('Torqued and flared joints, nitrogen leak test, vacuumed to 500 microns, recharged gas.');
    } else if (preset === 'BREAKDOWN_CHECK') {
      setFilterCleaned(true);
      setElectricalTightened(true);
      setDiagnosisFindings('Diagnostic evaluation conducted on compressor, electrical circuitry, and PCB relays.');
      setWorkPerformed('Inspected control circuits and tested operational amperage under load.');
    }
  };

  const uploads = usePhotoUploads(ownerId, scheduleId, { before: beforePhoto, after: afterPhoto }, !isLoading && !isReadOnly);

  // Everything the technician can change, kept on the phone as a draft.
  const draftFields = useMemo<ReportDraft>(
    () => ({
      reportNumber, reportedDate, startTime, endTime, selectedAssetId, assistantName, performedServiceType,
      filterCleaned, coilJetWashed, drainCleared, electricalTightened, gasAdded, gasType, gasQty,
      primaryOutcome, diagnosisFindings, workPerformed, technicianRemarks, pendingItemDesc, customerRep,
      paymentCollected, paymentAmount, paymentMethod, paymentReference, beforePhoto, afterPhoto, signature,
    }),
    [reportNumber, reportedDate, startTime, endTime, selectedAssetId, assistantName, performedServiceType,
      filterCleaned, coilJetWashed, drainCleared, electricalTightened, gasAdded, gasType, gasQty,
      primaryOutcome, diagnosisFindings, workPerformed, technicianRemarks, pendingItemDesc, customerRep,
      paymentCollected, paymentAmount, paymentMethod, paymentReference, beforePhoto, afterPhoto, signature],
  );
  const applyDraft = useCallback((d: ReportDraft) => {
    setReportNumber(d.reportNumber!);
    setReportedDate(d.reportedDate!);
    setStartTime(d.startTime!);
    setEndTime(d.endTime!);
    setSelectedAssetId(d.selectedAssetId!);
    setAssistantName(d.assistantName!);
    setPerformedServiceType(d.performedServiceType!);
    setFilterCleaned(d.filterCleaned!);
    setCoilJetWashed(d.coilJetWashed!);
    setDrainCleared(d.drainCleared!);
    setElectricalTightened(d.electricalTightened!);
    setGasAdded(d.gasAdded!);
    setGasType(d.gasType!);
    setGasQty(d.gasQty!);
    setPrimaryOutcome(d.primaryOutcome!);
    setDiagnosisFindings(d.diagnosisFindings!);
    setWorkPerformed(d.workPerformed!);
    setTechnicianRemarks(d.technicianRemarks!);
    setPendingItemDesc(d.pendingItemDesc!);
    setCustomerRep(d.customerRep!);
    setPaymentCollected(d.paymentCollected!);
    setPaymentAmount(d.paymentAmount!);
    setPaymentMethod(d.paymentMethod!);
    setPaymentReference(d.paymentReference!);
    setBeforePhoto(d.beforePhoto!);
    setAfterPhoto(d.afterPhoto!);
    setSignature(d.signature!);
  }, []);
  const {
    status: draftStatus, recovered, load, begin, discard, finish, retry, startOver, submitted, touch, hasUnsubmitted,
  } = useReportDraft(scheduleId, draftFields, applyDraft, Boolean(job && !job.ac_assets));

  const leftRef = useRef(false);
  /** False once the form is closed: its late answer must not touch the draft of the one opened after it. */
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      // Not at once: React may run this and the effect again, for the same open form.
      queueMicrotask(() => {
        if (!aliveRef.current) form.settle();
      });
    };
  }, [form]);
  const readOnlyRef = useRef(isReadOnly);
  readOnlyRef.current = isReadOnly;
  useEffect(() => {
    if (!isLoading) form.settle();
  }, [isLoading, form]);

  /** `inherited`: chosen in an earlier opening of this job, so it may arrive before this form is filled. */
  const takePhoto = async (slot: PhotoSlot, shrunk: Promise<string>, inherited = false) => {
    const asked = discards.current;
    const mine = ++chosen.current[slot];
    const stale = () => asked !== discards.current || mine !== chosen.current[slot];
    reading.current += 1;
    // It counts as a change now: a confirmation arriving meanwhile must not close the form over it.
    touch();
    if (ownerId) markPhoto(ownerId, scheduleId, slot);
    setLost((now) => ({ ...now, [slot]: false }));
    try {
      const data = await shrunk;
      if (inherited) await form.settled;
      if (stale()) return;
      // The form was left meanwhile: straight into the draft, unless the job is open again and took it.
      if (!aliveRef.current || readOnlyRef.current) {
        if (ownerId && ownsPhoto(slotKey(slot), form)) {
          await addToDraft(ownerId, scheduleId, slot === 'before' ? { beforePhoto: data } : { afterPhoto: data });
        }
        return;
      }
      if (slot === 'before') setBeforePhoto(data);
      else setAfterPhoto(data);
    } catch {
      // With the form closed the mark stays, and says so next time.
      if (stale() || !aliveRef.current) return;
      if (ownerId) unmarkPhoto(ownerId, scheduleId, slot);
      setError('Failed to process photo from device.');
    } finally {
      reading.current -= 1;
    }
  };

  const choosePhoto = (slot: PhotoSlot, file: File) => {
    cameraOpen.current = false;
    if (sentRef.current) return;
    // Into the form, and so into the draft, at once; the upload follows from there.
    const shrunk = compressImageFileToJpeg(file).then(toDataUrl) as Promise<string>;
    holdPhoto(slotKey(slot), shrunk, form);
    return takePhoto(slot, shrunk);
  };

  useEffect(() => {
    for (const slot of ['before', 'after'] as const) {
      const shrunk = takeOverPhoto(slotKey(slot), form);
      if (shrunk) void takePhoto(slot, shrunk, true);
    }
    // Once, as the form opens.
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const onSuccessRef = useRef(onSuccess);
  onSuccessRef.current = onSuccess;
  /** The server has the report: drop the draft and go back, once. */
  const leave = useCallback(async (givenUp = false) => {
    if (leftRef.current || !aliveRef.current) return;
    // The report was given up and still arrived: whatever draft there is now was written afterwards.
    // One that cannot be read may be newer too.
    const newer = givenUp && ownerId ? await loadDraft(ownerId, scheduleId).catch(() => true) : null;
    if (leftRef.current || !aliveRef.current) return;
    // Typed after what was sent (after a Discard, say): leaving would delete it.
    if (newer || hasUnsubmitted()) {
      setError(
        'The office already received the report you sent before. What you typed since was not sent. Call the office.',
      );
      window.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }
    leftRef.current = true;
    discards.current += 1;
    // Closing now would lose the photo being taken without a word.
    const inCamera = cameraOpen.current;
    sentRef.current = inCamera;
    await finish();
    if (inCamera) setSentInCamera(true);
    else onSuccessRef.current();
  }, [finish, hasUnsubmitted, ownerId, scheduleId]);

  /** Numbers of the other reports waiting on this phone. The server would refuse a second use. */
  const [otherNumbers, setOtherNumbers] = useState<string[]>([]);
  useEffect(() => {
    if (!ownerId) return;
    const look = () => void waitingNumbers(ownerId, scheduleId).then(setOtherNumbers);
    look();
    return onOutboxChange(look);
  }, [scheduleId, ownerId]);

  // This job's report waiting to send is shown here (the portal leaves it out of its list), and it may be sent,
  // or refused, while this form is open.
  useEffect(() => {
    const show = () => {
      if (ownerId) void getWaitingReport(ownerId, scheduleId).then(setUnsent);
    };
    show();
    return onOutboxChange((event) => {
      if (event.type === 'changed') show();
      else if (event.scheduleId !== scheduleId) return;
      else if (event.type === 'sending') setIsSending(event.active);
      else void leave(event.givenUp);
    });
  }, [scheduleId, leave, ownerId]);

  /**
   * The server already has a report for this job. What is on the phone goes only when its number is the same;
   * otherwise it stays and the technician is told.
   */
  const meetServerReport = useCallback(
    async (existing: TechExistingReportRef, customerName: string) => {
      if (!ownerId) return;
      if (await getWaitingReport(ownerId, scheduleId)) {
        const result = await settleWaitingReport(ownerId, scheduleId, existing);
        if (result.kind === 'kept') setOfficeNotice(result.report.reason);
        return;
      }
      const stored = await load(true);
      if (!stored) return;
      const mine = stored.draft.reportNumber?.trim();
      const theirs = serverNumber(existing);
      const { draft } = stored;
      if (mine !== theirs) setOfficeNotice(otherNumberReason(theirs, mine));
      else if (existing.status === 'DRAFT') setOfficeNotice(halfSavedReason(existing));
      else if (
        // What the draft does not hold is as the form starts it.
        sameContent(existing, {
          primaryOutcome: draft.primaryOutcome ?? 'COMPLETED',
          customerRepresentative: draft.customerRep ?? customerName,
          assetId: draft.selectedAssetId,
          findings: draft.diagnosisFindings ?? '',
          work: draft.workPerformed ?? '',
        })
      ) void finish();
      else setOfficeNotice(NOT_THE_SAME_REPORT);
    },
    [scheduleId, load, finish, ownerId],
  );

  const removeMyCopy = async () => {
    setRemoving(false);
    if (ownerId) await removeWaitingReport(ownerId, scheduleId);
    await finish();
    setOfficeNotice(null);
  };

  // The form as it is before the job or a draft fills it.
  const blankRef = useRef(draftFields);

  const handleDiscardDraft = () => {
    discards.current += 1;
    uploads.before.stop();
    uploads.after.stop();
    dropPhoto(slotKey('before'));
    dropPhoto(slotKey('after'));
    // A report given up must not be sent later.
    if (ownerId) void removeWaitingReport(ownerId, scheduleId);
    setUnsent(null);
    applyDraft(discard());
    setStep(1);
    setError(null);
  };

  useEffect(() => {
    if (!scheduleId) return;
    let cancelled = false;

    /** The job's own values, with this technician's draft on top. */
    const openForm = async (schedule: TechJob, suggested: string, loadedSiteAssets: NonNullable<TechJob['ac_assets']>[]) => {
    const resolvedAssets =
      loadedSiteAssets && loadedSiteAssets.length > 0
        ? loadedSiteAssets
        : schedule.ac_assets
          ? [schedule.ac_assets]
          : [];

    const startValues: ReportDraft = {
      ...blankRef.current,
      customerRep: schedule.customers?.name || '',
      reportNumber: nextFree(suggested, ownerId ? await waitingNumbers(ownerId, scheduleId) : []),
      reportedDate: schedule.scheduled_date || getIstTodayIso(),
      startTime: schedule.start_time?.slice(0, 5) || '',
      endTime: schedule.end_time?.slice(0, 5) || '',
      selectedAssetId: schedule.ac_assets?.id || resolvedAssets[0]?.id || '',
      performedServiceType:
        schedule.planned_service_type || (schedule.amc_id ? 'DRY_SERVICE' : 'DIAGNOSTIC_INSPECTION'),
    };
    const stored = await load(true);
    if (cancelled) return;
    // A draft that names no unit may have been written before the unit list was there: the technician says which.
    if (stored && !schedule.ac_assets && resolvedAssets.length > 0) startValues.selectedAssetId = '';
    setSiteAssets(resolvedAssets);
    applyDraft(begin(startValues, stored));
    };

    fetchJob(ownerId, scheduleId)
      .then(async ({ detail, copy: saved, later }) => {
        if (cancelled) return;
        if (saved) {
          setCopy(saved);
          setJob(saved.schedule);
          // A filed report is not filled in again, and its details are not kept on the phone.
          if (saved.filedNumber) return;
          await openForm(saved.schedule, saved.suggestedReportNumber, saved.siteAssets);
          // On a slow line the answer still comes. Only the unit list is taken from it: nothing typed changes.
          void later?.then(
            (answer) => {
              if (cancelled || answer.existingReport) return;
              setSiteAssets(answer.siteAssets?.length ? answer.siteAssets : saved.siteAssets);
              setCopy({ ...saved, listOnly: false });
            },
            () => {},
          );
          return;
        }
        const { schedule, existingReport: loadedReport, suggestedReportNumber, siteAssets: loadedSiteAssets } = detail!;
        setJob(schedule);

        if (loadedReport) {
          await meetServerReport(loadedReport, schedule.customers?.name || '');
          if (cancelled) return;
          setExistingReport(loadedReport);
          setIsReadOnly(true);
          // Only the server's signature counts here.
          setSignature(loadedReport.customerSignatureUrl || loadedReport.customer_signature_url || null);
          setReportNumber(loadedReport.reportNumber || loadedReport.report_number || '');
          setReportedDate(loadedReport.serviceDate || loadedReport.service_date || schedule.scheduled_date || '');
          setCustomerRep(loadedReport.customerRepresentative || loadedReport.customer_representative || schedule.customers?.name || '');
          setTechnicianRemarks(loadedReport.technicianRemarks || loadedReport.technician_remarks || '');
          const outcome = loadedReport.primaryOutcome || loadedReport.primary_outcome;
          if (outcome === 'PENDING_PARTS' || outcome === 'PENDING_REPAIRS') {
            setPrimaryOutcome(outcome);
          } else {
            setPrimaryOutcome('COMPLETED');
          }

          const beforeUrl = loadedReport.beforePhotoUrl || loadedReport.before_photo_url;
          if (beforeUrl) {
            setBeforePhoto(beforeUrl);
          }
          const afterUrl = loadedReport.afterPhotoUrl || loadedReport.after_photo_url;
          if (afterUrl) {
            setAfterPhoto(afterUrl);
          }
          if (loadedReport.paymentCollected || loadedReport.payment_collected) {
            setPaymentCollected(true);
            setPaymentAmount(String(loadedReport.paymentAmount || loadedReport.payment_amount || '0'));
            const pMethod = loadedReport.paymentMethod || loadedReport.payment_method;
            if (pMethod === 'CASH' || pMethod === 'CHEQUE' || pMethod === 'NEFT') {
              setPaymentMethod(pMethod);
            } else {
              setPaymentMethod('UPI');
            }
            setPaymentReference(loadedReport.paymentReference || loadedReport.payment_reference || '');
          }
          const repAsset = loadedReport.assets?.[0];
          if (repAsset) {
            setDiagnosisFindings(repAsset.diagnosis_findings || repAsset.diagnosisFindings || '');
            setWorkPerformed(repAsset.work_performed || repAsset.workPerformed || '');
            setFilterCleaned(Boolean(repAsset.filter_cleaned || repAsset.filterCleaned || repAsset.work_performed?.includes('Filter')));
            setCoilJetWashed(Boolean(repAsset.coil_jet_washed || repAsset.coilJetWashed || repAsset.work_performed?.includes('Coil')));
            setDrainCleared(Boolean(repAsset.drain_cleared || repAsset.drainCleared || repAsset.work_performed?.includes('Drain')));
            setElectricalTightened(Boolean(repAsset.electrical_tightened || repAsset.electricalTightened || repAsset.work_performed?.includes('Electrical')));
            setGasAdded(Boolean(repAsset.refrigerant_added || repAsset.refrigerantAdded));
            setGasType(repAsset.refrigerant_type || repAsset.refrigerantType || 'R32');
            setGasQty(repAsset.refrigerant_qty_kg || repAsset.refrigerantQtyKg ? String(repAsset.refrigerant_qty_kg || repAsset.refrigerantQtyKg) : '');
          }
          return;
        }

        await openForm(schedule, suggestedReportNumber || '', loadedSiteAssets ?? []);
      })
      .catch(async (err: unknown) => {
        if (cancelled) return;
        setError(getApiErrorMessage(err, 'Failed to load appointment details.'));
        // No job (no network, perhaps): still show what this technician has already written.
        const stored = await load(false);
        if (!cancelled) applyDraft(begin(blankRef.current, stored));
      })
      .finally(() => {
        if (!cancelled) setIsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [scheduleId, load, begin, meetServerReport, applyDraft, ownerId]);

  // Never the first of the list by itself: the list can arrive after the technician has written about another unit.
  const activeAsset = siteAssets.find((a) => a.id === selectedAssetId) || job?.ac_assets || null;

  const unitsUnknown = Boolean(copy?.listOnly);
  const numberTaken = otherNumbers.includes(reportNumber.trim().toUpperCase());

  /** What is missing or wrong, in the order of the form. `message` heads the form, `beside` stands by the field. */
  const problems = (): Problem[] => {
    const found: Problem[] = [];
    const need = (wrong: boolean, step: Problem['step'], field: Field, message: string, beside = message) => {
      if (wrong) found.push({ step, field, message, beside });
    };
    const times = 'Service date, start time, and end time are required.';
    need(!reportNumber.trim(), 1, 'reportNumber', 'Report number is required.');
    need(!reportedDate, 1, 'reportedDate', times, 'Choose the service date.');
    need(!startTime, 1, 'startTime', times, 'Choose the start time.');
    need(!endTime, 1, 'endTime', times, 'Choose the end time.');
    need(numberTaken, 1, 'reportNumber', 'Another report waiting on this phone already uses this number.',
      'Another report waiting on this phone already uses this number. Use a different one.');
    need(!activeAsset && siteAssets.length > 0, 2, 'asset', 'Choose the AC unit you worked on.');
    need(Boolean(activeAsset) && diagnosisFindings.trim().length < 2, 3, 'diagnosisFindings',
      'Inspection findings & diagnosis are required (min 2 characters).');
    need(workPerformed.trim().length < 2, 3, 'workPerformed', 'Work performed description is required (min 2 characters).');
    need(technicianRemarks.trim().length < 3, 3, 'technicianRemarks',
      'Technician observations are required (min 3 characters).');
    need(primaryOutcome !== 'COMPLETED' && pendingItemDesc.trim().length < 2, 3, 'pendingItemDesc',
      'Please describe the pending spare parts or repair scope.');
    need(!customerRep.trim(), 4, 'customerRep', 'Customer representative acknowledgement name is required.');
    return found;
  };
  const wrongNow = problems();
  // A taken number is said at once; the rest after "Next".
  const besideOf = (field: Field) =>
    wrongNow.find((p) => p.field === field && (checked.has(p.step) || (field === 'reportNumber' && numberTaken)))
      ?.beside;
  /** For the field itself: what ties it to its message. */
  const fieldProps = (field: Field) => ({
    id: `rf-${field}`,
    'aria-invalid': Boolean(besideOf(field)),
    'aria-describedby': besideOf(field) ? `rf-${field}-error` : undefined,
  });
  const fieldError = (field: Field) =>
    besideOf(field) && (
      <span id={`rf-${field}-error`} style={{ fontSize: '14px', fontWeight: 700, color: 'var(--color-error-text)' }}>
        {besideOf(field)}
      </span>
    );
  /** "Next": stays on a step with something wrong on it. */
  const next = (from: 1 | 2 | 3, to: 2 | 3 | 4) => {
    const wrong = wrongNow.find((p) => p.step === from);
    setChecked((now) => new Set(now).add(from));
    setError(wrong?.message ?? null);
    if (!wrong) setStep(to);
  };

  // An error is brought into sight: the first marked field, or else the top of the form.
  useEffect(() => {
    if (!error) return;
    const field = document.querySelector('[aria-invalid="true"]');
    if (field) field.scrollIntoView?.({ block: 'center' });
    else window.scrollTo?.({ top: 0, behavior: 'smooth' });
  }, [error, step]);

  const withoutUnit = () => {
    const done = [
      filterCleaned && 'Filter cleaned',
      coilJetWashed && 'Coil jet washed',
      drainCleared && 'Drain cleared',
      electricalTightened && 'Electrical tightened',
    ].filter(Boolean);
    return [
      workPerformed.trim(),
      diagnosisFindings.trim() && `Findings: ${diagnosisFindings.trim()}`,
      done.length > 0 && `Checklist: ${done.join(', ')}`,
      gasAdded && `Gas charged: ${gasType}${gasQty.trim() ? ` ${gasQty.trim()} kg` : ''}`,
    ].filter(Boolean).join('\n') || null;
  };

  const handleSubmit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    cameraOpen.current = false;
    if (!job) {
      setError(
        'The job is not loaded, so this report cannot be sent yet. Go back and open the job again when there is internet.',
      );
      window.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }

    // "Pending" details are asked for on their step only, as before.
    const wrong = problems().find((p) => p.field !== 'pendingItemDesc');
    if (wrong) {
      setChecked(new Set([1, 2, 3, 4]));
      setError(wrong.message);
      setStep(wrong.step);
      return;
    }
    if (reading.current) {
      setError('The photo is still being read. Press Send report again in a moment.');
      return;
    }
    const signedInId = technicianApi.getStoredTech()?.id;
    if (!ownerId || signedInId !== ownerId) {
      setError(
        signedInId
          ? 'Someone else is signed in on this phone now. This report was not sent. Sign in again as yourself.'
          : 'You are signed out. Sign in again to send this report.',
      );
      window.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }

    try {
      setIsSubmitting(true);
      setError(null);
      setUnsent(null);

      const payload = {
        scheduleId,
        manualReportNumber: reportNumber.trim(),
        assistantName: assistantName.trim() || null,
        reportedVisitDate: reportedDate,
        startTime: startTime.slice(0, 5),
        endTime: endTime.slice(0, 5),
        serviceExecutionType: performedServiceType,
        primaryOutcome,
        // With no AC unit the report has no place for what was typed about one: it goes into the text.
        workDescription: activeAsset
          ? workPerformed.trim() || diagnosisFindings.trim() || null
          : withoutUnit(),
        technicianRemarks: technicianRemarks.trim(),
        customerRepresentative: customerRep.trim(),
        customerAcknowledgement: isDigitallySigned
          ? 'Digitally Signed by Customer on Field Device'
          : 'Confirmed on-site by Customer Representative',
        signatureDataUrl: signature,
        beforePhotoUrl: beforePhoto,
        afterPhotoUrl: afterPhoto,
        paymentCollected,
        paymentAmount: paymentCollected && paymentAmount ? Number(paymentAmount) : 0,
        paymentMethod: paymentCollected ? paymentMethod : null,
        paymentReference: paymentCollected && paymentReference ? paymentReference.trim() : null,
        assets: activeAsset
          ? [
              {
                assetId: activeAsset.id,
                assetTag: activeAsset.asset_tag,
                brand: activeAsset.brand,
                modelNumber: activeAsset.model_number,
                roomLocation: activeAsset.room_location,
                diagnosisFindings: diagnosisFindings.trim(),
                workPerformed: workPerformed.trim(),
                assetOutcome: primaryOutcome,
                finalCondition: primaryOutcome === 'COMPLETED' ? 'Good' : 'Fair',
                filterCleaned,
                coilJetWashed,
                drainCleared,
                electricalTightened,
                refrigerantAdded: gasAdded,
                refrigerantType: gasAdded ? gasType : null,
                refrigerantQtyKg: gasAdded && gasQty ? Number(gasQty) : null,
              },
            ]
          : [],
        items:
          primaryOutcome !== 'COMPLETED' && pendingItemDesc.trim().length >= 2
            ? [
                {
                  assetId: activeAsset?.id || null,
                  partDescription: pendingItemDesc.trim(),
                  quantity: 1,
                  isProcurementRequired: primaryOutcome === 'PENDING_PARTS',
                  isRevisitRequired: true,
                  actionRemarks: technicianRemarks.trim() || undefined,
                },
              ]
            : [],
      };

      // Kept on the phone before anything is sent; the sender asks the server first and never sends twice.
      const discarded = discards.current;
      submitted();
      await queueReport(ownerId, payload, job.customers?.name || '');
      const result = await sendReport(ownerId, scheduleId, { manual: true });
      if (result.kind === 'sent') {
        await leave(result.givenUp);
      } else if (result.kind === 'none') {
        // Nothing left to send. Unless it was discarded here, only the server can say what became of it.
        if (discarded !== discards.current) return;
        const { existingReport } = await technicianApi.getJobDetail(scheduleId);
        if (!existingReport) {
          setError('This report was not sent. It was removed from this phone in another window.');
          return;
        }
        // The server's report may be someone else's: what is here goes only when it is the same.
        const theirs = serverNumber(existingReport);
        if (theirs !== payload.manualReportNumber) setError(otherNumberReason(theirs, payload.manualReportNumber));
        else if (existingReport.status === 'DRAFT') setError(halfSavedReason(existingReport));
        else if (!sameContent(existingReport, contentOf(payload)) || hasUnsubmitted()) setError(NOT_THE_SAME_REPORT);
        else await leave();
      } else if (result.kind === 'busy') {
        setError('This report is being sent already. Wait a moment.');
      } else {
        setUnsent(result.report);
        window.scrollTo({ top: 0, behavior: 'smooth' });
      }
    } catch (err: unknown) {
      const msg = getApiErrorMessage(err, 'Failed to submit service report.');
      setError(msg);
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } finally {
      setIsSubmitting(false);
    }
  };

  if (isLoading) {
    return (
      <div style={{ padding: '32px', textAlign: 'center', color: 'var(--text-muted)', fontSize: 'var(--text-xs)' }}>
        Loading appointment details...
      </div>
    );
  }

  if (sentInCamera) {
    return (
      <div role="alert" style={{ display: 'flex', flexDirection: 'column', gap: '12px', padding: '16px', fontSize: '14px' }}>
        <span>Your report was sent. A photo you take now is not in it.</span>
        <Button type="button" style={touchTarget} onClick={() => onSuccessRef.current()}>
          Close report
        </Button>
      </div>
    );
  }

  if (copy?.filedNumber !== undefined) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', fontSize: '14px' }}>
        <strong>{copy.schedule.customers?.name}</strong>
        <span>{[copy.schedule.sites?.site_name, copy.schedule.sites?.address].filter(Boolean).join(', ')}</span>
        <span>{copy.schedule.customers?.phone}</span>
        <div role="status">
          This job already has report {copy.filedNumber}. Open it when there is internet to see it.
        </div>
        <Button type="button" style={touchTarget} onClick={onBack}>
          Back to Jobs
        </Button>
      </div>
    );
  }

  if (isReadOnly && existingReport) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-4)' }}>
        {/* Top Bar with Back Button */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <button
            type="button"
            onClick={onBack}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '6px',
              fontSize: 'var(--text-xs)',
              color: 'var(--text-secondary)',
              background: 'none',
              border: 'none',
              cursor: 'pointer',
              padding: 0,
              fontWeight: 600,
            }}
          >
            <ArrowLeft size={16} />
            <span>Back to Dashboard</span>
          </button>
          <div style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-xs)', fontWeight: 700, color: 'var(--text-primary)' }}>
            {job?.schedule_number}
          </div>
        </div>

        {officeNotice && (
          <div
            role="alert"
            style={{
              padding: '12px',
              borderRadius: 'var(--radius-md)',
              backgroundColor: 'var(--color-error-bg)',
              border: '1px solid var(--color-error-border)',
              color: 'var(--color-error-text)',
              fontSize: '14px',
              display: 'flex',
              flexDirection: 'column',
              gap: '8px',
            }}
          >
            <span>{officeNotice}</span>
            <button
              type="button"
              onClick={() => setRemoving(true)}
              style={{
                minHeight: '44px',
                fontSize: '14px',
                fontWeight: 700,
                alignSelf: 'flex-start',
                padding: '0 12px',
                borderRadius: 'var(--radius-md)',
                border: '1px solid var(--border-default)',
                backgroundColor: 'var(--bg-surface)',
                color: 'var(--text-primary)',
                cursor: 'pointer',
              }}
            >
              Remove my copy from this phone
            </button>
          </div>
        )}
        <RemoveReportModal isOpen={removing} onKeep={() => setRemoving(false)} onRemove={() => void removeMyCopy()} />

        {/* Informative Header Banner */}
        <div
          style={{
            padding: '16px',
            borderRadius: 'var(--radius-lg)',
            backgroundColor: 'rgba(34, 197, 94, 0.1)',
            border: '1px solid rgba(34, 197, 94, 0.3)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '12px',
          }}
        >
          <div>
            <div style={{ fontSize: 'var(--text-sm)', fontWeight: 800, color: 'var(--tech-green)', display: 'flex', alignItems: 'center', gap: '6px' }}>
              <CheckCircle2 size={18} />
              <span>Service Report #{reportNumber} Filed &amp; Archived</span>
            </div>
            <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-secondary)', marginTop: '2px' }}>
              This appointment has been completed. You are viewing the submitted field visit report in inspection mode.
            </div>
          </div>
          <button
            type="button"
            onClick={onBack}
            style={{
              padding: '6px 12px',
              borderRadius: 'var(--radius-md)',
              backgroundColor: 'var(--bg-surface)',
              border: '1px solid var(--border-default)',
              fontSize: 'var(--text-xs)',
              fontWeight: 700,
              cursor: 'pointer',
              whiteSpace: 'nowrap',
            }}
          >
            ← Back to Jobs
          </button>
        </div>

        {/* Visit & Asset Details */}
        <div
          style={{
            padding: '16px',
            borderRadius: 'var(--radius-lg)',
            backgroundColor: 'var(--bg-surface)',
            border: '1px solid var(--border-default)',
            display: 'flex',
            flexDirection: 'column',
            gap: '12px',
          }}
        >
          <div style={{ fontSize: 'var(--text-xs)', fontWeight: 800, textTransform: 'uppercase', color: 'var(--text-secondary)', letterSpacing: '0.05em' }}>
            Visit Summary
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '12px', fontSize: 'var(--text-xs)' }}>
            <div>
              <span style={{ color: 'var(--text-muted)' }}>Customer:</span>
              <div style={{ fontWeight: 700, color: 'var(--text-primary)' }}>{job?.customers?.name || 'Customer'}</div>
              <div style={{ color: 'var(--text-secondary)' }}>{job?.customers?.phone || ''}</div>
            </div>
            <div>
              <span style={{ color: 'var(--text-muted)' }}>Site Location:</span>
              <div style={{ fontWeight: 700, color: 'var(--text-primary)' }}>{job?.sites?.site_name || 'Main Site'}</div>
              <div style={{ color: 'var(--text-secondary)' }}>{job?.sites?.address || ''}</div>
            </div>
            <div>
              <span style={{ color: 'var(--text-muted)' }}>Visit Date:</span>
              <div style={{ fontWeight: 700, color: 'var(--text-primary)' }}>{reportedDate || job?.scheduled_date}</div>
            </div>
            <div>
              <span style={{ color: 'var(--text-muted)' }}>Primary Outcome:</span>
              <div style={{ fontWeight: 800, color: primaryOutcome === 'COMPLETED' ? 'var(--tech-green)' : '#d97706' }}>
                {primaryOutcome}
              </div>
            </div>
          </div>
        </div>

        {/* HVAC Maintenance Protocol Checklist */}
        <div
          style={{
            padding: '16px',
            borderRadius: 'var(--radius-lg)',
            backgroundColor: 'var(--bg-surface)',
            border: '1px solid var(--border-default)',
            display: 'flex',
            flexDirection: 'column',
            gap: '12px',
          }}
        >
          <div style={{ fontSize: 'var(--text-xs)', fontWeight: 800, textTransform: 'uppercase', color: 'var(--text-secondary)', letterSpacing: '0.05em' }}>
            HVAC Maintenance Protocol
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '8px', fontSize: 'var(--text-xs)' }}>
            <div style={{ padding: '8px', borderRadius: 'var(--radius-sm)', backgroundColor: filterCleaned ? 'rgba(34, 197, 94, 0.08)' : 'var(--bg-surface-subtle)', border: '1px solid var(--border-default)' }}>
              {filterCleaned ? '✅' : '⬜'} Air Filter Cleaned
            </div>
            <div style={{ padding: '8px', borderRadius: 'var(--radius-sm)', backgroundColor: coilJetWashed ? 'rgba(34, 197, 94, 0.08)' : 'var(--bg-surface-subtle)', border: '1px solid var(--border-default)' }}>
              {coilJetWashed ? '✅' : '⬜'} Coil Jet Washed
            </div>
            <div style={{ padding: '8px', borderRadius: 'var(--radius-sm)', backgroundColor: drainCleared ? 'rgba(34, 197, 94, 0.08)' : 'var(--bg-surface-subtle)', border: '1px solid var(--border-default)' }}>
              {drainCleared ? '✅' : '⬜'} Drain Line Cleared
            </div>
            <div style={{ padding: '8px', borderRadius: 'var(--radius-sm)', backgroundColor: electricalTightened ? 'rgba(34, 197, 94, 0.08)' : 'var(--bg-surface-subtle)', border: '1px solid var(--border-default)' }}>
              {electricalTightened ? '✅' : '⬜'} Electrical Tightened
            </div>
          </div>

          {gasAdded && (
            <div style={{ fontSize: 'var(--text-xs)', marginTop: '4px', padding: '8px 12px', borderRadius: 'var(--radius-sm)', backgroundColor: 'rgba(37, 99, 235, 0.08)', border: '1px solid rgba(37, 99, 235, 0.2)', color: '#2563eb', fontWeight: 600 }}>
              ❄️ Refrigerant Gas Added: {gasQty || '0.5'} kg ({gasType || 'R32'})
            </div>
          )}

          {workPerformed && (
            <div style={{ marginTop: '4px', fontSize: 'var(--text-xs)' }}>
              <span style={{ fontWeight: 700, color: 'var(--text-primary)' }}>Work Performed:</span>
              <div style={{ marginTop: '2px', color: 'var(--text-secondary)' }}>{workPerformed}</div>
            </div>
          )}

          {technicianRemarks && (
            <div style={{ marginTop: '4px', fontSize: 'var(--text-xs)' }}>
              <span style={{ fontWeight: 700, color: 'var(--text-primary)' }}>Technician Remarks:</span>
              <div style={{ marginTop: '2px', color: 'var(--text-secondary)' }}>{technicianRemarks}</div>
            </div>
          )}
        </div>

        {/* Photo Evidence */}
        {(beforePhoto || afterPhoto) && (
          <div
            style={{
              padding: '16px',
              borderRadius: 'var(--radius-lg)',
              backgroundColor: 'var(--bg-surface)',
              border: '1px solid var(--border-default)',
              display: 'flex',
              flexDirection: 'column',
              gap: '12px',
            }}
          >
            <div style={{ fontSize: 'var(--text-xs)', fontWeight: 800, textTransform: 'uppercase', color: 'var(--text-secondary)', letterSpacing: '0.05em' }}>
              Service Photo Proof
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '12px' }}>
              {beforePhoto && (
                <div>
                  <div style={{ fontSize: '14px', fontWeight: 600, color: 'var(--text-muted)', marginBottom: '4px' }}>Before Service</div>
                  <img src={beforePhoto} alt="Before Service" style={{ width: '100%', maxHeight: '180px', objectFit: 'cover', borderRadius: '8px', border: '1px solid var(--border-default)' }} />
                </div>
              )}
              {afterPhoto && (
                <div>
                  <div style={{ fontSize: '14px', fontWeight: 600, color: 'var(--text-muted)', marginBottom: '4px' }}>After Service</div>
                  <img src={afterPhoto} alt="After Service" style={{ width: '100%', maxHeight: '180px', objectFit: 'cover', borderRadius: '8px', border: '1px solid var(--border-default)' }} />
                </div>
              )}
            </div>
          </div>
        )}

        {/* Customer Sign-off & Spot Payment */}
        <div
          style={{
            padding: '16px',
            borderRadius: 'var(--radius-lg)',
            backgroundColor: 'var(--bg-surface)',
            border: '1px solid var(--border-default)',
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))',
            gap: '12px',
            fontSize: 'var(--text-xs)',
          }}
        >
          <div>
            <span style={{ color: 'var(--text-muted)' }}>Customer Sign-off:</span>
            <div style={{ fontWeight: 700, color: 'var(--text-primary)' }}>{customerRep || 'Customer Representative'}</div>
            <div style={{ color: 'var(--tech-green)', fontWeight: 600, marginTop: '2px' }}>
              {isDigitallySigned ? '✓ Digitally Signed on Field Device' : '✓ Verified On-Site'}
            </div>
          </div>
          <div>
            <span style={{ color: 'var(--text-muted)' }}>Spot Payment:</span>
            <div style={{ fontWeight: 700, color: 'var(--text-primary)' }}>
              {paymentCollected ? `₹${paymentAmount} via ${paymentMethod}` : 'No Payment Collected (AMC / Balance Due)'}
            </div>
            {paymentReference && <div style={{ color: 'var(--text-muted)', fontSize: '14px' }}>Ref: {paymentReference}</div>}
          </div>
        </div>

        <button
          type="button"
          onClick={onBack}
          style={{
            width: '100%',
            padding: '12px',
            borderRadius: 'var(--radius-md)',
            backgroundColor: 'var(--bg-surface-subtle)',
            border: '1px solid var(--border-default)',
            fontWeight: 700,
            fontSize: 'var(--text-xs)',
            cursor: 'pointer',
          }}
        >
          ← Return to Dispatch Queue
        </button>
      </div>
    );
  }

  return (
    // The room at the end is for the fixed bar.
    <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-4)', paddingBottom: draftStatus && 'failed' in draftStatus ? '140px' : '72px' }}>
      {/* Top Bar with Back Button */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <button
          type="button"
          onClick={onBack}
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: '6px',
            fontSize: 'var(--text-xs)',
            color: 'var(--text-secondary)',
            background: 'none',
            border: 'none',
            cursor: 'pointer',
            padding: 0,
            fontWeight: 600,
          }}
        >
          <ArrowLeft size={16} />
          <span>Back to Jobs</span>
        </button>
        <div style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-xs)', fontWeight: 700, color: 'var(--text-primary)' }}>
          {job?.schedule_number}
        </div>
      </div>

      {copy && (
        <div role="status" style={{ fontSize: '14px', fontWeight: 700, color: 'var(--text-secondary)' }}>
          Job details saved on this phone. Last updated {formatSavedTime(copy.savedAt)}.
        </div>
      )}

      {/* Error Alert Banner */}
      {error && (
        <div
          role="alert"
          style={{
            padding: 'var(--space-3)',
            borderRadius: 'var(--radius-md)',
            backgroundColor: 'var(--color-error-bg)',
            border: '1px solid var(--color-error-border)',
            color: 'var(--color-error-text)',
            fontSize: '14px',
            display: 'flex',
            alignItems: 'flex-start',
            gap: '8px',
          }}
        >
          <AlertCircle size={16} style={{ flexShrink: 0, marginTop: '2px' }} />
          <span>{error}</span>
        </div>
      )}

      {unsent && (
        <WaitingReportCard
          report={unsent}
          sending={isSending}
          alert={!error}
          onSignIn={onSignIn}
          // What is on the screen is what gets sent, so that nothing just typed is left behind.
          onSendNow={() => {
            if (job) void handleSubmit();
            // The job did not open, so there is no form to send: the report as it was submitted goes.
            else if (ownerId) void sendReport(ownerId, scheduleId, { manual: true }).catch(() => {});
          }}
          onRemove={() => setGivingUp(true)}
        />
      )}
      <RemoveReportModal
        isOpen={givingUp}
        onKeep={() => setGivingUp(false)}
        onRemove={() => {
          setGivingUp(false);
          handleDiscardDraft();
        }}
      />

      {(['before', 'after'] as const).map(
        (slot) =>
          lost[slot] &&
          !(slot === 'before' ? beforePhoto : afterPhoto) && (
            <div key={slot} role="alert" style={{ fontSize: '14px', fontWeight: 700, color: 'var(--color-error-text)' }}>
              No {slot} photo was saved. If you took one, take it again.
            </div>
          ),
      )}

      <DraftNotice
        status={draftStatus}
        recovered={recovered}
        onDiscard={handleDiscardDraft}
        onRetry={() => void retry()}
        onStartOver={() => void startOver()}
      />

      {/* Step Indicator Wizard Bar */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(4, 1fr)',
          gap: '2px',
          backgroundColor: 'var(--bg-surface)',
          padding: '6px',
          borderRadius: 'var(--radius-md)',
          border: '1px solid var(--border-default)',
          textAlign: 'center',
        }}
      >
        {[
          { num: 1, label: '1. Serial' },
          { num: 2, label: '2. Check' },
          { num: 3, label: '3. Outcome' },
          { num: 4, label: '4. Sign' },
        ].map((s) => (
          <button
            key={s.num}
            type="button"
            onClick={() => setStep(s.num as 1 | 2 | 3 | 4)}
            style={{
              padding: '6px 0',
              borderRadius: 'var(--radius-sm)',
              fontSize: '14px',
              fontWeight: 700,
              border: 'none',
              cursor: 'pointer',
              backgroundColor: step === s.num ? 'var(--color-brand)' : 'transparent',
              color: step === s.num ? '#ffffff' : 'var(--text-muted)',
              transition: 'all 0.15s ease',
            }}
          >
            {s.label}
          </button>
        ))}
      </div>

      {/* Main Form Container */}
      <form
        onSubmit={handleSubmit}
        style={{
          backgroundColor: 'var(--bg-surface)',
          border: '1px solid var(--border-default)',
          borderRadius: 'var(--radius-lg)',
          padding: 'var(--space-4)',
          boxShadow: 'var(--shadow-xs)',
          display: 'flex',
          flexDirection: 'column',
          gap: 'var(--space-4)',
        }}
      >
        {/* Keyed by the step, so that each one slides in as it comes. */}
        <div key={step} data-step className={travel.way}>
          {/* STEP 1: Context & Serial */}
          {step === 1 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-3)' }}>
              <div
                style={{
                  padding: '12px',
                  backgroundColor: 'var(--bg-surface-subtle)',
                  borderRadius: 'var(--radius-md)',
                  border: '1px solid var(--border-default)',
                }}
              >
                <span style={{ fontSize: '14px', fontWeight: 700, textTransform: 'uppercase', color: 'var(--text-muted)' }}>
                  Customer &amp; Site
                </span>
                <p style={{ fontSize: 'var(--text-xs)', fontWeight: 700, color: 'var(--text-primary)', margin: '2px 0 0 0' }}>
                  {job?.customers?.name}
                </p>
                <p style={{ fontSize: '14px', color: 'var(--text-secondary)', margin: '2px 0 0 0' }}>
                  {job?.sites?.site_name} · {job?.sites?.address}
                </p>
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                <label htmlFor="rf-reportNumber" style={{ fontSize: 'var(--text-xs)', fontWeight: 700, color: 'var(--text-primary)' }}>
                  Report Number *
                </label>
                <input
                  type="text"
                  {...fieldProps('reportNumber')}
                  value={reportNumber}
                  onChange={(e) => setReportNumber(e.target.value)}
                  placeholder="Auto-generated or enter paper slip no."
                  required
                  style={{
                    width: '100%',
                    padding: '10px 12px',
                    backgroundColor: 'var(--bg-surface-subtle)',
                    border: '1px solid var(--border-default)',
                    borderRadius: 'var(--radius-md)',
                    fontSize: 'var(--text-xs)',
                    fontFamily: 'var(--font-mono)',
                    fontWeight: 700,
                    color: 'var(--text-primary)',
                    boxSizing: 'border-box',
                    textTransform: 'uppercase',
                  }}
                />
                {fieldError('reportNumber')}
                <p style={{ fontSize: '14px', color: 'var(--text-muted)', margin: 0 }}>
                  {copy && !reportNumber
                    ? 'Type the number from your paper slip, or open this job again when there is internet.'
                    : 'Auto-generated serial report number (editable if overriding with a paper slip)'}
                </p>
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                <label style={{ fontSize: 'var(--text-xs)', fontWeight: 700, color: 'var(--text-primary)' }}>
                  Assistant / Helper Name (Optional)
                </label>
                <input
                  type="text"
                  value={assistantName}
                  onChange={(e) => setAssistantName(e.target.value)}
                  placeholder="Helper / Assistant Full Name"
                  style={{
                    width: '100%',
                    padding: '10px 12px',
                    backgroundColor: 'var(--bg-surface-subtle)',
                    border: '1px solid var(--border-default)',
                    borderRadius: 'var(--radius-md)',
                    fontSize: 'var(--text-xs)',
                    color: 'var(--text-primary)',
                    boxSizing: 'border-box',
                  }}
                />
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(130px, 1fr))', gap: '8px' }}>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                  <label htmlFor="rf-reportedDate" style={{ fontSize: '14px', fontWeight: 600, color: 'var(--text-secondary)' }}>Service Date</label>
                  <input
                    type="date"
                    {...fieldProps('reportedDate')}
                    value={reportedDate}
                    onChange={(e) => setReportedDate(e.target.value)}
                    style={{
                      padding: '8px 10px',
                      backgroundColor: 'var(--bg-surface-subtle)',
                      border: '1px solid var(--border-default)',
                      borderRadius: 'var(--radius-md)',
                      fontSize: 'var(--text-xs)',
                      color: 'var(--text-primary)',
                      boxSizing: 'border-box',
                    }}
                  />
                  {fieldError('reportedDate')}
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                  <label htmlFor="rf-startTime" style={{ fontSize: '14px', fontWeight: 600, color: 'var(--text-secondary)' }}>Start Time</label>
                  <input
                    type="time"
                    {...fieldProps('startTime')}
                    value={startTime}
                    onChange={(e) => setStartTime(e.target.value)}
                    style={{
                      padding: '8px 10px',
                      backgroundColor: 'var(--bg-surface-subtle)',
                      border: '1px solid var(--border-default)',
                      borderRadius: 'var(--radius-md)',
                      fontSize: 'var(--text-xs)',
                      color: 'var(--text-primary)',
                      boxSizing: 'border-box',
                    }}
                  />
                  {fieldError('startTime')}
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                  <label htmlFor="rf-endTime" style={{ fontSize: '14px', fontWeight: 600, color: 'var(--text-secondary)' }}>End Time</label>
                  <input
                    type="time"
                    {...fieldProps('endTime')}
                    value={endTime}
                    onChange={(e) => setEndTime(e.target.value)}
                    style={{
                      padding: '8px 10px',
                      backgroundColor: 'var(--bg-surface-subtle)',
                      border: '1px solid var(--border-default)',
                      borderRadius: 'var(--radius-md)',
                      fontSize: 'var(--text-xs)',
                      color: 'var(--text-primary)',
                      boxSizing: 'border-box',
                    }}
                  />
                  {fieldError('endTime')}
                </div>
              </div>
            </div>
          )}

          {/* STEP 2: AC Inspection Diagnostics */}
          {step === 2 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-3)' }}>
              <div
                style={{
                  padding: '12px',
                  backgroundColor: 'var(--bg-surface-subtle)',
                  borderRadius: 'var(--radius-md)',
                  border: '1px solid var(--border-default)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '6px',
                }}
              >
                <span style={{ fontSize: '14px', fontWeight: 700, textTransform: 'uppercase', color: 'var(--text-muted)' }}>
                  Inspected AC Equipment
                </span>
                {(siteAssets.length > 1 || (siteAssets.length === 1 && !activeAsset)) && (
                  <select
                    {...fieldProps('asset')}
                    aria-label="AC unit"
                    value={activeAsset?.id ?? ''}
                    onChange={(e) => setSelectedAssetId(e.target.value)}
                    style={{
                      width: '100%',
                      padding: '8px 10px',
                      backgroundColor: 'var(--bg-surface)',
                      border: '1px solid var(--border-default)',
                      borderRadius: 'var(--radius-md)',
                      fontSize: 'var(--text-xs)',
                      color: 'var(--text-primary)',
                      fontWeight: 600,
                      boxSizing: 'border-box',
                    }}
                  >
                    {!activeAsset && <option value="">Choose the AC unit</option>}
                    {siteAssets.map((asset) => (
                      <option key={asset.id} value={asset.id}>
                        {asset.asset_tag || 'Unit'} — {asset.brand} {asset.model_number} ({asset.room_location || 'Site'})
                      </option>
                    ))}
                  </select>
                )}
                {fieldError('asset')}
                {activeAsset ? (
                  <>
                    <p style={{ fontSize: 'var(--text-xs)', fontWeight: 700, color: 'var(--text-primary)', margin: '2px 0 0 0' }}>
                      {[activeAsset.brand, activeAsset.model_number].filter(Boolean).join(' ') || 'AC Unit'}{' '}
                      {activeAsset.room_location ? `(${activeAsset.room_location})` : ''}
                    </p>
                    <p style={{ fontSize: '14px', color: 'var(--text-secondary)', fontFamily: 'var(--font-mono)', margin: '2px 0 0 0' }}>
                      Tag: {activeAsset.asset_tag || 'Unassigned'}
                      {activeAsset.tonnage ? ` · ${activeAsset.tonnage} Ton` : ''}
                    </p>
                  </>
                ) : (
                  <p style={{ fontSize: 'var(--text-xs)', color: 'var(--text-secondary)', margin: '2px 0 0 0' }}>
                    {unitsUnknown
                      ? 'The AC unit list was not loaded. Open this job with internet to choose a unit. What you type is still sent in the report.'
                      : siteAssets.length > 0
                        ? 'Choose the AC unit you worked on.'
                        : 'Site-level service visit (no individual AC unit linked)'}
                  </p>
                )}
              </div>

              {/* Reported Customer Issue */}
              {job?.service_requests && (
                <div
                  style={{
                    padding: '10px 12px',
                    backgroundColor: 'rgba(245, 158, 11, 0.08)',
                    borderRadius: 'var(--radius-md)',
                    border: '1px solid rgba(245, 158, 11, 0.25)',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px' }}>
                    <span style={{ fontSize: '14px', fontWeight: 700, textTransform: 'uppercase', color: '#b45309' }}>
                      Reported Breakdown Symptom
                    </span>
                    {job.service_requests.issue_category && (
                      <span style={{ fontSize: '14px', fontWeight: 700, color: '#b45309', backgroundColor: 'rgba(245, 158, 11, 0.2)', padding: '2px 6px', borderRadius: '4px' }}>
                        {getBreakdownCategoryLabel(job.service_requests.issue_category)}
                      </span>
                    )}
                  </div>
                  <p style={{ fontSize: '14px', color: 'var(--text-primary)', margin: '4px 0 0 0', lineHeight: 1.4 }}>
                    <strong>Client Complaint:</strong> {job.service_requests.description}
                  </p>
                </div>
              )}

              {/* Quick Presets */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                <span style={{ fontSize: '14px', fontWeight: 700, color: 'var(--text-secondary)' }}>
                  ⚡ Quick Presets
                </span>
                <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    onClick={() => applyPreset('PM_STANDARD')}
                    style={{
                      padding: '6px 10px',
                      borderRadius: 'var(--radius-sm)',
                      fontSize: '14px',
                      fontWeight: 600,
                      backgroundColor: 'rgba(34, 197, 94, 0.1)',
                      border: '1px solid rgba(34, 197, 94, 0.3)',
                      color: 'var(--tech-green)',
                      cursor: 'pointer',
                    }}
                  >
                    ⚡ Standard PM Clean
                  </button>
                  <button
                    type="button"
                    onClick={() => applyPreset('GAS_LEAK')}
                    style={{
                      padding: '6px 10px',
                      borderRadius: 'var(--radius-sm)',
                      fontSize: '14px',
                      fontWeight: 600,
                      backgroundColor: 'rgba(59, 130, 246, 0.1)',
                      border: '1px solid rgba(59, 130, 246, 0.3)',
                      color: '#2563eb',
                      cursor: 'pointer',
                    }}
                  >
                    ❄️ Gas Leak Check
                  </button>
                  <button
                    type="button"
                    onClick={() => applyPreset('BREAKDOWN_CHECK')}
                    style={{
                      padding: '6px 10px',
                      borderRadius: 'var(--radius-sm)',
                      fontSize: '14px',
                      fontWeight: 600,
                      backgroundColor: 'rgba(245, 158, 11, 0.1)',
                      border: '1px solid rgba(245, 158, 11, 0.3)',
                      color: '#d97706',
                      cursor: 'pointer',
                    }}
                  >
                    🔧 Breakdown Diagnostic
                  </button>
                </div>
              </div>

              {/* Checklist */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                <label style={{ fontSize: 'var(--text-xs)', fontWeight: 700, color: 'var(--text-primary)' }}>Service Checklist</label>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: '8px', fontSize: 'var(--text-xs)' }}>
                  <label style={{ display: 'flex', alignItems: 'center', gap: '8px', padding: '10px', borderRadius: 'var(--radius-md)', backgroundColor: 'var(--bg-surface-subtle)', border: '1px solid var(--border-default)', cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={filterCleaned}
                      onChange={(e) => setFilterCleaned(e.target.checked)}
                    />
                    <span>Filter Cleaned</span>
                  </label>
                  <label style={{ display: 'flex', alignItems: 'center', gap: '8px', padding: '10px', borderRadius: 'var(--radius-md)', backgroundColor: 'var(--bg-surface-subtle)', border: '1px solid var(--border-default)', cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={coilJetWashed}
                      onChange={(e) => setCoilJetWashed(e.target.checked)}
                    />
                    <span>Coil Jet Washed</span>
                  </label>
                  <label style={{ display: 'flex', alignItems: 'center', gap: '8px', padding: '10px', borderRadius: 'var(--radius-md)', backgroundColor: 'var(--bg-surface-subtle)', border: '1px solid var(--border-default)', cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={drainCleared}
                      onChange={(e) => setDrainCleared(e.target.checked)}
                    />
                    <span>Drain Cleared</span>
                  </label>
                  <label style={{ display: 'flex', alignItems: 'center', gap: '8px', padding: '10px', borderRadius: 'var(--radius-md)', backgroundColor: 'var(--bg-surface-subtle)', border: '1px solid var(--border-default)', cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={electricalTightened}
                      onChange={(e) => setElectricalTightened(e.target.checked)}
                    />
                    <span>Wiring Checked</span>
                  </label>
                </div>
              </div>

              {/* Photo Proof Evidence */}
              <div
                style={{
                  padding: '12px',
                  backgroundColor: 'var(--bg-surface-subtle)',
                  borderRadius: 'var(--radius-md)',
                  border: '1px solid var(--border-default)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '8px',
                }}
              >
                <span style={{ fontSize: '14px', fontWeight: 700, color: 'var(--text-primary)' }}>
                  📸 On-Site Photo Proof (Before & After)
                </span>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }}>
                  {(['before', 'after'] as const).map((slot) => (
                    <PhotoTile
                      key={slot}
                      slot={slot}
                      photo={slot === 'before' ? beforePhoto : afterPhoto}
                      state={uploads[slot].state}
                      onOpen={() => cameraOpened(slot)}
                      onCancel={() => cameraCancelled(slot)}
                      onPick={(file) => void choosePhoto(slot, file)}
                      onRemove={() => {
                        chosen.current[slot] += 1;
                        uploads[slot].stop();
                        if (ownerId) unmarkPhoto(ownerId, scheduleId, slot);
                        setLost((now) => ({ ...now, [slot]: false }));
                        if (slot === 'before') setBeforePhoto(null);
                        else setAfterPhoto(null);
                      }}
                      onRetry={uploads[slot].retry}
                    />
                  ))}
                </div>
              </div>

              {/* Gas Top-up Toggle */}
              <div
                style={{
                  padding: '12px',
                  borderRadius: 'var(--radius-md)',
                  backgroundColor: 'var(--bg-surface-subtle)',
                  border: '1px solid var(--border-default)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '8px',
                }}
              >
                <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', cursor: 'pointer' }}>
                  <span style={{ fontSize: 'var(--text-xs)', fontWeight: 700, color: 'var(--text-primary)' }}>
                    Refrigerant (Gas) Charged?
                  </span>
                  <input
                    type="checkbox"
                    checked={gasAdded}
                    onChange={(e) => setGasAdded(e.target.checked)}
                  />
                </label>

                {gasAdded && (
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: '8px', paddingTop: '4px' }}>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
                      <span style={{ fontSize: '14px', color: 'var(--text-muted)', fontWeight: 600 }}>Gas Type</span>
                      <select
                        value={gasType}
                        onChange={(e) => setGasType(e.target.value)}
                        style={{
                          padding: '6px 8px',
                          backgroundColor: 'var(--bg-surface)',
                          border: '1px solid var(--border-default)',
                          borderRadius: 'var(--radius-md)',
                          fontSize: 'var(--text-xs)',
                          color: 'var(--text-primary)',
                        }}
                      >
                        <option value="R32">R32</option>
                        <option value="R410A">R410A</option>
                        <option value="R22">R22</option>
                      </select>
                    </div>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
                      <span style={{ fontSize: '14px', color: 'var(--text-muted)', fontWeight: 600 }}>Qty Added (kg)</span>
                      <input
                        type="number"
                        step="0.05"
                        value={gasQty}
                        onChange={(e) => setGasQty(e.target.value)}
                        placeholder="Qty in kg"
                        style={{
                          padding: '6px 8px',
                          backgroundColor: 'var(--bg-surface)',
                          border: '1px solid var(--border-default)',
                          borderRadius: 'var(--radius-md)',
                          fontSize: 'var(--text-xs)',
                          color: 'var(--text-primary)',
                        }}
                      />
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* STEP 3: Outcome & Observations */}
          {step === 3 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-3)' }}>
              {/* Performed Service Action */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                <label style={{ fontSize: 'var(--text-xs)', fontWeight: 700, color: 'var(--text-primary)' }}>
                  Service Action Performed *
                </label>
                <select
                  value={performedServiceType}
                  onChange={(e) => setPerformedServiceType(e.target.value)}
                  style={{
                    width: '100%',
                    padding: '10px 12px',
                    backgroundColor: 'var(--bg-surface-subtle)',
                    border: '1px solid var(--border-default)',
                    borderRadius: 'var(--radius-md)',
                    fontSize: 'var(--text-xs)',
                    color: 'var(--text-primary)',
                    fontWeight: 600,
                    boxSizing: 'border-box',
                  }}
                  required
                >
                  {job?.amc_id ? (
                    <optgroup label="Preventive Maintenance Routine">
                      {PM_SERVICE_TYPES.map((t) => (
                        <option key={t.key} value={t.key}>{t.label}</option>
                      ))}
                    </optgroup>
                  ) : (
                    <optgroup label="Breakdown Diagnosis &amp; Repairs">
                      {BREAKDOWN_REPAIR_TYPES.map((t) => (
                        <option key={t.key} value={t.key}>{t.label}</option>
                      ))}
                    </optgroup>
                  )}
                </select>
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                <label style={{ fontSize: 'var(--text-xs)', fontWeight: 700, color: 'var(--text-primary)' }}>Visit Outcome *</label>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '6px', textAlign: 'center' }}>
                  <button
                    type="button"
                    onClick={() => setPrimaryOutcome('COMPLETED')}
                    style={{
                      padding: '10px 6px',
                      borderRadius: 'var(--radius-md)',
                      border: primaryOutcome === 'COMPLETED' ? '1px solid var(--tech-green)' : '1px solid var(--border-default)',
                      backgroundColor: primaryOutcome === 'COMPLETED' ? 'rgba(34, 197, 94, 0.12)' : 'var(--bg-surface-subtle)',
                      color: primaryOutcome === 'COMPLETED' ? 'var(--tech-green)' : 'var(--text-secondary)',
                      fontWeight: 700,
                      fontSize: '14px',
                      cursor: 'pointer',
                    }}
                  >
                    Completed
                  </button>
                  <button
                    type="button"
                    onClick={() => setPrimaryOutcome('PENDING_PARTS')}
                    style={{
                      padding: '10px 6px',
                      borderRadius: 'var(--radius-md)',
                      border: primaryOutcome === 'PENDING_PARTS' ? '1px solid #d97706' : '1px solid var(--border-default)',
                      backgroundColor: primaryOutcome === 'PENDING_PARTS' ? 'rgba(245, 158, 11, 0.12)' : 'var(--bg-surface-subtle)',
                      color: primaryOutcome === 'PENDING_PARTS' ? '#d97706' : 'var(--text-secondary)',
                      fontWeight: 700,
                      fontSize: '14px',
                      cursor: 'pointer',
                    }}
                  >
                    Pending Parts
                  </button>
                  <button
                    type="button"
                    onClick={() => setPrimaryOutcome('PENDING_REPAIRS')}
                    style={{
                      padding: '10px 6px',
                      borderRadius: 'var(--radius-md)',
                      border: primaryOutcome === 'PENDING_REPAIRS' ? '1px solid #dc2626' : '1px solid var(--border-default)',
                      backgroundColor: primaryOutcome === 'PENDING_REPAIRS' ? 'rgba(239, 68, 68, 0.12)' : 'var(--bg-surface-subtle)',
                      color: primaryOutcome === 'PENDING_REPAIRS' ? '#dc2626' : 'var(--text-secondary)',
                      fontWeight: 700,
                      fontSize: '14px',
                      cursor: 'pointer',
                    }}
                  >
                    Needs Revisit
                  </button>
                </div>
              </div>

              {primaryOutcome !== 'COMPLETED' && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                  <label style={{ fontSize: 'var(--text-xs)', fontWeight: 700, color: 'var(--text-primary)' }}>
                    {primaryOutcome === 'PENDING_PARTS' ? 'Required Spare Parts *' : 'Follow-up Repair Scope *'}
                  </label>
                  <input
                    type="text"
                    {...fieldProps('pendingItemDesc')}
                    value={pendingItemDesc}
                    onChange={(e) => setPendingItemDesc(e.target.value)}
                    placeholder={
                      primaryOutcome === 'PENDING_PARTS'
                        ? 'Describe required spare parts and qty'
                        : 'Describe follow-up repair scope needed'
                    }
                    style={{
                      width: '100%',
                      padding: '10px 12px',
                      backgroundColor: 'var(--bg-surface-subtle)',
                      border: '1px solid var(--border-default)',
                      borderRadius: 'var(--radius-md)',
                      fontSize: 'var(--text-xs)',
                      color: 'var(--text-primary)',
                      boxSizing: 'border-box',
                    }}
                  />
                  {fieldError('pendingItemDesc')}
                </div>
              )}

              <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                <label htmlFor="rf-diagnosisFindings" style={{ fontSize: 'var(--text-xs)', fontWeight: 700, color: 'var(--text-primary)' }}>Inspection Findings &amp; Diagnosis</label>
                <textarea
                  {...fieldProps('diagnosisFindings')}
                  value={diagnosisFindings}
                  onChange={(e) => setDiagnosisFindings(e.target.value)}
                  rows={2}
                  placeholder="Enter inspection findings and fault diagnosis"
                  style={{
                    width: '100%',
                    padding: '10px',
                    backgroundColor: 'var(--bg-surface-subtle)',
                    border: '1px solid var(--border-default)',
                    borderRadius: 'var(--radius-md)',
                    fontSize: 'var(--text-xs)',
                    color: 'var(--text-primary)',
                    boxSizing: 'border-box',
                    fontFamily: 'inherit',
                  }}
                />
                {fieldError('diagnosisFindings')}
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                <label htmlFor="rf-workPerformed" style={{ fontSize: 'var(--text-xs)', fontWeight: 700, color: 'var(--text-primary)' }}>Work Performed Description *</label>
                <textarea
                  {...fieldProps('workPerformed')}
                  value={workPerformed}
                  onChange={(e) => setWorkPerformed(e.target.value)}
                  rows={2}
                  placeholder="Describe the service or repair work performed"
                  style={{
                    width: '100%',
                    padding: '10px',
                    backgroundColor: 'var(--bg-surface-subtle)',
                    border: '1px solid var(--border-default)',
                    borderRadius: 'var(--radius-md)',
                    fontSize: 'var(--text-xs)',
                    color: 'var(--text-primary)',
                    boxSizing: 'border-box',
                    fontFamily: 'inherit',
                  }}
                />
                {fieldError('workPerformed')}
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                <label htmlFor="rf-technicianRemarks" style={{ fontSize: 'var(--text-xs)', fontWeight: 700, color: 'var(--text-primary)' }}>Technician Observations *</label>
                <textarea
                  {...fieldProps('technicianRemarks')}
                  value={technicianRemarks}
                  onChange={(e) => setTechnicianRemarks(e.target.value)}
                  rows={2}
                  placeholder="Additional technician observations or notes (min 3 characters)"
                  style={{
                    width: '100%',
                    padding: '10px',
                    backgroundColor: 'var(--bg-surface-subtle)',
                    border: '1px solid var(--border-default)',
                    borderRadius: 'var(--radius-md)',
                    fontSize: 'var(--text-xs)',
                    color: 'var(--text-primary)',
                    boxSizing: 'border-box',
                    fontFamily: 'inherit',
                  }}
                />
                {fieldError('technicianRemarks')}
              </div>
            </div>
          )}

          {/* STEP 4: Customer Sign-off */}
          {step === 4 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-3)' }}>
              {/* Spot Billing & Payment Collection */}
              <div
                style={{
                  padding: '12px',
                  backgroundColor: 'var(--bg-surface-subtle)',
                  borderRadius: 'var(--radius-md)',
                  border: '1px solid var(--border-default)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '10px',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                  <label style={{ fontSize: 'var(--text-xs)', fontWeight: 700, color: 'var(--text-primary)', margin: 0 }}>
                    💰 Spot Payment Collection
                  </label>
                  <label style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: 'var(--text-xs)', cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={paymentCollected}
                      onChange={(e) => setPaymentCollected(e.target.checked)}
                      style={{ accentColor: 'var(--color-brand)' }}
                    />
                    <span style={{ fontWeight: 600 }}>Payment Received</span>
                  </label>
                </div>

                {paymentCollected && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', paddingTop: '8px', borderTop: '1px dashed var(--border-default)' }}>
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }}>
                      <div>
                        <label style={{ fontSize: '14px', color: 'var(--text-secondary)', display: 'block', marginBottom: '2px' }}>Amount (₹) *</label>
                        <input
                          type="number"
                          min="0"
                          value={paymentAmount}
                          onChange={(e) => setPaymentAmount(e.target.value)}
                          placeholder="Amount received"
                          style={{ width: '100%', padding: '8px 10px', borderRadius: 'var(--radius-md)', border: '1px solid var(--border-default)', backgroundColor: 'var(--bg-surface)', fontSize: 'var(--text-xs)', color: 'var(--text-primary)', boxSizing: 'border-box' }}
                        />
                      </div>
                      <div>
                        <label style={{ fontSize: '14px', color: 'var(--text-secondary)', display: 'block', marginBottom: '2px' }}>Mode</label>
                        <select
                          value={paymentMethod}
                          onChange={(e) => setPaymentMethod(e.target.value as 'UPI' | 'CASH' | 'CHEQUE' | 'NEFT')}
                          style={{ width: '100%', padding: '8px 10px', borderRadius: 'var(--radius-md)', border: '1px solid var(--border-default)', backgroundColor: 'var(--bg-surface)', fontSize: 'var(--text-xs)', color: 'var(--text-primary)', boxSizing: 'border-box' }}
                        >
                          <option value="UPI">UPI / QR Code</option>
                          <option value="CASH">Cash</option>
                          <option value="CHEQUE">Cheque</option>
                          <option value="NEFT">Bank Transfer (NEFT/IMPS)</option>
                        </select>
                      </div>
                    </div>

                    {paymentMethod === 'UPI' && (
                      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', padding: '10px', backgroundColor: 'var(--bg-surface)', borderRadius: 'var(--radius-md)', border: '1px solid var(--border-default)', gap: '6px' }}>
                        <span style={{ fontSize: '14px', fontWeight: 700, color: 'var(--text-secondary)' }}>Customer Scans to Pay Instantly</span>
                        <UpiQrCode
                          amount={Number(paymentAmount) || 0}
                          note={`Rep_${reportNumber || 'PYS'}`}
                          size={120}
                          showDetails={false}
                        />
                        <span style={{ fontSize: '14px', fontFamily: 'var(--font-mono)', color: 'var(--text-muted)' }}>
                          UPI ID: {COMPANY_BANK_DETAILS.upiId}
                        </span>
                      </div>
                    )}

                    <div>
                      <label style={{ fontSize: '14px', color: 'var(--text-secondary)', display: 'block', marginBottom: '2px' }}>
                        {paymentMethod === 'UPI' ? 'UPI UTR / Transaction ID' : 'Receipt / Cheque / Ref Number'}
                      </label>
                      <input
                        type="text"
                        value={paymentReference}
                        onChange={(e) => setPaymentReference(e.target.value)}
                        placeholder={paymentMethod === 'UPI' ? 'Enter 12-digit UPI UTR / Transaction ID' : 'Receipt / Cheque / Reference Number'}
                        style={{ width: '100%', padding: '8px 10px', borderRadius: 'var(--radius-md)', border: '1px solid var(--border-default)', backgroundColor: 'var(--bg-surface)', fontSize: 'var(--text-xs)', color: 'var(--text-primary)', boxSizing: 'border-box' }}
                      />
                    </div>
                  </div>
                )}
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                <label htmlFor="rf-customerRep" style={{ fontSize: 'var(--text-xs)', fontWeight: 700, color: 'var(--text-primary)' }}>Customer Representative Name *</label>
                <input
                  type="text"
                  {...fieldProps('customerRep')}
                  value={customerRep}
                  onChange={(e) => setCustomerRep(e.target.value)}
                  placeholder="Name of person acknowledging visit"
                  required
                  style={{
                    width: '100%',
                    padding: '10px 12px',
                    backgroundColor: 'var(--bg-surface-subtle)',
                    border: '1px solid var(--border-default)',
                    borderRadius: 'var(--radius-md)',
                    fontSize: 'var(--text-xs)',
                    fontWeight: 700,
                    color: 'var(--text-primary)',
                    boxSizing: 'border-box',
                  }}
                />
                {fieldError('customerRep')}
              </div>

              {/* Signature Box */}
              <SignaturePad value={signature} onChange={setSignature} />
            </div>
          )}
        </div>

        {/* Always in sight: what is not saved, and the way on. */}
        <div className="tech-action-bar" data-action-bar>
          <div style={{ maxWidth: '640px', margin: '0 auto', display: 'flex', flexDirection: 'column', gap: '6px' }}>
            <SaveWarning status={draftStatus} />
            <div style={{ display: 'flex', gap: '8px' }}>
              {step > 1 && (
                <button
                  key="back"
                  type="button"
                  onClick={() => setStep((step - 1) as 1 | 2 | 3)}
                  style={{ ...barButton, flex: 1, border: '1px solid var(--border-default)', backgroundColor: 'var(--bg-surface-subtle)', color: 'var(--text-primary)' }}
                >
                  &larr; {step === 4 ? 'Back to Outcome' : 'Back'}
                </button>
              )}
              {/* Each has its own key: a "Next" that turned into the submit button under the finger would send. */}
              {step === 4 ? (
                <button
                  key="send"
                  type="submit"
                  disabled={isSubmitting}
                  style={{ ...barButton, flex: 2, backgroundColor: '#166534', cursor: isSubmitting ? 'not-allowed' : 'pointer', opacity: isSubmitting ? 0.6 : 1 }}
                >
                  {isSubmitting ? 'Sending…' : (
                    <>
                      <CheckCircle2 size={18} />
                      <span>Send report</span>
                    </>
                  )}
                </button>
              ) : (
                <button
                  key={`next-${step}`}
                  type="button"
                  onClick={() => (step === 1 ? next(1, 2) : step === 2 ? next(2, 3) : next(3, 4))}
                  style={{ ...barButton, flex: 2, backgroundColor: 'var(--color-brand)' }}
                >
                  {step === 1 ? 'Continue to Inspection' : step === 2 ? 'Next: Outcome' : 'Next: Customer Sign'} &rarr;
                </button>
              )}
            </div>
          </div>
        </div>
      </form>
    </div>
  );
}
