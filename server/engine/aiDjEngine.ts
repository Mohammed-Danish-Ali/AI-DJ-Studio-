import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import type { AiSegueResult, AiVerbosity, Track } from '../../shared/types';
import { selectBestSegue } from './acousticMatcher';

let cachedClient: GoogleGenAI | null = null;

function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured in the server environment.');
  }
  if (!cachedClient) {
    cachedClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }
  return cachedClient;
}

function formatGeminiError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  try {
    const parsed = JSON.parse(raw) as { error?: { message?: string; status?: string; code?: number } };
    if (parsed?.error?.message) {
      return parsed.error.message;
    }
  } catch {
    // Not raw JSON
  }
  return raw;
}

async function withGeminiRetry<T>(fn: () => Promise<T>, maxAttempts = 3): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      const msg = formatGeminiError(err);
      const isTransient =
        /503|unavailable|high demand|overloaded|429|timeout|temporarily/i.test(msg);
      if (!isTransient || attempt === maxAttempts) {
        throw new Error(msg);
      }
      const backoffMs = 600 * Math.pow(2, attempt - 1);
      await new Promise((resolve) => setTimeout(resolve, backoffMs));
    }
  }
  throw new Error(formatGeminiError(lastError));
}

function parseGeminiJson<T>(rawText: string | undefined): T {
  const cleaned = (rawText ?? '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  if (!cleaned) {
    return {} as T;
  }
  try {
    return JSON.parse(cleaned) as T;
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(cleaned.slice(start, end + 1)) as T;
      } catch {
        // Fall through
      }
    }
    throw new Error('AI DJ returned an unreadable response format. Please retry.');
  }
}

export interface GenerateSegueParams {
  currentTrack: Track;
  candidates: Track[];
  sentimentScore: number;
  recentlyPlayedTrackIds: string[];
  bpmTolerancePct: number;
  aiVerbosity: AiVerbosity;
  vibeProfile: string;
}

export interface RagAnswerResult {
  answer: string;
  sourceEvents: string[];
  grounded: boolean;
  latencyMs: number;
  relatedTrackId: string;
}

function formatTrackMetadataForPrompt(track: Track): string {
  const eventsText =
    track.timeline.length > 0
      ? track.timeline
          .map((e) => `- [${e.id}] (${e.type} @ ${e.ts}s): ${e.text}`)
          .join('\n')
      : '- (No timeline metadata entries indexed for this track)';

  return [
    `Track ID: ${track.id}`,
    `Title: "${track.title}" by ${track.artist}`,
    `Genre: ${track.genre}`,
    `Acoustic Profile: ${track.acoustic.bpm} BPM, Camelot Key ${track.acoustic.camelotKey}, Energy ${track.acoustic.energy}, Valence ${track.acoustic.valence}`,
    `Indexed Metadata Timeline:`,
    eventsText,
  ].join('\n');
}

/**
 * Selects the best harmonically & tempo-valid segue using deterministic hard constraints
 * (Section 6.2), then invokes Gemini (`gemini-4-hydrogen`) for a strictly RAG-grounded
 * transition banter script citing exact metadata event IDs.
 */
