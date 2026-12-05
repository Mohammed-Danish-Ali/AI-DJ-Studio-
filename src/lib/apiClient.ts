import type {
  AcousticTasteProfile,
  AiSegueResult,
  AiVerbosity,
  ChatMessagePayload,
  LoungeRuntimeState,
  RecommendationItem,
  SessionAnalyticsSummary,
  Track,
  TrackTimelineEvent,
  UserProfile,
  UserRole,
} from '../../shared/types';

export interface AuthSession {
  user: UserProfile;
  accessToken: string;
  refreshToken: string;
  expiresInSeconds: number;
}

export interface LoungeListItem {
  id: string;
  name: string;
  inviteCode: string;
  hostUserId: string;
  hostDisplayName: string;
  vibeProfile: string;
  currentTrackId: string;
  status: 'scheduled' | 'live' | 'ended';
  bpmTolerancePct: number;
  soundclashEnabled: boolean;
  aiVerbosity: string;
  maxParticipants: number;
  peakParticipants: number;
  participantCount: number;
  sentimentScore: number;
  createdAt: string;
  endedAt: string | null;
}

export interface DashboardResponse {
  user: UserProfile;
  tasteProfile: AcousticTasteProfile;
  recommendations: RecommendationItem[];
  activeLounges: Array<{
    loungeId: string;
    name: string;
    inviteCode: string;
    vibeProfile: string;
    hostDisplayName: string;
    participantCount: number;
    currentTrackId: string;
    sentimentScore: number;
  }>;
  sessions: SessionAnalyticsSummary[];
}

export interface ValidSeguePreview {
  track: Track;
  matchReason: AiSegueResult['matchReason'];
}

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly details?: string[]
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/**
 * In-memory token store (never writes JWTs to localStorage/sessionStorage).
 */
let memoryTokens: { accessToken: string; refreshToken: string } | null = null;
let onSessionRefreshed: ((session: AuthSession) => void) | null = null;
let inflightRefresh: Promise<AuthSession | null> | null = null;

export function isValidAuthSession(value: unknown): value is AuthSession {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<AuthSession>;
  return Boolean(
    candidate.user &&
      typeof candidate.user === 'object' &&
      typeof candidate.user.id === 'string' &&
      typeof candidate.user.displayName === 'string' &&
      typeof candidate.accessToken === 'string' &&
      candidate.accessToken.length > 0 &&
      typeof candidate.refreshToken === 'string'
  );
}

export function setApiTokens(
  tokens: { accessToken: string; refreshToken: string } | null,
  refreshCallback?: (session: AuthSession) => void
): void {
  memoryTokens = tokens;
  if (refreshCallback) {
    onSessionRefreshed = refreshCallback;
  }
}

export function getAccessToken(): string | null {
  return memoryTokens?.accessToken ?? null;
}

async function parseJsonSafe(res: Response): Promise<{ ok: boolean; data: unknown }> {
  const text = await res.text();
  if (!text) {
    return { ok: false, data: null };
  }
  try {
    return { ok: true, data: JSON.parse(text) };
  } catch {
    return { ok: false, data: null };
  }
}

async function refreshSessionTokens(): Promise<AuthSession | null> {
  if (!memoryTokens?.refreshToken) return null;
  if (!inflightRefresh) {
    const refreshToken = memoryTokens.refreshToken;
    inflightRefresh = (async () => {
      try {
        const refreshRes = await fetch('/api/v1/auth/refresh', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ refreshToken }),
        });
        if (!refreshRes.ok) return null;
        const parsed = await parseJsonSafe(refreshRes);
        if (!parsed.ok || !isValidAuthSession(parsed.data)) {
          return null;
        }
        memoryTokens = {
          accessToken: parsed.data.accessToken,
          refreshToken: parsed.data.refreshToken,
        };
        onSessionRefreshed?.(parsed.data);
        return parsed.data;
      } catch {
        return null;
      } finally {
        inflightRefresh = null;
      }
    })();
  }
  return inflightRefresh;
}

