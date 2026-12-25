import { CenteredPage } from "@web/components/Layout/CenteredPage";

/** The faces of one piece of the logo: an opacity and a path (`MARK` in scripts/brand/build.mjs). */
const FACES: [number, string][] = [
  [1, "M653.5 177.1H370.5L233.3 334L370.5 490.9H653.5L790.7 334Z"],
  [0.88, "M668 528.3L794 384.2V360.6L668 504.7Z"],
  [0.76, "M376 510.9H648V544.9H376Z"],
  [0.66, "M356 528.3L230 384.2V360.6L356 504.7Z"],
];

/** The outline of a piece. It hides the pieces below, and its stroke leaves the gap between them. */
const OUTLINE = "M653.5 177.1H370.5L230 337.7V384.2L370.5 544.9H653.5L794 384.2V337.7Z";

const VIEW_BOX = "200 151 624 420";

/** Three pieces show at a time; the styles time all four (`task-loader-piece` in main.css). */
const PIECES = ["first", "second", "third", "fourth"];

/** The logo, never finished: the top piece is ticked and lifts off, and the next one takes its place. */
export function DefaultLoading() {
  return (
    <CenteredPage innerClassName="flex justify-center">
      <div role="status" className="task-loader">
        <div aria-hidden className="task-loader-stack">
          {PIECES.map((piece) => (
            <div key={piece} className="task-loader-piece">
              <svg aria-hidden viewBox={VIEW_BOX} className="task-loader-outline">
                <path d={OUTLINE} />
              </svg>
              <svg aria-hidden viewBox={VIEW_BOX} className="task-loader-faces">
                {FACES.map(([opacity, d]) => (
                  <path key={opacity} d={d} fillOpacity={opacity} />
                ))}
              </svg>
              <svg aria-hidden viewBox={VIEW_BOX} className="task-loader-tick">
                <path d="M422 334.6L486.5 386.4L606.8 286.3" />
              </svg>
            </div>
          ))}
        </div>
        <p className="text-sm text-muted">Opening Taskies</p>
      </div>
    </CenteredPage>
  );
}
