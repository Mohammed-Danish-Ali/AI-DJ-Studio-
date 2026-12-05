import { useCallback, useEffect, useState } from 'react';
import { LogOut, Plus } from 'lucide-react';
import type { Track } from '../shared/types';
import { api, isValidAuthSession, setApiTokens, type AuthSession } from './lib/apiClient';
import { AuthGate } from './components/AuthGate';
import { LoungeConsole } from './components/LoungeConsole';
import { DashboardView } from './components/DashboardView';
import { CatalogAdminView } from './components/CatalogAdminView';
import { CreateLoungeModal } from './components/CreateLoungeModal';

type AppView = 'lounge' | 'dashboard' | 'catalog';

export default function App() {
  const [session, setSession] = useState<AuthSession | null>(null);
  const [view, setView] = useState<AppView>('lounge');
  const [tracks, setTracks] = useState<Track[]>([]);
  const [activeLoungeId, setActiveLoungeId] = useState<string>('lg_77120');
  const [loungeModalOpen, setLoungeModalOpen] = useState(false);

  const handleAuthenticated = useCallback((authSession: AuthSession) => {
    if (!isValidAuthSession(authSession)) {
      return;
    }
    setApiTokens(
      {
        accessToken: authSession.accessToken,
        refreshToken: authSession.refreshToken,
      },
      (refreshed) => {
        if (isValidAuthSession(refreshed)) {
          setSession(refreshed);
        }
      }
    );
    setSession(authSession);
  }, []);

  // Optional ?autostart=1 support for direct studio console entry
  useEffect(() => {
    if (session?.user) return;
    const params = new URLSearchParams(window.location.search);
    if (params.get('autostart') === '1') {
      api
        .login('host@aidj.studio', 'HostDemo2026!')
        .then(handleAuthenticated)
        .catch(() => {});
    }
  }, [session, handleAuthenticated]);

  // Load track catalog & ensure an active lounge is selected on authentication
  useEffect(() => {
    if (!session?.user) return;
    api
      .listTracks()
      .then((res) => setTracks(res.tracks))
      .catch(() => {});

    api
      .listLounges()
      .then((res) => {
        const live = res.lounges.find((l) => l.status === 'live');
        if (live) {
          setActiveLoungeId(live.id);
        }
      })
      .catch(() => {});
  }, [session]);

  const handleSignOut = async () => {
    try {
      await api.logout();
    } catch {
      // Ignore network errors on sign out
    }
    setApiTokens(null);
    setSession(null);
    setView('lounge');
    setLoungeModalOpen(false);
    setActiveLoungeId('lg_77120');
  };

  const handleLoungeEnded = useCallback(() => {
    setView('dashboard');
    api
      .listLounges()
      .then((res) => {
        const nextLive = res.lounges.find((l) => l.status === 'live');
        if (nextLive) {
          setActiveLoungeId(nextLive.id);
        }
      })
      .catch(() => {});
  }, []);

  const handleOpenLoungeModal = useCallback(() => {
    setLoungeModalOpen(true);
  }, []);

  if (!session || !session.user) {
    return <AuthGate onAuthenticated={handleAuthenticated} />;
  }

  return (
    <div className="min-h-screen bg-[#0B0D10] text-[#F1F5F9] flex flex-col">
      {/* Strict 3-Zone Top Bar Contract */}
      <header className="sticky top-0 z-40 h-16 px-3 sm:px-6 bg-[#0B0D10]/95 backdrop-blur border-b border-white/8 flex items-center justify-between gap-2 sm:gap-6 overflow-x-hidden">
        {/* Zone 1: Single text wordmark */}
        <button
          type="button"
          onClick={() => setView('lounge')}
          className="font-display text-base sm:text-lg font-bold tracking-tight text-white whitespace-nowrap shrink-0"
        >
          AI DJ Studio
        </button>

        {/* Zone 2: Clean single-line text navigation links */}
        <nav aria-label="Primary studio navigation" className="flex items-center gap-3 sm:gap-6 text-xs sm:text-sm font-medium min-w-0">
          <button
            type="button"
            onClick={() => setView('lounge')}
            className={`whitespace-nowrap shrink-0 pb-0.5 transition-colors ${
              view === 'lounge'
                ? 'text-white border-b-2 border-[#1DB954]'
                : 'text-slate-400 hover:text-white'
            }`}
          >
            Lounge
          </button>
          <button
            type="button"
            onClick={() => setView('dashboard')}
            className={`whitespace-nowrap shrink-0 pb-0.5 transition-colors ${
              view === 'dashboard'
                ? 'text-white border-b-2 border-[#1DB954]'
                : 'text-slate-400 hover:text-white'
            }`}
          >
            Dashboard
          </button>
          <button
            type="button"
            onClick={() => setView('catalog')}
            className={`whitespace-nowrap shrink-0 pb-0.5 transition-colors ${
              view === 'catalog'
                ? 'text-white border-b-2 border-[#1DB954]'
                : 'text-slate-400 hover:text-white'
            }`}
          >
            Catalog<span className="hidden sm:inline"> &amp; Admin</span>
          </button>
        </nav>

        {/* Zone 3: Primary CTA + Quiet Account Sign Out */}
        <div className="flex items-center gap-2 sm:gap-3 shrink-0">
          <button
            type="button"
            onClick={() => setLoungeModalOpen(true)}
            className="inline-flex items-center gap-1.5 px-2.5 sm:px-3.5 py-2 text-xs font-semibold rounded-lg bg-[#1DB954] hover:bg-[#1ed760] text-[#05130A] transition-colors whitespace-nowrap shrink-0"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>New<span className="hidden sm:inline"> Lounge</span></span>
          </button>
          <button
            type="button"
            onClick={handleSignOut}
            aria-label={`Sign out ${session.user.displayName}`}
            title={`${session.user.displayName} (${session.user.role}) — Sign out`}
            className="inline-flex items-center gap-1.5 px-2 py-2 text-xs text-slate-400 hover:text-white transition-colors whitespace-nowrap shrink-0"
          >
            <span className="hidden md:inline max-w-[140px] truncate">{session.user.displayName}</span>
            <LogOut className="w-3.5 h-3.5" />
          </button>
        </div>
      </header>

      <main className="flex-1">
        {view === 'lounge' && (
          <LoungeConsole
            loungeId={activeLoungeId}
            user={session.user}
            tracks={tracks}
            onLoungeEnded={handleLoungeEnded}
            onOpenLoungeModal={handleOpenLoungeModal}
          />
        )}

        {view === 'dashboard' && (
          <DashboardView
            onJoinLounge={(id) => {
              setActiveLoungeId(id);
              setView('lounge');
            }}
            onOpenLoungeModal={handleOpenLoungeModal}
          />
        )}

        {view === 'catalog' && (
          <CatalogAdminView
            user={session.user}
            tracks={tracks}
            onTrackCreated={(created) => setTracks((prev) => [...prev, created])}
          />
        )}
      </main>

      <CreateLoungeModal
        open={loungeModalOpen}
        onClose={() => setLoungeModalOpen(false)}
        user={session.user}
        tracks={tracks}
        onLoungeCreated={(id) => {
          setActiveLoungeId(id);
          setView('lounge');
        }}
        onJoinByCode={(id) => {
          setActiveLoungeId(id);
          setView('lounge');
        }}
      />
    </div>
  );
}
