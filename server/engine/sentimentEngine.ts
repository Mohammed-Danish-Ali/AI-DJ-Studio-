import type { SentimentBucket, SentimentSummary } from '../../shared/types';

const POSITIVE_LEXICON: Record<string, number> = {
  fire: 0.9,
  banger: 0.95,
  incredible: 0.85,
  amazing: 0.85,
  awesome: 0.8,
  love: 0.85,
  loving: 0.8,
  hype: 0.9,
  hyped: 0.9,
  insane: 0.8,
  sick: 0.75,
  groove: 0.75,
  groovy: 0.75,
  energy: 0.65,
  energetic: 0.75,
  vibe: 0.65,
  vibes: 0.65,
  vibing: 0.8,
  smooth: 0.75,
  clean: 0.7,
  perfect: 0.85,
  brilliant: 0.85,
  great: 0.75,
  good: 0.6,
  nice: 0.6,
  epic: 0.85,
  lit: 0.85,
  unreal: 0.8,
  goosebumps: 0.9,
  slaps: 0.9,
  slap: 0.8,
  heater: 0.9,
  crushing: 0.8,
  dance: 0.65,
  dancing: 0.75,
  yes: 0.45,
  wooo: 0.8,
  woo: 0.75,
  letsgo: 0.85,
  goated: 0.9,
  obsessed: 0.85,
  euphoric: 0.9,
  uplifting: 0.8,
  crisp: 0.65,
  seamless: 0.85,
  masterpiece: 0.9,
};

const NEGATIVE_LEXICON: Record<string, number> = {
  boring: -0.85,
  bored: -0.8,
  skip: -0.85,
  next: -0.55,
  slow: -0.65,
  sleepy: -0.8,
  tired: -0.75,
  fatigue: -0.8,
  fatigued: -0.8,
  bad: -0.8,
  awful: -0.95,
  terrible: -0.95,
  hate: -0.9,
  hating: -0.85,
  trash: -0.95,
  mid: -0.65,
  weak: -0.75,
  flat: -0.7,
  dead: -0.85,
  jarring: -0.85,
  clash: -0.8,
  clashing: -0.85,
  offbeat: -0.8,
  rough: -0.7,
  worst: -0.95,
  ugh: -0.75,
  meh: -0.6,
  yawn: -0.8,
  snooze: -0.85,
  chillout: -0.4,
  annoying: -0.85,
  harsh: -0.75,
  ruined: -0.9,
  ruin: -0.85,
  killed: -0.75,
  kill: -0.7,
  stop: -0.65,
  nope: -0.7,
  nah: -0.55,
  dragging: -0.75,
  muddy: -0.75,
  loud: -0.45,
  exhausted: -0.8,
};

const NEGATIONS = new Set([
  'not', 'no', 'never', 'dont', "don't", 'cant', "can't", 'isnt', "isn't", 'aint', "ain't", 'hardly', 'barely',
]);

const INTENSIFIERS = new Set([
  'so', 'very', 'super', 'really', 'absolutely', 'totally', 'pure', 'extremely', 'hella', 'crazy',
]);

