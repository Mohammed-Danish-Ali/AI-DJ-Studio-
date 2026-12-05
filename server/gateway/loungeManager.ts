import crypto from 'crypto';
import type {
  AiSegueResult,
  AiVerbosity,
  ChatMessagePayload,
  LoungeRuntimeState,
  PresenceMember,
  Track,
  UserProfile,
} from '../../shared/types';
import type { StudioDatabase } from '../db/database';
import {
  applyQueueUpvote,
  applySegueTransition,
  createInitialLoungeState,
  enqueueTrack,
  handleHostDisconnect,
  handleHostReconnect,
  openSoundclashBattle,
  promoteTrackToTop,
  resolveSoundclashBattle,
  submitSoundclashCandidate,
  voteSoundclashCandidate,
} from '../engine/queueStateMachine';
import { aggregateRollingSentiment, scoreChatMessage, type SentimentTick } from '../engine/sentimentEngine';

export type RoomMutationResult =
  | { ok: false; error: string }
  | { ok: true; state: LoungeRuntimeState };

export type BattleResolveResult =
  | { ok: false; error: string }
  | { ok: true; winningTrackId: string; state: LoungeRuntimeState };

export interface StructuredLogEntry {
  ts: string;
  correlationId: string;
  loungeId: string;
  event: string;
  details: Record<string, unknown>;
}

interface LoungeRoomContext {
  state: LoungeRuntimeState;
  correlationId: string;
  sentimentTicks: SentimentTick[];
  mutedUsers: Set<string>;
  bannedUsers: Set<string>;
  recentDisconnects: Map<string, number>;
  battleTimer: NodeJS.Timeout | null;
}

export class LoungeManager {
  private rooms = new Map<string, LoungeRoomContext>();
  private recentLogs: StructuredLogEntry[] = [];
  private onBattleAutoResolve?: (loungeId: string) => void;

  constructor(private readonly db: StudioDatabase) {
    this.hydrateActiveLounges();
  }

  public setBattleAutoResolveHook(cb: (loungeId: string) => void): void {
    this.onBattleAutoResolve = cb;
  }

  private hydrateActiveLounges(): void {
    const records = this.db.listLoungeRecords().filter((l) => l.status === 'live');
    const allTracks = this.db.listTracks();
    const defaultQueueIds = allTracks
      .filter((t) => t.id !== 't_2001')
      .slice(0, 6)
      .map((t) => t.id);

    for (const rec of records) {
      const state = createInitialLoungeState({
        loungeId: rec.id,
        name: rec.name,
        inviteCode: rec.inviteCode,
        hostUserId: rec.hostUserId,
        vibeProfile: rec.vibeProfile,
        seedTrackId: rec.currentTrackId,
        initialQueueTrackIds: defaultQueueIds.filter((id) => id !== rec.currentTrackId),
        settings: {
          maxParticipants: rec.maxParticipants,
          aiVerbosity: (rec.aiVerbosity as AiVerbosity) || 'normal',
          bpmTolerancePct: rec.bpmTolerancePct,
          soundclashEnabled: rec.soundclashEnabled,
        },
        createdAt: rec.createdAt,
      });

      this.rooms.set(rec.id, {
        state,
        correlationId: `corr_${rec.id}`,
        sentimentTicks: [],
        mutedUsers: new Set(),
        bannedUsers: new Set(),
        recentDisconnects: new Map(),
        battleTimer: null,
      });
    }
  }

  public logEvent(loungeId: string, event: string, details: Record<string, unknown>): void {
    const ctx = this.rooms.get(loungeId);
    const entry: StructuredLogEntry = {
      ts: new Date().toISOString(),
      correlationId: ctx?.correlationId ?? `corr_${loungeId}`,
      loungeId,
      event,
      details,
    };
    this.recentLogs.push(entry);
    if (this.recentLogs.length > 200) {
      this.recentLogs.shift();
    }
  }

  public getRecentLogs(limit = 40): StructuredLogEntry[] {
    return this.recentLogs.slice(-limit);
  }

  public getActiveRoomCount(): number {
    return Array.from(this.rooms.values()).filter((r) => r.state.status === 'live').length;
  }

