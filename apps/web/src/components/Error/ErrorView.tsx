import genericErrorIllustration from "@web/assets/images/generic_error.svg";
import { CenteredPage } from "@web/components/Layout/CenteredPage";
import path from "@web/routes/path";
import type { FC, ReactNode } from "react";
import { useNavigate } from "react-router-dom";

type ErrorViewProps = {
  title?: string;
  description?: string;
  details?: ReactNode;
  onRetry?: () => void;
};

export const ErrorView: FC<ErrorViewProps> = ({
  title = "Something went wrong",
  description = "An unexpected error occurred. Please try again.",
  details,
  onRetry,
}) => {
  const navigate = useNavigate();

  return (
    <CenteredPage>
      <img
        src={genericErrorIllustration}
        alt="Illustration of an unexpected error"
        className="illustration mx-auto mb-6 h-56 w-auto md:h-96"
      />
      <p className="text-sm font-medium uppercase tracking-[0.2em] text-faint">Error</p>
      <h1 className="mt-2 text-2xl font-semibold tracking-tight text-fg sm:text-3xl">{title}</h1>
      <p className="mt-3 text-base text-muted">{description}</p>
      {details ? (
        <div className="mt-3 text-sm break-words text-muted" data-testid="error-details">
          {details}
        </div>
      ) : null}

      <div className="mt-6 flex flex-col gap-3 sm:flex-row sm:justify-center">
        {onRetry ? (
          <button type="button" className="primary-button" onClick={onRetry}>
            Try again
          </button>
        ) : null}
        <button type="button" className="secondary-button" onClick={() => navigate(path.home)}>
          Go home
        </button>
      </div>
    </CenteredPage>
  );
};
