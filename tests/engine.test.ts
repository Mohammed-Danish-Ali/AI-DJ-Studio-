import test from 'node:test';
import assert from 'node:assert/strict';
import { io as createSocketClient, type Socket } from 'socket.io-client';
import type { AddressInfo } from 'net';
import {
  evaluateBpmCompatibility,
  evaluateCamelotRelation,
  selectBestSegue,
  validateAcousticProfile,
} from '../server/engine/acousticMatcher';
import {
  aggregateRollingSentiment,
  scoreChatMessage,
  type SentimentTick,
} from '../server/engine/sentimentEngine';
import {
  applyQueueUpvote,
  createInitialLoungeState,
  handleHostDisconnect,
  handleHostReconnect,
  openSoundclashBattle,
  resolveSoundclashBattle,
  submitSoundclashCandidate,
  voteSoundclashCandidate,
} from '../server/engine/queueStateMachine';
import {
  evaluatePrecisionAtK,
  generateRecommendations,
  type InteractionRecord,
} from '../server/engine/recommendationEngine';
import { SEED_TRACKS } from '../server/db/seedData';
import { createAppServer } from '../server';
import { isValidAuthSession } from '../src/lib/apiClient';
import type { SentimentBucket, Track } from '../shared/types';

// ---------------------------------------------------------------------------
// 1. Acoustic Feature Matching Rules (PRD Section 6.2 — 100% hard constraint)
// ---------------------------------------------------------------------------

test('Acoustic matcher enforces BPM +-8% direct, half-time, and double-time rules', () => {
  // 120 BPM direct range: 110.4 .. 129.6
  assert.equal(evaluateBpmCompatibility(120, 129.6, 8).compatible, true);
  assert.equal(evaluateBpmCompatibility(120, 110.4, 8).compatible, true);
  assert.equal(evaluateBpmCompatibility(120, 131.0, 8).compatible, false);

  // Half-time & double-time clean multiples
  const half = evaluateBpmCompatibility(124, 62, 8);
  assert.equal(half.compatible, true);
  assert.equal(half.mode, 'half_time');

  const dbl = evaluateBpmCompatibility(64, 128, 8);
  assert.equal(dbl.compatible, true);
  assert.equal(dbl.mode, 'double_time');

  // Outside tolerance even for half/double
  assert.equal(evaluateBpmCompatibility(120, 85, 8).compatible, false);
});

test('Acoustic matcher enforces Camelot Wheel 24-key harmonic compatibility including 12<->1 wrap', () => {
  assert.equal(evaluateCamelotRelation('8A', '8A'), 'identical');
  assert.equal(evaluateCamelotRelation('8A', '7A'), 'adjacent');
  assert.equal(evaluateCamelotRelation('8A', '9A'), 'adjacent');
  assert.equal(evaluateCamelotRelation('8A', '8B'), 'relative');
  assert.equal(evaluateCamelotRelation('12A', '1A'), 'adjacent');
  assert.equal(evaluateCamelotRelation('1B', '12B'), 'adjacent');

  // Disqualified clashes
  assert.equal(evaluateCamelotRelation('8A', '10A'), 'clash');
  assert.equal(evaluateCamelotRelation('8A', '9B'), 'clash');
  assert.equal(evaluateCamelotRelation('8A', '3A'), 'clash');
  assert.equal(evaluateCamelotRelation('12A', '1B'), 'clash');
});