  public generateInviteCode(): string {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let suffix = '';
    const bytes = crypto.randomBytes(4);
    for (let i = 0; i < 4; i++) {
      suffix += chars[bytes[i] % chars.length];
    }
    return `SP-${suffix}`;
  }

  public createLounge(params: {
    hostUser: UserProfile;
    name?: string;
    seedTrackId: string;
    vibeProfile: string;
    maxParticipants: number;
    bpmTolerancePct: number;
    soundclashEnabled: boolean;
    aiVerbosity: AiVerbosity;
    initialQueueTrackIds?: string[];
  }): LoungeRuntimeState {
    const loungeId = `lg_${Date.now().toString().slice(-5)}${crypto.randomBytes(1).toString('hex')}`;
    const inviteCode = this.generateInviteCode();
    const allTracks = this.db.listTracks();
    const fallbackQueue = allTracks
      .filter((t) => t.id !== params.seedTrackId)
      .slice(0, 6)
      .map((t) => t.id);

    const name = params.name?.trim() || `${params.vibeProfile} Lounge`;
    const createdAt = new Date().toISOString();

    const state = createInitialLoungeState({
      loungeId,
      name,
      inviteCode,
      hostUserId: params.hostUser.id,
      vibeProfile: params.vibeProfile,
      seedTrackId: params.seedTrackId,
      initialQueueTrackIds:
        params.initialQueueTrackIds && params.initialQueueTrackIds.length > 0
          ? params.initialQueueTrackIds
          : fallbackQueue,
      settings: {
        maxParticipants: params.maxParticipants,
        aiVerbosity: params.aiVerbosity,
        bpmTolerancePct: params.bpmTolerancePct,
        soundclashEnabled: params.soundclashEnabled,
      },
      createdAt,
    });

    this.db.saveLoungeRecord({
      id: loungeId,
      name,
      inviteCode,
      hostUserId: params.hostUser.id,
      vibeProfile: params.vibeProfile,
      currentTrackId: params.seedTrackId,
      status: 'live',
      bpmTolerancePct: params.bpmTolerancePct,
      soundclashEnabled: params.soundclashEnabled,
      aiVerbosity: params.aiVerbosity,
      maxParticipants: params.maxParticipants,
      createdAt,
    });
    this.db.persistQueueSnapshot(loungeId, state.queue);

    this.rooms.set(loungeId, {
      state,
      correlationId: `corr_${loungeId}`,
      sentimentTicks: [],
      mutedUsers: new Set(),
      bannedUsers: new Set(),
      recentDisconnects: new Map(),
      battleTimer: null,
    });

    this.logEvent(loungeId, 'lounge.created', {
      hostUserId: params.hostUser.id,
      inviteCode,
      seedTrackId: params.seedTrackId,
    });

    return state;
  }

  public getRoomState(loungeId: string): LoungeRuntimeState | null {
    const ctx = this.rooms.get(loungeId);
    if (!ctx) return null;
    // Compute live elapsed seconds dynamically when playing
    const elapsed = ctx.state.isPlaying
      ? Math.floor((Date.now() - ctx.state.playbackStartedAt) / 1000)
      : ctx.state.playbackElapsedSeconds;
    const track = this.db.getTrackById(ctx.state.currentTrackId);
    const capped = track ? Math.min(track.durationSeconds, Math.max(0, elapsed)) : Math.max(0, elapsed);

    return {
      ...ctx.state,
      playbackElapsedSeconds: capped,
      sentiment: aggregateRollingSentiment(ctx.sentimentTicks, Date.now(), 60),
    };
  }

  public findLoungeIdByInviteCode(code: string): string | null {
    const normalized = code.trim().toUpperCase();
    for (const [id, ctx] of this.rooms.entries()) {
      if (ctx.state.status === 'live' && ctx.state.inviteCode.toUpperCase() === normalized) {
        return id;
      }
    }
    return null;
  }

