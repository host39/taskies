import { CenteredPage } from "@web/components/Layout/CenteredPage";
import { StatusNotice } from "@web/components/Status/StatusNotice";
import path from "@web/routes/path";
import type { FC } from "react";
import { useNavigate } from "react-router-dom";

type ErrorViewProps = {
  onRetry: () => void;
};

export const ErrorView: FC<ErrorViewProps> = ({ onRetry }) => {
  const navigate = useNavigate();

  return (
    <CenteredPage>
      <StatusNotice tone="error" title="This page couldn’t open" className="text-left">
        Try opening the page again or return to your tasks.
      </StatusNotice>

      <div className="mt-6 flex flex-col gap-3 sm:flex-row sm:justify-center">
        <button type="button" className="primary-button" onClick={onRetry}>
          Try again
        </button>
        <button type="button" className="secondary-button" onClick={() => navigate(path.home)}>
          Go home
        </button>
      </div>
    </CenteredPage>
  );
};
