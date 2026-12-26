import { useState, useEffect, useSyncExternalStore } from 'react';
import { technicianApi, TechUser } from '@/services/technicianApi';
import { TechnicianLogin } from './TechnicianLogin';
import { TechnicianLayout } from '@/layouts/TechnicianLayout';
import { TechnicianDashboard } from './TechnicianDashboard';
import { TechnicianServiceReportForm } from './TechnicianServiceReportForm';
import { TechnicianProfile } from './TechnicianProfile';
import { TechnicianAnalytics } from './TechnicianAnalytics';
import { SignOutWarning, UnsentOnSignOut } from './SignOutWarning';
import {
  countUnsentDrafts,
  deleteExpiredDrafts,
  hasSaveFailed,
  onSaveHealth,
  saveOpenDrafts,
} from '@/utils/reportDraftStore';
import { listWaitingReports } from '@/utils/reportOutbox';
import { clearSavedJobs, deleteOldSavedJobs } from '@/utils/savedJobs';
import { ApiError } from '@/services/api/client';
import { useConnection } from './useConnection';
import { useReportSender } from './useReportSender';
import { ConnectionNotice } from './ConnectionNotice';
import { WaitingReports } from './WaitingReports';
import { Button } from '@/components/ui/Button';
import { Modal } from '@/components/ui/Modal';
import { mainButton, touchTarget } from './reportStyles';

export interface TechnicianPortalProps {
  onSwitchToAdmin: () => void;
}

type TechTab = 'jobs' | 'analytics' | 'completed' | 'profile' | 'report';

function readTechTabFromUrl(): TechTab {
  if (typeof window === 'undefined') return 'jobs';
  const params = new URLSearchParams(window.location.search);
  const jobId = params.get('techJobId');
  const tab = params.get('techTab');
  if (jobId && tab === 'report') return 'report';
  if (tab === 'analytics' || tab === 'completed' || tab === 'profile' || tab === 'jobs') {
    return tab;
  }
  return 'jobs';
}

function readTechJobIdFromUrl(): string | null {
  if (typeof window === 'undefined') return null;
  return new URLSearchParams(window.location.search).get('techJobId');
}

