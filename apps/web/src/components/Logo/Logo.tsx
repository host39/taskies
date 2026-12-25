// The Taskies mark on its tile (docs/brand/README.md): three hexagon pieces, the top one lifted and
// ticked. It takes the accent colour the user picked, so the logo in the app always matches the rest
// of the page; the app icons stay rose.

type Props = {
  /** Width and height in pixels. */
  size?: number;
  className?: string;
};

// The same outlines as `MARK` in `scripts/brand/build.mjs`. The gaps and the tick are holes.
const MARK: [number, string][] = [
  [
    1.0,
    "M653.5 177.1L370.5 177.1L233.3 334.0L370.5 490.9L653.5 490.9L790.7 334.0ZM406.0 359.1L401.8 355.3L400.1 353.0L397.2 348.1L395.3 342.8L394.8 340.0L394.6 334.3L394.9 331.4L395.5 328.7L397.5 323.3L400.5 318.5L404.3 314.3L406.6 312.5L408.9 311.0L414.1 308.6L419.6 307.3L425.3 307.1L430.9 308.0L436.3 310.0L441.1 312.9L487.1 347.9L587.3 264.8L592.0 261.6L594.6 260.4L600.0 258.7L605.7 258.2L611.3 258.7L616.8 260.3L621.8 263.0L626.2 266.5L629.8 270.9L632.5 275.9L633.5 278.6L634.6 284.2L634.8 287.0L634.3 292.7L633.6 295.4L631.4 300.7L630.0 303.1L626.4 307.6L506.4 407.2L501.8 410.4L496.7 412.5L494.0 413.3L488.5 413.9L483.0 413.5L477.6 412.0L472.6 409.6Z",
  ],
  [0.88, "M668.0 528.3L794.0 384.2L794.0 360.6L668.0 504.7Z"],
  [
    0.76,
    "M648.0 544.9L648.0 510.9L376.0 510.9L376.0 544.9ZM665.3 561.7L661.8 564.1L658.0 564.9L366.0 564.9L363.6 564.6L360.4 563.2L358.5 561.5L283.0 475.2L233.3 532.0L370.5 688.9L653.5 688.9L790.7 532.0L741.0 475.2ZM665.3 759.7L661.8 762.1L658.0 762.9L366.0 762.9L363.6 762.6L360.4 761.2L358.5 759.5L241.9 626.2L233.3 636.0L370.5 792.9L653.5 792.9L790.7 636.0L782.1 626.2Z",
  ],
  [
    0.67,
    "M794.0 582.2L794.0 558.6L668.0 702.7L668.0 726.3ZM794.0 686.2L794.0 662.6L668.0 806.7L668.0 830.3Z",
  ],
  [0.66, "M230.0 384.2L356.0 528.3L356.0 504.7L230.0 360.6Z"],
  [
    0.58,
    "M648.0 742.9L648.0 708.9L376.0 708.9L376.0 742.9ZM648.0 846.9L648.0 812.9L376.0 812.9L376.0 846.9Z",
  ],
  [
    0.5,
    "M356.0 726.3L356.0 702.7L230.0 558.6L230.0 582.2ZM356.0 830.3L356.0 806.7L230.0 662.6L230.0 686.2Z",
  ],
];

export function Logo({ size = 24, className }: Props) {
  return (
    <svg aria-hidden viewBox="0 0 1024 1024" width={size} height={size} className={className}>
      <rect width="1024" height="1024" rx="248" fill="var(--accent)" />
      {MARK.map(([opacity, d]) => (
        <path
          key={opacity}
          d={d}
          fill="var(--accent-fg)"
          fillOpacity={opacity}
          fillRule="evenodd"
        />
      ))}
    </svg>
  );
}
