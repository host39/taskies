import { useHelperLoading, useHelperReady } from "@web/assistant/hooks";
import { PageTitle } from "@web/components/Layout/PageTitle";
import { isSection, SECTIONS } from "@web/components/Settings/sections";
import { StatusNotice } from "@web/components/Status/StatusNotice";
import path, { settingsPath } from "@web/routes/path";
import { LuArrowLeft } from "react-icons/lu";
import { Link, Navigate, useLocation, useNavigate, useParams } from "react-router-dom";

/** One settings section on its own page, with a way back to the list. */
export default function SettingsSectionPage() {
  const { section } = useParams();
  const { search } = useLocation();
  const navigate = useNavigate();
  const helper = useHelperReady();
  const loadingHelper = useHelperLoading();

  if (!isSection(section) || (section === "assistant" && !helper && !loadingHelper)) {
    return <Navigate to={path.settings} replace />;
  }
  const { title, Content } = SECTIONS[section];

  return (
    <div className="pb-16">
      <PageTitle page={title} />
      <header className="mb-6 flex items-center gap-2 pt-2 md:pt-8">
        {/* Back one step, like the Android back button; opened directly, up to the page or the list. */}
        <Link
          to={search ? settingsPath(section) : path.settings}
          onClick={(event) => {
            if ((window.history.state?.idx ?? 0) === 0) return;
            event.preventDefault();
            navigate(-1);
          }}
          aria-label="Back"
          className="-ml-2 inline-flex size-11 shrink-0 items-center justify-center rounded-full text-fg transition-colors hover:bg-hover"
        >
          <LuArrowLeft aria-hidden size={22} />
        </Link>
        <h1 className="truncate text-2xl font-bold tracking-tight text-fg">{title}</h1>
      </header>
      {section === "assistant" && loadingHelper ? (
        <StatusNotice tone="loading" title="Checking for the AI Helper…" />
      ) : (
        <Content />
      )}
    </div>
  );
}
