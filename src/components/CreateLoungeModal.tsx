import { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import type { AiVerbosity, Track, UserProfile } from '../../shared/types';
import { api, ApiError } from '../lib/apiClient';

interface CreateLoungeModalProps {
  open: boolean;
  onClose: () => void;
  user: UserProfile;
  tracks: Track[];
  onLoungeCreated: (loungeId: string) => void;
  onJoinByCode: (loungeId: string) => void;
}

export function CreateLoungeModal({
  open,
  onClose,
  user,
  tracks,
  onLoungeCreated,
  onJoinByCode,
}: CreateLoungeModalProps) {
  const canCreate = user.role === 'host' || user.role === 'admin';
  const [tab, setTab] = useState<'create' | 'join'>(canCreate ? 'create' : 'join');
  const [name, setName] = useState('Late Night Harmonic Session');
  const [vibeProfile, setVibeProfile] = useState('High-Energy Melodic House');
  const [seedTrackId, setSeedTrackId] = useState(tracks[0]?.id ?? 't_2001');
  const [bpmTolerancePct, setBpmTolerancePct] = useState(8);
  const [maxParticipants, setMaxParticipants] = useState(40);
  const [aiVerbosity, setAiVerbosity] = useState<AiVerbosity>('normal');
  const [soundclashEnabled, setSoundclashEnabled] = useState(true);
  const [inviteCode, setInviteCode] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setTab(canCreate ? 'create' : 'join');
    if (tracks.length > 0 && !tracks.some((t) => t.id === seedTrackId)) {
      setSeedTrackId(tracks[0].id);
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, canCreate, tracks, seedTrackId, onClose]);

  if (!open) return null;

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const res = await api.createLounge({
        name: name.trim(),
        seedTrackId,
        vibeProfile: vibeProfile.trim(),
        maxParticipants,
        bpmTolerancePct,
        soundclashEnabled,
        aiVerbosity,
      });
      onLoungeCreated(res.loungeId);
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to create Lounge.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleJoin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const res = await api.lookupInvite(inviteCode.trim());
      onJoinByCode(res.loungeId);
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Invite code not found.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Create or join a DJ Lounge"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-lg bg-[#13161B] border border-white/10 rounded-xl p-6 space-y-5">
        <div className="flex items-center justify-between gap-4">
          <h2 className="text-lg font-semibold text-white">DJ Lounge Session</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close modal"
            className="p-1.5 rounded-md text-slate-400 hover:text-white hover:bg-white/5 transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="grid grid-cols-2 gap-1 p-1 bg-[#0B0D10] rounded-lg border border-white/8">
          <button
            type="button"
            onClick={() => {
              setTab('create');
              setError(null);
            }}
            className={`py-2 px-3 text-xs font-medium rounded-md transition-colors ${
              tab === 'create' ? 'bg-[#1A1E25] text-white' : 'text-slate-400 hover:text-white'
            }`}
          >
            Create New Lounge
          </button>
          <button
            type="button"
            onClick={() => {
              setTab('join');
              setError(null);
            }}
            className={`py-2 px-3 text-xs font-medium rounded-md transition-colors ${
              tab === 'join' ? 'bg-[#1A1E25] text-white' : 'text-slate-400 hover:text-white'
            }`}
          >
            Join via Invite Code
          </button>
        </div>

        {tab === 'create' ? (
          <form onSubmit={handleCreate} className="space-y-4">
            {!canCreate && (
              <div className="text-xs text-amber-300 bg-amber-950/40 border border-amber-500/30 rounded-lg px-3.5 py-2.5">
                Signed in as <span className="font-mono">{user.role}</span>. Submitting will demonstrate server-side RBAC enforcement (only Host or Admin may create Lounges).
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <label htmlFor="lounge-name" className="block text-xs font-medium text-slate-300">
                  Lounge Name
                </label>
                <input
                  id="lounge-name"
                  type="text"
                  required
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  className="w-full px-3 py-2 text-sm rounded-lg bg-[#0B0D10] border border-white/10 text-white focus:outline-none focus:border-[#1DB954]"
                />
              </div>
              <div className="space-y-1.5">
                <label htmlFor="lounge-vibe" className="block text-xs font-medium text-slate-300">
                  Vibe Profile
                </label>
                <input
                  id="lounge-vibe"
                  type="text"
                  required
                  value={vibeProfile}
                  onChange={(e) => setVibeProfile(e.target.value)}
                  className="w-full px-3 py-2 text-sm rounded-lg bg-[#0B0D10] border border-white/10 text-white focus:outline-none focus:border-[#1DB954]"
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="seed-track" className="block text-xs font-medium text-slate-300">
                Starting Seed Track
              </label>
              <select
                id="seed-track"
                value={seedTrackId}
                onChange={(e) => setSeedTrackId(e.target.value)}
                className="w-full px-3 py-2 text-sm rounded-lg bg-[#0B0D10] border border-white/10 text-white focus:outline-none focus:border-[#1DB954]"
              >
                {tracks.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.title} — {t.artist} ({t.acoustic.bpm} BPM · {t.acoustic.camelotKey})
                  </option>
                ))}
              </select>
            </div>

            <div className="grid grid-cols-3 gap-3">
              <div className="space-y-1.5">
                <label htmlFor="bpm-tol" className="block text-xs font-medium text-slate-300">
                  BPM Tolerance (%)
                </label>
                <input
                  id="bpm-tol"
                  type="number"
                  min={2}
                  max={20}
                  value={bpmTolerancePct}
                  onChange={(e) => setBpmTolerancePct(Number(e.target.value))}
                  className="w-full px-3 py-2 text-sm font-mono tabular-nums rounded-lg bg-[#0B0D10] border border-white/10 text-white focus:outline-none focus:border-[#1DB954]"
                />
              </div>
              <div className="space-y-1.5">
                <label htmlFor="max-cap" className="block text-xs font-medium text-slate-300">
                  Max Capacity
                </label>
                <input
                  id="max-cap"
                  type="number"
                  min={2}
                  max={50}
                  value={maxParticipants}
                  onChange={(e) => setMaxParticipants(Number(e.target.value))}
                  className="w-full px-3 py-2 text-sm font-mono tabular-nums rounded-lg bg-[#0B0D10] border border-white/10 text-white focus:outline-none focus:border-[#1DB954]"
                />
              </div>
              <div className="space-y-1.5">
                <label htmlFor="ai-verb" className="block text-xs font-medium text-slate-300">
                  AI Verbosity
                </label>
                <select
                  id="ai-verb"
                  value={aiVerbosity}
                  onChange={(e) => setAiVerbosity(e.target.value as AiVerbosity)}
                  className="w-full px-3 py-2 text-sm rounded-lg bg-[#0B0D10] border border-white/10 text-white focus:outline-none focus:border-[#1DB954]"
                >
                  <option value="concise">Concise</option>
                  <option value="normal">Normal</option>
                  <option value="expressive">Expressive</option>
                </select>
              </div>
            </div>

            <label className="flex items-center gap-2.5 text-sm text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={soundclashEnabled}
                onChange={(e) => setSoundclashEnabled(e.target.checked)}
                className="w-4 h-4 accent-[#1DB954] rounded"
              />
              <span>Enable Crowd Soundclash Queue Battles</span>
            </label>

            {error && (
              <div role="alert" className="text-xs text-red-300 bg-red-950/50 border border-red-500/30 rounded-lg px-3 py-2">
                {error}
              </div>
            )}

            <div className="flex items-center justify-end gap-3 pt-2">
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 text-xs font-medium text-slate-300 hover:text-white transition-colors"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="px-4 py-2 text-xs font-semibold rounded-lg bg-[#1DB954] hover:bg-[#1ed760] text-[#05130A] transition-colors disabled:opacity-50"
              >
                {submitting ? 'Creating...' : 'Create Lounge'}
              </button>
            </div>
          </form>
        ) : (
          <form onSubmit={handleJoin} className="space-y-4">
            <div className="space-y-1.5">
              <label htmlFor="invite-code" className="block text-xs font-medium text-slate-300">
                Lounge Invite Code
              </label>
              <input
                id="invite-code"
                type="text"
                required
                value={inviteCode}
                onChange={(e) => setInviteCode(e.target.value)}
                placeholder="SP-9X2L"
                className="w-full px-3.5 py-2.5 text-sm font-mono uppercase rounded-lg bg-[#0B0D10] border border-white/10 text-white focus:outline-none focus:border-[#1DB954]"
              />
            </div>

            {error && (
              <div role="alert" className="text-xs text-red-300 bg-red-950/50 border border-red-500/30 rounded-lg px-3 py-2">
                {error}
              </div>
            )}

            <div className="flex items-center justify-end gap-3 pt-2">
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 text-xs font-medium text-slate-300 hover:text-white transition-colors"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="px-4 py-2 text-xs font-semibold rounded-lg bg-[#1DB954] hover:bg-[#1ed760] text-[#05130A] transition-colors disabled:opacity-50"
              >
                {submitting ? 'Joining...' : 'Join Lounge'}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
