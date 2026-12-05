import Database from 'better-sqlite3';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type {
  CamelotKey,
  ChatMessagePayload,
  LoungeStatus,
  SessionAnalyticsSummary,
  Track,
  TrackTimelineEvent,
  UserProfile,
  UserRole,
} from '../../shared/types';
import type { InteractionRecord } from '../engine/recommendationEngine';
import { SEED_TRACKS } from './seedData';

export interface DbUser extends UserProfile {
  passwordHash: string;
}

export interface PendingBatchEvent {
  kind: 'queue_event' | 'chat_message';
  loungeId: string;
  userId: string | null;
  type: string;
  payloadJson?: string;
  body?: string;
  sentimentScore?: number;
  tsSeconds?: number;
  messageId?: string;
  createdAt: string;
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [salt, keyHex] = parts;
  const derived = crypto.scryptSync(password, salt, 64);
  const storedBuf = Buffer.from(keyHex, 'hex');
  if (derived.length !== storedBuf.length) return false;
  return crypto.timingSafeEqual(derived, storedBuf);
}

export class StudioDatabase {
  public readonly db: Database.Database;
  private batchBuffer: PendingBatchEvent[] = [];
  private flushTimer: NodeJS.Timeout | null = null;

  constructor(dbPath?: string) {
    const targetPath = dbPath ?? path.resolve(process.cwd(), 'data', 'ai_dj_studio.sqlite');
    if (targetPath !== ':memory:') {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    }
    this.db = new Database(targetPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.initSchema();
    this.seedInitialData();
    this.startBatchFlusher();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        email TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        display_name TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('listener', 'co_dj', 'host', 'admin')),
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS refresh_tokens (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        expires_at INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tracks (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        artist TEXT NOT NULL,
        genre TEXT NOT NULL,
        duration_seconds INTEGER NOT NULL CHECK (duration_seconds > 0),
        audio_asset_url TEXT NOT NULL,
        cover_url TEXT,
        bpm REAL NOT NULL CHECK (bpm > 0 AND bpm <= 300),
        camelot_key TEXT NOT NULL,
        energy REAL NOT NULL CHECK (energy >= 0 AND energy <= 1),
        valence REAL NOT NULL CHECK (valence >= 0 AND valence <= 1),
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_tracks_acoustic ON tracks(bpm, camelot_key, energy, valence);

      CREATE TABLE IF NOT EXISTS track_timeline_events (
        id TEXT PRIMARY KEY,
        track_id TEXT NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
        ts_seconds INTEGER NOT NULL CHECK (ts_seconds >= 0),
        event_type TEXT NOT NULL CHECK (event_type IN ('sample_credit', 'trivia', 'glossary')),
        payload_text TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_timeline_track ON track_timeline_events(track_id);

      CREATE TABLE IF NOT EXISTS dj_lounges (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        invite_code TEXT UNIQUE NOT NULL,
        host_user_id TEXT NOT NULL REFERENCES users(id),
        vibe_profile TEXT NOT NULL,
        current_track_id TEXT NOT NULL REFERENCES tracks(id),
        status TEXT NOT NULL CHECK (status IN ('scheduled', 'live', 'ended')),
        bpm_tolerance_pct REAL NOT NULL DEFAULT 8,
        soundclash_enabled INTEGER NOT NULL DEFAULT 1,
        ai_verbosity TEXT NOT NULL DEFAULT 'normal',
        max_participants INTEGER NOT NULL DEFAULT 50,
        peak_participants INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        ended_at TEXT
      );

      CREATE TABLE IF NOT EXISTS queue_entries (
        id TEXT PRIMARY KEY,
        lounge_id TEXT NOT NULL REFERENCES dj_lounges(id) ON DELETE CASCADE,
        track_id TEXT NOT NULL REFERENCES tracks(id),
        position INTEGER NOT NULL,
        vote_count INTEGER NOT NULL DEFAULT 0,
        added_by_user_id TEXT NOT NULL REFERENCES users(id)
      );

      CREATE INDEX IF NOT EXISTS idx_queue_lounge_pos ON queue_entries(lounge_id, position);

      CREATE TABLE IF NOT EXISTS soundclash_battles (
        id TEXT PRIMARY KEY,
        lounge_id TEXT NOT NULL REFERENCES dj_lounges(id) ON DELETE CASCADE,
        opened_at TEXT NOT NULL,
        closes_at TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('open', 'resolved')),
        winning_track_id TEXT REFERENCES tracks(id)
      );

      CREATE TABLE IF NOT EXISTS soundclash_candidates (
        id TEXT PRIMARY KEY,
        battle_id TEXT NOT NULL REFERENCES soundclash_battles(id) ON DELETE CASCADE,
        track_id TEXT NOT NULL REFERENCES tracks(id),
        submitted_by_user_id TEXT NOT NULL REFERENCES users(id),
        vote_count INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS chat_messages (
        id TEXT PRIMARY KEY,
        lounge_id TEXT NOT NULL REFERENCES dj_lounges(id) ON DELETE CASCADE,
        user_id TEXT REFERENCES users(id),
        display_name TEXT NOT NULL,
        msg_type TEXT NOT NULL CHECK (msg_type IN ('chat', 'ai_answer', 'system', 'dj_announcement')),
        body TEXT NOT NULL,
        sentiment_bucket TEXT NOT NULL DEFAULT 'neutral',
        sentiment_score REAL NOT NULL DEFAULT 0,
        ts_seconds INTEGER NOT NULL DEFAULT 0,
        source_events_json TEXT,
        related_track_id TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_chat_lounge ON chat_messages(lounge_id, created_at);

      CREATE TABLE IF NOT EXISTS queue_events (
        id TEXT PRIMARY KEY,
        lounge_id TEXT NOT NULL REFERENCES dj_lounges(id) ON DELETE CASCADE,
        user_id TEXT REFERENCES users(id),
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        ts_ms INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_qevents_lounge ON queue_events(lounge_id, ts_ms);

      CREATE TABLE IF NOT EXISTS interactions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        track_id TEXT NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
        played_seconds INTEGER NOT NULL DEFAULT 0,
        completed INTEGER NOT NULL DEFAULT 0,
        liked INTEGER NOT NULL DEFAULT 0,
        co_listened_with_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_interactions_user ON interactions(user_id);
    `);
  }

  private seedInitialData(): void {
    const trackCount = (this.db.prepare('SELECT COUNT(*) as c FROM tracks').get() as { c: number }).c;
    if (trackCount === 0) {
      const insertTrack = this.db.prepare(`
        INSERT INTO tracks (id, title, artist, genre, duration_seconds, audio_asset_url, cover_url, bpm, camelot_key, energy, valence, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const insertEvent = this.db.prepare(`
        INSERT INTO track_timeline_events (id, track_id, ts_seconds, event_type, payload_text)
        VALUES (?, ?, ?, ?, ?)
      `);
      const now = new Date().toISOString();
      const tx = this.db.transaction(() => {
        for (const t of SEED_TRACKS) {
          insertTrack.run(
            t.id,
            t.title,
            t.artist,
            t.genre,
            t.durationSeconds,
            t.audioAssetUrl,
            t.coverUrl ?? null,
            t.acoustic.bpm,
            t.acoustic.camelotKey,
            t.acoustic.energy,
            t.acoustic.valence,
            now
          );
          for (const ev of t.timeline) {
            insertEvent.run(ev.id, t.id, ev.ts, ev.type, ev.text);
          }
        }
      });
      tx();
    }

    const userCount = (this.db.prepare('SELECT COUNT(*) as c FROM users').get() as { c: number }).c;
    if (userCount === 0) {
      const now = new Date().toISOString();
      const insertUser = this.db.prepare(`
        INSERT INTO users (id, email, password_hash, display_name, role, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `);
      // Non-admin studio personas for instant collaborative multi-role demo.
      // Admin account is NOT seeded with a hardcoded password — it is either verified via
      // process.env.ADMIN_PASSCODE or claimed atomically on first run via /api/v1/auth/admin-claim.
      insertUser.run('u_host_01', 'host@aidj.studio', hashPassword('HostDemo2026!'), 'Elena Vance (Host)', 'host', now);
      insertUser.run('u_codj_01', 'codj@aidj.studio', hashPassword('CoDjDemo2026!'), 'Marcus Chen (Co-DJ)', 'co_dj', now);
      insertUser.run('u_list_01', 'listener@aidj.studio', hashPassword('ListenerDemo2026!'), 'Priya Nair (Listener)', 'listener', now);
      insertUser.run('u_list_02', 'devon@aidj.studio', hashPassword('ListenerDemo2026!'), 'Devon Brooks (Listener)', 'listener', now);
    }

    // Seed historical lounge + interactions so Analytics & Hybrid Recommendation Rail are immediately grounded
    const loungeCount = (this.db.prepare('SELECT COUNT(*) as c FROM dj_lounges').get() as { c: number }).c;
    if (loungeCount === 0) {
      const twoHoursAgo = Date.now() - 2 * 60 * 60 * 1000;
      const endedAt = twoHoursAgo + 42 * 60 * 1000;

      this.db
        .prepare(`
          INSERT INTO dj_lounges (id, name, invite_code, host_user_id, vibe_profile, current_track_id, status, bpm_tolerance_pct, soundclash_enabled, ai_verbosity, max_participants, peak_participants, created_at, ended_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          'lg_77100',
          'Berlin Afterhours Warmup',
          'SP-8A24',
          'u_host_01',
          'High-Energy Melodic House',
          't_2003',
          'ended',
          8,
          1,
          'normal',
          40,
          18,
          new Date(twoHoursAgo).toISOString(),
          new Date(endedAt).toISOString()
        );

      const insertQEvent = this.db.prepare(`
        INSERT INTO queue_events (id, lounge_id, user_id, event_type, payload_json, ts_ms, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);

      const sentimentCurve = [0.54, 0.62, 0.71, 0.78, 0.66, 0.44, 0.58, 0.82];
      sentimentCurve.forEach((score, idx) => {
        const ts = twoHoursAgo + idx * 5 * 60 * 1000;
        insertQEvent.run(
          `qev_seed_s_${idx}`,
          'lg_77100',
          null,
          'sentimentTick',
          JSON.stringify({ rollingScore: score, sampleSize: 4 + idx }),
          ts,
          new Date(ts).toISOString()
        );
      });

      insertQEvent.run(
        'qev_seed_seg_1',
        'lg_77100',
        'u_host_01',
        'segue',
        JSON.stringify({ fromTrackId: 't_2001', toTrackId: 't_2005', camelotRelation: 'identical' }),
        twoHoursAgo + 6 * 60 * 1000,
        new Date(twoHoursAgo + 6 * 60 * 1000).toISOString()
      );
      insertQEvent.run(
        'qev_seed_seg_2',
        'lg_77100',
        'u_host_01',
        'segue',
        JSON.stringify({ fromTrackId: 't_2005', toTrackId: 't_2003', camelotRelation: 'adjacent' }),
        twoHoursAgo + 16 * 60 * 1000,
        new Date(twoHoursAgo + 16 * 60 * 1000).toISOString()
      );
      insertQEvent.run(
        'qev_seed_bat_1',
        'lg_77100',
        'u_host_01',
        'battleResolved',
        JSON.stringify({ battleId: 'bat_seed_1', winningTrackId: 't_2003', votes: 11 }),
        twoHoursAgo + 22 * 60 * 1000,
        new Date(twoHoursAgo + 22 * 60 * 1000).toISOString()
      );
      insertQEvent.run(
        'qev_seed_bat_2',
        'lg_77100',
        'u_codj_01',
        'battleResolved',
        JSON.stringify({ battleId: 'bat_seed_2', winningTrackId: 't_2009', votes: 14 }),
        twoHoursAgo + 34 * 60 * 1000,
        new Date(twoHoursAgo + 34 * 60 * 1000).toISOString()
      );

      this.db
        .prepare(`
          INSERT INTO chat_messages (id, lounge_id, user_id, display_name, msg_type, body, sentiment_bucket, sentiment_score, ts_seconds, source_events_json, related_track_id, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          'msg_seed_qa_1',
          'lg_77100',
          null,
          'AI DJ',
          'ai_answer',
          'The vocal chop in "Night Drive" is sampled from a 1981 Detroit soul 7-inch record ("Midnight Ember" by The Velours) [evt_5541].',
          'neutral',
          0,
          92,
          JSON.stringify(['evt_5541']),
          't_2001',
          new Date(twoHoursAgo + 8 * 60 * 1000).toISOString()
        );
      this.db
        .prepare(`
          INSERT INTO chat_messages (id, lounge_id, user_id, display_name, msg_type, body, sentiment_bucket, sentiment_score, ts_seconds, source_events_json, related_track_id, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          'msg_seed_qa_2',
          'lg_77100',
          null,
          'AI DJ',
          'ai_answer',
          '"Subzero Echo" runs a single Prophet-5 chord through a Roland RE-201 Space Echo tape delay [evt_5550].',
          'neutral',
          0,
          118,
          JSON.stringify(['evt_5550']),
          't_2005',
          new Date(twoHoursAgo + 19 * 60 * 1000).toISOString()
        );

      // Seed active default live lounge so users can immediately jump in or create a new one
      const liveCreated = new Date(Date.now() - 12 * 60 * 1000).toISOString();
      this.db
        .prepare(`
          INSERT INTO dj_lounges (id, name, invite_code, host_user_id, vibe_profile, current_track_id, status, bpm_tolerance_pct, soundclash_enabled, ai_verbosity, max_participants, peak_participants, created_at, ended_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          'lg_77120',
          'Main Studio Floor — 124 BPM',
          'SP-9X2L',
          'u_host_01',
          'High-Energy EDM & House',
          't_2001',
          'live',
          8,
          1,
          'normal',
          50,
          4,
          liveCreated,
          null
        );

      const seedInteractions: Array<{
        userId: string;
        trackId: string;
        playedSeconds: number;
        completed: boolean;
        liked: boolean;
        coListenedWith: string[];
      }> = [
        { userId: 'u_host_01', trackId: 't_2001', playedSeconds: 214, completed: true, liked: true, coListenedWith: ['u_codj_01', 'u_list_01'] },
        { userId: 'u_host_01', trackId: 't_2005', playedSeconds: 232, completed: true, liked: true, coListenedWith: ['u_codj_01', 'u_list_01'] },
        { userId: 'u_host_01', trackId: 't_2003', playedSeconds: 206, completed: true, liked: true, coListenedWith: ['u_codj_01'] },
        { userId: 'u_codj_01', trackId: 't_2001', playedSeconds: 210, completed: true, liked: true, coListenedWith: ['u_host_01', 'u_list_01'] },
        { userId: 'u_codj_01', trackId: 't_2005', playedSeconds: 225, completed: true, liked: true, coListenedWith: ['u_host_01'] },
        { userId: 'u_codj_01', trackId: 't_2009', playedSeconds: 204, completed: true, liked: true, coListenedWith: ['u_list_02'] },
        { userId: 'u_codj_01', trackId: 't_2007', playedSeconds: 198, completed: true, liked: true, coListenedWith: ['u_list_02'] },
        { userId: 'u_list_01', trackId: 't_2001', playedSeconds: 214, completed: true, liked: true, coListenedWith: ['u_host_01', 'u_codj_01'] },
        { userId: 'u_list_01', trackId: 't_2002', playedSeconds: 228, completed: true, liked: true, coListenedWith: ['u_list_02'] },
        { userId: 'u_list_01', trackId: 't_2006', playedSeconds: 200, completed: true, liked: false, coListenedWith: ['u_list_02'] },
        { userId: 'u_list_02', trackId: 't_2002', playedSeconds: 220, completed: true, liked: true, coListenedWith: ['u_list_01'] },
        { userId: 'u_list_02', trackId: 't_2009', playedSeconds: 204, completed: true, liked: true, coListenedWith: ['u_codj_01'] },
        { userId: 'u_list_02', trackId: 't_2010', playedSeconds: 210, completed: true, liked: true, coListenedWith: ['u_codj_01'] },
        { userId: 'u_list_02', trackId: 't_2004', playedSeconds: 240, completed: true, liked: true, coListenedWith: ['u_list_01'] },
      ];

      const insertInt = this.db.prepare(`
        INSERT INTO interactions (id, user_id, track_id, played_seconds, completed, liked, co_listened_with_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      seedInteractions.forEach((rec, i) => {
        insertInt.run(
          `int_seed_${i + 1}`,
          rec.userId,
          rec.trackId,
          rec.playedSeconds,
          rec.completed ? 1 : 0,
          rec.liked ? 1 : 0,
          JSON.stringify(rec.coListenedWith),
          new Date(twoHoursAgo + i * 120000).toISOString()
        );
      });
    }
  }

  private startBatchFlusher(): void {
    this.flushTimer = setInterval(() => {
      this.flushBatch();
    }, 1500);
    if (this.flushTimer.unref) {
      this.flushTimer.unref();
    }
  }

  public enqueueBatchEvent(event: PendingBatchEvent): void {
    this.batchBuffer.push(event);
    if (this.batchBuffer.length >= 25) {
      this.flushBatch();
    }
  }

  public flushBatch(): void {
    if (this.batchBuffer.length === 0) return;
    const toFlush = this.batchBuffer.splice(0, this.batchBuffer.length);
    const insertQueueEvent = this.db.prepare(`
      INSERT OR IGNORE INTO queue_events (id, lounge_id, user_id, event_type, payload_json, ts_ms, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    const tx = this.db.transaction(() => {
      for (const item of toFlush) {
        if (item.kind === 'queue_event') {
          insertQueueEvent.run(
            `qev_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
            item.loungeId,
            item.userId,
            item.type,
            item.payloadJson ?? '{}',
            Date.parse(item.createdAt) || Date.now(),
            item.createdAt
          );
        }
      }
    });
    tx();
  }

  // ---- Users & Auth ----

  public getUserByEmail(email: string): DbUser | null {
    const row = this.db
      .prepare('SELECT id, email, password_hash, display_name, role, created_at FROM users WHERE lower(email) = lower(?)')
      .get(email) as
      | { id: string; email: string; password_hash: string; display_name: string; role: UserRole; created_at: string }
      | undefined;
    if (!row) return null;
    return {
      id: row.id,
      email: row.email,
      passwordHash: row.password_hash,
      displayName: row.display_name,
      role: row.role,
      createdAt: row.created_at,
    };
  }

  public getUserById(id: string): DbUser | null {
    const row = this.db
      .prepare('SELECT id, email, password_hash, display_name, role, created_at FROM users WHERE id = ?')
      .get(id) as
      | { id: string; email: string; password_hash: string; display_name: string; role: UserRole; created_at: string }
      | undefined;
    if (!row) return null;
    return {
      id: row.id,
      email: row.email,
      passwordHash: row.password_hash,
      displayName: row.display_name,
      role: row.role,
      createdAt: row.created_at,
    };
  }

  public hasClaimedAdmin(): boolean {
    const row = this.db
      .prepare("SELECT COUNT(*) as c FROM users WHERE role = 'admin'")
      .get() as { c: number };
    return row.c > 0;
  }

  public createUser(params: {
    email: string;
    password: string;
    displayName: string;
    role: UserRole;
  }): UserProfile {
    const id = `u_${crypto.randomBytes(5).toString('hex')}`;
    const createdAt = new Date().toISOString();
    const passwordHash = hashPassword(params.password);
    this.db
      .prepare('INSERT INTO users (id, email, password_hash, display_name, role, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, params.email.trim().toLowerCase(), passwordHash, params.displayName.trim(), params.role, createdAt);
    return {
      id,
      email: params.email.trim().toLowerCase(),
      displayName: params.displayName.trim(),
      role: params.role,
      createdAt,
    };
  }

  public saveRefreshToken(tokenHash: string, userId: string, expiresAtMs: number): void {
    this.db
      .prepare('INSERT INTO refresh_tokens (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)')
      .run(tokenHash, userId, expiresAtMs, new Date().toISOString());
  }

  public consumeRefreshToken(tokenHash: string): { userId: string; expiresAt: number } | null {
    const row = this.db
      .prepare('SELECT user_id, expires_at FROM refresh_tokens WHERE token_hash = ?')
      .get(tokenHash) as { user_id: string; expires_at: number } | undefined;
    if (!row) return null;
    this.db.prepare('DELETE FROM refresh_tokens WHERE token_hash = ?').run(tokenHash);
    return { userId: row.user_id, expiresAt: row.expires_at };
  }

  public revokeRefreshTokensForUser(userId: string): void {
    this.db.prepare('DELETE FROM refresh_tokens WHERE user_id = ?').run(userId);
  }

  // ---- Tracks & Acoustic Profiles ----

  public listTracks(): Track[] {
    const rows = this.db
      .prepare('SELECT * FROM tracks ORDER BY id ASC')
      .all() as Array<{
      id: string;
      title: string;
      artist: string;
      genre: string;
      duration_seconds: number;
      audio_asset_url: string;
      cover_url: string | null;
      bpm: number;
      camelot_key: CamelotKey;
      energy: number;
      valence: number;
    }>;

    const events = this.db
      .prepare('SELECT id, track_id, ts_seconds, event_type, payload_text FROM track_timeline_events ORDER BY ts_seconds ASC')
      .all() as Array<{
      id: string;
      track_id: string;
      ts_seconds: number;
      event_type: TrackTimelineEvent['type'];
      payload_text: string;
    }>;

    const eventsByTrack = new Map<string, TrackTimelineEvent[]>();
    for (const ev of events) {
      const list = eventsByTrack.get(ev.track_id) ?? [];
      list.push({ id: ev.id, ts: ev.ts_seconds, type: ev.event_type, text: ev.payload_text });
      eventsByTrack.set(ev.track_id, list);
    }

    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      artist: r.artist,
      genre: r.genre,
      durationSeconds: r.duration_seconds,
      audioAssetUrl: r.audio_asset_url,
      coverUrl: r.cover_url ?? undefined,
      acoustic: {
        bpm: r.bpm,
        camelotKey: r.camelot_key,
        energy: r.energy,
        valence: r.valence,
      },
      timeline: eventsByTrack.get(r.id) ?? [],
    }));
  }

  public getTrackById(trackId: string): Track | null {
    const r = this.db.prepare('SELECT * FROM tracks WHERE id = ?').get(trackId) as
      | {
          id: string;
          title: string;
          artist: string;
          genre: string;
          duration_seconds: number;
          audio_asset_url: string;
          cover_url: string | null;
          bpm: number;
          camelot_key: CamelotKey;
          energy: number;
          valence: number;
        }
      | undefined;
    if (!r) return null;

    const evRows = this.db
      .prepare('SELECT id, ts_seconds, event_type, payload_text FROM track_timeline_events WHERE track_id = ? ORDER BY ts_seconds ASC')
      .all(trackId) as Array<{
      id: string;
      ts_seconds: number;
      event_type: TrackTimelineEvent['type'];
      payload_text: string;
    }>;

    return {
      id: r.id,
      title: r.title,
      artist: r.artist,
      genre: r.genre,
      durationSeconds: r.duration_seconds,
      audioAssetUrl: r.audio_asset_url,
      coverUrl: r.cover_url ?? undefined,
      acoustic: {
        bpm: r.bpm,
        camelotKey: r.camelot_key,
        energy: r.energy,
        valence: r.valence,
      },
      timeline: evRows.map((e) => ({
        id: e.id,
        ts: e.ts_seconds,
        type: e.event_type,
        text: e.payload_text,
      })),
    };
  }

  public createTrack(params: {
    title: string;
    artist: string;
    genre: string;
    durationSeconds: number;
    audioAssetUrl: string;
    bpm: number;
    camelotKey: CamelotKey;
    energy: number;
    valence: number;
    timeline: Array<{ ts: number; type: TrackTimelineEvent['type']; text: string }>;
  }): Track {
    const id = `t_${Date.now().toString().slice(-5)}${crypto.randomBytes(1).toString('hex')}`;
    const now = new Date().toISOString();
    const createdEvents: TrackTimelineEvent[] = [];

    const tx = this.db.transaction(() => {
      this.db
        .prepare(`
          INSERT INTO tracks (id, title, artist, genre, duration_seconds, audio_asset_url, cover_url, bpm, camelot_key, energy, valence, created_at)
          VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)
        `)
        .run(
          id,
          params.title,
          params.artist,
          params.genre,
          params.durationSeconds,
          params.audioAssetUrl,
          params.bpm,
          params.camelotKey,
          params.energy,
          params.valence,
          now
        );

      const insEv = this.db.prepare(
        'INSERT INTO track_timeline_events (id, track_id, ts_seconds, event_type, payload_text) VALUES (?, ?, ?, ?, ?)'
      );
      params.timeline.forEach((ev, idx) => {
        const evId = `evt_${id.replace('t_', '')}_${idx + 1}`;
        insEv.run(evId, id, ev.ts, ev.type, ev.text);
        createdEvents.push({ id: evId, ts: ev.ts, type: ev.type, text: ev.text });
      });
    });
    tx();

    return {
      id,
      title: params.title,
      artist: params.artist,
      genre: params.genre,
      durationSeconds: params.durationSeconds,
      audioAssetUrl: params.audioAssetUrl,
      acoustic: {
        bpm: params.bpm,
        camelotKey: params.camelotKey,
        energy: params.energy,
        valence: params.valence,
      },
      timeline: createdEvents,
    };
  }

  // ---- Lounges, Chat & Events ----

  public saveLoungeRecord(params: {
    id: string;
    name: string;
    inviteCode: string;
    hostUserId: string;
    vibeProfile: string;
    currentTrackId: string;
    status: LoungeStatus;
    bpmTolerancePct: number;
    soundclashEnabled: boolean;
    aiVerbosity: string;
    maxParticipants: number;
    createdAt: string;
  }): void {
    this.db
      .prepare(`
        INSERT INTO dj_lounges (id, name, invite_code, host_user_id, vibe_profile, current_track_id, status, bpm_tolerance_pct, soundclash_enabled, ai_verbosity, max_participants, peak_participants, created_at, ended_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, NULL)
      `)
      .run(
        params.id,
        params.name,
        params.inviteCode,
        params.hostUserId,
        params.vibeProfile,
        params.currentTrackId,
        params.status,
        params.bpmTolerancePct,
        params.soundclashEnabled ? 1 : 0,
        params.aiVerbosity,
        params.maxParticipants,
        params.createdAt
      );
  }

  public updateLoungePeakParticipants(loungeId: string, currentCount: number): void {
    this.db
      .prepare('UPDATE dj_lounges SET peak_participants = MAX(peak_participants, ?) WHERE id = ?')
      .run(currentCount, loungeId);
  }

  public updateLoungeCurrentTrack(loungeId: string, trackId: string): void {
    this.db
      .prepare('UPDATE dj_lounges SET current_track_id = ? WHERE id = ?')
      .run(trackId, loungeId);
  }

  public persistQueueSnapshot(
    loungeId: string,
    entries: Array<{ entryId: string; trackId: string; position: number; voteCount: number; addedByUserId: string }>
  ): void {
    const tx = this.db.transaction(() => {
      this.db.prepare('DELETE FROM queue_entries WHERE lounge_id = ?').run(loungeId);
      const ins = this.db.prepare(`
        INSERT INTO queue_entries (id, lounge_id, track_id, position, vote_count, added_by_user_id)
        VALUES (?, ?, ?, ?, ?, ?)
      `);
      for (const e of entries) {
        ins.run(e.entryId, loungeId, e.trackId, e.position, e.voteCount, e.addedByUserId);
      }
    });
    tx();
  }

  public endLoungeRecord(loungeId: string, endedAt: string): void {
    this.flushBatch();
    this.db
      .prepare("UPDATE dj_lounges SET status = 'ended', ended_at = ? WHERE id = ?")
      .run(endedAt, loungeId);
  }

  public saveChatMessage(msg: ChatMessagePayload): void {
    this.db
      .prepare(`
        INSERT OR IGNORE INTO chat_messages (id, lounge_id, user_id, display_name, msg_type, body, sentiment_bucket, sentiment_score, ts_seconds, source_events_json, related_track_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        msg.messageId,
        msg.loungeId,
        msg.userId,
        msg.displayName,
        msg.msgType,
        msg.body,
        msg.sentimentBucket,
        msg.sentimentScore,
        msg.tsSeconds,
        msg.sourceEvents ? JSON.stringify(msg.sourceEvents) : null,
        msg.relatedTrackId ?? null,
        msg.createdAt
      );
  }

  public getChatHistory(loungeId: string, limit = 80): ChatMessagePayload[] {
    const rows = this.db
      .prepare(`
        SELECT * FROM chat_messages
        WHERE lounge_id = ?
        ORDER BY created_at DESC
        LIMIT ?
      `)
      .all(loungeId, limit) as Array<{
      id: string;
      lounge_id: string;
      user_id: string | null;
      display_name: string;
      msg_type: ChatMessagePayload['msgType'];
      body: string;
      sentiment_bucket: ChatMessagePayload['sentimentBucket'];
      sentiment_score: number;
      ts_seconds: number;
      source_events_json: string | null;
      related_track_id: string | null;
      created_at: string;
    }>;

    return rows.reverse().map((r) => ({
      messageId: r.id,
      loungeId: r.lounge_id,
      userId: r.user_id,
      displayName: r.display_name,
      msgType: r.msg_type,
      body: r.body,
      sentimentBucket: r.sentiment_bucket,
      sentimentScore: r.sentiment_score,
      tsSeconds: r.ts_seconds,
      sourceEvents: r.source_events_json ? (JSON.parse(r.source_events_json) as string[]) : undefined,
      relatedTrackId: r.related_track_id ?? undefined,
      reactions: {},
      createdAt: r.created_at,
    }));
  }

  public listLoungeRecords(): Array<{
    id: string;
    name: string;
    inviteCode: string;
    hostUserId: string;
    hostDisplayName: string;
    vibeProfile: string;
    currentTrackId: string;
    status: LoungeStatus;
    bpmTolerancePct: number;
    soundclashEnabled: boolean;
    aiVerbosity: string;
    maxParticipants: number;
    peakParticipants: number;
    createdAt: string;
    endedAt: string | null;
  }> {
    const rows = this.db
      .prepare(`
        SELECT l.*, u.display_name as host_display_name
        FROM dj_lounges l
        JOIN users u ON u.id = l.host_user_id
        ORDER BY l.created_at DESC
      `)
      .all() as Array<{
      id: string;
      name: string;
      invite_code: string;
      host_user_id: string;
      host_display_name: string;
      vibe_profile: string;
      current_track_id: string;
      status: LoungeStatus;
      bpm_tolerance_pct: number;
      soundclash_enabled: number;
      ai_verbosity: string;
      max_participants: number;
      peak_participants: number;
      created_at: string;
      ended_at: string | null;
    }>;

    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      inviteCode: r.invite_code,
      hostUserId: r.host_user_id,
      hostDisplayName: r.host_display_name,
      vibeProfile: r.vibe_profile,
      currentTrackId: r.current_track_id,
      status: r.status,
      bpmTolerancePct: r.bpm_tolerance_pct,
      soundclashEnabled: Boolean(r.soundclash_enabled),
      aiVerbosity: r.ai_verbosity,
      maxParticipants: r.max_participants,
      peakParticipants: r.peak_participants,
      createdAt: r.created_at,
      endedAt: r.ended_at,
    }));
  }

  /**
   * Computes exact session analytics reconciled directly against underlying
   * queue_events and chat_messages tables (PRD Section 6.3 Acceptance Criteria).
   */
  public getSessionAnalytics(loungeId: string): SessionAnalyticsSummary | null {
    this.flushBatch();
    const lounge = this.db
      .prepare(`
        SELECT l.*, u.display_name as host_display_name
        FROM dj_lounges l
        JOIN users u ON u.id = l.host_user_id
        WHERE l.id = ?
      `)
      .get(loungeId) as
      | {
          id: string;
          name: string;
          invite_code: string;
          vibe_profile: string;
          status: LoungeStatus;
          host_display_name: string;
          peak_participants: number;
          created_at: string;
          ended_at: string | null;
        }
      | undefined;

    if (!lounge) return null;

    const startMs = Date.parse(lounge.created_at);
    const endMs = lounge.ended_at ? Date.parse(lounge.ended_at) : Date.now();
    const durationMinutes = Math.max(1, Math.round((endMs - startMs) / 60000));

    const soundclashCount = (
      this.db
        .prepare("SELECT COUNT(*) as c FROM queue_events WHERE lounge_id = ? AND event_type = 'battleResolved'")
        .get(loungeId) as { c: number }
    ).c;

    const segueCount = (
      this.db
        .prepare("SELECT COUNT(*) as c FROM queue_events WHERE lounge_id = ? AND event_type = 'segue'")
        .get(loungeId) as { c: number }
    ).c;

    const aiQuestionsCount = (
      this.db
        .prepare("SELECT COUNT(*) as c FROM chat_messages WHERE lounge_id = ? AND msg_type = 'ai_answer'")
        .get(loungeId) as { c: number }
    ).c;

    const sentimentRows = this.db
      .prepare(`
        SELECT payload_json, ts_ms
        FROM queue_events
        WHERE lounge_id = ? AND event_type = 'sentimentTick'
        ORDER BY ts_ms ASC
      `)
      .all(loungeId) as Array<{ payload_json: string; ts_ms: number }>;

    const sentimentTimeline = sentimentRows.map((row, idx) => {
      const parsed = JSON.parse(row.payload_json) as { rollingScore?: number; sampleSize?: number };
      const minute = Math.max(0, Math.round((row.ts_ms - startMs) / 60000));
      return {
        minute,
        label: `+${minute}m`,
        score: Number((parsed.rollingScore ?? 0.5).toFixed(2)),
        sampleSize: parsed.sampleSize ?? 1,
      };
    });

    const averageSentiment =
      sentimentTimeline.length > 0
        ? Number(
            (
              sentimentTimeline.reduce((acc, p) => acc + p.score, 0) / sentimentTimeline.length
            ).toFixed(2)
          )
        : 0.5;

    return {
      loungeId: lounge.id,
      name: lounge.name,
      inviteCode: lounge.invite_code,
      vibeProfile: lounge.vibe_profile,
      status: lounge.status,
      hostDisplayName: lounge.host_display_name,
      durationMinutes,
      peakParticipants: lounge.peak_participants,
      soundclashCount,
      aiQuestionsCount,
      segueCount,
      averageSentiment,
      sentimentTimeline,
      createdAt: lounge.created_at,
      endedAt: lounge.ended_at,
    };
  }

  // ---- Interactions (Recommendation Engine Feed) ----

  public recordInteraction(params: {
    userId: string;
    trackId: string;
    playedSeconds: number;
    completed: boolean;
    liked: boolean;
    coListenedWith: string[];
  }): void {
    const id = `int_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    this.db
      .prepare(`
        INSERT INTO interactions (id, user_id, track_id, played_seconds, completed, liked, co_listened_with_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        id,
        params.userId,
        params.trackId,
        Math.max(0, Math.round(params.playedSeconds)),
        params.completed ? 1 : 0,
        params.liked ? 1 : 0,
        JSON.stringify(params.coListenedWith),
        new Date().toISOString()
      );
  }

  public listInteractions(): InteractionRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM interactions ORDER BY created_at DESC LIMIT 2000')
      .all() as Array<{
      user_id: string;
      track_id: string;
      played_seconds: number;
      completed: number;
      liked: number;
      co_listened_with_json: string;
      created_at: string;
    }>;

    return rows.map((r) => ({
      userId: r.user_id,
      trackId: r.track_id,
      playedSeconds: r.played_seconds,
      completed: Boolean(r.completed),
      liked: Boolean(r.liked),
      coListenedWith: JSON.parse(r.co_listened_with_json || '[]') as string[],
      createdAt: r.created_at,
    }));
  }

  public close(): void {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    this.flushBatch();
    this.db.close();
  }
}
