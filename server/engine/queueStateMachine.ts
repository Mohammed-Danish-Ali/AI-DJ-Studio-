import type {
  AiSegueResult,
  LoungeRuntimeState,
  LoungeSettings,
  PresenceMember,
  QueueItemState,
  SoundclashCandidateState,
  Track,
} from '../../shared/types';
import { evaluateCamelotRelation, evaluateBpmCompatibility } from './acousticMatcher';

export const POSITION_STEP = 1000;

export function createInitialLoungeState(params: {
  loungeId: string;
  name: string;
  inviteCode: string;
  hostUserId: string;
  vibeProfile: string;
  seedTrackId: string;
  initialQueueTrackIds: string[];
  settings: LoungeSettings;
  createdAt?: string;
}): LoungeRuntimeState {
  const now = Date.now();
  const queue: QueueItemState[] = params.initialQueueTrackIds
    .filter((id) => id !== params.seedTrackId)
    .map((trackId, index) => ({
      entryId: `qe_${params.loungeId}_${index + 1}`,
      trackId,
      position: (index + 1) * POSITION_STEP,
      voteCount: 0,
      voters: [],
      addedByUserId: params.hostUserId,
      source: 'seed',
    }));

  return {
    loungeId: params.loungeId,
    name: params.name,
    inviteCode: params.inviteCode,
    hostUserId: params.hostUserId,
    actingHostUserId: params.hostUserId,
    vibeProfile: params.vibeProfile,
    status: 'live',
    locked: false,
    hostDisconnected: false,
    queueFrozen: false,
    currentTrackId: params.seedTrackId,
    playbackStartedAt: now,
    playbackElapsedSeconds: 0,
    isPlaying: true,
    playedTrackIds: [params.seedTrackId],
    queue,
    soundclash: {
      battleId: null,
      status: 'idle',
      candidates: [],
      openedAt: null,
      closesAt: null,
      winningTrackId: null,
      resolvedAt: null,
    },
    sentiment: {
      rollingScore: 0.5,
      windowSeconds: 60,
      sampleSize: 0,
      trend: 'steady',
      counts: { positive: 0, neutral: 0, negative: 0 },
    },
    participants: [],
    settings: params.settings,
    pendingSegue: null,
    createdAt: params.createdAt ?? new Date(now).toISOString(),
    endedAt: null,
  };
}

/**
 * Re-sorts the Next Up queue deterministically by (voteCount DESC, position ASC, trackId ASC)
 * and reassigns clean sparse integer positions (increments of 1000).
 * Guarantees identical final order under any sequence of concurrent votes.
 */
export function sortAndAssignSparsePositions(queue: QueueItemState[]): QueueItemState[] {
  const sorted = [...queue].sort((a, b) => {
    if (b.voteCount !== a.voteCount) return b.voteCount - a.voteCount;
    if (a.position !== b.position) return a.position - b.position;
    return a.trackId.localeCompare(b.trackId);
  });

  return sorted.map((item, idx) => ({
    ...item,
    position: (idx + 1) * POSITION_STEP,
  }));
}

export interface MutationResult<T = LoungeRuntimeState> {
  ok: boolean;
  error?: string;
  state: T;
}

/**
 * Atomically records or toggles an upvote for a queued track and re-sorts server-side.
 */
export function applyQueueUpvote(
  state: LoungeRuntimeState,
  userId: string,
  trackId: string
): MutationResult {
  if (state.status === 'ended') {
    return { ok: false, error: 'Lounge session has ended.', state };
  }
  if (state.queueFrozen) {
    return { ok: false, error: 'Queue mutations are frozen while the Host is disconnected.', state };
  }

  const target = state.queue.find((q) => q.trackId === trackId);
  if (!target) {
    return { ok: false, error: 'Track is not currently in the Next Up queue.', state };
  }

  const alreadyVoted = target.voters.includes(userId);
  const updatedQueue = state.queue.map((item) => {
    if (item.trackId !== trackId) return item;
    const voters = alreadyVoted
      ? item.voters.filter((id) => id !== userId)
      : [...item.voters, userId];
    return {
      ...item,
      voters,
      voteCount: voters.length,
    };
  });

  const reordered = sortAndAssignSparsePositions(updatedQueue);

  return {
    ok: true,
    state: {
      ...state,
      queue: reordered,
    },
  };
}

