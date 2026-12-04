import { ExportBackup } from "@web/components/Backup/ExportBackup";
import { ImportBackup } from "@web/components/Backup/ImportBackup";

/** The "Backup and Restore" part of the settings page. */
export function BackupSettings() {
  return (
    <section className="space-y-10" aria-label="Backup and restore">
      <ExportBackup />
      <ImportBackup />
    </section>
  );
}