test('AI DJ segue selector achieves 100% rule compliance across 30 simulated segue decisions', () => {
  const sentimentLevels = [0.15, 0.35, 0.5, 0.72, 0.92];
  let simulatedCount = 0;

  for (let i = 0; i < 30; i++) {
    const currentTrack = SEED_TRACKS[i % SEED_TRACKS.length];
    const sentiment = sentimentLevels[i % sentimentLevels.length];
    const recentlyPlayed = [SEED_TRACKS[(i + 1) % SEED_TRACKS.length].id];

    const selected = selectBestSegue({
      currentTrack,
      candidates: SEED_TRACKS,
      sentimentScore: sentiment,
      recentlyPlayedTrackIds: recentlyPlayed,
      bpmTolerancePct: 8,
    });

    if (selected) {
      simulatedCount += 1;
      const bpmCheck = evaluateBpmCompatibility(
        currentTrack.acoustic.bpm,
        selected.track.acoustic.bpm,
        8
      );
      const keyCheck = evaluateCamelotRelation(
        currentTrack.acoustic.camelotKey,
        selected.track.acoustic.camelotKey
      );
      assert.equal(bpmCheck.compatible, true, `BPM rule violated on sim #${i}`);
      assert.notEqual(keyCheck, 'clash', `Camelot clash selected on sim #${i}`);
      assert.notEqual(selected.track.id, currentTrack.id);
    }
  }

  assert.ok(simulatedCount >= 25, `Expected >=25 valid simulated segues, got ${simulatedCount}`);
});

test('Acoustic profile upload validator accepts valid profiles and rejects invalid BPM/key/energy', () => {
  const valid = validateAcousticProfile({
    bpm: 124,
    camelotKey: '8a',
    energy: 0.78,
    valence: 0.65,
  });
  assert.equal(valid.valid, true);
  assert.equal(valid.sanitized?.camelotKey, '8A');

  const invalid = validateAcousticProfile({
    bpm: -10,
    camelotKey: '13Z',
    energy: 1.4,
    valence: -0.2,
  });
  assert.equal(invalid.valid, false);
  assert.equal(invalid.errors.length, 4);
});

// ---------------------------------------------------------------------------
// 2. Sentiment Engine Accuracy & Rolling Tone Shift (PRD KPI >= 85%)
// ---------------------------------------------------------------------------

test('Sentiment scorer achieves >= 85% accuracy on a 30-message labeled DJ Lounge dataset', () => {
  const dataset: Array<{ text: string; expected: SentimentBucket }> = [
    // 10 positive
    { text: 'This drop is absolute fire!!', expected: 'positive' },
    { text: 'Banger track, keep it going!', expected: 'positive' },
    { text: 'Loving the smooth transition right now 🔥', expected: 'positive' },
    { text: 'Let’s go! Pure euphoric energy!', expected: 'positive' },
    { text: 'What a seamless segue, goosebumps', expected: 'positive' },
    { text: 'This groove slaps so hard 🙌', expected: 'positive' },
    { text: 'Incredible synth work, super hyped', expected: 'positive' },
    { text: 'Turn it up, best track of the night!', expected: 'positive' },
    { text: 'Perfect vibe in the room tonight', expected: 'positive' },
    { text: 'Masterpiece bassline, dancing nonstop 💃', expected: 'positive' },
    // 10 neutral
    { text: 'What BPM is this track playing at?', expected: 'neutral' },
    { text: 'Joined the lounge from Berlin', expected: 'neutral' },
    { text: 'Who produced this cut?', expected: 'neutral' },
    { text: 'Checking the queue order for next slot', expected: 'neutral' },
    { text: 'Is Soundclash open yet?', expected: 'neutral' },
    { text: 'Listening on studio headphones tonight', expected: 'neutral' },
    { text: 'How many people are in the room?', expected: 'neutral' },
    { text: 'Sharing the invite code with a friend', expected: 'neutral' },
    { text: 'Track duration is around three minutes', expected: 'neutral' },
    { text: 'Wait which Camelot key are we in?', expected: 'neutral' },
    // 10 negative
    { text: 'Skip this track, way too slow', expected: 'negative' },
    { text: 'Honestly pretty boring, putting me to sleep 😴', expected: 'negative' },
    { text: 'That clash totally killed the vibe', expected: 'negative' },
    { text: 'Energy died, feels really flat and tired', expected: 'negative' },
    { text: 'Not feeling this one at all, skip now', expected: 'negative' },
    { text: 'Too harsh and muddy, please change the track', expected: 'negative' },
    { text: 'Ugh this is dragging, total snooze 💤', expected: 'negative' },
    { text: 'Awful transition, sounded offbeat', expected: 'negative' },
    { text: 'Room feels exhausted, way too weak', expected: 'negative' },
    { text: 'Hate this track, worst pick tonight 👎', expected: 'negative' },
  ];

  let correct = 0;
  for (const row of dataset) {
    const res = scoreChatMessage(row.text);
    if (res.bucket === row.expected) correct += 1;
  }

  const accuracy = correct / dataset.length;
  assert.ok(
    accuracy >= 0.85,
    `Expected sentiment accuracy >= 85%, got ${(accuracy * 100).toFixed(1)}% (${correct}/${dataset.length})`
  );
});

