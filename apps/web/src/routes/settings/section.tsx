import { useHelperLoading, useHelperReady } from "@web/assistant/hooks";
import { ErrorBoundary } from "@web/components/Error/ErrorBoundary";
import { PageTitle } from "@web/components/Layout/PageTitle";
import { SettingsNav } from "@web/components/Settings/SettingsNav";
import { isSection, SECTIONS, type SectionId } from "@web/components/Settings/sections";
import { usePhone } from "@web/components/Shell/usePhone";
import { StatusNotice } from "@web/components/Status/StatusNotice";
import { ViewHeader } from "@web/components/View/ViewHeader";
import path, { settingsPath } from "@web/routes/path";
import { LuArrowLeft } from "react-icons/lu";
import { Link, Navigate, useLocation, useNavigate, useParams } from "react-router-dom";

/** One settings section by its address. */
export default function SettingsSectionPage() {
  const { section } = useParams();
  const helper = useHelperReady();
  const loading = useHelperLoading();
  if (!isSection(section) || (section === "assistant" && !helper && !loading)) {
    return <Navigate to={path.settings} replace />;
  }
  return <SettingsSection id={section} />;
}

/** A section beside the list of sections; on a phone alone, with a way back. */
export function SettingsSection({ id }: { id: SectionId }) {
  const phone = usePhone();
  const loading = useHelperLoading();
  const { search } = useLocation();
  const { title, Content } = SECTIONS[id];
  const body =
    id === "assistant" && loading ? (
      <StatusNotice tone="loading" title="Checking for the AI Helper…" />
    ) : (
      <ErrorBoundary part="settings" key={id + search}>
        <Content />
      </ErrorBoundary>
    );
  // A page inside the section (an account, adding one) has its own way back.
  const params = new URLSearchParams(search);
  const account = params.get("account");
  const back =
    id === "accounts" && account && params.get("manage") === "1"
      ? `${settingsPath(id)}?${new URLSearchParams({ account })}`
      : search
        ? settingsPath(id)
        : path.settings;

  return (
    <>
      <PageTitle page={title} />
      {!phone && <ViewHeader title="Settings" />}
      <div className={phone ? "contents" : "settings-panes"}>
        {!phone && <SettingsNav current={id} />}
        <div className={phone ? "contents" : "min-w-0 max-w-160"}>
          {phone ? (
            <header className="mb-4 flex items-center gap-2 pt-3">
              <BackLink to={back} />
              <h1 className="truncate text-2xl font-bold tracking-tight">{title}</h1>
            </header>
          ) : search ? (
            <div className="mb-2">
              <BackLink to={back} />
            </div>
          ) : null}
          {body}
        </div>
      </div>
    </>
  );
}

/** Back one step, like the Android back button; opened directly, up to the page or the list. */
function BackLink({ to }: { to: string }) {
  const navigate = useNavigate();
  return (
    <Link
      to={to}
      onClick={(event) => {
        if ((window.history.state?.idx ?? 0) === 0) return;
        event.preventDefault();
        navigate(-1);
      }}
      aria-label="Back"
      className="icon-button -ml-2"
    >
      <LuArrowLeft aria-hidden size={20} />
    </Link>
  );
}