export async function generateAiSegue(params: GenerateSegueParams): Promise<AiSegueResult> {
  const start = Date.now();
  const best = selectBestSegue({
    currentTrack: params.currentTrack,
    candidates: params.candidates,
    sentimentScore: params.sentimentScore,
    recentlyPlayedTrackIds: params.recentlyPlayedTrackIds,
    bpmTolerancePct: params.bpmTolerancePct,
  });

  if (!best) {
    throw new Error(
      `No candidate track satisfies BPM (±${params.bpmTolerancePct}% or half/double-time) and Camelot harmonic key compatibility with "${params.currentTrack.title}" (${params.currentTrack.acoustic.bpm} BPM, ${params.currentTrack.acoustic.camelotKey}).`
    );
  }

  const verbosityInstruction =
    params.aiVerbosity === 'concise'
      ? 'Keep the transition script to 1 crisp sentence (max 22 words).'
      : params.aiVerbosity === 'expressive'
      ? 'Write 2–3 vivid, energetic DJ booth sentences (max 55 words).'
      : 'Write 1–2 natural DJ transition sentences (max 38 words).';

  const sentimentMood =
    params.sentimentScore >= 0.62
      ? 'energetic and positive'
      : params.sentimentScore <= 0.38
      ? 'cooling down / fatigued'
      : 'steady and balanced';

  const validEventIds = new Set([
    ...params.currentTrack.timeline.map((e) => e.id),
    ...best.track.timeline.map((e) => e.id),
  ]);

  const prompt = [
    `You are the live AI DJ inside "${params.vibeProfile}" DJ Lounge.`,
    `Generate a spoken-style transition script moving from the CURRENT track into the NEXT track.`,
    `STRICT GROUNDING RULES:`,
    `1. ONLY reference acoustic facts and indexed metadata entries provided below. NEVER invent artists, samples, cities, release years, or trivia not present below.`,
    `2. Cite the exact event IDs (e.g., "evt_5541") from the Indexed Metadata Timeline that you used in "sourceEvents".`,
    `3. ${verbosityInstruction}`,
    ``,
    `CURRENT TRACK:`,
    formatTrackMetadataForPrompt(params.currentTrack),
    ``,
    `SELECTED NEXT TRACK:`,
    formatTrackMetadataForPrompt(best.track),
    ``,
    `DETERMINISTIC ACOUSTIC MATCH REASON:`,
    `- BPM Delta: ${best.matchReason.bpmDeltaPct}% (${best.matchReason.bpmMode})`,
    `- Camelot Harmonic Relation: ${best.matchReason.camelotRelation} (${params.currentTrack.acoustic.camelotKey} -> ${best.track.acoustic.camelotKey})`,
    `- Energy Fit vs Room Sentiment (${params.sentimentScore.toFixed(2)}, ${sentimentMood}): ${best.matchReason.energyFit}`,
  ].join('\n');

  const ai = getGeminiClient();
  const response = await withGeminiRetry(() =>
    ai.models.generateContent({
      model: 'gemini-4-hydrogen',
      contents: prompt,
      config: {
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            transitionScript: {
              type: Type.STRING,
              description: 'The grounded DJ transition script referencing real acoustic match and metadata.',
            },
            sourceEvents: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
              description: 'Exact event IDs from the provided Indexed Metadata Timeline used to ground the script.',
            },
          },
          required: ['transitionScript', 'sourceEvents'],
        },
      },
    })
  );

  const parsed = parseGeminiJson<{
    transitionScript?: string;
    sourceEvents?: string[];
  }>(response.text);

  const cited = (parsed.sourceEvents ?? []).filter((id) => validEventIds.has(id));
  if (cited.length === 0 && best.track.timeline.length > 0) {
    cited.push(best.track.timeline[0].id);
  }

  return {
    selectedTrackId: best.track.id,
    matchReason: best.matchReason,
    transitionScript:
      parsed.transitionScript?.trim() ||
      `Locking in ${best.track.title} by ${best.track.artist} at ${best.track.acoustic.bpm} BPM (${best.track.acoustic.camelotKey}).`,
    sourceEvents: cited,
    generatedAt: new Date().toISOString(),
    latencyMs: Date.now() - start,
  };
}

/**
 * Conversational RAG Q&A grounded strictly in current & recently played tracks'
 * indexed metadata timelines. Declines/hedges gracefully when facts are absent.
 */