test('Rolling sentiment visibly reacts within one aggregation window to a shift in chat tone', () => {
  const baseTime = 1_700_000_000_000;
  const ticks: SentimentTick[] = [
    { ...scoreChatMessage('This track is fire!'), ts: baseTime },
    { ...scoreChatMessage('Amazing groove, super hyped!'), ts: baseTime + 5000 },
    { ...scoreChatMessage('Loving this energy 🔥'), ts: baseTime + 10000 },
  ];

  const before = aggregateRollingSentiment(ticks, baseTime + 12000, 60);
  assert.ok(before.rollingScore > 0.7, `Expected positive rolling score, got ${before.rollingScore}`);

  // Burst of negative messages inside the same 60s window
  const negMessages = [
    'Skip this, way too slow',
    'Boring track, putting me to sleep 😴',
    'Killed the vibe, energy is dead',
    'Awful and flat, change this now',
    'Not feeling this at all 👎',
  ];
  negMessages.forEach((msg, i) => {
    const scored = scoreChatMessage(msg);
    ticks.push({ score: scored.score, bucket: scored.bucket, ts: baseTime + 20000 + i * 2000 });
  });

  const after = aggregateRollingSentiment(ticks, baseTime + 32000, 60);
  assert.ok(
    after.rollingScore < before.rollingScore - 0.3,
    `Expected sharp downward shift; before=${before.rollingScore}, after=${after.rollingScore}`
  );
  assert.equal(after.trend, 'cooling');
});

// ---------------------------------------------------------------------------
// 3. Queue State Machine: Concurrent Votes, Soundclash & Host Disconnect
// ---------------------------------------------------------------------------

test('Queue state machine produces deterministic order under concurrent votes and Soundclash resolution', () => {
  const initial = createInitialLoungeState({
    loungeId: 'lg_test',
    name: 'Test Room',
    inviteCode: 'SP-TEST',
    hostUserId: 'u_host',
    vibeProfile: 'House',
    seedTrackId: 't_2001',
    initialQueueTrackIds: ['t_2002', 't_2003', 't_2004', 't_2005'],
    settings: { maxParticipants: 20, aiVerbosity: 'normal', bpmTolerancePct: 8, soundclashEnabled: true },
  });

  // Apply votes in two different interleaving orders -> must produce identical queue order
  let orderA = applyQueueUpvote(initial, 'u_1', 't_2004').state;
  orderA = applyQueueUpvote(orderA, 'u_2', 't_2004').state;
  orderA = applyQueueUpvote(orderA, 'u_3', 't_2003').state;

  let orderB = applyQueueUpvote(initial, 'u_3', 't_2003').state;
  orderB = applyQueueUpvote(orderB, 'u_2', 't_2004').state;
  orderB = applyQueueUpvote(orderB, 'u_1', 't_2004').state;

  assert.deepEqual(
    orderA.queue.map((q) => ({ trackId: q.trackId, pos: q.position, votes: q.voteCount })),
    orderB.queue.map((q) => ({ trackId: q.trackId, pos: q.position, votes: q.voteCount }))
  );
  assert.equal(orderA.queue[0].trackId, 't_2004');
  assert.equal(orderA.queue[0].position, 1000);
  assert.equal(orderA.queue[1].trackId, 't_2003');
  assert.equal(orderA.queue[1].position, 2000);

  // Soundclash lifecycle -> winner splices into Next Up #1
  let scState = submitSoundclashCandidate(orderA, 't_2006', 'u_1', 'Listener 1').state;
  scState = submitSoundclashCandidate(scState, 't_2005', 'u_2', 'Listener 2').state;
  scState = openSoundclashBattle(scState, 45).state;
  scState = voteSoundclashCandidate(scState, 'u_1', 't_2005').state;
  scState = voteSoundclashCandidate(scState, 'u_2', 't_2005').state;
  scState = voteSoundclashCandidate(scState, 'u_3', 't_2006').state;

  const tracksById = new Map<string, Track>(SEED_TRACKS.map((t) => [t.id, t]));
  const resolved = resolveSoundclashBattle(scState, tracksById);
  assert.equal(resolved.ok, true);
  assert.equal(resolved.winningTrackId, 't_2005');
  assert.equal(resolved.state.queue[0].trackId, 't_2005');
  assert.equal(resolved.state.queue[0].source, 'soundclash');
});

