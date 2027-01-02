import React, { useState, useEffect, useRef } from 'react';
import {
  ServiceVisitType,
  ServiceVisitOutcome,
  PlannedServiceType,
  PerformedServiceType,
  CreateServiceReportPayload,
  AcAsset,
} from '@/domain/types';
import {
  PM_SERVICE_TYPES,
  BREAKDOWN_REPAIR_TYPES,
  getPlannedServiceTypeLabel,
} from '@/domain/breakdownTypes';
import { serviceReportApi } from '@/services/serviceReportApi';
import { apiClient, ApiError } from '@/services/api/client';
import { getIstTodayIso } from '@/utils/date';
import { Modal } from '@/components/ui/Modal';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Textarea } from '@/components/ui/Textarea';
import { useToast } from '@/components/ui/useToast';
import {
  CheckCircle2,
  AlertTriangle,
  Plus,
  Trash2,
  Wrench,
  Package,
  CheckCircle,
  Clock,
  Building,
  User,
  Hash,
  ShieldCheck,
  FileCheck,
  ChevronDown,
  ChevronUp,
  CreditCard,
} from 'lucide-react';
import { UpiQrCode } from '@/components/common/UpiQrCode';
import { COMPANY_BANK_DETAILS } from '@/config/companyPaymentDetails';
import {
  AssetReportState,
  FormStatus,
  PartItemState,
  RepairItemState,
  ServiceVisitReportModalProps,
} from './serviceReportModalTypes';
export type { ServiceVisitReportModalProps } from './serviceReportModalTypes';

