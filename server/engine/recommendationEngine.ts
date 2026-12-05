import type {
  AcousticTasteProfile,
  CamelotKey,
  RecommendationItem,
  Track,
} from '../../shared/types';
import { evaluateCamelotRelation } from './acousticMatcher';

export interface InteractionRecord {
  userId: string;
  trackId: string;
  playedSeconds: number;
  completed: boolean;
  liked: boolean;
  coListenedWith: string[];
  createdAt: string;
}

function trackVector(track: Track): [number, number, number] {
  return [
    Math.min(1, track.acoustic.bpm / 200),
    track.acoustic.energy,
    track.acoustic.valence,
  ];
}

function cosineSimilarity(a: [number, number, number], b: [number, number, number]): number {
  const dot = a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const magA = Math.sqrt(a[0] * a[0] + a[1] * a[1] + a[2] * a[2]);
  const magB = Math.sqrt(b[0] * b[0] + b[1] * b[1] + b[2] * b[2]);
  if (magA === 0 || magB === 0) return 0;
  return dot / (magA * magB);
}

function interactionStrength(rec: InteractionRecord): number {
  let w = 0.4;
  if (rec.completed) w += 0.35;
  if (rec.liked) w += 0.45;
  if (rec.playedSeconds >= 90) w += 0.15;
  return Math.min(1.35, w);
}

/**
 * Computes a user's Acoustic Taste Profile from their listening interaction history.
 */