/**
 * Adds a track to the end of the Next Up queue using sparse integer positioning.
 */
export function enqueueTrack(
  state: LoungeRuntimeState,
  trackId: string,
  addedByUserId: string,
  source: QueueItemState['source'] = 'user'
): MutationResult {
  if (state.status === 'ended') {
    return { ok: false, error: 'Lounge session has ended.', state };
  }
  if (state.queueFrozen) {
    return { ok: false, error: 'Queue mutations are frozen while the Host is disconnected.', state };
  }
  if (state.currentTrackId === trackId) {
    return { ok: false, error: 'Track is already Now Playing.', state };
  }
  if (state.queue.some((q) => q.trackId === trackId)) {
    return { ok: false, error: 'Track is already in the Next Up queue.', state };
  }

  const maxPos = state.queue.reduce((max, item) => Math.max(max, item.position), 0);
  const entry: QueueItemState = {
    entryId: `qe_${state.loungeId}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    trackId,
    position: maxPos + POSITION_STEP,
    voteCount: 0,
    voters: [],
    addedByUserId,
    source,
  };

  return {
    ok: true,
    state: {
      ...state,
      queue: [...state.queue, entry],
    },
  };
}

/**
 * Host / Co-DJ manual override to promote a track directly to slot #1 in Next Up.
 */
export function promoteTrackToTop(state: LoungeRuntimeState, trackId: string): MutationResult {
  if (state.status === 'ended') {
    return { ok: false, error: 'Lounge session has ended.', state };
  }
  const target = state.queue.find((q) => q.trackId === trackId);
  if (!target) {
    return { ok: false, error: 'Track not found in Next Up queue.', state };
  }

  const rest = state.queue.filter((q) => q.trackId !== trackId);
  const newOrder = [target, ...rest].map((item, idx) => ({
    ...item,
    position: (idx + 1) * POSITION_STEP,
  }));

  return {
    ok: true,
    state: {
      ...state,
      queue: newOrder,
    },
  };
}

/**
 * Applies a segue transition: moves the selected track to Now Playing, removes it from Next Up,
 * appends it to playedTrackIds, and resets playback progress.
 */
export function applySegueTransition(
  state: LoungeRuntimeState,
  selectedTrackId: string,
  segueResult?: AiSegueResult
): MutationResult {
  if (state.status === 'ended') {
    return { ok: false, error: 'Lounge session has ended.', state };
  }

  const remainingQueue = state.queue
    .filter((q) => q.trackId !== selectedTrackId)
    .map((item, idx) => ({
      ...item,
      position: (idx + 1) * POSITION_STEP,
    }));

  const now = Date.now();
  return {
    ok: true,
    state: {
      ...state,
      currentTrackId: selectedTrackId,
      playbackStartedAt: now,
      playbackElapsedSeconds: 0,
      isPlaying: true,
      playedTrackIds: [...state.playedTrackIds, selectedTrackId],
      queue: remainingQueue,
      pendingSegue: segueResult ?? null,
    },
  };
}

/**
 * Soundclash Step 1: Any listener submits a candidate track (max 4 candidates per battle).
 */
export function submitSoundclashCandidate(
  state: LoungeRuntimeState,
  trackId: string,
  userId: string,
  displayName: string
): MutationResult {
  if (state.status === 'ended') {
    return { ok: false, error: 'Lounge session has ended.', state };
  }
  if (!state.settings.soundclashEnabled) {
    return { ok: false, error: 'Soundclash battles are disabled for this Lounge.', state };
  }
  if (state.queueFrozen) {
    return { ok: false, error: 'Queue mutations are frozen while the Host is disconnected.', state };
  }
  if (state.soundclash.status === 'open') {
    return { ok: false, error: 'A Soundclash battle is already active. Wait for voting to finish.', state };
  }
  if (state.currentTrackId === trackId) {
    return { ok: false, error: 'Cannot submit the currently playing track to Soundclash.', state };
  }

  const baseCandidates =
    state.soundclash.status === 'resolved' ? [] : state.soundclash.candidates;

  if (baseCandidates.length >= 4) {
    return { ok: false, error: 'Maximum of 4 candidates reached for this Soundclash.', state };
  }
  if (baseCandidates.some((c) => c.trackId === trackId)) {
    return { ok: false, error: 'That track is already entered in the Soundclash stage.', state };
  }

  const candidate: SoundclashCandidateState = {
    candidateId: `sc_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    trackId,
    submittedByUserId: userId,
    submittedByName: displayName,
    voteCount: 0,
    voters: [],
  };

  return {
    ok: true,
    state: {
      ...state,
      soundclash: {
        battleId: state.soundclash.status === 'collecting' ? state.soundclash.battleId : `bat_${Date.now()}`,
        status: 'collecting',
        candidates: [...baseCandidates, candidate],
        openedAt: null,
        closesAt: null,
        winningTrackId: null,
        resolvedAt: null,
      },
    },
  };
}

