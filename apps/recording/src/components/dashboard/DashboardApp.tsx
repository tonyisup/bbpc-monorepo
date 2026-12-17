'use client';

import { useEffect, useState, useSyncExternalStore } from 'react';
import { isTauri } from '@tauri-apps/api/core';
import { CaretRightIcon, CaretLeftIcon, StarIcon } from '@phosphor-icons/react';
import '../studio/studio.css';
import { SessionProvider } from '@/components/SessionProvider';
import { AudioProvider } from '@/components/AudioProvider';
import { PresenceProvider } from '@/components/PresenceProvider';
import { DashboardHeader } from '@/components/DashboardHeader';
import { SounderBoard } from '@/components/SounderBoard';
import { FavoritesSidebar } from '@/components/FavoritesSidebar';
import { NotesPanel } from '@/components/NotesPanel';
import { EditCuePanel } from '@/components/EditCuePanel';
import { SegmentPanel } from '@/components/SegmentPanel';
import { ExportBar } from '@/components/ExportBar';
import { useSession } from '@/components/SessionProvider';
import type { SessionRole, SessionStatus } from '@/lib/sessions/types';

type Tab = 'favorites' | 'sounders' | 'notes' | 'edit' | 'segments';

const TABS: { id: Tab; label: string }[] = [
  { id: 'sounders', label: 'Sounders' },
  { id: 'notes', label: 'Notes' },
  { id: 'edit', label: 'Edit Cues' },
  { id: 'segments', label: 'Segments' },
];

interface DashboardAppProps {
  sessionId: string;
  inviteUrl: string | null;
  episode: string;
  date: string;
  hostName: string;
  participantClientId: string;
  participantAccessToken: string;
  participantRole: SessionRole;
  initialStatus: SessionStatus;
  initialEndedAt: string | null;
}

const subscribe = () => () => {};
const studioView = () => isTauri() || new URLSearchParams(location.search).get('studio') === '1';

function DashboardContent() {
  const [activeTab, setActiveTab] = useState<Tab>('sounders');
  const [collapsed, setCollapsed] = useState(false);
  const { toManifest, sessionStatus, endedAt, participantRole, sessionId } = useSession();
  const desktop = useSyncExternalStore(subscribe, studioView, () => false);
  const studio = desktop && participantRole === 'owner';
  const Tools = studio ? 'section' : 'main';
  useEffect(() => {
    if (studio && isTauri()) {
      try { localStorage.setItem('bbpc-last-studio', sessionId); } catch { /* Optional shortcut. */ }
    }
  }, [sessionId, studio]);
  const sessionEnded = sessionStatus === 'ended';

  return (
    <div className={studio ? 'studio' : 'flex flex-col h-screen'} data-collapsed={collapsed}>
      <DashboardHeader studio={studio} />
      {sessionEnded && !studio && (
        <div className="px-6 py-2 border-b border-[var(--warning)]/30 bg-[var(--warning)]/10 text-xs text-[var(--warning)]">
          Session ended{endedAt ? ` at ${endedAt.replace('T', ' ').slice(0, 19)} UTC` : ''}.{participantRole === 'owner' && ' Export remains available.'}
        </div>
      )}

      <div className="studio-dock flex flex-1 overflow-hidden">
        {studio && <button className="studio-toggle" aria-label={collapsed ? 'Show tools' : 'Hide tools'}
          onClick={() => setCollapsed(!collapsed)}>{collapsed ? <CaretLeftIcon /> : <CaretRightIcon />}</button>}
        {!studio && <aside className="w-56 shrink-0 border-r border-[var(--card-border)] overflow-hidden hidden lg:flex flex-col bg-[var(--card-bg)]">
          <FavoritesSidebar />
        </aside>}

        <Tools className="flex-1 flex flex-col overflow-hidden">
          <nav className="flex border-b border-[var(--card-border)] bg-[var(--card-bg)]">
            {studio && <button aria-label="Favorites" title="Favorites" aria-pressed={activeTab === 'favorites'}
              onClick={() => setActiveTab('favorites')}><StarIcon size={15} /></button>}
            {TABS.map(tab => (
              <button
                key={tab.id} aria-pressed={tab.id === activeTab}
                onClick={() => setActiveTab(tab.id)}
                className={`px-5 py-2.5 text-sm font-medium transition-colors ${
                  activeTab === tab.id
                    ? 'text-white border-b-2 border-[var(--accent)]'
                    : 'text-[var(--muted)] hover:text-[var(--foreground)]'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </nav>

          <div className="studio-panel flex-1 overflow-hidden">
            {activeTab === 'favorites' && <FavoritesSidebar />}
            {activeTab === 'sounders' && <SounderBoard />}
            {activeTab === 'notes' && <NotesPanel />}
            {activeTab === 'edit' && <EditCuePanel />}
            {activeTab === 'segments' && <SegmentPanel />}
          </div>
        </Tools>
      </div>

      {participantRole === 'owner' && <ExportBar manifest={toManifest()} studio={studio} />}
    </div>
  );
}

export function DashboardApp({
  sessionId,
  inviteUrl,
  episode,
  date,
  hostName,
  participantClientId,
  participantAccessToken,
  participantRole,
  initialStatus,
  initialEndedAt,
}: DashboardAppProps) {
  return (
    <PresenceProvider
      sessionId={sessionId}
      clientId={participantClientId}
      accessToken={participantAccessToken}
    >
      <AudioProvider>
        <SessionProvider
          sessionId={sessionId}
          inviteUrl={inviteUrl}
          episode={episode}
          date={date}
          hostName={hostName}
          participantClientId={participantClientId}
          participantAccessToken={participantAccessToken}
          participantRole={participantRole}
          initialStatus={initialStatus}
          initialEndedAt={initialEndedAt}
        >
          <DashboardContent />
        </SessionProvider>
      </AudioProvider>
    </PresenceProvider>
  );
}