export const ServiceVisitReportModal: React.FC<ServiceVisitReportModalProps> = ({
  isOpen,
  onClose,
  schedule,
  initialReport,
  mode = 'create',
  onSuccess,
}) => {
  const { showToast } = useToast();
  const formRef = useRef<HTMLFormElement>(null);
  const reportNumberInputRef = useRef<HTMLInputElement>(null);

  // Form Submission State Machine
  const [formStatus, setFormStatus] = useState<FormStatus>('IDLE');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Field-level error states
  const [reportNumberError, setReportNumberError] = useState<string | null>(null);
  const [timeError, setTimeError] = useState<string | null>(null);
  const [workError, setWorkError] = useState<string | null>(null);
  const [itemError, setItemError] = useState<string | null>(null);

  // Basic Form States
  const [reportNumber, setReportNumber] = useState<string>('');
  const [assistantName, setAssistantName] = useState<string>('');
  const [visitDate, setVisitDate] = useState<string>('');
  const [startTime, setStartTime] = useState<string>('');
  const [endTime, setEndTime] = useState<string>('');
  const [primaryOutcome, setPrimaryOutcome] = useState<ServiceVisitOutcome>('COMPLETED');
  const [workDescription, setWorkDescription] = useState<string>('');
  const [technicianRemarks, setTechnicianRemarks] = useState<string>('');
  const [customerRepresentative, setCustomerRepresentative] = useState<string>('');
  const [customerAcknowledgement, setCustomerAcknowledgement] = useState<string>('');
  const [correctionReason, setCorrectionReason] = useState<string>('');
  const [isAdditionalOpen, setIsAdditionalOpen] = useState<boolean>(false);

  // Service Execution Type & Deviation States
  const [plannedServiceType, setPlannedServiceType] = useState<PlannedServiceType | null>(null);
  const [performedServiceType, setPerformedServiceType] = useState<PerformedServiceType | ''>('');
  const [serviceTypeDeviationReason, setServiceTypeDeviationReason] = useState<string>('');
  const [deviationError, setDeviationError] = useState<string | null>(null);
  const [originatingReportId, setOriginatingReportId] = useState<string | null>(null);

  // Payment Collection States
  const [paymentCollected, setPaymentCollected] = useState<boolean>(false);
  const [paymentAmount, setPaymentAmount] = useState<string>('0');
  const [paymentMethod, setPaymentMethod] = useState<'CASH' | 'ONLINE' | 'UPI' | 'CHEQUE' | 'NEFT'>('CASH');
  const [paymentReference, setPaymentReference] = useState<string>('');
  const [paymentNotes, setPaymentNotes] = useState<string>('');
  const [emailCopyToCustomer, setEmailCopyToCustomer] = useState<boolean>(false);
  const [beforePhotoUrl, setBeforePhotoUrl] = useState<string | null>(null);
  const [afterPhotoUrl, setAfterPhotoUrl] = useState<string | null>(null);
  const isNonCashPayment =
    paymentMethod === 'ONLINE' ||
    paymentMethod === 'UPI' ||
    paymentMethod === 'CHEQUE' ||
    paymentMethod === 'NEFT';

  // Asset Finding States
  const [assets, setAssets] = useState<AssetReportState[]>([]);
  const [siteAssets, setSiteAssets] = useState<AcAsset[]>([]);
  const [isLoadingSiteAssets, setIsLoadingSiteAssets] = useState<boolean>(false);

  // Outcome-Specific Items (retained across outcome switching)
  const [partItems, setPartItems] = useState<PartItemState[]>([
    {
      id: 'part-1',
      itemName: '',
      partNumber: '',
      quantity: 1,
      reason: '',
      acCondition: 'Fair',
      isRevisitRequired: true,
    },
  ]);

  const [repairItems, setRepairItems] = useState<RepairItemState[]>([
    {
      id: 'repair-1',
      itemName: '',
      reason: '',
      diagnosis: '',
      workCompleted: '',
      isApprovalRequired: false,
      isSpecialistRequired: false,
      isRevisitRequired: true,
    },
  ]);

  // Reset & initialize prefilled data whenever schedule or initialReport changes
  useEffect(() => {
    if (isOpen) {
      if (mode === 'edit' && initialReport) {
        setReportNumber(initialReport.reportNumber || '');
        setAssistantName(initialReport.assistantName || schedule?.assistantName || '');
        setVisitDate(initialReport.serviceDate || '');
        setStartTime((initialReport.startTime || '').slice(0, 5));
        setEndTime((initialReport.endTime || '').slice(0, 5));
        setPrimaryOutcome(initialReport.primaryOutcome || 'COMPLETED');
        setWorkDescription(initialReport.workDescription || '');
        setTechnicianRemarks(initialReport.technicianRemarks || '');
        setCustomerRepresentative(initialReport.customerRepresentative || '');
        setCustomerAcknowledgement(initialReport.customerAcknowledgement || '');
        setCorrectionReason('');
        setPlannedServiceType(initialReport.plannedServiceType || schedule?.plannedServiceType || null);
        setPerformedServiceType(initialReport.performedServiceType || initialReport.plannedServiceType || '');
        setServiceTypeDeviationReason(initialReport.serviceTypeDeviationReason || '');
        setOriginatingReportId(initialReport.originatingReportId || null);
        setPaymentCollected(initialReport.paymentCollected ?? false);
        setPaymentAmount(initialReport.paymentAmount != null ? String(initialReport.paymentAmount) : '0');
        setPaymentMethod(initialReport.paymentMethod || 'CASH');
        setPaymentReference(initialReport.paymentReference || '');
        setPaymentNotes(initialReport.paymentNotes || '');
        setDeviationError(null);
        setErrorMessage(null);
        setReportNumberError(null);
        setTimeError(null);
        setWorkError(null);
        setItemError(null);
        setFormStatus('IDLE');

        if (
          mode === 'edit' ||
          initialReport.technicianRemarks ||
          initialReport.customerRepresentative ||
          initialReport.customerAcknowledgement
        ) {
          setIsAdditionalOpen(true);
        } else {
          setIsAdditionalOpen(false);
        }

        setBeforePhotoUrl(initialReport.beforePhotoUrl || null);
        setAfterPhotoUrl(initialReport.afterPhotoUrl || null);

        if (initialReport.assets && initialReport.assets.length > 0) {
          setAssets(
            initialReport.assets.map((a) => ({
              assetId: a.assetId,
              assetTag: a.assetTag || 'Assigned AC Asset',
              brand: a.brand || '',
              modelNumber: a.modelNumber || '',
              roomLocation: a.roomLocation || '',
              faultReported: a.faultReported || '',
              diagnosisFindings: a.diagnosisFindings || '',
              workPerformed: a.workPerformed || '',
              assetOutcome: a.assetOutcome || initialReport.primaryOutcome,
              finalCondition: a.finalCondition || 'Good',
              filterCleaned: Boolean(a.filterCleaned || a.workPerformed?.includes('Filter Cleaned')),
              coilJetWashed: Boolean(a.coilJetWashed || a.workPerformed?.includes('Coil Jet Washed') || a.workPerformed?.includes('Pressure Jet')),
              drainCleared: Boolean(a.drainCleared || a.workPerformed?.includes('Drain Cleared') || a.workPerformed?.includes('Drain Line')),
              electricalTightened: Boolean(a.electricalTightened || a.workPerformed?.includes('Electrical')),
              refrigerantAdded: Boolean(a.refrigerantAdded),
              refrigerantType: a.refrigerantType || 'R32',
              refrigerantQtyKg: a.refrigerantQtyKg != null ? String(a.refrigerantQtyKg) : '',
              notes: a.notes || '',
            }))
          );
        } else if (schedule?.assetId) {
          setAssets([
            {
              assetId: schedule.assetId,
              assetTag: schedule.assetTag || 'Assigned AC Asset',
              brand: schedule.brand || '',
              modelNumber: schedule.modelNumber || '',
              roomLocation: schedule.roomLocation || '',
              faultReported: '',
              diagnosisFindings: '',
              workPerformed: '',
              assetOutcome: initialReport.primaryOutcome,
              finalCondition: 'Good',
              filterCleaned: false,
              coilJetWashed: false,
              drainCleared: false,
              electricalTightened: false,
              refrigerantAdded: false,
              refrigerantType: 'R32',
              refrigerantQtyKg: '',
              notes: '',
            },
          ]);
        }

        const parts = (initialReport.items || []).filter((i) => i.itemType === 'PART_REQUIRED');
        if (parts.length > 0) {
          setPartItems(
            parts.map((p, idx) => ({
              id: p.id || `part-${idx + 1}`,
              assetId: p.assetId || undefined,
              itemName: p.itemName,
              partNumber: p.partNumber || '',
              quantity: p.quantity || 1,
              reason: p.reason,
              acCondition: p.acCondition || 'Fair',
              isRevisitRequired: p.isRevisitRequired ?? true,
            }))
          );
        }

        const repairs = (initialReport.items || []).filter((i) => i.itemType === 'REPAIR_REQUIRED');
        if (repairs.length > 0) {
          setRepairItems(
            repairs.map((r, idx) => ({
              id: r.id || `repair-${idx + 1}`,
              assetId: r.assetId || undefined,
              itemName: r.itemName,
              reason: r.reason,
              diagnosis: r.diagnosis || '',
              workCompleted: r.workCompleted || '',
              isApprovalRequired: r.isApprovalRequired ?? false,
              isSpecialistRequired: r.isSpecialistRequired ?? false,
              isRevisitRequired: r.isRevisitRequired ?? true,
            }))
          );
        }
      } else if (schedule) {
        setReportNumber('');
        setAssistantName(schedule.assistantName || '');
        setVisitDate(schedule.scheduledDate || getIstTodayIso());
        setStartTime((schedule.startTime || '').slice(0, 5));
        setEndTime((schedule.endTime || '').slice(0, 5));
        setPrimaryOutcome('COMPLETED');
        const initialPlanned = schedule.plannedServiceType || null;
        setPlannedServiceType(initialPlanned);
        setPerformedServiceType(initialPlanned || (schedule.amcId || schedule.isWarranty ? 'DRY_SERVICE' : ''));
        setServiceTypeDeviationReason('');
        setOriginatingReportId(null);
        setDeviationError(null);
        setWorkDescription('');
        setTechnicianRemarks('');
        setCustomerRepresentative('');
        setCustomerAcknowledgement('');
        setCorrectionReason('');
        setPaymentCollected(false);
        setPaymentAmount('0');
        setPaymentMethod('CASH');
        setPaymentReference('');
        setPaymentNotes('');
        setBeforePhotoUrl(null);
        setAfterPhotoUrl(null);
        setIsAdditionalOpen(false);
        setErrorMessage(null);
        setReportNumberError(null);
        setTimeError(null);
        setWorkError(null);
        setItemError(null);
        setFormStatus('IDLE');

        // Setup initial asset findings
        if (schedule.assetId) {
          setAssets([
            {
              assetId: schedule.assetId,
              assetTag: schedule.assetTag || 'Assigned AC Asset',
              brand: schedule.brand || '',
              modelNumber: schedule.modelNumber || '',
              roomLocation: schedule.roomLocation || '',
              faultReported: schedule.serviceRequestType ? `Fault: ${schedule.serviceRequestType}` : '',
              diagnosisFindings: '',
              workPerformed: '',
              assetOutcome: 'COMPLETED',
              finalCondition: 'Good',
              filterCleaned: false,
              coilJetWashed: false,
              drainCleared: false,
              electricalTightened: false,
              refrigerantAdded: false,
              refrigerantType: 'R32',
              refrigerantQtyKg: '',
              notes: '',
            },
          ]);
        } else {
          setAssets([]);
        }
      }
    }
  }, [schedule, initialReport, mode, isOpen]);

  // Auto-generate sequential serial report number in create mode (editable if overriding with a paper slip)
  useEffect(() => {
    if (!isOpen || mode !== 'create' || !schedule) return;
    if (typeof serviceReportApi.getNextReportNumber !== 'function') return;
    let isMounted = true;
    serviceReportApi
      .getNextReportNumber()
      .then((res) => {
        if (!isMounted || !res?.nextReportNumber) return;
        setReportNumber((prev) => prev || res.nextReportNumber);
      })
      .catch(() => {
        // Leave empty if sequence endpoint is unavailable
      });
    return () => {
      isMounted = false;
    };
  }, [isOpen, mode, schedule]);

  // Asynchronously load site assets if schedule has siteId but no specific assetId
  useEffect(() => {
    if (isOpen && schedule?.siteId && !schedule?.assetId && mode === 'create') {
      let isMounted = true;
      setIsLoadingSiteAssets(true);
      apiClient
        .get<{ assets?: AcAsset[]; data?: { assets?: AcAsset[] } }>(`/sites/${schedule.siteId}/assets`)
        .then((res) => {
          if (!isMounted) return;
          const found = res?.data?.assets || res?.assets || [];
          setSiteAssets(found);
          if (found.length === 1) {
            const a = found[0];
            setAssets([
              {
                assetId: a.id,
                assetTag: a.assetTag || 'Site AC Unit',
                brand: a.brand || '',
                modelNumber: a.modelNumber || '',
                roomLocation: a.roomLocation || '',
                faultReported: schedule.serviceRequestType ? `Fault: ${schedule.serviceRequestType}` : '',
                diagnosisFindings: '',
                workPerformed: '',
                assetOutcome: primaryOutcome,
                finalCondition: 'Good',
                filterCleaned: false,
                coilJetWashed: false,
                drainCleared: false,
                electricalTightened: false,
                refrigerantAdded: false,
                refrigerantType: 'R32',
                refrigerantQtyKg: '',
                notes: '',
              },
            ]);
          }
        })
        .catch(() => {
          if (isMounted) setSiteAssets([]);
        })
        .finally(() => {
          if (isMounted) setIsLoadingSiteAssets(false);
        });

      return () => {
        isMounted = false;
      };
    }
  }, [isOpen, schedule, mode, primaryOutcome]);

  if (!schedule && !initialReport) return null;

  const isSubmitting = formStatus === 'VALIDATING' || formStatus === 'SUBMITTING';

  const visitType: ServiceVisitType =
    initialReport?.visitType ||
    (schedule?.scheduleType === 'PREVENTIVE' || schedule?.amcId || schedule?.isWarranty || schedule?.pmObligationId
      ? 'PREVENTIVE'
      : 'SERVICE_REQUEST');

  const handleOutcomeChange = (newOutcome: ServiceVisitOutcome) => {
    setPrimaryOutcome(newOutcome);
    setItemError(null);
    setWorkError(null);
    if (errorMessage && !reportNumberError) {
      setErrorMessage(null);
    }
    // Synchronize asset outcomes to match primary outcome by default
    setAssets((prev) =>
      prev.map((a) => ({
        ...a,
        assetOutcome: newOutcome,
      }))
    );
  };

  const handleAssetFieldChange = (
    index: number,
    field: keyof AssetReportState,
    value: string | number | boolean
  ) => {
    setAssets((prev) => {
      const copy = [...prev];
      copy[index] = { ...copy[index], [field]: value };
      return copy;
    });
    if (field === 'workPerformed' && workError) {
      setWorkError(null);
      setErrorMessage(null);
    }
  };

  // Parts items management
  const addPartItem = () => {
    const defaultAssetId = assets.length > 0 ? assets[0].assetId : (schedule?.assetId || undefined);
    setPartItems((prev) => [
      ...prev,
      {
        id: `part-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        assetId: defaultAssetId,
        itemName: '',
        partNumber: '',
        quantity: 1,
        reason: '',
        acCondition: 'Fair',
        isRevisitRequired: true,
      },
    ]);
  };

  const removePartItem = (id: string) => {
    if (partItems.length <= 1) return;
    setPartItems((prev) => prev.filter((p) => p.id !== id));
  };

  const updatePartItem = (
    id: string,
    field: keyof PartItemState,
    value: string | number | boolean
  ) => {
    setPartItems((prev) =>
      prev.map((p) => (p.id === id ? { ...p, [field]: value } : p))
    );
    if (itemError) {
      setItemError(null);
      setErrorMessage(null);
    }
  };

  // Repair items management
  const addRepairItem = () => {
    const defaultAssetId = assets.length > 0 ? assets[0].assetId : (schedule?.assetId || undefined);
    setRepairItems((prev) => [
      ...prev,
      {
        id: `repair-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        assetId: defaultAssetId,
        itemName: '',
        reason: '',
        diagnosis: '',
        workCompleted: '',
        isApprovalRequired: false,
        isSpecialistRequired: false,
        isRevisitRequired: true,
      },
    ]);
  };

  const removeRepairItem = (id: string) => {
    if (repairItems.length <= 1) return;
    setRepairItems((prev) => prev.filter((r) => r.id !== id));
  };

  const updateRepairItem = (
    id: string,
    field: keyof RepairItemState,
    value: string | number | boolean
  ) => {
    setRepairItems((prev) =>
      prev.map((r) => (r.id === id ? { ...r, [field]: value } : r))
    );
    if (itemError) {
      setItemError(null);
      setErrorMessage(null);
    }
  };

  // Authoritative form submit handler with strict validation state machine
  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    // Prevent duplicate submission calls while already in flight
    if (isSubmitting) return;

    setFormStatus('VALIDATING');
    setErrorMessage(null);
    setReportNumberError(null);
    setTimeError(null);
    setWorkError(null);
    setItemError(null);

    const trimmedNumber = reportNumber.trim();
    if (!trimmedNumber) {
      const msg = 'Manual report number is mandatory. Please enter a report number.';
      setReportNumberError(msg);
      setErrorMessage(msg);
      setFormStatus('ERROR');
      reportNumberInputRef.current?.focus();
      return;
    }

    if (!/^[A-Za-z0-9_\-/.\s]+$/.test(trimmedNumber)) {
      const msg =
        'Report number may only contain letters, numbers, spaces, dashes (-), slashes (/), and periods (.)';
      setReportNumberError(msg);
      setErrorMessage(msg);
      setFormStatus('ERROR');
      reportNumberInputRef.current?.focus();
      return;
    }

    if (!visitDate) {
      const msg = 'Reported visit date is required.';
      setErrorMessage(msg);
      setFormStatus('ERROR');
      return;
    }

    if (mode === 'edit' && correctionReason.trim().length < 3) {
      const msg = 'Enter a correction reason with at least 3 characters.';
      setErrorMessage(msg);
      setFormStatus('ERROR');
      return;
    }

    // Time validation: when same day, ensure endTime > startTime
    if (startTime && endTime) {
      if (endTime <= startTime) {
        const msg = 'End time must be after start time for the visit.';
        setTimeError(msg);
        setErrorMessage(msg);
        setFormStatus('ERROR');
        return;
      }
    }

    if (mode !== 'edit' && assets.length === 0) {
      const msg = 'At least one AC asset must be associated with the report.';
      setErrorMessage(msg);
      setFormStatus('ERROR');
      return;
    }

    // Service Type Deviation Validation
    if (
      plannedServiceType &&
      performedServiceType &&
      plannedServiceType !== performedServiceType &&
      (!serviceTypeDeviationReason.trim() || serviceTypeDeviationReason.trim().length < 2)
    ) {
      const msg = 'A deviation reason is mandatory when performed service type differs from planned service type.';
      setDeviationError(msg);
      setErrorMessage(msg);
      setFormStatus('ERROR');
      return;
    }

    // Outcome-specific client validation only applies while issuing a new report.
    if (mode !== 'edit' && primaryOutcome === 'COMPLETED') {
      const hasAssetWork = assets.some((a) => a.workPerformed.trim().length > 0);
      const hasSummaryWork = workDescription.trim().length > 0;
      if (!hasAssetWork && !hasSummaryWork) {
        const msg =
          'Please enter details of the work performed either in the overall summary or under asset findings.';
        setWorkError(msg);
        setErrorMessage(msg);
        setFormStatus('ERROR');
        return;
      }
    } else if (mode !== 'edit' && primaryOutcome === 'PENDING_PARTS') {
      const invalidPart = partItems.find((p) => !p.itemName.trim() || !p.reason.trim());
      if (invalidPart) {
        const msg = 'All required part items must have a Part Name and Reason specified.';
        setItemError(msg);
        setErrorMessage(msg);
        setFormStatus('ERROR');
        return;
      }
    } else if (mode !== 'edit' && primaryOutcome === 'PENDING_REPAIRS') {
      const invalidRepair = repairItems.find(
        (r) => !r.itemName.trim() || !r.reason.trim()
      );
      if (invalidRepair) {
        const msg =
          'All repair items must have a Fault/Repair Description and Reason Pending.';
        setItemError(msg);
        setErrorMessage(msg);
        setFormStatus('ERROR');
        return;
      }
    }

    try {
      setFormStatus('SUBMITTING');

      const targetScheduleId = schedule?.id || initialReport?.scheduleId || '';

      const payload: CreateServiceReportPayload = {
        reportNumber: trimmedNumber,
        scheduleId: targetScheduleId,
        visitType,
        serviceDate: visitDate,
        startTime: startTime || null,
        endTime: endTime || null,
        primaryOutcome,
        plannedServiceType: plannedServiceType || null,
        performedServiceType: (performedServiceType as PerformedServiceType) || null,
        serviceTypeDeviationReason:
          plannedServiceType && performedServiceType && plannedServiceType !== performedServiceType
            ? serviceTypeDeviationReason.trim()
            : null,
        originatingReportId: originatingReportId || null,
        assistantName: assistantName.trim() || null,
        workDescription: workDescription.trim() || null,
        technicianRemarks: technicianRemarks.trim() || null,
        customerRepresentative: customerRepresentative.trim() || null,
        customerAcknowledgement: customerAcknowledgement.trim() || null,
        beforePhotoUrl: beforePhotoUrl || null,
        afterPhotoUrl: afterPhotoUrl || null,
        paymentCollected,
        paymentAmount: paymentAmount ? Math.max(0, parseFloat(paymentAmount) || 0) : 0,
        paymentMethod: paymentCollected ? paymentMethod : null,
        paymentReference: paymentCollected && isNonCashPayment ? paymentReference.trim() || null : null,
        paymentNotes: paymentNotes.trim() || null,
        assets: assets.map((a) => {
          const checklist = [
            a.filterCleaned ? 'Air Filter Cleaned' : null,
            a.coilJetWashed ? 'Coil Jet Washed' : null,
            a.drainCleared ? 'Drain Cleared' : null,
            a.electricalTightened ? 'Electrical Checked' : null,
          ].filter(Boolean);
          const checklistPrefix = checklist.length > 0 ? `[Checklist: ${checklist.join(', ')}] ` : '';
          const effectiveWork = a.workPerformed.trim() ? `${checklistPrefix}${a.workPerformed.trim()}` : (checklistPrefix ? checklistPrefix.trim() : null);

          return {
            assetId: a.assetId,
            faultReported: a.faultReported.trim() || null,
            diagnosisFindings: a.diagnosisFindings.trim() || null,
            workPerformed: effectiveWork,
            assetOutcome: a.assetOutcome,
            finalCondition: a.finalCondition || 'Good',
            refrigerantAdded: a.refrigerantAdded,
            refrigerantType: a.refrigerantAdded ? (a.refrigerantType || 'R32') : null,
            refrigerantQtyKg: a.refrigerantQtyKg ? parseFloat(a.refrigerantQtyKg) : null,
            notes: a.notes.trim() || null,
          };
        }),
        items:
          primaryOutcome === 'PENDING_PARTS'
            ? partItems.map((p) => ({
                assetId: p.assetId || (assets.length > 0 ? assets[0].assetId : (schedule?.assetId || null)),
                itemType: 'PART_REQUIRED',
                itemName: p.itemName.trim(),
                partNumber: p.partNumber.trim() || null,
                quantity: p.quantity,
                reason: p.reason.trim(),
                acCondition: p.acCondition,
                isRevisitRequired: p.isRevisitRequired,
              }))
            : primaryOutcome === 'PENDING_REPAIRS'
            ? repairItems.map((r) => ({
                assetId: r.assetId || (assets.length > 0 ? assets[0].assetId : (schedule?.assetId || null)),
                itemType: 'REPAIR_REQUIRED',
                itemName: r.itemName.trim(),
                reason: r.reason.trim(),
                diagnosis: r.diagnosis.trim() || null,
                workCompleted: r.workCompleted.trim() || null,
                isApprovalRequired: r.isApprovalRequired,
                isSpecialistRequired: r.isSpecialistRequired,
                isRevisitRequired: r.isRevisitRequired,
              }))
            : [],
      };

      let savedReportId: string | undefined;

      if (mode === 'edit' && initialReport) {
        const updated = await serviceReportApi.updateReport(initialReport.id, {
          correctionReason: correctionReason.trim(),
          reportNumber: trimmedNumber,
          serviceDate: visitDate,
          startTime: startTime || null,
          endTime: endTime || null,
          plannedServiceType: plannedServiceType || null,
          performedServiceType: (performedServiceType as PerformedServiceType) || null,
          serviceTypeDeviationReason:
            plannedServiceType && performedServiceType && plannedServiceType !== performedServiceType
              ? serviceTypeDeviationReason.trim()
              : null,
          assistantName: assistantName.trim() || null,
          workDescription: workDescription.trim() || null,
          technicianRemarks: technicianRemarks.trim() || null,
          customerRepresentative: customerRepresentative.trim() || null,
          customerAcknowledgement: customerAcknowledgement.trim() || null,
          paymentCollected,
          paymentAmount: paymentAmount ? Math.max(0, parseFloat(paymentAmount) || 0) : 0,
          paymentMethod: paymentCollected ? paymentMethod : null,
          paymentReference: paymentCollected && isNonCashPayment ? paymentReference.trim() || null : null,
          paymentNotes: paymentNotes.trim() || null,
        });
        savedReportId = updated?.report?.id || initialReport.id;

        setFormStatus('SUCCESS');
        showToast({
          type: 'success',
          title: 'Visit Report Updated',
          message: `Service Visit Report #${trimmedNumber} updated successfully`,
        });
      } else {
        const created = await serviceReportApi.createReport(payload);
        savedReportId = created?.report?.id;

        setFormStatus('SUCCESS');
        showToast({
          type: 'success',
          title: 'Visit Report Saved',
          message: `Service Visit Report #${trimmedNumber} persisted successfully (${primaryOutcome})`,
        });
      }

      if (emailCopyToCustomer && savedReportId) {
        try {
          await serviceReportApi.sendReportEmail(savedReportId);
          showToast({
            type: 'info',
            title: 'Report Email Queued',
            message: `Customer copy for report #${trimmedNumber} queued via Resend.`,
          });
        } catch (emailErr: unknown) {
          showToast({
            type: 'warning',
            title: 'Report Saved, Email Failed',
            message: emailErr instanceof Error ? emailErr.message : 'Report saved cleanly, but emailing customer failed.',
          });
        }
      }

      onSuccess();
      onClose();
    } catch (err: unknown) {
      setFormStatus('ERROR');
      if (err instanceof ApiError) {
        if (err.statusCode === 409) {
          const msg = `Report number "${trimmedNumber}" is already in use by another report. Please enter a distinct report number.`;
          setReportNumberError(msg);
          setErrorMessage(msg);
          reportNumberInputRef.current?.focus();
        } else {
          setErrorMessage(err.message || (mode === 'edit' ? 'Failed to update visit report.' : 'Failed to persist visit report.'));
        }
      } else {
        const fallbackMsg =
          (err as Error)?.message || (mode === 'edit' ? 'An unexpected error occurred while updating the report.' : 'An unexpected error occurred while saving the report.');
        setErrorMessage(fallbackMsg);
      }

      showToast({
        type: 'error',
        title: mode === 'edit' ? 'Update Failed' : 'Submission Failed',
        message:
          err instanceof ApiError
            ? err.message
            : mode === 'edit'
            ? 'Could not update the service report. Please check the inputs.'
            : 'Could not save the service report. Please check the inputs.',
      });
    }
  };

  const isFormDirty = Boolean(
    workDescription ||
    technicianRemarks ||
    customerRepresentative ||
    customerAcknowledgement ||
    correctionReason ||
    serviceTypeDeviationReason ||
    partItems.length > 0 ||
    repairItems.length > 0 ||
    assets.some((a) => a.diagnosisFindings || a.workPerformed || a.notes)
  );

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={mode === 'edit' ? `Edit Service Visit Report #${initialReport?.reportNumber || ''}` : 'Create Service Visit Report'}
      description={
        mode === 'edit'
          ? `Correct report details for #${initialReport?.reportNumber || ''}`
          : `Official execution record for Appointment #${schedule?.scheduleNumber || ''}`
      }
      maxWidth="1040px"
      isDirty={isFormDirty}
      footer={({ requestClose }) => (
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', width: '100%', gap: 12, flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap' }}>
            <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)', display: 'flex', alignItems: 'center', gap: '6px' }}>
              <ShieldCheck size={16} style={{ color: 'var(--color-success-solid)' }} />
              <span>All fields with asterisk (*) are required for persistence</span>
            </div>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 'var(--text-xs)', color: 'var(--text-secondary)', cursor: 'pointer', fontWeight: 500 }}>
              <input
                type="checkbox"
                checked={emailCopyToCustomer}
                onChange={(e) => setEmailCopyToCustomer(e.target.checked)}
              />
              Email copy to customer
            </label>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-3)' }}>
            <Button
              type="button"
              variant="secondary"
              onClick={requestClose}
              disabled={isSubmitting}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              variant="primary"
              form="service-visit-report-form"
              disabled={isSubmitting}
            >
              {formStatus === 'SUBMITTING'
                ? mode === 'edit'
                  ? 'Updating Report...'
                  : 'Saving Visit Report...'
                : formStatus === 'VALIDATING'
                ? 'Validating Details...'
                : mode === 'edit'
                ? 'Update Visit Report'
                : 'Submit Visit Report'}
            </Button>
          </div>
        </div>
      )}
    >
      <form
        id="service-visit-report-form"
        ref={formRef}
        onSubmit={handleSubmit}
        noValidate
        className="svr-space-y-6"
        style={{ paddingBottom: 'var(--space-6)' }}
      >
        {/* Global Error Banner */}
        {errorMessage && (
          <div className="svr-error-banner animate-fade-in">
            <AlertTriangle size={18} style={{ color: 'var(--color-error-solid)', flexShrink: 0, marginTop: '2px' }} />
            <div style={{ flex: 1 }}>
              <div style={{ fontWeight: 600, color: 'var(--color-error-text)' }}>Validation Notice</div>
              <div style={{ fontSize: '12px', marginTop: '2px', color: 'var(--color-error-text)' }}>{errorMessage}</div>
            </div>
          </div>
        )}

        {/* Section 1: Appointment Context Panel (Read-Only) */}
        <div className="svr-context-panel">
          <div className="svr-context-header">
            <span
              style={{
                fontSize: '11px',
                fontWeight: 700,
                textTransform: 'uppercase',
                letterSpacing: '0.05em',
                color: 'var(--text-secondary)',
                display: 'flex',
                alignItems: 'center',
                gap: '6px',
              }}
            >
              <Building size={14} style={{ color: 'var(--color-brand)' }} />
              Appointment Context (Read-Only)
            </span>
            <span
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                padding: '2px 8px',
                borderRadius: '9999px',
                fontSize: '11px',
                fontWeight: 700,
                backgroundColor: visitType === 'PREVENTIVE' ? 'var(--color-amc-bg)' : 'var(--color-info-bg)',
                color: visitType === 'PREVENTIVE' ? 'var(--color-amc-text)' : 'var(--color-info-text)',
                border: `1px solid ${visitType === 'PREVENTIVE' ? 'var(--color-amc-border)' : 'var(--color-info-border)'}`,
              }}
            >
              {visitType === 'PREVENTIVE' ? (schedule?.isWarranty ? 'Free Warranty Visit' : 'AMC Preventive Maintenance') : 'Customer Service Request'}
            </span>
          </div>

          <div className="svr-context-grid">
            <div className="svr-context-item">
              <span className="svr-context-label">Customer</span>
              <span className="svr-context-value">{schedule?.customerName || initialReport?.customerName || 'N/A'}</span>
              <span className="svr-context-sub" style={{ fontFamily: 'var(--font-mono)' }}>
                {schedule?.customerCode || initialReport?.customerCode || 'Code: N/A'}
              </span>
            </div>

            <div className="svr-context-item">
              <span className="svr-context-label">Site Location</span>
              <span className="svr-context-value">{schedule?.siteName || initialReport?.siteName || 'N/A'}</span>
              <span className="svr-context-sub">{schedule?.siteAddress || initialReport?.siteAddress || 'Address on file'}</span>
            </div>

            <div className="svr-context-item">
              <span className="svr-context-label">Assigned Technician</span>
              <span className="svr-context-value" style={{ display: 'flex', alignItems: 'center', gap: '4px', color: 'var(--text-primary)' }}>
                <User size={13} style={{ color: 'var(--color-emerald, #3F765D)' }} />
                {schedule?.technicianName || initialReport?.technicianName || 'Unassigned'}
              </span>
              <span className="svr-context-sub" style={{ fontFamily: 'var(--font-mono)' }}>
                [{schedule?.technicianCode || initialReport?.technicianCode || 'N/A'}]
              </span>
              {(schedule?.assistantName || initialReport?.assistantName) && (
                <span className="svr-context-sub" style={{ display: 'block', marginTop: '2px', color: 'var(--text-secondary)' }}>
                  Scheduled Asst: {schedule?.assistantName || initialReport?.assistantName}
                </span>
              )}
            </div>

            <div className="svr-context-item">
              <span className="svr-context-label">Work Item Reference</span>
              {schedule?.amcContractNumber || initialReport?.amcContractNumber ? (
                <span className="svr-context-value" style={{ color: 'var(--color-amc-text)' }}>
                  AMC: {schedule?.amcContractNumber || initialReport?.amcContractNumber}
                </span>
              ) : schedule?.serviceRequestNumber || initialReport?.serviceRequestNumber ? (
                <span className="svr-context-value" style={{ color: 'var(--color-info-text)' }}>
                  SR: {schedule?.serviceRequestNumber || initialReport?.serviceRequestNumber}
                </span>
              ) : (
                <span className="svr-context-value">General Appointment</span>
              )}
              <span className="svr-context-sub" style={{ fontFamily: 'var(--font-mono)' }}>
                Appt: {schedule?.scheduleNumber || initialReport?.scheduleNumber || 'N/A'}
              </span>
            </div>
          </div>
        </div>

        {/* Section 2: Report Information (Manual Number & Timing) */}
        <div className="svr-report-info-grid">
          <div>
            <label
              htmlFor="manual-report-number-input"
              style={{
                display: 'block',
                fontSize: '11px',
                fontWeight: 700,
                textTransform: 'uppercase',
                letterSpacing: '0.04em',
                color: 'var(--text-secondary)',
                marginBottom: '6px',
              }}
            >
              Manual Report Number <span style={{ color: 'var(--color-error-solid)' }}>*</span>
            </label>
            <div style={{ position: 'relative' }}>
              <Input
                id="manual-report-number-input"
                ref={reportNumberInputRef}
                value={reportNumber}
                onChange={(e) => {
                  setReportNumber(e.target.value.toUpperCase());
                  if (reportNumberError) setReportNumberError(null);
                  if (errorMessage) setErrorMessage(null);
                }}
                onBlur={() => setReportNumber((prev) => prev.trim())}
                placeholder="Auto-generated or enter paper slip no."
                disabled={isSubmitting}
                style={{
                  fontFamily: 'var(--font-mono)',
                  fontSize: '14px',
                  letterSpacing: '0.03em',
                  paddingRight: '32px',
                  borderColor: reportNumberError ? 'var(--color-error-solid)' : undefined,
                }}
              />
              <Hash
                size={16}
                style={{
                  position: 'absolute',
                  right: '10px',
                  top: '50%',
                  transform: 'translateY(-50%)',
                  color: 'var(--text-muted)',
                  pointerEvents: 'none',
                }}
              />
            </div>
            {reportNumberError ? (
              <p style={{ fontSize: '12px', color: 'var(--color-error-text)', fontWeight: 500, marginTop: '4px', display: 'flex', alignItems: 'center', gap: '4px' }}>
                <AlertTriangle size={12} style={{ flexShrink: 0 }} />
                {reportNumberError}
              </p>
            ) : (
              <span style={{ fontSize: '11px', color: 'var(--text-muted)', display: 'block', marginTop: '4px' }}>
                Auto-generated serial number (editable if overriding with a paper slip)
              </span>
            )}
          </div>

          <div>
            <label
              htmlFor="assistant-name-input"
              style={{
                display: 'block',
                fontSize: '11px',
                fontWeight: 700,
                textTransform: 'uppercase',
                letterSpacing: '0.04em',
                color: 'var(--text-secondary)',
                marginBottom: '6px',
              }}
            >
              Assistant Name (Optional)
            </label>
            <div style={{ position: 'relative' }}>
              <Input
                id="assistant-name-input"
                value={assistantName}
                onChange={(e) => {
                  setAssistantName(e.target.value);
                  if (errorMessage) setErrorMessage(null);
                }}
                placeholder="Assistant / Helper full name"
                disabled={isSubmitting}
                style={{ fontSize: '13px' }}
              />
            </div>
            <span style={{ fontSize: '11px', color: 'var(--text-muted)', display: 'block', marginTop: '4px' }}>
              Assisting technician or field helper on-site
            </span>
          </div>

          <div>
            <label
              htmlFor="reported-visit-date-input"
              style={{
                display: 'block',
                fontSize: '11px',
                fontWeight: 700,
                textTransform: 'uppercase',
                letterSpacing: '0.04em',
                color: 'var(--text-secondary)',
                marginBottom: '6px',
              }}
            >
              Reported Visit Date <span style={{ color: 'var(--color-error-solid)' }}>*</span>
            </label>
            <Input
              id="reported-visit-date-input"
              type="date"
              value={visitDate}
              onChange={(e) => {
                setVisitDate(e.target.value);
                if (errorMessage) setErrorMessage(null);
              }}
              disabled={isSubmitting}
              style={{ fontSize: '13px' }}
            />
            <span style={{ fontSize: '11px', color: 'var(--text-muted)', display: 'block', marginTop: '4px' }}>
              Date the visit was performed on-site
            </span>
          </div>

          <div>
            <label
              style={{
                display: 'block',
                fontSize: '11px',
                fontWeight: 700,
                textTransform: 'uppercase',
                letterSpacing: '0.04em',
                color: 'var(--text-secondary)',
                marginBottom: '6px',
              }}
            >
              Visit Timing (Start & End)
            </label>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 'var(--space-2)' }}>
              <Input
                type="time"
                value={startTime}
                onChange={(e) => {
                  setStartTime(e.target.value);
                  if (timeError) setTimeError(null);
                  if (errorMessage) setErrorMessage(null);
                }}
                disabled={isSubmitting}
                title="Visit Start Time"
                style={{ fontSize: '13px' }}
              />
              <Input
                type="time"
                value={endTime}
                onChange={(e) => {
                  setEndTime(e.target.value);
                  if (timeError) setTimeError(null);
                  if (errorMessage) setErrorMessage(null);
                }}
                disabled={isSubmitting}
                title="Visit End Time"
                style={{
                  fontSize: '13px',
                  borderColor: timeError ? 'var(--color-error-solid)' : undefined,
                }}
              />
            </div>
            {timeError ? (
              <p style={{ fontSize: '12px', color: 'var(--color-error-text)', fontWeight: 500, marginTop: '4px', display: 'flex', alignItems: 'center', gap: '4px' }}>
                <Clock size={12} style={{ flexShrink: 0 }} />
                {timeError}
              </p>
            ) : (
              <span style={{ fontSize: '11px', color: 'var(--text-muted)', display: 'block', marginTop: '4px' }}>
                Actual technician on-site interval
              </span>
            )}
          </div>
        </div>

        {/* Section 2B: Service Execution Type & Planned Alignment */}
        <div
          style={{
            backgroundColor: 'var(--bg-surface-subtle, #082420)',
            border: '1px solid var(--border-default)',
            borderRadius: 'var(--radius-lg, 10px)',
            padding: 'var(--space-4, 16px)',
            display: 'flex',
            flexDirection: 'column',
            gap: 'var(--space-3, 12px)',
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
            <div>
              <span
                style={{
                  fontSize: '11px',
                  fontWeight: 700,
                  textTransform: 'uppercase',
                  letterSpacing: '0.04em',
                  color: 'var(--text-secondary)',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px',
                }}
              >
                <Wrench size={14} style={{ color: 'var(--color-brand)' }} />
                Service Execution Type
              </span>
              <p style={{ margin: '2px 0 0 0', fontSize: '12px', color: 'var(--text-muted)' }}>
                Identify the planned procedure and record the actual service performed on-site.
              </p>
            </div>

            {/* Planned Type Context Badge */}
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <span style={{ fontSize: '11px', fontWeight: 600, color: 'var(--text-muted)' }}>Planned Service:</span>
              {plannedServiceType ? (
                <span
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    padding: '2px 8px',
                    borderRadius: '9999px',
                    fontSize: '11px',
                    fontWeight: 700,
                    backgroundColor: plannedServiceType === 'JET_SERVICE'
                      ? 'var(--color-info-bg)'
                      : plannedServiceType === 'PUMPDOWN_SERVICE'
                      ? 'var(--color-warning-bg)'
                      : 'var(--color-success-bg)',
                    color: plannedServiceType === 'JET_SERVICE'
                      ? 'var(--color-info-text)'
                      : plannedServiceType === 'PUMPDOWN_SERVICE'
                      ? 'var(--color-warning-text)'
                      : 'var(--color-success-text)',
                    border: `1px solid ${
                      plannedServiceType === 'JET_SERVICE'
                        ? 'var(--color-info-border, rgba(71, 125, 141, 0.3))'
                        : plannedServiceType === 'PUMPDOWN_SERVICE'
                        ? 'var(--color-warning-border, rgba(166, 107, 34, 0.3))'
                        : 'var(--color-success-border, rgba(47, 118, 84, 0.3))'
                    }`,
                  }}
                >
                  {getPlannedServiceTypeLabel(plannedServiceType)}
                </span>
              ) : (
                <span style={{ fontSize: '11px', color: 'var(--text-muted)', fontStyle: 'italic' }}>
                  Not specified
                </span>
              )}
            </div>
          </div>

          {/* Performed Service Selection */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: 'var(--space-3)' }}>
            <div>
              <label
                htmlFor="performed-service-type-select"
                style={{
                  display: 'block',
                  fontSize: '11px',
                  fontWeight: 700,
                  textTransform: 'uppercase',
                  letterSpacing: '0.04em',
                  color: 'var(--text-secondary)',
                  marginBottom: '6px',
                }}
              >
                Performed Service Type <span style={{ color: 'var(--color-error-solid)' }}>*</span>
              </label>
              <select
                id="performed-service-type-select"
                value={performedServiceType}
                onChange={(e) => {
                  setPerformedServiceType(e.target.value as PerformedServiceType);
                  if (deviationError) setDeviationError(null);
                  if (errorMessage) setErrorMessage(null);
                }}
                disabled={isSubmitting}
                style={{
                  width: '100%',
                  padding: '8px 12px',
                  borderRadius: 'var(--radius-md, 6px)',
                  border: '1px solid var(--border-default)',
                  backgroundColor: 'var(--bg-surface)',
                  color: 'var(--text-primary)',
                  fontSize: '13px',
                }}
              >
                <option value="">Select Performed Service Type...</option>
                <optgroup label="Preventive Maintenance Routine">
                  {PM_SERVICE_TYPES.map((t) => (
                    <option key={t.key} value={t.key}>{t.label}</option>
                  ))}
                </optgroup>
                <optgroup label="Breakdown Diagnosis &amp; Repairs">
                  {BREAKDOWN_REPAIR_TYPES.map((t) => (
                    <option key={t.key} value={t.key}>{t.label}</option>
                  ))}
                </optgroup>
              </select>
            </div>
          </div>

          {/* Deviation Alert & Justification Textarea */}
          {plannedServiceType && performedServiceType && plannedServiceType !== performedServiceType && (
            <div
              style={{
                backgroundColor: 'rgba(245, 158, 11, 0.08)',
                border: '1px solid var(--color-warning-border, #fcd34d)',
                borderRadius: 'var(--radius-md, 6px)',
                padding: 'var(--space-3, 12px)',
                display: 'flex',
                flexDirection: 'column',
                gap: '8px',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', color: 'var(--color-warning-solid, #d97706)', fontWeight: 600, fontSize: '13px' }}>
                <AlertTriangle size={16} />
                <span>Service Type Deviation Justification Required</span>
              </div>
              <p style={{ margin: 0, fontSize: '12px', color: 'var(--text-secondary)' }}>
                The service performed (<strong>{getPlannedServiceTypeLabel(performedServiceType)}</strong>) differs from the planned visit (<strong>{getPlannedServiceTypeLabel(plannedServiceType)}</strong>). Please enter an operational justification for management and client records.
              </p>
              <div>
                <label
                  htmlFor="service-deviation-reason-input"
                  style={{
                    display: 'block',
                    fontSize: '11px',
                    fontWeight: 700,
                    textTransform: 'uppercase',
                    color: 'var(--text-secondary)',
                    marginBottom: '4px',
                  }}
                >
                  Deviation Note <span style={{ color: 'var(--color-error-solid)' }}>*</span>
                </label>
                <Textarea
                  id="service-deviation-reason-input"
                  value={serviceTypeDeviationReason}
                  onChange={(e) => {
                    setServiceTypeDeviationReason(e.target.value);
                    if (deviationError) setDeviationError(null);
                    if (errorMessage) setErrorMessage(null);
                  }}
                  placeholder="e.g. Heavy mold & dust build-up found on indoor blower coil requiring high-pressure jet wash instead of dry service..."
                  rows={2}
                  disabled={isSubmitting}
                  style={{
                    fontSize: '13px',
                    borderColor: deviationError ? 'var(--color-error-solid)' : undefined,
                  }}
                />
                {deviationError && (
                  <p style={{ fontSize: '12px', color: 'var(--color-error-text)', fontWeight: 500, marginTop: '4px', display: 'flex', alignItems: 'center', gap: '4px' }}>
                    <AlertTriangle size={12} style={{ flexShrink: 0 }} />
                    {deviationError}
                  </p>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Section 3: Primary Visit Outcome (3 Equal Cards with Rich Visual Tokens) */}
        {mode === 'edit' && (
          <div role="note" style={{ padding: '12px 14px', borderRadius: 'var(--radius-md)', background: 'var(--color-warning-bg)', border: '1px solid var(--color-warning-border, rgba(166, 107, 34, 0.3))', color: 'var(--color-warning-text)', fontSize: '12px' }}>
            This report has been issued. Equipment snapshots, visit outcomes, and parts or repair records are preserved as issued. Correct only the report header and remarks below; each correction is recorded with your reason.
          </div>
        )}
        <fieldset
          disabled={mode === 'edit'}
          aria-label="Issued inspection and outcome details"
          className="svr-space-y-6"
          style={{ border: 0, margin: 0, padding: 0, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 'var(--space-6)' }}
        >
        <div>
          <label
            style={{
              display: 'block',
              fontSize: '11px',
              fontWeight: 700,
              textTransform: 'uppercase',
              letterSpacing: '0.04em',
              color: 'var(--text-secondary)',
              marginBottom: '8px',
            }}
          >
            Primary Visit Outcome <span style={{ color: 'var(--color-error-solid)' }}>*</span>
          </label>
          <div className="svr-outcome-grid">
            {/* 1. Service Completed Card */}
            <button
              type="button"
              onClick={() => handleOutcomeChange('COMPLETED')}
              className={`svr-outcome-card ${primaryOutcome === 'COMPLETED' ? 'selected-completed' : ''}`}
            >
              <div className="svr-outcome-icon">
                <CheckCircle size={20} />
              </div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div className="svr-outcome-title">
                  <span>Service Completed</span>
                  {primaryOutcome === 'COMPLETED' && (
                    <span style={{ width: '8px', height: '8px', borderRadius: '9999px', backgroundColor: 'var(--color-success-solid)' }} />
                  )}
                </div>
                <div className="svr-outcome-desc">
                  All work finished on-site and verified functional
                </div>
              </div>
            </button>

            {/* 2. Pending for Parts Card */}
            <button
              type="button"
              onClick={() => handleOutcomeChange('PENDING_PARTS')}
              className={`svr-outcome-card ${primaryOutcome === 'PENDING_PARTS' ? 'selected-parts' : ''}`}
            >
              <div className="svr-outcome-icon">
                <Package size={20} />
              </div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div className="svr-outcome-title">
                  <span>Pending for Parts</span>
                  {primaryOutcome === 'PENDING_PARTS' && (
                    <span style={{ width: '8px', height: '8px', borderRadius: '9999px', backgroundColor: 'var(--color-warning-solid)' }} />
                  )}
                </div>
                <div className="svr-outcome-desc">
                  Requires procurement of replacement spare parts
                </div>
              </div>
            </button>

            {/* 3. Pending for Repairs Card */}
            <button
              type="button"
              onClick={() => handleOutcomeChange('PENDING_REPAIRS')}
              className={`svr-outcome-card ${primaryOutcome === 'PENDING_REPAIRS' ? 'selected-repairs' : ''}`}
            >
              <div className="svr-outcome-icon">
                <Wrench size={20} />
              </div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div className="svr-outcome-title">
                  <span>Pending for Repairs</span>
                  {primaryOutcome === 'PENDING_REPAIRS' && (
                    <span style={{ width: '8px', height: '8px', borderRadius: '9999px', backgroundColor: 'var(--color-error-solid)' }} />
                  )}
                </div>
                <div className="svr-outcome-desc">
                  Requires specialized repair, client approval, or revisit
                </div>
              </div>
            </button>
          </div>
        </div>

        {/* Section 4: Per-Asset Inspection Findings */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-3)' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span
              style={{
                fontSize: '11px',
                fontWeight: 700,
                textTransform: 'uppercase',
                letterSpacing: '0.05em',
                color: 'var(--text-secondary)',
                display: 'flex',
                alignItems: 'center',
                gap: '6px',
              }}
            >
              <FileCheck size={16} style={{ color: 'var(--color-brand)' }} />
              AC Asset Findings & Inspection Details ({assets.length}{' '}
              {assets.length === 1 ? 'Unit' : 'Units'})
            </span>
            <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
              Findings preserved independently per unit
            </span>
          </div>

          {assets.length === 0 && (
            <div
              style={{
                padding: 'var(--space-6)',
                border: '1px dashed var(--border-default, #cbd5e1)',
                borderRadius: 'var(--radius-md)',
                background: 'var(--bg-muted, #f8fafc)',
                textAlign: 'center',
              }}
            >
              <p style={{ margin: '0 0 var(--space-3) 0', fontSize: 'var(--text-sm)', color: 'var(--text-secondary)' }}>
                No AC asset is linked to this visit schedule. Select an existing unit from the customer site or add an inspection unit.
              </p>
              {isLoadingSiteAssets ? (
                <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>Loading site assets...</span>
              ) : siteAssets.length > 0 ? (
                <div style={{ display: 'flex', gap: 'var(--space-2)', justifyContent: 'center', alignItems: 'center', flexWrap: 'wrap' }}>
                  <select
                    id="select-site-asset-picker"
                    style={{
                      padding: '8px 12px',
                      fontSize: 'var(--text-sm)',
                      borderRadius: 'var(--radius-sm)',
                      border: '1px solid var(--border-default, #cbd5e1)',
                      background: 'var(--bg-surface, #fff)',
                      color: 'var(--text-primary, #0f172a)',
                    }}
                    onChange={(e) => {
                      const selected = siteAssets.find((a) => a.id === e.target.value);
                      if (selected) {
                        setAssets([
                          {
                            assetId: selected.id,
                            assetTag: selected.assetTag || 'Site AC Unit',
                            brand: selected.brand || '',
                            modelNumber: selected.modelNumber || '',
                            roomLocation: selected.roomLocation || '',
                            faultReported: schedule?.serviceRequestType ? `Fault: ${schedule.serviceRequestType}` : '',
                            diagnosisFindings: '',
                            workPerformed: '',
                            assetOutcome: primaryOutcome,
                            finalCondition: 'Good',
                            filterCleaned: false,
                            coilJetWashed: false,
                            drainCleared: false,
                            electricalTightened: false,
                            refrigerantAdded: false,
                            refrigerantType: 'R32',
                            refrigerantQtyKg: '',
                            notes: '',
                          },
                        ]);
                      }
                    }}
                    defaultValue=""
                  >
                    <option value="" disabled>-- Select Site Asset --</option>
                    {siteAssets.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.assetTag} — {a.brand || ''} {a.modelNumber || ''} ({a.roomLocation || 'General'})
                      </option>
                    ))}
                  </select>
                </div>
              ) : (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    setAssets([
                      {
                        assetId: 'generic-site-unit',
                        assetTag: 'General / Central AC',
                        brand: schedule?.brand || 'Site Unit',
                        modelNumber: schedule?.modelNumber || '',
                        roomLocation: schedule?.roomLocation || 'Central',
                        faultReported: schedule?.serviceRequestType ? `Fault: ${schedule.serviceRequestType}` : '',
                        diagnosisFindings: '',
                        workPerformed: '',
                        assetOutcome: primaryOutcome,
                        finalCondition: 'Good',
                        refrigerantAdded: false,
                        refrigerantQtyKg: '',
                        notes: '',
                      },
                    ]);
                  }}
                >
                  <Plus size={14} className="mr-1" /> Add Inspection Unit
                </Button>
              )}
            </div>
          )}

          {assets.map((asset, idx) => (
            <div key={asset.assetId} className="svr-asset-card">
              {/* Asset Card Header */}
              <div className="svr-asset-header">
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <span
                    style={{
                      padding: '2px 8px',
                      backgroundColor: 'rgba(63, 118, 93, 0.15)',
                      color: 'var(--color-emerald, #3F765D)',
                      border: '1px solid var(--border-moderate, #235347)',
                      borderRadius: 'var(--radius-sm)',
                      fontFamily: 'var(--font-mono)',
                      fontWeight: 700,
                      fontSize: '12px',
                    }}
                  >
                    {asset.assetTag}
                  </span>
                  <span style={{ fontSize: '13px', fontWeight: 600, color: 'var(--text-primary)' }}>
                    {asset.brand} {asset.modelNumber} — {asset.roomLocation || 'General / Central'}
                  </span>
                </div>
                <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                  Unit {idx + 1} of {assets.length}
                </span>
              </div>

              {/* Group 1: Inspection & Diagnostics */}
              <div className="svr-group-card">
                <span className="svr-group-title">
                  <Wrench size={13} style={{ color: 'var(--color-brand)' }} />
                  1. Inspection & Diagnostic Findings
                </span>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: 'var(--space-3)' }}>
                  <div>
                    <label style={{ display: 'block', fontSize: '11px', fontWeight: 600, color: 'var(--text-secondary)', marginBottom: '4px' }}>
                      Fault or Complaint Reported
                    </label>
                    <Input
                      value={asset.faultReported}
                      onChange={(e) => handleAssetFieldChange(idx, 'faultReported', e.target.value)}
                      placeholder="e.g. Low cooling, noise from blower"
                      disabled={isSubmitting}
                      style={{ fontSize: '12px' }}
                    />
                  </div>
                  <div>
                    <label style={{ display: 'block', fontSize: '11px', fontWeight: 600, color: 'var(--text-secondary)', marginBottom: '4px' }}>
                      Diagnosis / Findings
                    </label>
                    <Input
                      value={asset.diagnosisFindings}
                      onChange={(e) =>
                        handleAssetFieldChange(idx, 'diagnosisFindings', e.target.value)
                      }
                      placeholder="e.g. Coil choked with dust, pressure normal"
                      disabled={isSubmitting}
                      style={{ fontSize: '12px' }}
                    />
                  </div>
                </div>
              </div>

              {/* Group 2: Work Performed & Final Condition */}
              <div className="svr-group-card">
                <span className="svr-group-title">
                  <CheckCircle2 size={13} style={{ color: 'var(--color-success-solid)' }} />
                  2. Work Performed & Asset Operational Status
                </span>
                <div>
                  <label style={{ display: 'block', fontSize: '11px', fontWeight: 600, color: 'var(--text-secondary)', marginBottom: '4px' }}>
                    Work Performed on this Asset{' '}
                    {primaryOutcome === 'COMPLETED' && (
                      <span style={{ color: 'var(--text-muted)', fontWeight: 400 }}>
                        (or describe in overall summary below)
                      </span>
                    )}
                  </label>
                  <Input
                    value={asset.workPerformed}
                    onChange={(e) => handleAssetFieldChange(idx, 'workPerformed', e.target.value)}
                    placeholder="e.g. Jet cleaned filters, tested compressor amp"
                    disabled={isSubmitting}
                    style={{ fontSize: '12px' }}
                  />
                </div>

                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 'var(--space-3)', alignItems: 'center' }}>
                  <div>
                    <label style={{ display: 'block', fontSize: '11px', fontWeight: 600, color: 'var(--text-secondary)', marginBottom: '4px' }}>
                      Final Asset Condition
                    </label>
                    <select
                      value={asset.finalCondition}
                      onChange={(e) => handleAssetFieldChange(idx, 'finalCondition', e.target.value)}
                      style={{
                        width: '100%',
                        fontSize: '12px',
                        borderRadius: 'var(--radius-md)',
                        border: '1px solid var(--border-default)',
                        padding: '7px 10px',
                        backgroundColor: 'var(--bg-surface)',
                        fontWeight: 500,
                        color: 'var(--text-primary)',
                      }}
                      disabled={isSubmitting}
                    >
                      <option value="Good">Good / Fully Operational</option>
                      <option value="Fair">Fair / Requires Regular Monitoring</option>
                      <option value="Poor">Poor / Performance Degraded</option>
                      <option value="Critical">Critical / Non-Operational</option>
                    </select>
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', paddingTop: '16px' }}>
                    <input
                      type="checkbox"
                      id={`ref-add-${idx}`}
                      checked={asset.refrigerantAdded}
                      onChange={(e) =>
                        handleAssetFieldChange(idx, 'refrigerantAdded', e.target.checked)
                      }
                      disabled={isSubmitting}
                      style={{ width: '16px', height: '16px', accentColor: 'var(--color-brand)', cursor: 'pointer' }}
                    />
                    <label
                      htmlFor={`ref-add-${idx}`}
                      style={{ fontSize: '12px', color: 'var(--text-primary)', fontWeight: 500, cursor: 'pointer' }}
                    >
                      Refrigerant Added (Gas Top-Up)
                    </label>
                  </div>

                  {asset.refrigerantAdded && (
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 'var(--space-2)' }}>
                      <div>
                        <label style={{ display: 'block', fontSize: '11px', fontWeight: 600, color: 'var(--text-secondary)', marginBottom: '4px' }}>
                          Refrigerant Type
                        </label>
                        <select
                          value={asset.refrigerantType || 'R32'}
                          onChange={(e) => handleAssetFieldChange(idx, 'refrigerantType', e.target.value)}
                          disabled={isSubmitting}
                          style={{
                            width: '100%',
                            fontSize: '12px',
                            borderRadius: 'var(--radius-md)',
                            border: '1px solid var(--border-default)',
                            padding: '7px 10px',
                            backgroundColor: 'var(--bg-surface)',
                            fontWeight: 500,
                            color: 'var(--text-primary)',
                          }}
                        >
                          <option value="R32">R32</option>
                          <option value="R410A">R410A</option>
                          <option value="R22">R22</option>
                          <option value="R134a">R134a</option>
                        </select>
                      </div>
                      <div>
                        <label style={{ display: 'block', fontSize: '11px', fontWeight: 600, color: 'var(--text-secondary)', marginBottom: '4px' }}>
                          Gas Qty Added (Kg)
                        </label>
                        <Input
                          type="number"
                          step="0.1"
                          min="0.1"
                          max="20"
                          value={asset.refrigerantQtyKg}
                          onChange={(e) =>
                            handleAssetFieldChange(idx, 'refrigerantQtyKg', e.target.value)
                          }
                          placeholder="Qty in kg"
                          disabled={isSubmitting}
                          style={{ fontSize: '12px' }}
                        />
                      </div>
                    </div>
                  )}
                </div>

                {/* 4-Point HVAC Preventive Maintenance Checklist */}
                <div style={{ marginTop: '12px', padding: '12px', backgroundColor: 'var(--bg-canvas, #f8fafc)', borderRadius: '8px', border: '1px solid var(--border-default, #e2e8f0)' }}>
                  <div style={{ fontSize: '11px', fontWeight: 700, textTransform: 'uppercase', color: 'var(--text-secondary)', marginBottom: '8px' }}>
                    HVAC Maintenance Checklist (Standard Protocol)
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '8px' }}>
                    <label style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px', color: 'var(--text-primary)', cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={Boolean(asset.filterCleaned)}
                        onChange={(e) => handleAssetFieldChange(idx, 'filterCleaned', e.target.checked)}
                        disabled={isSubmitting}
                        style={{ accentColor: 'var(--color-brand)' }}
                      />
                      <span>Air Filter Cleaned</span>
                    </label>
                    <label style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px', color: 'var(--text-primary)', cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={Boolean(asset.coilJetWashed)}
                        onChange={(e) => handleAssetFieldChange(idx, 'coilJetWashed', e.target.checked)}
                        disabled={isSubmitting}
                        style={{ accentColor: 'var(--color-brand)' }}
                      />
                      <span>Coil Pressure Jet Washed</span>
                    </label>
                    <label style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px', color: 'var(--text-primary)', cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={Boolean(asset.drainCleared)}
                        onChange={(e) => handleAssetFieldChange(idx, 'drainCleared', e.target.checked)}
                        disabled={isSubmitting}
                        style={{ accentColor: 'var(--color-brand)' }}
                      />
                      <span>Drain Line Flushed &amp; Cleared</span>
                    </label>
                    <label style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px', color: 'var(--text-primary)', cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={Boolean(asset.electricalTightened)}
                        onChange={(e) => handleAssetFieldChange(idx, 'electricalTightened', e.target.checked)}
                        disabled={isSubmitting}
                        style={{ accentColor: 'var(--color-brand)' }}
                      />
                      <span>Electrical Wiring &amp; Capacitors Checked</span>
                    </label>
                  </div>
                </div>
              </div>
            </div>
          ))}
        </div>

        {/* Section 5A: Outcome Section — Service Completed */}
        {primaryOutcome === 'COMPLETED' && (
          <div
            style={{
              padding: 'var(--space-4)',
              backgroundColor: 'var(--color-success-bg)',
              border: '1px solid var(--color-success-border)',
              borderRadius: 'var(--radius-xl)',
              display: 'flex',
              flexDirection: 'column',
              gap: 'var(--space-3)',
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '8px',
                color: 'var(--color-success-text)',
                fontWeight: 700,
                fontSize: '12px',
                textTransform: 'uppercase',
                letterSpacing: '0.04em',
              }}
            >
              <CheckCircle2 size={16} style={{ color: 'var(--color-success-solid)' }} />
              Service Completed — Overall Work Summary & Verification
            </div>
            <div>
              <label style={{ display: 'block', fontSize: '12px', fontWeight: 600, color: 'var(--text-primary)', marginBottom: '4px' }}>
                Summary of Servicing & Testing Performed <span style={{ color: 'var(--color-error-solid)' }}>*</span>
              </label>
              <Textarea
                value={workDescription}
                onChange={(e) => {
                  setWorkDescription(e.target.value);
                  if (workError) setWorkError(null);
                  if (errorMessage) setErrorMessage(null);
                }}
                rows={3}
                placeholder="Describe servicing performed, air-flow checks, amperage and operational verification..."
                disabled={isSubmitting}
                style={{
                  fontSize: '13px',
                  borderColor: workError ? 'var(--color-error-solid)' : undefined,
                }}
              />
              {workError ? (
                <p style={{ fontSize: '12px', color: 'var(--color-error-text)', fontWeight: 500, marginTop: '4px' }}>{workError}</p>
              ) : (
                <span style={{ fontSize: '11px', color: 'var(--text-muted)', display: 'block', marginTop: '4px' }}>
                  Required if not already specified in per-asset work performed above
                </span>
              )}
            </div>
          </div>
        )}

        {/* Section 5B: Outcome Section — Pending for Parts */}
        {primaryOutcome === 'PENDING_PARTS' && (
          <div
            style={{
              padding: 'var(--space-4)',
              backgroundColor: 'var(--color-warning-bg)',
              border: '1px solid var(--color-warning-border)',
              borderRadius: 'var(--radius-xl)',
              display: 'flex',
              flexDirection: 'column',
              gap: 'var(--space-3-5)',
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px',
                  color: 'var(--color-warning-text)',
                  fontWeight: 700,
                  fontSize: '12px',
                  textTransform: 'uppercase',
                  letterSpacing: '0.04em',
                }}
              >
                <Package size={16} style={{ color: 'var(--color-warning-solid)' }} />
                Required Parts Specification ({partItems.length}{' '}
                {partItems.length === 1 ? 'Item' : 'Items'})
              </div>
              <Button type="button" size="sm" variant="secondary" onClick={addPartItem}>
                <Plus size={14} /> <span>Add Another Part</span>
              </Button>
            </div>

            {itemError && (
              <p style={{ fontSize: '12px', color: 'var(--color-error-text)', fontWeight: 500 }}>{itemError}</p>
            )}

            {partItems.map((item, idx) => (
              <div key={item.id} className="svr-repeater-card">
                <div className="svr-repeater-header" style={{ color: 'var(--color-warning-text)' }}>
                  <span>Part Item #{idx + 1}</span>
                  {partItems.length > 1 && (
                    <button
                      type="button"
                      onClick={() => removePartItem(item.id)}
                      style={{
                        color: 'var(--color-error-solid)',
                        background: 'transparent',
                        border: 'none',
                        display: 'flex',
                        alignItems: 'center',
                        gap: '4px',
                        fontSize: '12px',
                        cursor: 'pointer',
                      }}
                      title="Remove Part"
                    >
                      <Trash2 size={13} />
                      <span>Remove</span>
                    </button>
                  )}
                </div>

                {assets.length > 1 && (
                  <div style={{ marginBottom: 'var(--space-2)' }}>
                    <label style={{ display: 'block', fontSize: '11px', fontWeight: 600, color: 'var(--text-secondary)', marginBottom: '4px' }}>
                      Associated AC Unit
                    </label>
                    <select
                      value={item.assetId || assets[0]?.assetId}
                      onChange={(e) => updatePartItem(item.id, 'assetId', e.target.value)}
                      disabled={isSubmitting}
                      style={{
                        width: '100%',
                        padding: '6px 10px',
                        fontSize: '12px',
                        borderRadius: 'var(--radius-md)',
                        border: '1px solid var(--border-subtle)',
                        backgroundColor: 'var(--surface-primary)',
                        color: 'var(--text-primary)',
                      }}
                    >
                      {assets.map((a) => (
                        <option key={a.assetId} value={a.assetId}>
                          {a.assetTag} — {a.brand} ({a.roomLocation || 'General'})
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 'var(--space-3)' }}>
                  <div style={{ gridColumn: 'span 2' }}>
                    <label style={{ display: 'block', fontSize: '11px', fontWeight: 600, color: 'var(--text-secondary)', marginBottom: '4px' }}>
                      Part Name <span style={{ color: 'var(--color-error-solid)' }}>*</span>
                    </label>
                    <Input
                      value={item.itemName}
                      onChange={(e) => updatePartItem(item.id, 'itemName', e.target.value)}
                      placeholder="e.g. Dual Run Capacitor 45+5 uF"
                      disabled={isSubmitting}
                      style={{ fontSize: '12px' }}
                    />
                  </div>
                  <div>
                    <label style={{ display: 'block', fontSize: '11px', fontWeight: 600, color: 'var(--text-secondary)', marginBottom: '4px' }}>
                      Part Number (Optional)
                    </label>
                    <Input
                      value={item.partNumber}
                      onChange={(e) => updatePartItem(item.id, 'partNumber', e.target.value)}
                      placeholder="Part code / number"
                      disabled={isSubmitting}
                      style={{ fontSize: '12px' }}
                    />
                  </div>
                </div>

                <div style={{ display: 'grid', gridTemplateColumns: '120px 1fr', gap: 'var(--space-3)' }}>
                  <div>
                    <label style={{ display: 'block', fontSize: '11px', fontWeight: 600, color: 'var(--text-secondary)', marginBottom: '4px' }}>
                      Quantity <span style={{ color: 'var(--color-error-solid)' }}>*</span>
                    </label>
                    <Input
                      type="number"
                      min="1"
                      value={item.quantity}
                      onChange={(e) =>
                        updatePartItem(item.id, 'quantity', parseInt(e.target.value, 10) || 1)
                      }
                      disabled={isSubmitting}
                      style={{ fontSize: '12px' }}
                    />
                  </div>
                  <div>
                    <label style={{ display: 'block', fontSize: '11px', fontWeight: 600, color: 'var(--text-secondary)', marginBottom: '4px' }}>
                      Reason Required <span style={{ color: 'var(--color-error-solid)' }}>*</span>
                    </label>
                    <Input
                      value={item.reason}
                      onChange={(e) => updatePartItem(item.id, 'reason', e.target.value)}
                      placeholder="e.g. Capacitor blown, preventing compressor starting"
                      disabled={isSubmitting}
                      style={{ fontSize: '12px' }}
                    />
                  </div>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', paddingTop: '4px' }}>
                  <label style={{ display: 'flex', alignItems: 'center', gap: '6px', cursor: 'pointer', fontSize: '12px', color: 'var(--text-primary)' }}>
                    <input
                      type="checkbox"
                      checked={item.isRevisitRequired}
                      onChange={(e) =>
                        updatePartItem(item.id, 'isRevisitRequired', e.target.checked)
                      }
                      disabled={isSubmitting}
                      style={{ width: '15px', height: '15px', accentColor: 'var(--color-warning-solid)', cursor: 'pointer' }}
                    />
                    <span>Requires Revisit for Part Installation</span>
                  </label>
                </div>
              </div>
            ))}
          </div>
        )}

        {/* Section 5C: Outcome Section — Pending for Repairs */}
        {primaryOutcome === 'PENDING_REPAIRS' && (
          <div
            style={{
              padding: 'var(--space-4)',
              backgroundColor: 'var(--color-error-bg)',
              border: '1px solid var(--color-error-border)',
              borderRadius: 'var(--radius-xl)',
              display: 'flex',
              flexDirection: 'column',
              gap: 'var(--space-3-5)',
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px',
                  color: 'var(--color-error-text)',
                  fontWeight: 700,
                  fontSize: '12px',
                  textTransform: 'uppercase',
                  letterSpacing: '0.04em',
                }}
              >
                <Wrench size={16} style={{ color: 'var(--color-error-solid)' }} />
                Required Repairs & Next Action Items ({repairItems.length}{' '}
                {repairItems.length === 1 ? 'Item' : 'Items'})
              </div>
              <Button type="button" size="sm" variant="secondary" onClick={addRepairItem}>
                <Plus size={14} /> <span>Add Another Repair</span>
              </Button>
            </div>

            {itemError && (
              <p style={{ fontSize: '12px', color: 'var(--color-error-text)', fontWeight: 500 }}>{itemError}</p>
            )}

            {repairItems.map((item, idx) => (
              <div key={item.id} className="svr-repeater-card">
                <div className="svr-repeater-header" style={{ color: 'var(--color-error-text)' }}>
                  <span>Repair Item #{idx + 1}</span>
                  {repairItems.length > 1 && (
                    <button
                      type="button"
                      onClick={() => removeRepairItem(item.id)}
                      style={{
                        color: 'var(--color-error-solid)',
                        background: 'transparent',
                        border: 'none',
                        display: 'flex',
                        alignItems: 'center',
                        gap: '4px',
                        fontSize: '12px',
                        cursor: 'pointer',
                      }}
                      title="Remove Repair"
                    >
                      <Trash2 size={13} />
                      <span>Remove</span>
                    </button>
                  )}
                </div>

                {assets.length > 1 && (
                  <div style={{ marginBottom: 'var(--space-2)' }}>
                    <label style={{ display: 'block', fontSize: '11px', fontWeight: 600, color: 'var(--text-secondary)', marginBottom: '4px' }}>
                      Associated AC Unit
                    </label>
                    <select
                      value={item.assetId || assets[0]?.assetId}
                      onChange={(e) => updateRepairItem(item.id, 'assetId', e.target.value)}
                      disabled={isSubmitting}
                      style={{
                        width: '100%',
                        padding: '6px 10px',
                        fontSize: '12px',
                        borderRadius: 'var(--radius-md)',
                        border: '1px solid var(--border-subtle)',
                        backgroundColor: 'var(--surface-primary)',
                        color: 'var(--text-primary)',
                      }}
                    >
                      {assets.map((a) => (
                        <option key={a.assetId} value={a.assetId}>
                          {a.assetTag} — {a.brand} ({a.roomLocation || 'General'})
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                <div>
                  <label style={{ display: 'block', fontSize: '11px', fontWeight: 600, color: 'var(--text-secondary)', marginBottom: '4px' }}>
                    Fault / Repair Description <span style={{ color: 'var(--color-error-solid)' }}>*</span>
                  </label>
                  <Input
                    value={item.itemName}
                    onChange={(e) => updateRepairItem(item.id, 'itemName', e.target.value)}
                    placeholder="e.g. Copper tube brazing and nitrogen leak pressure test"
                    disabled={isSubmitting}
                    style={{ fontSize: '12px' }}
                  />
                </div>

                <div>
                  <label style={{ display: 'block', fontSize: '11px', fontWeight: 600, color: 'var(--text-secondary)', marginBottom: '4px' }}>
                    Reason Pending <span style={{ color: 'var(--color-error-solid)' }}>*</span>
                  </label>
                  <Input
                    value={item.reason}
                    onChange={(e) => updateRepairItem(item.id, 'reason', e.target.value)}
                    placeholder="e.g. Nitrogen cylinder and brazing kit required on site"
                    disabled={isSubmitting}
                    style={{ fontSize: '12px' }}
                  />
                </div>

                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 'var(--space-4)', fontSize: '12px', paddingTop: '4px' }}>
                  <label style={{ display: 'flex', alignItems: 'center', gap: '6px', cursor: 'pointer', color: 'var(--text-primary)' }}>
                    <input
                      type="checkbox"
                      checked={item.isApprovalRequired}
                      onChange={(e) =>
                        updateRepairItem(item.id, 'isApprovalRequired', e.target.checked)
                      }
                      disabled={isSubmitting}
                      style={{ width: '15px', height: '15px', accentColor: 'var(--color-error-solid)', cursor: 'pointer' }}
                    />
                    <span>Customer / Management Approval Required</span>
                  </label>

                  <label style={{ display: 'flex', alignItems: 'center', gap: '6px', cursor: 'pointer', color: 'var(--text-primary)' }}>
                    <input
                      type="checkbox"
                      checked={item.isSpecialistRequired}
                      onChange={(e) =>
                        updateRepairItem(item.id, 'isSpecialistRequired', e.target.checked)
                      }
                      disabled={isSubmitting}
                      style={{ width: '15px', height: '15px', accentColor: 'var(--color-error-solid)', cursor: 'pointer' }}
                    />
                    <span>Senior HVAC Specialist Required</span>
                  </label>

                  <label style={{ display: 'flex', alignItems: 'center', gap: '6px', cursor: 'pointer', color: 'var(--text-primary)' }}>
                    <input
                      type="checkbox"
                      checked={item.isRevisitRequired}
                      onChange={(e) =>
                        updateRepairItem(item.id, 'isRevisitRequired', e.target.checked)
                      }
                      disabled={isSubmitting}
                      style={{ width: '15px', height: '15px', accentColor: 'var(--color-error-solid)', cursor: 'pointer' }}
                    />
                    <span>Revisit Required</span>
                  </label>
                </div>
              </div>
            ))}
          </div>
        )}

        </fieldset>

        {/* Section: Payment & Settlement Details */}
        <fieldset
          style={{
            border: '1px solid var(--border-default)',
            borderRadius: 'var(--radius-lg)',
            padding: 'var(--space-4)',
            backgroundColor: 'var(--bg-canvas)',
            marginTop: 'var(--space-3)',
          }}
        >
          <legend
            style={{
              padding: '0 8px',
              fontSize: '13px',
              fontWeight: 700,
              color: 'var(--text-primary)',
              display: 'flex',
              alignItems: 'center',
              gap: '6px',
            }}
          >
            <CreditCard size={15} style={{ color: 'var(--color-brand)' }} />
            Payment & Settlement Details
          </legend>

          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))',
              gap: 'var(--space-3)',
              alignItems: 'flex-start',
            }}
          >
            {/* Question: Did technician receive payment? */}
            <div>
              <label
                style={{
                  display: 'block',
                  fontSize: '11px',
                  fontWeight: 600,
                  color: 'var(--text-secondary)',
                  marginBottom: '6px',
                }}
              >
                Has technician received payment for this service?
              </label>
              <div style={{ display: 'flex', gap: '8px' }}>
                <button
                  type="button"
                  data-testid="payment-received-yes"
                  onClick={() => setPaymentCollected(true)}
                  style={{
                    flex: 1,
                    padding: '8px 12px',
                    borderRadius: 'var(--radius-md)',
                    border: '1px solid',
                    borderColor: paymentCollected ? 'var(--color-success-solid)' : 'var(--border-default)',
                    backgroundColor: paymentCollected ? 'var(--color-success-bg)' : 'var(--bg-surface)',
                    color: paymentCollected ? 'var(--color-success-text)' : 'var(--text-secondary)',
                    fontWeight: 600,
                    fontSize: '12px',
                    cursor: 'pointer',
                  }}
                >
                  ✓ Yes, Payment Collected
                </button>
                <button
                  type="button"
                  data-testid="payment-received-no"
                  onClick={() => setPaymentCollected(false)}
                  style={{
                    flex: 1,
                    padding: '8px 12px',
                    borderRadius: 'var(--radius-md)',
                    border: '1px solid',
                    borderColor: !paymentCollected ? 'var(--color-warning-solid)' : 'var(--border-default)',
                    backgroundColor: !paymentCollected ? 'var(--color-warning-bg)' : 'var(--bg-surface)',
                    color: !paymentCollected ? 'var(--color-warning-text)' : 'var(--text-secondary)',
                    fontWeight: 600,
                    fontSize: '12px',
                    cursor: 'pointer',
                  }}
                >
                  ✕ No (Balance Due / Free Visit)
                </button>
              </div>
            </div>

            {/* Service Amount */}
            <div>
              <label
                htmlFor="svr-payment-amount"
                style={{
                  display: 'block',
                  fontSize: '11px',
                  fontWeight: 600,
                  color: 'var(--text-secondary)',
                  marginBottom: '6px',
                }}
              >
                {paymentCollected ? 'Amount Received (₹)' : 'Service Fee / Balance Due (₹)'}
              </label>
              <Input
                id="svr-payment-amount"
                type="number"
                min="0"
                step="0.01"
                value={paymentAmount}
                onChange={(e) => setPaymentAmount(e.target.value)}
                placeholder="0.00"
                disabled={isSubmitting}
                style={{ fontSize: '13px' }}
              />
              <div style={{ fontSize: '11px', color: 'var(--text-muted)', marginTop: '4px' }}>
                {paymentCollected
                  ? 'Recorded in Finance / Payments as Paid in Full.'
                  : Number(paymentAmount) > 0
                  ? 'Will show as Pending Due / Balanced in Finance workspace.'
                  : 'Free / AMC-included visit (₹0.00).'}
              </div>
            </div>

            {/* Payment Method (if collected) */}
            {paymentCollected && (
              <div>
                <label
                  htmlFor="svr-payment-method"
                  style={{
                    display: 'block',
                    fontSize: '11px',
                    fontWeight: 600,
                    color: 'var(--text-secondary)',
                    marginBottom: '6px',
                  }}
                >
                  Payment Method
                </label>
                <select
                  id="svr-payment-method"
                  className="form-select"
                  value={paymentMethod}
                  onChange={(e) => setPaymentMethod(e.target.value as 'CASH' | 'ONLINE' | 'UPI' | 'CHEQUE' | 'NEFT')}
                  disabled={isSubmitting}
                  style={{ width: '100%', height: '38px', borderRadius: 'var(--radius-md)' }}
                >
                  <option value="CASH">Cash Payment</option>
                  <option value="ONLINE">Online (UPI / QR / Bank Transfer / Card)</option>
                  <option value="UPI">UPI Direct</option>
                  <option value="NEFT">NEFT / Bank Transfer</option>
                  <option value="CHEQUE">Cheque</option>
                </select>
              </div>
            )}

            {/* Reference ID (if online) */}
            {paymentCollected && isNonCashPayment && (
              <div>
                <label
                  htmlFor="svr-payment-ref"
                  style={{
                    display: 'block',
                    fontSize: '11px',
                    fontWeight: 600,
                    color: 'var(--text-secondary)',
                    marginBottom: '6px',
                  }}
                >
                  UPI / Transaction Reference ID
                </label>
                <Input
                  id="svr-payment-ref"
                  value={paymentReference}
                  onChange={(e) => setPaymentReference(e.target.value)}
                  placeholder="Enter UPI UTR / Transaction ID or Cheque No."
                  disabled={isSubmitting}
                  style={{ fontSize: '13px' }}
                />
              </div>
            )}

            {/* Company Bank Details & Dynamic UPI QR Code */}
            {((paymentCollected && isNonCashPayment) || (!paymentCollected && Number(paymentAmount) > 0)) && (
              <div
                style={{
                  gridColumn: '1 / -1',
                  backgroundColor: 'var(--bg-surface-subtle, #f8fafc)',
                  border: '1px solid var(--border-default, #cbd5e1)',
                  borderRadius: 'var(--radius-md)',
                  padding: '12px 14px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '16px',
                  marginTop: '4px',
                }}
              >
                <div style={{ flex: 1 }}>
                  <div
                    style={{
                      fontSize: '12px',
                      fontWeight: 700,
                      color: 'var(--text-primary, #0f172a)',
                      marginBottom: '4px',
                      display: 'flex',
                      alignItems: 'center',
                      gap: '6px',
                    }}
                  >
                    <CreditCard size={14} color="var(--color-info-text, #0284c7)" />
                    Company Payment Particulars (Online / UPI)
                  </div>
                  <div style={{ fontSize: '11px', color: 'var(--text-secondary, #475569)', lineHeight: 1.5 }}>
                    <div><strong>Payee:</strong> {COMPANY_BANK_DETAILS.accountHolderName}</div>
                    <div><strong>Bank:</strong> {COMPANY_BANK_DETAILS.bankName} (A/C: {COMPANY_BANK_DETAILS.accountNumber})</div>
                    <div><strong>IFSC:</strong> {COMPANY_BANK_DETAILS.ifscCode} | <strong>Branch:</strong> {COMPANY_BANK_DETAILS.branchName}</div>
                    <div><strong>UPI ID:</strong> <span style={{ color: 'var(--color-info-text, #0284c7)', fontWeight: 600 }}>{COMPANY_BANK_DETAILS.upiId}</span></div>
                  </div>
                  <div style={{ fontSize: '10px', color: 'var(--text-muted, #64748b)', marginTop: '4px', fontStyle: 'italic' }}>
                    Customer can scan the QR code to auto-populate the exact amount in GPay, PhonePe, or Paytm.
                  </div>
                </div>

                <UpiQrCode
                  amount={parseFloat(paymentAmount) || 0}
                  note={`Service Report - ${schedule?.scheduleNumber || 'Settlement'}`}
                  size={120}
                  showScanText={true}
                  showDetails={false}
                />
              </div>
            )}
          </div>
        </fieldset>

        {/* Section 6: Additional Details & Customer Feedback (Progressive Disclosure) */}
        <div style={{ marginTop: 'var(--space-2)' }}>
          <button
            type="button"
            className="svr-disclosure-toggle"
            aria-expanded={isAdditionalOpen}
            onClick={() => setIsAdditionalOpen((prev) => !prev)}
            style={{
              width: '100%',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '10px 14px',
              backgroundColor: 'var(--bg-canvas)',
              border: '1px solid var(--border-default)',
              borderRadius: isAdditionalOpen ? 'var(--radius-lg) var(--radius-lg) 0 0' : 'var(--radius-lg)',
              cursor: 'pointer',
              fontWeight: 600,
              fontSize: '12px',
              color: 'var(--text-primary)',
            }}
          >
            <span style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <User size={14} style={{ color: 'var(--color-brand)' }} />
              Additional Details & Customer Remarks (Optional)
              {(technicianRemarks || customerRepresentative || customerAcknowledgement) && (
                <span
                  style={{
                    fontSize: '10px',
                    fontWeight: 700,
                    backgroundColor: 'var(--color-brand-soft, #F6E9E1)',
                    color: 'var(--color-brand, #A8481C)',
                    border: '1px solid var(--border-moderate)',
                    padding: '1px 6px',
                    borderRadius: '9999px',
                  }}
                >
                  Recorded
                </span>
              )}
            </span>
            {isAdditionalOpen ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
          </button>

          {isAdditionalOpen && (
            <div
              className="svr-disclosure-content"
              style={{
                padding: 'var(--space-4)',
                border: '1px solid var(--border-default)',
                borderTop: 'none',
                borderRadius: '0 0 var(--radius-lg) var(--radius-lg)',
                backgroundColor: 'var(--bg-surface)',
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))',
                gap: 'var(--space-4)',
              }}
            >
              {mode === 'edit' && (
                <div style={{ gridColumn: '1 / -1' }}>
                  <label htmlFor="service-report-correction-reason" style={{ display: 'block', fontSize: '11px', fontWeight: 700, color: 'var(--text-secondary)', marginBottom: '4px' }}>
                    Correction reason <span style={{ color: 'var(--color-error-solid)' }}>*</span>
                  </label>
                  <Textarea
                    id="service-report-correction-reason"
                    value={correctionReason}
                    onChange={(e) => {
                      setCorrectionReason(e.target.value);
                      if (errorMessage) setErrorMessage(null);
                    }}
                    rows={2}
                    maxLength={500}
                    placeholder="Explain why this issued report needs correction..."
                    disabled={isSubmitting}
                    required
                  />
                </div>
              )}
              <div>
                <label style={{ display: 'block', fontSize: '11px', fontWeight: 600, color: 'var(--text-secondary)', marginBottom: '4px' }}>
                  General Technician Remarks
                </label>
                <Textarea
                  value={technicianRemarks}
                  onChange={(e) => setTechnicianRemarks(e.target.value)}
                  rows={3}
                  placeholder="Internal operational notes, special tools used, or recommendations..."
                  disabled={isSubmitting}
                  style={{ fontSize: '12px' }}
                />
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-3)' }}>
                <div>
                  <label style={{ display: 'block', fontSize: '11px', fontWeight: 600, color: 'var(--text-secondary)', marginBottom: '4px' }}>
                    Customer / Site Representative Name
                  </label>
                  <Input
                    value={customerRepresentative}
                    onChange={(e) => setCustomerRepresentative(e.target.value)}
                    placeholder="Full name of customer representative"
                    disabled={isSubmitting}
                    style={{ fontSize: '12px' }}
                  />
                </div>
                <div>
                  <label style={{ display: 'block', fontSize: '11px', fontWeight: 600, color: 'var(--text-secondary)', marginBottom: '4px' }}>
                    Customer Feedback / Acknowledgement
                  </label>
                  <Input
                    value={customerAcknowledgement}
                    onChange={(e) => setCustomerAcknowledgement(e.target.value)}
                    placeholder="e.g. Satisfied with service, cooling restored"
                    disabled={isSubmitting}
                    style={{ fontSize: '12px' }}
                  />
                </div>
              </div>

              {/* Photo Evidence Parity with Field Technician Portal */}
              <div style={{ gridColumn: '1 / -1', marginTop: '4px', padding: '12px', border: '1px solid var(--border-default)', borderRadius: '8px', backgroundColor: 'var(--bg-canvas)' }}>
                <div style={{ fontSize: '11px', fontWeight: 700, textTransform: 'uppercase', color: 'var(--text-secondary)', marginBottom: '8px' }}>
                  Visual Photo Evidence (Before &amp; After)
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: '12px' }}>
                  <div>
                    <label style={{ display: 'block', fontSize: '11px', fontWeight: 600, color: 'var(--text-secondary)', marginBottom: '4px' }}>
                      Before Service Photo (URL or Data)
                    </label>
                    <Input
                      value={beforePhotoUrl || ''}
                      onChange={(e) => setBeforePhotoUrl(e.target.value.trim() || null)}
                      placeholder="https://... or photo reference"
                      disabled={isSubmitting}
                      style={{ fontSize: '12px' }}
                    />
                    {beforePhotoUrl && (
                      <div style={{ marginTop: '6px' }}>
                        <img src={beforePhotoUrl} alt="Before Service" style={{ maxHeight: '70px', borderRadius: '4px', objectFit: 'cover' }} onError={(e) => (e.currentTarget.style.display = 'none')} />
                      </div>
                    )}
                  </div>
                  <div>
                    <label style={{ display: 'block', fontSize: '11px', fontWeight: 600, color: 'var(--text-secondary)', marginBottom: '4px' }}>
                      After Service Photo (URL or Data)
                    </label>
                    <Input
                      value={afterPhotoUrl || ''}
                      onChange={(e) => setAfterPhotoUrl(e.target.value.trim() || null)}
                      placeholder="https://... or photo reference"
                      disabled={isSubmitting}
                      style={{ fontSize: '12px' }}
                    />
                    {afterPhotoUrl && (
                      <div style={{ marginTop: '6px' }}>
                        <img src={afterPhotoUrl} alt="After Service" style={{ maxHeight: '70px', borderRadius: '4px', objectFit: 'cover' }} onError={(e) => (e.currentTarget.style.display = 'none')} />
                      </div>
                    )}
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>
      </form>
    </Modal>
  );
};
