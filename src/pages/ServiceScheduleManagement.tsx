import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  CalendarDays,
  Clock,
  UserCheck,
  AlertTriangle,
  Search,
  RefreshCw,
  Plus,
  ChevronLeft,
  ChevronRight,
  Eye,
  Calendar,
  CheckCircle2,
  ShieldAlert,
  XCircle,
  MapPin,
  FileText,
  Printer,
} from 'lucide-react';
import {
  ServiceSchedule,
  ServiceScheduleStatus,
  PlannedServiceType,
  TechnicianRecommendationItem,
  UnscheduledWorkItem,
  CreateServiceSchedulePayload,
  ServiceVisitReport,
} from '@/domain/types';
import { PM_SERVICE_TYPES, BREAKDOWN_REPAIR_TYPES, getPlannedServiceTypeLabel } from '@/domain/breakdownTypes';
import { scheduleApi } from '@/services/scheduleApi';
import { serviceReportApi } from '@/services/serviceReportApi';
import { ServiceVisitReportModal } from '@/components/serviceReports/ServiceVisitReportModal';
import { ServiceReportPrintView } from '@/components/serviceReports/ServiceReportPrintView';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Badge } from '@/components/ui/Badge';
import { Modal } from '@/components/ui/Modal';
import { Drawer } from '@/components/ui/Drawer';
import { Textarea } from '@/components/ui/Textarea';
import { StatusBadge } from '@/components/ui/StatusBadge';
import { EmptyState } from '@/components/feedback/EmptyState';
import { useToast } from '@/components/ui/useToast';
import { formatDate } from '@/utils/formatters';
import { addDaysIstIso, getIstTodayIso } from '@/utils/date';

interface ServiceScheduleManagementProps {
  onNavigate?: (module: string) => void;
}

type ActiveViewTab = 'today' | 'calendar' | 'list' | 'unscheduled';

function getErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === 'object' && err !== null && 'message' in err && typeof (err as { message: unknown }).message === 'string') {
    return (err as { message: string }).message;
  }
  return fallback;
}