const POSITIVE_PHRASES: Array<[RegExp, number]> = [
  [/\blet'?s go\b/i, 0.85],
  [/\bturn (it )?up\b/i, 0.8],
  [/\bso good\b/i, 0.85],
  [/\bkeep it going\b/i, 0.75],
  [/\bon fire\b/i, 0.9],
  [/\bbring the heat\b/i, 0.85],
  [/\bwhat a (drop|transition|segue|track)\b/i, 0.85],
  [/\bhands up\b/i, 0.75],
];

const NEGATIVE_PHRASES: Array<[RegExp, number]> = [
  [/\bskip (this|it|now)\b/i, -0.85],
  [/\bkill(ed|ing)? the vibe\b/i, -0.95],
  [/\btoo slow\b/i, -0.75],
  [/\btoo harsh\b/i, -0.8],
  [/\bnot feeling\b/i, -0.75],
  [/\bput(ting)? me to sleep\b/i, -0.85],
  [/\bneed a break\b/i, -0.65],
  [/\benergy (dropped|died|is dead)\b/i, -0.85],
  [/\bchange (this|the track|it)\b/i, -0.75],
];

const POSITIVE_EMOJIS = ['🔥', '🙌', '💃', '🕺', '🎉', '⚡', '❤️', '😍', '🤩', '🚀', '✨', '👏', '🎵', '🎶'];
const NEGATIVE_EMOJIS = ['😴', '💤', '👎', '😬', '🥱', '💀', '😒', '😩', '😞', '🤢', '🛑'];

export interface MessageSentimentResult {
  score: number; // -1.0 .. 1.0
  normalizedScore: number; // 0.0 .. 1.0
  bucket: SentimentBucket;
}

/**
 * Scores an individual chat message into positive / neutral / negative energy
 * with a continuous polarity score in [-1, 1] and normalized [0, 1].
 */
export function scoreChatMessage(text: string): MessageSentimentResult {
  const cleaned = text.trim();
  if (!cleaned) {
    return { score: 0, normalizedScore: 0.5, bucket: 'neutral' };
  }

  let total = 0;
  let hits = 0;

  for (const [pattern, weight] of POSITIVE_PHRASES) {
    if (pattern.test(cleaned)) {
      total += weight;
      hits += 1;
    }
  }
  for (const [pattern, weight] of NEGATIVE_PHRASES) {
    if (pattern.test(cleaned)) {
      total += weight;
      hits += 1;
    }
  }

  for (const emoji of POSITIVE_EMOJIS) {
    if (cleaned.includes(emoji)) {
      total += 0.7;
      hits += 1;
    }
  }
  for (const emoji of NEGATIVE_EMOJIS) {
    if (cleaned.includes(emoji)) {
      total -= 0.75;
      hits += 1;
    }
  }

  const tokens = cleaned
    .toLowerCase()
    .replace(/[^a-z0-9'\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    let weight = POSITIVE_LEXICON[token] ?? NEGATIVE_LEXICON[token] ?? 0;
    if (weight === 0) continue;

    // Look back up to 2 tokens for negation or intensifier
    const prev1 = i > 0 ? tokens[i - 1] : '';
    const prev2 = i > 1 ? tokens[i - 2] : '';

    if (NEGATIONS.has(prev1) || NEGATIONS.has(prev2)) {
      weight = -weight * 0.85;
    } else if (INTENSIFIERS.has(prev1)) {
      weight = weight * 1.25;
    }

    total += weight;
    hits += 1;
  }

  // Exclamation energy boosts existing polarity slightly
  const exclamations = (cleaned.match(/!/g) || []).length;
  if (exclamations > 0 && total !== 0) {
    total *= 1 + Math.min(exclamations, 3) * 0.08;
  }

  const rawScore = hits > 0 ? total / Math.sqrt(hits) : 0;
  const score = Number(Math.max(-1, Math.min(1, rawScore)).toFixed(3));
  const normalizedScore = Number(((score + 1) / 2).toFixed(3));

  let bucket: SentimentBucket = 'neutral';
  if (score >= 0.2) bucket = 'positive';
  else if (score <= -0.2) bucket = 'negative';

  return { score, normalizedScore, bucket };
}

export interface SentimentTick {
  score: number; // -1..1
  bucket: SentimentBucket;
  ts: number; // epoch ms
}

/**
 * Rolling-window sentiment aggregator per PRD Section 6.2.
 * Produces a single continuous room sentiment score in [0.0, 1.0] where 0.5 is neutral.
 */
export function aggregateRollingSentiment(
  ticks: SentimentTick[],
  nowMs = Date.now(),
  windowSeconds = 60
): SentimentSummary {
  const cutoff = nowMs - windowSeconds * 1000;
  const active = ticks.filter((t) => t.ts >= cutoff);

  const counts = { positive: 0, neutral: 0, negative: 0 };
  if (active.length === 0) {
    return {
      rollingScore: 0.5,
      windowSeconds,
      sampleSize: 0,
      trend: 'steady',
      counts,
    };
  }

  // Recency-weighted mean so abrupt shifts in chat tone show up immediately
  let weightedSum = 0;
  let weightTotal = 0;
  const halfPoint = cutoff + (windowSeconds * 1000) / 2;
  let earlySum = 0;
  let earlyCount = 0;
  let lateSum = 0;
  let lateCount = 0;

  for (const tick of active) {
    counts[tick.bucket] += 1;
    const ageRatio = Math.max(0, Math.min(1, (tick.ts - cutoff) / (windowSeconds * 1000)));
    const recencyWeight = 0.5 + ageRatio * 1.0; // newest messages weighted up to 1.5x
    weightedSum += tick.score * recencyWeight;
    weightTotal += recencyWeight;

    if (tick.ts < halfPoint) {
      earlySum += tick.score;
      earlyCount += 1;
    } else {
      lateSum += tick.score;
      lateCount += 1;
    }
  }

  const avgSigned = weightTotal > 0 ? weightedSum / weightTotal : 0;
  const rollingScore = Number(Math.max(0, Math.min(1, (avgSigned + 1) / 2)).toFixed(3));

  let trend: 'rising' | 'steady' | 'cooling' = 'steady';
  if (earlyCount > 0 && lateCount > 0) {
    const delta = lateSum / lateCount - earlySum / earlyCount;
    if (delta > 0.15) trend = 'rising';
    else if (delta < -0.15) trend = 'cooling';
  } else if (rollingScore >= 0.62) {
    trend = 'rising';
  } else if (rollingScore <= 0.38) {
    trend = 'cooling';
  }

  return {
    rollingScore,
    windowSeconds,
    sampleSize: active.length,
    trend,
    counts,
  };
}
