import { useEffect, useState } from 'react';
import type { Track } from '../../shared/types';

interface TrackArtworkProps {
  track: Track;
  size?: 'sm' | 'md' | 'lg';
  className?: string;
}

const KEY_PALETTES: Record<string, { bg: string; accent: string; ring: string }> = {
  '6A': { bg: '#131A22', accent: '#60A5FA', ring: '#2563EB' },
  '7A': { bg: '#141D1B', accent: '#34D399', ring: '#059669' },
  '8A': { bg: '#111C16', accent: '#1DB954', ring: '#15803D' },
  '8B': { bg: '#1B1A14', accent: '#FBBF24', ring: '#B45309' },
  '9A': { bg: '#191622', accent: '#A78BFA', ring: '#6D28D9' },
  '9B': { bg: '#1E1714', accent: '#FB923C', ring: '#C2410C' },
  '10A': { bg: '#141B21', accent: '#38BDF8', ring: '#0284C7' },
  '11A': { bg: '#1A161C', accent: '#F472B6', ring: '#BE185D' },
};

export function TrackArtwork({ track, size = 'md', className = '' }: TrackArtworkProps) {
  const [imgFailed, setImgFailed] = useState(false);

  useEffect(() => {
    setImgFailed(false);
  }, [track.coverUrl]);

  const dims =
    size === 'sm'
      ? 'w-11 h-11 rounded-md'
      : size === 'lg'
      ? 'w-28 h-28 sm:w-32 sm:h-32 rounded-lg'
      : 'w-14 h-14 rounded-md';

  const palette = KEY_PALETTES[track.acoustic.camelotKey] ?? {
    bg: '#151920',
    accent: '#94A3B8',
    ring: '#475569',
  };

  if (track.coverUrl && !imgFailed) {
    return (
      <div
        className={`${dims} shrink-0 overflow-hidden border border-white/10 bg-[#13161B] ${className}`}
      >
        <img
          src={track.coverUrl}
          alt={`${track.title} by ${track.artist} cover artwork`}
          referrerPolicy="no-referrer"
          onError={() => setImgFailed(true)}
          className="w-full h-full object-cover"
        />
      </div>
    );
  }

  // Bespoke modernist studio vinyl + harmonic wave inline SVG artwork
  return (
    <div
      className={`${dims} shrink-0 overflow-hidden border border-white/10 flex items-center justify-center relative ${className}`}
      style={{ backgroundColor: palette.bg }}
      aria-label={`${track.title} harmonic cover (${track.acoustic.camelotKey})`}
    >
      <svg viewBox="0 0 100 100" className="w-full h-full" aria-hidden="true">
        <circle cx="50" cy="50" r="42" fill="none" stroke={palette.ring} strokeOpacity="0.28" strokeWidth="1" />
        <circle cx="50" cy="50" r="31" fill="none" stroke={palette.ring} strokeOpacity="0.45" strokeWidth="1.2" />
        <circle cx="50" cy="50" r="20" fill="none" stroke={palette.accent} strokeOpacity="0.7" strokeWidth="1.5" />
        <line x1="12" y1="50" x2="88" y2="50" stroke={palette.accent} strokeOpacity="0.2" strokeWidth="1" />
        <circle cx="50" cy="50" r="6" fill={palette.accent} />
      </svg>
      <span className="absolute bottom-1 right-1.5 font-mono text-[10px] font-medium text-white/80 tabular-nums">
        {track.acoustic.camelotKey}
      </span>
    </div>
  );
}
