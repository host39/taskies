import type { Account } from "@taskies/wasm";
import type { KeyNotice } from "@taskies/wasm/crypto";
import { KeyCheck, KeyCode } from "@web/components/Sharing/KeyCheck";
import { useUi } from "@web/components/Shell/ui";
import type { Groups, PersonKey } from "@web/sync/groups";
import { useSync } from "@web/sync/hooks";
import type { ListInvitation, Sharing } from "@web/sync/shares";
import { readState } from "@web/sync/taskies";
import { useEffect, useState } from "react";

const REASONS = {
  not_confirmed:
    "Their earlier key did not confirm this one. Someone else could be using this account.",
  end_to_end: "They turned on end-to-end encryption. Their earlier key confirmed this one.",
  server_can_open:
    "They turned off end-to-end encryption. Their server can now read what you share with them.",
};

export function KeyNotices({
  account,
  notices,
  invitations,
  client,
}: {
  account: Account;
  notices: KeyNotice[];
  invitations: ListInvitation[];
  client: Sharing;
}) {
  const shares = Object.entries(readState(account.state).shares ?? {});
  return (
    <ul className="space-y-2 py-1" aria-label={`Sharing Changes for ${account.name}`}>
      {notices.map((notice) => {
        const name =
          invitations.find((item) => item.owner === notice.account)?.ownerName ??
          shares.find(([, share]) => share.owner === notice.account)?.[1].ownerName;
        const list = shares.find(([, share]) => share.people?.includes(notice.account))?.[0];
        return (
          <Change
            key={`${notice.account}-${notice.code}-${notice.change}`}
            account={account.id}
            notice={notice}
            owner={name}
            list={list}
            client={client}
          />
        );
      })}
    </ul>
  );
}

function Change({
  account,
  notice,
  owner,
  list,
  client,
}: {
  account: string;
  notice: KeyNotice;
  owner?: string;
  list?: string;
  client: Sharing;
}) {
  const sync = useSync();
  const { run } = useUi();
  const [member, setMember] = useState<string>();
  const [person, setPerson] = useState<PersonKey>();
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (owner || !list) return;
    let live = true;
    client.members(list).then(
      (members) => live && setMember(members.find((item) => item.id === notice.account)?.name),
      () => undefined
    );
    return () => {
      live = false;
    };
  }, [client, list, owner, notice.account]);

  const name = owner ?? member ?? notice.account;
  const act = (action: (groups: Groups) => Promise<void>) =>
    run(async () => {
      if (!sync) return;
      setBusy(true);
      try {
        await action(await sync.groups(account));
        await sync.runAccount(account, true);
      } finally {
        setBusy(false);
      }
    });

  const compare = (groups: Groups) =>
    groups.person(notice.account).then((current) => {
      if (!current || current.code !== notice.code) {
        void sync?.runAccount(account, true);
        throw new Error("The code is no longer current. Check the latest sharing notice.");
      }
      setPerson(current);
    });

  return (
    <li className="space-y-2 rounded-lg border border-line p-2.5 text-sm wrap-anywhere">
      <strong className="font-semibold">{name}</strong>
      <p>{REASONS[notice.change]}</p>
      {notice.held && <p>Sharing is paused until you compare codes.</p>}
      {person ? (
        <KeyCheck
          person={person}
          name={name}
          busy={busy}
          confirm="Mark as Compared"
          onAccept={() => act((groups) => groups.accept(person, true))}
          onCancel={() => setPerson(undefined)}
        />
      ) : (
        <>
          <KeyCode code={notice.code} />
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className="solid-button h-8 px-3 pointer-coarse:h-11"
              disabled={busy}
              onClick={() => act(compare)}
            >
              Compare Code
            </button>
            {!notice.held && (
              <button
                type="button"
                className="outline-button h-8 px-3 pointer-coarse:h-11"
                disabled={busy}
                onClick={() => act((groups) => groups.dismissNotice(notice))}
              >
                Dismiss
              </button>
            )}
          </div>
        </>
      )}
    </li>
  );
}
