import { AccountsSettings } from "@web/components/Accounts/AccountsSettings";
import { AssistantSettings } from "@web/components/Assistant/AssistantSettings";
import { BackupSettings } from "@web/components/Backup/BackupSettings";
import { AboutSettings } from "@web/components/Settings/AboutSettings";
import { AiAppsSettings } from "@web/components/Settings/AiAppsSettings";
import { DefaultsSettings } from "@web/components/Settings/DefaultsSettings";
import { GeneralSettings } from "@web/components/Settings/GeneralSettings";
import type { ComponentType } from "react";
import type { IconType } from "react-icons";
import {
  LuBot,
  LuCloud,
  LuDatabaseBackup,
  LuInfo,
  LuSettings2,
  LuSlidersHorizontal,
  LuSparkles,
} from "react-icons/lu";

export type SectionId =
  | "general"
  | "accounts"
  | "defaults"
  | "assistant"
  | "ai-apps"
  | "backup"
  | "about";

type Section = {
  /** The row's, the header's and the browser tab's words, in title case (`docs/design.md`). */
  title: string;
  Icon: IconType;
  Content: ComponentType;
};

/** Every settings page, by its address (`/settings/<id>`). */
export const SECTIONS: Record<SectionId, Section> = {
  general: { title: "General", Icon: LuSettings2, Content: GeneralSettings },
  accounts: { title: "Accounts and Sync", Icon: LuCloud, Content: AccountsSettings },
  defaults: { title: "Task Defaults", Icon: LuSlidersHorizontal, Content: DefaultsSettings },
  assistant: { title: "AI Helper", Icon: LuSparkles, Content: AssistantSettings },
  "ai-apps": { title: "AI Apps", Icon: LuBot, Content: AiAppsSettings },
  backup: { title: "Backup and Restore", Icon: LuDatabaseBackup, Content: BackupSettings },
  about: { title: "About", Icon: LuInfo, Content: AboutSettings },
};

/** The index's cards: related rows share one card. */
export const GROUPS: SectionId[][] = [
  ["general"],
  ["accounts", "backup"],
  ["defaults"],
  ["assistant", "ai-apps"],
  ["about"],
];

export function isSection(value: string | undefined): value is SectionId {
  return value !== undefined && Object.hasOwn(SECTIONS, value);
}
