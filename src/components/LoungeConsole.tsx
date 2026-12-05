import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { io, type Socket } from 'socket.io-client';
import {
  ArrowUp,
  Check,
  Copy,
  Disc3,
  FastForward,
  Lock,
  MessageSquare,
  Pause,
  Play,
  Plus,
  Send,
  ShieldAlert,
  Sparkles,
  Swords,
  Unlock,
  UserMinus,
  Users,
  Volume2,
  VolumeX,
} from 'lucide-react';
import type {
  AiSegueResult,
  CamelotKey,
  ChatMessagePayload,
  LoungeRuntimeState,
  SentimentSummary,
  SocketEnvelope,
  Track,
  UserProfile,
} from '../../shared/types';
import { api, ApiError, getAccessToken, type ValidSeguePreview } from '../lib/apiClient';
import { TrackArtwork } from './TrackArtwork';

interface LoungeConsoleProps {
  loungeId: string;
  user: UserProfile;
  tracks: Track[];
  onLoungeEnded: () => void;
  onOpenLoungeModal: () => void;
}

function formatTime(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  const mins = Math.floor(s / 60);
  const secs = s % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

function checkClientHarmonicMatch(
  current: Track | undefined,
  candidate: Track | undefined,
  tolerancePct: number
): { compatible: boolean; label: string } {
  if (!current || !candidate) return { compatible: false, label: 'Unknown' };
  const bpm = current.acoustic.bpm;
  const cBpm = candidate.acoustic.bpm;
  const diffs = [
    Math.abs(cBpm - bpm) / bpm,
    Math.abs(cBpm - bpm * 0.5) / (bpm * 0.5),
    Math.abs(cBpm - bpm * 2) / (bpm * 2),
  ];
  const bpmOk = Math.min(...diffs) * 100 <= tolerancePct + 0.001;

  const parse = (k: CamelotKey) => ({
    num: Number(k.slice(0, -1)),
    letter: k.slice(-1),
  });
  const a = parse(current.acoustic.camelotKey);
  const b = parse(candidate.acoustic.camelotKey);
  let keyRel = 'Key Clash';
  let keyOk = false;
  if (current.acoustic.camelotKey === candidate.acoustic.camelotKey) {
    keyRel = `Identical ${b.num}${b.letter}`;
    keyOk = true;
  } else if (a.num === b.num && a.letter !== b.letter) {
    keyRel = `Relative ${b.num}${b.letter}`;
    keyOk = true;
  } else if (a.letter === b.letter && (Math.abs(a.num - b.num) === 1 || Math.abs(a.num - b.num) === 11)) {
    keyRel = `Adjacent ${b.num}${b.letter}`;
    keyOk = true;
  }

  if (!keyOk) return { compatible: false, label: keyRel };
  if (!bpmOk) return { compatible: false, label: `BPM > ±${tolerancePct}%` };
  return { compatible: true, label: keyRel };
}

export function LoungeConsole({
  loungeId,
  user,
  tracks,
  onLoungeEnded,
  onOpenLoungeModal,
}: LoungeConsoleProps) {
  const tracksById = useMemo(() => new Map(tracks.map((t) => [t.id, t])), [tracks]);

  const [state, setState] = useState<LoungeRuntimeState | null>(null);
  const [messages, setMessages] = useState<ChatMessagePayload[]>([]);
  const [connected, setConnected] = useState(false);
  const [latencyMs, setLatencyMs] = useState<number | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [copiedCode, setCopiedCode] = useState(false);

  // Playback local tick synced to server timestamp
  const [localElapsed, setLocalElapsed] = useState(0);

  // AI DJ Segue & Q&A state
  const [validSegues, setValidSegues] = useState<ValidSeguePreview[]>([]);
  const [lastSegue, setLastSegue] = useState<AiSegueResult | null>(null);
  const [segueLoading, setSegueLoading] = useState(false);
  const [segueError, setSegueError] = useState<string | null>(null);

  const [qaInput, setQaInput] = useState('');
  const [qaLoading, setQaLoading] = useState(false);
  const [qaResult, setQaResult] = useState<{
    question: string;
    answer: string;
    sourceEvents: string[];
    grounded: boolean;
    latencyMs: number;
  } | null>(null);
  const [qaError, setQaError] = useState<string | null>(null);

  // Queue & Soundclash controls
  const [enqueueTrackId, setEnqueueTrackId] = useState('');
  const [soundclashTrackId, setSoundclashTrackId] = useState('');
  const [battleCountdown, setBattleCountdown] = useState<number | null>(null);

  // Chat & Presence controls
  const [chatInput, setChatInput] = useState('');
  const [typingUsers, setTypingUsers] = useState<string[]>([]);
  const [rightTab, setRightTab] = useState<'chat' | 'presence'>('chat');

  const socketRef = useRef<Socket | null>(null);
  const chatScrollRef = useRef<HTMLDivElement | null>(null);
  const onLoungeEndedRef = useRef(onLoungeEnded);

  useEffect(() => {
    onLoungeEndedRef.current = onLoungeEnded;
  }, [onLoungeEnded]);

  const currentTrack = state ? tracksById.get(state.currentTrackId) : undefined;

  const isHostOrCoDj = useMemo(() => {
    if (!state) return user.role === 'host' || user.role === 'co_dj' || user.role === 'admin';
    if (user.role === 'admin' || user.id === state.hostUserId || user.id === state.actingHostUserId) {
      return true;
    }
    const me = state.participants.find((p) => p.userId === user.id);
    return me?.roomRole === 'host' || me?.roomRole === 'co_dj' || user.role === 'co_dj';
  }, [state, user]);

  const isHost = useMemo(() => {
    if (!state) return user.role === 'host' || user.role === 'admin';
    return user.role === 'admin' || user.id === state.hostUserId || user.id === state.actingHostUserId;
  }, [state, user]);

  const refreshSegueCandidates = useCallback(async () => {
    try {
      const res = await api.getSegueCandidates(loungeId);
      setValidSegues(res.validSegues);
    } catch {
      // Ignore transient errors while switching rooms
    }
  }, [loungeId]);

  // Connect Socket.io Gateway for this Lounge
  useEffect(() => {
    if (!getAccessToken()) return;

    // Reset transient UI state when switching to a different Lounge
    setState(null);
    setMessages([]);
    setLastSegue(null);
    setSegueError(null);
    setQaResult(null);
    setQaError(null);
    setValidSegues([]);
    setTypingUsers([]);
    setSyncError(null);

    const socket = io({
      path: '/socket.io',
      auth: (cb) => cb({ token: getAccessToken() }),
      transports: ['websocket', 'polling'],
      reconnection: true,
      reconnectionAttempts: 10,
      reconnectionDelay: 800,
    });
    socketRef.current = socket;

    const joinRoom = () => {
      socket.emit(
        'lounge.join',
        { loungeId },
        (res: { ok?: boolean; error?: string; state?: LoungeRuntimeState; chatHistory?: ChatMessagePayload[] }) => {
          if (!res?.ok) {
            setSyncError(res?.error || 'Unable to join Lounge.');
            return;
          }
          if (res.state) {
            setState(res.state);
            setLocalElapsed(res.state.playbackElapsedSeconds);
            if (res.state.pendingSegue) setLastSegue(res.state.pendingSegue);
          }
          if (res.chatHistory) {
            setMessages(res.chatHistory);
          }
        }
      );
    };

    socket.on('connect', () => {
      setConnected(true);
      setSyncError(null);
      joinRoom();
      socket.emit('lounge.sync.ping', { clientSentAt: Date.now(), loungeId });
    });

    socket.on('disconnect', () => {
      setConnected(false);
    });

    socket.on('connect_error', (err) => {
      setConnected(false);
      setSyncError(err.message || 'WebSocket connection error.');
    });

    socket.on(
      'lounge.state.sync',
      (env: SocketEnvelope<{ state: LoungeRuntimeState; chatHistory?: ChatMessagePayload[] }>) => {
        if (env.loungeId !== loungeId) return;
        setState(env.payload.state);
        setLocalElapsed(env.payload.state.playbackElapsedSeconds);
        if (env.payload.state.pendingSegue) {
          setLastSegue(env.payload.state.pendingSegue);
        }
        if (env.payload.chatHistory) {
          setMessages(env.payload.chatHistory);
        }
      }
    );

    socket.on(
      'lounge.queue.update',
      (env: SocketEnvelope<{ queue: LoungeRuntimeState['queue']; currentTrackId?: string }>) => {
        if (env.loungeId !== loungeId) return;
        setState((prev) =>
          prev
            ? {
                ...prev,
                queue: env.payload.queue,
                currentTrackId: env.payload.currentTrackId ?? prev.currentTrackId,
              }
            : prev
        );
      }
    );

    socket.on(
      'lounge.presence.update',
      (
        env: SocketEnvelope<{
          participants: LoungeRuntimeState['participants'];
          hostDisconnected: boolean;
          queueFrozen: boolean;
          actingHostUserId: string;
        }>
      ) => {
        if (env.loungeId !== loungeId) return;
        setState((prev) =>
          prev
            ? {
                ...prev,
                participants: env.payload.participants,
                hostDisconnected: env.payload.hostDisconnected,
                queueFrozen: env.payload.queueFrozen,
                actingHostUserId: env.payload.actingHostUserId,
              }
            : prev
        );
      }
    );

    socket.on('lounge.chat.message', (env: SocketEnvelope<ChatMessagePayload>) => {
      if (env.loungeId !== loungeId) return;
      // Idempotent message append (prevents duplicates on reconnect)
      setMessages((prev) =>
        prev.some((m) => m.messageId === env.payload.messageId) ? prev : [...prev, env.payload]
      );
    });

    socket.on(
      'lounge.chat.reaction',
      (env: SocketEnvelope<{ messageId: string; emoji: string }>) => {
        if (env.loungeId !== loungeId) return;
        setMessages((prev) =>
          prev.map((m) => {
            if (m.messageId !== env.payload.messageId) return m;
            return {
              ...m,
              reactions: {
                ...m.reactions,
                [env.payload.emoji]: (m.reactions[env.payload.emoji] ?? 0) + 1,
              },
            };
          })
        );
      }
    );

    socket.on('lounge.sentiment.score', (env: SocketEnvelope<SentimentSummary>) => {
      if (env.loungeId !== loungeId) return;
      setState((prev) => (prev ? { ...prev, sentiment: env.payload } : prev));
    });

    socket.on(
      'lounge.soundclash.open',
      (env: SocketEnvelope<{ soundclash: LoungeRuntimeState['soundclash'] }>) => {
        if (env.loungeId !== loungeId) return;
        setState((prev) => (prev ? { ...prev, soundclash: env.payload.soundclash } : prev));
      }
    );

    socket.on(
      'lounge.soundclash.update',
      (env: SocketEnvelope<{ soundclash: LoungeRuntimeState['soundclash'] }>) => {
        if (env.loungeId !== loungeId) return;
        setState((prev) => (prev ? { ...prev, soundclash: env.payload.soundclash } : prev));
      }
    );

    socket.on(
      'lounge.soundclash.resolved',
      (
        env: SocketEnvelope<{
          soundclash: LoungeRuntimeState['soundclash'];
          queue: LoungeRuntimeState['queue'];
        }>
      ) => {
        if (env.loungeId !== loungeId) return;
        setState((prev) =>
          prev
            ? { ...prev, soundclash: env.payload.soundclash, queue: env.payload.queue }
            : prev
        );
      }
    );

    socket.on(
      'lounge.ai.dj_announcement',
      (env: SocketEnvelope<{ segueResult?: AiSegueResult }>) => {
        if (env.loungeId !== loungeId) return;
        if (env.payload.segueResult) {
          setLastSegue(env.payload.segueResult);
        }
      }
    );

    socket.on(
      'lounge.typing',
      (env: SocketEnvelope<{ displayName: string; isTyping: boolean }>) => {
        if (env.loungeId !== loungeId) return;
        setTypingUsers((prev) => {
          if (env.payload.isTyping) {
            return prev.includes(env.payload.displayName)
              ? prev
              : [...prev, env.payload.displayName];
          }
          return prev.filter((name) => name !== env.payload.displayName);
        });
      }
    );

    socket.on('lounge.sync.pong', (env: SocketEnvelope<{ clientSentAt: number }>) => {
      const rtt = Math.max(1, Date.now() - env.payload.clientSentAt);
      setLatencyMs(rtt);
    });

    socket.on('lounge.ended', () => {
      onLoungeEndedRef.current();
    });

    socket.on('lounge.removed', (env: SocketEnvelope<{ reason?: string }>) => {
      if (env.loungeId !== loungeId) return;
      setState(null);
      setSyncError(env.payload?.reason || 'You have been removed from this Lounge by the Host.');
    });

    const pingInterval = setInterval(() => {
      if (socket.connected) {
        socket.emit('lounge.sync.ping', { clientSentAt: Date.now(), loungeId });
      }
    }, 10000);

    return () => {
      clearInterval(pingInterval);
      socket.disconnect();
      socketRef.current = null;
    };
  }, [loungeId]);

  // Refresh valid harmonic segue previews whenever current track, queue, or sentiment shifts
  useEffect(() => {
    if (!state) return;
    void refreshSegueCandidates();
  }, [state?.currentTrackId, state?.queue.length, state?.sentiment.rollingScore, refreshSegueCandidates]);

  // Smooth 1s playback progress & Soundclash countdown ticker
  useEffect(() => {
    const timer = setInterval(() => {
      setLocalElapsed((prev) => {
        if (!state || !state.isPlaying || !currentTrack) return prev;
        return Math.min(currentTrack.durationSeconds, prev + 1);
      });
      if (state?.soundclash.status === 'open' && state.soundclash.closesAt) {
        const remaining = Math.max(0, Math.ceil((state.soundclash.closesAt - Date.now()) / 1000));
        setBattleCountdown(remaining);
      } else {
        setBattleCountdown(null);
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [state?.isPlaying, state?.soundclash.status, state?.soundclash.closesAt, currentTrack]);

  // Scroll chat container internally without shifting main page scroll
  useEffect(() => {
    const el = chatScrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messages.length]);

  const showNotice = (msg: string) => {
    setActionNotice(msg);
    setTimeout(() => setActionNotice((cur) => (cur === msg ? null : cur)), 3500);
  };

  // ---- Interactive Handlers ----

  const handleCopyInvite = () => {
    if (!state) return;
    navigator.clipboard?.writeText(state.inviteCode).catch(() => {});
    setCopiedCode(true);
    setTimeout(() => setCopiedCode(false), 1800);
  };

  const handleVoteTrack = (trackId: string) => {
    socketRef.current?.emit(
      'lounge.queue.vote',
      { trackId },
      (res: { ok?: boolean; error?: string }) => {
        if (!res?.ok && res?.error) showNotice(res.error);
      }
    );
  };

  const handlePromoteTrack = (trackId: string) => {
    socketRef.current?.emit(
      'lounge.queue.promote',
      { trackId },
      (res: { ok?: boolean; error?: string }) => {
        if (!res?.ok && res?.error) showNotice(res.error);
      }
    );
  };

  const handleEnqueueTrack = (e: React.FormEvent) => {
    e.preventDefault();
    if (!enqueueTrackId) return;
    socketRef.current?.emit(
      'lounge.queue.enqueue',
      { trackId: enqueueTrackId },
      (res: { ok?: boolean; error?: string }) => {
        if (!res?.ok && res?.error) {
          showNotice(res.error);
        } else {
          setEnqueueTrackId('');
        }
      }
    );
  };

  const handleTransport = (action: 'play' | 'pause' | 'seek_outro') => {
    socketRef.current?.emit(
      'lounge.transport',
      { action },
      (res: { ok?: boolean; error?: string }) => {
        if (!res?.ok && res?.error) showNotice(res.error);
      }
    );
  };

  const handleTriggerSegue = async () => {
    if (!state || !currentTrack) return;
    setSegueLoading(true);
    setSegueError(null);
    try {
      const result = await api.triggerAiSegue(loungeId, {
        currentTrackId: state.currentTrackId,
        currentTs: localElapsed,
        candidateTrackIds: state.queue.map((q) => q.trackId),
        currentSentimentScore: state.sentiment.rollingScore,
        apply: true,
      });
      setLastSegue(result);
    } catch (err) {
      setSegueError(err instanceof ApiError ? err.message : 'AI DJ segue generation failed.');
    } finally {
      setSegueLoading(false);
    }
  };

  const handleAskAi = async (e: React.FormEvent) => {
    e.preventDefault();
    const q = qaInput.trim();
    if (!q) return;
    setQaLoading(true);
    setQaError(null);
    try {
      const res = await api.askAiQuestion(loungeId, q);
      setQaResult({
        question: q,
        answer: res.answer,
        sourceEvents: res.sourceEvents,
        grounded: res.grounded,
        latencyMs: res.latencyMs,
      });
      setQaInput('');
    } catch (err) {
      setQaError(err instanceof ApiError ? err.message : 'Unable to reach AI DJ Q&A.');
    } finally {
      setQaLoading(false);
    }
  };

  const handleSendChat = (e: React.FormEvent) => {
    e.preventDefault();
    const body = chatInput.trim();
    if (!body) return;
    socketRef.current?.emit('lounge.typing', { isTyping: false });
    socketRef.current?.emit(
      'lounge.chat.send',
      { body },
      (res: { ok?: boolean; error?: string }) => {
        if (!res?.ok && res?.error) {
          showNotice(res.error);
        } else {
          setChatInput('');
        }
      }
    );
  };

  const handleSubmitSoundclash = (e: React.FormEvent) => {
    e.preventDefault();
    if (!soundclashTrackId) return;
    socketRef.current?.emit(
      'lounge.soundclash.submit',
      { trackId: soundclashTrackId },
      (res: { ok?: boolean; error?: string }) => {
        if (!res?.ok && res?.error) {
          showNotice(res.error);
        } else {
          setSoundclashTrackId('');
        }
      }
    );
  };

  const handleOpenBattle = () => {
    socketRef.current?.emit(
      'lounge.soundclash.open',
      { durationSeconds: 45 },
      (res: { ok?: boolean; error?: string }) => {
        if (!res?.ok && res?.error) showNotice(res.error);
      }
    );
  };

  const handleVoteBattle = (trackId: string) => {
    socketRef.current?.emit(
      'lounge.soundclash.vote',
      { trackId },
      (res: { ok?: boolean; error?: string }) => {
        if (!res?.ok && res?.error) showNotice(res.error);
      }
    );
  };

  const handleResolveBattle = () => {
    socketRef.current?.emit(
      'lounge.soundclash.resolve',
      {},
      (res: { ok?: boolean; error?: string }) => {
        if (!res?.ok && res?.error) showNotice(res.error);
      }
    );
  };

  const handleModerate = (
    action: 'mute' | 'unmute' | 'remove' | 'lock' | 'unlock' | 'promote_codj' | 'transfer_host',
    targetUserId?: string
  ) => {
    socketRef.current?.emit(
      'lounge.moderate',
      { action, targetUserId },
      (res: { ok?: boolean; error?: string }) => {
        if (!res?.ok && res?.error) showNotice(res.error);
      }
    );
  };

  const handleEndSession = async () => {
    try {
      await api.endLounge(loungeId);
      onLoungeEnded();
    } catch (err) {
      showNotice(err instanceof ApiError ? err.message : 'Unable to end session.');
    }
  };

  if (!state || !currentTrack) {
    return (
      <div className="max-w-7xl mx-auto px-6 py-12">
        <div className="bg-[#13161B] border border-white/8 rounded-xl p-8 text-center space-y-3">
          {syncError ? (
            <>
              <p className="text-sm text-red-300">{syncError}</p>
              <button
                type="button"
                onClick={onOpenLoungeModal}
                className="px-4 py-2 text-xs font-semibold rounded-lg bg-[#1DB954] text-[#05130A]"
              >
                Create or Join Another Lounge
              </button>
            </>
          ) : (
            <p className="text-sm text-slate-400">Connecting to live DJ Lounge state...</p>
          )}
        </div>
      </div>
    );
  }

  const progressPct = Math.min(100, (localElapsed / Math.max(1, currentTrack.durationSeconds)) * 100);
  const trackEnded = localElapsed >= Math.max(1, currentTrack.durationSeconds);
  const inOutroWindow = currentTrack.durationSeconds - localElapsed <= 20;

  const availableToEnqueue = tracks.filter(
    (t) => t.id !== state.currentTrackId && !state.queue.some((q) => q.trackId === t.id)
  );
  const activeSoundclashCandidates =
    state.soundclash.status === 'resolved' ? [] : state.soundclash.candidates;
  const availableForSoundclash = tracks.filter(
    (t) =>
      t.id !== state.currentTrackId &&
      !activeSoundclashCandidates.some((c) => c.trackId === t.id)
  );

  const sentimentPct = Math.round(state.sentiment.rollingScore * 100);
  const sentimentLabel =
    state.sentiment.rollingScore >= 0.62
      ? 'High Energy'
      : state.sentiment.rollingScore <= 0.38
      ? 'Cooling / Fatigued'
      : 'Balanced Groove';
  const sentimentTextClass =
    state.sentiment.rollingScore >= 0.62
      ? 'text-[#1DB954]'
      : state.sentiment.rollingScore <= 0.38
      ? 'text-red-400'
      : 'text-slate-200';
  const targetEnergyEstimate = Math.max(
    0.2,
    Math.min(0.95, 0.3 + state.sentiment.rollingScore * 0.6)
  ).toFixed(2);

  const totalBattleVotes = state.soundclash.candidates.reduce((sum, c) => sum + c.voteCount, 0);

  return (
    <div className="max-w-[1440px] mx-auto px-4 sm:px-6 py-5 space-y-5">
      {/* Lounge Context Bar */}
      <section className="bg-[#13161B] border border-white/8 rounded-xl px-5 py-3.5 flex flex-wrap items-center justify-between gap-4">
        <div className="min-w-0 space-y-0.5">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <h1 className="text-base sm:text-lg font-semibold text-white truncate">
              {state.name}
            </h1>
            <button
              type="button"
              onClick={handleCopyInvite}
              className="inline-flex items-center gap-1.5 text-xs font-mono text-slate-300 hover:text-white transition-colors"
              aria-label={`Copy invite code ${state.inviteCode}`}
            >
              <span>{state.inviteCode}</span>
              {copiedCode ? <Check className="w-3.5 h-3.5 text-[#1DB954]" /> : <Copy className="w-3.5 h-3.5 text-slate-400" />}
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400">
            <span>{state.vibeProfile}</span>
            <span aria-hidden="true">·</span>
            <span className="font-mono tabular-nums">BPM ±{state.settings.bpmTolerancePct}%</span>
            <span aria-hidden="true">·</span>
            <span className="font-mono tabular-nums">
              {state.participants.length}/{state.settings.maxParticipants} listeners
            </span>
            <span aria-hidden="true">·</span>
            <span className="inline-flex items-center gap-1.5">
              <span
                className={`w-1.5 h-1.5 rounded-full ${connected ? 'bg-[#1DB954]' : 'bg-amber-500'}`}
                aria-hidden="true"
              />
              <span className="font-mono tabular-nums">
                {connected
                  ? `Socket Connected${latencyMs !== null ? ` · ${latencyMs} ms` : ''}`
                  : 'Reconnecting...'}
              </span>
            </span>
          </div>
        </div>

        <div className="flex items-center gap-2.5 shrink-0">
          {isHost && (
            <>
              <button
                type="button"
                onClick={() => handleModerate(state.locked ? 'unlock' : 'lock')}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-white/10 text-slate-200 hover:bg-white/5 transition-colors whitespace-nowrap"
              >
                {state.locked ? <Unlock className="w-3.5 h-3.5" /> : <Lock className="w-3.5 h-3.5" />}
                <span>{state.locked ? 'Unlock Room' : 'Lock Room'}</span>
              </button>
              <button
                type="button"
                onClick={handleEndSession}
                className="px-3 py-1.5 text-xs font-medium rounded-lg border border-red-500/30 text-red-300 hover:bg-red-950/40 transition-colors whitespace-nowrap"
              >
                End Session
              </button>
            </>
          )}
        </div>
      </section>

      {/* Host Disconnect / Queue Freeze Deterministic Notice */}
      {state.hostDisconnected && (
        <div
          role="status"
          className="bg-amber-950/40 border border-amber-500/35 rounded-xl px-4 py-3 flex items-center gap-3 text-xs text-amber-200"
        >
          <ShieldAlert className="w-4 h-4 text-amber-400 shrink-0" />
          <span>
            {state.queueFrozen
              ? 'Host Disconnected — Queue mutations are frozen deterministically until the Host reconnects.'
              : 'Host Disconnected — An online Co-DJ has been promoted to Acting Host so curation remains live.'}
          </span>
        </div>
      )}

      {actionNotice && (
        <div
          role="alert"
          className="bg-[#1A1E25] border border-white/15 rounded-xl px-4 py-2.5 text-xs text-amber-200"
        >
          {actionNotice}
        </div>
      )}

      {/* Main 3-Column Studio Console */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
        {/* COLUMN 1 (4 cols): Now Playing Deck + AI DJ Segue & Grounded Q&A */}
        <div className="lg:col-span-4 space-y-5">
          {/* Now Playing Deck */}
          <section className="bg-[#13161B] border border-white/8 rounded-xl p-5 space-y-4">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-xs font-semibold text-slate-400 tracking-wide">Now Playing</h2>
              <span className="text-xs font-mono text-slate-400 tabular-nums">
                {inOutroWindow ? 'Outro Window Active' : currentTrack.genre}
              </span>
            </div>

            <div className="flex items-start gap-4">
              <TrackArtwork track={currentTrack} size="lg" />
              <div className="min-w-0 flex-1 space-y-1.5">
                <h3 className="text-xl font-bold text-white leading-snug truncate">
                  {currentTrack.title}
                </h3>
                <p className="text-sm text-slate-300 truncate">{currentTrack.artist}</p>
                <div className="pt-2 grid grid-cols-2 gap-y-1.5 gap-x-3 text-xs font-mono tabular-nums text-slate-300 border-t border-white/8">
                  <div>
                    <span className="text-slate-500">BPM </span>
                    <span className="text-white font-semibold">{currentTrack.acoustic.bpm}</span>
                  </div>
                  <div>
                    <span className="text-slate-500">Key </span>
                    <span className="text-[#1DB954] font-semibold">{currentTrack.acoustic.camelotKey}</span>
                  </div>
                  <div>
                    <span className="text-slate-500">Energy </span>
                    <span>{currentTrack.acoustic.energy.toFixed(2)}</span>
                  </div>
                  <div>
                    <span className="text-slate-500">Valence </span>
                    <span>{currentTrack.acoustic.valence.toFixed(2)}</span>
                  </div>
                </div>
              </div>
            </div>

            {/* Playback Timeline Transport */}
            <div className="space-y-2 pt-1">
              <div className="w-full h-1.5 bg-white/8 rounded-full overflow-hidden">
                <div
                  className={`h-full transition-all duration-300 ${
                    inOutroWindow ? 'bg-amber-500' : 'bg-[#1DB954]'
                  }`}
                  style={{ width: `${progressPct}%` }}
                />
              </div>
              <div className="flex items-center justify-between text-xs font-mono tabular-nums text-slate-400">
                <span>{formatTime(localElapsed)}</span>
                <span>-{formatTime(currentTrack.durationSeconds - localElapsed)}</span>
              </div>

              <div className="flex items-center gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => handleTransport(state.isPlaying && !trackEnded ? 'pause' : 'play')}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg bg-[#1A1E25] hover:bg-[#232933] border border-white/10 text-white transition-colors whitespace-nowrap"
                >
                  {state.isPlaying && !trackEnded ? (
                    <Pause className="w-3.5 h-3.5" />
                  ) : (
                    <Play className="w-3.5 h-3.5" />
                  )}
                  <span>{trackEnded ? 'Replay' : state.isPlaying ? 'Pause' : 'Play'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => handleTransport('seek_outro')}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg bg-[#1A1E25] hover:bg-[#232933] border border-white/10 text-slate-200 transition-colors whitespace-nowrap"
                >
                  <FastForward className="w-3.5 h-3.5" />
                  <span>Jump to Outro (-15s)</span>
                </button>
              </div>
            </div>

            {/* Indexed Track Metadata Timeline (RAG Source) */}
            <div className="pt-3 border-t border-white/8 space-y-2">
              <h3 className="text-xs font-semibold text-slate-400">
                Indexed Track Metadata Timeline
              </h3>
              {currentTrack.timeline.length === 0 ? (
                <p className="text-xs text-slate-500">No timeline annotations indexed.</p>
              ) : (
                <ul className="space-y-2">
                  {currentTrack.timeline.map((ev) => (
                    <li key={ev.id} className="text-xs leading-relaxed text-slate-300">
                      <span className="font-mono text-slate-500 tabular-nums">
                        {formatTime(ev.ts)} · {ev.id} · {ev.type.replace('_', ' ')} —{' '}
                      </span>
                      <span>{ev.text}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </section>

          {/* AI DJ Engine: Segue Selector & Conversational RAG Q&A */}
          <section className="bg-[#13161B] border border-white/8 rounded-xl p-5 space-y-4">
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <Sparkles className="w-4 h-4 text-[#1DB954]" />
                <h2 className="text-sm font-semibold text-white">AI DJ Engine</h2>
              </div>
              <button
                type="button"
                disabled={segueLoading}
                onClick={handleTriggerSegue}
                className="px-3.5 py-1.5 text-xs font-semibold rounded-lg bg-[#1DB954] hover:bg-[#1ed760] text-[#05130A] transition-colors disabled:opacity-50 whitespace-nowrap"
              >
                {segueLoading ? 'Generating Segue...' : 'Run AI DJ Segue'}
              </button>
            </div>

            {!isHostOrCoDj && (
              <p className="text-[11px] text-slate-400">
                Live segue transitions require Host or Co-DJ privileges (clicking above verifies server-side RBAC).
              </p>
            )}

            {segueError && (
              <div role="alert" className="text-xs text-red-300 bg-red-950/50 border border-red-500/30 rounded-lg px-3 py-2">
                {segueError}
              </div>
            )}

            {/* Latest AI DJ Transition Banter */}
            {lastSegue && (
              <div className="bg-[#0B0D10] border border-white/8 rounded-lg p-3.5 space-y-2">
                <div className="flex items-center justify-between text-[11px] font-mono text-slate-400 tabular-nums">
                  <span>Latest AI Transition Script</span>
                  <span>{lastSegue.latencyMs} ms</span>
                </div>
                <p className="text-sm text-white leading-relaxed">“{lastSegue.transitionScript}”</p>
                <div className="text-[11px] font-mono text-slate-400 tabular-nums flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="text-[#1DB954]">
                    {lastSegue.matchReason.camelotRelation} key
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>ΔBPM {lastSegue.matchReason.bpmDeltaPct}% ({lastSegue.matchReason.bpmMode})</span>
                  <span aria-hidden="true">·</span>
                  <span>Energy Fit {lastSegue.matchReason.energyFit}</span>
                  {lastSegue.sourceEvents.length > 0 && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>Sources: {lastSegue.sourceEvents.join(', ')}</span>
                    </>
                  )}
                </div>
              </div>
            )}

            {/* Deterministic Ranked Valid Segues Preview */}
            <div className="space-y-2">
              <div className="flex items-center justify-between text-xs text-slate-400">
                <span>Rule-Valid Segue Candidates (50/30/20 Rank)</span>
                <span className="font-mono tabular-nums">{validSegues.length} valid</span>
              </div>
              {validSegues.length === 0 ? (
                <p className="text-xs text-slate-500">
                  No queued tracks satisfy BPM &amp; Camelot rules — AI DJ will pull a harmonic match from the catalog.
                </p>
              ) : (
                <div className="divide-y divide-white/6 border-t border-b border-white/6">
                  {validSegues.slice(0, 3).map((item) => (
                    <div key={item.track.id} className="py-2 flex items-center justify-between gap-3 text-xs">
                      <div className="min-w-0">
                        <div className="text-slate-200 font-medium truncate">{item.track.title}</div>
                        <div className="text-[11px] font-mono text-slate-400 tabular-nums">
                          {item.track.acoustic.bpm} BPM · {item.track.acoustic.camelotKey} · {item.matchReason.camelotRelation} · Fit {item.matchReason.energyFit}
                        </div>
                      </div>
                      <span className="font-mono text-xs text-[#1DB954] tabular-nums shrink-0">
                        {(item.matchReason.totalScore * 100).toFixed(0)} pts
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Conversational RAG Q&A */}
            <div className="pt-3 border-t border-white/8 space-y-2.5">
              <h3 className="text-xs font-semibold text-slate-300">Ask AI DJ (Grounded Track Q&amp;A)</h3>
              <form onSubmit={handleAskAi} className="flex items-center gap-2">
                <label htmlFor="ai-qa-input" className="sr-only">
                  Ask AI DJ about the current track
                </label>
                <input
                  id="ai-qa-input"
                  type="text"
                  value={qaInput}
                  onChange={(e) => setQaInput(e.target.value)}
                  placeholder="Where is this sample from?"
                  className="flex-1 min-w-0 px-3 py-2 text-xs rounded-lg bg-[#0B0D10] border border-white/10 text-white focus:outline-none focus:border-[#1DB954]"
                />
                <button
                  type="submit"
                  disabled={qaLoading || !qaInput.trim()}
                  className="px-3.5 py-2 text-xs font-semibold rounded-lg bg-[#1A1E25] hover:bg-[#242A34] border border-white/10 text-white transition-colors disabled:opacity-50 whitespace-nowrap"
                >
                  {qaLoading ? 'Asking...' : 'Ask'}
                </button>
              </form>

              <div className="flex flex-wrap gap-2 text-[11px]">
                <button
                  type="button"
                  onClick={() => setQaInput('Where is the sample in this track from?')}
                  className="text-slate-400 hover:text-white underline decoration-white/20 underline-offset-2"
                >
                  Sample origin?
                </button>
                <span className="text-slate-600" aria-hidden="true">·</span>
                <button
                  type="button"
                  onClick={() => setQaInput('What gear or studio trivia is noted for this track?')}
                  className="text-slate-400 hover:text-white underline decoration-white/20 underline-offset-2"
                >
                  Studio trivia?
                </button>
                <span className="text-slate-600" aria-hidden="true">·</span>
                <button
                  type="button"
                  onClick={() => setQaInput('What Grammy award did this track win in 2024?')}
                  className="text-slate-400 hover:text-white underline decoration-white/20 underline-offset-2"
                >
                  Test ungrounded hedge
                </button>
              </div>

              {qaError && (
                <div role="alert" className="text-xs text-red-300 bg-red-950/50 border border-red-500/30 rounded-lg px-3 py-2">
                  {qaError}
                </div>
              )}

              {qaResult && (
                <div className="bg-[#0B0D10] border border-white/8 rounded-lg p-3 space-y-1.5 text-xs">
                  <p className="text-slate-200 leading-relaxed">{qaResult.answer}</p>
                  <div className="text-[11px] font-mono text-slate-400 tabular-nums">
                    {qaResult.grounded
                      ? `Grounded · Citations: ${qaResult.sourceEvents.join(', ') || 'Track acoustic profile'}`
                      : 'Ungrounded query · Declined without fabrication'}
                    {' · '}
                    {qaResult.latencyMs} ms
                  </div>
                </div>
              )}
            </div>
          </section>
        </div>

        {/* COLUMN 2 (4 cols): Next Up Dynamic Queue + Soundclash Battle Stage */}
        <div className="lg:col-span-4 space-y-5">
          {/* Next Up Queue */}
          <section className="bg-[#13161B] border border-white/8 rounded-xl p-5 space-y-4">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Disc3 className="w-4 h-4 text-slate-400" />
                <h2 className="text-sm font-semibold text-white">Next Up Queue</h2>
              </div>
              <span className="text-xs font-mono text-slate-400 tabular-nums">
                {state.queue.length} queued
              </span>
            </div>

            {state.queue.length === 0 ? (
              <div className="py-8 text-center text-xs text-slate-400 border border-dashed border-white/10 rounded-lg">
                The Next Up queue is empty. Add a track below to continue the set.
              </div>
            ) : (
              <ol className="divide-y divide-white/8">
                {state.queue.map((item, idx) => {
                  const track = tracksById.get(item.trackId);
                  if (!track) return null;
                  const compat = checkClientHarmonicMatch(
                    currentTrack,
                    track,
                    state.settings.bpmTolerancePct
                  );
                  const userVoted = item.voters.includes(user.id);

                  return (
                    <li key={item.entryId} className="py-3 first:pt-0 last:pb-0 flex items-center gap-3">
                      <span className="w-6 text-xs font-mono text-slate-500 tabular-nums shrink-0">
                        #{idx + 1}
                      </span>
                      <TrackArtwork track={track} size="sm" />
                      <div className="min-w-0 flex-1">
                        <div className="text-sm font-medium text-white truncate">
                          {track.title}
                        </div>
                        <div className="text-xs text-slate-400 truncate">
                          {track.artist}
                          {item.source === 'soundclash' ? ' · Soundclash Winner' : ''}
                        </div>
                        <div className="text-[11px] font-mono tabular-nums mt-0.5 flex flex-wrap items-center gap-x-1.5">
                          <span className="text-slate-300">{track.acoustic.bpm} BPM</span>
                          <span className="text-slate-600" aria-hidden="true">·</span>
                          <span className="text-slate-300">{track.acoustic.camelotKey}</span>
                          <span className="text-slate-600" aria-hidden="true">·</span>
                          <span className={compat.compatible ? 'text-[#1DB954]' : 'text-amber-400'}>
                            {compat.label}
                          </span>
                        </div>
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0">
                        {isHostOrCoDj && idx > 0 && (
                          <button
                            type="button"
                            onClick={() => handlePromoteTrack(track.id)}
                            aria-label={`Promote ${track.title} to Next Up #1`}
                            title="Promote to #1"
                            className="px-2 py-1.5 text-[11px] font-medium rounded-md border border-white/10 text-slate-300 hover:text-white hover:bg-white/5 transition-colors"
                          >
                            Top
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={state.queueFrozen}
                          onClick={() => handleVoteTrack(track.id)}
                          aria-label={`Upvote ${track.title}`}
                          aria-pressed={userVoted}
                          className={`inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-mono tabular-nums rounded-md border transition-colors disabled:opacity-40 ${
                            userVoted
                              ? 'bg-[#1DB954]/15 border-[#1DB954]/50 text-[#1DB954]'
                              : 'bg-[#0B0D10] border-white/10 text-slate-300 hover:text-white hover:border-white/25'
                          }`}
                        >
                          <ArrowUp className="w-3.5 h-3.5" />
                          <span>{item.voteCount}</span>
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ol>
            )}

            {/* Add Track to Queue */}
            {availableToEnqueue.length > 0 && (
              <form onSubmit={handleEnqueueTrack} className="pt-3 border-t border-white/8 flex items-center gap-2">
                <label htmlFor="enqueue-select" className="sr-only">
                  Add track to queue
                </label>
                <select
                  id="enqueue-select"
                  value={enqueueTrackId}
                  onChange={(e) => setEnqueueTrackId(e.target.value)}
                  className="flex-1 min-w-0 px-3 py-2 text-xs rounded-lg bg-[#0B0D10] border border-white/10 text-slate-200 focus:outline-none focus:border-[#1DB954]"
                >
                  <option value="">Add catalog track to queue...</option>
                  {availableToEnqueue.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.title} — {t.artist} ({t.acoustic.bpm} BPM · {t.acoustic.camelotKey})
                    </option>
                  ))}
                </select>
                <button
                  type="submit"
                  disabled={!enqueueTrackId || state.queueFrozen}
                  aria-label="Add selected track to queue"
                  className="inline-flex items-center gap-1 px-3 py-2 text-xs font-medium rounded-lg bg-[#1A1E25] hover:bg-[#232933] border border-white/10 text-white disabled:opacity-40 whitespace-nowrap"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Add</span>
                </button>
              </form>
            )}
          </section>

          {/* Soundclash Battle Stage */}
          <section className="bg-[#13161B] border border-white/8 rounded-xl p-5 space-y-4">
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <Swords className="w-4 h-4 text-amber-400" />
                <h2 className="text-sm font-semibold text-white">Soundclash Stage</h2>
              </div>
              <span className="text-xs font-mono tabular-nums text-slate-400">
                {state.soundclash.status === 'open' && battleCountdown !== null
                  ? `Voting Open · ${battleCountdown}s`
                  : state.soundclash.status === 'collecting'
                  ? `Collecting (${state.soundclash.candidates.length}/4)`
                  : state.soundclash.status === 'resolved'
                  ? 'Battle Resolved'
                  : 'Standby'}
              </span>
            </div>

            {!state.settings.soundclashEnabled ? (
              <p className="text-xs text-slate-500">
                Soundclash battles are disabled in this Lounge’s settings.
              </p>
            ) : (
              <>
                {state.soundclash.candidates.length === 0 ? (
                  <p className="text-xs text-slate-400 leading-relaxed">
                    Submit 2 to 4 candidate tracks to challenge for the Next Up #1 slot. Listeners vote live and the winner splices straight to the top of the queue.
                  </p>
                ) : (
                  <div className="space-y-2.5">
                    {state.soundclash.candidates.map((cand) => {
                      const track = tracksById.get(cand.trackId);
                      if (!track) return null;
                      const sharePct =
                        totalBattleVotes > 0 ? Math.round((cand.voteCount / totalBattleVotes) * 100) : 0;
                      const voted = cand.voters.includes(user.id);
                      const isWinner =
                        state.soundclash.status === 'resolved' &&
                        state.soundclash.winningTrackId === cand.trackId;

                      return (
                        <div
                          key={cand.candidateId}
                          className={`p-3 rounded-lg border ${
                            isWinner
                              ? 'bg-[#1DB954]/10 border-[#1DB954]/40'
                              : 'bg-[#0B0D10] border-white/8'
                          } space-y-2`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div className="min-w-0">
                              <div className="text-xs font-semibold text-white truncate">
                                {track.title}
                                {isWinner ? ' — Winner' : ''}
                              </div>
                              <div className="text-[11px] text-slate-400 font-mono tabular-nums">
                                {track.acoustic.bpm} BPM · {track.acoustic.camelotKey} · by {cand.submittedByName}
                              </div>
                            </div>
                            {state.soundclash.status === 'open' && (
                              <button
                                type="button"
                                onClick={() => handleVoteBattle(cand.trackId)}
                                aria-pressed={voted}
                                className={`px-3 py-1.5 text-xs font-medium rounded-md border transition-colors whitespace-nowrap ${
                                  voted
                                    ? 'bg-[#1DB954] border-[#1DB954] text-[#05130A] font-semibold'
                                    : 'bg-[#1A1E25] border-white/10 text-slate-200 hover:border-white/25'
                                }`}
                              >
                                {voted ? 'Voted' : 'Vote'}
                              </button>
                            )}
                          </div>
                          <div className="flex items-center gap-2">
                            <div className="flex-1 h-1.5 bg-white/8 rounded-full overflow-hidden">
                              <div
                                className={`h-full transition-all duration-300 ${
                                  isWinner ? 'bg-[#1DB954]' : 'bg-amber-500'
                                }`}
                                style={{ width: `${sharePct}%` }}
                              />
                            </div>
                            <span className="text-[11px] font-mono tabular-nums text-slate-300 w-16 text-right">
                              {cand.voteCount} ({sharePct}%)
                            </span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}

                {/* Submit candidate form (when not currently open; resolved battles reset on next submission) */}
                {state.soundclash.status !== 'open' &&
                  (state.soundclash.status === 'resolved' || state.soundclash.candidates.length < 4) && (
                  <form onSubmit={handleSubmitSoundclash} className="flex items-center gap-2">
                    <label htmlFor="soundclash-select" className="sr-only">
                      Submit track to Soundclash
                    </label>
                    <select
                      id="soundclash-select"
                      value={soundclashTrackId}
                      onChange={(e) => setSoundclashTrackId(e.target.value)}
                      className="flex-1 min-w-0 px-3 py-2 text-xs rounded-lg bg-[#0B0D10] border border-white/10 text-slate-200 focus:outline-none focus:border-[#1DB954]"
                    >
                      <option value="">Submit track to Soundclash...</option>
                      {availableForSoundclash.map((t) => (
                        <option key={t.id} value={t.id}>
                          {t.title} — {t.artist} ({t.acoustic.bpm} BPM · {t.acoustic.camelotKey})
                        </option>
                      ))}
                    </select>
                    <button
                      type="submit"
                      disabled={!soundclashTrackId || state.queueFrozen}
                      className="px-3.5 py-2 text-xs font-medium rounded-lg bg-[#1A1E25] hover:bg-[#232933] border border-white/10 text-white disabled:opacity-40 whitespace-nowrap"
                    >
                      Submit
                    </button>
                  </form>
                )}

                {/* Host / Co-DJ Battle Lifecycle Actions */}
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  {state.soundclash.status === 'collecting' &&
                    state.soundclash.candidates.length >= 2 && (
                      <button
                        type="button"
                        onClick={handleOpenBattle}
                        className="px-3.5 py-2 text-xs font-semibold rounded-lg bg-amber-500 hover:bg-amber-400 text-[#140D02] transition-colors whitespace-nowrap"
                      >
                        Open Timed Battle (45s)
                      </button>
                    )}
                  {state.soundclash.status === 'open' && (
                    <button
                      type="button"
                      onClick={handleResolveBattle}
                      className="px-3.5 py-2 text-xs font-semibold rounded-lg bg-[#1DB954] hover:bg-[#1ed760] text-[#05130A] transition-colors whitespace-nowrap"
                    >
                      Resolve Battle &amp; Splice Winner
                    </button>
                  )}
                </div>
              </>
            )}
          </section>
        </div>

        {/* COLUMN 3 (4 cols): Rolling Sentiment Engine + Live Chat & Presence */}
        <div className="lg:col-span-4 space-y-5">
          {/* Live Rolling Sentiment Engine */}
          <section className="bg-[#13161B] border border-white/8 rounded-xl p-5 space-y-3.5">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-white">Live Room Sentiment</h2>
              <span className={`text-xs font-semibold ${sentimentTextClass}`}>
                {sentimentLabel}
              </span>
            </div>

            <div className="flex items-center justify-between gap-3">
              <div className="font-mono text-2xl font-bold text-white tabular-nums whitespace-nowrap shrink-0">
                {state.sentiment.rollingScore.toFixed(2)}
                <span className="text-xs font-normal text-slate-500"> / 1.00</span>
              </div>
              <div className="text-[11px] font-mono text-slate-400 tabular-nums text-right leading-snug">
                <div>Trend: {state.sentiment.trend}</div>
                <div>Target Energy {targetEnergyEstimate}</div>
              </div>
            </div>

            <div className="w-full h-2 bg-white/8 rounded-full overflow-hidden">
              <div
                className={`h-full transition-all duration-300 ${
                  state.sentiment.rollingScore >= 0.62
                    ? 'bg-[#1DB954]'
                    : state.sentiment.rollingScore <= 0.38
                    ? 'bg-red-500'
                    : 'bg-slate-400'
                }`}
                style={{ width: `${sentimentPct}%` }}
              />
            </div>

            <div className="flex items-center justify-between text-xs font-mono text-slate-400 tabular-nums">
              <span>+{state.sentiment.counts.positive} pos</span>
              <span>{state.sentiment.counts.neutral} neu</span>
              <span>-{state.sentiment.counts.negative} neg</span>
              <span>{state.sentiment.windowSeconds}s window</span>
            </div>
          </section>

          {/* Chat & Presence Panel */}
          <section className="bg-[#13161B] border border-white/8 rounded-xl p-5 flex flex-col h-[540px]">
            <div className="flex items-center justify-between gap-3 pb-3 border-b border-white/8">
              <div className="flex items-center gap-1 p-0.5 bg-[#0B0D10] rounded-lg border border-white/8">
                <button
                  type="button"
                  onClick={() => setRightTab('chat')}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md transition-colors ${
                    rightTab === 'chat' ? 'bg-[#1A1E25] text-white' : 'text-slate-400 hover:text-white'
                  }`}
                >
                  <MessageSquare className="w-3.5 h-3.5" />
                  <span>Room Chat</span>
                </button>
                <button
                  type="button"
                  onClick={() => setRightTab('presence')}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md transition-colors ${
                    rightTab === 'presence' ? 'bg-[#1A1E25] text-white' : 'text-slate-400 hover:text-white'
                  }`}
                >
                  <Users className="w-3.5 h-3.5" />
                  <span className="tabular-nums">Presence ({state.participants.length})</span>
                </button>
              </div>
            </div>

            {rightTab === 'chat' ? (
              <>
                <div ref={chatScrollRef} className="flex-1 overflow-y-auto py-3 space-y-3 pr-1">
                  {messages.length === 0 ? (
                    <p className="text-xs text-slate-500 text-center py-10">
                      Chat messages update the rolling room sentiment score in real time.
                    </p>
                  ) : (
                    messages.map((msg) => {
                      const isAi = msg.msgType === 'dj_announcement' || msg.msgType === 'ai_answer';
                      const isSys = msg.msgType === 'system';

                      return (
                        <div
                          key={msg.messageId}
                          className={`rounded-lg p-3 text-xs space-y-1 ${
                            isAi
                              ? 'bg-[#1DB954]/8 border border-[#1DB954]/25'
                              : isSys
                              ? 'bg-amber-950/30 border border-amber-500/25'
                              : 'bg-[#0B0D10] border border-white/6'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className={`font-semibold ${isAi ? 'text-[#1DB954]' : 'text-slate-200'}`}>
                              {msg.displayName}
                            </span>
                            <span className="font-mono text-[10px] text-slate-500 tabular-nums">
                              {msg.msgType === 'chat'
                                ? `${msg.sentimentBucket} (${msg.sentimentScore >= 0 ? '+' : ''}${msg.sentimentScore.toFixed(2)})`
                                : msg.msgType.replace('_', ' ')}
                            </span>
                          </div>
                          <p className="text-slate-200 leading-relaxed break-words">{msg.body}</p>
                          {msg.sourceEvents && msg.sourceEvents.length > 0 && (
                            <div className="text-[10px] font-mono text-slate-400">
                              Grounded in: {msg.sourceEvents.join(', ')}
                            </div>
                          )}
                          {msg.msgType === 'chat' && (
                            <div className="flex items-center gap-2 pt-1">
                              {['🔥', '⚡', '🙌'].map((emoji) => (
                                <button
                                  key={emoji}
                                  type="button"
                                  onClick={() =>
                                    socketRef.current?.emit('lounge.chat.react', {
                                      messageId: msg.messageId,
                                      emoji,
                                    })
                                  }
                                  aria-label={`React ${emoji}`}
                                  className="text-[11px] text-slate-400 hover:text-white transition-colors font-mono tabular-nums"
                                >
                                  {emoji} {msg.reactions[emoji] ? msg.reactions[emoji] : ''}
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>

                {typingUsers.length > 0 && (
                  <p className="text-[11px] text-slate-400 pb-1">
                    {typingUsers.join(', ')} typing...
                  </p>
                )}

                <form onSubmit={handleSendChat} className="pt-3 border-t border-white/8 flex items-center gap-2">
                  <label htmlFor="chat-composer" className="sr-only">
                    Send message to lounge chat
                  </label>
                  <input
                    id="chat-composer"
                    type="text"
                    value={chatInput}
                    onChange={(e) => {
                      setChatInput(e.target.value);
                      socketRef.current?.emit('lounge.typing', { isTyping: e.target.value.length > 0 });
                    }}
                    placeholder="Send chat message (shapes live sentiment)..."
                    className="flex-1 min-w-0 px-3 py-2 text-xs rounded-lg bg-[#0B0D10] border border-white/10 text-white focus:outline-none focus:border-[#1DB954]"
                  />
                  <button
                    type="submit"
                    disabled={!chatInput.trim()}
                    aria-label="Send chat message"
                    className="p-2 rounded-lg bg-[#1DB954] hover:bg-[#1ed760] text-[#05130A] disabled:opacity-40 transition-colors"
                  >
                    <Send className="w-4 h-4" />
                  </button>
                </form>
              </>
            ) : (
              <div className="flex-1 overflow-y-auto py-3 space-y-2.5">
                {state.participants.map((member) => {
                  const isSelf = member.userId === user.id;
                  return (
                    <div
                      key={member.userId}
                      className="p-3 rounded-lg bg-[#0B0D10] border border-white/8 flex items-center justify-between gap-3"
                    >
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-white truncate">
                          {member.displayName} {isSelf ? '(You)' : ''}
                        </div>
                        <div className="text-[11px] font-mono text-slate-400">
                          {member.roomRole}
                          {member.muted ? ' · Muted' : ''}
                        </div>
                      </div>

                      {!isSelf && isHostOrCoDj && (
                        <div className="flex items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            onClick={() =>
                              handleModerate(member.muted ? 'unmute' : 'mute', member.userId)
                            }
                            aria-label={`${member.muted ? 'Unmute' : 'Mute'} ${member.displayName}`}
                            className="p-1.5 rounded-md border border-white/10 text-slate-300 hover:text-white hover:bg-white/5"
                          >
                            {member.muted ? <Volume2 className="w-3.5 h-3.5" /> : <VolumeX className="w-3.5 h-3.5" />}
                          </button>
                          {isHost && member.roomRole === 'listener' && (
                            <button
                              type="button"
                              onClick={() => handleModerate('promote_codj', member.userId)}
                              className="px-2 py-1 text-[11px] rounded-md border border-white/10 text-slate-300 hover:text-white hover:bg-white/5"
                            >
                              Co-DJ
                            </button>
                          )}
                          {isHost && (
                            <button
                              type="button"
                              onClick={() => handleModerate('remove', member.userId)}
                              aria-label={`Remove ${member.displayName}`}
                              className="p-1.5 rounded-md border border-red-500/30 text-red-300 hover:bg-red-950/40"
                            >
                              <UserMinus className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
