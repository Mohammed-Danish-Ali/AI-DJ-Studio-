import type { Server as HttpServer } from 'http';
import { Server as SocketIOServer, type Socket } from 'socket.io';
import type { SocketEnvelope, UserProfile } from '../../shared/types';
import { sanitizeTextInput, verifyAccessToken } from '../auth/authService';
import type { StudioDatabase } from '../db/database';
import { generateSoundclashBanter } from '../engine/aiDjEngine';
import type { LoungeManager } from './loungeManager';

interface AuthedSocket extends Socket {
  data: {
    user?: UserProfile;
    loungeId?: string;
  };
}

function envelope<T>(event: string, loungeId: string, payload: T): SocketEnvelope<T> {
  return {
    event,
    loungeId,
    payload,
    ts: Date.now(),
  };
}

export function attachSocketGateway(
  httpServer: HttpServer,
  db: StudioDatabase,
  loungeManager: LoungeManager
): SocketIOServer {
  const io = new SocketIOServer(httpServer, {
    path: '/socket.io',
    cors: {
      origin: (origin, callback) => {
        // Allow same-origin requests or local dev tools without wildcard credentials exposure
        callback(null, origin || true);
      },
      methods: ['GET', 'POST'],
    },
  });

  // Authenticate every WebSocket handshake with the same JWT used by the REST API (Section 10.1)
  io.use((socket: AuthedSocket, next) => {
    const rawToken =
      (socket.handshake.auth?.token as string | undefined) ||
      (socket.handshake.headers.authorization?.replace(/^Bearer\s+/i, '') ?? '');

    if (!rawToken) {
      next(new Error('UNAUTHORIZED: Missing JWT token in WebSocket handshake.'));
      return;
    }

    const claims = verifyAccessToken(rawToken);
    if (!claims) {
      next(new Error('UNAUTHORIZED: Invalid or expired JWT token.'));
      return;
    }

    const user = db.getUserById(claims.sub);
    if (!user) {
      next(new Error('UNAUTHORIZED: User account not found.'));
      return;
    }

    socket.data.user = {
      id: user.id,
      email: user.email,
      displayName: user.displayName,
      role: user.role,
      createdAt: user.createdAt,
    };
    next();
  });

  const broadcastResolvedBattle = async (loungeId: string, actorUserId: string | null, tiebreakerTrackId?: string) => {
    const res = loungeManager.resolveSoundclash(loungeId, actorUserId, tiebreakerTrackId);
    if (!res.ok || !res.winningTrackId || !res.state) return res;

    io.to(loungeId).emit(
      'lounge.soundclash.resolved',
      envelope('lounge.soundclash.resolved', loungeId, {
        battleId: res.state.soundclash.battleId,
        winningTrackId: res.winningTrackId,
        soundclash: res.state.soundclash,
        queue: res.state.queue,
      })
    );

    io.to(loungeId).emit(
      'lounge.queue.update',
      envelope('lounge.queue.update', loungeId, {
        queue: res.state.queue,
        reason: 'battle',
      })
    );

    const winningTrack = db.getTrackById(res.winningTrackId);
    if (winningTrack) {
      const winnerCandidate = res.state.soundclash.candidates.find((c) => c.trackId === res.winningTrackId);
      const totalVotes = res.state.soundclash.candidates.reduce((sum, c) => sum + c.voteCount, 0);
      let banterText = `Soundclash resolved — "${winningTrack.title}" by ${winningTrack.artist} takes Next Up #1 with ${winnerCandidate?.voteCount ?? 0} votes.`;
      let sourceEvents: string[] = [];

      try {
        const aiBanter = await generateSoundclashBanter({
          winningTrack,
          voteCount: winnerCandidate?.voteCount ?? 0,
          totalVotes,
        });
        banterText = aiBanter.text;
        sourceEvents = aiBanter.sourceEvents;
      } catch {
        // Keep deterministic winner announcement if Gemini is unreachable
      }

      const msg = loungeManager.addSystemOrAiMessage(loungeId, {
        msgType: 'dj_announcement',
        displayName: 'AI DJ',
        body: banterText,
        sourceEvents,
        relatedTrackId: winningTrack.id,
      });

      io.to(loungeId).emit(
        'lounge.ai.dj_announcement',
        envelope('lounge.ai.dj_announcement', loungeId, {
          text: banterText,
          relatedTrackId: winningTrack.id,
          sourceEvents,
          message: msg,
        })
      );
      io.to(loungeId).emit('lounge.chat.message', envelope('lounge.chat.message', loungeId, msg));
    }

    return res;
  };

  loungeManager.setBattleAutoResolveHook((loungeId) => {
    void broadcastResolvedBattle(loungeId, null);
  });

  io.on('connection', (socket: AuthedSocket) => {
    const user = socket.data.user!;

    socket.on('lounge.join', (payload: { loungeId?: string }, ack?: (res: unknown) => void) => {
      const loungeId = sanitizeTextInput(payload?.loungeId, 64);
      if (!loungeId) {
        ack?.({ ok: false, error: 'Missing loungeId.' });
        return;
      }

      // Leave previous room cleanly if switching lounges
      if (socket.data.loungeId && socket.data.loungeId !== loungeId) {
        const prevId = socket.data.loungeId;
        socket.leave(prevId);
        const left = loungeManager.leaveParticipant(prevId, user.id);
        if (left) {
          io.to(prevId).emit(
            'lounge.presence.update',
            envelope('lounge.presence.update', prevId, {
              participantId: user.id,
              action: 'left',
              participantCount: left.state.participants.length,
              participants: left.state.participants,
              hostDisconnected: left.state.hostDisconnected,
              queueFrozen: left.state.queueFrozen,
              actingHostUserId: left.state.actingHostUserId,
            })
          );
        }
      }

      const joined = loungeManager.joinParticipant(loungeId, user);
      if (!joined.ok || !joined.state) {
        ack?.({ ok: false, error: joined.error });
        return;
      }

      socket.join(loungeId);
      socket.data.loungeId = loungeId;

      const chatHistory = db.getChatHistory(loungeId, 80);

      // Send full state immediately (< 2s SLA)
      socket.emit(
        'lounge.state.sync',
        envelope('lounge.state.sync', loungeId, {
          state: joined.state,
          chatHistory,
        })
      );

      // Avoid duplicate join announcement on fast reconnect
      if (!joined.isReconnect) {
        io.to(loungeId).emit(
          'lounge.presence.update',
          envelope('lounge.presence.update', loungeId, {
            participantId: user.id,
            action: 'joined',
            participantCount: joined.state.participants.length,
            participants: joined.state.participants,
            hostDisconnected: joined.state.hostDisconnected,
            queueFrozen: joined.state.queueFrozen,
            actingHostUserId: joined.state.actingHostUserId,
          })
        );
      }

      ack?.({ ok: true, state: joined.state, chatHistory });
    });

    socket.on('lounge.sync.ping', (payload: { clientSentAt?: number; loungeId?: string }) => {
      const loungeId = payload?.loungeId || socket.data.loungeId || 'global';
      socket.emit(
        'lounge.sync.pong',
        envelope('lounge.sync.pong', loungeId, {
          clientSentAt: payload?.clientSentAt ?? Date.now(),
          serverReceivedAt: Date.now(),
        })
      );
    });

    socket.on('lounge.queue.vote', (payload: { trackId?: string }, ack?: (res: unknown) => void) => {
      const loungeId = socket.data.loungeId;
      const trackId = sanitizeTextInput(payload?.trackId, 64);
      if (!loungeId || !trackId) {
        ack?.({ ok: false, error: 'Not joined to a Lounge or missing trackId.' });
        return;
      }
      const res = loungeManager.upvoteTrack(loungeId, user.id, trackId);
      if (!res.ok) {
        ack?.({ ok: false, error: res.error });
        return;
      }
      io.to(loungeId).emit(
        'lounge.queue.update',
        envelope('lounge.queue.update', loungeId, {
          queue: res.state.queue,
          reason: 'vote',
        })
      );
      ack?.({ ok: true, queue: res.state.queue });
    });

    socket.on('lounge.queue.enqueue', (payload: { trackId?: string }, ack?: (res: unknown) => void) => {
      const loungeId = socket.data.loungeId;
      const trackId = sanitizeTextInput(payload?.trackId, 64);
      if (!loungeId || !trackId) {
        ack?.({ ok: false, error: 'Missing loungeId or trackId.' });
        return;
      }
      const res = loungeManager.addTrackToQueue(loungeId, user.id, trackId);
      if (!res.ok) {
        ack?.({ ok: false, error: res.error });
        return;
      }
      io.to(loungeId).emit(
        'lounge.queue.update',
        envelope('lounge.queue.update', loungeId, {
          queue: res.state.queue,
          reason: 'vote',
        })
      );
      ack?.({ ok: true });
    });

    socket.on('lounge.queue.promote', (payload: { trackId?: string }, ack?: (res: unknown) => void) => {
      const loungeId = socket.data.loungeId;
      const trackId = sanitizeTextInput(payload?.trackId, 64);
      if (!loungeId || !trackId) {
        ack?.({ ok: false, error: 'Missing loungeId or trackId.' });
        return;
      }
      // Server-side RBAC re-validation on WebSocket action
      if (!loungeManager.isHostOrCoDjInRoom(loungeId, user)) {
        ack?.({ ok: false, error: 'Forbidden: Only Host, Co-DJ, or Admin may manually override queue order.' });
        return;
      }
      const res = loungeManager.promoteTrack(loungeId, user.id, trackId);
      if (!res.ok) {
        ack?.({ ok: false, error: res.error });
        return;
      }
      io.to(loungeId).emit(
        'lounge.queue.update',
        envelope('lounge.queue.update', loungeId, {
          queue: res.state.queue,
          reason: 'override',
        })
      );
      ack?.({ ok: true });
    });

    socket.on('lounge.transport', (payload: { action?: 'play' | 'pause' | 'seek_outro' }, ack?: (res: unknown) => void) => {
      const loungeId = socket.data.loungeId;
      if (!loungeId || !payload?.action) {
        ack?.({ ok: false, error: 'Invalid transport command.' });
        return;
      }
      if (!loungeManager.isHostOrCoDjInRoom(loungeId, user)) {
        ack?.({ ok: false, error: 'Forbidden: Only Host or Co-DJ may control playback transport.' });
        return;
      }
      const room = loungeManager.getRoomState(loungeId);
      const track = room ? db.getTrackById(room.currentTrackId) : null;
      const res = loungeManager.setTransport(loungeId, payload.action, track?.durationSeconds ?? 210);
      if (!res.ok) {
        ack?.({ ok: false, error: res.error });
        return;
      }
      io.to(loungeId).emit(
        'lounge.state.sync',
        envelope('lounge.state.sync', loungeId, { state: res.state })
      );
      ack?.({ ok: true });
    });

    socket.on('lounge.chat.send', (payload: { body?: string }, ack?: (res: unknown) => void) => {
      const loungeId = socket.data.loungeId;
      const body = sanitizeTextInput(payload?.body, 320);
      if (!loungeId || !body) {
        ack?.({ ok: false, error: 'Message cannot be empty.' });
        return;
      }
      const res = loungeManager.addChatMessage(loungeId, user, body);
      if (!res.ok || !res.message || !res.sentiment) {
        ack?.({ ok: false, error: res.error });
        return;
      }
      io.to(loungeId).emit('lounge.chat.message', envelope('lounge.chat.message', loungeId, res.message));
      io.to(loungeId).emit('lounge.sentiment.score', envelope('lounge.sentiment.score', loungeId, res.sentiment));
      ack?.({ ok: true, message: res.message, sentiment: res.sentiment });
    });

    socket.on('lounge.chat.react', (payload: { messageId?: string; emoji?: string }) => {
      const loungeId = socket.data.loungeId;
      const emoji = sanitizeTextInput(payload?.emoji, 8);
      const messageId = sanitizeTextInput(payload?.messageId, 64);
      if (!loungeId || !messageId || !emoji || loungeManager.isUserBanned(loungeId, user.id)) return;
      io.to(loungeId).emit(
        'lounge.chat.reaction',
        envelope('lounge.chat.reaction', loungeId, { messageId, emoji, userId: user.id })
      );
    });

    socket.on('lounge.typing', (payload: { isTyping?: boolean }) => {
      const loungeId = socket.data.loungeId;
      if (!loungeId || loungeManager.isUserBanned(loungeId, user.id)) return;
      socket.to(loungeId).emit(
        'lounge.typing',
        envelope('lounge.typing', loungeId, {
          userId: user.id,
          displayName: user.displayName,
          isTyping: Boolean(payload?.isTyping),
        })
      );
    });

    socket.on('lounge.soundclash.submit', (payload: { trackId?: string }, ack?: (res: unknown) => void) => {
      const loungeId = socket.data.loungeId;
      const trackId = sanitizeTextInput(payload?.trackId, 64);
      if (!loungeId || !trackId) {
        ack?.({ ok: false, error: 'Missing loungeId or trackId.' });
        return;
      }
      const res = loungeManager.submitSoundclash(loungeId, trackId, user);
      if (!res.ok) {
        ack?.({ ok: false, error: res.error });
        return;
      }
      io.to(loungeId).emit(
        'lounge.soundclash.update',
        envelope('lounge.soundclash.update', loungeId, { soundclash: res.state.soundclash })
      );
      ack?.({ ok: true, soundclash: res.state.soundclash });
    });

    socket.on('lounge.soundclash.open', (payload: { durationSeconds?: number }, ack?: (res: unknown) => void) => {
      const loungeId = socket.data.loungeId;
      if (!loungeId) {
        ack?.({ ok: false, error: 'Not joined to a Lounge.' });
        return;
      }
      if (!loungeManager.isHostOrCoDjInRoom(loungeId, user)) {
        ack?.({ ok: false, error: 'Forbidden: Only Host or Co-DJ may open a Soundclash battle.' });
        return;
      }
      const duration = Math.max(15, Math.min(180, Number(payload?.durationSeconds) || 45));
      const res = loungeManager.openSoundclash(loungeId, duration);
      if (!res.ok) {
        ack?.({ ok: false, error: res.error });
        return;
      }
      io.to(loungeId).emit(
        'lounge.soundclash.open',
        envelope('lounge.soundclash.open', loungeId, {
          battleId: res.state.soundclash.battleId,
          candidateTrackIds: res.state.soundclash.candidates.map((c) => c.trackId),
          closesAt: res.state.soundclash.closesAt,
          soundclash: res.state.soundclash,
        })
      );
      ack?.({ ok: true, soundclash: res.state.soundclash });
    });

    socket.on('lounge.soundclash.vote', (payload: { trackId?: string }, ack?: (res: unknown) => void) => {
      const loungeId = socket.data.loungeId;
      const trackId = sanitizeTextInput(payload?.trackId, 64);
      if (!loungeId || !trackId) {
        ack?.({ ok: false, error: 'Missing trackId.' });
        return;
      }
      const res = loungeManager.voteSoundclash(loungeId, user.id, trackId);
      if (!res.ok) {
        ack?.({ ok: false, error: res.error });
        return;
      }
      io.to(loungeId).emit(
        'lounge.soundclash.update',
        envelope('lounge.soundclash.update', loungeId, { soundclash: res.state.soundclash })
      );
      ack?.({ ok: true, soundclash: res.state.soundclash });
    });

    socket.on(
      'lounge.soundclash.resolve',
      async (payload: { tiebreakerTrackId?: string }, ack?: (res: unknown) => void) => {
        const loungeId = socket.data.loungeId;
        if (!loungeId) {
          ack?.({ ok: false, error: 'Not joined to a Lounge.' });
          return;
        }
        if (!loungeManager.isHostOrCoDjInRoom(loungeId, user)) {
          ack?.({ ok: false, error: 'Forbidden: Only Host or Co-DJ may force-resolve a Soundclash battle.' });
          return;
        }
        const res = await broadcastResolvedBattle(loungeId, user.id, payload?.tiebreakerTrackId);
        ack?.(res);
      }
    );

    socket.on(
      'lounge.moderate',
      (
        payload: {
          action?: 'mute' | 'unmute' | 'remove' | 'lock' | 'unlock' | 'promote_codj' | 'transfer_host';
          targetUserId?: string;
        },
        ack?: (res: unknown) => void
      ) => {
        const loungeId = socket.data.loungeId;
        if (!loungeId || !payload?.action) {
          ack?.({ ok: false, error: 'Invalid moderation payload.' });
          return;
        }
        const hostOnlyActions = new Set(['lock', 'unlock', 'remove', 'promote_codj', 'transfer_host']);
        const allowed = hostOnlyActions.has(payload.action)
          ? loungeManager.isHostInRoom(loungeId, user)
          : loungeManager.isHostOrCoDjInRoom(loungeId, user);

        if (!allowed) {
          ack?.({ ok: false, error: 'Forbidden: Insufficient room permissions for moderation action.' });
          return;
        }

        const res = loungeManager.moderateRoom(loungeId, payload.action, payload.targetUserId);
        if (!res.ok || !res.state) {
          ack?.({ ok: false, error: res.error });
          return;
        }

        if (payload.action === 'remove' && payload.targetUserId) {
          for (const [, connectedSocket] of io.sockets.sockets) {
            const targetSock = connectedSocket as AuthedSocket;
            if (
              targetSock.data.loungeId === loungeId &&
              targetSock.data.user?.id === payload.targetUserId
            ) {
              targetSock.emit(
                'lounge.removed',
                envelope('lounge.removed', loungeId, {
                  reason: 'You have been removed from this Lounge by the Host.',
                })
              );
              targetSock.leave(loungeId);
              targetSock.data.loungeId = undefined;
            }
          }
        }

        io.to(loungeId).emit(
          'lounge.state.sync',
          envelope('lounge.state.sync', loungeId, { state: res.state })
        );
        ack?.({ ok: true, state: res.state });
      }
    );

    socket.on('disconnect', () => {
      const loungeId = socket.data.loungeId;
      if (!loungeId) return;
      const left = loungeManager.leaveParticipant(loungeId, user.id);
      if (!left) return;

      io.to(loungeId).emit(
        'lounge.presence.update',
        envelope('lounge.presence.update', loungeId, {
          participantId: user.id,
          action: 'left',
          participantCount: left.state.participants.length,
          participants: left.state.participants,
          hostDisconnected: left.state.hostDisconnected,
          queueFrozen: left.state.queueFrozen,
          actingHostUserId: left.state.actingHostUserId,
        })
      );

      // Only broadcast & persist disconnect notices when remaining listeners are in the room
      if ((left.promotedCoDjId || left.frozen) && left.state.participants.length > 0) {
        const notice = left.promotedCoDjId
          ? 'Host disconnected — Acting Host automatically promoted to Co-DJ.'
          : 'Host disconnected — Queue mutations frozen until Host reconnects.';
        const sysMsg = loungeManager.addSystemOrAiMessage(loungeId, {
          msgType: 'system',
          displayName: 'Studio System',
          body: notice,
        });
        io.to(loungeId).emit('lounge.chat.message', envelope('lounge.chat.message', loungeId, sysMsg));
      }
    });
  });

  return io;
}
