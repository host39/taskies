import type { Project } from "@taskies/wasm";
import { ProjectDefaultsDialog } from "@web/components/Defaults/ProjectDefaultsDialog";
import { ConfirmDialog } from "@web/components/Dialog/ConfirmDialog";
import { Menu, type MenuItem } from "@web/components/Menu/Menu";
import { ColorDialog } from "@web/components/Pickers/ColorDialog";
import { ShareDialog } from "@web/components/Sharing/ShareDialog";
import { useUi } from "@web/components/Shell/ui";
import { AccountDialog } from "@web/components/Sidebar/AccountDialog";
import { MoveDialog } from "@web/components/Sidebar/MoveDialog";
import path, { projectPath, settingsPath } from "@web/routes/path";
import { useSyncState } from "@web/sync/hooks";
import { isJoined, roleOf } from "@web/sync/shares";
import { useWorkspace, useWorkspaceState } from "@web/workspace/hooks";
import { useState } from "react";
import {
  LuCloud,
  LuFolderInput,
  LuFolderPlus,
  LuLink,
  LuPalette,
  LuPencil,
  LuSlidersHorizontal,
  LuTrash2,
  LuUsers,
} from "react-icons/lu";
import { useMatch, useNavigate } from "react-router-dom";

type ProjectMenuProps = {
  project: Project;
  className?: string;
  /** Renames the project in place (the sidebar's row). */
  onRename?: () => void;
  /** Adds a sub-project in place (the sidebar's row). */
  onAddSubproject?: () => void;
};

type Dialog = "delete" | "color" | "move" | "account" | "defaults" | "share" | null;

/** A project's "..." menu and the dialogs it opens, in the sidebar and on the project's page. */
export function ProjectMenu({ project, className, onRename, onAddSubproject }: ProjectMenuProps) {
  const workspace = useWorkspace();
  const { projects } = useWorkspaceState();
  const { run } = useUi();
  const navigate = useNavigate();
  const { accounts } = useSyncState();
  const here = useMatch(projectPath(project.id)) !== null;
  const [dialog, setDialog] = useState<Dialog>(null);
  const account = accounts.find((item) => item.id === project.account);
  // The phone's own task lists stay where their app keeps them.
  const nativeList = account?.kind === "davx";
  const joined = isJoined(roleOf(accounts, project));
  const parents = projects.some((item) => item.parentId === project.id);
  const close = () => setDialog(null);

  const remove = async () => {
    close();
    if (here) navigate(path.inbox);
    await run(() => workspace.deleteProject(project.id));
  };

  const people = account?.kind === "taskies" && {
    label: joined ? "People" : "Share",
    icon: LuUsers,
    onSelect: () => setDialog("share"),
  };
  // The list itself is its owner's to change.
  const own: (MenuItem | false | undefined)[] = [
    people,
    onRename && { label: "Rename", icon: LuPencil, onSelect: onRename },
    onAddSubproject &&
      !nativeList && { label: "Add Sub-Project", icon: LuFolderPlus, onSelect: onAddSubproject },
    { label: "Colour", icon: LuPalette, onSelect: () => setDialog("color") },
    !nativeList && { label: "Move To", icon: LuFolderInput, onSelect: () => setDialog("move") },
    accounts.length > 0 &&
      !project.parentId &&
      !nativeList && {
        label: "Move to Account",
        icon: LuCloud,
        onSelect: () => setDialog("account"),
      },
    { label: "Defaults", icon: LuSlidersHorizontal, onSelect: () => setDialog("defaults") },
    account?.kind === "taskies" && {
      label: "Connected Apps",
      icon: LuLink,
      onSelect: () => navigate(settingsPath("apps")),
    },
    !nativeList && {
      label: "Delete",
      icon: LuTrash2,
      danger: true,
      onSelect: () => setDialog("delete"),
    },
  ];

  return (
    <>
      <Menu
        label={`Options for ${project.name}`}
        className={className}
        items={(joined ? [people] : own).filter((item): item is MenuItem => Boolean(item))}
      />
      <ColorDialog
        open={dialog === "color"}
        title={`Colour for ${project.name}`}
        value={project.color}
        onPick={(color) => run(() => workspace.updateProject(project.id, { color }))}
        onClose={close}
      />
      <MoveDialog open={dialog === "move"} project={project} onClose={close} />
      <AccountDialog open={dialog === "account"} project={project} onClose={close} />
      {account && (
        <ShareDialog
          open={dialog === "share"}
          account={account}
          project={project}
          onClose={close}
          onLeft={() => {
            close();
            if (here) navigate(path.inbox);
          }}
        />
      )}
      <ProjectDefaultsDialog open={dialog === "defaults"} project={project} onClose={close} />
      <ConfirmDialog
        open={dialog === "delete"}
        title="Delete project?"
        confirm="Delete"
        onConfirm={remove}
        onCancel={close}
      >
        <p>
          <strong className="text-fg">{project.name}</strong>
          {parents
            ? ", its sub-projects, and all of their tasks will be deleted."
            : " and all of its tasks will be deleted."}
        </p>
      </ConfirmDialog>
    </>
  );
}
