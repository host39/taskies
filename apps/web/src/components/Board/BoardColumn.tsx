import { useDroppable } from "@dnd-kit/core";
import { SortableContext, verticalListSortingStrategy } from "@dnd-kit/sortable";
import type { Column, Section, Task } from "@taskies/wasm";
import { BoardCard } from "@web/components/Board/BoardCard";
import { ConfirmDialog } from "@web/components/Dialog/ConfirmDialog";
import { ErrorBoundary } from "@web/components/Error/ErrorBoundary";
import { Menu, type MenuItem } from "@web/components/Menu/Menu";
import { AddTask } from "@web/components/QuickAdd/AddTask";
import { type Defaults, useUi } from "@web/components/Shell/ui";
import { useRole } from "@web/sync/hooks";
import { shiftSection } from "@web/views/board";
import { useWorkspace, useWorkspaceState } from "@web/workspace/hooks";
import { type FormEvent, useId, useState } from "react";
import {
  LuArrowLeft,
  LuArrowRight,
  LuChevronsLeftRight,
  LuChevronsRightLeft,
  LuPencil,
  LuTrash2,
} from "react-icons/lu";

type BoardColumnProps = {
  column: Column;
  tasks: Map<string, Task>;
  collapsed: boolean;
  mixed: boolean;
  /** Cards keep the manual order, so they can be reordered within the column. */
  sortable: boolean;
  /** What a task added at the bottom starts with. */
  defaults: Defaults;
  /** The section, when the column is one. */
  section?: Section;
  /** The project's sections, to move this one left or right. */
  sections: Section[];
  first: boolean;
  last: boolean;
  onCollapse: () => void;
  onShift: (id: string, column: string, step: -1 | 1) => void;
};

/** A board column: its header with count, collapse and section actions, cards, and Add task. */
export function BoardColumn({
  column,
  tasks,
  collapsed,
  mixed,
  sortable,
  defaults,
  section,
  sections,
  first,
  last,
  onCollapse,
  onShift,
}: BoardColumnProps) {
  const listId = useId();
  const headingId = useId();
  const droppable = useDroppable({
    id: `column:${column.key}`,
    data: { type: "column", key: column.key, label: column.title },
  });
  const items = column.ids.map((id) => `card:${column.key}:${id}`);
  const over = droppable.isOver ? "board-column-over" : "";

  const viewOnly = useRole(section?.projectId) === "viewer";

  if (collapsed) {
    return (
      <section
        ref={droppable.setNodeRef}
        aria-labelledby={headingId}
        data-column-key={column.key}
        className={`board-column-collapsed ${over}`}
      >
        <button
          type="button"
          className="icon-button"
          aria-expanded={false}
          aria-label={`Expand ${column.title}`}
          onClick={onCollapse}
        >
          <LuChevronsLeftRight aria-hidden size={15} />
        </button>
        <h2 id={headingId} className="board-column-vertical">
          {column.title}
          <span className="ml-2 font-normal text-muted">
            <span className="sr-only">, cards: </span>
            {column.count}
          </span>
        </h2>
      </section>
    );
  }

  return (
    <section
      ref={droppable.setNodeRef}
      aria-labelledby={headingId}
      data-column-key={column.key}
      className={`board-column ${over}`}
    >
      <header className="group/section flex items-center gap-1 px-1 pb-2 pointer-coarse:pb-1">
        {section ? (
          <SectionTitle section={section} headingId={headingId} count={column.count} />
        ) : (
          <Title id={headingId} title={column.title} count={column.count} />
        )}
        <button
          type="button"
          className="icon-button size-7 pointer-coarse:size-11"
          aria-expanded
          aria-controls={listId}
          aria-label={`Collapse ${column.title}`}
          onClick={onCollapse}
        >
          <LuChevronsRightLeft aria-hidden size={15} />
        </button>
        {section && !viewOnly && <SectionMenu section={section} sections={sections} />}
      </header>
      <SortableContext
        id={`board:${column.key}`}
        items={items}
        strategy={verticalListSortingStrategy}
      >
        <ul id={listId} aria-labelledby={headingId} className="flex min-h-12 flex-col gap-2">
          {column.ids.map((id) => {
            const task = tasks.get(id);
            return task ? (
              <ErrorBoundary part="task" key={id}>
                <BoardCard
                  task={task}
                  column={column.key}
                  mixed={mixed}
                  sortable={sortable}
                  first={first}
                  last={last}
                  onShift={onShift}
                />
              </ErrorBoundary>
            ) : null;
          })}
        </ul>
      </SortableContext>
      <div className="mt-1 px-1">
        <AddTask defaults={defaults} />
      </div>
    </section>
  );
}

