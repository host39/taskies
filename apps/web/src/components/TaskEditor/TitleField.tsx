import type { Token } from "@taskies/wasm";
import { kindName, pieces } from "@web/views/quickadd";
import { type Ref, type SyntheticEvent, useId, useState } from "react";

type TitleFieldProps = {
  ref?: Ref<HTMLInputElement>;
  text: string;
  tokens: Token[];
  onChange: (text: string) => void;
  onIgnore: (token: Token) => void;
  /** `compact` in the inline editor, `large` in the phone sheet. */
  size?: "compact" | "large";
  placeholder?: string;
};

/** The frame, and the text style the input and its highlighted copy share. */
const SIZES = {
  compact: { frame: "px-3 pt-2.5", copy: "inset-x-3 top-2.5", text: "text-sm font-semibold" },
  large: { frame: "", copy: "inset-x-0 top-0", text: "text-xl leading-8 font-semibold" },
} as const;

/**
 * The title input with the recognised tokens highlighted: the input's own text is transparent
 * and a copy drawn over it marks the tokens; a click on a mark keeps it as text.
 */
export function TitleField({
  ref,
  text,
  tokens,
  onChange,
  onIgnore,
  size = "compact",
  placeholder = "Task name, e.g. Call mom tomorrow 6pm #Home p1",
}: TitleFieldProps) {
  const [scroll, setScroll] = useState(0);
  const describedId = useId();
  const style = SIZES[size];
  const sync = (event: SyntheticEvent<HTMLInputElement>) => {
    const input = event.currentTarget;
    requestAnimationFrame(() => setScroll(input.scrollLeft));
  };
  return (
    <div className={`relative ${style.frame}`}>
      <input
        ref={ref}
        // biome-ignore lint/a11y/noAutofocus: the editor opens because the user asked to add a task
        autoFocus
        data-autofocus
        aria-label="Task name"
        aria-describedby={tokens.length ? describedId : undefined}
        placeholder={placeholder}
        className={`w-full bg-transparent ${style.text} text-transparent caret-[var(--fg)] placeholder:font-normal placeholder:text-faint focus-visible:outline-none`}
        value={text}
        maxLength={500}
        spellCheck={false}
        onChange={(event) => {
          onChange(event.target.value);
          sync(event);
        }}
        onScroll={sync}
        onKeyUp={sync}
        onSelect={sync}
      />
      <div
        aria-hidden
        className={`pointer-events-none absolute ${style.copy} overflow-hidden ${style.text} whitespace-pre`}
      >
        <div style={{ transform: `translateX(${-scroll}px)` }}>
          {pieces(text, tokens).map((piece) => {
            const token = piece.token;
            if (!token) {
              return (
                <span key={piece.start} className="text-fg">
                  {piece.text}
                </span>
              );
            }
            return (
              // biome-ignore lint/a11y/useKeyWithClickEvents: a pointer shortcut; keyboards use the chips
              <mark
                key={piece.start}
                data-token={token.kind}
                title={`${kindName(token.kind)}: click to keep as text`}
                className="quick-token"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => onIgnore(token)}
              >
                {piece.text}
              </mark>
            );
          })}
        </div>
      </div>
      {tokens.length > 0 && (
        <p id={describedId} className="sr-only">
          Recognised: {tokens.map((token) => kindName(token.kind)).join(", ")}
        </p>
      )}
    </div>
  );
}