/**
 * Soundclash Step 2: Host / Co-DJ / AI DJ opens a timed vote between 2..4 submitted candidates.
 */
export function openSoundclashBattle(
  state: LoungeRuntimeState,
  durationSeconds = 45,
  nowMs = Date.now()
): MutationResult {
  if (!state.settings.soundclashEnabled) {
    return { ok: false, error: 'Soundclash battles are disabled for this Lounge.', state };
  }
  if (state.soundclash.status === 'open') {
    return { ok: false, error: 'Soundclash battle is already open.', state };
  }
  if (state.soundclash.candidates.length < 2) {
    return { ok: false, error: 'At least 2 submitted candidates are required to open a Soundclash.', state };
  }

  return {
    ok: true,
    state: {
      ...state,
      soundclash: {
        ...state.soundclash,
        battleId: state.soundclash.battleId ?? `bat_${nowMs}`,
        status: 'open',
        openedAt: nowMs,
        closesAt: nowMs + durationSeconds * 1000,
        winningTrackId: null,
        resolvedAt: null,
      },
    },
  };
}

/**
 * Soundclash Step 3: Listener votes for one candidate (1 vote per user; switching changes vote).
 */
export function voteSoundclashCandidate(
  state: LoungeRuntimeState,
  userId: string,
  trackId: string
): MutationResult {
  if (state.soundclash.status !== 'open') {
    return { ok: false, error: 'No active Soundclash battle is open for voting.', state };
  }
  if (state.queueFrozen) {
    return { ok: false, error: 'Queue mutations are frozen while the Host is disconnected.', state };
  }
  if (!state.soundclash.candidates.some((c) => c.trackId === trackId)) {
    return { ok: false, error: 'Track is not a candidate in the active Soundclash.', state };
  }

  const updatedCandidates = state.soundclash.candidates.map((c) => {
    const filteredVoters = c.voters.filter((v) => v !== userId);
    const voters = c.trackId === trackId ? [...filteredVoters, userId] : filteredVoters;
    return {
      ...c,
      voters,
      voteCount: voters.length,
    };
  });

  return {
    ok: true,
    state: {
      ...state,
      soundclash: {
        ...state.soundclash,
        candidates: updatedCandidates,
      },
    },
  };
}

/**
 * Soundclash Step 4: Tallies votes, breaks ties deterministically (host tiebreaker or harmonic fit),
 * and splices the winning track into Next Up slot #1 atomically.
 */
