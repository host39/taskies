import type { Token } from "@taskies/wasm";
import { fieldLimits } from "@taskies/wasm";
import { maxInputCodeUnits } from "@web/views/fields";
import { kindName, pieces } from "@web/views/quickadd";
import { type Ref, type SyntheticEvent, useId, useState } from "react";

type TitleFieldProps = {
  ref?: Ref<HTMLInputElement>;
  text: string;
  tokens: Token[];
  onChange: (text: string) => void;
  onIgnore: (token: Token) => void;
};

/** The text style the input and its highlighted copy share. */
const TEXT = "text-lg leading-7 font-medium";

/**
 * The title input with the recognised tokens highlighted: the input's own text is transparent
 * and a copy drawn over it marks the tokens; a click on a mark keeps it as text.
 */
export function TitleField({ ref, text, tokens, onChange, onIgnore }: TitleFieldProps) {
  const [scroll, setScroll] = useState(0);
  const describedId = useId();
  const sync = (event: SyntheticEvent<HTMLInputElement>) => {
    const input = event.currentTarget;
    requestAnimationFrame(() => setScroll(input.scrollLeft));
  };
  return (
    <div className="relative">
      <input
        ref={ref}
        // biome-ignore lint/a11y/noAutofocus: the editor opens because the user asked to add a task
        autoFocus
        data-autofocus
        aria-label="Task name"
        aria-describedby={tokens.length ? describedId : undefined}
        placeholder="Call mom tomorrow 6pm #Home p1"
        className={`w-full bg-transparent ${TEXT} text-transparent caret-[var(--fg)] placeholder:font-normal placeholder:text-faint focus-visible:outline-none`}
        value={text}
        maxLength={maxInputCodeUnits(fieldLimits().title)}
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
        className={`pointer-events-none absolute inset-x-0 top-0 overflow-hidden ${TEXT} whitespace-pre`}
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
