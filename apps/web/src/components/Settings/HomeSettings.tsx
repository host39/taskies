import {
  closestCenter,
  DndContext,
  type DragEndEvent,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import {
  arrayMove,
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { PrefGroup, PrefSwitch } from "@web/components/Settings/Pref";
import { changeHome, HOME_SECTIONS, type HomeSection, useHome } from "@web/views/home";
import { LuGripVertical } from "react-icons/lu";

/** Settings, "Home": the sections of the Today page, switched on or off and dragged into order. */
export function HomeSettings() {
  const home = useHome();
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates })
  );
  const drop = ({ active, over }: DragEndEvent) => {
    const from = home.order.indexOf(active.id as HomeSection);
    const to = home.order.indexOf(over?.id as HomeSection);
    if (from >= 0 && to >= 0 && from !== to) changeHome({ order: arrayMove(home.order, from, to) });
  };
  return (
    <div className="pref-page">
      <PrefGroup title="Home Sections">
        <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={drop}>
          <SortableContext items={home.order} strategy={verticalListSortingStrategy}>
            {home.order.map((id) => (
              <SectionRow key={id} id={id} hidden={home.hidden} />
            ))}
          </SortableContext>
        </DndContext>
      </PrefGroup>
    </div>
  );
}

function SectionRow({ id, hidden }: { id: HomeSection; hidden: HomeSection[] }) {
  const title = HOME_SECTIONS.find((section) => section.id === id)?.title ?? id;
  const sortable = useSortable({ id });
  return (
    <div
      ref={sortable.setNodeRef}
      className={`flex items-center ${sortable.isDragging ? "relative z-10 opacity-60" : ""}`}
      style={{
        transform: CSS.Translate.toString(sortable.transform),
        transition: sortable.transition,
      }}
    >
      <button
        type="button"
        ref={sortable.setActivatorNodeRef}
        className="icon-button -ml-2 cursor-grab touch-none"
        {...sortable.attributes}
        {...sortable.listeners}
        aria-label={`Move ${title}`}
      >
        <LuGripVertical aria-hidden size={15} />
      </button>
      <div className="min-w-0 flex-1">
        <PrefSwitch
          title={title}
          checked={!hidden.includes(id)}
          onChange={(on) =>
            changeHome({ hidden: on ? hidden.filter((item) => item !== id) : [...hidden, id] })
          }
        />
      </div>
    </div>
  );
}
