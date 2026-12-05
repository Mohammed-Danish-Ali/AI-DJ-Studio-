import type {
  AcousticFeatures,
  CamelotKey,
  CamelotRelation,
  SegueMatchReason,
  Track,
} from '../../shared/types';

export const VALID_CAMELOT_KEYS: readonly CamelotKey[] = [
  '1A', '2A', '3A', '4A', '5A', '6A',
  '7A', '8A', '9A', '10A', '11A', '12A',
  '1B', '2B', '3B', '4B', '5B', '6B',
  '7B', '8B', '9B', '10B', '11B', '12B',
] as const;

const CAMELOT_SET = new Set<string>(VALID_CAMELOT_KEYS);

export function isValidCamelotKey(key: string): key is CamelotKey {
  return CAMELOT_SET.has(key);
}

export function parseCamelotKey(key: CamelotKey): { num: number; letter: 'A' | 'B' } {
  const letter = key.slice(-1) as 'A' | 'B';
  const num = Number(key.slice(0, -1));
  return { num, letter };
}

/**
 * Evaluates Camelot Wheel harmonic compatibility per PRD Section 6.2:
 * (a) identical key (e.g. 8A -> 8A)
 * (b) adjacent number on the same letter with 12 <-> 1 wrap (e.g. 8A -> 7A or 9A, 12A -> 1A)
 * (c) same number with opposite letter (e.g. 8A -> 8B, relative major/minor)
 * Any other relationship is a clash and disqualifies the candidate.
 */
export function evaluateCamelotRelation(
  currentKey: CamelotKey,
  candidateKey: CamelotKey
): CamelotRelation {
  if (currentKey === candidateKey) {
    return 'identical';
  }
  const cur = parseCamelotKey(currentKey);
  const cand = parseCamelotKey(candidateKey);

  if (cur.num === cand.num && cur.letter !== cand.letter) {
    return 'relative';
  }

  if (cur.letter === cand.letter) {
    const diff = Math.abs(cur.num - cand.num);
    if (diff === 1 || diff === 11) {
      return 'adjacent';
    }
  }

  return 'clash';
}

export interface BpmMatchResult {
  compatible: boolean;
  deltaPct: number;
  mode: 'direct' | 'half_time' | 'double_time';
}

/**
 * Evaluates BPM compatibility per PRD Section 6.2:
 * Candidate BPM must fall within +-tolerancePct% (default 8%) of current BPM,
 * OR be a clean half-time (x0.5) or double-time (x2) multiple within the same tolerance.
 */
export function evaluateBpmCompatibility(
  currentBpm: number,
  candidateBpm: number,
  tolerancePct = 8
): BpmMatchResult {
  if (currentBpm <= 0 || candidateBpm <= 0) {
    return { compatible: false, deltaPct: 100, mode: 'direct' };
  }

  const comparisons: Array<{ target: number; mode: 'direct' | 'half_time' | 'double_time' }> = [
    { target: currentBpm, mode: 'direct' },
    { target: currentBpm * 0.5, mode: 'half_time' },
    { target: currentBpm * 2.0, mode: 'double_time' },
  ];

  let best: BpmMatchResult = {
    compatible: false,
    deltaPct: Number((Math.abs(candidateBpm - currentBpm) / currentBpm * 100).toFixed(2)),
    mode: 'direct',
  };

  for (const comp of comparisons) {
    const deltaPct = Number(((Math.abs(candidateBpm - comp.target) / comp.target) * 100).toFixed(2));
    const compatible = deltaPct <= tolerancePct + 1e-9;
    if (compatible && (!best.compatible || deltaPct < best.deltaPct)) {
      best = { compatible: true, deltaPct, mode: comp.mode };
    } else if (!best.compatible && deltaPct < best.deltaPct) {
      best = { compatible: false, deltaPct, mode: comp.mode };
    }
  }

  return best;
}

export interface RankedSegueCandidate {
  track: Track;
  matchReason: SegueMatchReason;
}

export interface SegueSelectionOptions {
  currentTrack: Track;
  candidates: Track[];
  sentimentScore: number; // 0.0 .. 1.0
  recentlyPlayedTrackIds?: string[];
  bpmTolerancePct?: number;
  recencyWindowSize?: number;
}

/**
 * Hard-constraint filter + weighted ranking per PRD Section 6.2:
 * - Hard filter: BPM compatible AND Camelot relation !== 'clash'
 * - Ranking weights: 50% harmonic closeness, 30% energy-curve fit vs sentiment, 20% recency
 */