export function TechnicianPortal({ onSwitchToAdmin }: TechnicianPortalProps) {
  const [token, setToken] = useState<string | null>(technicianApi.getToken());
  const [tech, setTech] = useState<TechUser | null>(technicianApi.getStoredTech());
  const [currentTab, setCurrentTab] = useState<TechTab>(readTechTabFromUrl);
  const [activeScheduleId, setActiveScheduleId] = useState<string | null>(readTechJobIdFromUrl);
  const [unsent, setUnsent] = useState<UnsentOnSignOut | null>(null);

  /** Where the technician was going when the open report could not be saved. */
  const [leaving, setLeaving] = useState<{ go: () => void } | null>(null);

  const connected = useConnection();
  const sender = useReportSender(token && tech ? tech.id : null, connected);
  const saveFailed = useSyncExternalStore(onSaveHealth, hasSaveFailed);

  useEffect(() => {
    // Drafts older than 14 days go. A phone without storage has none.
    deleteExpiredDrafts().catch(() => {});
    void deleteOldSavedJobs();
    // Signed out already ("remember me" off, tab closed): nobody's jobs stay.
    if (!technicianApi.getToken()) void clearSavedJobs();
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined' || !token) return;
    const url = new URL(window.location.href);
    url.searchParams.set('techTab', currentTab);
    if (currentTab === 'report' && activeScheduleId) {
      url.searchParams.set('techJobId', activeScheduleId);
    } else {
      url.searchParams.delete('techJobId');
    }
    window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
  }, [token, currentTab, activeScheduleId]);

  useEffect(() => {
    if (!token) return;

    technicianApi
      .getProfile()
      .then((profile) => {
        setTech(profile);
      })
      .catch((error: unknown) => {
        // Only the server refusing the sign-in ends it. No answer, half an answer or a broken server say nothing.
        if (!(error instanceof ApiError) || (error.statusCode !== 401 && error.statusCode !== 403)) return;
        technicianApi.clearSession();
        void clearSavedJobs();
        setToken(null);
        setTech(null);
      });
  }, [token]);

  /** Asks first when leaving the open report would drop what was typed. */
  const leaveForm = (go: () => void) => {
    if (currentTab !== 'report' || !hasSaveFailed()) return go();
    void saveOpenDrafts().then(({ unsaved }) => (unsaved ? setLeaving({ go }) : go()));
  };
  const openReport = (scheduleId: string) => {
    setActiveScheduleId(scheduleId);
    setCurrentTab('report');
  };

  const handleLoginSuccess = () => {
    setToken(technicianApi.getToken());
    const signedIn = technicianApi.getStoredTech();
    setTech(signedIn);
    // Someone whose session ended without a sign-out left their saved jobs behind.
    void clearSavedJobs(signedIn?.id);
    setCurrentTab('jobs');
  };

  // Signing out never deletes a draft. It warns first when a report is not sent.
  const requestSignOut = async () => {
    const open = await saveOpenDrafts();
    const onlyInPage = tech ? (await listWaitingReports(tech.id)).some((r) => r.onlyInMemory) : false;
    const unsaved = open.unsaved || onlyInPage;
    const count = tech ? await countUnsentDrafts(tech.id).catch(() => 0) : 0;
    if (count === 0 && !unsaved) signOut();
    else setUnsent({ count: Math.max(count, 1), unsaved });
  };

  const signOut = () => {
    setUnsent(null);
    technicianApi.clearSession();
    void clearSavedJobs();
    setToken(null);
    setTech(null);
    setCurrentTab('jobs');
    setActiveScheduleId(null);
  };

  if (!token || !tech) {
    return (
      <TechnicianLogin
        onLoginSuccess={handleLoginSuccess}
        onSwitchToAdmin={onSwitchToAdmin}
      />
    );
  }

  return (
    <TechnicianLayout
      activeTab={currentTab === 'report' ? 'jobs' : currentTab}
      onTabChange={(tab) =>
        leaveForm(() => {
          setCurrentTab(tab);
          setActiveScheduleId(null);
        })
      }
      onLogout={() => void requestSignOut()}
      tech={tech}
      onTechChange={(updated) => setTech(updated)}
      notice={
        <ConnectionNotice
          connected={connected}
          saved={!saveFailed && !sender.reports.some((r) => r.onlyInMemory)}
        />
      }
    >
      <WaitingReports
        // The open job's report is shown by its form.
        reports={sender.reports.filter((r) => currentTab !== 'report' || r.scheduleId !== activeScheduleId)}
        sent={sender.sent}
        sending={sender.sending}
        onSendNow={(scheduleId) => void sender.sendNow(scheduleId)}
        onOpen={(scheduleId) => leaveForm(() => openReport(scheduleId))}
        onRemove={(scheduleId) => void sender.remove(scheduleId)}
        onSignIn={signOut}
        onDismissSent={sender.dismissSent}
      />
      {currentTab === 'report' && activeScheduleId ? (
        <TechnicianServiceReportForm
          key={activeScheduleId}
          scheduleId={activeScheduleId}
          onSignIn={signOut}
          onBack={() =>
            leaveForm(() => {
              setActiveScheduleId(null);
              setCurrentTab('jobs');
            })
          }
          onSuccess={() => {
            setActiveScheduleId(null);
            setCurrentTab('jobs');
            // The tick is at the top.
            window.scrollTo?.({ top: 0 });
          }}
        />
      ) : currentTab === 'profile' ? (
        <TechnicianProfile
          onLogout={() => void requestSignOut()}
          onBackToJobs={() => setCurrentTab('jobs')}
        />
      ) : currentTab === 'analytics' ? (
        <TechnicianAnalytics />
      ) : (
        <TechnicianDashboard
          filterTab={currentTab === 'completed' ? 'completed' : 'jobs'}
          onStartReport={openReport}
        />
      )}
      <Modal
        isOpen={leaving !== null}
        onClose={() => setLeaving(null)}
        title="Leave without saving?"
        maxWidth="440px"
        footer={
          <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'flex-end', gap: '8px' }}>
            <Button type="button" autoFocus style={mainButton} onClick={() => setLeaving(null)}>
              Stay here
            </Button>
            <Button
              type="button"
              variant="outline"
              style={touchTarget}
              onClick={() => {
                setLeaving(null);
                leaving?.go();
              }}
            >
              Leave anyway
            </Button>
          </div>
        }
      >
        <p style={{ margin: 0, fontSize: '14px' }}>
          What you typed could not be saved on this phone. If you leave now, it is lost.
        </p>
      </Modal>
      <SignOutWarning unsent={unsent} onStay={() => setUnsent(null)} onSignOut={signOut} />
    </TechnicianLayout>
  );
}
