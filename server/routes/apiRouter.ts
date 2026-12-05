import express from 'express';
import type { Server as SocketIOServer } from 'socket.io';
import type { AiVerbosity, TrackTimelineEvent, UserRole } from '../../shared/types';
import {
  type AuthenticatedRequest,
  createAuthMiddleware,
  hashRefreshToken,
  isSafeAssetUrl,
  issueTokenPair,
  requireRoles,
  sanitizeTextInput,
} from '../auth/authService';
import { type StudioDatabase, verifyPassword } from '../db/database';
import { rankValidSegues, validateAcousticProfile } from '../engine/acousticMatcher';
import { answerTrackQuestion, generateAiSegue } from '../engine/aiDjEngine';
import { buildAcousticTasteProfile, generateRecommendations } from '../engine/recommendationEngine';
import type { LoungeManager } from '../gateway/loungeManager';

export function createApiRouter(
  db: StudioDatabase,
  loungeManager: LoungeManager,
  getIo: () => SocketIOServer | null
): express.Router {
  const router = express.Router();
  const requireAuth = createAuthMiddleware(db);

  // ---- Health Check (Section 10.3) ----
  router.get('/health', (_req, res) => {
    res.json({
      status: 'ok',
      service: 'ai-dj-studio-api',
      gateway: 'socket.io',
      activeLounges: loungeManager.getActiveRoomCount(),
      catalogTracks: db.listTracks().length,
      timestamp: new Date().toISOString(),
    });
  });

  // ---- Auth & First-Run Admin Claim ----

  router.get('/auth/admin-status', (_req, res) => {
    const envConfigured = Boolean(process.env.ADMIN_PASSCODE && process.env.ADMIN_PASSCODE.trim().length >= 8);
    res.json({
      adminClaimed: envConfigured || db.hasClaimedAdmin(),
      envOverride: envConfigured,
    });
  });

  router.post('/auth/admin-claim', (req, res) => {
    const envPasscode = process.env.ADMIN_PASSCODE?.trim();
    const email = sanitizeTextInput(req.body?.email || 'admin@aidj.studio', 120).toLowerCase();
    const displayName = sanitizeTextInput(req.body?.displayName || 'Studio Admin', 80);
    const password = typeof req.body?.password === 'string' ? req.body.password : '';

    if (password.length < 8) {
      res.status(400).json({ error: 'Admin password must be at least 8 characters.' });
      return;
    }

    if (envPasscode && envPasscode.length >= 8) {
      if (password !== envPasscode) {
        res.status(403).json({ error: 'Invalid admin passcode.' });
        return;
      }
      let existing = db.getUserByEmail(email);
      if (!existing) {
        db.createUser({ email, password: envPasscode, displayName, role: 'admin' });
        existing = db.getUserByEmail(email);
      }
      if (!existing || existing.role !== 'admin') {
        res.status(403).json({ error: 'Account is not an admin.' });
        return;
      }
      const tokens = issueTokenPair(db, existing);
      res.json({
        user: {
          id: existing.id,
          email: existing.email,
          displayName: existing.displayName,
          role: existing.role,
          createdAt: existing.createdAt,
        },
        ...tokens,
      });
      return;
    }

    if (db.hasClaimedAdmin()) {
      res.status(409).json({ error: 'Admin account has already been claimed. Please use regular Sign In.' });
      return;
    }

    if (db.getUserByEmail(email)) {
      res.status(409).json({ error: 'That email is already registered. Choose a different admin email.' });
      return;
    }

    const adminUser = db.createUser({ email, password, displayName, role: 'admin' });
    const tokens = issueTokenPair(db, adminUser);
    res.status(201).json({ user: adminUser, ...tokens });
  });

  router.post('/auth/register', (req, res) => {
    const email = sanitizeTextInput(req.body?.email, 120).toLowerCase();
    const displayName = sanitizeTextInput(req.body?.displayName, 80);
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const requestedRole = sanitizeTextInput(req.body?.role, 20) as UserRole;

    if (!email || !email.includes('@')) {
      res.status(400).json({ error: 'Valid email address is required.' });
      return;
    }
    if (!displayName || displayName.length < 2) {
      res.status(400).json({ error: 'Display name must be at least 2 characters.' });
      return;
    }
    if (password.length < 8) {
      res.status(400).json({ error: 'Password must be at least 8 characters.' });
      return;
    }

    // Never allow self-registration directly into Admin role
    const allowedSelfRoles = new Set<UserRole>(['listener', 'co_dj', 'host']);
    const role: UserRole = allowedSelfRoles.has(requestedRole) ? requestedRole : 'listener';

    if (db.getUserByEmail(email)) {
      res.status(409).json({ error: 'An account with this email already exists.' });
      return;
    }

    const user = db.createUser({ email, password, displayName, role });
    const tokens = issueTokenPair(db, user);
    res.status(201).json({ user, ...tokens });
  });

  router.post('/auth/login', (req, res) => {
    const email = sanitizeTextInput(req.body?.email, 120).toLowerCase();
    const password = typeof req.body?.password === 'string' ? req.body.password : '';

    if (!email || !password) {
      res.status(400).json({ error: 'Email and password are required.' });
      return;
    }

    const envPasscode = process.env.ADMIN_PASSCODE?.trim();
    let user = db.getUserByEmail(email);

    // When ADMIN_PASSCODE is configured via env var, adminStatus reports adminClaimed=true
    // so the Admin tab submits to /auth/login. Auto-provision the admin user on first valid login.
    if (
      !user &&
      envPasscode &&
      envPasscode.length >= 8 &&
      password === envPasscode &&
      (email === 'admin@aidj.studio' || !db.hasClaimedAdmin())
    ) {
      db.createUser({
        email,
        password: envPasscode,
        displayName: 'Studio Admin',
        role: 'admin',
      });
      user = db.getUserByEmail(email);
    }

    if (!user) {
      res.status(401).json({ error: 'Invalid email or password.' });
      return;
    }

    // If ADMIN_PASSCODE is configured, allow it to override claimed admin hash
    const valid =
      user.role === 'admin' && envPasscode && envPasscode.length >= 8
        ? password === envPasscode
        : verifyPassword(password, user.passwordHash);

    if (!valid) {
      res.status(401).json({ error: 'Invalid email or password.' });
      return;
    }

    const profile = {
      id: user.id,
      email: user.email,
      displayName: user.displayName,
      role: user.role,
      createdAt: user.createdAt,
    };
    const tokens = issueTokenPair(db, profile);
    res.json({ user: profile, ...tokens });
  });

  router.post('/auth/refresh', (req, res) => {
    const refreshToken = typeof req.body?.refreshToken === 'string' ? req.body.refreshToken.trim() : '';
    if (!refreshToken) {
      res.status(400).json({ error: 'Refresh token is required.' });
      return;
    }
    const consumed = db.consumeRefreshToken(hashRefreshToken(refreshToken));
    if (!consumed || consumed.expiresAt < Date.now()) {
      res.status(401).json({ error: 'Refresh token is invalid or expired.' });
      return;
    }
    const user = db.getUserById(consumed.userId);
    if (!user) {
      res.status(401).json({ error: 'User not found.' });
      return;
    }
    const profile = {
      id: user.id,
      email: user.email,
      displayName: user.displayName,
      role: user.role,
      createdAt: user.createdAt,
    };
    const tokens = issueTokenPair(db, profile);
    res.json({ user: profile, ...tokens });
  });

  router.post('/auth/logout', requireAuth, (req: AuthenticatedRequest, res) => {
    db.revokeRefreshTokensForUser(req.user!.id);
    res.json({ ok: true });
  });

  router.get('/auth/me', requireAuth, (req: AuthenticatedRequest, res) => {
    res.json({ user: req.user });
  });

  // ---- Track Catalog & Mandatory Endpoint 7.3.2 ----

  router.get('/tracks', requireAuth, (req, res) => {
    const query = sanitizeTextInput(req.query.q, 80).toLowerCase();
    const keyFilter = sanitizeTextInput(req.query.key, 4).toUpperCase();
    let tracks = db.listTracks();
    if (query) {
      tracks = tracks.filter(
        (t) =>
          t.title.toLowerCase().includes(query) ||
          t.artist.toLowerCase().includes(query) ||
          t.genre.toLowerCase().includes(query)
      );
    }
    if (keyFilter) {
      tracks = tracks.filter((t) => t.acoustic.camelotKey === keyFilter);
    }
    res.json({ tracks });
  });

  // PRD 7.3.2: GET /api/v1/tracks/:trackId/acoustic-profile
  router.get('/tracks/:trackId/acoustic-profile', requireAuth, (req, res) => {
    const track = db.getTrackById(sanitizeTextInput(req.params.trackId, 64));
    if (!track) {
      res.status(404).json({ error: 'Track not found.' });
      return;
    }
    res.json({
      trackId: track.id,
      title: track.title,
      artist: track.artist,
      genre: track.genre,
      durationSeconds: track.durationSeconds,
      acoustic: track.acoustic,
      timeline: track.timeline,
    });
  });

  // Admin-only acoustic feature upload & validation (PRD 6.3 & 10.1 RBAC)
  router.post('/tracks', requireAuth, requireRoles(['admin']), (req: AuthenticatedRequest, res) => {
    const title = sanitizeTextInput(req.body?.title, 120);
    const artist = sanitizeTextInput(req.body?.artist, 120);
    const genre = sanitizeTextInput(req.body?.genre || 'Electronic', 60);
    const durationSeconds = Number(req.body?.durationSeconds ?? 210);
    const audioAssetUrl = sanitizeTextInput(req.body?.audioAssetUrl || '/audio/custom-track.mp3', 240);

    const validation = validateAcousticProfile({
      bpm: req.body?.bpm ?? req.body?.acoustic?.bpm,
      camelotKey: req.body?.camelotKey ?? req.body?.acoustic?.camelotKey,
      energy: req.body?.energy ?? req.body?.acoustic?.energy,
      valence: req.body?.valence ?? req.body?.acoustic?.valence,
    });

    const errors: string[] = [...validation.errors];
    if (!title || title.length < 2) errors.push('Track title must be at least 2 characters.');
    if (!artist || artist.length < 2) errors.push('Artist name must be at least 2 characters.');
    if (!Number.isFinite(durationSeconds) || durationSeconds < 30 || durationSeconds > 1200) {
      errors.push('Duration must be between 30 and 1200 seconds.');
    }
    if (!isSafeAssetUrl(audioAssetUrl)) {
      errors.push('Audio asset URL must be a safe relative path or http/https URL.');
    }

    const rawTimeline = Array.isArray(req.body?.timeline) ? req.body.timeline : [];
    const allowedTypes = new Set<TrackTimelineEvent['type']>(['sample_credit', 'trivia', 'glossary']);
    const timeline: Array<{ ts: number; type: TrackTimelineEvent['type']; text: string }> = [];

    for (const entry of rawTimeline) {
      const ts = Number(entry?.ts ?? 0);
      const type = sanitizeTextInput(entry?.type, 24) as TrackTimelineEvent['type'];
      const text = sanitizeTextInput(entry?.text, 320);
      if (text && Number.isFinite(ts) && ts >= 0 && allowedTypes.has(type)) {
        timeline.push({ ts: Math.round(ts), type, text });
      }
    }

    if (errors.length > 0 || !validation.sanitized) {
      res.status(400).json({ error: errors.join(' '), details: errors });
      return;
    }

    const created = db.createTrack({
      title,
      artist,
      genre,
      durationSeconds: Math.round(durationSeconds),
      audioAssetUrl,
      bpm: validation.sanitized.bpm,
      camelotKey: validation.sanitized.camelotKey,
      energy: validation.sanitized.energy,
      valence: validation.sanitized.valence,
      timeline,
    });

    res.status(201).json({ track: created });
  });

  // ---- DJ Lounges & Mandatory Endpoint 7.3.1 ----

  router.get('/lounges', requireAuth, (_req, res) => {
    const records = db.listLoungeRecords();
    const enriched = records.map((r) => {
      const live = loungeManager.getRoomState(r.id);
      return {
        ...r,
        participantCount: live?.participants.length ?? 0,
        sentimentScore: live?.sentiment.rollingScore ?? 0.5,
      };
    });
    res.json({ lounges: enriched });
  });

  // PRD 7.3.1: POST /api/v1/lounges
  router.post(
    '/lounges',
    requireAuth,
    requireRoles(['host', 'admin']),
    (req: AuthenticatedRequest, res) => {
      const seedTrackId = sanitizeTextInput(req.body?.seedTrackId, 64);
      const vibeProfile = sanitizeTextInput(req.body?.vibeProfile || 'High-Energy EDM', 80);
      const name = sanitizeTextInput(req.body?.name, 100);
      const maxParticipants = Math.max(2, Math.min(50, Number(req.body?.maxParticipants) || 40));
      const bpmTolerancePct = Math.max(2, Math.min(20, Number(req.body?.bpmTolerancePct) || 8));
      const soundclashEnabled = req.body?.soundclashEnabled !== false;
      const rawVerbosity = sanitizeTextInput(req.body?.aiVerbosity || 'normal', 20);
      const aiVerbosity: AiVerbosity =
        rawVerbosity === 'concise' || rawVerbosity === 'expressive' ? rawVerbosity : 'normal';

      const seedTrack = db.getTrackById(seedTrackId);
      if (!seedTrack) {
        res.status(400).json({ error: 'Selected seedTrackId does not exist in catalog.' });
        return;
      }

      const initialQueueTrackIds = Array.isArray(req.body?.initialQueueTrackIds)
        ? (req.body.initialQueueTrackIds as unknown[])
            .map((id) => sanitizeTextInput(id, 64))
            .filter((id) => Boolean(db.getTrackById(id)))
        : undefined;

      const state = loungeManager.createLounge({
        hostUser: req.user!,
        name,
        seedTrackId,
        vibeProfile,
        maxParticipants,
        bpmTolerancePct,
        soundclashEnabled,
        aiVerbosity,
        initialQueueTrackIds,
      });

      res.status(201).json({
        loungeId: state.loungeId,
        name: state.name,
        inviteCode: state.inviteCode,
        status: state.status,
        hostUserId: state.hostUserId,
        createdAt: state.createdAt,
        state,
      });
    }
  );

  router.get('/lounges/join/:inviteCode', requireAuth, (req, res) => {
    const code = sanitizeTextInput(req.params.inviteCode, 24);
    const loungeId = loungeManager.findLoungeIdByInviteCode(code);
    if (!loungeId) {
      if (loungeManager.isEndedInviteCode(code)) {
        res.status(410).json({ error: `Lounge "${code}" has already ended.` });
        return;
      }
      res.status(404).json({ error: `No active Lounge found for invite code "${code}".` });
      return;
    }
    const state = loungeManager.getRoomState(loungeId);
    res.json({ loungeId, state });
  });

  router.get('/lounges/:id', requireAuth, (req, res) => {
    const loungeId = sanitizeTextInput(req.params.id, 64);
    const state = loungeManager.getRoomState(loungeId);
    const analytics = db.getSessionAnalytics(loungeId);
    if (!state && !analytics) {
      res.status(404).json({ error: 'Lounge not found.' });
      return;
    }
    res.json({
      state,
      analytics,
      chatHistory: db.getChatHistory(loungeId, 80),
    });
  });

  router.post(
    '/lounges/:id/end',
    requireAuth,
    (req: AuthenticatedRequest, res) => {
      const loungeId = sanitizeTextInput(req.params.id, 64);
      if (!loungeManager.isHostInRoom(loungeId, req.user!)) {
        res.status(403).json({ error: 'Forbidden: Only the Lounge Host or Admin may end this session.' });
        return;
      }
      loungeManager.endLounge(loungeId);
      const analytics = db.getSessionAnalytics(loungeId);
      const io = getIo();
      if (io) {
        io.to(loungeId).emit('lounge.ended', {
          event: 'lounge.ended',
          loungeId,
          payload: { analytics },
          ts: Date.now(),
        });
      }
      res.json({ ok: true, analytics });
    }
  );

  // ---- AI DJ Engine: Mandatory Endpoint 7.3.3 (Segue) + RAG Q&A ----

  // Preview deterministic harmonic candidates for current track
  router.get('/lounges/:id/ai/candidates', requireAuth, (req, res) => {
    const loungeId = sanitizeTextInput(req.params.id, 64);
    const state = loungeManager.getRoomState(loungeId);
    if (!state) {
      res.status(404).json({ error: 'Active Lounge not found.' });
      return;
    }
    const currentTrack = db.getTrackById(state.currentTrackId);
    if (!currentTrack) {
      res.status(404).json({ error: 'Current track not found.' });
      return;
    }
    const allTracks = db.listTracks();
    const queueTrackIds = state.queue.map((q) => q.trackId);
    const queueTracks = queueTrackIds
      .map((id) => allTracks.find((t) => t.id === id))
      .filter((t): t is NonNullable<typeof t> => Boolean(t));

    const candidates = queueTracks.length > 0 ? queueTracks : allTracks;
    const ranked = rankValidSegues({
      currentTrack,
      candidates,
      sentimentScore: state.sentiment.rollingScore,
      recentlyPlayedTrackIds: state.playedTrackIds,
      bpmTolerancePct: state.settings.bpmTolerancePct,
    });

    res.json({
      currentTrackId: currentTrack.id,
      sentimentScore: state.sentiment.rollingScore,
      bpmTolerancePct: state.settings.bpmTolerancePct,
      validSegues: ranked,
    });
  });

  // PRD 7.3.3: POST /api/v1/lounges/:id/ai/segue
  router.post('/lounges/:id/ai/segue', requireAuth, async (req: AuthenticatedRequest, res) => {
    const loungeId = sanitizeTextInput(req.params.id, 64);
    const state = loungeManager.getRoomState(loungeId);
    if (!state) {
      res.status(404).json({ error: 'Active Lounge not found.' });
      return;
    }

    const applyImmediately = req.body?.apply !== false;
    if (applyImmediately && !loungeManager.isHostOrCoDjInRoom(loungeId, req.user!)) {
      res.status(403).json({
        error: 'Forbidden: Only Host, Co-DJ, or Admin may trigger a live segue transition.',
      });
      return;
    }

    const currentTrackId = sanitizeTextInput(req.body?.currentTrackId || state.currentTrackId, 64);
    const currentTrack = db.getTrackById(currentTrackId);
    if (!currentTrack) {
      res.status(404).json({ error: 'Current track not found.' });
      return;
    }

    const allTracks = db.listTracks();
    const requestedCandidateIds: string[] = Array.isArray(req.body?.candidateTrackIds)
      ? (req.body.candidateTrackIds as unknown[]).map((id) => sanitizeTextInput(id, 64))
      : state.queue.map((q) => q.trackId);

    let candidateTracks = requestedCandidateIds
      .map((id) => allTracks.find((t) => t.id === id))
      .filter((t): t is NonNullable<typeof t> => Boolean(t));

    // If none of the queued tracks are harmonically compatible, fall back to full catalog
    const queueRanked = rankValidSegues({
      currentTrack,
      candidates: candidateTracks,
      sentimentScore: Number(req.body?.currentSentimentScore ?? state.sentiment.rollingScore),
      recentlyPlayedTrackIds: state.playedTrackIds,
      bpmTolerancePct: state.settings.bpmTolerancePct,
    });
    if (queueRanked.length === 0) {
      candidateTracks = allTracks;
    }

    const sentimentScore = Number.isFinite(Number(req.body?.currentSentimentScore))
      ? Number(req.body.currentSentimentScore)
      : state.sentiment.rollingScore;

    try {
      const segue = await generateAiSegue({
        currentTrack,
        candidates: candidateTracks,
        sentimentScore,
        recentlyPlayedTrackIds: state.playedTrackIds,
        bpmTolerancePct: state.settings.bpmTolerancePct,
        aiVerbosity: state.settings.aiVerbosity,
        vibeProfile: state.vibeProfile,
      });

      if (applyImmediately) {
        const applied = loungeManager.applySegue(loungeId, req.user!.id, segue.selectedTrackId, segue);
        const msg = loungeManager.addSystemOrAiMessage(loungeId, {
          msgType: 'dj_announcement',
          displayName: 'AI DJ',
          body: segue.transitionScript,
          sourceEvents: segue.sourceEvents,
          relatedTrackId: segue.selectedTrackId,
        });

        const io = getIo();
        if (io && applied.ok && applied.state) {
          io.to(loungeId).emit('lounge.ai.dj_announcement', {
            event: 'lounge.ai.dj_announcement',
            loungeId,
            payload: {
              text: segue.transitionScript,
              relatedTrackId: segue.selectedTrackId,
              sourceEvents: segue.sourceEvents,
              segueResult: segue,
              message: msg,
            },
            ts: Date.now(),
          });
          io.to(loungeId).emit('lounge.queue.update', {
            event: 'lounge.queue.update',
            loungeId,
            payload: {
              queue: applied.state.queue,
              currentTrackId: applied.state.currentTrackId,
              reason: 'segue',
            },
            ts: Date.now(),
          });
          io.to(loungeId).emit('lounge.state.sync', {
            event: 'lounge.state.sync',
            loungeId,
            payload: { state: applied.state },
            ts: Date.now(),
          });
          io.to(loungeId).emit('lounge.chat.message', {
            event: 'lounge.chat.message',
            loungeId,
            payload: msg,
            ts: Date.now(),
          });
        }
      }

      res.json(segue);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to generate AI DJ segue.';
      loungeManager.logEvent(loungeId, 'ai.segue.error', { error: message });
      res.status(502).json({ error: message });
    }
  });

  // Conversational RAG Q&A (any authenticated listener in the lounge)
  router.post('/lounges/:id/ai/qa', requireAuth, async (req: AuthenticatedRequest, res) => {
    const loungeId = sanitizeTextInput(req.params.id, 64);
    const question = sanitizeTextInput(req.body?.question, 260);
    if (!question || question.length < 3) {
      res.status(400).json({ error: 'Please enter a question about the current track.' });
      return;
    }

    const state = loungeManager.getRoomState(loungeId);
    if (!state) {
      res.status(404).json({ error: 'Active Lounge not found.' });
      return;
    }

    const currentTrack = db.getTrackById(state.currentTrackId);
    if (!currentTrack) {
      res.status(404).json({ error: 'Current track not found.' });
      return;
    }

    const recentTracks = state.playedTrackIds
      .slice(-3)
      .map((id) => db.getTrackById(id))
      .filter((t): t is NonNullable<typeof t> => Boolean(t));

    try {
      const qa = await answerTrackQuestion({
        question,
        currentTrack,
        recentTracks,
      });

      const msg = loungeManager.addSystemOrAiMessage(loungeId, {
        msgType: 'ai_answer',
        displayName: 'AI DJ',
        body: `Q (${req.user!.displayName}): "${question}" — ${qa.answer}`,
        sourceEvents: qa.sourceEvents,
        relatedTrackId: qa.relatedTrackId,
      });

      const io = getIo();
      if (io) {
        io.to(loungeId).emit('lounge.chat.message', {
          event: 'lounge.chat.message',
          loungeId,
          payload: msg,
          ts: Date.now(),
        });
      }

      loungeManager.logEvent(loungeId, 'ai.qa.answered', {
        userId: req.user!.id,
        grounded: qa.grounded,
        sourceEvents: qa.sourceEvents,
        latencyMs: qa.latencyMs,
      });

      res.json({ ...qa, message: msg });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'AI DJ Q&A request failed.';
      res.status(502).json({ error: message });
    }
  });

  // ---- Dashboard, Recommendations & Session Analytics (Epic 3) ----

  router.get('/lounges/:id/analytics', requireAuth, (req, res) => {
    const loungeId = sanitizeTextInput(req.params.id, 64);
    const analytics = db.getSessionAnalytics(loungeId);
    if (!analytics) {
      res.status(404).json({ error: 'Lounge analytics not found.' });
      return;
    }
    res.json({ analytics });
  });

  router.get('/recommendations', requireAuth, (req: AuthenticatedRequest, res) => {
    const tracks = db.listTracks();
    const interactions = db.listInteractions();
    const recommendations = generateRecommendations({
      userId: req.user!.id,
      tracks,
      interactions,
      limit: 6,
    });
    res.json({ recommendations });
  });

  router.post('/interactions', requireAuth, (req: AuthenticatedRequest, res) => {
    const trackId = sanitizeTextInput(req.body?.trackId, 64);
    if (!db.getTrackById(trackId)) {
      res.status(400).json({ error: 'Invalid trackId.' });
      return;
    }
    const playedSeconds = Number(req.body?.playedSeconds ?? 120);
    const completed = Boolean(req.body?.completed);
    const liked = Boolean(req.body?.liked);
    const coListenedWith = Array.isArray(req.body?.coListenedWith)
      ? (req.body.coListenedWith as unknown[]).map((id) => sanitizeTextInput(id, 64)).filter(Boolean)
      : [];

    db.recordInteraction({
      userId: req.user!.id,
      trackId,
      playedSeconds,
      completed,
      liked,
      coListenedWith,
    });

    const tracks = db.listTracks();
    const interactions = db.listInteractions();
    const recommendations = generateRecommendations({
      userId: req.user!.id,
      tracks,
      interactions,
      limit: 6,
    });
    const tasteProfile = buildAcousticTasteProfile(
      req.user!.id,
      interactions,
      new Map(tracks.map((t) => [t.id, t]))
    );

    res.status(201).json({ ok: true, recommendations, tasteProfile });
  });

  router.get('/dashboard/me', requireAuth, (req: AuthenticatedRequest, res) => {
    const tracks = db.listTracks();
    const tracksById = new Map(tracks.map((t) => [t.id, t]));
    const interactions = db.listInteractions();

    const tasteProfile = buildAcousticTasteProfile(req.user!.id, interactions, tracksById);
    const recommendations = generateRecommendations({
      userId: req.user!.id,
      tracks,
      interactions,
      limit: 6,
    });

    const allLounges = db.listLoungeRecords();
    const sessions = allLounges
      .map((l) => db.getSessionAnalytics(l.id))
      .filter((s): s is NonNullable<typeof s> => Boolean(s));

    const activeLounges = allLounges
      .filter((l) => l.status === 'live')
      .map((l) => {
        const runtime = loungeManager.getRoomState(l.id);
        return {
          loungeId: l.id,
          name: l.name,
          inviteCode: l.inviteCode,
          vibeProfile: l.vibeProfile,
          hostDisplayName: l.hostDisplayName,
          participantCount: runtime?.participants.length ?? 0,
          currentTrackId: runtime?.currentTrackId ?? l.currentTrackId,
          sentimentScore: runtime?.sentiment.rollingScore ?? 0.5,
        };
      });

    res.json({
      user: req.user,
      tasteProfile,
      recommendations,
      activeLounges,
      sessions,
    });
  });

  // Observability log snapshot (Host / Admin)
  router.get('/system/logs', requireAuth, requireRoles(['host', 'admin']), (_req, res) => {
    res.json({ logs: loungeManager.getRecentLogs(50) });
  });

  return router;
}