function Title({ id, title, count }: { id: string; title: string; count: number }) {
  return (
    <h2
      id={id}
      className="flex min-w-0 flex-1 items-baseline gap-2 text-sm font-bold max-md:text-base"
    >
      <span className="truncate">{title}</span>
      <span className="text-xs font-normal text-muted">
        <span className="sr-only">, cards: </span>
        {count}
      </span>
    </h2>
  );
}

/** A section column's name, renamed in place. */
function SectionTitle({
  section,
  headingId,
  count,
}: {
  section: Section;
  headingId: string;
  count: number;
}) {
  const workspace = useWorkspace();
  const { run } = useUi();
  const viewOnly = useRole(section.projectId) === "viewer";
  const [renaming, setRenaming] = useState(false);
  const [name, setName] = useState(section.name);

  const rename = async (event?: FormEvent) => {
    event?.preventDefault();
    if (!renaming) return;
    setRenaming(false);
    if (name.trim() && name.trim() !== section.name) {
      await run(() => workspace.renameSection(section.id, name.trim()));
    }
  };

  if (!renaming) {
    return (
      <div className="flex min-w-0 flex-1 items-center">
        <Title id={headingId} title={section.name} count={count} />
        {!viewOnly && (
          <RenameButton
            name={section.name}
            onRename={() => {
              setName(section.name);
              setRenaming(true);
            }}
          />
        )}
      </div>
    );
  }
  return (
    <form onSubmit={rename} className="flex-1">
      <input
        // biome-ignore lint/a11y/noAutofocus: the field appears because the user chose Rename
        autoFocus
        aria-label="Section name"
        className="text-field py-1 font-bold"
        value={name}
        maxLength={120}
        onFocus={(event) => event.target.select()}
        onChange={(event) => setName(event.target.value)}
        onBlur={() => rename()}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            setName(section.name);
            setRenaming(false);
          }
        }}
      />
    </form>
  );
}

function RenameButton({ name, onRename }: { name: string; onRename: () => void }) {
  return (
    <button
      type="button"
      className="icon-button size-7 pointer-coarse:size-11 md:opacity-0 md:group-hover/section:opacity-100 md:focus-visible:opacity-100"
      aria-label={`Rename section ${name}`}
      onClick={onRename}
    >
      <LuPencil aria-hidden size={13} />
    </button>
  );
}

/** Move left, move right and delete, for a section column. */
function SectionMenu({ section, sections }: { section: Section; sections: Section[] }) {
  const workspace = useWorkspace();
  const { tasks } = useWorkspaceState();
  const total = tasks.filter((task) => task.sectionId === section.id).length;
  const { run } = useUi();
  const [deleting, setDeleting] = useState(false);
  const left = shiftSection(sections, section.id, -1);
  const right = shiftSection(sections, section.id, 1);
  const items: MenuItem[] = [
    {
      label: "Move Left",
      icon: LuArrowLeft,
      disabled: left === null,
      onSelect: () => {
        if (left !== null) run(() => workspace.reorderSection(section.id, left));
      },
    },
    {
      label: "Move Right",
      icon: LuArrowRight,
      disabled: right === null,
      onSelect: () => {
        if (right !== null) run(() => workspace.reorderSection(section.id, right));
      },
    },
    { label: "Delete", icon: LuTrash2, danger: true, onSelect: () => setDeleting(true) },
  ];
  return (
    <>
      <Menu label={`Options for section ${section.name}`} items={items} />
      <ConfirmDialog
        open={deleting}
        title="Delete section?"
        confirm="Delete"
        onConfirm={() => {
          setDeleting(false);
          run(() => workspace.deleteSection(section.id));
        }}
        onCancel={() => setDeleting(false)}
      >
        <p>
          <strong className="text-fg">{section.name}</strong>
          {total === 0
            ? " will be deleted."
            : ` and its ${total === 1 ? "task" : `${total} tasks`} will be deleted.`}
        </p>
      </ConfirmDialog>
    </>
  );
}
