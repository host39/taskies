import { Dialog } from "@web/components/Dialog/Dialog";
import { useSyncState } from "@web/sync/hooks";
import { isJoined, personLabel, projectRole, projectShare } from "@web/sync/shares";
import { colorHex } from "@web/views/colors";
import { projectRows } from "@web/views/projects";
import { useWorkspaceState } from "@web/workspace/hooks";
import { LuCheck, LuHash, LuInbox, LuLayoutList } from "react-icons/lu";

type ProjectDialogProps = {
  open: boolean;
  projectId: string;
  sectionId?: string;
  /** A project, or a section in it. */
  onPick: (projectId: string, sectionId?: string) => void;
  onClose: () => void;
};

/** The list a task goes in: the Inbox, then the project tree, each with its sections. */
export function ProjectDialog({ open, onClose, ...props }: ProjectDialogProps) {
  return (
    <Dialog
      open={open}
      onClose={onClose}
      label="Project"
      className="md:w-[min(24rem,calc(100vw-2rem))]"
    >
      <Choices {...props} />
    </Dialog>
  );
}

function Choices({ projectId, sectionId, onPick }: Omit<ProjectDialogProps, "open" | "onClose">) {
  const { projects: all, sections } = useWorkspaceState();
  const { accounts } = useSyncState();
  const projects = all.filter((project) => projectRole(accounts, project) !== "viewer");
  const rows = [
    ...projects.filter((project) => project.inbox).map((project) => ({ project, depth: 0 })),
    ...projectRows(projects),
  ];
  const indent = (depth: number) => ({ paddingLeft: `${1.25 + depth * 1.25}rem` });

  return (
    <div className="flex max-h-[80dvh] flex-col pt-4 pb-3">
      <h2 className="px-5 pb-2 text-lg font-semibold text-fg">Project</h2>
      <ul className="overflow-y-auto border-t border-line py-1">
        {rows.map(({ project, depth }) => {
          const own = sections
            .filter((section) => section.projectId === project.id)
            .sort((a, b) => a.order - b.order);
          const chosen = project.id === projectId && !sectionId;
          const Icon = project.inbox ? LuInbox : LuHash;
          const share = projectShare(accounts, project);
          const owner = isJoined(share?.role)
            ? personLabel(share?.ownerName, share?.ownerUsername)
            : undefined;
          return (
            <li key={project.id}>
              <button
                type="button"
                className="sheet-choice"
                style={indent(depth)}
                aria-pressed={chosen}
                data-autofocus={chosen || undefined}
                onClick={() => onPick(project.id)}
              >
                <Icon aria-hidden size={18} style={{ color: colorHex(project.color) }} />
                <span className="flex-1 truncate">
                  {project.name}
                  {owner && <span className="ml-1.5 text-xs text-muted">· {owner}</span>}
                </span>
                {chosen && <LuCheck aria-hidden size={18} />}
              </button>
              {own.length > 0 && (
                <ul aria-label={`Sections of ${project.name}`}>
                  {own.map((section) => {
                    const picked = section.id === sectionId;
                    return (
                      <li key={section.id}>
                        <button
                          type="button"
                          className="sheet-choice"
                          style={indent(depth + 1)}
                          aria-pressed={picked}
                          data-autofocus={picked || undefined}
                          onClick={() => onPick(project.id, section.id)}
                        >
                          <LuLayoutList aria-hidden size={18} className="text-muted" />
                          <span className="flex-1 truncate">{section.name}</span>
                          {picked && <LuCheck aria-hidden size={18} />}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