export function rankValidSegues(options: SegueSelectionOptions): RankedSegueCandidate[] {
  const {
    currentTrack,
    candidates,
    sentimentScore,
    recentlyPlayedTrackIds = [],
    bpmTolerancePct = 8,
    recencyWindowSize = 5,
  } = options;

  const clampedSentiment = Math.max(0, Math.min(1, sentimentScore));
  // Positive/high sentiment favors energetic lift; low/negative sentiment pulls energy back gently
  const targetEnergy = Math.max(0.2, Math.min(0.95, 0.3 + clampedSentiment * 0.6));
  const recentWindow = recentlyPlayedTrackIds.slice(-recencyWindowSize);

  const ranked: RankedSegueCandidate[] = [];

  for (const candidate of candidates) {
    if (candidate.id === currentTrack.id) continue;

    const bpmResult = evaluateBpmCompatibility(
      currentTrack.acoustic.bpm,
      candidate.acoustic.bpm,
      bpmTolerancePct
    );
    if (!bpmResult.compatible) continue;

    const camelotRelation = evaluateCamelotRelation(
      currentTrack.acoustic.camelotKey,
      candidate.acoustic.camelotKey
    );
    if (camelotRelation === 'clash') continue;

    // 50% harmonic closeness (identical > relative > adjacent, with slight BPM tightness adjustment)
    const keyBase =
      camelotRelation === 'identical' ? 1.0 : camelotRelation === 'relative' ? 0.88 : 0.78;
    const bpmTightness = Math.max(0, 1 - bpmResult.deltaPct / Math.max(bpmTolerancePct, 1));
    const harmonicScore = Number((keyBase * 0.85 + bpmTightness * 0.15).toFixed(3));

    // 30% energy-curve fit against current room sentiment trend
    const energyFit = Number(Math.max(0, 1 - Math.abs(candidate.acoustic.energy - targetEnergy)).toFixed(3));

    // 20% recency (deprioritizing tracks played in the last N tracks)
    const recentIndex = recentWindow.lastIndexOf(candidate.id);
    const recencyScore =
      recentIndex === -1
        ? 1.0
        : Number((0.1 + 0.6 * (1 - (recentIndex + 1) / recentWindow.length)).toFixed(3));

    const totalScore = Number(
      (harmonicScore * 0.5 + energyFit * 0.3 + recencyScore * 0.2).toFixed(4)
    );

    ranked.push({
      track: candidate,
      matchReason: {
        bpmDeltaPct: bpmResult.deltaPct,
        bpmMode: bpmResult.mode,
        camelotRelation,
        harmonicScore,
        energyFit,
        recencyScore,
        totalScore,
      },
    });
  }

  ranked.sort((a, b) => {
    if (b.matchReason.totalScore !== a.matchReason.totalScore) {
      return b.matchReason.totalScore - a.matchReason.totalScore;
    }
    return a.track.id.localeCompare(b.track.id);
  });

  return ranked;
}

export function selectBestSegue(options: SegueSelectionOptions): RankedSegueCandidate | null {
  const ranked = rankValidSegues(options);
  return ranked.length > 0 ? ranked[0] : null;
}

export interface AcousticValidationResult {
  valid: boolean;
  errors: string[];
  sanitized?: AcousticFeatures;
}

/**
 * Validates acoustic profile upload per PRD Section 6.3 acceptance criteria:
 * - BPM: positive number (20..300)
 * - Camelot Key: must match one of the 24 valid codes (1A..12B)
 * - Energy & Valence: 0.0 .. 1.0
 */
export function validateAcousticProfile(input: {
  bpm: unknown;
  camelotKey: unknown;
  energy: unknown;
  valence: unknown;
}): AcousticValidationResult {
  const errors: string[] = [];

  const bpm = typeof input.bpm === 'number' ? input.bpm : Number(input.bpm);
  if (!Number.isFinite(bpm) || bpm <= 0 || bpm > 300) {
    errors.push('BPM must be a positive number between 1 and 300.');
  }

  const rawKey = typeof input.camelotKey === 'string' ? input.camelotKey.trim().toUpperCase() : '';
  if (!isValidCamelotKey(rawKey)) {
    errors.push('Camelot key must match one of the 24 valid codes (1A–12A or 1B–12B).');
  }

  const energy = typeof input.energy === 'number' ? input.energy : Number(input.energy);
  if (!Number.isFinite(energy) || energy < 0 || energy > 1) {
    errors.push('Energy must be a number between 0.0 and 1.0.');
  }

  const valence = typeof input.valence === 'number' ? input.valence : Number(input.valence);
  if (!Number.isFinite(valence) || valence < 0 || valence > 1) {
    errors.push('Valence must be a number between 0.0 and 1.0.');
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  return {
    valid: true,
    errors: [],
    sanitized: {
      bpm: Number(bpm.toFixed(1)),
      camelotKey: rawKey as CamelotKey,
      energy: Number(energy.toFixed(2)),
      valence: Number(valence.toFixed(2)),
    },
  };
}
