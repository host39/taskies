import { AccountsSettings } from "@web/components/Accounts/AccountsSettings";
import { AssistantSettings } from "@web/components/Assistant/AssistantSettings";
import { BackupSettings } from "@web/components/Backup/BackupSettings";
import { AboutSettings } from "@web/components/Settings/AboutSettings";
import { AiAppsSettings } from "@web/components/Settings/AiAppsSettings";
import { DefaultsSettings } from "@web/components/Settings/DefaultsSettings";
import { LookSettings } from "@web/components/Settings/LookSettings";
import { RemindersSettings } from "@web/components/Settings/RemindersSettings";
import { TimeSettings } from "@web/components/Settings/TimeSettings";
import type { ComponentType } from "react";
import type { IconType } from "react-icons";
import {
  LuBell,
  LuBot,
  LuCloud,
  LuDatabaseBackup,
  LuInfo,
  LuPalette,
  LuSlidersHorizontal,
  LuSparkles,
  LuTimer,
} from "react-icons/lu";

export type SectionId =
  | "accounts"
  | "look"
  | "reminders"
  | "defaults"
  | "time"
  | "assistant"
  | "ai-apps"
  | "backup"
  | "about";

type Section = {
  /** The row's and the header's words, in sentence case. */
  title: string;
  /** The browser tab label, in title case. */
  page: string;
  Icon: IconType;
  Content: ComponentType;
};

/** Every settings page, by its address (`/settings/<id>`). */
export const SECTIONS: Record<SectionId, Section> = {
  accounts: {
    title: "Accounts and sync",
    page: "Accounts and Sync",
    Icon: LuCloud,
    Content: AccountsSettings,
  },
  look: { title: "Look and feel", page: "Look and Feel", Icon: LuPalette, Content: LookSettings },
  reminders: { title: "Reminders", page: "Reminders", Icon: LuBell, Content: RemindersSettings },
  defaults: {
    title: "Task defaults",
    page: "Task Defaults",
    Icon: LuSlidersHorizontal,
    Content: DefaultsSettings,
  },
  time: { title: "Time tracking", page: "Time Tracking", Icon: LuTimer, Content: TimeSettings },
  assistant: {
    title: "AI helper",
    page: "AI Helper",
    Icon: LuSparkles,
    Content: AssistantSettings,
  },
  "ai-apps": { title: "AI apps", page: "AI Apps", Icon: LuBot, Content: AiAppsSettings },
  backup: {
    title: "Backup and restore",
    page: "Backup and Restore",
    Icon: LuDatabaseBackup,
    Content: BackupSettings,
  },
  about: { title: "About", page: "About", Icon: LuInfo, Content: AboutSettings },
};

/** The index's cards: related rows share one card. */
export const GROUPS: SectionId[][] = [
  ["accounts"],
  ["look", "reminders"],
  ["defaults", "time"],
  ["assistant", "ai-apps"],
  ["backup"],
  ["about"],
];

export function isSection(value: string | undefined): value is SectionId {
  return value !== undefined && Object.hasOwn(SECTIONS, value);
}
