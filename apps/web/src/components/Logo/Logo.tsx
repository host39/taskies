// The Taskies mark on its tile (docs/brand/README.md): a short list whose first item is done. It
// takes the accent colour the user picked, so the logo in the app always matches the rest of the
// page; the app icons stay rose.

type Props = {
  /** Width and height in pixels. */
  size?: number;
  className?: string;
};

// `node scripts/brand/build.mjs` draws the same geometry for the app icons (`mark`, scale 1.1).
const ROWS = [
  { bullet: [189.7, 229.3, 206.8, 61.6], line: [438.3, 275.5, 396, 114.4], opacity: 1 },
  { bullet: [246.9, 517.5, 92.4, 28.6], line: [403.1, 519.7, 431.2, 88], opacity: 0.6 },
  { bullet: [246.9, 704.5, 92.4, 28.6], line: [403.1, 706.7, 363, 88], opacity: 0.35 },
];

export function Logo({ size = 24, className }: Props) {
  return (
    <svg aria-hidden viewBox="0 0 1024 1024" width={size} height={size} className={className}>
      <rect width="1024" height="1024" rx="248" fill="var(--accent)" />
      {ROWS.map(({ bullet: [x, y, side, radius], line: [lx, ly, width, height], opacity }) => (
        <g key={y} fill="var(--accent-fg)" fillOpacity={opacity}>
          <rect x={x} y={y} width={side} height={side} rx={radius} />
          <rect x={lx} y={ly} width={width} height={height} rx={height / 2} />
        </g>
      ))}
      <path
        d="M248.8 334.8l31.7 31.7 58.1-63.4"
        fill="none"
        stroke="var(--accent)"
        strokeWidth="25.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
