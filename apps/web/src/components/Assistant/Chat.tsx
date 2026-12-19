import type { Assistant, Chat as Conversation } from "@web/assistant/assistant";
import { openAssistant, useAssistant, useProvider } from "@web/assistant/hooks";
import type { Proposal } from "@web/assistant/tools";
import { ProviderError } from "@web/assistant/types";
import { toItems } from "@web/components/Assistant/items";
import { ConfirmDialog } from "@web/components/Dialog/ConfirmDialog";
import { log } from "@web/logging";
import { useWorkspace } from "@web/workspace/hooks";
import {
  type FormEvent,
  type PointerEvent,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { LuSend, LuSparkles, LuSquare, LuWrench, LuX } from "react-icons/lu";
import { useLocation } from "react-router-dom";

/** A change waiting in the confirm dialog, with the answer the helper waits for. */
type Pending = { proposal: Proposal; resolve: (apply: boolean) => void };

/** A line under the conversation: why the last message failed or stopped. */
type Notice = { text: string; failed: boolean };

/** Where "Ask AI" on a task puts the text the input starts with. */
export type ChatState = { draft?: string; openAssistant?: boolean };

const EMPTY: Conversation = { turns: [], actions: [] };

/**
 * The AI helper's chat: the conversation, the reply as it streams in, the tool calls as short
 * lines, a confirm dialog for deletes and bulk changes, and the input pinned at the bottom.
 */
export function Chat({
  draft: requested,
  view,
  onClose,
}: {
  draft?: ChatState;
  view?: () => object | undefined;
  onClose?: () => void;
} = {}) {
  const value = useAssistant();
  const workspace = useWorkspace();
  const location = useLocation();
  const [assistant, setAssistant] = useState<Assistant | null>(null);
  const [chat, setChat] = useState<Conversation>(EMPTY);
  const [input, setInput] = useState("");
  const [streaming, setStreaming] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const abort = useRef<AbortController | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const id = useId();
  const providers = value?.providers;
  const provider = useProvider();
  const items = useMemo(() => toItems(chat.turns), [chat.turns]);

  useEffect(() => {
    let live = true;
    openAssistant(workspace)
      .then((opened) => {
        if (!live) return;
        setAssistant(opened);
        setChat(opened.current());
      })
      .catch((error: unknown) => {
        log("warn", "web.assistant.open.failed", { error: String(error) });
        if (live) setNotice({ text: "The AI helper could not start.", failed: true });
      });
    return () => {
      live = false;
      abort.current?.abort();
    };
  }, [workspace]);

  // "Ask AI" on a task opens the chat with the task in the input.
  useEffect(() => {
    const draft = (requested ?? (location.state as ChatState | null))?.draft;
    if (!draft) return;
    setInput(draft);
    field.current?.focus();
  }, [location.state, requested]);

  // Keep the newest message in view while it streams.
  // biome-ignore lint/correctness/useExhaustiveDependencies: scrolls whenever the content grows
  useEffect(() => {
    const element = list.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [items, streaming, notice]);

  if (!providers || !provider) return null;

  const confirm = (proposal: Proposal) =>
    new Promise<boolean>((resolve) => setPending({ proposal, resolve }));

  const answer = (apply: boolean) => {
    pending?.resolve(apply);
    setPending(null);
  };

  const send = async (event?: FormEvent) => {
    event?.preventDefault();
    const text = input.trim();
    if (!text || busy || !assistant) return;
    const controller = new AbortController();
    abort.current = controller;
    setInput("");
    setNotice(null);
    setStreaming("");
    setBusy(true);
    try {
      const client = providers.open();
      await assistant.send(client, text, {
        confirm,
        view: view?.(),
        signal: controller.signal,
        onText: (delta) => setStreaming((shown) => shown + delta),
        onChange: (next) => {
          setChat(next);
          setStreaming("");
        },
      });
    } catch (error) {
      setNotice(failure(error, controller.signal.aborted));
    } finally {
      abort.current = null;
      setBusy(false);
      setStreaming("");
      setChat(assistant.current());
    }
  };

  const stop = () => {
    abort.current?.abort();
    answer(false);
  };

  // Blurring the message field brings back the phone navigation bar, moving the buttons.
  const keepComposerFocus = (event: PointerEvent<HTMLButtonElement>) => {
    if (event.button === 0 && document.activeElement === field.current) event.preventDefault();
  };

  const clear = () => {
    assistant?.clearConversation();
    setChat(assistant?.current() ?? EMPTY);
    setNotice(null);
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <header
        className={`flex flex-wrap items-center justify-between gap-2 ${onClose ? "border-b border-line py-3" : "pt-6 pb-3 md:pt-8"}`}
      >
        {onClose ? (
          <h2 className="text-base font-semibold text-fg">AI Helper</h2>
        ) : (
          <h1 className="text-2xl font-bold tracking-tight text-fg">AI Helper</h1>
        )}
        <div className="flex items-center gap-1">
          <span className="max-w-44 truncate px-2 text-xs text-muted">{provider.name}</span>
          <button
            type="button"
            className="header-button"
            disabled={busy || chat.turns.length === 0}
            onClick={clear}
          >
            Clear Conversation
          </button>
          {onClose && (
            <button
              type="button"
              className="icon-button"
              aria-label="Close AI Helper"
              onClick={() => {
                stop();
                onClose();
              }}
            >
              <LuX aria-hidden size={18} />
            </button>
          )}
        </div>
      </header>

      <div
        ref={list}
        className="min-h-0 flex-1 space-y-3 overflow-y-auto py-2"
        role="log"
        aria-label="Conversation"
        aria-busy={busy}
      >
        {items.length === 0 && !busy && (
          <div className="py-10 text-center text-sm text-muted max-md:text-base">
            <LuSparkles aria-hidden size={22} className="mx-auto mb-2 text-accent" />
            <p>Ask about your tasks, or ask the helper to plan, add or change them.</p>
            <p className="mt-1 text-faint">
              For example: "What is due this week?" or "Move my overdue tasks to tomorrow".
            </p>
          </div>
        )}
        {items.map((item, index) =>
          item.kind === "user" ? (
            // biome-ignore lint/suspicious/noArrayIndexKey: the conversation only grows at the end
            <div key={index} className="flex justify-end">
              <p className="max-w-[85%] rounded-2xl rounded-br-sm bg-accent/15 px-3 py-2 text-sm break-words whitespace-pre-wrap max-md:text-base">
                {item.text}
              </p>
            </div>
          ) : item.kind === "assistant" ? (
            // biome-ignore lint/suspicious/noArrayIndexKey: the conversation only grows at the end
            <p key={index} className="text-sm break-words whitespace-pre-wrap max-md:text-base">
              {item.text}
            </p>
          ) : (
            <p
              // biome-ignore lint/suspicious/noArrayIndexKey: the conversation only grows at the end
              key={index}
              className={`flex items-start gap-1.5 text-xs max-md:text-sm ${item.failed ? "text-overdue" : "text-muted"}`}
            >
              <LuWrench aria-hidden size={12} className="mt-0.5 shrink-0" />
              <span className="min-w-0 break-words">
                Ran <span className="font-mono">{item.name}</span>
                {item.result ? `: ${item.result}` : ""}
              </span>
            </p>
          )
        )}
        {streaming && (
          <p className="text-sm break-words whitespace-pre-wrap max-md:text-base">{streaming}</p>
        )}
        {busy && !streaming && <p className="text-sm text-faint">Thinking...</p>}
        {notice && (
          <p
            role={notice.failed ? "alert" : "status"}
            className={`text-sm ${notice.failed ? "text-overdue" : "text-muted"}`}
          >
            {notice.text}
          </p>
        )}
      </div>

      <form onSubmit={send} className="border-t border-line bg-canvas pt-3 pb-4 max-md:pb-3">
        <div className="flex items-end gap-2">
          <label htmlFor={`${id}-input`} className="sr-only">
            Message
          </label>
          <textarea
            ref={field}
            id={`${id}-input`}
            rows={1}
            className="text-field field-sizing-content max-h-40 min-h-10 resize-none"
            placeholder={`Message ${provider.name}`}
            value={input}
            onChange={(event) => setInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                send();
              }
            }}
          />
          {busy ? (
            <button
              type="button"
              className="secondary-button h-10 gap-1.5 pointer-coarse:h-11"
              onPointerDown={keepComposerFocus}
              onClick={stop}
            >
              <LuSquare aria-hidden size={14} />
              Stop
            </button>
          ) : (
            <button
              type="submit"
              className="primary-button h-10 gap-1.5 pointer-coarse:h-11"
              onPointerDown={keepComposerFocus}
              disabled={!input.trim() || !assistant}
            >
              <LuSend aria-hidden size={14} />
              Send
            </button>
          )}
        </div>
        <p className="mt-2 text-xs text-muted">
          {`Your messages and relevant task data are sent to ${provider.name}.`}
          {view && " The helper also receives the active view and its filters."}
        </p>
      </form>

      <ConfirmDialog
        open={pending !== null}
        title="Apply this change?"
        confirm="Apply"
        onConfirm={() => answer(true)}
        onCancel={() => answer(false)}
      >
        {pending && <ProposalText proposal={pending.proposal} />}
      </ConfirmDialog>
    </div>
  );
}

/** Why a message failed: stopped by the person, the provider's message, or anything else. */
function failure(error: unknown, aborted: boolean): Notice {
  if (aborted) return { text: "Stopped.", failed: false };
  log("warn", "web.assistant.send.failed");
  if (error instanceof ProviderError) return { text: error.message, failed: true };
  const text = error instanceof Error ? error.message : String(error);
  return { text: `The helper failed: ${text}`, failed: true };
}

/** What the helper wants to change, for the confirm dialog. */
export function ProposalText({ proposal }: { proposal: Proposal }) {
  return (
    <div className="space-y-2">
      <p className="text-fg">{proposal.summary}</p>
      <p>
        {proposal.count === 1 ? "1 record changes" : `${proposal.count} records change`} (
        <span className="font-mono">{proposal.tool}</span>).
      </p>
      {proposal.destructive && <p className="font-semibold text-overdue">This deletes data.</p>}
      <p>You can undo this.</p>
    </div>
  );
}