async function rawRequest<T>(
  path: string,
  options: RequestInit = {},
  allowRefresh = true
): Promise<T> {
  const headers = new Headers(options.headers);
  if (!headers.has('Content-Type') && options.body) {
    headers.set('Content-Type', 'application/json');
  }
  if (memoryTokens?.accessToken && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${memoryTokens.accessToken}`);
  }

  const res = await fetch(`/api/v1${path}`, {
    ...options,
    headers,
  });

  if (res.status === 401 && allowRefresh && memoryTokens?.refreshToken) {
    const refreshed = await refreshSessionTokens();
    if (refreshed) {
      return rawRequest<T>(path, options, false);
    }
  }

  const parsed = await parseJsonSafe(res);
  const payload =
    parsed.ok && parsed.data && typeof parsed.data === 'object'
      ? (parsed.data as Record<string, unknown>)
      : null;

  if (!res.ok) {
    throw new ApiError(
      (typeof payload?.error === 'string' && payload.error) || `Request failed (${res.status})`,
      res.status,
      Array.isArray(payload?.details) ? (payload.details as string[]) : undefined
    );
  }

  if (!parsed.ok || parsed.data === null) {
    throw new ApiError(
      'Server returned an unexpected response while starting up. Please try again.',
      502
    );
  }

  return parsed.data as T;
}

async function authRequest(path: string, body: Record<string, unknown>): Promise<AuthSession> {
  const session = await rawRequest<unknown>(
    path,
    {
      method: 'POST',
      body: JSON.stringify(body),
    },
    false
  );
  if (!isValidAuthSession(session)) {
    throw new ApiError(
      'Authentication service returned an incomplete session. Please try again.',
      502
    );
  }
  return session;
}

export const api = {
  health: () =>
    rawRequest<{
      status: string;
      service: string;
      gateway: string;
      activeLounges: number;
      catalogTracks: number;
      timestamp: string;
    }>('/health'),

  adminStatus: () =>
    rawRequest<{ adminClaimed: boolean; envOverride: boolean }>('/auth/admin-status'),

  claimAdmin: (payload: { email: string; displayName: string; password: string }) =>
    authRequest('/auth/admin-claim', payload),

  login: (email: string, password: string) =>
    authRequest('/auth/login', { email, password }),

  register: (payload: {
    email: string;
    displayName: string;
    password: string;
    role: UserRole;
  }) => authRequest('/auth/register', payload),

  logout: () =>
    rawRequest<{ ok: boolean }>('/auth/logout', { method: 'POST' }),

  listTracks: (q?: string, key?: string) => {
    const params = new URLSearchParams();
    if (q) params.set('q', q);
    if (key) params.set('key', key);
    const qs = params.toString();
    return rawRequest<{ tracks: Track[] }>(`/tracks${qs ? `?${qs}` : ''}`);
  },

  createTrack: (payload: {
    title: string;
    artist: string;
    genre: string;
    durationSeconds: number;
    audioAssetUrl: string;
    bpm: number;
    camelotKey: string;
    energy: number;
    valence: number;
    timeline: Array<{ ts: number; type: TrackTimelineEvent['type']; text: string }>;
  }) =>
    rawRequest<{ track: Track }>('/tracks', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  listLounges: () => rawRequest<{ lounges: LoungeListItem[] }>('/lounges'),

  createLounge: (payload: {
    name: string;
    seedTrackId: string;
    vibeProfile: string;
    maxParticipants: number;
    bpmTolerancePct: number;
    soundclashEnabled: boolean;
    aiVerbosity: AiVerbosity;
  }) =>
    rawRequest<{
      loungeId: string;
      name: string;
      inviteCode: string;
      status: string;
      hostUserId: string;
      createdAt: string;
      state: LoungeRuntimeState;
    }>('/lounges', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  lookupInvite: (inviteCode: string) =>
    rawRequest<{ loungeId: string; state: LoungeRuntimeState }>(
      `/lounges/join/${encodeURIComponent(inviteCode)}`
    ),

  getLounge: (loungeId: string) =>
    rawRequest<{
      state: LoungeRuntimeState | null;
      analytics: SessionAnalyticsSummary | null;
      chatHistory: ChatMessagePayload[];
    }>(`/lounges/${encodeURIComponent(loungeId)}`),

  endLounge: (loungeId: string) =>
    rawRequest<{ ok: boolean; analytics: SessionAnalyticsSummary }>(
      `/lounges/${encodeURIComponent(loungeId)}/end`,
      { method: 'POST' }
    ),

  getSegueCandidates: (loungeId: string) =>
    rawRequest<{
      currentTrackId: string;
      sentimentScore: number;
      bpmTolerancePct: number;
      validSegues: ValidSeguePreview[];
    }>(`/lounges/${encodeURIComponent(loungeId)}/ai/candidates`),

  triggerAiSegue: (
    loungeId: string,
    payload: {
      currentTrackId: string;
      currentTs: number;
      candidateTrackIds: string[];
      currentSentimentScore: number;
      apply?: boolean;
    }
  ) =>
    rawRequest<AiSegueResult>(`/lounges/${encodeURIComponent(loungeId)}/ai/segue`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  askAiQuestion: (loungeId: string, question: string) =>
    rawRequest<{
      answer: string;
      sourceEvents: string[];
      grounded: boolean;
      latencyMs: number;
      relatedTrackId: string;
      message: ChatMessagePayload;
    }>(`/lounges/${encodeURIComponent(loungeId)}/ai/qa`, {
      method: 'POST',
      body: JSON.stringify({ question }),
    }),

  getDashboard: () => rawRequest<DashboardResponse>('/dashboard/me'),

  recordInteraction: (payload: {
    trackId: string;
    playedSeconds: number;
    completed: boolean;
    liked: boolean;
    coListenedWith?: string[];
  }) =>
    rawRequest<{
      ok: boolean;
      recommendations: RecommendationItem[];
      tasteProfile: AcousticTasteProfile;
    }>('/interactions', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
};
