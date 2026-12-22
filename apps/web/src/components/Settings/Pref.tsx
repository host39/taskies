// Preference rows for the settings pages: rows of a 24px icon, a
// title and a one-line summary, grouped in rounded cards under a small accent title. Styles are
// the `pref-*` classes in `main.css` ("Settings rows: preferences").

import { Dialog } from "@web/components/Dialog/Dialog";
import {
  type ComponentPropsWithRef,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  useId,
  useRef,
  useState,
} from "react";
import { LuChevronRight, LuExternalLink } from "react-icons/lu";
import { Link } from "react-router-dom";

type Content = {
  /** The 24px icon in the left column. */
  icon?: ReactNode;
  title: ReactNode;
  /** A muted line under the title: the current value, or what the row does. */
  summary?: ReactNode;
  /** What sits at the right edge inside the row: a value, a badge. */
  end?: ReactNode;
  /** `accent` draws an add row in the accent colour; `danger` a removing one in red. */
  tone?: "accent" | "danger";
};

/** "09:00" as the device shows times ("9:00 AM" or "09:00"). */
export function clock(time: string): string {
  return new Date(`2000-01-01T${time.slice(0, 5)}:00`).toLocaleTimeString(undefined, {
    hour: "numeric",
    minute: "2-digit",
  });
}

function classes(base: string, extra?: string): string {
  return extra ? `${base} ${extra}` : base;
}

function Body({ icon, title, summary, end, id }: Content & { id?: string }) {
  return (
    <>
      {icon && <span className="pref-icon">{icon}</span>}
      <span className="pref-text">
        <span id={id && `${id}-title`} className="pref-label">
          {title}
        </span>
        {summary && (
          <span id={id && `${id}-summary`} className="pref-summary">
            {summary}
          </span>
        )}
      </span>
      {end}
    </>
  );
}

/** A settings page: its groups, one under the other. */
export function Prefs({ children }: { children: ReactNode }) {
  return <div className="pref-page">{children}</div>;
}

type GroupProps = {
  /** The small accent title above the card. */
  title?: string;
  /** The group's name for screen readers when it has no title. */
  label?: string;
  /** A muted footnote under the card. */
  note?: ReactNode;
  children: ReactNode;
};

/** Related rows in one rounded card, with an optional title above and a footnote below. */
export function PrefGroup({ title, label, note, children }: GroupProps) {
  const id = useId();
  return (
    <section
      className="pref-group"
      aria-labelledby={title ? id : undefined}
      aria-label={title ? undefined : label}
    >
      {title && (
        <h2 id={id} className="pref-title">
          {title}
        </h2>
      )}
      <div className="pref-card">{children}</div>
      {note && <div className="pref-note">{note}</div>}
    </section>
  );
}

/** A row that shows something and does nothing when tapped. */
export function PrefItem({ tone, className, ...content }: Content & { className?: string }) {
  return (
    <div className={classes("pref-row", className)} data-tone={tone}>
      <Body {...content} />
    </div>
  );
}

/** A row with a control at its right: a switch of choices, swatches. */
export function PrefField({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="pref-row flex-wrap">
      <span className="pref-text">{title}</span>
      {children}
    </div>
  );
}

/** A row that opens another page of the app. */
export function PrefRoute({ to, ...content }: Content & { to: string }) {
  return (
    <Link to={to} className="pref-row">
      <Body {...content} end={<LuChevronRight aria-hidden size={18} className="text-faint" />} />
    </Link>
  );
}

