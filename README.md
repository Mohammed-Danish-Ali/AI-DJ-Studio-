# AI DJ Studio — Collaborative Live Queue Curation & Sentiment-Aware Audio Engine

**Track Chosen:** Track A — Full-Stack (Interactive DJ Console + REST API + Socket.io Gateway + Relational SQLite Datastore + Gemini AI DJ Engine).

## Overview

AI DJ Studio is an end-to-end collaborative listening room and acoustic curation engine where:

1. **Real-Time Collaborative Queue & Lounge War Room (Epic 1):** Multi-room Socket.io gateway keeping Now Playing, Next Up (with sparse integer positions), Soundclash Stage, typing indicators, emoji reactions, presence, and Host moderation in sync across connected clients.
2. **Live AI DJ & Acoustic Sentiment Engine (Epic 2):** Deterministic hard-constraint BPM (`±8%` direct, half-time `×0.5`, double-time `×2`) + 24-key Camelot Wheel harmonic matcher ranked by **50% harmonic closeness / 30% sentiment energy-curve fit / 20% recency**, paired with a rolling 60-second chat sentiment scorer and server-side Gemini (`gemini-4-hydrogen`) RAG transition scripts and grounded Q&A.
3. **User Dashboard, Hybrid Recommendations & Admin Upload (Epic 3):** Acoustic taste profile, active lounge quick-rejoin, hybrid content-based + collaborative-filtering "Recommended for You" rail, reconciled session analytics with sentiment timeline graphs, and an Admin-only acoustic profile uploader with strict validation.

## Quick Start

```bash
npm install
npm run dev
```

The Express API, Socket.io gateway, and React client all serve on `http://localhost:3000`.

### Running the Automated Test Suite

```bash
npm test
```

Runs `tests/engine.test.ts` covering:
- 30 simulated AI DJ segue decisions asserting 100% BPM & Camelot Wheel compliance
- 30-message labeled DJ Lounge chat dataset asserting ≥ 85% sentiment accuracy + rolling tone shift detection
- Queue state machine concurrent-vote determinism, Soundclash resolution splicing, and deterministic Host-disconnect freeze / Co-DJ promotion
- Offline Precision@5 ≥ 0.6 evaluation for the hybrid recommendation engine
- End-to-end REST JWT refresh, 4-tier RBAC (`403 Forbidden`), acoustic profile validation, reconciled session analytics, and live two-client Socket.io queue sync drift (< 100 ms)

### Additional Documentation
- [`ARCHITECTURE.md`](./ARCHITECTURE.md) — Five-layer system architecture & shipped relational database schema
- [`API_REFERENCE.md`](./API_REFERENCE.md) — Complete REST API & WebSocket event reference with payloads
- [`TEST_REPORT.md`](./TEST_REPORT.md) — Measured performance benchmarks, KPI scorecard, RBAC matrix & E2E verification report

### Demo Accounts

The database seeds three non-admin personas for multi-role collaborative testing:
- **Host:** `host@aidj.studio` / `HostDemo2026!`
- **Co-DJ:** `codj@aidj.studio` / `CoDjDemo2026!`
- **Listener:** `listener@aidj.studio` / `ListenerDemo2026!`
- **Admin:** Claimed on first run via the **Admin** tab (`POST /api/v1/auth/admin-claim`) or configured via `ADMIN_PASSCODE` in the environment.

## Documented Stack Decisions & Retrospective

- **Relational Persistence (`better-sqlite3`):** Rather than requiring an external database daemon, this single-machine build uses SQLite in WAL mode with `PRAGMA foreign_keys = ON` implementing the complete relational schema from PRD Section 7.2.2 (`users`, `refresh_tokens`, `tracks`, `track_timeline_events`, `dj_lounges`, `queue_entries`, `soundclash_battles`, `soundclash_candidates`, `chat_messages`, `queue_events`, `interactions`). Moving to PostgreSQL only requires swapping the prepared-statement adapter in `server/db/database.ts`.
- **TypeScript Full-Stack:** Express.js + Socket.io + React is implemented in TypeScript rather than plain JS so shared domain types (`shared/types.ts`) keep REST payloads, Socket.io event envelopes, and pure engine logic strictly aligned at compile time.
- **High-Frequency State Mutations:** Live queue order, Soundclash votes, and rolling sentiment windows live in memory per `loungeId` inside `LoungeManager`, while append-only `queue_events` flush to SQLite in 1.5-second batches (Section 9.4).
- **Audio Scope:** Per Section 4.2, playback is modeled at the metadata and scheduling timeline level (with a "Jump to Outro (-15s)" transport control) without DSP waveform processing or generated audio.
