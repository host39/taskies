import { ExportBackup } from "@web/components/Backup/ExportBackup";
import { ImportBackup } from "@web/components/Backup/ImportBackup";
import { Prefs } from "@web/components/Settings/Pref";

/** The "Backup and Restore" part of the settings page. */
export function BackupSettings() {
  return (
    <Prefs>
      <ExportBackup />
      <ImportBackup />
    </Prefs>
  );
}
