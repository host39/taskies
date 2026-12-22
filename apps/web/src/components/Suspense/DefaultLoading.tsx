import { CenteredPage } from "@web/components/Layout/CenteredPage";
import { LuCheck } from "react-icons/lu";

/** Widths of the drawn tasks. The styles time four of them (`task-loader-row` in main.css). */
const TASKS = ["w-36", "w-24", "w-32", "w-28"];

/** An endless list: the task in the middle is checked off and the next one takes its place. */
export function DefaultLoading() {
  return (
    <CenteredPage innerClassName="flex justify-center">
      <div role="status" className="task-loader">
        <div aria-hidden className="task-loader-list">
          {TASKS.map((width) => (
            <div key={width} className="task-loader-row">
              <span className="task-loader-check">
                <span className="task-loader-ring" />
                <span className="task-loader-tick">
                  <LuCheck strokeWidth={3.5} />
                </span>
              </span>
              <span className={`task-loader-title ${width}`}>
                <span className="task-loader-strike" />
              </span>
            </div>
          ))}
        </div>
        <p className="text-sm text-muted">Opening Taskies</p>
      </div>
    </CenteredPage>
  );
}