/** A row that holds its own content, such as a form, from edge to edge of the card. */
export function PrefBlock({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={classes("pref-row pref-block", className)}>{children}</div>;
}

type ButtonProps = Content &
  Omit<ComponentPropsWithRef<"button">, "title"> & {
    /** A control of its own at the right edge (a reset button), beside the row's button. */
    action?: ReactNode;
  };

/** A row that does something when tapped anywhere: opens a picker, starts an action. */
export function PrefButton({
  icon,
  title,
  summary,
  end,
  tone,
  action,
  className,
  ...props
}: ButtonProps) {
  const body = <Body icon={icon} title={title} summary={summary} end={end} />;
  if (!action) {
    return (
      <button type="button" className={classes("pref-row", className)} data-tone={tone} {...props}>
        {body}
      </button>
    );
  }
  return (
    <div className={classes("pref-row pref-split", className)} data-tone={tone}>
      <button type="button" className="pref-main" {...props}>
        {body}
      </button>
      <span className="pref-action">{action}</span>
    </div>
  );
}

/** A row that opens a page on another site in a new tab. */
export function PrefLink({ href, tone, ...content }: Content & { href: string }) {
  return (
    <a href={href} target="_blank" rel="noreferrer" className="pref-row" data-tone={tone}>
      <Body
        {...content}
        end={content.end ?? <LuExternalLink aria-hidden size={18} className="text-faint" />}
      />
    </a>
  );
}

type SwitchProps = Omit<Content, "end"> & {
  checked: boolean;
  onChange: (on: boolean) => void;
  disabled?: boolean;
};

/** An on or off option: a switch at the right; a tap anywhere on the row flips it. */
export function PrefSwitch({ checked, onChange, disabled, tone, ...content }: SwitchProps) {
  const id = useId();
  return (
    <label className="pref-row" data-tone={tone} data-disabled={disabled || undefined}>
      <Body {...content} id={id} />
      <input
        type="checkbox"
        role="switch"
        className="pref-switch"
        checked={checked}
        aria-checked={checked}
        disabled={disabled}
        aria-labelledby={`${id}-title`}
        aria-describedby={content.summary ? `${id}-summary` : undefined}
        onChange={(event) => onChange(event.target.checked)}
      />
    </label>
  );
}

type OptionProps = Omit<Content, "end" | "icon"> & {
  /** The radio group's name. */
  name: string;
  checked: boolean;
  onChange: () => void;
  /** Gets the focus when the sheet opens. */
  autofocus?: boolean;
  onClick?: (event: MouseEvent<HTMLInputElement>) => void;
};

/** One of several choices: a radio in the left column, then its title and summary. */
export function PrefOption({
  name,
  checked,
  onChange,
  autofocus,
  onClick,
  tone,
  ...content
}: OptionProps) {
  const id = useId();
  return (
    <label className="pref-row" data-tone={tone}>
      <span className="pref-icon">
        <input
          type="radio"
          className="pref-radio"
          name={name}
          checked={checked}
          data-autofocus={autofocus || undefined}
          aria-labelledby={`${id}-title`}
          aria-describedby={content.summary ? `${id}-summary` : undefined}
          onChange={onChange}
          onClick={onClick}
        />
      </span>
      <Body {...content} id={id} />
    </label>
  );
}

/** A choice in a choice row's sheet. */
export type Choice<T> = { value: T; label: string; summary?: string };

type ChoiceProps<T> = Omit<Content, "summary" | "end"> & {
  /** The row's title, also the sheet's heading and name. */
  title: string;
  value: T;
  choices: readonly Choice<T>[];
  onChange: (value: T) => void;
  /** The summary; the current choice's label by default. */
  summary?: ReactNode;
  /** A control of its own at the right edge (a reset button). */
  action?: ReactNode;
  disabled?: boolean;
};

/**
 * A row that shows the current choice as its summary; a tap opens a sheet of radio rows (a
 * bottom sheet on phones). A tap on a choice takes it and closes the sheet.
 */
export function PrefChoice<T extends string | number>({
  title,
  value,
  choices,
  onChange,
  summary,
  action,
  disabled,
  icon,
  tone,
}: ChoiceProps<T>) {
  const [open, setOpen] = useState(false);
  const current = choices.find((choice) => choice.value === value);
  return (
    <>
      <PrefButton
        icon={icon}
        title={title}
        summary={summary ?? current?.label}
        tone={tone}
        action={action}
        disabled={disabled}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(true)}
      />
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        label={title}
        className="md:w-[min(26rem,calc(100vw-2rem))]"
      >
        <ChoiceSheet
          title={title}
          value={value}
          choices={choices}
          onPick={(next) => {
            if (next !== value) onChange(next);
          }}
          onClose={() => setOpen(false)}
        />
      </Dialog>
    </>
  );
}

function ChoiceSheet<T>({
  title,
  value,
  choices,
  onPick,
  onClose,
}: {
  title: string;
  value: T;
  choices: readonly Choice<T>[];
  onPick: (value: T) => void;
  onClose: () => void;
}) {
  const name = useId();
  const id = useId();
  // Enter takes the focused choice; it must not submit a form the row sits in.
  const enter = (event: KeyboardEvent) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    onClose();
  };
  return (
    <div className="pref-sheet">
      <h2 id={id} className="pref-sheet-title">
        {title}
      </h2>
      <div role="radiogroup" aria-labelledby={id} className="pref-sheet-list" onKeyDown={enter}>
        {choices.map((choice) => (
          <PrefOption
            key={String(choice.value)}
            name={name}
            title={choice.label}
            summary={choice.summary}
            checked={choice.value === value}
            autofocus={choice.value === value}
            onChange={() => onPick(choice.value)}
            // A tap or a click closes the sheet; arrow keys (detail 0) move the choice and stay.
            onClick={(event) => {
              if (event.detail > 0) onClose();
            }}
          />
        ))}
      </div>
      <div className="flex justify-end px-4 pt-1">
        <button type="button" className="pref-text-button" onClick={onClose}>
          Done
        </button>
      </div>
    </div>
  );
}

type TimeProps = Omit<Content, "summary" | "end"> & {
  /** "HH:MM". */
  value: string;
  onChange: (time: string) => void;
};

/** A time as the summary; a tap opens the device's time picker. */
export function PrefTime({ value, onChange, tone, ...content }: TimeProps) {
  const input = useRef<HTMLInputElement>(null);
  const pick = (target: EventTarget) => {
    const field = input.current;
    if (!field || target === field) return;
    try {
      field.showPicker();
    } catch {
      // Without a picker the focused field still takes typed digits.
    }
  };
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: the label focuses the field; keyboards type the time
    <label className="pref-row" data-tone={tone} onClick={(event) => pick(event.target)}>
      <Body {...content} summary={clock(value)} />
      <input
        ref={input}
        type="time"
        className="sr-only"
        value={value.slice(0, 5)}
        onChange={(event) => {
          if (event.target.value) onChange(event.target.value);
        }}
      />
    </label>
  );
}
