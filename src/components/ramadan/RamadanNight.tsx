import React from 'react';

/**
 * The Ramadan feel of the calendar: a night sky with a faint eight-pointed
 * star pattern, a crescent and hanging lanterns. Decoration only, so every
 * piece is aria-hidden and nothing here takes a click.
 */

// One tile of an eight-pointed star (two overlapping squares), in gold.
const PATTERN = `url("data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="56" height="56" viewBox="0 0 56 56"><g fill="none" stroke="#C9A84C" stroke-width="1"><rect x="16" y="16" width="24" height="24"/><rect x="16" y="16" width="24" height="24" transform="rotate(45 28 28)"/><circle cx="28" cy="28" r="4"/></g></svg>'
)}")`;

export const NightSky: React.FC<{ className?: string; children: React.ReactNode }> = ({ className = '', children }) => (
  <div className={`relative overflow-hidden bg-gradient-to-b from-ramadan-navy-deep via-ramadan-navy to-[#1d2f55] text-white ${className}`}>
    <div aria-hidden="true" className="absolute inset-0 opacity-[0.07]" style={{ backgroundImage: PATTERN, backgroundSize: '56px 56px' }} />
    <Stars />
    <div className="relative w-full">{children}</div>
  </div>
);

const STAR_POINTS: [number, number, number][] = [
  [8, 22, 1.2], [18, 60, 0.8], [27, 14, 1], [36, 48, 0.7], [62, 18, 0.9], [71, 55, 1.1], [83, 28, 0.8], [92, 64, 1], [48, 8, 0.7], [56, 70, 0.6]
];

const Stars: React.FC = () => (
  <svg aria-hidden="true" className="absolute inset-0 w-full h-full" preserveAspectRatio="xMidYMid slice" viewBox="0 0 100 80">
    {STAR_POINTS.map(([x, y, r], i) => (
      <circle key={i} cx={x} cy={y} r={r * 0.35} fill="#F7F0DC" opacity={0.35 + (i % 3) * 0.15} />
    ))}
  </svg>
);

export const Crescent: React.FC<{ className?: string }> = ({ className = '' }) => (
  <svg aria-hidden="true" viewBox="0 0 40 40" className={className}>
    <path d="M26 4a16 16 0 1 0 10 28.6A13 13 0 1 1 26 4z" fill="#C9A84C" />
    <path d="M31 9l1 2.4 2.5.2-1.9 1.6.6 2.5-2.2-1.4-2.2 1.4.6-2.5-1.9-1.6 2.5-.2z" fill="#F7F0DC" />
  </svg>
);

/** A hanging fanous. `drop` is the length of its chain in px. */
export const Lantern: React.FC<{ className?: string; drop?: number }> = ({ className = '', drop = 28 }) => (
  <svg aria-hidden="true" viewBox={`0 0 24 ${drop + 46}`} className={className} style={{ height: drop + 46 }}>
    <line x1="12" y1="0" x2="12" y2={drop} stroke="#C9A84C" strokeWidth="1" opacity="0.7" />
    <g transform={`translate(0 ${drop})`}>
      <circle cx="12" cy="24" r="12" fill="#C9A84C" opacity="0.18" />
      <path d="M8 4h8l2 4H6z" fill="#C9A84C" />
      <path d="M6 8h12l-1.5 22h-9z" fill="#C9A84C" opacity="0.25" stroke="#C9A84C" strokeWidth="1" />
      <path d="M12 12c-2.5 3-2.5 9 0 13 2.5-4 2.5-10 0-13z" fill="#F7F0DC" opacity="0.9" />
      <path d="M7.5 30h9l-1.5 4h-6z" fill="#C9A84C" />
      <circle cx="12" cy="2" r="1.5" fill="none" stroke="#C9A84C" strokeWidth="1" />
    </g>
  </svg>
);
