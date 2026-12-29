import { LinkedApps } from "@web/components/Accounts/LinkedApps";
import { PrefGroup, PrefItem, PrefRoute, Prefs } from "@web/components/Settings/Pref";
import { settingsPath } from "@web/routes/path";
import { useSync, useSyncState } from "@web/sync/hooks";

/** Settings, "Connected Apps": Habits and Milestones, linked through a Taskies account. */
export function AppsSettings() {
  const sync = useSync();
  const { accounts, status } = useSyncState();
  const own = accounts.filter((account) => account.kind === "taskies");
  if (own.length === 0) {
    return (
      <Prefs>
        <PrefGroup title="Habits and Milestones">
          <PrefItem title="Not Connected" summary="Linking needs a Taskies account." />
          <PrefRoute to={settingsPath("accounts")} title="Accounts and Sync" />
        </PrefGroup>
      </Prefs>
    );
  }
  return (
    <Prefs>
      {own.map((account) =>
        status[account.id]?.credentialsLocked ? (
          <PrefGroup key={account.id} title={account.name}>
            <PrefItem title="Device Credentials Locked" summary={status[account.id].message} />
          </PrefGroup>
        ) : (
          <LinkedApps
            key={account.id}
            account={account}
            title={own.length > 1 ? account.name : "Habits and Milestones"}
            signedIn={
              (sync?.hasSecret(account.id) ?? false) && status[account.id]?.status !== "signedOut"
            }
          />
        )
      )}
    </Prefs>
  );
}