  public isEndedInviteCode(code: string): boolean {
    const normalized = code.trim().toUpperCase();
    for (const ctx of this.rooms.values()) {
      if (ctx.state.status === 'ended' && ctx.state.inviteCode.toUpperCase() === normalized) {
        return true;
      }
    }
    return this.db
      .listLoungeRecords()
      .some((l) => l.status === 'ended' && l.inviteCode.toUpperCase() === normalized);
  }

  public joinParticipant(
    loungeId: string,
    user: UserProfile
  ): { ok: boolean; error?: string; state?: LoungeRuntimeState; isReconnect?: boolean } {
    const ctx = this.rooms.get(loungeId);
    if (!ctx) return { ok: false, error: 'Lounge not found or no longer active.' };
    if (ctx.state.status === 'ended') return { ok: false, error: 'This Lounge session has ended.' };
    if (ctx.bannedUsers.has(user.id)) return { ok: false, error: 'You have been removed from this Lounge.' };

    const alreadyIn = ctx.state.participants.some((p) => p.userId === user.id);
    if (!alreadyIn) {
      if (ctx.state.locked && user.id !== ctx.state.hostUserId && user.role !== 'admin') {
        return { ok: false, error: 'This Lounge is currently locked by the Host.' };
      }
      if (ctx.state.participants.length >= ctx.state.settings.maxParticipants) {
        return { ok: false, error: `Lounge capacity (${ctx.state.settings.maxParticipants}) reached.` };
      }
    }

    const lastDisconnect = ctx.recentDisconnects.get(user.id);
    const isReconnect = Boolean(lastDisconnect && Date.now() - lastDisconnect < 12000);
    ctx.recentDisconnects.delete(user.id);

    const existingMember = ctx.state.participants.find((p) => p.userId === user.id);
    const roomRole: PresenceMember['roomRole'] =
      user.id === ctx.state.hostUserId
        ? 'host'
        : existingMember?.roomRole ?? (user.role === 'co_dj' || user.role === 'admin' ? 'co_dj' : 'listener');

    const member: PresenceMember = {
      userId: user.id,
      displayName: user.displayName,
      role: user.role,
      roomRole,
      muted: ctx.mutedUsers.has(user.id),
      connectedAt: existingMember?.connectedAt ?? Date.now(),
    };

    ctx.state = handleHostReconnect(ctx.state, member);
    this.db.updateLoungePeakParticipants(loungeId, ctx.state.participants.length);
    this.logEvent(loungeId, isReconnect ? 'presence.reconnected' : 'presence.joined', {
      userId: user.id,
      participantCount: ctx.state.participants.length,
    });

    return { ok: true, state: this.getRoomState(loungeId)!, isReconnect };
  }

  public leaveParticipant(
    loungeId: string,
    userId: string
  ): { state: LoungeRuntimeState; promotedCoDjId: string | null; frozen: boolean } | null {
    const ctx = this.rooms.get(loungeId);
    if (!ctx) return null;
    ctx.recentDisconnects.set(userId, Date.now());
    const result = handleHostDisconnect(ctx.state, userId);
    ctx.state = result.state;
    this.logEvent(loungeId, 'presence.left', {
      userId,
      participantCount: ctx.state.participants.length,
      hostDisconnected: ctx.state.hostDisconnected,
      queueFrozen: ctx.state.queueFrozen,
      promotedCoDjId: result.promotedCoDjId,
    });
    return {
      state: this.getRoomState(loungeId)!,
      promotedCoDjId: result.promotedCoDjId,
      frozen: result.frozen,
    };
  }

  public isHostOrCoDjInRoom(loungeId: string, user: UserProfile): boolean {
    if (user.role === 'admin') return true;
    const ctx = this.rooms.get(loungeId);
    if (!ctx) return user.role === 'host' || user.role === 'co_dj';
    if (user.id === ctx.state.hostUserId || user.id === ctx.state.actingHostUserId) return true;
    const member = ctx.state.participants.find((p) => p.userId === user.id);
    if (member && (member.roomRole === 'host' || member.roomRole === 'co_dj')) return true;
    return user.role === 'co_dj' || user.role === 'host';
  }

  public isHostInRoom(loungeId: string, user: UserProfile): boolean {
    if (user.role === 'admin') return true;
    const ctx = this.rooms.get(loungeId);
    if (!ctx) return user.role === 'host';
    return user.id === ctx.state.hostUserId || user.id === ctx.state.actingHostUserId;
  }

