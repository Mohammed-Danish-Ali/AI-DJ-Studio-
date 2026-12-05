import { useEffect, useState } from 'react';
import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { Heart, Radio, TrendingUp } from 'lucide-react';
import { api, ApiError, type DashboardResponse } from '../lib/apiClient';
import { TrackArtwork } from './TrackArtwork';

interface DashboardViewProps {
  onJoinLounge: (loungeId: string) => void;
  onOpenLoungeModal: () => void;
}

export function DashboardView({ onJoinLounge, onOpenLoungeModal }: DashboardViewProps) {
  const [data, setData] = useState<DashboardResponse | null>(null);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [likingTrackId, setLikingTrackId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    api
      .getDashboard()
      .then((res) => {
        if (!active) return;
        setData(res);
        if (res.sessions.length > 0) {
          setSelectedSessionId(res.sessions[0].loungeId);
        }
      })
      .catch((err) => {
        if (!active) return;
        setError(err instanceof ApiError ? err.message : 'Unable to load dashboard.');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [reloadTick]);

  const handleLogInteraction = async (trackId: string, title: string) => {
    setLikingTrackId(trackId);
    setFeedback(null);
    try {
      const updated = await api.recordInteraction({
        trackId,
        playedSeconds: 210,
        completed: true,
        liked: true,
      });
      setData((prev) =>
        prev
          ? {
              ...prev,
              recommendations: updated.recommendations,
              tasteProfile: updated.tasteProfile,
            }
          : prev
      );
      setFeedback(`Logged completed listen for "${title}" — recommendations & taste profile updated live.`);
    } catch (err) {
      setFeedback(err instanceof ApiError ? err.message : 'Unable to log interaction.');
    } finally {
      setLikingTrackId(null);
    }
  };

  if (loading) {
    return (
      <div className="max-w-7xl mx-auto px-6 py-10 space-y-6">
        <div className="h-24 rounded-xl bg-[#13161B] border border-white/8 animate-pulse" />
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <div className="h-64 rounded-xl bg-[#13161B] border border-white/8 animate-pulse" />
          <div className="h-64 rounded-xl bg-[#13161B] border border-white/8 animate-pulse" />
        </div>
      </div>
    );
  }

  if (error || !data) {
    return (
      <div className="max-w-7xl mx-auto px-6 py-10">
        <div role="alert" className="bg-red-950/40 border border-red-500/30 rounded-xl p-6 text-sm text-red-200 flex items-center justify-between gap-4">
          <span>{error || 'Dashboard data unavailable.'}</span>
          <button
            type="button"
            onClick={() => setReloadTick((t) => t + 1)}
            className="px-3.5 py-1.5 text-xs font-semibold rounded-lg bg-[#1A1E25] hover:bg-[#232933] border border-white/10 text-white whitespace-nowrap"
          >
            Retry
          </button>
        </div>
      </div>
    );
  }

  const selectedSession =
    data.sessions.find((s) => s.loungeId === selectedSessionId) ?? data.sessions[0] ?? null;

  return (
    <div className="max-w-[1440px] mx-auto px-4 sm:px-6 py-6 space-y-6">
      {/* Header & Acoustic Taste Profile Strip */}
      <section className="bg-[#13161B] border border-white/8 rounded-xl p-6 space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h1 className="text-2xl font-bold text-white">Acoustic Taste Profile &amp; Analytics</h1>
            <p className="text-xs text-slate-400 mt-1">
              Aggregated from {data.tasteProfile.totalInteractions} co-listening interactions for {data.user?.displayName ?? 'Studio Member'}.
            </p>
          </div>
          <button
            type="button"
            onClick={onOpenLoungeModal}
            className="px-4 py-2 text-xs font-semibold rounded-lg bg-[#1DB954] hover:bg-[#1ed760] text-[#05130A] transition-colors whitespace-nowrap"
          >
            Start or Join Lounge
          </button>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-5 gap-4 pt-4 border-t border-white/8">
          <div>
            <div className="text-xs text-slate-400">Average Tempo</div>
            <div className="text-xl font-mono font-bold text-white tabular-nums mt-1">
              {data.tasteProfile.avgBpm} BPM
            </div>
            <div className="text-[11px] font-mono text-slate-500 tabular-nums">
              Range {data.tasteProfile.minBpm}–{data.tasteProfile.maxBpm}
            </div>
          </div>
          <div>
            <div className="text-xs text-slate-400">Preferred Energy</div>
            <div className="text-xl font-mono font-bold text-white tabular-nums mt-1">
              {data.tasteProfile.avgEnergy.toFixed(2)}
            </div>
            <div className="text-[11px] text-slate-500">0.00–1.00 scale</div>
          </div>
          <div>
            <div className="text-xs text-slate-400">Average Valence</div>
            <div className="text-xl font-mono font-bold text-white tabular-nums mt-1">
              {data.tasteProfile.avgValence.toFixed(2)}
            </div>
            <div className="text-[11px] text-slate-500">Mood brightness</div>
          </div>
          <div>
            <div className="text-xs text-slate-400">Top Camelot Keys</div>
            <div className="text-xl font-mono font-bold text-[#1DB954] tabular-nums mt-1">
              {data.tasteProfile.topKeys.length > 0
                ? data.tasteProfile.topKeys.map((k) => k.key).join(' · ')
                : '8A · 9A'}
            </div>
            <div className="text-[11px] text-slate-500">Harmonic affinity</div>
          </div>
          <div>
            <div className="text-xs text-slate-400">Total Interactions</div>
            <div className="text-xl font-mono font-bold text-white tabular-nums mt-1">
              {data.tasteProfile.totalInteractions}
            </div>
            <div className="text-[11px] text-slate-500">Feeds hybrid model</div>
          </div>
        </div>
      </section>

      {feedback && (
        <div role="status" className="bg-[#1DB954]/10 border border-[#1DB954]/30 rounded-xl px-4 py-2.5 text-xs text-[#1DB954]">
          {feedback}
        </div>
      )}

      {/* Active Lounges Quick-Rejoin */}
      <section className="bg-[#13161B] border border-white/8 rounded-xl p-6 space-y-4">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-base font-semibold text-white flex items-center gap-2">
            <Radio className="w-4 h-4 text-[#1DB954]" />
            <span>Active DJ Lounges</span>
          </h2>
          <span className="text-xs font-mono text-slate-400 tabular-nums">
            {data.activeLounges.length} live
          </span>
        </div>

        {data.activeLounges.length === 0 ? (
          <p className="text-xs text-slate-400">
            No live Lounges are running right now. Create a new Lounge to start a collaborative session.
          </p>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {data.activeLounges.map((lounge) => (
              <div
                key={lounge.loungeId}
                className="p-4 rounded-lg bg-[#0B0D10] border border-white/8 flex flex-col justify-between gap-3"
              >
                <div className="space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-sm font-semibold text-white truncate">{lounge.name}</h3>
                    <span className="text-xs font-mono text-slate-400 shrink-0">{lounge.inviteCode}</span>
                  </div>
                  <p className="text-xs text-slate-400">
                    {lounge.vibeProfile} · Host: {lounge.hostDisplayName}
                  </p>
                  <p className="text-xs font-mono text-slate-300 tabular-nums">
                    {lounge.participantCount} online · Sentiment {lounge.sentimentScore.toFixed(2)}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => onJoinLounge(lounge.loungeId)}
                  className="w-full py-2 px-3 text-xs font-semibold rounded-lg bg-[#1A1E25] hover:bg-[#1DB954] hover:text-[#05130A] text-white border border-white/10 transition-colors"
                >
                  Rejoin Lounge
                </button>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Hybrid Recommended for You Rail */}
      <section className="bg-[#13161B] border border-white/8 rounded-xl p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold text-white flex items-center gap-2">
              <TrendingUp className="w-4 h-4 text-[#1DB954]" />
              <span>Recommended for You</span>
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Hybrid Content-Based (acoustic cosine + Camelot affinity) &amp; Co-Listening Collaborative Filtering rail.
            </p>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {data.recommendations.map((rec, idx) => (
            <div
              key={rec.track.id}
              className="p-4 rounded-lg bg-[#0B0D10] border border-white/8 flex flex-col justify-between gap-3"
            >
              <div className="flex items-start gap-3">
                <TrackArtwork track={rec.track} size="md" />
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-sm font-semibold text-white truncate">
                      {idx + 1}. {rec.track.title}
                    </h3>
                    <span className="font-mono text-xs text-[#1DB954] tabular-nums shrink-0">
                      {(rec.score * 100).toFixed(0)}%
                    </span>
                  </div>
                  <p className="text-xs text-slate-400 truncate">{rec.track.artist}</p>
                  <p className="text-[11px] font-mono text-slate-300 tabular-nums">
                    {rec.track.acoustic.bpm} BPM · {rec.track.acoustic.camelotKey} · E {rec.track.acoustic.energy.toFixed(2)}
                  </p>
                </div>
              </div>

              <div className="space-y-2 pt-2 border-t border-white/6">
                <p className="text-xs text-slate-300">{rec.reason}</p>
                <div className="flex items-center justify-between gap-2 text-[11px] font-mono text-slate-500 tabular-nums">
                  <span>Content {rec.contentScore.toFixed(2)} · Collab {rec.collaborativeScore.toFixed(2)}</span>
                  <button
                    type="button"
                    disabled={likingTrackId === rec.track.id}
                    onClick={() => handleLogInteraction(rec.track.id, rec.track.title)}
                    className="inline-flex items-center gap-1 text-slate-300 hover:text-[#1DB954] transition-colors font-sans font-medium"
                  >
                    <Heart className="w-3.5 h-3.5" />
                    <span>{likingTrackId === rec.track.id ? 'Saving...' : 'Like & Log'}</span>
                  </button>
                </div>
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* Session Analytics & Sentiment Timeline Graph */}
      <section className="bg-[#13161B] border border-white/8 rounded-xl p-6 space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 className="text-base font-semibold text-white">Session Analytics &amp; Sentiment Timeline</h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Every metric reconciles directly with the persisted SQLite queue event log and chat history.
            </p>
          </div>
          {data.sessions.length > 0 && (
            <div className="flex items-center gap-2">
              <label htmlFor="session-picker" className="text-xs text-slate-400">
                Session:
              </label>
              <select
                id="session-picker"
                value={selectedSession?.loungeId ?? ''}
                onChange={(e) => setSelectedSessionId(e.target.value)}
                className="px-3 py-1.5 text-xs rounded-lg bg-[#0B0D10] border border-white/10 text-white focus:outline-none focus:border-[#1DB954]"
              >
                {data.sessions.map((s) => (
                  <option key={s.loungeId} value={s.loungeId}>
                    {s.name} ({s.status})
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>

        {selectedSession ? (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
            <div className="lg:col-span-5 grid grid-cols-2 gap-4">
              <div className="p-4 rounded-lg bg-[#0B0D10] border border-white/8">
                <div className="text-xs text-slate-400">Session Duration</div>
                <div className="text-xl font-mono font-bold text-white tabular-nums mt-1">
                  {selectedSession.durationMinutes} min
                </div>
              </div>
              <div className="p-4 rounded-lg bg-[#0B0D10] border border-white/8">
                <div className="text-xs text-slate-400">Peak Participants</div>
                <div className="text-xl font-mono font-bold text-white tabular-nums mt-1">
                  {selectedSession.peakParticipants}
                </div>
              </div>
              <div className="p-4 rounded-lg bg-[#0B0D10] border border-white/8">
                <div className="text-xs text-slate-400">Soundclash Battles</div>
                <div className="text-xl font-mono font-bold text-amber-400 tabular-nums mt-1">
                  {selectedSession.soundclashCount}
                </div>
              </div>
              <div className="p-4 rounded-lg bg-[#0B0D10] border border-white/8">
                <div className="text-xs text-slate-400">AI DJ Questions</div>
                <div className="text-xl font-mono font-bold text-[#1DB954] tabular-nums mt-1">
                  {selectedSession.aiQuestionsCount}
                </div>
              </div>
              <div className="col-span-2 p-4 rounded-lg bg-[#0B0D10] border border-white/8 flex items-center justify-between text-xs">
                <span className="text-slate-400">AI Segues Executed</span>
                <span className="font-mono font-semibold text-white tabular-nums">
                  {selectedSession.segueCount} · Avg Sentiment {selectedSession.averageSentiment.toFixed(2)}
                </span>
              </div>
            </div>

            <div className="lg:col-span-7 p-4 rounded-lg bg-[#0B0D10] border border-white/8 space-y-2">
              <div className="flex items-center justify-between text-xs text-slate-400">
                <span>Rolling Room Sentiment Over Session</span>
                <span className="font-mono tabular-nums">
                  {selectedSession.sentimentTimeline.length} ticks
                </span>
              </div>
              {selectedSession.sentimentTimeline.length === 0 ? (
                <div className="h-52 flex items-center justify-center text-xs text-slate-500">
                  No chat sentiment ticks recorded in this session yet.
                </div>
              ) : (
                <div className="h-52 w-full">
                  <ResponsiveContainer width="100%" height="100%">
                    <AreaChart data={selectedSession.sentimentTimeline}>
                      <defs>
                        <linearGradient id="sentimentFill" x1="0" y1="0" x2="0" y2="1">
                          <stop offset="5%" stopColor="#1DB954" stopOpacity={0.35} />
                          <stop offset="95%" stopColor="#1DB954" stopOpacity={0.02} />
                        </linearGradient>
                      </defs>
                      <CartesianGrid strokeDasharray="3 3" stroke="rgba(255,255,255,0.06)" />
                      <XAxis dataKey="label" stroke="#64748B" fontSize={11} />
                      <YAxis domain={[0, 1]} stroke="#64748B" fontSize={11} />
                      <Tooltip
                        contentStyle={{
                          backgroundColor: '#13161B',
                          borderColor: 'rgba(255,255,255,0.12)',
                          fontSize: '12px',
                          color: '#F1F5F9',
                        }}
                      />
                      <Area
                        type="monotone"
                        dataKey="score"
                        stroke="#1DB954"
                        strokeWidth={2}
                        fill="url(#sentimentFill)"
                      />
                    </AreaChart>
                  </ResponsiveContainer>
                </div>
              )}
            </div>
          </div>
        ) : (
          <p className="text-xs text-slate-400">No session history recorded yet.</p>
        )}
      </section>
    </div>
  );
}