test('Host disconnect deterministically freezes queue or promotes Co-DJ, and restores on reconnect', () => {
  let state = createInitialLoungeState({
    loungeId: 'lg_disc',
    name: 'Disconnect Test',
    inviteCode: 'SP-DISC',
    hostUserId: 'u_host',
    vibeProfile: 'Techno',
    seedTrackId: 't_2001',
    initialQueueTrackIds: ['t_2002', 't_2003'],
    settings: { maxParticipants: 10, aiVerbosity: 'normal', bpmTolerancePct: 8, soundclashEnabled: true },
  });

  // Case A: Host + Listener only -> disconnecting Host freezes queue mutations
  state = handleHostReconnect(state, {
    userId: 'u_host',
    displayName: 'Host',
    role: 'host',
    roomRole: 'host',
    muted: false,
    connectedAt: 1000,
  });
  state = handleHostReconnect(state, {
    userId: 'u_list',
    displayName: 'Listener',
    role: 'listener',
    roomRole: 'listener',
    muted: false,
    connectedAt: 1100,
  });

  const frozenResult = handleHostDisconnect(state, 'u_host');
  assert.equal(frozenResult.frozen, true);
  assert.equal(frozenResult.state.hostDisconnected, true);
  assert.equal(frozenResult.state.queueFrozen, true);

  const blockedVote = applyQueueUpvote(frozenResult.state, 'u_list', 't_2002');
  assert.equal(blockedVote.ok, false);

  // Case B: Co-DJ present -> disconnecting Host promotes Co-DJ and keeps queue live
  let stateWithCoDj = handleHostReconnect(frozenResult.state, {
    userId: 'u_host',
    displayName: 'Host',
    role: 'host',
    roomRole: 'host',
    muted: false,
    connectedAt: 2000,
  });
  assert.equal(stateWithCoDj.queueFrozen, false);

  stateWithCoDj = handleHostReconnect(stateWithCoDj, {
    userId: 'u_codj',
    displayName: 'Co-DJ',
    role: 'co_dj',
    roomRole: 'co_dj',
    muted: false,
    connectedAt: 2100,
  });

  const promotedResult = handleHostDisconnect(stateWithCoDj, 'u_host');
  assert.equal(promotedResult.frozen, false);
  assert.equal(promotedResult.promotedCoDjId, 'u_codj');
  assert.equal(promotedResult.state.actingHostUserId, 'u_codj');
});

// ---------------------------------------------------------------------------
// 4. Recommendation Engine Offline Precision@5 >= 0.6 (PRD KPI)
// ---------------------------------------------------------------------------