  public isUserBanned(loungeId: string, userId: string): boolean {
    const ctx = this.rooms.get(loungeId);
    return Boolean(ctx?.bannedUsers.has(userId));
  }

  public upvoteTrack(loungeId: string, userId: string, trackId: string): RoomMutationResult {
    const ctx = this.rooms.get(loungeId);
    if (!ctx) return { ok: false, error: 'Lounge not found.' };
    if (ctx.bannedUsers.has(userId)) return { ok: false, error: 'You have been removed from this Lounge.' };
    const res = applyQueueUpvote(ctx.state, userId, trackId);
    if (!res.ok) return { ok: false, error: res.error ?? 'Upvote rejected.' };
    ctx.state = res.state;

    // Record interaction + append-only batched queue event
    this.db.enqueueBatchEvent({
      kind: 'queue_event',
      loungeId,
      userId,
      type: 'vote',
      payloadJson: JSON.stringify({ trackId, queueOrder: ctx.state.queue.map((q) => q.trackId) }),
      createdAt: new Date().toISOString(),
    });
    this.db.recordInteraction({
      userId,
      trackId,
      playedSeconds: 60,
      completed: false,
      liked: true,
      coListenedWith: ctx.state.participants.map((p) => p.userId).filter((id) => id !== userId),
    });

    this.logEvent(loungeId, 'queue.vote', { userId, trackId });
    return { ok: true, state: this.getRoomState(loungeId)! };
  }

  public addTrackToQueue(loungeId: string, userId: string, trackId: string): RoomMutationResult {
    const ctx = this.rooms.get(loungeId);
    if (!ctx) return { ok: false, error: 'Lounge not found.' };
    if (ctx.bannedUsers.has(userId)) return { ok: false, error: 'You have been removed from this Lounge.' };
    const track = this.db.getTrackById(trackId);
    if (!track) return { ok: false, error: 'Track does not exist in catalog.' };
    const res = enqueueTrack(ctx.state, trackId, userId, 'user');
    if (!res.ok) return { ok: false, error: res.error ?? 'Enqueue failed.' };
    ctx.state = res.state;
    this.db.persistQueueSnapshot(loungeId, ctx.state.queue);
    this.logEvent(loungeId, 'queue.enqueue', { userId, trackId });
    return { ok: true, state: this.getRoomState(loungeId)! };
  }

  public promoteTrack(loungeId: string, actorUserId: string, trackId: string): RoomMutationResult {
    const ctx = this.rooms.get(loungeId);
    if (!ctx) return { ok: false, error: 'Lounge not found.' };
    if (ctx.bannedUsers.has(actorUserId)) return { ok: false, error: 'You have been removed from this Lounge.' };
    const res = promoteTrackToTop(ctx.state, trackId);
    if (!res.ok) return { ok: false, error: res.error ?? 'Promote failed.' };
    ctx.state = res.state;
    this.db.enqueueBatchEvent({
      kind: 'queue_event',
      loungeId,
      userId: actorUserId,
      type: 'override',
      payloadJson: JSON.stringify({ trackId }),
      createdAt: new Date().toISOString(),
    });
    this.logEvent(loungeId, 'queue.promote', { actorUserId, trackId });
    return { ok: true, state: this.getRoomState(loungeId)! };
  }