export function buildAcousticTasteProfile(
  userId: string,
  interactions: InteractionRecord[],
  tracksById: Map<string, Track>
): AcousticTasteProfile {
  const userInts = interactions.filter((i) => i.userId === userId);
  if (userInts.length === 0) {
    return {
      avgBpm: 124,
      minBpm: 118,
      maxBpm: 128,
      avgEnergy: 0.72,
      avgValence: 0.62,
      topKeys: [],
      totalInteractions: 0,
    };
  }

  let bpmSum = 0;
  let minBpm = Infinity;
  let maxBpm = -Infinity;
  let energySum = 0;
  let valenceSum = 0;
  let weightSum = 0;
  const keyCounts = new Map<CamelotKey, number>();

  for (const rec of userInts) {
    const track = tracksById.get(rec.trackId);
    if (!track) continue;
    const w = interactionStrength(rec);
    bpmSum += track.acoustic.bpm * w;
    energySum += track.acoustic.energy * w;
    valenceSum += track.acoustic.valence * w;
    weightSum += w;
    minBpm = Math.min(minBpm, track.acoustic.bpm);
    maxBpm = Math.max(maxBpm, track.acoustic.bpm);
    keyCounts.set(track.acoustic.camelotKey, (keyCounts.get(track.acoustic.camelotKey) ?? 0) + 1);
  }

  if (weightSum === 0) {
    return {
      avgBpm: 124,
      minBpm: 118,
      maxBpm: 128,
      avgEnergy: 0.72,
      avgValence: 0.62,
      topKeys: [],
      totalInteractions: 0,
    };
  }

  const topKeys = Array.from(keyCounts.entries())
    .map(([key, count]) => ({ key, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 4);

  return {
    avgBpm: Number((bpmSum / weightSum).toFixed(1)),
    minBpm: Number(minBpm.toFixed(1)),
    maxBpm: Number(maxBpm.toFixed(1)),
    avgEnergy: Number((energySum / weightSum).toFixed(2)),
    avgValence: Number((valenceSum / weightSum).toFixed(2)),
    topKeys,
    totalInteractions: userInts.length,
  };
}

/**
 * Hybrid Content-Based (acoustic cosine similarity + Camelot harmonic affinity)
 * + Collaborative Filtering (co-listening user similarity) recommendation engine.
 * Recomputes dynamically from live interaction records without redeploying.
 */
export function generateRecommendations(params: {
  userId: string;
  tracks: Track[];
  interactions: InteractionRecord[];
  limit?: number;
  excludeAlreadyInteracted?: boolean;
}): RecommendationItem[] {
  const {
    userId,
    tracks,
    interactions,
    limit = 6,
    excludeAlreadyInteracted = false,
  } = params;

  const tracksById = new Map(tracks.map((t) => [t.id, t]));
  const userInts = interactions.filter((i) => i.userId === userId);
  const userTrackWeights = new Map<string, number>();

  for (const rec of userInts) {
    userTrackWeights.set(
      rec.trackId,
      (userTrackWeights.get(rec.trackId) ?? 0) + interactionStrength(rec)
    );
  }

  // Build user acoustic centroid vector
  let centroid: [number, number, number] = [124 / 200, 0.72, 0.62];
  const preferredKeys = new Set<CamelotKey>();
  if (userTrackWeights.size > 0) {
    let v0 = 0;
    let v1 = 0;
    let v2 = 0;
    let wTotal = 0;
    for (const [trackId, w] of userTrackWeights.entries()) {
      const t = tracksById.get(trackId);
      if (!t) continue;
      const vec = trackVector(t);
      v0 += vec[0] * w;
      v1 += vec[1] * w;
      v2 += vec[2] * w;
      wTotal += w;
      preferredKeys.add(t.acoustic.camelotKey);
    }
    if (wTotal > 0) {
      centroid = [v0 / wTotal, v1 / wTotal, v2 / wTotal];
    }
  }

  // Collaborative filtering: compute similarity to other users via shared tracks + co-listening
  const otherUserTracks = new Map<string, Map<string, number>>();
  const coListeners = new Set<string>();
  for (const rec of userInts) {
    for (const peerId of rec.coListenedWith) {
      if (peerId !== userId) coListeners.add(peerId);
    }
  }

  for (const rec of interactions) {
    if (rec.userId === userId) continue;
    let map = otherUserTracks.get(rec.userId);
    if (!map) {
      map = new Map<string, number>();
      otherUserTracks.set(rec.userId, map);
    }
    map.set(rec.trackId, (map.get(rec.trackId) ?? 0) + interactionStrength(rec));
  }

  const peerSimilarity = new Map<string, number>();
  for (const [peerId, peerMap] of otherUserTracks.entries()) {
    let shared = 0;
    let union = new Set<string>([...userTrackWeights.keys(), ...peerMap.keys()]).size;
    for (const trackId of userTrackWeights.keys()) {
      if (peerMap.has(trackId)) shared += 1;
    }
    const jaccard = union > 0 ? shared / union : 0;
    const coListenBoost = coListeners.has(peerId) ? 0.35 : 0;
    const sim = Math.min(1, jaccard + coListenBoost);
    if (sim > 0) peerSimilarity.set(peerId, sim);
  }

  // Raw collaborative scores per track
  const rawCollab = new Map<string, number>();
  let maxCollab = 0;
  for (const [peerId, sim] of peerSimilarity.entries()) {
    const peerMap = otherUserTracks.get(peerId);
    if (!peerMap) continue;
    for (const [trackId, w] of peerMap.entries()) {
      const nextVal = (rawCollab.get(trackId) ?? 0) + sim * w;
      rawCollab.set(trackId, nextVal);
      if (nextVal > maxCollab) maxCollab = nextVal;
    }
  }

  const results: RecommendationItem[] = [];

  for (const track of tracks) {
    const alreadyHeard = userTrackWeights.has(track.id);
    if (excludeAlreadyInteracted && alreadyHeard) continue;

    // Content-based score (acoustic cosine + BPM proximity + harmonic compatibility with taste keys)
    const cos = cosineSimilarity(centroid, trackVector(track));
    const bpmDiff = Math.abs(track.acoustic.bpm - centroid[0] * 200);
    const bpmProximity = Math.max(0, 1 - bpmDiff / 40);
    let harmonicBonus = 0.5;
    if (preferredKeys.size > 0) {
      let bestRel = 0;
      for (const pk of preferredKeys) {
        const rel = evaluateCamelotRelation(pk, track.acoustic.camelotKey);
        if (rel === 'identical') bestRel = Math.max(bestRel, 1.0);
        else if (rel === 'relative') bestRel = Math.max(bestRel, 0.85);
        else if (rel === 'adjacent') bestRel = Math.max(bestRel, 0.75);
      }
      harmonicBonus = bestRel;
    }

    const contentScore = Number(
      Math.max(0, Math.min(1, cos * 0.45 + bpmProximity * 0.35 + harmonicBonus * 0.2)).toFixed(3)
    );

    const collaborativeScore =
      maxCollab > 0
        ? Number(Math.min(1, (rawCollab.get(track.id) ?? 0) / maxCollab).toFixed(3))
        : 0;

    // Slight novelty boost for unheard tracks while still surfacing strong matches
    const noveltyMultiplier = alreadyHeard ? 0.86 : 1.0;
    const score = Number(
      ((contentScore * 0.55 + collaborativeScore * 0.45) * noveltyMultiplier).toFixed(3)
    );

    let reason = `Matches your ${Math.round(centroid[0] * 200)} BPM acoustic profile`;
    if (collaborativeScore >= 0.5 && contentScore >= 0.7) {
      reason = `Co-listener favorite · harmonic fit in ${track.acoustic.camelotKey}`;
    } else if (collaborativeScore >= 0.5) {
      reason = `Trending with your Lounge co-listeners`;
    } else if (harmonicBonus >= 0.75 && preferredKeys.size > 0) {
      reason = `Harmonic match (${track.acoustic.camelotKey}) at ${track.acoustic.bpm} BPM`;
    }

    results.push({
      track,
      score,
      contentScore,
      collaborativeScore,
      reason,
    });
  }

  results.sort((a, b) => b.score - a.score || a.track.id.localeCompare(b.track.id));
  return results.slice(0, limit);
}

/**
 * Offline Precision@K evaluator (PRD KPI: Precision@5 >= 0.6).
 */
export function evaluatePrecisionAtK(
  recommendedTrackIds: string[],
  relevantHeldOutTrackIds: Set<string>,
  k = 5
): number {
  const topK = recommendedTrackIds.slice(0, k);
  if (topK.length === 0) return 0;
  let hits = 0;
  for (const id of topK) {
    if (relevantHeldOutTrackIds.has(id)) hits += 1;
  }
  return Number((hits / k).toFixed(3));
}