test('Hybrid recommendation engine achieves Precision@5 >= 0.6 on held-out interaction set', () => {
  // User u_eval loves 124-128 BPM 8A/9A high-energy house & co-listens with u_peer
  const trainingInteractions: InteractionRecord[] = [
    { userId: 'u_eval', trackId: 't_2001', playedSeconds: 214, completed: true, liked: true, coListenedWith: ['u_peer'], createdAt: '2026-09-01T10:00:00Z' },
    { userId: 'u_peer', trackId: 't_2001', playedSeconds: 214, completed: true, liked: true, coListenedWith: ['u_eval'], createdAt: '2026-09-01T10:00:00Z' },
    { userId: 'u_peer', trackId: 't_2003', playedSeconds: 206, completed: true, liked: true, coListenedWith: ['u_eval'], createdAt: '2026-09-01T10:05:00Z' },
    { userId: 'u_peer', trackId: 't_2005', playedSeconds: 232, completed: true, liked: true, coListenedWith: ['u_eval'], createdAt: '2026-09-01T10:10:00Z' },
    { userId: 'u_peer', trackId: 't_2007', playedSeconds: 198, completed: true, liked: true, coListenedWith: ['u_eval'], createdAt: '2026-09-01T10:15:00Z' },
    { userId: 'u_peer', trackId: 't_2009', playedSeconds: 204, completed: true, liked: true, coListenedWith: ['u_eval'], createdAt: '2026-09-01T10:20:00Z' },
  ];

  // Held-out relevant tracks matching u_eval's acoustic + co-listening cluster
  const heldOutRelevant = new Set(['t_2003', 't_2005', 't_2007', 't_2009', 't_2010']);

  const recs = generateRecommendations({
    userId: 'u_eval',
    tracks: SEED_TRACKS,
    interactions: trainingInteractions,
    limit: 5,
    excludeAlreadyInteracted: true,
  });

  const precisionAt5 = evaluatePrecisionAtK(
    recs.map((r) => r.track.id),
    heldOutRelevant,
    5
  );
  assert.ok(precisionAt5 >= 0.6, `Expected Precision@5 >= 0.6, got ${precisionAt5}`);
});

// ---------------------------------------------------------------------------
// 5. End-to-End Integration: JWT Auth, 4-Tier RBAC, Analytics & Live Socket Sync
// ---------------------------------------------------------------------------