  public applySegue(
    loungeId: string,
    actorUserId: string | null,
    selectedTrackId: string,
    segueResult?: AiSegueResult
  ): RoomMutationResult {
    const ctx = this.rooms.get(loungeId);
    if (!ctx) return { ok: false, error: 'Lounge not found.' };
    const prevTrackId = ctx.state.currentTrackId;
    const res = applySegueTransition(ctx.state, selectedTrackId, segueResult);
    if (!res.ok) return { ok: false, error: res.error ?? 'Segue transition failed.' };
    ctx.state = res.state;

    this.db.updateLoungeCurrentTrack(loungeId, selectedTrackId);
    this.db.persistQueueSnapshot(loungeId, ctx.state.queue);
    this.db.enqueueBatchEvent({
      kind: 'queue_event',
      loungeId,
      userId: actorUserId,
      type: 'segue',
      payloadJson: JSON.stringify({
        fromTrackId: prevTrackId,
        toTrackId: selectedTrackId,
        matchReason: segueResult?.matchReason ?? null,
      }),
      createdAt: new Date().toISOString(),
    });

    // Record completed co-listening interaction for all connected participants
    const participantIds = ctx.state.participants.map((p) => p.userId);
    for (const pid of participantIds) {
      this.db.recordInteraction({
        userId: pid,
        trackId: prevTrackId,
        playedSeconds: 180,
        completed: true,
        liked: false,
        coListenedWith: participantIds.filter((id) => id !== pid),
      });
    }

    this.logEvent(loungeId, 'ai.segue.applied', {
      fromTrackId: prevTrackId,
      toTrackId: selectedTrackId,
      latencyMs: segueResult?.latencyMs,
    });
    return { ok: true, state: this.getRoomState(loungeId)! };
  }

  public setTransport(
    loungeId: string,
    action: 'play' | 'pause' | 'seek_outro',
    trackDurationSeconds: number
  ): RoomMutationResult {
    const ctx = this.rooms.get(loungeId);
    if (!ctx) return { ok: false, error: 'Lounge not found.' };
    const current = this.getRoomState(loungeId)!;

    if (action === 'pause') {
      ctx.state = {
        ...ctx.state,
        isPlaying: false,
        playbackElapsedSeconds: current.playbackElapsedSeconds,
      };
    } else if (action === 'play') {
      const startFrom =
        current.playbackElapsedSeconds >= Math.max(1, trackDurationSeconds - 1)
          ? 0
          : current.playbackElapsedSeconds;
      ctx.state = {
        ...ctx.state,
        isPlaying: true,
        playbackElapsedSeconds: startFrom,
        playbackStartedAt: Date.now() - startFrom * 1000,
      };
    } else if (action === 'seek_outro') {
      const outroTarget = Math.max(0, trackDurationSeconds - 15);
      ctx.state = {
        ...ctx.state,
        isPlaying: true,
        playbackElapsedSeconds: outroTarget,
        playbackStartedAt: Date.now() - outroTarget * 1000,
      };
    }

    return { ok: true, state: this.getRoomState(loungeId)! };
  }

  public addChatMessage(
    loungeId: string,
    user: UserProfile,
    body: string
  ): { ok: boolean; error?: string; message?: ChatMessagePayload; sentiment?: LoungeRuntimeState['sentiment'] } {
    const ctx = this.rooms.get(loungeId);
    if (!ctx) return { ok: false, error: 'Lounge not found.' };
    if (ctx.bannedUsers.has(user.id)) {
      return { ok: false, error: 'You have been removed from this Lounge.' };
    }
    if (ctx.mutedUsers.has(user.id)) {
      return { ok: false, error: 'You are muted in this Lounge by the Host.' };
    }

    const scored = scoreChatMessage(body);
    const nowMs = Date.now();
    const stateNow = this.getRoomState(loungeId)!;

    ctx.sentimentTicks.push({
      score: scored.score,
      bucket: scored.bucket,
      ts: nowMs,
    });
    // Trim old ticks beyond 5 minutes
    const keepAfter = nowMs - 5 * 60 * 1000;
    ctx.sentimentTicks = ctx.sentimentTicks.filter((t) => t.ts >= keepAfter);

    const sentiment = aggregateRollingSentiment(ctx.sentimentTicks, nowMs, 60);
    ctx.state.sentiment = sentiment;

    const message: ChatMessagePayload = {
      messageId: `msg_${nowMs}_${crypto.randomBytes(3).toString('hex')}`,
      loungeId,
      userId: user.id,
      displayName: user.displayName,
      msgType: 'chat',
      body,
      sentimentBucket: scored.bucket,
      sentimentScore: scored.score,
      tsSeconds: stateNow.playbackElapsedSeconds,
      reactions: {},
      createdAt: new Date(nowMs).toISOString(),
    };

    this.db.saveChatMessage(message);
    this.db.enqueueBatchEvent({
      kind: 'queue_event',
      loungeId,
      userId: user.id,
      type: 'sentimentTick',
      payloadJson: JSON.stringify({
        rollingScore: sentiment.rollingScore,
        sampleSize: sentiment.sampleSize,
        bucket: scored.bucket,
      }),
      createdAt: message.createdAt,
    });

    this.logEvent(loungeId, 'chat.sentiment', {
      bucket: scored.bucket,
      rollingScore: sentiment.rollingScore,
    });

    return { ok: true, message, sentiment };
  }