export function resolveSoundclashBattle(
  state: LoungeRuntimeState,
  tracksById: Map<string, Track>,
  hostTiebreakerTrackId?: string,
  nowMs = Date.now()
): MutationResult & { winningTrackId?: string } {
  if (state.soundclash.status !== 'open' || state.soundclash.candidates.length === 0) {
    return { ok: false, error: 'No open Soundclash battle to resolve.', state };
  }

  const currentTrack = tracksById.get(state.currentTrackId);
  const candidates = [...state.soundclash.candidates];

  candidates.sort((a, b) => {
    if (b.voteCount !== a.voteCount) return b.voteCount - a.voteCount;
    if (hostTiebreakerTrackId) {
      if (a.trackId === hostTiebreakerTrackId) return -1;
      if (b.trackId === hostTiebreakerTrackId) return 1;
    }
    // Harmonic tiebreaker: prefer acoustically compatible candidate
    if (currentTrack) {
      const trackA = tracksById.get(a.trackId);
      const trackB = tracksById.get(b.trackId);
      const compatA =
        trackA &&
        evaluateBpmCompatibility(currentTrack.acoustic.bpm, trackA.acoustic.bpm, state.settings.bpmTolerancePct).compatible &&
        evaluateCamelotRelation(currentTrack.acoustic.camelotKey, trackA.acoustic.camelotKey) !== 'clash'
          ? 1
          : 0;
      const compatB =
        trackB &&
        evaluateBpmCompatibility(currentTrack.acoustic.bpm, trackB.acoustic.bpm, state.settings.bpmTolerancePct).compatible &&
        evaluateCamelotRelation(currentTrack.acoustic.camelotKey, trackB.acoustic.camelotKey) !== 'clash'
          ? 1
          : 0;
      if (compatB !== compatA) return compatB - compatA;
    }
    return a.trackId.localeCompare(b.trackId);
  });

  const winner = candidates[0];
  const existingWithoutWinner = state.queue.filter((q) => q.trackId !== winner.trackId);

  const splicedEntry: QueueItemState = {
    entryId: `qe_sc_${state.soundclash.battleId}_${winner.trackId}`,
    trackId: winner.trackId,
    position: POSITION_STEP,
    voteCount: Math.max(winner.voteCount, 1),
    voters: [...winner.voters],
    addedByUserId: winner.submittedByUserId,
    source: 'soundclash',
  };

  const nextQueue = [splicedEntry, ...existingWithoutWinner].map((item, idx) => ({
    ...item,
    position: (idx + 1) * POSITION_STEP,
  }));

  return {
    ok: true,
    winningTrackId: winner.trackId,
    state: {
      ...state,
      queue: nextQueue,
      soundclash: {
        ...state.soundclash,
        status: 'resolved',
        winningTrackId: winner.trackId,
        resolvedAt: nowMs,
      },
    },
  };
}

/**
 * Deterministic Host disconnect policy (PRD Section 6.1 Acceptance Criteria):
 * - If an active Co-DJ is currently connected in the room, promote them to Acting Host
 *   and mark hostDisconnected = true while keeping queue mutations live.
 * - Otherwise, mark hostDisconnected = true AND freeze queue mutations (queueFrozen = true)
 *   until the Host reconnects.
 */
export function handleHostDisconnect(
  state: LoungeRuntimeState,
  disconnectedUserId: string
): { state: LoungeRuntimeState; promotedCoDjId: string | null; frozen: boolean } {
  const remaining = state.participants.filter((p) => p.userId !== disconnectedUserId);

  if (disconnectedUserId !== state.actingHostUserId && disconnectedUserId !== state.hostUserId) {
    return {
      state: { ...state, participants: remaining },
      promotedCoDjId: null,
      frozen: state.queueFrozen,
    };
  }

  // Deterministic Co-DJ selection: earliest connected co_dj
  const onlineCoDjs = remaining
    .filter((p) => p.roomRole === 'co_dj' || p.role === 'co_dj' || p.role === 'admin')
    .sort((a, b) => a.connectedAt - b.connectedAt || a.userId.localeCompare(b.userId));

  if (onlineCoDjs.length > 0) {
    const promoted = onlineCoDjs[0];
    const updatedParticipants: PresenceMember[] = remaining.map((p) =>
      p.userId === promoted.userId ? { ...p, roomRole: 'host' } : p
    );
    return {
      state: {
        ...state,
        participants: updatedParticipants,
        actingHostUserId: promoted.userId,
        hostDisconnected: true,
        queueFrozen: false,
      },
      promotedCoDjId: promoted.userId,
      frozen: false,
    };
  }

  return {
    state: {
      ...state,
      participants: remaining,
      hostDisconnected: true,
      queueFrozen: true,
    },
    promotedCoDjId: null,
    frozen: true,
  };
}

export function handleHostReconnect(
  state: LoungeRuntimeState,
  member: PresenceMember
): LoungeRuntimeState {
  const withoutExisting = state.participants.filter((p) => p.userId !== member.userId);
  const isOriginalHost = member.userId === state.hostUserId;

  const updatedParticipants = [
    ...withoutExisting.map((p) =>
      isOriginalHost && p.roomRole === 'host' ? { ...p, roomRole: 'co_dj' as const } : p
    ),
    {
      ...member,
      roomRole: isOriginalHost ? ('host' as const) : member.roomRole,
    },
  ];

  return {
    ...state,
    participants: updatedParticipants,
    actingHostUserId: isOriginalHost ? state.hostUserId : state.actingHostUserId,
    hostDisconnected: isOriginalHost ? false : state.hostDisconnected,
    queueFrozen: isOriginalHost ? false : state.queueFrozen,
  };
}