test('End-to-end REST RBAC enforcement, JWT refresh, analytics reconciliation, and multi-client Socket.io sync (<100ms)', async () => {
  const server = await createAppServer({ dbPath: ':memory:', attachVite: false });
  await new Promise<void>((resolve) => server.httpServer.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.httpServer.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  let hostSocket: Socket | null = null;
  let listenerSocket: Socket | null = null;

  try {
    // Login as Host, Listener, and claim Admin
    const hostLogin = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'host@aidj.studio', password: 'HostDemo2026!' }),
    }).then((r) => r.json());
    assert.ok(hostLogin.accessToken);
    assert.ok(hostLogin.refreshToken);

    // Verify refresh token rotation
    const refreshed = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken: hostLogin.refreshToken }),
    }).then((r) => r.json());
    assert.ok(refreshed.accessToken);
    const hostToken = refreshed.accessToken as string;

    const listenerLogin = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'listener@aidj.studio', password: 'ListenerDemo2026!' }),
    }).then((r) => r.json());
    const listenerToken = listenerLogin.accessToken as string;

    const adminClaim = await fetch(`${baseUrl}/api/v1/auth/admin-claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'admin@aidj.studio',
        displayName: 'Studio Admin',
        password: 'AdminClaimed2026!',
      }),
    }).then((r) => r.json());
    const adminToken = adminClaim.accessToken as string;
    assert.equal(adminClaim.user.role, 'admin');

    // RBAC Check 1: Listener CANNOT create a Lounge (Host/Admin only -> 403)
    const listenerCreateLounge = await fetch(`${baseUrl}/api/v1/lounges`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${listenerToken}`,
      },
      body: JSON.stringify({ seedTrackId: 't_2001', vibeProfile: 'House' }),
    });
    assert.equal(listenerCreateLounge.status, 403);

    // RBAC Check 2: Host CANNOT upload acoustic track profile (Admin only -> 403)
    const hostUploadTrack = await fetch(`${baseUrl}/api/v1/tracks`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${hostToken}`,
      },
      body: JSON.stringify({
        title: 'Unauthorized Track',
        artist: 'Test',
        bpm: 124,
        camelotKey: '8A',
        energy: 0.7,
        valence: 0.6,
      }),
    });
    assert.equal(hostUploadTrack.status, 403);

    // RBAC Check 3: Admin invalid upload returns 400; valid upload returns 201
    const adminBadUpload = await fetch(`${baseUrl}/api/v1/tracks`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        title: 'Bad Key Track',
        artist: 'Tester',
        bpm: 124,
        camelotKey: '99Z',
        energy: 0.7,
        valence: 0.6,
      }),
    });
    assert.equal(adminBadUpload.status, 400);

    const adminGoodUpload = await fetch(`${baseUrl}/api/v1/tracks`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        title: 'Midnight Telemetry',
        artist: 'Studio QA',
        bpm: 124,
        camelotKey: '8A',
        energy: 0.76,
        valence: 0.68,
        timeline: [{ ts: 15, type: 'trivia', text: 'Uploaded via automated integration test.' }],
      }),
    });
    assert.equal(adminGoodUpload.status, 201);

    // Host creates a live Lounge (PRD 7.3.1)
    const createLoungeRes = await fetch(`${baseUrl}/api/v1/lounges`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${hostToken}`,
      },
      body: JSON.stringify({
        name: 'Integration Sync Lounge',
        seedTrackId: 't_2001',
        vibeProfile: 'High-Energy EDM',
        maxParticipants: 40,
        bpmTolerancePct: 8,
        soundclashEnabled: true,
        aiVerbosity: 'normal',
      }),
    });
    assert.equal(createLoungeRes.status, 201);
    const createdLounge = await createLoungeRes.json();
    const loungeId = createdLounge.loungeId as string;

    // Connect two authenticated Socket.io clients (Host + Listener)
    hostSocket = createSocketClient(baseUrl, { auth: { token: hostToken }, transports: ['websocket'] });
    listenerSocket = createSocketClient(baseUrl, { auth: { token: listenerToken }, transports: ['websocket'] });

    await Promise.all([
      new Promise<void>((res, rej) => {
        hostSocket!.on('connect', () => res());
        hostSocket!.on('connect_error', rej);
      }),
      new Promise<void>((res, rej) => {
        listenerSocket!.on('connect', () => res());
        listenerSocket!.on('connect_error', rej);
      }),
    ]);

    // Both join the Lounge
    await Promise.all([
      new Promise<void>((res) => hostSocket!.emit('lounge.join', { loungeId }, () => res())),
      new Promise<void>((res) => listenerSocket!.emit('lounge.join', { loungeId }, () => res())),
    ]);

    // Measure live queue sync drift across two clients on upvote (< 100ms KPI)
    const hostUpdates: Array<{ order: string[]; ts: number }> = [];
    const listenerUpdates: Array<{ order: string[]; ts: number }> = [];

    hostSocket.on('lounge.queue.update', (env: { payload: { queue: Array<{ trackId: string }> } }) => {
      hostUpdates.push({ order: env.payload.queue.map((q) => q.trackId), ts: Date.now() });
    });
    listenerSocket.on('lounge.queue.update', (env: { payload: { queue: Array<{ trackId: string }> } }) => {
      listenerUpdates.push({ order: env.payload.queue.map((q) => q.trackId), ts: Date.now() });
    });

    // Concurrent votes from Host and Listener on different tracks
    await Promise.all([
      new Promise<void>((res) => hostSocket!.emit('lounge.queue.vote', { trackId: 't_2004' }, () => res())),
      new Promise<void>((res) => listenerSocket!.emit('lounge.queue.vote', { trackId: 't_2005' }, () => res())),
    ]);
    await new Promise((r) => setTimeout(r, 80));

    assert.ok(hostUpdates.length >= 2);
    assert.ok(listenerUpdates.length >= 2);
    // Final order must match identically on both clients
    const finalHostOrder = hostUpdates[hostUpdates.length - 1].order;
    const finalListenerOrder = listenerUpdates[listenerUpdates.length - 1].order;
    assert.deepEqual(finalHostOrder, finalListenerOrder);

    const syncDriftMs = Math.abs(
      hostUpdates[hostUpdates.length - 1].ts - listenerUpdates[listenerUpdates.length - 1].ts
    );
    assert.ok(syncDriftMs < 100, `Expected queue sync drift < 100ms, measured ${syncDriftMs}ms`);

    // WebSocket RBAC check: Listener cannot force-promote a track
    const rbacWsRes = await new Promise<{ ok: boolean; error?: string }>((res) =>
      listenerSocket!.emit('lounge.queue.promote', { trackId: 't_2005' }, res)
    );
    assert.equal(rbacWsRes.ok, false);
    assert.match(rbacWsRes.error ?? '', /Forbidden/i);

    // Session analytics reconciliation check
    const analyticsRes = await fetch(`${baseUrl}/api/v1/lounges/lg_77100/analytics`, {
      headers: { Authorization: `Bearer ${hostToken}` },
    }).then((r) => r.json());
    assert.equal(analyticsRes.analytics.soundclashCount, 2);
    assert.equal(analyticsRes.analytics.aiQuestionsCount, 2);
    assert.equal(analyticsRes.analytics.sentimentTimeline.length, 8);
  } finally {
    hostSocket?.disconnect();
    listenerSocket?.disconnect();
    await server.close();
  }
});