  public addSystemOrAiMessage(
    loungeId: string,
    params: {
      msgType: 'ai_answer' | 'system' | 'dj_announcement';
      displayName: string;
      body: string;
      sourceEvents?: string[];
      relatedTrackId?: string;
    }
  ): ChatMessagePayload {
    const stateNow = this.getRoomState(loungeId);
    const nowMs = Date.now();
    const msg: ChatMessagePayload = {
      messageId: `msg_${nowMs}_${crypto.randomBytes(3).toString('hex')}`,
      loungeId,
      userId: null,
      displayName: params.displayName,
      msgType: params.msgType,
      body: params.body,
      sentimentBucket: 'neutral',
      sentimentScore: 0,
      tsSeconds: stateNow?.playbackElapsedSeconds ?? 0,
      sourceEvents: params.sourceEvents,
      relatedTrackId: params.relatedTrackId,
      reactions: {},
      createdAt: new Date(nowMs).toISOString(),
    };
    this.db.saveChatMessage(msg);
    return msg;
  }

  // ---- Soundclash Operations ----

  public submitSoundclash(loungeId: string, trackId: string, user: UserProfile): RoomMutationResult {
    const ctx = this.rooms.get(loungeId);
    if (!ctx) return { ok: false, error: 'Lounge not found.' };
    if (ctx.bannedUsers.has(user.id)) return { ok: false, error: 'You have been removed from this Lounge.' };
    if (!this.db.getTrackById(trackId)) return { ok: false, error: 'Track not found.' };
    const res = submitSoundclashCandidate(ctx.state, trackId, user.id, user.displayName);
    if (!res.ok) return { ok: false, error: res.error ?? 'Submission rejected.' };
    ctx.state = res.state;
    this.logEvent(loungeId, 'soundclash.submit', { userId: user.id, trackId });
    return { ok: true, state: this.getRoomState(loungeId)! };
  }

  public openSoundclash(loungeId: string, durationSeconds = 45): RoomMutationResult {
    const ctx = this.rooms.get(loungeId);
    if (!ctx) return { ok: false, error: 'Lounge not found.' };
    const res = openSoundclashBattle(ctx.state, durationSeconds);
    if (!res.ok) return { ok: false, error: res.error ?? 'Unable to open battle.' };
    ctx.state = res.state;

    if (ctx.battleTimer) clearTimeout(ctx.battleTimer);
    ctx.battleTimer = setTimeout(() => {
      if (this.onBattleAutoResolve) {
        this.onBattleAutoResolve(loungeId);
      }
    }, durationSeconds * 1000);
    if (ctx.battleTimer.unref) ctx.battleTimer.unref();

    this.logEvent(loungeId, 'soundclash.opened', {
      battleId: ctx.state.soundclash.battleId,
      candidates: ctx.state.soundclash.candidates.map((c) => c.trackId),
    });
    return { ok: true, state: this.getRoomState(loungeId)! };
  }

  public voteSoundclash(loungeId: string, userId: string, trackId: string): RoomMutationResult {
    const ctx = this.rooms.get(loungeId);
    if (!ctx) return { ok: false, error: 'Lounge not found.' };
    if (ctx.bannedUsers.has(userId)) return { ok: false, error: 'You have been removed from this Lounge.' };
    const res = voteSoundclashCandidate(ctx.state, userId, trackId);
    if (!res.ok) return { ok: false, error: res.error ?? 'Vote rejected.' };
    ctx.state = res.state;
    return { ok: true, state: this.getRoomState(loungeId)! };
  }

