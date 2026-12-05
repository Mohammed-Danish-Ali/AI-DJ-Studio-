# API & WebSocket Reference

All REST endpoints are prefixed with `/api/v1`. Protected routes require `Authorization: Bearer <accessToken>`.

## REST Endpoints

| Method | Path | Auth / Role | Purpose |
| :--- | :--- | :--- | :--- |
| `GET` | `/health` | Public | API & Socket.io gateway health check |
| `GET` | `/auth/admin-status` | Public | Checks whether first-run Admin password has been claimed |
| `POST` | `/auth/admin-claim` | Public (one-time) | Claims Admin account password (`scrypt` hashed) or verifies `ADMIN_PASSCODE` |
| `POST` | `/auth/register` | Public | Register Listener, Co-DJ, or Host account |
| `POST` | `/auth/login` | Public | Issue short-lived JWT access token (45m) + refresh token |
| `POST` | `/auth/refresh` | Refresh Token | Rotate refresh token and issue new access token |
| `POST` | `/auth/logout` | Any Authenticated | Revoke user refresh tokens |
| `GET` | `/tracks` | Any Authenticated | List/filter catalog tracks with acoustic vectors & RAG timelines |
| `GET` | `/tracks/:trackId/acoustic-profile` | Any Authenticated | Mandatory PRD 7.3.2 acoustic feature vector & timeline |
| `POST` | `/tracks` | `admin` | Validate & upload a new track acoustic profile + metadata timeline |
| `GET` | `/lounges` | Any Authenticated | List active and historical DJ Lounges |
| `POST` | `/lounges` | `host`, `admin` | Mandatory PRD 7.3.1 create new DJ Lounge & invite code |
| `GET` | `/lounges/join/:inviteCode` | Any Authenticated | Resolve Lounge ID by invite code (`SP-XXXX`) |
| `GET` | `/lounges/:id` | Any Authenticated | Get Lounge runtime state, chat history, and session analytics |
| `POST` | `/lounges/:id/end` | Room Host / `admin` | End live session and persist final analytics summary |
| `GET` | `/lounges/:id/ai/candidates` | Any Authenticated | Preview deterministic BPM + Camelot valid segue ranking |
| `POST` | `/lounges/:id/ai/segue` | Room Host / `co_dj` / `admin` | Mandatory PRD 7.3.3 select rule-valid segue & generate Gemini RAG transition script |
| `POST` | `/lounges/:id/ai/qa` | Any Authenticated | Ask grounded natural-language question about current/recent tracks |
| `GET` | `/lounges/:id/analytics` | Any Authenticated | Reconciled duration, peak participants, Soundclash/AI counts, sentiment timeline |
| `GET` | `/dashboard/me` | Any Authenticated | Acoustic taste profile, active lounges, past analytics, hybrid recommendations |
| `GET` | `/recommendations` | Any Authenticated | Ranked hybrid Content + Co-Listening recommendations |
| `POST` | `/interactions` | Any Authenticated | Log listen/like interaction and immediately refresh recommendations |

## WebSocket Events (Socket.io `/socket.io`)

Handshake requires `auth: { token: "<JWT>" }`. All broadcasts follow the envelope:
```json
{ "event": "<event.name>", "loungeId": "lg_77120", "payload": {}, "ts": 1730000000000 }
```

### Client → Server
- `lounge.join` `{ loungeId }`
- `lounge.sync.ping` `{ clientSentAt, loungeId }`
- `lounge.queue.vote` `{ trackId }`
- `lounge.queue.enqueue` `{ trackId }`
- `lounge.queue.promote` `{ trackId }` *(Host / Co-DJ / Admin)*
- `lounge.transport` `{ action: 'play' | 'pause' | 'seek_outro' }` *(Host / Co-DJ / Admin)*
- `lounge.chat.send` `{ body }`
- `lounge.chat.react` `{ messageId, emoji }`
- `lounge.typing` `{ isTyping }`
- `lounge.soundclash.submit` `{ trackId }`
- `lounge.soundclash.open` `{ durationSeconds }` *(Host / Co-DJ / Admin)*
- `lounge.soundclash.vote` `{ trackId }`
- `lounge.soundclash.resolve` `{ tiebreakerTrackId? }` *(Host / Co-DJ / Admin)*
- `lounge.moderate` `{ action, targetUserId? }` *(Host / Co-DJ / Admin)*

### Server → Client
- `lounge.state.sync`
- `lounge.queue.update`
- `lounge.presence.update`
- `lounge.chat.message`
- `lounge.chat.reaction`
- `lounge.sentiment.score`
- `lounge.soundclash.open`
- `lounge.soundclash.update`
- `lounge.soundclash.resolved`
- `lounge.ai.dj_announcement`
- `lounge.typing`
- `lounge.sync.pong`
- `lounge.ended`
