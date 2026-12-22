import { CenteredPage } from "@web/components/Layout/CenteredPage";
import { StatusNotice } from "@web/components/Status/StatusNotice";
import path from "@web/routes/path";
import type { FC } from "react";

type ErrorViewProps = {
  onRetry: () => void;
};

export const ErrorView: FC<ErrorViewProps> = ({ onRetry }) => {
  return (
    <CenteredPage>
      <StatusNotice tone="error" title="This page couldn’t open" className="text-left">
        Try opening the page again or return to your tasks.
      </StatusNotice>

      <div className="mt-6 flex flex-col gap-3 sm:flex-row sm:justify-center">
        <button type="button" className="primary-button" onClick={onRetry}>
          Try Again
        </button>
        {/* A full load: moving to another page alone would keep this view open. */}
        <button
          type="button"
          className="secondary-button"
          onClick={() => window.location.assign(path.home)}
        >
          Go Home
        </button>
      </div>
    </CenteredPage>
  );
};