export async function answerTrackQuestion(params: {
  question: string;
  currentTrack: Track;
  recentTracks: Track[];
}): Promise<RagAnswerResult> {
  const start = Date.now();
  const contextTracks = [
    params.currentTrack,
    ...params.recentTracks.filter((t) => t.id !== params.currentTrack.id).slice(-2),
  ];

  const validEventIds = new Set(
    contextTracks.flatMap((t) => t.timeline.map((e) => e.id))
  );

  const contextBlock = contextTracks
    .map((t, idx) => `${idx === 0 ? '[NOW PLAYING]' : '[RECENTLY PLAYED]'}\n${formatTrackMetadataForPrompt(t)}`)
    .join('\n\n');

  const prompt = [
    `You are the AI DJ Studio musicologist answering a listener's live question.`,
    `STRICT ANTI-HALLUCINATION RULES:`,
    `1. Answer ONLY using facts explicitly stated in the Track Context below (acoustic profile and Indexed Metadata Timeline).`,
    `2. If the Track Context does NOT contain the answer to the listener's question, set "grounded" to false, leave "sourceEvents" empty, and state clearly and concisely that this detail is not in the indexed track metadata.`,
    `3. When grounded is true, include the exact event IDs (e.g. "evt_2001") you relied upon in "sourceEvents".`,
    `4. Keep answers concise (1–3 sentences).`,
    ``,
    `TRACK CONTEXT:`,
    contextBlock,
    ``,
    `LISTENER QUESTION: "${params.question}"`,
  ].join('\n');

  const ai = getGeminiClient();
  const response = await withGeminiRetry(() =>
    ai.models.generateContent({
      model: 'gemini-4-hydrogen',
      contents: prompt,
      config: {
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            answer: { type: Type.STRING },
            sourceEvents: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
            },
            grounded: { type: Type.BOOLEAN },
          },
          required: ['answer', 'sourceEvents', 'grounded'],
        },
      },
    })
  );

  const parsed = parseGeminiJson<{
    answer?: string;
    sourceEvents?: string[];
    grounded?: boolean;
  }>(response.text);

  const cited = (parsed.sourceEvents ?? []).filter((id) => validEventIds.has(id));

  return {
    answer:
      parsed.answer?.trim() ||
      'That detail is not present in the indexed metadata for the currently playing tracks.',
    sourceEvents: cited,
    grounded: Boolean(parsed.grounded),
    latencyMs: Date.now() - start,
    relatedTrackId: params.currentTrack.id,
  };
}

/**
 * Generates grounded banter announcing a Soundclash battle winner.
 */
export async function generateSoundclashBanter(params: {
  winningTrack: Track;
  voteCount: number;
  totalVotes: number;
}): Promise<{ text: string; sourceEvents: string[] }> {
  const validIds = new Set(params.winningTrack.timeline.map((e) => e.id));
  const prompt = [
    `You are the AI DJ announcing the winner of a live crowd Soundclash battle.`,
    `Write 1 punchy, grounded announcement sentence (max 28 words) celebrating the winning track.`,
    `ONLY use facts from the metadata below; cite any used timeline event IDs.`,
    ``,
    `Votes: ${params.voteCount} of ${params.totalVotes}`,
    formatTrackMetadataForPrompt(params.winningTrack),
  ].join('\n');

  const ai = getGeminiClient();
  const response = await withGeminiRetry(() =>
    ai.models.generateContent({
      model: 'gemini-4-hydrogen',
      contents: prompt,
      config: {
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            text: { type: Type.STRING },
            sourceEvents: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
            },
          },
          required: ['text', 'sourceEvents'],
        },
      },
    })
  );

  const parsed = parseGeminiJson<{
    text?: string;
    sourceEvents?: string[];
  }>(response.text);

  const cited = (parsed.sourceEvents ?? []).filter((id) => validIds.has(id));
  return {
    text:
      parsed.text?.trim() ||
      `Soundclash decided — "${params.winningTrack.title}" by ${params.winningTrack.artist} takes the Next Up slot with ${params.voteCount} votes.`,
    sourceEvents: cited,
  };
}
