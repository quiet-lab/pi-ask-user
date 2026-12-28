import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  CURSOR_MARKER,
  decodePrintableKey,
  matchesKey,
  wrapTextWithAnsi,
  type Component,
  type Focusable,
  type OverlayHandle,
} from "@earendil-works/pi-tui";
import type { AcceptPayload } from "./accept.js";
import type { QuestionRecord } from "./store.js";

/**
 * TUI-диалог вопроса через `ctx.ui.custom(..., {overlay:true, blocked:{kind:"question",…}})`.
 *
 * Компонент показывает тему, шаг, полный контекст (с прокруткой), «По
 * документам», вопрос, все варианты и последствия, рекомендацию первой и
 * свободный ответ. Escape в Editor возвращает к вариантам, Escape в основном
 * окне скрывает overlay через `setHidden(true)` без `done(null)`. Рендер
 * учитывает видимую ширину Unicode, а в Editor при фокусе ставится
 * `CURSOR_MARKER` для корректного позиционирования IME.
 */

export type TuiOutcome =
  | { kind: "answer"; payload: AcceptPayload }
  | { kind: "aborted" }
  | { kind: "error"; message: string };

export interface TuiSession {
  /** Разрешается после выбора ответа, abort или ошибки компонента. */
  outcome: Promise<TuiOutcome>;
  /** Закрывает overlay без ответа (abort/ошибка). */
  close(outcome: TuiOutcome): void;
  /** Показывает или скрывает overlay (для `/ask-user open` и Escape). */
  setVisible(visible: boolean): void;
  isHidden(): boolean;
  focus(): void;
}

interface TuiCallbacks {
  onAnswer(payload: AcceptPayload): void;
  onError(message: string): void;
}

/** Число видимых строк прокручиваемого контекста. */
const CONTEXT_WINDOW = 8;

function wrap(text: string, width: number): string[] {
  if (text === "") return [""];
  return wrapTextWithAnsi(text, Math.max(1, width));
}

function removeLastCodePoint(text: string): string {
  const chars = Array.from(text);
  chars.pop();
  return chars.join("");
}

class AskUserTuiComponent implements Component, Focusable {
  focused = false;

  private mode: "options" | "editor" = "options";
  private selected = 0;
  private contextScroll = 0;
  private editorText = "";
  private lastWidth = 80;
  private overlayHandle: OverlayHandle | null = null;
  private readonly questionId: string;
  private readonly question: QuestionRecord["question"];
  private readonly callbacks: TuiCallbacks;

  constructor(record: QuestionRecord, callbacks: TuiCallbacks) {
    this.questionId = record.question_id;
    this.question = record.question;
    this.callbacks = callbacks;
  }

  setOverlayHandle(handle: OverlayHandle): void {
    this.overlayHandle = handle;
  }

  invalidate(): void {}

  render(width: number): string[] {
    this.lastWidth = Math.max(1, width);
    try {
      return this.buildLines(this.lastWidth);
    } catch (error) {
      this.callbacks.onError((error as Error).message);
      return [""];
    }
  }

  handleInput(data: string): void {
    try {
      this.handleInputInternal(data);
    } catch (error) {
      this.callbacks.onError((error as Error).message);
    }
  }

  private handleInputInternal(data: string): void {
    if (this.mode === "editor") {
      this.handleEditorInput(data);
      return;
    }
    this.handleOptionsInput(data);
  }

  private handleOptionsInput(data: string): void {
    const total = this.question.options.length + 1; // варианты + свободный ответ

    if (matchesKey(data, "up") || data === "k") {
      this.selected = (this.selected - 1 + total) % total;
      return;
    }
    if (matchesKey(data, "down") || data === "j") {
      this.selected = (this.selected + 1) % total;
      return;
    }
    if (matchesKey(data, "pageDown")) {
      this.scrollContext(1);
      return;
    }
    if (matchesKey(data, "pageUp")) {
      this.scrollContext(-1);
      return;
    }
    if (matchesKey(data, "enter")) {
      if (this.selected === this.question.options.length) {
        this.mode = "editor";
        this.editorText = "";
        return;
      }
      const option = this.question.options[this.selected];
      this.callbacks.onAnswer({ kind: "option", optionId: option.id });
      return;
    }
    if (matchesKey(data, "escape")) {
      // Escape в основном окне: скрыть overlay без done(null) (M-02-2).
      this.overlayHandle?.setHidden(true);
      return;
    }
    const digit = /^[1-9]$/.exec(data);
    if (digit) {
      const index = Number(digit[0]) - 1;
      if (index < total) {
        this.selected = index;
      }
    }
  }

  private handleEditorInput(data: string): void {
    if (matchesKey(data, "escape")) {
      // Escape в редакторе: возврат к вариантам (M-02-1).
      this.mode = "options";
      return;
    }
    if (matchesKey(data, "enter")) {
      if (this.editorText.trim().length > 0) {
        this.callbacks.onAnswer({ kind: "free", text: this.editorText });
      }
      // Пустой ответ не принимается: Editor остаётся открытым (M-01-5).
      return;
    }
    if (matchesKey(data, "backspace")) {
      this.editorText = removeLastCodePoint(this.editorText);
      return;
    }
    const printable = decodePrintableKey(data) ?? (data.charCodeAt(0) >= 32 ? data : undefined);
    if (printable !== undefined) {
      this.editorText += printable;
    }
  }