test('isValidAuthSession rejects malformed payloads and accepts complete AuthSession objects', () => {
  assert.equal(isValidAuthSession(null), false);
  assert.equal(isValidAuthSession({}), false);
  assert.equal(isValidAuthSession({ accessToken: 'tok', refreshToken: 'ref' }), false);
  assert.equal(isValidAuthSession({ user: {}, accessToken: 'tok', refreshToken: 'ref' }), false);
  assert.equal(
    isValidAuthSession({
      user: {
        id: 'u_1',
        email: 'host@aidj.studio',
        displayName: 'Elena Vance',
        role: 'host',
        createdAt: '2026-09-01T00:00:00Z',
      },
      accessToken: 'jwt-token',
      refreshToken: 'refresh-token',
      expiresInSeconds: 2700,
    }),
    true
  );
});

test('ADMIN_PASSCODE login auto-provisions Studio Admin and unmatched /api paths return JSON 404', async () => {
  const previousPasscode = process.env.ADMIN_PASSCODE;
  process.env.ADMIN_PASSCODE = 'SecretStudioPass2026!';

  const server = await createAppServer({ dbPath: ':memory:', attachVite: false });
  await new Promise<void>((resolve) => server.httpServer.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.httpServer.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const statusRes = await fetch(`${baseUrl}/api/v1/auth/admin-status`).then((r) => r.json());
    assert.equal(statusRes.adminClaimed, true);
    assert.equal(statusRes.envOverride, true);

    const adminLoginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin@aidj.studio', password: 'SecretStudioPass2026!' }),
    });
    assert.equal(adminLoginRes.status, 200);
    const adminSession = await adminLoginRes.json();
    assert.equal(isValidAuthSession(adminSession), true);
    assert.equal(adminSession.user.role, 'admin');
    assert.equal(adminSession.user.displayName, 'Studio Admin');

    const missingApiRes = await fetch(`${baseUrl}/api/v1/does-not-exist`);
    assert.equal(missingApiRes.status, 404);
    assert.match(missingApiRes.headers.get('content-type') ?? '', /application\/json/i);
    const missingBody = await missingApiRes.json();
    assert.equal(typeof missingBody.error, 'string');
  } finally {
    await server.close();
    if (previousPasscode === undefined) {
      delete process.env.ADMIN_PASSCODE;
    } else {
      process.env.ADMIN_PASSCODE = previousPasscode;
    }
  }
});

