import { CenteredPage } from "@web/components/Layout/CenteredPage";
import { LuCheck } from "react-icons/lu";

export function DefaultLoading() {
  return (
    <CenteredPage innerClassName="flex justify-center">
      <div
        role="status"
        aria-label="Loading Taskies"
        className="relative grid size-16 place-items-center text-accent-text sm:size-20"
      >
        <span
          aria-hidden
          className="absolute inset-0 rounded-full border-[3px] border-line border-t-accent border-r-accent motion-safe:animate-spin motion-safe:[animation-duration:1.4s]"
        />
        <LuCheck aria-hidden className="size-7 sm:size-8" strokeWidth={2} />
      </div>
    </CenteredPage>
  );
}
