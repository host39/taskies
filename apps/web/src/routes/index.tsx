import "@web/assets/styles/main.css";
import { type Notices, Shell } from "@web/components/Shell/Shell";
import AssistantPage from "@web/routes/assistant/page";
import CallbackPage from "@web/routes/auth/callback";
import EmailLinkPage from "@web/routes/auth/email";
import RecoverPage from "@web/routes/auth/recover";
import SignupPage from "@web/routes/auth/signup";
import { AllTasksPage, CompletedPage, NoDatePage } from "@web/routes/builtin/page";
import CalendarPage from "@web/routes/calendar/page";
import FilterPage from "@web/routes/filter/page";
import InboxPage from "@web/routes/inbox/page";
import LabelPage from "@web/routes/label/page";
import NotFoundPage from "@web/routes/not-found/page";
import path from "@web/routes/path";
import ProjectPage from "@web/routes/project/page";
import SearchPage from "@web/routes/search/page";
import SettingsPage from "@web/routes/settings/page";
import SettingsSectionPage from "@web/routes/settings/section";
import TimePage from "@web/routes/time/page";
import TodayPage from "@web/routes/today/page";
import UpcomingPage from "@web/routes/upcoming/page";
import { Navigate, Route, Routes } from "react-router-dom";

export function AppRouter({ notices }: { notices: Notices }) {
  return (
    <Routes>
      <Route path={path.home} element={<Navigate to={path.inbox} replace />} />
      <Route element={<Shell notices={notices} />}>
        <Route path={path.inbox} element={<InboxPage />} />
        <Route path={path.today} element={<TodayPage />} />
        <Route path={path.upcoming} element={<UpcomingPage />} />
        <Route path={path.calendar} element={<CalendarPage />} />
        <Route path={path.project} element={<ProjectPage />} />
        <Route path={path.label} element={<LabelPage />} />
        <Route path={path.filter} element={<FilterPage />} />
        <Route path={path.search} element={<SearchPage />} />
        <Route path={path.completed} element={<CompletedPage />} />
        <Route path={path.all} element={<AllTasksPage />} />
        <Route path={path.noDate} element={<NoDatePage />} />
        <Route path={path.time} element={<TimePage />} />
        <Route path={path.settings} element={<SettingsPage />} />
        <Route path={path.settingsSection} element={<SettingsSectionPage />} />
        <Route path={path.assistant} element={<AssistantPage />} />
      </Route>
      <Route path={path.authCallback} element={<CallbackPage />} />
      <Route path={path.authEmail} element={<EmailLinkPage />} />
      <Route path={path.authRecover} element={<RecoverPage />} />
      <Route path={path.authSignup} element={<SignupPage />} />
      <Route path={path.notFound} element={<NotFoundPage />} />
    </Routes>
  );
}