test('Removing a listener evicts their socket, replay restarts ended tracks, and 4-track Soundclash resets cleanly', async () => {
  const server = await createAppServer({ dbPath: ':memory:', attachVite: false });
  await new Promise<void>((resolve) => server.httpServer.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.httpServer.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  let hostSocket: Socket | null = null;
  let listenerSocket: Socket | null = null;

  try {
    const hostLogin = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'host@aidj.studio', password: 'HostDemo2026!' }),
    }).then((r) => r.json());
    const listenerLogin = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'listener@aidj.studio', password: 'ListenerDemo2026!' }),
    }).then((r) => r.json());

    hostSocket = createSocketClient(baseUrl, { auth: { token: hostLogin.accessToken }, transports: ['websocket'] });
    listenerSocket = createSocketClient(baseUrl, { auth: { token: listenerLogin.accessToken }, transports: ['websocket'] });

    await Promise.all([
      new Promise<void>((res, rej) => {
        hostSocket!.on('connect', () => res());
        hostSocket!.on('connect_error', rej);
      }),
      new Promise<void>((res, rej) => {
        listenerSocket!.on('connect', () => res());
        listenerSocket!.on('connect_error', rej);
      }),
    ]);

    const loungeId = 'lg_77120';
    await Promise.all([
      new Promise<void>((res) => hostSocket!.emit('lounge.join', { loungeId }, () => res())),
      new Promise<void>((res) => listenerSocket!.emit('lounge.join', { loungeId }, () => res())),
    ]);

    // 1. Removing listener emits lounge.removed and blocks subsequent chat/votes
    let removedEventReceived = false;
    listenerSocket.on('lounge.removed', () => {
      removedEventReceived = true;
    });

    const modRes = await new Promise<{ ok: boolean }>((res) =>
      hostSocket!.emit('lounge.moderate', { action: 'remove', targetUserId: listenerLogin.user.id }, res)
    );
    assert.equal(modRes.ok, true);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(removedEventReceived, true);

    const chatAfterBan = await new Promise<{ ok: boolean; error?: string }>((res) =>
      listenerSocket!.emit('lounge.chat.send', { body: 'Should be blocked' }, res)
    );
    assert.equal(chatAfterBan.ok, false);

    // 2. Replay at track end restarts elapsed seconds to 0
    server.loungeManager.setTransport(loungeId, 'seek_outro', 200);
    // Simulate reaching track end
    const pauseRes = server.loungeManager.setTransport(loungeId, 'pause', 200);
    assert.equal(pauseRes.ok, true);
    const playFromEnd = server.loungeManager.setTransport(loungeId, 'play', 180);
    assert.equal(playFromEnd.ok, true);
    if (playFromEnd.ok) {
      assert.equal(playFromEnd.state.playbackElapsedSeconds, 0);
    }

    // 3. 4-candidate Soundclash resolves and immediately allows a new round
    const candIds = ['t_2002', 't_2003', 't_2004', 't_2005'];
    for (const tid of candIds) {
      const sub = server.loungeManager.submitSoundclash(loungeId, tid, hostLogin.user);
      assert.equal(sub.ok, true);
    }
    const opened = server.loungeManager.openSoundclash(loungeId, 45);
    assert.equal(opened.ok, true);
    const resolved = server.loungeManager.resolveSoundclash(loungeId, hostLogin.user.id);
    assert.equal(resolved.ok, true);

    const nextRound = server.loungeManager.submitSoundclash(loungeId, 't_2006', hostLogin.user);
    assert.equal(nextRound.ok, true);
    if (nextRound.ok) {
      assert.equal(nextRound.state.soundclash.status, 'collecting');
      assert.equal(nextRound.state.soundclash.candidates.length, 1);
    }

    // 4. Ended lounge invite code returns HTTP 410 instead of joining ended room
    const endedLounge = server.db.listLoungeRecords().find((l) => l.status === 'ended');
    assert.ok(endedLounge);
    const endedJoinRes = await fetch(`${baseUrl}/api/v1/lounges/join/${endedLounge.inviteCode}`, {
      headers: { Authorization: `Bearer ${hostLogin.accessToken}` },
    });
    assert.equal(endedJoinRes.status, 410);

    // 5. Chat history limit returns the NEWEST N messages in chronological order
    for (let i = 1; i <= 5; i++) {
      server.db.saveChatMessage({
        messageId: `msg_order_${i}`,
        loungeId,
        userId: hostLogin.user.id,
        displayName: 'Host',
        msgType: 'chat',
        body: `Message ${i}`,
        sentimentBucket: 'neutral',
        sentimentScore: 0,
        tsSeconds: i,
        reactions: {},
        createdAt: new Date(Date.now() + i * 1000).toISOString(),
      });
    }
    const latestTwo = server.db.getChatHistory(loungeId, 2);
    assert.equal(latestTwo.length, 2);
    assert.equal(latestTwo[0].body, 'Message 4');
    assert.equal(latestTwo[1].body, 'Message 5');
  } finally {
    hostSocket?.disconnect();
    listenerSocket?.disconnect();
    await server.close();
  }
});
