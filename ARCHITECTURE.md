# Architecture & Data Model Overview

## Five-Layer System Architecture

1. **Client (`src/`):** React 19 + Tailwind CSS v4 SPA communicating with Express over REST (`/api/v1/*`) using in-memory `Authorization: Bearer` tokens and over WebSocket (`socket.io-client`) authenticated via handshake JWT.
2. **Application API Layer (`server/routes/apiRouter.ts`, `server/auth/authService.ts`):** Stateless short-lived JWT authentication (45-minute expiry) with rotating SHA-256 hashed refresh tokens, server-side four-tier RBAC (`listener`, `co_dj`, `host`, `admin`), input sanitization, and REST endpoints for catalog, lounges, AI DJ, recommendations, and analytics.
3. **Queue & State Gateway (`server/gateway/socketGateway.ts`, `server/gateway/loungeManager.ts`):** Multi-room Socket.io server keyed by `loungeId`. Holds authoritative in-memory state (`nowPlaying`, `nextUp`, `soundclash`, rolling 60s sentiment window, presence list) to avoid DB bottlenecks on votes and chat bursts, and batches append-only `queue_events` every 1.5 seconds.
4. **AI DJ Engine (`server/engine/*`):**
   - `acousticMatcher.ts`: Deterministic hard constraints for BPM (±tolerance% direct, ×0.5 half-time, ×2 double-time) and 24-key Camelot Wheel compatibility, plus 50/30/20 weighted candidate ranking.
   - `sentimentEngine.ts`: Lexicon + negation + intensifier + emoji scorer feeding a recency-weighted 60-second rolling aggregator.
   - `queueStateMachine.ts`: Pure deterministic state transitions for atomic vote sorting, sparse integer positions (increments of 1000), Soundclash battle resolution, and Host disconnect freeze / Co-DJ auto-promotion.
   - `aiDjEngine.ts`: Server-side `@google/genai` (`gemini-4-hydrogen`, `ThinkingLevel.LOW`) generating strictly RAG-grounded transition banter and conversational Q&A with explicit `evt_XXXX` source citations and honest decline when facts are absent.
   - `recommendationEngine.ts`: Hybrid content-based (acoustic cosine + BPM proximity + Camelot affinity) and collaborative-filtering (co-listening peer similarity) ranker.
5. **Persistence Layer (`server/db/database.ts`):** SQLite WAL datastore with foreign keys enabled and composite acoustic index `idx_tracks_acoustic(bpm, camelot_key, energy, valence)`.

## Relational Schema (Shipped)

- `users (id PK, email UNIQUE, password_hash, display_name, role, created_at)`
- `refresh_tokens (token_hash PK, user_id FK, expires_at, created_at)`
- `tracks (id PK, title, artist, genre, duration_seconds, audio_asset_url, cover_url, bpm, camelot_key, energy, valence, created_at)`
- `track_timeline_events (id PK, track_id FK, ts_seconds, event_type, payload_text)`
- `dj_lounges (id PK, name, invite_code UNIQUE, host_user_id FK, vibe_profile, current_track_id FK, status, bpm_tolerance_pct, soundclash_enabled, ai_verbosity, max_participants, peak_participants, created_at, ended_at)`
- `queue_entries (id PK, lounge_id FK, track_id FK, position INT, vote_count, added_by_user_id FK)`
- `soundclash_battles (id PK, lounge_id FK, opened_at, closes_at, status, winning_track_id FK)`
- `soundclash_candidates (id PK, battle_id FK, track_id FK, submitted_by_user_id FK, vote_count)`
- `chat_messages (id PK, lounge_id FK, user_id FK, display_name, msg_type, body, sentiment_bucket, sentiment_score, ts_seconds, source_events_json, related_track_id, created_at)`
- `queue_events (id PK, lounge_id FK, user_id FK, event_type, payload_json, ts_ms, created_at)`
- `interactions (id PK, user_id FK, track_id FK, played_seconds, completed, liked, co_listened_with_json, created_at)`
