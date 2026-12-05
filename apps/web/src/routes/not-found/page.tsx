import notFoundIllustration from "@web/assets/images/404.svg";
import { CenteredPage } from "@web/components/Layout/CenteredPage";
import { PageTitle } from "@web/components/Layout/PageTitle";
import path from "@web/routes/path";
import type { FC } from "react";
import { useNavigate } from "react-router-dom";

const NotFoundPage: FC = () => {
  const navigate = useNavigate();

  return (
    <CenteredPage>
      <PageTitle page="Page Not Found" />
      <img
        src={notFoundIllustration}
        alt="Illustration of a page not found error"
        className="illustration mx-auto mb-6 h-56 w-auto md:h-96"
      />
      <p className="text-sm font-medium uppercase tracking-[0.2em] text-faint">404</p>
      <h1 className="mt-2 text-2xl font-semibold tracking-tight text-fg sm:text-3xl">
        Page not found
      </h1>
      <p className="mt-3 text-base text-muted">
        The page you are looking for does not exist or may have been moved.
      </p>
      <div className="mt-6 flex justify-center">
        <button type="button" className="primary-button" onClick={() => navigate(path.home)}>
          Back to home
        </button>
      </div>
    </CenteredPage>
  );
};

export default NotFoundPage;