  private scrollContext(direction: 1 | -1): void {
    const lines = wrap(this.question.context, this.lastWidth);
    const maxScroll = Math.max(0, lines.length - CONTEXT_WINDOW);
    const next = this.contextScroll + direction * CONTEXT_WINDOW;
    this.contextScroll = Math.max(0, Math.min(maxScroll, next));
  }

  private buildLines(width: number): string[] {
    const lines: string[] = [];
    const q = this.question;
    const push = (text: string): void => {
      lines.push(...wrap(text, width));
    };

    push(`Вопрос к пользователю — ${this.questionId}`);
    push(`Тема: ${q.topic}`);
    push(`Шаг: ${q.step}`);
    push(`Вопрос: ${q.question}`);
    lines.push("");

    push("Контекст:");
    const contextLines = wrap(q.context, width);
    const contextTotal = contextLines.length;
    const contextStart = Math.min(this.contextScroll, Math.max(0, contextTotal - CONTEXT_WINDOW));
    const contextEnd = Math.min(contextStart + CONTEXT_WINDOW, contextTotal);
    for (let index = contextStart; index < contextEnd; index += 1) {
      lines.push(contextLines[index]);
    }
    if (contextTotal > CONTEXT_WINDOW) {
      push(`— прокрутка: PageUp/PageDown (${contextStart + 1}–${contextEnd} из ${contextTotal}) —`);
    }
    lines.push("");

    push("По документам:");
    push(q.docs);
    lines.push("");

    push("Варианты:");
    q.options.forEach((option, index) => {
      const marker = this.mode === "options" && this.selected === index ? "→ " : "  ";
      const recommended = option.recommended ? " (рекомендуется)" : "";
      push(`${marker}${index + 1}. ${option.label} — ${option.consequence}${recommended}`);
    });
    const freeMarker =
      this.mode === "options" && this.selected === this.question.options.length ? "→ " : "  ";
    push(`${freeMarker}${q.options.length + 1}. Свободный ответ`);
    lines.push("");

    if (this.mode === "editor") {
      push("Свободный ответ (Enter — подтвердить, Escape — к вариантам):");
      lines.push(...this.renderEditorLines(width));
    } else {
      push("↑/↓ — выбор, Enter — подтвердить, Escape — скрыть");
    }

    return lines;
  }

  private renderEditorLines(width: number): string[] {
    const content = `> ${this.editorText}${this.focused ? CURSOR_MARKER : ""}`;
    return wrap(content, width);
  }
}

function normalizeDone(result: unknown): TuiOutcome {
  if (result !== null && typeof result === "object") {
    const record = result as Record<string, unknown>;
    if (
      (record.kind === "answer" || record.kind === "aborted" || record.kind === "error") &&
      (record.kind !== "answer" || typeof record.payload === "object")
    ) {
      return result as TuiOutcome;
    }
  }
  // Диалог закрыт без значения (например, отменён) — abort без ответа.
  return { kind: "aborted" };
}

/**
 * Открывает TUI-overlay вопроса и возвращает сессию с исходом и управлением
 * видимостью. `done` компонента разрешает `ctx.ui.custom(...)`.
 */
export function openTuiQuestion(ctx: ExtensionContext, record: QuestionRecord): TuiSession {
  let finish: ((outcome: TuiOutcome) => void) | null = null;
  let doneFn: ((result: TuiOutcome) => void) | null = null;
  let component: AskUserTuiComponent | null = null;
  let handle: OverlayHandle | null = null;
  let finished = false;

  const outcome = new Promise<TuiOutcome>((resolve) => {
    finish = resolve;
  });

  function finishOutcome(value: TuiOutcome): void {
    if (finished) return;
    finished = true;
    finish?.(value);
  }

  const customPromise = ctx.ui.custom<TuiOutcome>(
    (_tui, _theme, _keybindings, done) => {
      doneFn = done;
      component = new AskUserTuiComponent(record, {
        onAnswer: (payload) => done({ kind: "answer", payload }),
        onError: (message) => done({ kind: "error", message }),
      });
      return component;
    },
    {
      overlay: true,
      blocked: { kind: "question", message: `Вопрос ${record.question_id}` },
      onHandle: (overlayHandle) => {
        handle = overlayHandle;
        component?.setOverlayHandle(overlayHandle);
      },
    },
  );

  customPromise
    .then((result) => finishOutcome(normalizeDone(result)))
    .catch((error) => finishOutcome({ kind: "error", message: (error as Error).message }));

  return {
    outcome,
    close(value) {
      if (finished) return;
      doneFn?.(value);
      finishOutcome(value);
    },
    setVisible(visible) {
      if (!handle) return;
      handle.setHidden(!visible);
      if (visible) handle.focus();
    },
    isHidden() {
      return handle?.isHidden() ?? false;
    },
    focus() {
      handle?.focus();
    },
  };
}
