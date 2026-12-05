import { useMemo, useState } from 'react';
import { Plus, Search, ShieldCheck, Upload } from 'lucide-react';
import type { Track, TrackTimelineEvent, UserProfile } from '../../shared/types';
import { api, ApiError } from '../lib/apiClient';
import { TrackArtwork } from './TrackArtwork';

interface CatalogAdminViewProps {
  user: UserProfile;
  tracks: Track[];
  onTrackCreated: (track: Track) => void;
}

export function CatalogAdminView({ user, tracks, onTrackCreated }: CatalogAdminViewProps) {
  const [search, setSearch] = useState('');
  const [keyFilter, setKeyFilter] = useState('');
  const [expandedTrackId, setExpandedTrackId] = useState<string | null>(tracks[0]?.id ?? null);

  // Admin acoustic feature upload state
  const [title, setTitle] = useState('');
  const [artist, setArtist] = useState('');
  const [genre, setGenre] = useState('Melodic Techno');
  const [durationSeconds, setDurationSeconds] = useState('215');
  const [bpm, setBpm] = useState('124');
  const [camelotKey, setCamelotKey] = useState('8A');
  const [energy, setEnergy] = useState('0.78');
  const [valence, setValence] = useState('0.64');
  const [noteType, setNoteType] = useState<TrackTimelineEvent['type']>('sample_credit');
  const [noteTs, setNoteTs] = useState('16');
  const [noteText, setNoteText] = useState('');

  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [formSuccess, setFormSuccess] = useState<string | null>(null);

  const filteredTracks = useMemo(() => {
    const q = search.trim().toLowerCase();
    return tracks.filter((t) => {
      const matchesQ =
        !q ||
        t.title.toLowerCase().includes(q) ||
        t.artist.toLowerCase().includes(q) ||
        t.genre.toLowerCase().includes(q);
      const matchesKey = !keyFilter || t.acoustic.camelotKey === keyFilter;
      return matchesQ && matchesKey;
    });
  }, [tracks, search, keyFilter]);

  const uniqueKeys = useMemo(
    () => Array.from(new Set(tracks.map((t) => t.acoustic.camelotKey))).sort(),
    [tracks]
  );

  const handleUpload = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    setFormSuccess(null);
    setSubmitting(true);

    try {
      const timeline = noteText.trim()
        ? [{ ts: Number(noteTs) || 0, type: noteType, text: noteText.trim() }]
        : [];

      const parseNum = (val: string) => (val.trim() === '' ? Number.NaN : Number(val));
      const res = await api.createTrack({
        title: title.trim(),
        artist: artist.trim(),
        genre: genre.trim(),
        durationSeconds: parseNum(durationSeconds),
        audioAssetUrl: `/audio/${title.toLowerCase().replace(/[^a-z0-9]+/g, '-') || 'track'}.mp3`,
        bpm: parseNum(bpm),
        camelotKey: camelotKey.trim(),
        energy: parseNum(energy),
        valence: parseNum(valence),
        timeline,
      });

      onTrackCreated(res.track);
      setFormSuccess(
        `Uploaded "${res.track.title}" (${res.track.acoustic.bpm} BPM · ${res.track.acoustic.camelotKey}) to the acoustic catalog.`
      );
      setTitle('');
      setArtist('');
      setNoteText('');
    } catch (err) {
      setFormError(err instanceof ApiError ? err.message : 'Track upload failed.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="max-w-[1440px] mx-auto px-4 sm:px-6 py-6 grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
      {/* Left: Searchable Acoustic Track Catalog */}
      <section className="lg:col-span-7 bg-[#13161B] border border-white/8 rounded-xl p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-xl font-bold text-white">Acoustic Track Catalog</h1>
            <p className="text-xs text-slate-400 mt-0.5">
              {tracks.length} authored tracks indexed with BPM, 24-key Camelot vectors, and RAG metadata timelines.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <div className="relative flex-1 min-w-[200px]">
            <Search className="w-4 h-4 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
            <label htmlFor="catalog-search" className="sr-only">
              Search tracks by title, artist, or genre
            </label>
            <input
              id="catalog-search"
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Filter by title, artist, or genre..."
              className="w-full pl-9 pr-3 py-2 text-xs rounded-lg bg-[#0B0D10] border border-white/10 text-white focus:outline-none focus:border-[#1DB954]"
            />
          </div>
          <label htmlFor="key-filter" className="sr-only">
            Filter by Camelot Key
          </label>
          <select
            id="key-filter"
            value={keyFilter}
            onChange={(e) => setKeyFilter(e.target.value)}
            className="px-3 py-2 text-xs font-mono rounded-lg bg-[#0B0D10] border border-white/10 text-white focus:outline-none focus:border-[#1DB954]"
          >
            <option value="">All Camelot Keys</option>
            {uniqueKeys.map((k) => (
              <option key={k} value={k}>
                Key {k}
              </option>
            ))}
          </select>
        </div>

        <div className="divide-y divide-white/8 border-t border-white/8">
          {filteredTracks.length === 0 ? (
            <div className="py-10 text-center space-y-2.5">
              <p className="text-xs text-slate-400">No catalog tracks match your current filter.</p>
              <button
                type="button"
                onClick={() => {
                  setSearch('');
                  setKeyFilter('');
                }}
                className="px-3 py-1.5 text-xs font-medium rounded-md border border-white/10 text-slate-200 hover:bg-white/5 transition-colors"
              >
                Clear Filters
              </button>
            </div>
          ) : (
            filteredTracks.map((track) => {
            const expanded = expandedTrackId === track.id;
            return (
              <div key={track.id} className="py-3.5 space-y-2">
                <div className="flex items-center justify-between gap-3">
                  <div className="flex items-center gap-3 min-w-0">
                    <TrackArtwork track={track} size="sm" />
                    <div className="min-w-0">
                      <div className="text-sm font-semibold text-white truncate">
                        {track.title}
                      </div>
                      <div className="text-xs text-slate-400 truncate">
                        {track.artist} · {track.genre}
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center gap-4 shrink-0">
                    <div className="text-right font-mono text-xs tabular-nums">
                      <div className="text-white">
                        {track.acoustic.bpm} BPM ·{' '}
                        <span className="text-[#1DB954]">{track.acoustic.camelotKey}</span>
                      </div>
                      <div className="text-[11px] text-slate-400">
                        E {track.acoustic.energy.toFixed(2)} · V {track.acoustic.valence.toFixed(2)}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => setExpandedTrackId(expanded ? null : track.id)}
                      aria-expanded={expanded}
                      className="px-2.5 py-1 text-xs text-slate-300 hover:text-white border border-white/10 rounded-md transition-colors"
                    >
                      {expanded ? 'Hide' : 'Metadata'}
                    </button>
                  </div>
                </div>

                {expanded && (
                  <div className="pl-14 pt-1 space-y-1.5 text-xs">
                    <div className="font-mono text-[11px] text-slate-500">
                      Track ID: {track.id} · Duration: {track.durationSeconds}s · Asset: {track.audioAssetUrl}
                    </div>
                    {track.timeline.length === 0 ? (
                      <p className="text-slate-500">No RAG metadata entries attached.</p>
                    ) : (
                      <ul className="space-y-1">
                        {track.timeline.map((ev) => (
                          <li key={ev.id} className="text-slate-300 leading-relaxed">
                            <span className="font-mono text-slate-500">
                              [{ev.id} · {ev.type} @ {ev.ts}s]
                            </span>{' '}
                            {ev.text}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}
              </div>
            );
          })
          )}
        </div>
      </section>

      {/* Right: Admin Acoustic-Feature Profile Upload & Validator */}
      <section className="lg:col-span-5 bg-[#13161B] border border-white/8 rounded-xl p-6 space-y-4">
        <div className="space-y-1">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-base font-semibold text-white flex items-center gap-2">
              <Upload className="w-4 h-4 text-[#1DB954]" />
              <span>Admin Acoustic Profile Upload</span>
            </h2>
            <span className="text-xs font-mono text-slate-400">Role: {user.role}</span>
          </div>
          <p className="text-xs text-slate-400 leading-relaxed">
            Validates BPM (1–300), Camelot key (1A–12B), and energy/valence (0.0–1.0) server-side.
          </p>
        </div>

        {user.role !== 'admin' && (
          <div className="text-xs text-amber-200 bg-amber-950/35 border border-amber-500/30 rounded-lg px-3.5 py-2.5 flex items-start gap-2.5">
            <ShieldCheck className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
            <span>
              Admin-only endpoint (<span className="font-mono">POST /api/v1/tracks</span>). Submitting as{' '}
              <span className="font-mono">{user.role}</span> will be rejected server-side with HTTP 403 Forbidden. Sign in via the Admin tab to upload tracks.
            </span>
          </div>
        )}

        <form onSubmit={handleUpload} className="space-y-4" noValidate>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
            <div className="space-y-1">
              <label htmlFor="up-title" className="block text-xs font-medium text-slate-300">
                Track Title
              </label>
              <input
                id="up-title"
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="Midnight Frequency"
                className="w-full px-3 py-2 text-xs rounded-lg bg-[#0B0D10] border border-white/10 text-white focus:outline-none focus:border-[#1DB954]"
              />
            </div>
            <div className="space-y-1">
              <label htmlFor="up-artist" className="block text-xs font-medium text-slate-300">
                Artist
              </label>
              <input
                id="up-artist"
                type="text"
                value={artist}
                onChange={(e) => setArtist(e.target.value)}
                placeholder="Studio Collective"
                className="w-full px-3 py-2 text-xs rounded-lg bg-[#0B0D10] border border-white/10 text-white focus:outline-none focus:border-[#1DB954]"
              />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3.5">
            <div className="space-y-1">
              <label htmlFor="up-genre" className="block text-xs font-medium text-slate-300">
                Genre
              </label>
              <input
                id="up-genre"
                type="text"
                value={genre}
                onChange={(e) => setGenre(e.target.value)}
                className="w-full px-3 py-2 text-xs rounded-lg bg-[#0B0D10] border border-white/10 text-white focus:outline-none focus:border-[#1DB954]"
              />
            </div>
            <div className="space-y-1">
              <label htmlFor="up-dur" className="block text-xs font-medium text-slate-300">
                Duration (sec)
              </label>
              <input
                id="up-dur"
                type="number"
                value={durationSeconds}
                onChange={(e) => setDurationSeconds(e.target.value)}
                className="w-full px-3 py-2 text-xs font-mono tabular-nums rounded-lg bg-[#0B0D10] border border-white/10 text-white focus:outline-none focus:border-[#1DB954]"
              />
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div className="space-y-1">
              <label htmlFor="up-bpm" className="block text-xs font-medium text-slate-300">
                BPM
              </label>
              <input
                id="up-bpm"
                type="text"
                value={bpm}
                onChange={(e) => setBpm(e.target.value)}
                className="w-full px-3 py-2 text-xs font-mono tabular-nums rounded-lg bg-[#0B0D10] border border-white/10 text-white focus:outline-none focus:border-[#1DB954]"
              />
            </div>
            <div className="space-y-1">
              <label htmlFor="up-key" className="block text-xs font-medium text-slate-300">
                Camelot Key
              </label>
              <input
                id="up-key"
                type="text"
                value={camelotKey}
                onChange={(e) => setCamelotKey(e.target.value)}
                placeholder="8A"
                className="w-full px-3 py-2 text-xs font-mono uppercase rounded-lg bg-[#0B0D10] border border-white/10 text-white focus:outline-none focus:border-[#1DB954]"
              />
            </div>
            <div className="space-y-1">
              <label htmlFor="up-energy" className="block text-xs font-medium text-slate-300">
                Energy (0–1)
              </label>
              <input
                id="up-energy"
                type="text"
                value={energy}
                onChange={(e) => setEnergy(e.target.value)}
                className="w-full px-3 py-2 text-xs font-mono tabular-nums rounded-lg bg-[#0B0D10] border border-white/10 text-white focus:outline-none focus:border-[#1DB954]"
              />
            </div>
            <div className="space-y-1">
              <label htmlFor="up-valence" className="block text-xs font-medium text-slate-300">
                Valence (0–1)
              </label>
              <input
                id="up-valence"
                type="text"
                value={valence}
                onChange={(e) => setValence(e.target.value)}
                className="w-full px-3 py-2 text-xs font-mono tabular-nums rounded-lg bg-[#0B0D10] border border-white/10 text-white focus:outline-none focus:border-[#1DB954]"
              />
            </div>
          </div>

          <div className="pt-3 border-t border-white/8 space-y-2.5">
            <h3 className="text-xs font-semibold text-slate-300">RAG Metadata Timeline Entry</h3>
            <div className="grid grid-cols-3 gap-2.5">
              <div className="col-span-2">
                <label htmlFor="up-note-type" className="sr-only">
                  Metadata type
                </label>
                <select
                  id="up-note-type"
                  value={noteType}
                  onChange={(e) => setNoteType(e.target.value as TrackTimelineEvent['type'])}
                  className="w-full px-3 py-2 text-xs rounded-lg bg-[#0B0D10] border border-white/10 text-white focus:outline-none focus:border-[#1DB954]"
                >
                  <option value="sample_credit">Sample Credit</option>
                  <option value="trivia">Studio Trivia</option>
                  <option value="glossary">Audio Glossary</option>
                </select>
              </div>
              <div>
                <label htmlFor="up-note-ts" className="sr-only">
                  Timestamp seconds
                </label>
                <input
                  id="up-note-ts"
                  type="number"
                  value={noteTs}
                  onChange={(e) => setNoteTs(e.target.value)}
                  placeholder="sec"
                  className="w-full px-3 py-2 text-xs font-mono tabular-nums rounded-lg bg-[#0B0D10] border border-white/10 text-white focus:outline-none focus:border-[#1DB954]"
                />
              </div>
            </div>
            <label htmlFor="up-note-text" className="sr-only">
              Metadata grounding description
            </label>
            <textarea
              id="up-note-text"
              rows={2}
              value={noteText}
              onChange={(e) => setNoteText(e.target.value)}
              placeholder="e.g. Synth pad recorded on a vintage Prophet-6 in Berlin."
              className="w-full px-3 py-2 text-xs rounded-lg bg-[#0B0D10] border border-white/10 text-white focus:outline-none focus:border-[#1DB954]"
            />
          </div>

          {formError && (
            <div role="alert" className="text-xs text-red-300 bg-red-950/50 border border-red-500/30 rounded-lg px-3.5 py-2.5">
              {formError}
            </div>
          )}

          {formSuccess && (
            <div role="status" className="text-xs text-[#1DB954] bg-[#1DB954]/10 border border-[#1DB954]/30 rounded-lg px-3.5 py-2.5">
              {formSuccess}
            </div>
          )}

          <button
            type="submit"
            disabled={submitting}
            className="w-full inline-flex items-center justify-center gap-1.5 py-2.5 px-4 text-xs font-semibold rounded-lg bg-[#1DB954] hover:bg-[#1ed760] text-[#05130A] transition-colors disabled:opacity-50"
          >
            <Plus className="w-4 h-4" />
            <span>{submitting ? 'Validating & Uploading...' : 'Validate & Upload Track Profile'}</span>
          </button>
        </form>
      </section>
    </div>
  );
}
