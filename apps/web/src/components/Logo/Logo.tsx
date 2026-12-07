// The Taskies "t." mark on its tile (docs/brand/README.md). It takes the accent colour the user
// picked, so the logo in the app always matches the rest of the page; the app icons stay red.

type Props = {
  /** Width and height in pixels. */
  size?: number;
  className?: string;
};

// `node scripts/brand/build.mjs` draws the same geometry for the app icons.
const T = "M426.7 279.7V611C426.7 699.2 475.7 738.4 554.1 738.4M318.9 426.7H593.3";

export function Logo({ size = 24, className }: Props) {
  return (
    <svg aria-hidden viewBox="0 0 1024 1024" width={size} height={size} className={className}>
      <rect width="1024" height="1024" rx="248" fill="var(--accent)" />
      <g
        fill="none"
        stroke="var(--accent-fg)"
        strokeWidth="102"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d={T} />
      </g>
      <circle cx="699.2" cy="732.5" r="58.8" fill="var(--accent-fg)" />
    </svg>
  );
}
