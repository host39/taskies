import "@web/assets/styles/main.css";
import { type Notices, Shell } from "@web/components/Shell/Shell";
import { StatusNotice } from "@web/components/Status/StatusNotice";
import AssistantPage from "@web/routes/assistant/page";
import CallbackPage from "@web/routes/auth/callback";
import CopilotCaptchaPage from "@web/routes/auth/captcha";
import EmailLinkPage from "@web/routes/auth/email";
import EnrollPage from "@web/routes/auth/enroll";
import RecoverPage from "@web/routes/auth/recover";
import SignupPage from "@web/routes/auth/signup";
import { AllTasksPage, CompletedPage, NoDatePage } from "@web/routes/builtin/page";
import FilterPage from "@web/routes/filter/page";
import FiltersPage from "@web/routes/filters/page";
import InboxPage from "@web/routes/inbox/page";
import LabelPage from "@web/routes/label/page";
import NotFoundPage from "@web/routes/not-found/page";
import path from "@web/routes/path";
import ProjectPage from "@web/routes/project/page";
import SearchPage from "@web/routes/search/page";
import TimePage from "@web/routes/time/page";
import TodayPage from "@web/routes/today/page";
import UpcomingPage from "@web/routes/upcoming/page";
import { lazy, Suspense } from "react";
import { Navigate, Route, Routes } from "react-router-dom";

const SettingsPage = lazy(() => import("@web/routes/settings/page"));
const SettingsSectionPage = lazy(() => import("@web/routes/settings/section"));

export function AppRouter({ notices }: { notices: Notices }) {
  return (
    <Routes>
      <Route path={path.home} element={<Navigate to={path.today} replace />} />
      <Route element={<Shell notices={notices} />}>
        <Route path={path.inbox} element={<InboxPage />} />
        <Route path={path.today} element={<TodayPage />} />
        <Route path={path.upcoming} element={<UpcomingPage />} />
        <Route path={path.project} element={<ProjectPage />} />
        <Route path={path.label} element={<LabelPage />} />
        <Route path={path.filters} element={<FiltersPage />} />
        <Route path={path.filter} element={<FilterPage />} />
        <Route path={path.search} element={<SearchPage />} />
        <Route path={path.completed} element={<CompletedPage />} />
        <Route path={path.all} element={<AllTasksPage />} />
        <Route path={path.noDate} element={<NoDatePage />} />
        <Route path={path.time} element={<TimePage />} />
        <Route
          path={path.settings}
          element={
            <Suspense fallback={<StatusNotice tone="loading" title="Loading Settings…" />}>
              <SettingsPage />
            </Suspense>
          }
        />
        <Route
          path={path.settingsSection}
          element={
            <Suspense fallback={<StatusNotice tone="loading" title="Loading Settings…" />}>
              <SettingsSectionPage />
            </Suspense>
          }
        />
        <Route path={path.assistant} element={<AssistantPage />} />
      </Route>
      <Route path={path.authCallback} element={<CallbackPage />} />
      <Route path={path.authCaptcha} element={<CopilotCaptchaPage />} />
      <Route path={path.authEmail} element={<EmailLinkPage />} />
      <Route path={path.authEnroll} element={<EnrollPage />} />
      <Route path={path.authRecover} element={<RecoverPage />} />
      <Route path={path.authSignup} element={<SignupPage />} />
      <Route path={path.notFound} element={<NotFoundPage />} />
    </Routes>
  );
}
