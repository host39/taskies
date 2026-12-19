import { AccountsSettings } from "@web/components/Accounts/AccountsSettings";
import { AssistantSettings } from "@web/components/Assistant/AssistantSettings";
import { BackupSettings } from "@web/components/Backup/BackupSettings";
import { AboutSettings } from "@web/components/Settings/AboutSettings";
import { DefaultsSettings } from "@web/components/Settings/DefaultsSettings";
import { DeviceConfigSettings } from "@web/components/Settings/DeviceConfigSettings";
import { GeneralSettings } from "@web/components/Settings/GeneralSettings";
import type { ComponentType } from "react";
import type { IconType } from "react-icons";
import {
  LuCloud,
  LuDatabaseBackup,
  LuFileCog,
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
  | "backup"
  | "about"
  | "device-config";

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
  "device-config": {
    title: "Device Configuration",
    Icon: LuFileCog,
    Content: DeviceConfigSettings,
  },
  backup: { title: "Backup and Restore", Icon: LuDatabaseBackup, Content: BackupSettings },
  about: { title: "About", Icon: LuInfo, Content: AboutSettings },
};

/** The index's cards: related rows share one card. */
export const GROUPS: SectionId[][] = [
  ["general"],
  ["accounts", "backup"],
  ["defaults"],
  ["assistant"],
  ["device-config", "about"],
];

export function isSection(value: string | undefined): value is SectionId {
  return value !== undefined && Object.hasOwn(SECTIONS, value);
}
