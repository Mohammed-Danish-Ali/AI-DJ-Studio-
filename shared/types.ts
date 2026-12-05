export type UserRole = 'listener' | 'co_dj' | 'host' | 'admin';

export type CamelotKey =
  | '1A' | '2A' | '3A' | '4A' | '5A' | '6A'
  | '7A' | '8A' | '9A' | '10A' | '11A' | '12A'
  | '1B' | '2B' | '3B' | '4B' | '5B' | '6B'
  | '7B' | '8B' | '9B' | '10B' | '11B' | '12B';

export interface AcousticFeatures {
  bpm: number;
  camelotKey: CamelotKey;
  energy: number;
  valence: number;
}

export type TimelineEventType = 'sample_credit' | 'trivia' | 'glossary';

export interface TrackTimelineEvent {
  id: string;
  ts: number;
  type: TimelineEventType;
  text: string;
}

export interface Track {
  id: string;
  title: string;
  artist: string;
  genre: string;
  durationSeconds: number;
  audioAssetUrl: string;
  coverUrl?: string;
  acoustic: AcousticFeatures;
  timeline: TrackTimelineEvent[];
}

export interface UserProfile {
  id: string;
  email: string;
  displayName: string;
  role: UserRole;
  createdAt: string;
}

export type LoungeStatus = 'scheduled' | 'live' | 'ended';
export type AiVerbosity = 'concise' | 'normal' | 'expressive';
export type SentimentBucket = 'positive' | 'neutral' | 'negative';
export type CamelotRelation = 'identical' | 'relative' | 'adjacent' | 'clash';

export interface QueueItemState {
  entryId: string;
  trackId: string;
  position: number;
  voteCount: number;
  voters: string[];
  addedByUserId: string;
  source: 'seed' | 'user' | 'ai' | 'soundclash';
}

export interface SoundclashCandidateState {
  candidateId: string;
  trackId: string;
  submittedByUserId: string;
  submittedByName: string;
  voteCount: number;
  voters: string[];
}

export interface SoundclashState {
  battleId: string | null;
  status: 'idle' | 'collecting' | 'open' | 'resolved';
  candidates: SoundclashCandidateState[];
  openedAt: number | null;
  closesAt: number | null;
  winningTrackId: string | null;
  resolvedAt: number | null;
}

export interface SentimentSummary {
  rollingScore: number; // 0.0 (fatigued/negative) .. 0.5 (neutral) .. 1.0 (hyped/positive)
  windowSeconds: number;
  sampleSize: number;
  trend: 'rising' | 'steady' | 'cooling';
  counts: {
    positive: number;
    neutral: number;
    negative: number;
  };
}

export interface PresenceMember {
  userId: string;
  displayName: string;
  role: UserRole;
  roomRole: 'host' | 'co_dj' | 'listener';
  muted: boolean;
  connectedAt: number;
}

export interface ChatMessagePayload {
  messageId: string;
  loungeId: string;
  userId: string | null;
  displayName: string;
  msgType: 'chat' | 'ai_answer' | 'system' | 'dj_announcement';
  body: string;
  sentimentBucket: SentimentBucket;
  sentimentScore: number;
  tsSeconds: number;
  sourceEvents?: string[];
  relatedTrackId?: string;
  reactions: Record<string, number>;
  createdAt: string;
}

export interface SegueMatchReason {
  bpmDeltaPct: number;
  bpmMode: 'direct' | 'half_time' | 'double_time';
  camelotRelation: Exclude<CamelotRelation, 'clash'>;
  harmonicScore: number;
  energyFit: number;
  recencyScore: number;
  totalScore: number;
}

export interface AiSegueResult {
  selectedTrackId: string;
  matchReason: SegueMatchReason;
  transitionScript: string;
  sourceEvents: string[];
  generatedAt: string;
  latencyMs: number;
  aiError?: string;
}

export interface LoungeSettings {
  maxParticipants: number;
  aiVerbosity: AiVerbosity;
  bpmTolerancePct: number;
  soundclashEnabled: boolean;
}

export interface LoungeRuntimeState {
  loungeId: string;
  name: string;
  inviteCode: string;
  hostUserId: string;
  actingHostUserId: string;
  vibeProfile: string;
  status: LoungeStatus;
  locked: boolean;
  hostDisconnected: boolean;
  queueFrozen: boolean;
  currentTrackId: string;
  playbackStartedAt: number;
  playbackElapsedSeconds: number;
  isPlaying: boolean;
  playedTrackIds: string[];
  queue: QueueItemState[];
  soundclash: SoundclashState;
  sentiment: SentimentSummary;
  participants: PresenceMember[];
  settings: LoungeSettings;
  pendingSegue: AiSegueResult | null;
  createdAt: string;
  endedAt: string | null;
}

export interface SocketEnvelope<T = unknown> {
  event: string;
  loungeId: string;
  payload: T;
  ts: number;
}

export interface SessionAnalyticsSummary {
  loungeId: string;
  name: string;
  inviteCode: string;
  vibeProfile: string;
  status: LoungeStatus;
  hostDisplayName: string;
  durationMinutes: number;
  peakParticipants: number;
  soundclashCount: number;
  aiQuestionsCount: number;
  segueCount: number;
  averageSentiment: number;
  sentimentTimeline: Array<{
    minute: number;
    label: string;
    score: number;
    sampleSize: number;
  }>;
  createdAt: string;
  endedAt: string | null;
}

export interface RecommendationItem {
  track: Track;
  score: number;
  contentScore: number;
  collaborativeScore: number;
  reason: string;
}

export interface AcousticTasteProfile {
  avgBpm: number;
  minBpm: number;
  maxBpm: number;
  avgEnergy: number;
  avgValence: number;
  topKeys: Array<{ key: CamelotKey; count: number }>;
  totalInteractions: number;
}
