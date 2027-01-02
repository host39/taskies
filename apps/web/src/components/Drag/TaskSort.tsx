import type { UniqueIdentifier } from "@dnd-kit/core";
import { type UseSortableArguments, useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  createContext,
  type FocusEvent,
  type ReactNode,
  type RefCallback,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

export const LARGE_TASK_LIST = 200;

/** Keeps the task content independent of the drag context's measurements and indices. */
function useTaskDrag(options: UseSortableArguments, animate = true, showLine = false) {
  const sortable = useSortable(options);
  const {
    attributes,
    listeners,
    setNodeRef: ref,
    setActivatorNodeRef: handle,
    isDragging: dragging,
  } = sortable;
  const transform = CSS.Translate.toString(sortable.transform);
  const transition = animate ? sortable.transition : undefined;
  const across = showLine && sortable.isOver && !dragging && !sortable.transform;
  const line = across ? (sortable.activeIndex < sortable.index ? "after" : "before") : null;
  return useMemo(
    () => ({
      attributes,
      listeners,
      ref,
      handle,
      dragging,
      line,
      style: { transform, transition },
    }),
    [attributes, listeners, ref, handle, dragging, line, transform, transition]
  );
}

type Binding = ReturnType<typeof useTaskDrag>;

export type TaskDrag = Omit<Binding, "ref" | "handle" | "attributes"> & {
  ref: RefCallback<HTMLLIElement>;
  handle: RefCallback<HTMLButtonElement>;
  attributes: Partial<Binding["attributes"]>;
  focus: () => void;
  blur: (event: FocusEvent<HTMLLIElement>) => void;
  pointerEnter: () => void;
  detailed: boolean;
};

export const ActiveTaskDrag = createContext<UniqueIdentifier | null>(null);

const handlers = new Map<Element, (visible: boolean) => void>();
let observer: IntersectionObserver | undefined;

function watch(element: Element, notify: (visible: boolean) => void) {
  observer ??= new IntersectionObserver(
    (entries) => {
      for (const entry of entries) handlers.get(entry.target)?.(entry.isIntersecting);
    },
    { rootMargin: "320px", scrollMargin: "320px" }
  );
  handlers.set(element, notify);
  observer.observe(element);
  return () => {
    observer?.unobserve(element);
    handlers.delete(element);
    if (handlers.size === 0) {
      observer?.disconnect();
      observer = undefined;
    }
  };
}

const INITIAL = {
  attributes: { role: "button", tabIndex: 0, "aria-roledescription": "sortable" },
  listeners: undefined,
  dragging: false,
  line: null,
  style: { transform: undefined, transition: undefined },
};

type TaskSortProps = {
  options: UseSortableArguments;
  windowed: boolean;
  animate?: boolean;
  showLine?: boolean;
  children: (drag: TaskDrag) => ReactNode;
};

/** Keep the moving task registered as it scrolls out of view. Browsers without scroll margins
 * need all targets during a drag so the keyboard can reach the next unseen task. */
export function TaskSort({ options, windowed, animate, showLine, children }: TaskSortProps) {
  const active = useContext(ActiveTaskDrag);
  const observe = windowed && typeof IntersectionObserver !== "undefined";
  const [near, setNear] = useState(false);
  const [focused, setFocused] = useState(false);
  const [binding, setBinding] = useState<Binding | null>(null);
  const current = useRef<Binding | null>(null);
  const row = useRef<HTMLLIElement | null>(null);
  const grip = useRef<HTMLButtonElement | null>(null);
  const detailed = !observe || near || focused;
  const enabled =
    detailed ||
    active === options.id ||
    (active !== null && !("scrollMargin" in IntersectionObserver.prototype));

  const ref = useCallback(
    (node: HTMLLIElement | null) => {
      row.current = node;
      current.current?.ref(node);
      if (!node || !observe) return;
      const stop = watch(node, setNear);
      return () => {
        stop();
        row.current = null;
        current.current?.ref(null);
      };
    },
    [observe]
  );
  const handle = useCallback((node: HTMLButtonElement | null) => {
    grip.current = node;
    current.current?.handle(node);
  }, []);
  const connect = useCallback((drag: Binding | null) => {
    if (current.current?.ref !== drag?.ref) {
      current.current?.ref(null);
      drag?.ref(row.current);
    }
    if (current.current?.handle !== drag?.handle) {
      current.current?.handle(null);
      drag?.handle(grip.current);
    }
    current.current = drag;
    setBinding(drag);
  }, []);

  const shown = enabled ? binding : null;
  const drag = useMemo<TaskDrag>(
    () => ({
      ...INITIAL,
      ...shown,
      ref,
      handle,
      detailed,
      focus: () => setFocused(true),
      blur: (event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
      },
      pointerEnter: () => setNear(true),
    }),
    [shown, ref, handle, detailed]
  );
  return (
    <>
      {children(drag)}
      {enabled && (
        <Registration options={options} animate={animate} showLine={showLine} connect={connect} />
      )}
    </>
  );
}

function Registration({
  options,
  animate,
  showLine,
  connect,
}: Omit<TaskSortProps, "windowed" | "children"> & { connect: (drag: Binding | null) => void }) {
  const drag = useTaskDrag(options, animate, showLine);
  useLayoutEffect(() => connect(drag), [connect, drag]);
  useLayoutEffect(() => () => connect(null), [connect]);
  return null;
}