  public resolveSoundclash(
    loungeId: string,
    actorUserId: string | null,
    tiebreakerTrackId?: string
  ): BattleResolveResult {
    const ctx = this.rooms.get(loungeId);
    if (!ctx) return { ok: false, error: 'Lounge not found.' };
    if (ctx.battleTimer) {
      clearTimeout(ctx.battleTimer);
      ctx.battleTimer = null;
    }

    const tracksById = new Map<string, Track>(this.db.listTracks().map((t) => [t.id, t]));
    const res = resolveSoundclashBattle(ctx.state, tracksById, tiebreakerTrackId);
    if (!res.ok || !res.winningTrackId) return { ok: false, error: res.error ?? 'Unable to resolve battle.' };
    ctx.state = res.state;

    this.db.persistQueueSnapshot(loungeId, ctx.state.queue);
    this.db.enqueueBatchEvent({
      kind: 'queue_event',
      loungeId,
      userId: actorUserId,
      type: 'battleResolved',
      payloadJson: JSON.stringify({
        battleId: ctx.state.soundclash.battleId,
        winningTrackId: res.winningTrackId,
      }),
      createdAt: new Date().toISOString(),
    });
    this.logEvent(loungeId, 'soundclash.resolved', {
      battleId: ctx.state.soundclash.battleId,
      winningTrackId: res.winningTrackId,
    });
    return { ok: true, winningTrackId: res.winningTrackId, state: this.getRoomState(loungeId)! };
  }

  // ---- Host Moderation ----

  public moderateRoom(
    loungeId: string,
    action: 'mute' | 'unmute' | 'remove' | 'lock' | 'unlock' | 'promote_codj' | 'transfer_host',
    targetUserId?: string
  ): { ok: boolean; error?: string; state?: LoungeRuntimeState } {
    const ctx = this.rooms.get(loungeId);
    if (!ctx) return { ok: false, error: 'Lounge not found.' };

    if (action === 'lock') {
      ctx.state.locked = true;
    } else if (action === 'unlock') {
      ctx.state.locked = false;
    } else if (action === 'mute' && targetUserId) {
      ctx.mutedUsers.add(targetUserId);
      ctx.state.participants = ctx.state.participants.map((p) =>
        p.userId === targetUserId ? { ...p, muted: true } : p
      );
    } else if (action === 'unmute' && targetUserId) {
      ctx.mutedUsers.delete(targetUserId);
      ctx.state.participants = ctx.state.participants.map((p) =>
        p.userId === targetUserId ? { ...p, muted: false } : p
      );
    } else if (action === 'remove' && targetUserId) {
      ctx.bannedUsers.add(targetUserId);
      ctx.state.participants = ctx.state.participants.filter((p) => p.userId !== targetUserId);
    } else if (action === 'promote_codj' && targetUserId) {
      ctx.state.participants = ctx.state.participants.map((p) =>
        p.userId === targetUserId ? { ...p, roomRole: 'co_dj' } : p
      );
    } else if (action === 'transfer_host' && targetUserId) {
      ctx.state.hostUserId = targetUserId;
      ctx.state.actingHostUserId = targetUserId;
      ctx.state.hostDisconnected = false;
      ctx.state.queueFrozen = false;
      ctx.state.participants = ctx.state.participants.map((p) => ({
        ...p,
        roomRole: p.userId === targetUserId ? 'host' : p.roomRole === 'host' ? 'co_dj' : p.roomRole,
      }));
    }

    this.logEvent(loungeId, `moderation.${action}`, { targetUserId: targetUserId ?? null });
    return { ok: true, state: this.getRoomState(loungeId)! };
  }

  public endLounge(loungeId: string): { ok: boolean; error?: string } {
    const ctx = this.rooms.get(loungeId);
    const endedAt = new Date().toISOString();
    if (ctx) {
      if (ctx.battleTimer) clearTimeout(ctx.battleTimer);
      ctx.state.status = 'ended';
      ctx.state.isPlaying = false;
      ctx.state.endedAt = endedAt;
    }
    this.db.endLoungeRecord(loungeId, endedAt);
    this.logEvent(loungeId, 'lounge.ended', { endedAt });
    return { ok: true };
  }
}
