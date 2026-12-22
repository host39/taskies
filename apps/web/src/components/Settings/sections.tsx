import { AccountsSettings } from "@web/components/Accounts/AccountsSettings";
import { AssistantSettings } from "@web/components/Assistant/AssistantSettings";
import { BackupSettings } from "@web/components/Backup/BackupSettings";
import { AboutSettings } from "@web/components/Settings/AboutSettings";
import { AppsSettings } from "@web/components/Settings/AppsSettings";
import { DefaultsSettings } from "@web/components/Settings/DefaultsSettings";
import { GeneralSettings } from "@web/components/Settings/GeneralSettings";
import { HomeSettings } from "@web/components/Settings/HomeSettings";
import type { ComponentType } from "react";
import type { IconType } from "react-icons";
import {
  LuCloud,
  LuDatabaseBackup,
  LuHouse,
  LuInfo,
  LuLink,
  LuSettings2,
  LuSlidersHorizontal,
  LuSparkles,
} from "react-icons/lu";

export type SectionId =
  "general" | "home" | "accounts" | "backup" | "defaults" | "apps" | "assistant" | "about";

type Section = {
  /** The row's, the header's and the browser tab's words, in title case (`docs/design.md`). */
  title: string;
  Icon: IconType;
  Content: ComponentType;
};

/** Every settings page in its order, by its address (`/settings/<id>`). */
export const SECTIONS: Record<SectionId, Section> = {
  general: { title: "General", Icon: LuSettings2, Content: GeneralSettings },
  home: { title: "Home", Icon: LuHouse, Content: HomeSettings },
  accounts: { title: "Accounts and Sync", Icon: LuCloud, Content: AccountsSettings },
  backup: { title: "Backup and Restore", Icon: LuDatabaseBackup, Content: BackupSettings },
  defaults: { title: "Task Defaults", Icon: LuSlidersHorizontal, Content: DefaultsSettings },
  apps: { title: "Connected Apps", Icon: LuLink, Content: AppsSettings },
  assistant: { title: "AI Helper", Icon: LuSparkles, Content: AssistantSettings },
  about: { title: "About", Icon: LuInfo, Content: AboutSettings },
};

export function isSection(value: string | undefined): value is SectionId {
  return value !== undefined && Object.hasOwn(SECTIONS, value);
}