export const ServiceScheduleManagement: React.FC<ServiceScheduleManagementProps> = ({
  onNavigate: _onNavigate,
}) => {
  const { showToast } = useToast();

  // Active View Tab
  const [activeTab, setActiveTab] = useState<ActiveViewTab>('today');

  // Operational Date for "Today" and "Calendar" views
  const [selectedDate, setSelectedDate] = useState<string>(() => {
    return getIstTodayIso();
  });

  // Data states
  const [schedules, setSchedules] = useState<ServiceSchedule[]>([]);
  const [_totalCount, setTotalCount] = useState<number>(0);
  const [page, setPage] = useState<number>(1);
  const pageSize = 15;
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [isRefreshing, setIsRefreshing] = useState<boolean>(false);

  // Unscheduled Work state
  const [unscheduledItems, setUnscheduledItems] = useState<UnscheduledWorkItem[]>([]);
  const [isLoadingUnscheduled, setIsLoadingUnscheduled] = useState<boolean>(false);
  const [unscheduledTypeFilter, setUnscheduledTypeFilter] = useState<'ALL' | 'PREVENTIVE' | 'SERVICE_REQUEST'>('ALL');

  // Filter states for List View
  const [searchTerm, setSearchTerm] = useState<string>(() => new URLSearchParams(window.location.search).get('search') || '');
  const [debouncedSearchTerm, setDebouncedSearchTerm] = useState<string>('');
  const [statusFilter, setStatusFilter] = useState<'ALL' | ServiceScheduleStatus>(() => (new URLSearchParams(window.location.search).get('status') as ServiceScheduleStatus) || 'ALL');
  const [scheduleTypeFilter, setScheduleTypeFilter] = useState<'ALL' | 'PREVENTIVE' | 'SERVICE_REQUEST'>('ALL');
  const [territoryFilter, setTerritoryFilter] = useState<string>('ALL');
  const [hideCancelledInDaily, setHideCancelledInDaily] = useState<boolean>(true);

  // Debounce search input by 300ms
  useEffect(() => {
    const handler = setTimeout(() => {
      setDebouncedSearchTerm(searchTerm);
      setPage(1);
    }, 300);
    return () => clearTimeout(handler);
  }, [searchTerm]);

  useEffect(() => {
    const url = new URL(window.location.href);
    if (searchTerm.trim()) url.searchParams.set('search', searchTerm.trim()); else url.searchParams.delete('search');
    if (statusFilter !== 'ALL') url.searchParams.set('status', statusFilter); else url.searchParams.delete('status');
    window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
  }, [searchTerm, statusFilter]);

  // Detail Drawer state
  const [selectedScheduleId, setSelectedScheduleId] = useState<string | null>(null);
  const [detailSchedule, setDetailSchedule] = useState<ServiceSchedule | null>(null);
  const [isLoadingDetail, setIsLoadingDetail] = useState<boolean>(false);

  // Service Visit Report state
  const [isReportModalOpen, setIsReportModalOpen] = useState<boolean>(false);
  const [scheduleForReport, setScheduleForReport] = useState<ServiceSchedule | null>(null);
  const [scheduleReportDetail, setScheduleReportDetail] = useState<ServiceVisitReport | null>(null);
  const [isLoadingReportDetail, setIsLoadingReportDetail] = useState<boolean>(false);
  const [isVerifyingReport, setIsVerifyingReport] = useState<boolean>(false);
  const [reportToPrint, setReportToPrint] = useState<ServiceVisitReport | null>(null);

  // Schedule & Assign Modal state
  const [isAssignModalOpen, setIsAssignModalOpen] = useState<boolean>(false);
  const [scheduleToAssign, setScheduleToAssign] = useState<ServiceSchedule | null>(null);
  const [recommendations, setRecommendations] = useState<TechnicianRecommendationItem[]>([]);
  const [isLoadingRecs, setIsLoadingRecs] = useState<boolean>(false);
  const [selectedTechId, setSelectedTechId] = useState<string>('');
  const [isOverride, setIsOverride] = useState<boolean>(false);
  const [overrideReason, setOverrideReason] = useState<string>('');
  const [assignSlotDate, setAssignSlotDate] = useState<string>('');
  const [assignSlotStart, setAssignSlotStart] = useState<string>('09:00');
  const [assignSlotEnd, setAssignSlotEnd] = useState<string>('11:00');
  const [isSubmittingAssignment, setIsSubmittingAssignment] = useState<boolean>(false);

  // Reschedule Modal state
  const [isRescheduleModalOpen, setIsRescheduleModalOpen] = useState<boolean>(false);
  const [rescheduleDate, setRescheduleDate] = useState<string>('');
  const [rescheduleStart, setRescheduleStart] = useState<string>('09:00');
  const [rescheduleEnd, setRescheduleEnd] = useState<string>('11:00');
  const [rescheduleReason, setRescheduleReason] = useState<string>('');
  const [rescheduleIsOverride, setRescheduleIsOverride] = useState<boolean>(false);
  const [rescheduleOverrideReason, setRescheduleOverrideReason] = useState<string>('');
  const [isSubmittingReschedule, setIsSubmittingReschedule] = useState<boolean>(false);

  // Cancel Modal state
  const [isCancelModalOpen, setIsCancelModalOpen] = useState<boolean>(false);
  const [cancelReason, setCancelReason] = useState<string>('');
  const [isSubmittingCancel, setIsSubmittingCancel] = useState<boolean>(false);

  // Create Schedule Modal (from scratch or from Unscheduled Item)
  const [isCreateModalOpen, setIsCreateModalOpen] = useState<boolean>(false);
  const [activeUnscheduledItem, setActiveUnscheduledItem] = useState<UnscheduledWorkItem | null>(null);
  const [createForm, setCreateForm] = useState<{
    scheduledDate: string;
    startTime: string;
    endTime: string;
    durationMinutes: number;
    plannedServiceType: PlannedServiceType | '';
    notes: string;
  }>({
    scheduledDate: getIstTodayIso(),
    startTime: '09:00',
    endTime: '11:00',
    durationMinutes: 120,
    plannedServiceType: '',
    notes: '',
  });
  const [isSubmittingCreate, setIsSubmittingCreate] = useState<boolean>(false);

  // -------------------------------------------------------------------------
  // Data Fetching
  // -------------------------------------------------------------------------

  const fetchSchedules = useCallback(async () => {
    try {
      setIsLoading(true);
      if (activeTab === 'today') {
        const res = await scheduleApi.getSchedules({
          date: selectedDate,
          pageSize: 100,
        });
        const list = res.schedules ?? [];
        setSchedules(list);
        setTotalCount(res.total ?? list.length);
      } else if (activeTab === 'calendar') {
        const res = await scheduleApi.getCalendar(selectedDate, selectedDate);
        const list = res.schedules ?? [];
        setSchedules(list);
        setTotalCount(list.length);
      } else if (activeTab === 'list') {
        const res = await scheduleApi.getSchedules({
          search: debouncedSearchTerm.trim() || undefined,
          status: statusFilter !== 'ALL' ? statusFilter : undefined,
          page,
          pageSize,
        });
        const list = res.schedules ?? [];
        setSchedules(list);
        setTotalCount(res.total ?? list.length);
      }
    } catch (err: unknown) {
      showToast({ type: 'error', title: 'Error Loading Schedules', message: getErrorMessage(err, 'Failed to load schedules') });
    } finally {
      setIsLoading(false);
      setIsRefreshing(false);
    }
  }, [activeTab, selectedDate, debouncedSearchTerm, statusFilter, page, showToast]);

  const fetchUnscheduledWork = useCallback(async () => {
    try {
      setIsLoadingUnscheduled(true);
      const res = await scheduleApi.getUnscheduledWork();
      const list = res.items ?? [];
      setUnscheduledItems(list);
    } catch (err: unknown) {
      showToast({ type: 'error', title: 'Queue Error', message: getErrorMessage(err, 'Failed to load unscheduled queue') });
    } finally {
      setIsLoadingUnscheduled(false);
    }
  }, [showToast]);

  useEffect(() => {
    fetchSchedules();
  }, [fetchSchedules]);

  // Loaded with the page too, not only on its own tab: "New Appointment" and the number on the tab need it.
  const isQueueTab = activeTab === 'unscheduled';
  useEffect(() => {
    fetchUnscheduledWork();
  }, [isQueueTab, fetchUnscheduledWork]);

  // Load schedule details when drawer opens
  const openDetailDrawer = useCallback(async (scheduleId: string) => {
    setSelectedScheduleId(scheduleId);
    setDetailSchedule(null);
    setScheduleReportDetail(null);
    try {
      setIsLoadingDetail(true);
      const res = await scheduleApi.getScheduleById(scheduleId);
      setDetailSchedule(res.schedule ?? null);
    } catch (err: unknown) {
      showToast({ type: 'error', title: 'Error', message: getErrorMessage(err, 'Failed to load schedule details') });
    } finally {
      setIsLoadingDetail(false);
    }

    // Check for linked service visit report asynchronously
    try {
      setIsLoadingReportDetail(true);
      const repRes = await serviceReportApi.getReportByScheduleId(scheduleId);
      setScheduleReportDetail(repRes?.report || null);
    } catch {
      setScheduleReportDetail(null);
    } finally {
      setIsLoadingReportDetail(false);
    }
  }, [showToast]);

  const handleVerifyScheduleReport = useCallback(async (reportId: string) => {
    try {
      setIsVerifyingReport(true);
      const res = await serviceReportApi.verifyReport(reportId);
      setScheduleReportDetail(res.report);
      showToast({
        type: 'success',
        title: 'Report Verified',
        message: `Service report #${res.report.reportNumber} has been verified.`,
      });
      void fetchSchedules();
    } catch (err: unknown) {
      showToast({
        type: 'error',
        title: 'Verification Failed',
        message: getErrorMessage(err, 'Failed to verify service visit report.'),
      });
    } finally {
      setIsVerifyingReport(false);
    }
  }, [fetchSchedules, showToast]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('workspace') === 'service-schedule' && params.get('recordType') === 'schedule' && params.get('recordId')) {
      setActiveTab('list');
      void openDetailDrawer(params.get('recordId') as string);
    }
  }, [openDetailDrawer]);

  useEffect(() => {
    const url = new URL(window.location.href);
    if (selectedScheduleId) {
      url.searchParams.set('recordId', selectedScheduleId);
      url.searchParams.set('recordType', 'schedule');
    } else if (url.searchParams.get('recordType') === 'schedule') {
      url.searchParams.delete('recordId'); url.searchParams.delete('recordType');
    }
    window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
  }, [selectedScheduleId]);

  // -------------------------------------------------------------------------
  // Recommendation & Assignment Logic
  // -------------------------------------------------------------------------

  const openAssignModal = async (schedule: ServiceSchedule) => {
    setScheduleToAssign(schedule);
    setSelectedTechId(schedule.technicianId || '');
    setIsOverride(false);
    setOverrideReason('');
    setAssignSlotDate(schedule.scheduledDate);
    setAssignSlotStart(schedule.startTime || '09:00');
    setAssignSlotEnd(schedule.endTime || '11:00');
    setIsAssignModalOpen(true);

    try {
      setIsLoadingRecs(true);
      const res = await scheduleApi.getEligibleTechnicians(
        schedule.id,
        schedule.scheduledDate,
        schedule.startTime || '09:00',
        schedule.endTime || '11:00'
      );
      setRecommendations(res.recommendations ?? []);
    } catch (err: unknown) {
      showToast({ type: 'error', title: 'Recommendations Error', message: getErrorMessage(err, 'Failed to load technician recommendations') });
    } finally {
      setIsLoadingRecs(false);
    }
  };

  const handleRefreshRecommendations = async () => {
    if (!scheduleToAssign) return;
    try {
      setIsLoadingRecs(true);
      const res = await scheduleApi.getEligibleTechnicians(
        scheduleToAssign.id,
        assignSlotDate,
        assignSlotStart,
        assignSlotEnd
      );
      setRecommendations(res.recommendations ?? []);
    } catch (err: unknown) {
      showToast({ type: 'error', title: 'Refresh Error', message: getErrorMessage(err, 'Failed to refresh recommendations') });
    } finally {
      setIsLoadingRecs(false);
    }
  };

  const handleConfirmAssignment = async () => {
    if (!scheduleToAssign || !selectedTechId) {
      showToast({ type: 'error', title: 'Validation Error', message: 'Please select a technician to assign' });
      return;
    }

    const chosen = recommendations.find((r) => r.technicianId === selectedTechId);
    if (chosen && (!chosen.isAvailable || chosen.warnings.length > 0) && !isOverride) {
      showToast({ type: 'warning', title: 'Override Required', message: 'Technician has warnings or is outside availability. Please check Supervisor Override with reason.' });
      return;
    }

    if (isOverride && (!overrideReason || overrideReason.trim().length < 3)) {
      showToast({ type: 'error', title: 'Validation Error', message: 'A valid override reason (at least 3 characters) is required to override constraints' });
      return;
    }

    try {
      setIsSubmittingAssignment(true);
      const isReassignment = Boolean(scheduleToAssign.technicianId);
      // The date and times can be changed in this window too. Assigning alone keeps the old slot, so a new
      // slot is saved with it (the server checks the technician is free then).
      const newSlot = { scheduledDate: assignSlotDate, startTime: assignSlotStart.slice(0, 5), endTime: assignSlotEnd.slice(0, 5) };
      const slotChanged =
        newSlot.scheduledDate !== scheduleToAssign.scheduledDate ||
        newSlot.startTime !== (scheduleToAssign.startTime || '09:00').slice(0, 5) ||
        newSlot.endTime !== (scheduleToAssign.endTime || '11:00').slice(0, 5);
      if (isReassignment && slotChanged) {
        await scheduleApi.reschedule(scheduleToAssign.id, {
          ...newSlot,
          technicianId: selectedTechId,
          isOverride,
          overrideReason: isOverride ? overrideReason.trim() : undefined,
        });
        showToast({
          type: 'success',
          title: 'Visit Moved and Assigned',
          message: `${scheduleToAssign.scheduleNumber} is now on ${formatDate(newSlot.scheduledDate)}, ${newSlot.startTime} – ${newSlot.endTime}`,
        });
      } else if (isReassignment) {
        await scheduleApi.reassignTechnician(scheduleToAssign.id, {
          technicianId: selectedTechId,
          scheduledStartTime: assignSlotStart,
          scheduledEndTime: assignSlotEnd,
          isOverride,
          overrideReason: isOverride ? overrideReason.trim() : undefined,
        });

        showToast({
          type: 'success',
          title: 'Technician Reassigned',
          message: `Technician reassigned successfully for ${scheduleToAssign.scheduleNumber}`,
        });
      } else {
        if (slotChanged) await scheduleApi.updateSchedule(scheduleToAssign.id, newSlot);
        await scheduleApi.assignTechnician(scheduleToAssign.id, {
          technicianId: selectedTechId,
          scheduledStartTime: assignSlotStart,
          scheduledEndTime: assignSlotEnd,
          isOverride,
          overrideReason: isOverride ? overrideReason.trim() : undefined,
        });

        showToast({
          type: 'success',
          title: 'Technician Assigned',
          message: `Technician assigned successfully to ${scheduleToAssign.scheduleNumber}`,
        });
      }

      setIsAssignModalOpen(false);
      fetchSchedules();
      fetchUnscheduledWork();
      if (selectedScheduleId === scheduleToAssign.id) {
        openDetailDrawer(scheduleToAssign.id);
      }
    } catch (err: unknown) {
      showToast({ type: 'error', title: 'Assignment Failed', message: getErrorMessage(err, 'Assignment failed. Check for schedule conflicts.') });
    } finally {
      setIsSubmittingAssignment(false);
    }
  };

  // -------------------------------------------------------------------------
  // Reschedule & Cancel Handlers
  // -------------------------------------------------------------------------

  const openRescheduleModal = (schedule: ServiceSchedule) => {
    if (schedule.status === 'COMPLETED') {
      showToast({
        type: 'warning',
        title: 'Cannot Reschedule',
        message: 'Completed service visits cannot be rescheduled. Please schedule a follow-up revisit instead.',
      });
      return;
    }
    if (schedule.status === 'CANCELLED') {
      showToast({
        type: 'warning',
        title: 'Cannot Reschedule',
        message: 'Cancelled appointments cannot be rescheduled.',
      });
      return;
    }
    setScheduleToAssign(schedule);
    setRescheduleDate(schedule.scheduledDate);
    setRescheduleStart(schedule.startTime || '09:00');
    setRescheduleEnd(schedule.endTime || '11:00');
    setRescheduleReason('');
    setRescheduleIsOverride(false);
    setRescheduleOverrideReason('');
    setIsRescheduleModalOpen(true);
  };

  const handleConfirmReschedule = async () => {
    if (!scheduleToAssign || !rescheduleDate) {
      showToast({ type: 'error', title: 'Validation Error', message: 'Please select a new scheduled date' });
      return;
    }

    if (rescheduleIsOverride && (!rescheduleOverrideReason || rescheduleOverrideReason.trim().length < 3)) {
      showToast({
        type: 'error',
        title: 'Validation Error',
        message: 'A valid supervisor override reason (at least 3 characters) is required when override is enabled',
      });
      return;
    }

    try {
      setIsSubmittingReschedule(true);
      await scheduleApi.reschedule(scheduleToAssign.id, {
        scheduledDate: rescheduleDate,
        startTime: rescheduleStart,
        endTime: rescheduleEnd,
        reason: rescheduleReason.trim() || undefined,
        isOverride: rescheduleIsOverride,
        overrideReason: rescheduleIsOverride ? rescheduleOverrideReason.trim() : undefined,
      });

      showToast({
        type: 'success',
        title: 'Rescheduled',
        message: `Schedule ${scheduleToAssign.scheduleNumber} rescheduled to ${formatDate(rescheduleDate)}`,
      });
      setIsRescheduleModalOpen(false);
      fetchSchedules();
      if (selectedScheduleId === scheduleToAssign.id) {
        openDetailDrawer(scheduleToAssign.id);
      }
    } catch (err: unknown) {
      const msg = getErrorMessage(err, 'Rescheduling failed. Check technician conflicts.');
      showToast({
        type: 'error',
        title: 'Rescheduling Failed',
        message: msg.includes('conflict') || msg.includes('Conflict') || msg.includes('prohibited')
          ? `${msg} You can enable 'Supervisor Override' with reason to proceed.`
          : msg,
      });
    } finally {
      setIsSubmittingReschedule(false);
    }
  };

  const openCancelModal = (schedule: ServiceSchedule) => {
    setScheduleToAssign(schedule);
    setCancelReason('');
    setIsCancelModalOpen(true);
  };

  const handleConfirmCancel = async () => {
    if (!scheduleToAssign || !cancelReason || cancelReason.trim().length < 3) {
      showToast({ type: 'error', title: 'Validation Error', message: 'Cancellation reason is required (at least 3 characters)' });
      return;
    }

    try {
      setIsSubmittingCancel(true);
      await scheduleApi.cancelSchedule(scheduleToAssign.id, {
        reason: cancelReason.trim(),
      });

      showToast({ type: 'success', title: 'Schedule Cancelled', message: `Schedule ${scheduleToAssign.scheduleNumber} has been cancelled` });
      setIsCancelModalOpen(false);
      fetchSchedules();
      fetchUnscheduledWork();
      if (selectedScheduleId === scheduleToAssign.id) {
        openDetailDrawer(scheduleToAssign.id);
      }
    } catch (err: unknown) {
      showToast({ type: 'error', title: 'Cancellation Failed', message: getErrorMessage(err, 'Failed to cancel schedule') });
    } finally {
      setIsSubmittingCancel(false);
    }
  };

  // -------------------------------------------------------------------------
  // Create Schedule for Unscheduled Item
  // -------------------------------------------------------------------------

  const openCreateForUnscheduled = (item: UnscheduledWorkItem) => {
    setActiveUnscheduledItem(item);
    setCreateForm({
      scheduledDate: item.dueDate || getIstTodayIso(),
      startTime: '09:00',
      endTime: '11:00',
      durationMinutes: item.suggestedDurationMinutes || 120,
      plannedServiceType: item.plannedServiceType || (item.type === 'PM_OBLIGATION' ? 'DRY_SERVICE' : 'DIAGNOSTIC_INSPECTION'),
      notes: item.description ? `Source: ${item.identifier} — ${item.description}` : '',
    });
    setIsCreateModalOpen(true);
  };

  const handleConfirmCreate = async () => {
    if (!createForm.scheduledDate) {
      showToast({ type: 'error', title: 'Validation Error', message: 'Scheduled date is required' });
      return;
    }

    if (!activeUnscheduledItem) {
      showToast({
        type: 'error',
        title: 'Work Item Required',
        message: 'Please select an unscheduled service request or AMC PM obligation to book an appointment.',
      });
      return;
    }

    try {
      setIsSubmittingCreate(true);
      const payload: CreateServiceSchedulePayload = {
        scheduledDate: createForm.scheduledDate,
        startTime: createForm.startTime || '09:00',
        endTime: createForm.endTime || '11:00',
        durationMinutes: createForm.durationMinutes || 120,
        plannedServiceType: (createForm.plannedServiceType as PlannedServiceType) || undefined,
        notes: createForm.notes.trim() || undefined,
      };

      if (activeUnscheduledItem.type === 'SERVICE_REQUEST') {
        payload.serviceRequestId = activeUnscheduledItem.id;
      } else if (activeUnscheduledItem.type === 'PM_OBLIGATION') {
        payload.pmObligationId = activeUnscheduledItem.id;
        payload.amcId = activeUnscheduledItem.amcId || undefined;
        payload.assetId = activeUnscheduledItem.assetId || undefined;
        payload.visitNumber = activeUnscheduledItem.visitNumber ?? undefined;
      }

      if (activeUnscheduledItem.customerId) {
        payload.customerId = activeUnscheduledItem.customerId;
      }
      if (activeUnscheduledItem.siteId) {
        payload.siteId = activeUnscheduledItem.siteId;
      }

      const res = await scheduleApi.createSchedule(payload);
      showToast({ type: 'success', title: 'Schedule Created', message: `Schedule ${res.schedule.scheduleNumber} created successfully!` });
      setIsCreateModalOpen(false);
      setActiveUnscheduledItem(null);
      fetchSchedules();
      fetchUnscheduledWork();

      // Open assign modal right away for newly created schedule
      openAssignModal(res.schedule);
    } catch (err: unknown) {
      showToast({ type: 'error', title: 'Creation Failed', message: getErrorMessage(err, 'Failed to create schedule') });
    } finally {
      setIsSubmittingCreate(false);
    }
  };

  // -------------------------------------------------------------------------
  // KPI Metrics Calculation
  // -------------------------------------------------------------------------

  const metrics = useMemo(() => {
    const list = Array.isArray(schedules) ? schedules : [];
    const queue = Array.isArray(unscheduledItems) ? unscheduledItems : [];
    const todayStr = getIstTodayIso();
    const todayJobs = list.filter((s) => s.scheduledDate === todayStr && s.status !== 'CANCELLED');
    const assignedJobs = list.filter((s) => Boolean(s.technicianId) && s.status !== 'CANCELLED');
    const unassignedJobs = list.filter((s) => !s.technicianId && s.status !== 'CANCELLED');

    return {
      todayCount: todayJobs.length,
      unscheduledCount: queue.length,
      assignedCount: assignedJobs.length,
      unassignedCount: unassignedJobs.length,
    };
  }, [schedules, unscheduledItems]);

  const visibleSchedules = useMemo(() => {
    let list = schedules;
    if ((activeTab === 'today' || activeTab === 'calendar') && hideCancelledInDaily) {
      list = list.filter((s) => s.status !== 'CANCELLED');
    }
    if (territoryFilter !== 'ALL') {
      const target = territoryFilter.toLowerCase();
      list = list.filter((s) => {
        const hay = `${s.siteAddress || ''} ${s.siteName || ''} ${s.customerCity || ''}`.toLowerCase();
        return hay.includes(target);
      });
    }
    return list;
  }, [schedules, activeTab, hideCancelledInDaily, territoryFilter]);

  // Date stepper
  const handleDateShift = (days: number) => {
    setSelectedDate(addDaysIstIso(selectedDate, days));
  };

  return (
    <div className="module-container" style={{ padding: 'var(--space-6)', maxWidth: '1440px', margin: '0 auto' }}>
      {/* 1. Header & Title */}
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'flex-start',
          marginBottom: 'var(--space-6)',
          flexWrap: 'wrap',
          gap: 'var(--space-4)',
        }}
      >
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-2)' }}>
            <CalendarDays style={{ width: '28px', height: '28px', color: 'var(--color-brand)' }} />
            <h1 style={{ fontSize: 'var(--text-2xl)', fontWeight: 700, margin: 0, color: 'var(--text-main)' }}>
              Service Scheduling & Assignments
            </h1>
          </div>
          <p style={{ margin: 'var(--space-1) 0 0 0', color: 'var(--text-muted)', fontSize: 'var(--text-sm)' }}>
            Operational dispatch: appointment booking, skill/area matching, and conflict-free technician assignment.
          </p>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-3)' }}>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => {
              setIsRefreshing(true);
              fetchSchedules();
              fetchUnscheduledWork();
            }}
            disabled={isRefreshing}
          >
            <RefreshCw className={isRefreshing ? 'animate-spin' : ''} style={{ width: '16px', height: '16px' }} />
            Refresh
          </Button>

          <Button
            variant="primary"
            size="sm"
            onClick={() => {
              if (unscheduledItems.length > 0) {
                const first = unscheduledItems[0];
                setActiveUnscheduledItem(first);
                setCreateForm({
                  scheduledDate: first.dueDate || selectedDate,
                  startTime: '09:00',
                  endTime: '11:00',
                  durationMinutes: first.suggestedDurationMinutes || 120,
                  plannedServiceType: (first.plannedServiceType || (first.type === 'PM_OBLIGATION' ? 'DRY_SERVICE' : 'DIAGNOSTIC_INSPECTION')) as '' | PlannedServiceType,
                  notes: first.description ? `Source: ${first.identifier} — ${first.description}` : '',
                });
              } else {
                setActiveUnscheduledItem(null);
                setCreateForm({
                  scheduledDate: selectedDate,
                  startTime: '09:00',
                  endTime: '11:00',
                  durationMinutes: 120,
                  plannedServiceType: '' as '' | PlannedServiceType,
                  notes: '',
                });
              }
              setIsCreateModalOpen(true);
            }}
          >
            <Plus style={{ width: '16px', height: '16px' }} />
            New Appointment
          </Button>
        </div>
      </div>

      {/* 2. KPI Metrics Bar */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
          gap: 'var(--space-4)',
          marginBottom: 'var(--space-6)',
        }}
      >
        <div className="card" style={{ padding: 'var(--space-4)', display: 'flex', alignItems: 'center', gap: 'var(--space-3)' }}>
          <div style={{ padding: 'var(--space-3)', borderRadius: 'var(--radius-md)', backgroundColor: 'var(--color-brand-50)', color: 'var(--color-brand)' }}>
            <Calendar style={{ width: '24px', height: '24px' }} />
          </div>
          <div>
            <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)', fontWeight: 600 }}>TODAY'S VISITS</div>
            <div style={{ fontSize: 'var(--text-xl)', fontWeight: 700, color: 'var(--text-main)' }}>{metrics.todayCount}</div>
          </div>
        </div>

        <div
          className="card"
          style={{
            padding: 'var(--space-4)',
            display: 'flex',
            alignItems: 'center',
            gap: 'var(--space-3)',
            cursor: 'pointer',
            border: activeTab === 'unscheduled' ? '2px solid var(--color-brand)' : undefined,
          }}
          onClick={() => setActiveTab('unscheduled')}
        >
          <div style={{ padding: 'var(--space-3)', borderRadius: 'var(--radius-md)', backgroundColor: 'var(--color-warning-50)', color: 'var(--color-warning-solid)' }}>
            <AlertTriangle style={{ width: '24px', height: '24px' }} />
          </div>
          <div>
            <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)', fontWeight: 600 }}>UNSCHEDULED QUEUE</div>
            <div style={{ fontSize: 'var(--text-xl)', fontWeight: 700, color: 'var(--color-warning-solid)' }}>
              {metrics.unscheduledCount}
            </div>
          </div>
        </div>

        <div className="card" style={{ padding: 'var(--space-4)', display: 'flex', alignItems: 'center', gap: 'var(--space-3)' }}>
          <div style={{ padding: 'var(--space-3)', borderRadius: 'var(--radius-md)', backgroundColor: 'var(--color-success-50)', color: 'var(--color-success-solid)' }}>
            <UserCheck style={{ width: '24px', height: '24px' }} />
          </div>
          <div>
            <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)', fontWeight: 600 }}>ASSIGNED VISITS</div>
            <div style={{ fontSize: 'var(--text-xl)', fontWeight: 700, color: 'var(--text-main)' }}>{metrics.assignedCount}</div>
          </div>
        </div>

        <div className="card" style={{ padding: 'var(--space-4)', display: 'flex', alignItems: 'center', gap: 'var(--space-3)' }}>
          <div style={{ padding: 'var(--space-3)', borderRadius: 'var(--radius-md)', backgroundColor: 'var(--color-neutral-100)', color: 'var(--text-muted)' }}>
            <Clock style={{ width: '24px', height: '24px' }} />
          </div>
          <div>
            <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)', fontWeight: 600 }}>UNASSIGNED SLOTS</div>
            <div style={{ fontSize: 'var(--text-xl)', fontWeight: 700, color: 'var(--text-main)' }}>{metrics.unassignedCount}</div>
          </div>
        </div>
      </div>

      {/* 3. Navigation View Switcher */}
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          borderBottom: '1px solid var(--border-neutral)',
          paddingBottom: 'var(--space-3)',
          marginBottom: 'var(--space-6)',
          flexWrap: 'wrap',
          gap: 'var(--space-3)',
        }}
      >
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 'var(--space-2)' }}>
          <button
            className={`tab-btn ${activeTab === 'today' ? 'active font-bold text-brand' : 'text-muted'}`}
            style={{
              padding: 'var(--space-2) var(--space-4)',
              borderRadius: 'var(--radius-md)',
              border: 'none',
              background: activeTab === 'today' ? 'var(--color-brand-50)' : 'transparent',
              color: activeTab === 'today' ? 'var(--color-brand)' : 'var(--text-muted)',
              fontWeight: 600,
              cursor: 'pointer',
            }}
            onClick={() => setActiveTab('today')}
          >
            Today's Operations
          </button>

          <button
            className={`tab-btn ${activeTab === 'calendar' ? 'active font-bold text-brand' : 'text-muted'}`}
            style={{
              padding: 'var(--space-2) var(--space-4)',
              borderRadius: 'var(--radius-md)',
              border: 'none',
              background: activeTab === 'calendar' ? 'var(--color-brand-50)' : 'transparent',
              color: activeTab === 'calendar' ? 'var(--color-brand)' : 'var(--text-muted)',
              fontWeight: 600,
              cursor: 'pointer',
            }}
            onClick={() => setActiveTab('calendar')}
          >
            Day Calendar
          </button>

          <button
            className={`tab-btn ${activeTab === 'list' ? 'active font-bold text-brand' : 'text-muted'}`}
            style={{
              padding: 'var(--space-2) var(--space-4)',
              borderRadius: 'var(--radius-md)',
              border: 'none',
              background: activeTab === 'list' ? 'var(--color-brand-50)' : 'transparent',
              color: activeTab === 'list' ? 'var(--color-brand)' : 'var(--text-muted)',
              fontWeight: 600,
              cursor: 'pointer',
            }}
            onClick={() => setActiveTab('list')}
          >
            All Schedules
          </button>

          <button
            className={`tab-btn ${activeTab === 'unscheduled' ? 'active font-bold text-brand' : 'text-muted'}`}
            style={{
              padding: 'var(--space-2) var(--space-4)',
              borderRadius: 'var(--radius-md)',
              border: 'none',
              background: activeTab === 'unscheduled' ? 'var(--color-warning-50)' : 'transparent',
              color: activeTab === 'unscheduled' ? 'var(--color-warning-solid)' : 'var(--text-muted)',
              fontWeight: 600,
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              gap: 'var(--space-2)',
            }}
            onClick={() => setActiveTab('unscheduled')}
          >
            Unscheduled Work
            {unscheduledItems.length > 0 && (
              <span
                style={{
                  backgroundColor: 'var(--color-warning-solid)',
                  color: '#fff',
                  borderRadius: '10px',
                  padding: '2px 8px',
                  fontSize: '11px',
                }}
              >
                {unscheduledItems.length}
              </span>
            )}
          </button>
        </div>

        {/* Date Selector for Today / Calendar views */}
        {(activeTab === 'today' || activeTab === 'calendar') && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-2)' }}>
            <Button variant="secondary" size="sm" onClick={() => handleDateShift(-1)}>
              <ChevronLeft style={{ width: '16px', height: '16px' }} />
            </Button>
            <Input
              type="date"
              value={selectedDate}
              onChange={(e) => setSelectedDate(e.target.value)}
              style={{ width: '160px', padding: 'var(--space-1) var(--space-2)', fontSize: 'var(--text-sm)' }}
            />
            <Button variant="secondary" size="sm" onClick={() => handleDateShift(1)}>
              <ChevronRight style={{ width: '16px', height: '16px' }} />
            </Button>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => setSelectedDate(getIstTodayIso())}
            >
              Today
            </Button>
          </div>
        )}
      </div>

      {/* 4. Tab View Content */}

      {/* VIEW A & B: TODAY / CALENDAR (Daily Operations View) */}
      {(activeTab === 'today' || activeTab === 'calendar') && (
        <div>
          <div style={{ marginBottom: 'var(--space-4)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 'var(--space-2)' }}>
            <h2 style={{ fontSize: 'var(--text-lg)', fontWeight: 600, margin: 0, color: 'var(--text-main)' }}>
              {activeTab === 'today' ? `Operations on ${formatDate(selectedDate)}` : `Day Slots for ${formatDate(selectedDate)}`}
            </h2>
            <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-3)', flexWrap: 'wrap' }}>
              <select
                value={territoryFilter}
                onChange={(e) => setTerritoryFilter(e.target.value)}
                aria-label="Filter by Territory Cluster"
                style={{
                  padding: '4px 10px',
                  borderRadius: 'var(--radius-md)',
                  border: '1px solid var(--border-subtle)',
                  backgroundColor: 'var(--bg-surface)',
                  color: 'var(--text-primary)',
                  fontSize: 'var(--text-xs)',
                  fontWeight: 600,
                }}
              >
                <option value="ALL">All Territory Clusters</option>
                <option value="Chembur">Chembur</option>
                <option value="Worli">Worli</option>
                <option value="Dahisar">Dahisar</option>
                <option value="Vashi">Vashi</option>
                <option value="Panvel">Panvel</option>
                <option value="Belapur">Belapur</option>
                <option value="Nerul">Nerul</option>
                <option value="Airoli">Airoli</option>
                <option value="Thane">Thane</option>
                <option value="Navi Mumbai">Navi Mumbai</option>
                <option value="Mumbai">All Mumbai</option>
              </select>

              <label style={{ fontSize: 'var(--text-xs)', display: 'flex', alignItems: 'center', gap: '6px', color: 'var(--text-muted)', cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={hideCancelledInDaily}
                  onChange={(e) => setHideCancelledInDaily(e.target.checked)}
                />
                Hide Cancelled
              </label>
              <span style={{ fontSize: 'var(--text-sm)', color: 'var(--text-muted)' }}>
                {visibleSchedules.length} {visibleSchedules.length === 1 ? 'service scheduled' : 'services scheduled'}
              </span>
            </div>
          </div>

          {isLoading ? (
            <div style={{ padding: 'var(--space-12)', textAlign: 'center', color: 'var(--text-muted)' }}>
              <span className="animate-spin" style={{ display: 'inline-block', width: '28px', height: '28px', border: '3px solid var(--color-brand)', borderRightColor: 'transparent', borderRadius: '50%', marginBottom: 'var(--space-2)' }} />
              <div>Loading schedule appointments...</div>
            </div>
          ) : visibleSchedules.length === 0 ? (
            <div className="card" style={{ padding: 'var(--space-10)', textAlign: 'center' }}>
              <EmptyState
                icon={<CalendarDays style={{ width: '40px', height: '40px' }} />}
                title="No Services Scheduled For This Date"
                description={`There are currently no active appointments for ${formatDate(selectedDate)}.`}
                actionLabel="Schedule from Queue"
                onAction={() => setActiveTab('unscheduled')}
              />
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-3)' }}>
              {visibleSchedules.map((schedule) => {
                const isCancelled = schedule.status === 'CANCELLED';
                const isCompleted = schedule.status === 'COMPLETED';

                return (
                  <div
                    key={schedule.id}
                    className="card"
                    style={{
                      padding: 'var(--space-4)',
                      display: 'grid',
                      gridTemplateColumns: '140px 1.5fr 1.5fr 1fr 180px',
                      alignItems: 'center',
                      gap: 'var(--space-4)',
                      borderLeft: isCancelled
                        ? '4px solid var(--border-default, #94a3b8)'
                        : schedule.technicianId
                        ? '4px solid var(--color-success-solid)'
                        : '4px solid var(--color-warning-solid)',
                      opacity: isCancelled ? 0.65 : 1,
                      backgroundColor: isCancelled ? 'var(--bg-muted, #f8fafc)' : undefined,
                    }}
                  >
                    {/* Slot Time */}
                    <div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-1)', fontWeight: 700, color: 'var(--text-main)', fontSize: 'var(--text-base)' }}>
                        <Clock style={{ width: '16px', height: '16px', color: 'var(--color-brand)' }} />
                        {schedule.startTime} – {schedule.endTime}
                      </div>
                      <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)', marginTop: '2px' }}>
                        {schedule.durationMinutes} mins
                      </div>
                    </div>

                    {/* Customer & Physical Site */}
                    <div>
                      <div style={{ fontWeight: 600, color: 'var(--text-main)', fontSize: 'var(--text-sm)' }}>
                        {schedule.customerName || 'Customer'}
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '4px', fontSize: 'var(--text-xs)', color: 'var(--text-muted)', marginTop: '2px' }}>
                        <MapPin style={{ width: '12px', height: '12px' }} />
                        {schedule.siteName} • {schedule.siteAddress || 'Site Address'}
                      </div>
                    </div>

                    {/* Asset & Source */}
                    <div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                        <span style={{ fontWeight: 700, fontFamily: 'monospace', color: 'var(--color-brand)' }}>
                          {schedule.assetTag || 'Site-level Service'}
                        </span>
                        {schedule.brand && (
                          <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
                            {schedule.brand} {schedule.modelNumber}
                          </span>
                        )}
                      </div>
                      <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)', marginTop: '2px' }}>
                        {schedule.serviceRequestNumber ? (
                          <span>Ticket: <strong>{schedule.serviceRequestNumber}</strong> ({schedule.serviceRequestType || 'General'})</span>
                        ) : schedule.isWarranty ? (
                          <span>Free warranty visit #{schedule.visitNumber || 1}</span>
                        ) : schedule.amcContractNumber ? (
                          <span>AMC: <strong>{schedule.amcContractNumber}</strong> (Visit #{schedule.visitNumber || 1})</span>
                        ) : (
                          <span>Ref: {schedule.scheduleNumber}</span>
                        )}
                      </div>
                    </div>

                    {/* Assigned Technician & Status */}
                    <div>
                      <div style={{ marginBottom: 'var(--space-1)', display: 'flex', gap: 'var(--space-1)', alignItems: 'center', flexWrap: 'wrap' }}>
                        <StatusBadge status={schedule.status} />
                        {schedule.plannedServiceType && (
                          <Badge variant={['JET_SERVICE', 'JACKET_SERVICE'].includes(schedule.plannedServiceType) ? 'info' : ['GAS_RECHARGE', 'PUMPDOWN_SERVICE', 'COMPRESSOR_REPAIR'].includes(schedule.plannedServiceType) ? 'warning' : 'neutral'}>
                            {getPlannedServiceTypeLabel(schedule.plannedServiceType)}
                          </Badge>
                        )}
                      </div>
                      {schedule.technicianName ? (
                        <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-main)', fontWeight: 600 }}>
                          Tech: {schedule.technicianName} ({schedule.technicianCode})
                        </div>
                      ) : (
                        <div style={{ fontSize: 'var(--text-xs)', color: 'var(--color-warning-solid)', fontWeight: 600 }}>
                          {isCancelled ? '—' : '⚠ Unassigned'}
                        </div>
                      )}
                    </div>

                    {/* Operational Actions */}
                    <div style={{ display: 'flex', gap: 'var(--space-2)', justifyContent: 'flex-end', flexWrap: 'wrap' }}>
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => openDetailDrawer(schedule.id)}
                        title="View Details"
                      >
                        <Eye style={{ width: '14px', height: '14px' }} />
                        Details
                      </Button>

                      {!isCancelled && !isCompleted && (
                        <Button
                          variant={schedule.technicianId ? 'secondary' : 'primary'}
                          size="sm"
                          onClick={() => openAssignModal(schedule)}
                          title={schedule.technicianId ? 'Reassign' : 'Assign Technician'}
                        >
                          <UserCheck style={{ width: '14px', height: '14px' }} />
                          {schedule.technicianId ? 'Reassign' : 'Assign'}
                        </Button>
                      )}

                      {!isCancelled && !isCompleted && (
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() => openRescheduleModal(schedule)}
                          title="Reschedule Appointment"
                        >
                          <Calendar style={{ width: '14px', height: '14px' }} />
                          Reschedule
                        </Button>
                      )}

                      {!isCancelled && (schedule.technicianId || schedule.status === 'ASSIGNED' || schedule.status === 'IN_PROGRESS' || schedule.status === 'COMPLETED') && (
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() => {
                            setScheduleForReport(schedule);
                            setIsReportModalOpen(true);
                          }}
                          title="Create / Record Visit Report"
                        >
                          <FileText style={{ width: '14px', height: '14px' }} />
                          Report
                        </Button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* VIEW C: ALL SCHEDULES (Filterable List) */}
      {activeTab === 'list' && (
        <div>
          {/* Search & Status Filters */}
          <div
            className="card"
            style={{
              padding: 'var(--space-4)',
              display: 'flex',
              gap: 'var(--space-4)',
              alignItems: 'center',
              marginBottom: 'var(--space-4)',
              flexWrap: 'wrap',
            }}
          >
            <div style={{ flex: 1, minWidth: '240px' }}>
              <Input
                placeholder="Search schedule number, customer, site, asset tag..."
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
              />
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-2)' }}>
              <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)', fontWeight: 600 }}>WORK TYPE:</span>
              <select
                className="select"
                value={scheduleTypeFilter}
                onChange={(e) => setScheduleTypeFilter(e.target.value as 'ALL' | 'PREVENTIVE' | 'SERVICE_REQUEST')}
                style={{ padding: 'var(--space-2)', borderRadius: 'var(--radius-md)', border: '1px solid var(--border-neutral)' }}
              >
                <option value="ALL">All Work Types</option>
                <option value="PREVENTIVE">Preventive Maintenance (PM)</option>
                <option value="SERVICE_REQUEST">Service Requests (Breakdown)</option>
              </select>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-2)' }}>
              <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)', fontWeight: 600 }}>STATUS:</span>
              <select
                className="select"
                value={statusFilter}
                onChange={(e) => {
                  setStatusFilter(e.target.value as 'ALL' | ServiceScheduleStatus);
                  setPage(1);
                }}
                style={{ padding: 'var(--space-2)', borderRadius: 'var(--radius-md)', border: '1px solid var(--border-neutral)' }}
              >
                <option value="ALL">All Statuses</option>
                <option value="SCHEDULED">Scheduled</option>
                <option value="DUE">Due</option>
                <option value="OVERDUE">Overdue</option>
                <option value="ASSIGNED">Assigned</option>
                <option value="EN_ROUTE">On the way</option>
                <option value="IN_PROGRESS">In Progress</option>
                <option value="COMPLETED">Completed</option>
                <option value="RESCHEDULED">Rescheduled</option>
                <option value="CANCELLED">Cancelled</option>
              </select>
            </div>
          </div>

          {isLoading ? (
            <div style={{ padding: 'var(--space-12)', textAlign: 'center', color: 'var(--text-muted)' }}>
              <span className="animate-spin" style={{ display: 'inline-block', width: '28px', height: '28px', border: '3px solid var(--color-brand)', borderRightColor: 'transparent', borderRadius: '50%', marginBottom: 'var(--space-2)' }} />
              <div>Loading schedules...</div>
            </div>
          ) : schedules.filter((s) => {
              if (scheduleTypeFilter === 'ALL') return true;
              const isPM = !!s.amcId || !!s.isWarranty || s.scheduleType === 'PREVENTIVE';
              return scheduleTypeFilter === 'PREVENTIVE' ? isPM : !isPM;
            }).length === 0 ? (
            <div className="card" style={{ padding: 'var(--space-10)', textAlign: 'center' }}>
              <EmptyState
                icon={<Search style={{ width: '40px', height: '40px' }} />}
                title="No Matching Schedules"
                description="Try clearing your search query or changing the type/status filter."
              />
            </div>
          ) : (
            <div className="card" style={{ overflowX: 'auto' }}>
              <table className="table" style={{ width: '100%', borderCollapse: 'collapse', fontSize: 'var(--text-sm)' }}>
                <thead>
                  <tr style={{ borderBottom: '1px solid var(--border-neutral)', backgroundColor: 'var(--bg-canvas)' }}>
                    <th style={{ padding: 'var(--space-3) var(--space-4)', textAlign: 'left' }}>SCHEDULE #</th>
                    <th style={{ padding: 'var(--space-3) var(--space-4)', textAlign: 'left' }}>TYPE</th>
                    <th style={{ padding: 'var(--space-3) var(--space-4)', textAlign: 'left' }}>PLANNED SERVICE</th>
                    <th style={{ padding: 'var(--space-3) var(--space-4)', textAlign: 'left' }}>DATE & TIME</th>
                    <th style={{ padding: 'var(--space-3) var(--space-4)', textAlign: 'left' }}>CUSTOMER & SITE</th>
                    <th style={{ padding: 'var(--space-3) var(--space-4)', textAlign: 'left' }}>ASSET</th>
                    <th style={{ padding: 'var(--space-3) var(--space-4)', textAlign: 'left' }}>TECHNICIAN</th>
                    <th style={{ padding: 'var(--space-3) var(--space-4)', textAlign: 'left' }}>STATUS</th>
                    <th style={{ padding: 'var(--space-3) var(--space-4)', textAlign: 'right' }}>ACTIONS</th>
                  </tr>
                </thead>
                <tbody>
                  {schedules.filter((s) => {
                    if (scheduleTypeFilter === 'ALL') return true;
                    const isPM = !!s.amcId || !!s.isWarranty || s.scheduleType === 'PREVENTIVE';
                    return scheduleTypeFilter === 'PREVENTIVE' ? isPM : !isPM;
                  }).map((schedule) => (
                    <tr key={schedule.id} style={{ borderBottom: '1px solid var(--border-neutral)' }}>
                      <td style={{ padding: 'var(--space-3) var(--space-4)', fontFamily: 'monospace', fontWeight: 600 }}>
                        {schedule.scheduleNumber}
                      </td>
                      <td style={{ padding: 'var(--space-3) var(--space-4)' }}>
                        <Badge variant={schedule.amcId || schedule.isWarranty || schedule.scheduleType === 'PREVENTIVE' ? 'amc' : 'info'}>
                          {schedule.isWarranty ? 'Warranty visit' : schedule.amcId || schedule.scheduleType === 'PREVENTIVE' ? 'Preventive (PM)' : 'Service Request'}
                        </Badge>
                      </td>
                      <td style={{ padding: 'var(--space-3) var(--space-4)' }}>
                        {schedule.plannedServiceType ? (
                          <Badge variant={['JET_SERVICE', 'JACKET_SERVICE'].includes(schedule.plannedServiceType) ? 'info' : ['GAS_RECHARGE', 'PUMPDOWN_SERVICE', 'COMPRESSOR_REPAIR'].includes(schedule.plannedServiceType) ? 'warning' : 'neutral'}>
                            {getPlannedServiceTypeLabel(schedule.plannedServiceType)}
                          </Badge>
                        ) : (
                          <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>Not specified</span>
                        )}
                      </td>
                      <td style={{ padding: 'var(--space-3) var(--space-4)' }}>
                        <div>{formatDate(schedule.scheduledDate)}</div>
                        <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
                          {schedule.startTime} – {schedule.endTime}
                        </div>
                      </td>
                      <td style={{ padding: 'var(--space-3) var(--space-4)' }}>
                        <div style={{ fontWeight: 600 }}>{schedule.customerName || 'Customer'}</div>
                        <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
                          {schedule.siteName} • {schedule.siteAddress}
                        </div>
                      </td>
                      <td style={{ padding: 'var(--space-3) var(--space-4)' }}>
                        <div style={{ fontWeight: 600, color: 'var(--color-brand)', fontFamily: 'monospace' }}>
                          {schedule.assetTag || 'Site-level'}
                        </div>
                        {schedule.brand && (
                          <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
                            {schedule.brand} {schedule.modelNumber}
                          </div>
                        )}
                      </td>
                      <td style={{ padding: 'var(--space-3) var(--space-4)' }}>
                        {schedule.technicianName ? (
                          <div style={{ fontWeight: 600 }}>{schedule.technicianName}</div>
                        ) : (
                          <span style={{ color: 'var(--color-warning-solid)', fontWeight: 600, fontSize: 'var(--text-xs)' }}>
                            Unassigned
                          </span>
                        )}
                      </td>
                      <td style={{ padding: 'var(--space-3) var(--space-4)' }}>
                        <StatusBadge status={schedule.status} />
                      </td>
                      <td style={{ padding: 'var(--space-3) var(--space-4)', textAlign: 'right' }}>
                        <div style={{ display: 'flex', gap: 'var(--space-2)', justifyContent: 'flex-end' }}>
                          <Button variant="secondary" size="sm" onClick={() => openDetailDrawer(schedule.id)} title="View Details">
                            <Eye style={{ width: '14px', height: '14px' }} />
                          </Button>
                          {schedule.status !== 'CANCELLED' && schedule.status !== 'COMPLETED' && (
                            <Button
                              variant="secondary"
                              size="sm"
                              onClick={() => openAssignModal(schedule)}
                              title={schedule.technicianId ? 'Reassign' : 'Assign'}
                            >
                              <UserCheck style={{ width: '14px', height: '14px' }} />
                            </Button>
                          )}
                          {schedule.status !== 'CANCELLED' && schedule.status !== 'COMPLETED' && (
                            <Button
                              variant="secondary"
                              size="sm"
                              onClick={() => openRescheduleModal(schedule)}
                              title="Reschedule Appointment"
                            >
                              <Calendar style={{ width: '14px', height: '14px' }} />
                            </Button>
                          )}
                          {schedule.status !== 'CANCELLED' && (schedule.technicianId || schedule.status === 'ASSIGNED' || schedule.status === 'IN_PROGRESS' || schedule.status === 'COMPLETED') && (
                            <Button
                              variant="secondary"
                              size="sm"
                              onClick={() => {
                                setScheduleForReport(schedule);
                                setIsReportModalOpen(true);
                              }}
                              title="Create / Record Visit Report"
                            >
                              <FileText style={{ width: '14px', height: '14px' }} />
                            </Button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* VIEW D: UNSCHEDULED WORK QUEUE */}
      {activeTab === 'unscheduled' && (
        <div>
          <div style={{ marginBottom: 'var(--space-4)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 'var(--space-2)' }}>
            <div>
              <h2 style={{ fontSize: 'var(--text-lg)', fontWeight: 600, margin: 0, color: 'var(--text-main)' }}>
                Unscheduled Work Queue
              </h2>
              <p style={{ margin: 'var(--space-1) 0 0 0', fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
                Pending Service Requests and upcoming Preventive Maintenance obligations that require an appointment slot.
              </p>
            </div>
            <div style={{ display: 'flex', gap: 'var(--space-2)', alignItems: 'center' }}>
              <Badge variant="amc">
                {unscheduledItems.filter(i => i.type === 'PM_OBLIGATION').length} PM Visits
              </Badge>
              <Badge variant="info">
                {unscheduledItems.filter(i => i.type === 'SERVICE_REQUEST').length} Breakdown Requests
              </Badge>
              <Badge variant="warning">{unscheduledItems.length} Total Awaiting</Badge>
            </div>
          </div>

          {/* Workflow Filter Pills */}
          <div style={{ display: 'flex', gap: 'var(--space-2)', marginBottom: 'var(--space-4)' }}>
            <button
              type="button"
              onClick={() => setUnscheduledTypeFilter('ALL')}
              style={{
                padding: '6px 14px',
                borderRadius: 'var(--radius-full, 9999px)',
                fontSize: 'var(--text-xs)',
                fontWeight: 600,
                border: '1px solid',
                borderColor: unscheduledTypeFilter === 'ALL' ? 'var(--color-brand)' : 'var(--border-default)',
                backgroundColor: unscheduledTypeFilter === 'ALL' ? 'var(--color-brand-50, rgba(37,99,235,0.1))' : 'var(--bg-surface)',
                color: unscheduledTypeFilter === 'ALL' ? 'var(--color-brand)' : 'var(--text-secondary)',
                cursor: 'pointer',
              }}
            >
              All Unscheduled ({unscheduledItems.length})
            </button>
            <button
              type="button"
              onClick={() => setUnscheduledTypeFilter('PREVENTIVE')}
              style={{
                padding: '6px 14px',
                borderRadius: 'var(--radius-full, 9999px)',
                fontSize: 'var(--text-xs)',
                fontWeight: 600,
                border: '1px solid',
                borderColor: unscheduledTypeFilter === 'PREVENTIVE' ? 'var(--color-amc-solid, #059669)' : 'var(--border-default)',
                backgroundColor: unscheduledTypeFilter === 'PREVENTIVE' ? 'rgba(5, 150, 105, 0.1)' : 'var(--bg-surface)',
                color: unscheduledTypeFilter === 'PREVENTIVE' ? 'var(--color-amc-solid, #059669)' : 'var(--text-secondary)',
                cursor: 'pointer',
              }}
            >
              Preventive Maintenance ({unscheduledItems.filter(i => i.type === 'PM_OBLIGATION').length})
            </button>
            <button
              type="button"
              onClick={() => setUnscheduledTypeFilter('SERVICE_REQUEST')}
              style={{
                padding: '6px 14px',
                borderRadius: 'var(--radius-full, 9999px)',
                fontSize: 'var(--text-xs)',
                fontWeight: 600,
                border: '1px solid',
                borderColor: unscheduledTypeFilter === 'SERVICE_REQUEST' ? 'var(--color-brand)' : 'var(--border-default)',
                backgroundColor: unscheduledTypeFilter === 'SERVICE_REQUEST' ? 'var(--color-brand-50, rgba(37,99,235,0.1))' : 'var(--bg-surface)',
                color: unscheduledTypeFilter === 'SERVICE_REQUEST' ? 'var(--color-brand)' : 'var(--text-secondary)',
                cursor: 'pointer',
              }}
            >
              Service Requests ({unscheduledItems.filter(i => i.type === 'SERVICE_REQUEST').length})
            </button>
          </div>

          {isLoadingUnscheduled ? (
            <div style={{ padding: 'var(--space-12)', textAlign: 'center', color: 'var(--text-muted)' }}>
              <span className="animate-spin" style={{ display: 'inline-block', width: '28px', height: '28px', border: '3px solid var(--color-brand)', borderRightColor: 'transparent', borderRadius: '50%', marginBottom: 'var(--space-2)' }} />
              <div>Scanning unscheduled obligations...</div>
            </div>
          ) : unscheduledItems.filter((item) => {
              if (unscheduledTypeFilter === 'PREVENTIVE') return item.type === 'PM_OBLIGATION';
              if (unscheduledTypeFilter === 'SERVICE_REQUEST') return item.type === 'SERVICE_REQUEST';
              return true;
            }).length === 0 ? (
            <div className="card" style={{ padding: 'var(--space-10)', textAlign: 'center' }}>
              <EmptyState
                icon={<CheckCircle2 style={{ width: '40px', height: '40px' }} />}
                title={unscheduledTypeFilter === 'ALL' ? 'All Work Is Scheduled' : `No Unscheduled ${unscheduledTypeFilter === 'PREVENTIVE' ? 'Preventive Services' : 'Service Requests'}`}
                description="There are currently no unscheduled obligations matching this filter in the queue."
              />
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-3)' }}>
              {unscheduledItems.filter((item) => {
                if (unscheduledTypeFilter === 'PREVENTIVE') return item.type === 'PM_OBLIGATION';
                if (unscheduledTypeFilter === 'SERVICE_REQUEST') return item.type === 'SERVICE_REQUEST';
                return true;
              }).map((item) => (
                <div
                  key={`${item.type}-${item.id}`}
                  className="card"
                  style={{
                    padding: 'var(--space-4)',
                    display: 'grid',
                    gridTemplateColumns: '140px 1.5fr 1.5fr 1fr 180px',
                    alignItems: 'center',
                    gap: 'var(--space-4)',
                    borderLeft: item.type === 'SERVICE_REQUEST' ? '4px solid var(--color-brand)' : '4px solid var(--color-amc-solid)',
                  }}
                >
                  {/* Identifier & Type */}
                  <div>
                    <div style={{ fontWeight: 700, fontFamily: 'monospace', color: 'var(--text-main)', fontSize: 'var(--text-sm)' }}>
                      {item.identifier}
                    </div>
                    <div style={{ marginTop: '4px' }}>
                      <Badge variant={item.type === 'SERVICE_REQUEST' ? 'info' : 'amc'}>
                        {item.type === 'SERVICE_REQUEST' ? 'Breakdown' : 'PM Visit (AMC)'}
                      </Badge>
                    </div>
                  </div>

                  {/* Customer & Site */}
                  <div>
                    <div style={{ fontWeight: 600, color: 'var(--text-main)', fontSize: 'var(--text-sm)' }}>
                      {item.customerName}
                    </div>
                    <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)', marginTop: '2px' }}>
                      {item.siteName} • {item.siteAddress}
                    </div>
                  </div>

                  {/* Asset Tag & Specs */}
                  <div>
                    <div style={{ fontWeight: 700, fontFamily: 'monospace', color: 'var(--color-brand)', fontSize: 'var(--text-sm)' }}>
                      {item.assetTag || 'Site-level Service'}
                    </div>
                    <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)', marginTop: '2px' }}>
                      {item.brand ? `${item.brand} ${item.modelNumber || ''}` : item.description}
                    </div>
                  </div>

                  {/* Due Date & Priority */}
                  <div>
                    <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>DUE / REPORTED:</div>
                    <div style={{ fontWeight: 600, color: 'var(--text-main)', fontSize: 'var(--text-sm)' }}>
                      {formatDate(item.dueDate)}
                    </div>
                    {item.priority && (
                      <div style={{ marginTop: '2px', fontSize: 'var(--text-xs)', fontWeight: 600, color: item.priority === 'HIGH' || item.priority === 'URGENT' ? 'var(--color-error-solid)' : 'var(--text-muted)' }}>
                        Priority: {item.priority}
                      </div>
                    )}
                  </div>

                  {/* 1-Click Action */}
                  <div style={{ textAlign: 'right' }}>
                    <Button
                      variant="primary"
                      size="sm"
                      onClick={() => openCreateForUnscheduled(item)}
                    >
                      <CalendarDays style={{ width: '14px', height: '14px' }} />
                      Schedule Slot
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* 5. "Schedule & Assign" Modal with "Why This Technician" Recommendations */}
      <Modal
        isOpen={isAssignModalOpen}
        onClose={() => setIsAssignModalOpen(false)}
        title={scheduleToAssign ? `Assign Technician — ${scheduleToAssign.scheduleNumber}` : 'Assign Technician'}
        maxWidth="780px"
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-4)' }}>
          {scheduleToAssign && (
            <div
              style={{
                backgroundColor: 'var(--bg-canvas)',
                padding: 'var(--space-3) var(--space-4)',
                borderRadius: 'var(--radius-md)',
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
                gap: 'var(--space-2)',
                fontSize: 'var(--text-xs)',
              }}
            >
              <div><strong>Customer:</strong> {scheduleToAssign.customerName}</div>
              <div><strong>Site Area:</strong> {scheduleToAssign.siteAddress || scheduleToAssign.siteName}</div>
              <div><strong>Asset:</strong> {scheduleToAssign.assetTag || 'General'} ({scheduleToAssign.acType || scheduleToAssign.brand || 'HVAC'})</div>
              <div><strong>Date:</strong> {formatDate(assignSlotDate)} ({assignSlotStart} – {assignSlotEnd})</div>
            </div>
          )}

          {/* Time Slot Adjuster */}
          <div style={{ display: 'flex', gap: 'var(--space-3)', alignItems: 'center', flexWrap: 'wrap' }}>
            <div style={{ flex: 1, minWidth: '140px' }}>
              <label style={{ fontSize: 'var(--text-xs)', fontWeight: 600, color: 'var(--text-muted)' }}>Date</label>
              <Input
                type="date"
                value={assignSlotDate}
                onChange={(e) => setAssignSlotDate(e.target.value)}
              />
            </div>
            <div style={{ flex: '1 1 140px', minWidth: '140px' }}>
              <label style={{ fontSize: 'var(--text-xs)', fontWeight: 600, color: 'var(--text-muted)' }}>Start Time</label>
              <Input
                type="time"
                value={assignSlotStart}
                onChange={(e) => setAssignSlotStart(e.target.value)}
              />
            </div>
            <div style={{ flex: '1 1 140px', minWidth: '140px' }}>
              <label style={{ fontSize: 'var(--text-xs)', fontWeight: 600, color: 'var(--text-muted)' }}>End Time</label>
              <Input
                type="time"
                value={assignSlotEnd}
                onChange={(e) => setAssignSlotEnd(e.target.value)}
              />
            </div>
            <div style={{ alignSelf: 'flex-end' }}>
              <Button variant="secondary" size="sm" onClick={handleRefreshRecommendations} disabled={isLoadingRecs}>
                <RefreshCw className={isLoadingRecs ? 'animate-spin' : ''} style={{ width: '14px', height: '14px' }} />
                Evaluate Technicians
              </Button>
            </div>
          </div>

          {/* "Why This Technician" List */}
          <div>
            <div style={{ fontSize: 'var(--text-sm)', fontWeight: 700, color: 'var(--text-main)', marginBottom: 'var(--space-2)' }}>
              Technician Recommendations & Availability
            </div>

            {isLoadingRecs ? (
              <div style={{ padding: 'var(--space-8)', textAlign: 'center', color: 'var(--text-muted)' }}>
                <span className="animate-spin" style={{ display: 'inline-block', width: '24px', height: '24px', border: '2px solid var(--color-brand)', borderRightColor: 'transparent', borderRadius: '50%', marginBottom: 'var(--space-2)' }} />
                <div>Evaluating working hours, service areas, and schedule conflicts...</div>
              </div>
            ) : recommendations.length === 0 ? (
              <div style={{ padding: 'var(--space-6)', textAlign: 'center', color: 'var(--text-muted)' }}>
                No active technicians found.
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-2)', maxHeight: '340px', overflowY: 'auto' }}>
                {recommendations.map((rec, idx) => {
                  const isSelected = selectedTechId === rec.technicianId;
                  const isRecommended = idx === 0 && rec.isEligible && !rec.hasConflict && rec.warnings.length === 0;

                  return (
                    <div
                      key={rec.technicianId}
                      onClick={() => setSelectedTechId(rec.technicianId)}
                      style={{
                        padding: 'var(--space-3)',
                        borderRadius: 'var(--radius-md)',
                        border: isSelected ? '2px solid var(--color-brand)' : '1px solid var(--border-neutral)',
                        backgroundColor: isSelected ? 'var(--color-brand-50)' : 'var(--bg-surface)',
                        cursor: 'pointer',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 'var(--space-2)',
                        transition: 'all 0.15s ease',
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-2)' }}>
                          <input
                            type="radio"
                            checked={isSelected}
                            onChange={() => setSelectedTechId(rec.technicianId)}
                            style={{ cursor: 'pointer' }}
                          />
                          <span style={{ fontWeight: 700, color: 'var(--text-main)', fontSize: 'var(--text-sm)' }}>
                            {rec.name}
                          </span>
                          <span style={{ fontFamily: 'monospace', fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
                            ({rec.technicianCode})
                          </span>
                        </div>

                        <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-2)' }}>
                          {typeof rec.dailyWorkload === 'number' && typeof rec.maxDailyWorkload === 'number' && (
                            <span
                              style={{
                                fontSize: '11px',
                                fontWeight: 700,
                                padding: '2px 8px',
                                borderRadius: '12px',
                                backgroundColor:
                                  rec.dailyWorkload >= rec.maxDailyWorkload
                                    ? 'rgba(239, 68, 68, 0.12)'
                                    : rec.dailyWorkload >= rec.maxDailyWorkload - 1
                                    ? 'rgba(245, 158, 11, 0.12)'
                                    : 'rgba(34, 197, 94, 0.12)',
                                color:
                                  rec.dailyWorkload >= rec.maxDailyWorkload
                                    ? '#dc2626'
                                    : rec.dailyWorkload >= rec.maxDailyWorkload - 1
                                    ? '#d97706'
                                    : '#16a34a',
                                border:
                                  rec.dailyWorkload >= rec.maxDailyWorkload
                                    ? '1px solid rgba(239, 68, 68, 0.25)'
                                    : rec.dailyWorkload >= rec.maxDailyWorkload - 1
                                    ? '1px solid rgba(245, 158, 11, 0.25)'
                                    : '1px solid rgba(34, 197, 94, 0.25)',
                              }}
                            >
                              Capacity: {rec.dailyWorkload}/{rec.maxDailyWorkload}
                            </span>
                          )}
                          {rec.hasConflict ? (
                            <Badge variant="error">SCHEDULE CONFLICT</Badge>
                          ) : !rec.isEligible || rec.warnings.length > 0 ? (
                            <Badge variant="warning">CONSTRAINED</Badge>
                          ) : isRecommended ? (
                            <Badge variant="success">RECOMMENDED</Badge>
                          ) : (
                            <Badge variant="info">ELIGIBLE</Badge>
                          )}
                        </div>
                      </div>

                      {/* Reasons & Badges */}
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 'var(--space-1)' }}>
                        {rec.reasons.map((reason, idx) => (
                          <span
                            key={idx}
                            style={{
                              fontSize: '11px',
                              backgroundColor: 'var(--color-success-50)',
                              color: 'var(--color-success-solid)',
                              padding: '2px 8px',
                              borderRadius: '4px',
                              fontWeight: 500,
                            }}
                          >
                            {reason}
                          </span>
                        ))}

                        {rec.warnings.map((warn, idx) => (
                          <span
                            key={`w-${idx}`}
                            style={{
                              fontSize: '11px',
                              backgroundColor: 'var(--color-error-50)',
                              color: 'var(--color-error-solid)',
                              padding: '2px 8px',
                              borderRadius: '4px',
                              fontWeight: 600,
                            }}
                          >
                            {warn}
                          </span>
                        ))}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Supervisor Override Block */}
          {selectedTechId && (() => {
            const chosen = recommendations.find((r) => r.technicianId === selectedTechId);
            if (chosen && (!chosen.isAvailable || chosen.warnings.length > 0)) {
              return (
                <div
                  style={{
                    backgroundColor: 'var(--color-warning-50)',
                    padding: 'var(--space-3)',
                    borderRadius: 'var(--radius-md)',
                    border: '1px solid var(--color-warning-solid)',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-2)', marginBottom: 'var(--space-2)' }}>
                    <ShieldAlert style={{ width: '18px', height: '18px', color: 'var(--color-warning-solid)' }} />
                    <span style={{ fontWeight: 700, fontSize: 'var(--text-xs)', color: 'var(--color-warning-solid)' }}>
                      Supervisor Operational Override Required
                    </span>
                  </div>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-2)', fontSize: 'var(--text-xs)', cursor: 'pointer', marginBottom: 'var(--space-2)' }}>
                    <input
                      type="checkbox"
                      checked={isOverride}
                      onChange={(e) => setIsOverride(e.target.checked)}
                    />
                    <span>I confirm manual supervisor override for this technician assignment.</span>
                  </label>
                  {isOverride && (
                    <Input
                      placeholder="Enter override reason (e.g. Authorized emergency coverage by supervisor)..."
                      value={overrideReason}
                      onChange={(e) => setOverrideReason(e.target.value)}
                      style={{ fontSize: 'var(--text-xs)' }}
                    />
                  )}
                </div>
              );
            }
            return null;
          })()}

          {/* Modal Actions */}
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 'var(--space-3)', marginTop: 'var(--space-2)' }}>
            <Button variant="secondary" onClick={() => setIsAssignModalOpen(false)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              onClick={handleConfirmAssignment}
              disabled={isSubmittingAssignment || !selectedTechId}
            >
              {isSubmittingAssignment ? 'Assigning...' : 'Confirm Assignment'}
            </Button>
          </div>
        </div>
      </Modal>

      {/* 6. Reschedule Modal */}
      <Modal
        isOpen={isRescheduleModalOpen}
        onClose={() => setIsRescheduleModalOpen(false)}
        title={scheduleToAssign ? `Reschedule — ${scheduleToAssign.scheduleNumber}` : 'Reschedule'}
        maxWidth="500px"
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-4)' }}>
          {scheduleToAssign?.technicianName && (
            <div
              style={{
                padding: 'var(--space-2) var(--space-3)',
                borderRadius: 'var(--radius-sm)',
                backgroundColor: 'var(--color-brand-50, #eff6ff)',
                color: 'var(--color-brand-800, #1e40af)',
                fontSize: 'var(--text-xs)',
                fontWeight: 600,
              }}
            >
              Assigned Technician: {scheduleToAssign.technicianName} ({scheduleToAssign.technicianCode || 'Active'})
            </div>
          )}

          <div>
            <label style={{ fontSize: 'var(--text-xs)', fontWeight: 600, color: 'var(--text-muted)' }}>New Date</label>
            <Input
              type="date"
              value={rescheduleDate}
              onChange={(e) => setRescheduleDate(e.target.value)}
            />
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 'var(--space-3)' }}>
            <div>
              <label style={{ fontSize: 'var(--text-xs)', fontWeight: 600, color: 'var(--text-muted)' }}>Start Time</label>
              <Input
                type="time"
                value={rescheduleStart}
                onChange={(e) => setRescheduleStart(e.target.value)}
              />
            </div>
            <div>
              <label style={{ fontSize: 'var(--text-xs)', fontWeight: 600, color: 'var(--text-muted)' }}>End Time</label>
              <Input
                type="time"
                value={rescheduleEnd}
                onChange={(e) => setRescheduleEnd(e.target.value)}
              />
            </div>
          </div>

          <div>
            <label style={{ fontSize: 'var(--text-xs)', fontWeight: 600, color: 'var(--text-muted)' }}>Reason for Rescheduling</label>
            <Textarea
              placeholder="e.g. Customer requested afternoon visit due to office hours..."
              value={rescheduleReason}
              onChange={(e) => setRescheduleReason(e.target.value)}
              rows={2}
            />
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-2)', borderTop: '1px solid var(--border-default)', paddingTop: 'var(--space-3)' }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: 'var(--text-xs)', fontWeight: 600, color: 'var(--text-main)', cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={rescheduleIsOverride}
                onChange={(e) => setRescheduleIsOverride(e.target.checked)}
              />
              Supervisor Override (Force schedule past interval or working hours constraints)
            </label>
            {rescheduleIsOverride && (
              <div>
                <label style={{ fontSize: 'var(--text-xs)', fontWeight: 600, color: 'var(--text-muted)' }}>
                  Override Justification Reason *
                </label>
                <Input
                  placeholder="e.g. Approved emergency shift adjustment by dispatcher..."
                  value={rescheduleOverrideReason}
                  onChange={(e) => setRescheduleOverrideReason(e.target.value)}
                />
              </div>
            )}
          </div>

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 'var(--space-3)' }}>
            <Button variant="secondary" onClick={() => setIsRescheduleModalOpen(false)}>
              Back
            </Button>
            <Button variant="primary" onClick={handleConfirmReschedule} disabled={isSubmittingReschedule}>
              {isSubmittingReschedule ? 'Rescheduling...' : 'Confirm Reschedule'}
            </Button>
          </div>
        </div>
      </Modal>

      {/* 7. Cancel Schedule Modal */}
      <Modal
        isOpen={isCancelModalOpen}
        onClose={() => setIsCancelModalOpen(false)}
        title={scheduleToAssign ? `Cancel Schedule — ${scheduleToAssign.scheduleNumber}` : 'Cancel Schedule'}
        maxWidth="500px"
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-4)' }}>
          <p style={{ margin: 0, fontSize: 'var(--text-sm)', color: 'var(--text-muted)' }}>
            Cancelling this schedule will release the assigned technician slot and preserve the cancellation record in the audit log.
          </p>

          <div>
            <label style={{ fontSize: 'var(--text-xs)', fontWeight: 600, color: 'var(--text-muted)' }}>
              Cancellation Reason *
            </label>
            <Textarea
              placeholder="Provide reason for cancellation (e.g. Customer cancelled appointment, relocated, etc.)..."
              value={cancelReason}
              onChange={(e) => setCancelReason(e.target.value)}
              rows={3}
            />
          </div>

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 'var(--space-3)' }}>
            <Button variant="secondary" onClick={() => setIsCancelModalOpen(false)}>
              Keep Schedule
            </Button>
            <Button variant="danger" onClick={handleConfirmCancel} disabled={isSubmittingCancel}>
              {isSubmittingCancel ? 'Cancelling...' : 'Cancel Schedule'}
            </Button>
          </div>
        </div>
      </Modal>

      {/* 8. Create Schedule Modal (from Unscheduled Queue or New Appointment) */}
      <Modal
        isOpen={isCreateModalOpen}
        onClose={() => setIsCreateModalOpen(false)}
        title={activeUnscheduledItem ? `Book Appointment for ${activeUnscheduledItem.identifier}` : 'New Service Schedule'}
        maxWidth="520px"
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-4)' }}>
          {unscheduledItems.length > 0 ? (
            <div>
              <label style={{ fontSize: 'var(--text-xs)', fontWeight: 600, color: 'var(--text-muted)' }}>
                Work Item to Schedule *
              </label>
              <select
                aria-label="Select Work Item to Schedule"
                style={{
                  width: '100%',
                  padding: 'var(--space-2) var(--space-3)',
                  borderRadius: 'var(--radius-md)',
                  border: '1px solid var(--border-subtle)',
                  backgroundColor: 'var(--bg-card)',
                  color: 'var(--text-main)',
                  fontSize: 'var(--text-sm)',
                  marginTop: 'var(--space-1)',
                }}
                value={activeUnscheduledItem?.id || ''}
                onChange={(e) => {
                  const found = unscheduledItems.find((u) => u.id === e.target.value);
                  if (found) {
                    setActiveUnscheduledItem(found);
                    setCreateForm((prev) => ({
                      ...prev,
                      scheduledDate: found.dueDate || prev.scheduledDate,
                      durationMinutes: found.suggestedDurationMinutes || prev.durationMinutes,
                      notes: found.description ? `Source: ${found.identifier} — ${found.description}` : prev.notes,
                    }));
                  }
                }}
              >
                {!activeUnscheduledItem && <option value="">-- Choose pending service ticket or PM obligation --</option>}
                {unscheduledItems.map((u) => (
                  <option key={u.id} value={u.id}>
                    [{u.type === 'SERVICE_REQUEST' ? 'Ticket' : u.isWarranty ? 'Warranty visit' : 'AMC visit'}] {u.identifier} — {u.customerName} ({u.siteName})
                  </option>
                ))}
              </select>
            </div>
          ) : (
            <div
              style={{
                backgroundColor: 'var(--color-warning-bg, #fffbeb)',
                border: '1px solid var(--color-warning-border, #fde68a)',
                color: 'var(--color-warning-text, #92400e)',
                padding: 'var(--space-3)',
                borderRadius: 'var(--radius-md)',
                fontSize: 'var(--text-xs)',
              }}
            >
              <strong>No Unscheduled Work Pending:</strong> All active service requests and AMC PM obligations are currently scheduled. To book a new appointment, please create a Service Request or AMC Contract first.
            </div>
          )}

          {activeUnscheduledItem && (
            <div
              style={{
                backgroundColor: 'var(--bg-canvas)',
                padding: 'var(--space-3)',
                borderRadius: 'var(--radius-md)',
                fontSize: 'var(--text-xs)',
              }}
            >
              <div><strong>Customer:</strong> {activeUnscheduledItem.customerName}</div>
              <div><strong>Site:</strong> {activeUnscheduledItem.siteName} • {activeUnscheduledItem.siteAddress}</div>
              {activeUnscheduledItem.assetTag && <div><strong>Asset Tag:</strong> {activeUnscheduledItem.assetTag}</div>}
              <div><strong>Source:</strong> {activeUnscheduledItem.identifier} ({activeUnscheduledItem.type === 'SERVICE_REQUEST' ? 'Service Ticket' : activeUnscheduledItem.isWarranty ? 'Free warranty visit' : 'AMC visit'})</div>
            </div>
          )}

          <div>
            <label style={{ fontSize: 'var(--text-xs)', fontWeight: 600, color: 'var(--text-muted)' }}>Scheduled Date *</label>
            <Input
              type="date"
              value={createForm.scheduledDate}
              onChange={(e) => setCreateForm({ ...createForm, scheduledDate: e.target.value })}
            />
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 'var(--space-3)' }}>
            <div>
              <label style={{ fontSize: 'var(--text-xs)', fontWeight: 600, color: 'var(--text-muted)' }}>Start Time</label>
              <Input
                type="time"
                value={createForm.startTime}
                onChange={(e) => setCreateForm({ ...createForm, startTime: e.target.value })}
              />
            </div>
            <div>
              <label style={{ fontSize: 'var(--text-xs)', fontWeight: 600, color: 'var(--text-muted)' }}>End Time</label>
              <Input
                type="time"
                value={createForm.endTime}
                onChange={(e) => setCreateForm({ ...createForm, endTime: e.target.value })}
              />
            </div>
          </div>

          <div>
            <label style={{ fontSize: 'var(--text-xs)', fontWeight: 600, color: 'var(--text-muted)' }}>
              Planned Service Type {activeUnscheduledItem?.type === 'PM_OBLIGATION' ? '*' : '(Optional)'}
            </label>
            <select
              style={{
                width: '100%',
                padding: 'var(--space-2) var(--space-3)',
                borderRadius: 'var(--radius-md)',
                border: '1px solid var(--border-neutral, #cbd5e1)',
                backgroundColor: 'var(--bg-surface)',
                color: 'var(--text-main)',
                fontSize: 'var(--text-sm)',
              }}
              value={createForm.plannedServiceType}
              onChange={(e) => setCreateForm({ ...createForm, plannedServiceType: e.target.value as PlannedServiceType })}
            >
              <option value="">Select planned service...</option>
              {activeUnscheduledItem?.type === 'PM_OBLIGATION' ? (
                <optgroup label="Preventive Maintenance Cleaning">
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

          <div>
            <label style={{ fontSize: 'var(--text-xs)', fontWeight: 600, color: 'var(--text-muted)' }}>Notes</label>
            <Textarea
              placeholder="Optional notes or instructions for the technician..."
              value={createForm.notes}
              onChange={(e) => setCreateForm({ ...createForm, notes: e.target.value })}
              rows={2}
            />
          </div>

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 'var(--space-3)' }}>
            <Button variant="secondary" onClick={() => setIsCreateModalOpen(false)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              onClick={handleConfirmCreate}
              disabled={isSubmittingCreate || !activeUnscheduledItem}
            >
              {isSubmittingCreate ? 'Creating...' : 'Create & Assign Tech'}
            </Button>
          </div>
        </div>
      </Modal>

      {/* 9. Schedule Detail Drawer */}
      <Drawer
        isOpen={Boolean(selectedScheduleId)}
        onClose={() => setSelectedScheduleId(null)}
        title={detailSchedule ? detailSchedule.scheduleNumber : 'Schedule Details'}
        width="540px"
      >
        {isLoadingDetail || !detailSchedule ? (
          <div style={{ padding: 'var(--space-12)', textAlign: 'center', color: 'var(--text-muted)' }}>
            <span className="animate-spin" style={{ display: 'inline-block', width: '28px', height: '28px', border: '3px solid var(--color-brand)', borderRightColor: 'transparent', borderRadius: '50%', marginBottom: 'var(--space-2)' }} />
            <div>Loading appointment details...</div>
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-5)' }}>
            {/* Status & Timing Banner */}
            <div
              style={{
                backgroundColor: 'var(--bg-canvas)',
                padding: 'var(--space-4)',
                borderRadius: 'var(--radius-md)',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
              }}
            >
              <div>
                <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)', fontWeight: 600 }}>STATUS</div>
                <div style={{ marginTop: '4px' }}>
                  <StatusBadge status={detailSchedule.status} />
                </div>
              </div>
              <div style={{ textAlign: 'right' }}>
                <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)', fontWeight: 600 }}>APPOINTMENT SLOT</div>
                <div style={{ fontWeight: 700, color: 'var(--text-main)', marginTop: '4px' }}>
                  {formatDate(detailSchedule.scheduledDate)}
                </div>
                <div style={{ fontSize: 'var(--text-xs)', color: 'var(--color-brand)', fontWeight: 600 }}>
                  {detailSchedule.startTime} – {detailSchedule.endTime} ({detailSchedule.durationMinutes} mins)
                </div>
              </div>
            </div>

            {/* Planned Service Type Card */}
            <div className="card" style={{ padding: 'var(--space-4)' }}>
              <div style={{ fontSize: 'var(--text-xs)', fontWeight: 700, color: 'var(--text-muted)', marginBottom: 'var(--space-2)' }}>
                PLANNED SERVICE TYPE
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-2)' }}>
                {detailSchedule.plannedServiceType ? (
                  <>
                    <Badge variant={['JET_SERVICE', 'JACKET_SERVICE'].includes(detailSchedule.plannedServiceType) ? 'info' : ['GAS_RECHARGE', 'PUMPDOWN_SERVICE', 'COMPRESSOR_REPAIR'].includes(detailSchedule.plannedServiceType) ? 'warning' : 'neutral'}>
                      {getPlannedServiceTypeLabel(detailSchedule.plannedServiceType)}
                    </Badge>
                    <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
                      {detailSchedule.plannedServiceType === 'DRY_SERVICE'
                        ? 'Filter cleaning, electrical test & dry coil dust removal'
                        : detailSchedule.plannedServiceType === 'JET_SERVICE'
                        ? 'High-pressure water jet washing & indoor/outdoor coil clean'
                        : detailSchedule.plannedServiceType === 'JACKET_SERVICE'
                        ? 'Indoor deep foam cleaning with jacket washing'
                        : detailSchedule.plannedServiceType === 'GAS_RECHARGE'
                        ? 'System refrigerant leak arrest & gas recharge'
                        : detailSchedule.plannedServiceType === 'PUMPDOWN_SERVICE'
                        ? 'Refrigerant recovery, pumpdown & deep system overhaul'
                        : 'On-site technical diagnostics and corrective repairs'}
                    </span>
                  </>
                ) : (
                  <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
                    Not specified for this visit
                  </span>
                )}
              </div>
            </div>

            {/* Assigned Technician Card */}
            <div className="card" style={{ padding: 'var(--space-4)' }}>
              <div style={{ fontSize: 'var(--text-xs)', fontWeight: 700, color: 'var(--text-muted)', marginBottom: 'var(--space-2)' }}>
                ASSIGNED OPERATIONAL RESOURCE
              </div>
              {detailSchedule.technicianName ? (
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <div>
                    <div style={{ fontWeight: 700, fontSize: 'var(--text-base)', color: 'var(--text-main)' }}>
                      {detailSchedule.technicianName}
                    </div>
                    <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)', marginTop: '2px' }}>
                      Code: {detailSchedule.technicianCode} • Phone: {detailSchedule.technicianPhone || 'N/A'}
                    </div>
                  </div>
                  <Button variant="secondary" size="sm" onClick={() => openAssignModal(detailSchedule)}>
                    Reassign
                  </Button>
                </div>
              ) : (
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <div style={{ color: 'var(--color-warning-solid)', fontWeight: 600, fontSize: 'var(--text-sm)' }}>
                    No technician currently assigned to this slot
                  </div>
                  <Button variant="primary" size="sm" onClick={() => openAssignModal(detailSchedule)}>
                    Assign Now
                  </Button>
                </div>
              )}
            </div>

            {/* Physical AC Asset Information (Section 28) */}
            <div className="card" style={{ padding: 'var(--space-4)' }}>
              <div style={{ fontSize: 'var(--text-xs)', fontWeight: 700, color: 'var(--text-muted)', marginBottom: 'var(--space-2)' }}>
                PHYSICAL AC ASSET & LOCATION
              </div>
              {detailSchedule.assetTag ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-1)', fontSize: 'var(--text-sm)' }}>
                  <div>
                    <strong>Asset Tag:</strong>{' '}
                    <span style={{ fontFamily: 'monospace', color: 'var(--color-brand)', fontWeight: 700 }}>
                      {detailSchedule.assetTag}
                    </span>
                  </div>
                  {detailSchedule.brand && (
                    <div>
                      <strong>Brand / Model:</strong> {detailSchedule.brand} {detailSchedule.modelNumber || ''} ({detailSchedule.acType || 'AC'})
                    </div>
                  )}
                  {detailSchedule.roomLocation && (
                    <div>
                      <strong>Room / Location:</strong> {detailSchedule.roomLocation}
                    </div>
                  )}
                  <div>
                    <strong>Customer Site:</strong> {detailSchedule.siteName} — {detailSchedule.siteAddress}
                  </div>
                </div>
              ) : (
                <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-muted)' }}>
                  Site-level service request (No specific AC asset attached).
                </div>
              )}
            </div>

            {/* Source Obligation Linkage */}
            <div className="card" style={{ padding: 'var(--space-4)' }}>
              <div style={{ fontSize: 'var(--text-xs)', fontWeight: 700, color: 'var(--text-muted)', marginBottom: 'var(--space-2)' }}>
                SERVICE SOURCE & CONTRACT LINK
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-1)', fontSize: 'var(--text-sm)' }}>
                {detailSchedule.serviceRequestNumber ? (
                  <div>
                    <strong>Service Request:</strong> {detailSchedule.serviceRequestNumber} ({detailSchedule.serviceRequestType || 'General'})
                  </div>
                ) : detailSchedule.isWarranty ? (
                  <div>
                    <strong>Free warranty visit</strong> #{detailSchedule.visitNumber || 1}
                  </div>
                ) : detailSchedule.amcContractNumber ? (
                  <div>
                    <strong>AMC Contract:</strong> {detailSchedule.amcContractNumber} (Visit #{detailSchedule.visitNumber || 1})
                  </div>
                ) : (
                  <div>Direct Operational Schedule</div>
                )}
                <div>
                  <strong>Customer:</strong> {detailSchedule.customerName} ({detailSchedule.customerCode || 'N/A'})
                </div>
                {detailSchedule.notes && (
                  <div style={{ marginTop: 'var(--space-2)', fontStyle: 'italic', color: 'var(--text-muted)' }}>
                    "{detailSchedule.notes}"
                  </div>
                )}
              </div>
            </div>

            {/* Assignment History Audit Log */}
            {detailSchedule.assignmentHistory && detailSchedule.assignmentHistory.length > 0 && (
              <div className="card" style={{ padding: 'var(--space-4)' }}>
                <div style={{ fontSize: 'var(--text-xs)', fontWeight: 700, color: 'var(--text-muted)', marginBottom: 'var(--space-2)' }}>
                  ASSIGNMENT AUDIT TRAIL
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-2)' }}>
                  {detailSchedule.assignmentHistory.map((hist) => (
                    <div
                      key={hist.id}
                      style={{
                        padding: 'var(--space-2)',
                        backgroundColor: 'var(--bg-canvas)',
                        borderRadius: 'var(--radius-sm)',
                        fontSize: 'var(--text-xs)',
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                        <span style={{ fontWeight: 600 }}>{hist.technicianName} ({hist.technicianCode})</span>
                        <Badge variant={hist.status === 'ASSIGNED' ? 'success' : 'neutral'}>{hist.status}</Badge>
                      </div>
                      <div style={{ color: 'var(--text-muted)', marginTop: '2px' }}>
                        Assigned: {formatDate(hist.assignedAt)}
                        {hist.isOverride && <span style={{ color: 'var(--color-warning-solid)', marginLeft: '6px' }}>(Supervisor Override)</span>}
                      </div>
                      {hist.overrideReason && (
                        <div style={{ fontStyle: 'italic', marginTop: '2px', color: 'var(--text-muted)' }}>
                          Reason: {hist.overrideReason}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Service Visit Report Section */}
            <div className="card" style={{ padding: 'var(--space-4)', border: scheduleReportDetail ? '1px solid var(--color-brand)' : undefined }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 'var(--space-2)' }}>
                <div style={{ fontSize: 'var(--text-xs)', fontWeight: 700, color: 'var(--text-muted)' }}>
                  SERVICE VISIT REPORT & COMPLETION
                </div>
                {scheduleReportDetail && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                    <Badge variant={scheduleReportDetail.status === 'VERIFIED' ? 'success' : 'neutral'}>
                      {scheduleReportDetail.status === 'VERIFIED' ? 'Verified' : scheduleReportDetail.status === 'SUBMITTED' ? 'Pending Verification' : scheduleReportDetail.status}
                    </Badge>
                    <Badge variant={scheduleReportDetail.primaryOutcome === 'COMPLETED' ? 'success' : scheduleReportDetail.primaryOutcome === 'PENDING_PARTS' ? 'warning' : 'danger'}>
                      {scheduleReportDetail.primaryOutcome.replace('_', ' ')}
                    </Badge>
                  </div>
                )}
              </div>

              {isLoadingReportDetail ? (
                <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>Checking report status...</div>
              ) : scheduleReportDetail ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-2)', fontSize: 'var(--text-sm)' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
                    <div>
                      <strong>Report Number:</strong>{' '}
                      <span style={{ fontFamily: 'monospace', fontWeight: 700, color: 'var(--color-brand)' }}>
                        #{scheduleReportDetail.reportNumber}
                      </span>
                    </div>
                    <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                      {scheduleReportDetail.status === 'SUBMITTED' && (
                        <Button
                          variant="primary"
                          size="sm"
                          isLoading={isVerifyingReport}
                          onClick={() => void handleVerifyScheduleReport(scheduleReportDetail.id)}
                        >
                          <CheckCircle2 style={{ width: '14px', height: '14px' }} className="mr-1" />
                          Verify Report
                        </Button>
                      )}
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => setReportToPrint(scheduleReportDetail)}
                      >
                        <Printer style={{ width: '14px', height: '14px' }} className="mr-1" />
                        Print / PDF
                      </Button>
                    </div>
                  </div>

                  <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
                    Reported Date: {formatDate(scheduleReportDetail.serviceDate)} ({scheduleReportDetail.startTime || ''} – {scheduleReportDetail.endTime || ''})
                  </div>

                  {scheduleReportDetail.workDescription && (
                    <div style={{ fontSize: 'var(--text-xs)', backgroundColor: 'var(--bg-canvas)', padding: 'var(--space-2)', borderRadius: 'var(--radius-sm)' }}>
                      <strong>Summary:</strong> {scheduleReportDetail.workDescription}
                    </div>
                  )}

                  {scheduleReportDetail.followUpScheduleId && (
                    <div style={{ fontSize: 'var(--text-xs)', color: 'var(--color-brand)', fontWeight: 600 }}>
                      Follow-up Revisit Scheduled: #{scheduleReportDetail.followUpScheduleNumber || scheduleReportDetail.followUpScheduleId}
                    </div>
                  )}
                </div>
              ) : (
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
                    No service visit report recorded yet.
                  </div>
                  {(detailSchedule.technicianId || detailSchedule.status === 'ASSIGNED' || detailSchedule.status === 'IN_PROGRESS' || detailSchedule.status === 'COMPLETED') && (
                    <Button
                      variant="primary"
                      size="sm"
                      onClick={() => {
                        setScheduleForReport(detailSchedule);
                        setIsReportModalOpen(true);
                      }}
                    >
                      <FileText style={{ width: '14px', height: '14px' }} className="mr-1" />
                      Create Visit Report
                    </Button>
                  )}
                </div>
              )}
            </div>

            {/* Actions Footer in Drawer */}
            <div style={{ display: 'flex', gap: 'var(--space-2)', justifyContent: 'flex-end', paddingTop: 'var(--space-2)' }}>
              {detailSchedule.status !== 'CANCELLED' && detailSchedule.status !== 'COMPLETED' && (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => openRescheduleModal(detailSchedule)}
                >
                  <Calendar style={{ width: '14px', height: '14px' }} />
                  Reschedule
                </Button>
              )}

              {detailSchedule.status !== 'CANCELLED' && detailSchedule.status !== 'COMPLETED' && (
                <Button
                  variant="danger"
                  size="sm"
                  onClick={() => openCancelModal(detailSchedule)}
                >
                  <XCircle style={{ width: '14px', height: '14px' }} />
                  Cancel
                </Button>
              )}
            </div>
          </div>
        )}
      </Drawer>

      {/* 10. Service Visit Report Modal */}
      {scheduleForReport && (
        <ServiceVisitReportModal
          isOpen={isReportModalOpen}
          onClose={() => {
            setIsReportModalOpen(false);
            setScheduleForReport(null);
          }}
          schedule={scheduleForReport}
          onSuccess={() => {
            fetchSchedules();
            if (selectedScheduleId) {
              openDetailDrawer(selectedScheduleId);
            }
          }}
        />
      )}

      {/* 11. Service Visit Report Print View */}
      {reportToPrint && (
        <ServiceReportPrintView
          report={reportToPrint}
          onClose={() => setReportToPrint(null)}
        />
      )}
    </div>
  );
};

export default ServiceScheduleManagement;
