import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  CURSOR_MARKER,
  decodePrintableKey,
  matchesKey,
  wrapTextWithAnsi,
  type Component,
  type Focusable,
  type OverlayHandle,
  visibleWidth,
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
 *
 * Рендер рисует замкнутую рамку цвета темы `border` и псевдотень цвета
 * `dim` (M-08): одна колонка справа и одна строка снизу зарезервированы под
 * тень, содержимое переносится по внутренней ширине рамки, поэтому рамка и
 * тень не обрезаются и не занимают позиции текста.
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
  onAnswer(payload: TuiAnswerPayload): void | Promise<unknown>;
  onError(message: string): void;
}

/** Полезная нагрузка, которую TUI передаёт в общий контур acceptAnswer. */
export type TuiAnswerPayload = AcceptPayload;

/**
 * Нормализует управляющие символы paste без trim и без специального разбора
 * ANSI: ESC удаляется как C0, а его печатный хвост остаётся частью ответа.
 */
export function normalizeFreeAnswerPaste(raw: string): string {
  const codePoints = Array.from(raw);
  let normalized = "";
  for (let index = 0; index < codePoints.length; index += 1) {
    const char = codePoints[index];
    const code = char.codePointAt(0)!;
    if (char === "\r") {
      if (codePoints[index + 1] === "\n") index += 1;
      normalized += " ";
    } else if (char === "\n" || char === "\t" || char === "\u2028" || char === "\u2029") {
      normalized += " ";
    } else if (code <= 0x1f || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      continue;
    } else {
      normalized += char;
    }
  }
  return normalized;
}

/** Число видимых строк прокручиваемого контекста. */
const CONTEXT_WINDOW = 8;

/** Минимальная часть темы, нужная компоненту для раскраски рамки и тени. */
interface ThemeColors {
  fg(token: "border" | "dim", text: string): string;
}

/** Ширина, начиная с которой рамка с тенью помещается целиком. */
const MIN_FRAME_WIDTH = 4;

const FRAME = { topLeft: "╭", topRight: "╮", bottomLeft: "╰", bottomRight: "╯", horizontal: "─", vertical: "│" } as const;
const SHADOW = "░";

/**
 * Внутренняя ширина рамки: из полной ширины вычитаются тень (одна колонка)
 * и боковые стороны рамки; у́же `MIN_FRAME_WIDTH` рамки нет.
 */
function innerWidthFor(width: number): number {
  const frameWidth = width >= MIN_FRAME_WIDTH ? width - 1 : width;
  return Math.max(1, frameWidth - 2);
}

/** Дополняет строку пробелами до заданной видимой ширины. */
function padVisible(text: string, width: number): string {
  const pad = width - visibleWidth(text);
  return pad > 0 ? `${text}${" ".repeat(pad)}` : text;
}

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
  private submitting = false;
  private submitError: string | null = null;
  private pasteBuffer: string | null = null;
  private lastWidth = 80;
  private overlayHandle: OverlayHandle | null = null;
  private readonly questionId: string;
  private readonly question: QuestionRecord["question"];
  private readonly callbacks: TuiCallbacks;
  private readonly theme: ThemeColors;

  constructor(record: QuestionRecord, callbacks: TuiCallbacks, theme: ThemeColors) {
    this.questionId = record.question_id;
    this.question = record.question;
    this.callbacks = callbacks;
    this.theme = theme;
  }

  setOverlayHandle(handle: OverlayHandle): void {
    this.overlayHandle = handle;
  }

  invalidate(): void {}

  /** Сбрасывает недописанный paste при смене режима или закрытии overlay. */
  clearPasteBuffer(): void {
    this.pasteBuffer = null;
  }

  private insertNormalizedPaste(text: string): void {
    const normalized = normalizeFreeAnswerPaste(text);
    this.editorText += this.editorText.length === 0 ? normalized.trim() : normalized;
  }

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
    // В режиме вариантов тело paste игнорируется, но его маркеры и предел
    // размера обрабатываются так же, чтобы закрывающий маркер не стал вводом.
    if (this.pasteBuffer !== null) {
      const closing = data.indexOf("\x1b[201~");
      if (closing >= 0) {
        this.pasteBuffer = null;
        this.handleOptionsInput(data.slice(closing + 6));
      } else if (
        data === "\r" ||
        data === "\x03" ||
        data.startsWith("\x1b") ||
        this.pasteBuffer.length + data.length > 1024 * 1024
      ) {
        this.pasteBuffer = null;
        if (data === "\r" || data === "\x03" || data.startsWith("\x1b")) this.handleOptionsInput(data);
      } else {
        this.pasteBuffer += data;
      }
      return;
    }
    const opening = data.indexOf("\x1b[200~");
    if (opening >= 0) {
      this.handleOptionsInput(data.slice(0, opening));
      const rest = data.slice(opening + 6);
      if (rest === "\r" || rest === "\x03" || rest.startsWith("\x1b")) {
        this.handleOptionsInput(rest);
        return;
      }
      this.pasteBuffer = "";
      this.handleOptionsInput(rest);
      return;
    }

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
      if (this.submitting) return;
      if (this.selected === this.question.options.length) {
        this.mode = "editor";
        this.editorText = "";
        this.pasteBuffer = null;
        return;
      }
      const option = this.question.options[this.selected];
      this.submitting = true;
      this.submitError = null;
      void Promise.resolve()
        .then(() => this.callbacks.onAnswer({ kind: "option", optionId: option.id }))
        .catch((error) => {
          this.submitError = error instanceof Error ? error.message : String(error);
        })
        .finally(() => {
          this.submitting = false;
        });
      return;
    }
    if (matchesKey(data, "escape")) {
      // Escape в основном окне: скрыть overlay без done(null) (M-02-2).
      this.pasteBuffer = null;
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
    // Сначала собирается исходный текст paste; trim и нормализация выполняются
    // только при закрывающем маркере, unsafe chunk или переполнении.
    if (this.pasteBuffer !== null) {
      const closing = data.indexOf("\x1b[201~");
      if (closing >= 0) {
        this.insertNormalizedPaste(this.pasteBuffer + data.slice(0, closing));
        this.pasteBuffer = null;
        this.handleEditorInput(data.slice(closing + 6));
      } else if (data === "\r" || data === "\x03" || data.startsWith("\x1b")) {
        this.insertNormalizedPaste(this.pasteBuffer);
        this.pasteBuffer = null;
        this.handleEditorInput(data);
      } else {
        this.pasteBuffer += data;
        if (this.pasteBuffer.length > 1024 * 1024) {
          this.insertNormalizedPaste(this.pasteBuffer);
          this.pasteBuffer = null;
        }
      }
      return;
    }
    const opening = data.indexOf("\x1b[200~");
    if (opening >= 0) {
      this.handleEditorInput(data.slice(0, opening));
      const rest = data.slice(opening + 6);
      if (rest === "\r" || rest === "\x03" || rest.startsWith("\x1b")) {
        this.handleEditorInput(rest);
        return;
      }
      this.pasteBuffer = "";
      this.handleEditorInput(rest);
      return;
    }

    if (matchesKey(data, "escape")) {
      // Escape в редакторе: возврат к вариантам (M-02-1).
      this.mode = "options";
      this.pasteBuffer = null;
      return;
    }
    if (matchesKey(data, "enter")) {
      if (this.submitting) return;
      if (this.editorText.trim().length > 0) {
        const payload: AcceptPayload = { kind: "free", text: this.editorText.trim() };
        this.submitting = true;
        this.submitError = null;
        void Promise.resolve()
          .then(() => this.callbacks.onAnswer(payload))
          .catch((error) => {
            this.submitError = error instanceof Error ? error.message : String(error);
          })
          .finally(() => {
            this.submitting = false;
          });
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
    const lines = wrap(this.question.context, innerWidthFor(this.lastWidth));
    const maxScroll = Math.max(0, lines.length - CONTEXT_WINDOW);
    const next = this.contextScroll + direction * CONTEXT_WINDOW;
    this.contextScroll = Math.max(0, Math.min(maxScroll, next));
  }

  /**
   * Переносит содержимое по внутренней ширине рамки и заключает его в рамку
   * цвета `border` с псевдотенью цвета `dim` справа и снизу. Ширина каждой
   * итоговой строки не превышает `width`.
   */
  private buildLines(width: number): string[] {
    const innerWidth = innerWidthFor(width);
    const lines: string[] = [];
    const q = this.question;
    const push = (text: string): void => {
      lines.push(...wrap(text, innerWidth));
    };

    push(`Вопрос к пользователю — ${this.questionId}`);
    push(`Тема: ${q.topic}`);
    push(`Шаг: ${q.step}`);
    push(`Вопрос: ${q.question}`);
    lines.push("");

    push("Контекст:");
    const contextLines = wrap(q.context, innerWidth);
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
      lines.push(...this.renderEditorLines(innerWidth));
    } else {
      push("↑/↓ — выбор, Enter — подтвердить, Escape — скрыть");
    }
    if (this.submitError !== null) push(`не сохранено: ${this.submitError}`);

    return this.frame(lines, width);
  }

  /**
   * Окружает строки содержимого рамкой цвета `border` и добавляет псевдотень
   * цвета `dim`: колонку правее правой стороны и строку ниже нижней границы,
   * вне контура рамки. Ниже `MIN_FRAME_WIDTH` колонок рамка вырождается в
   * горизонтальные линии без тени.
   */
  private frame(content: string[], width: number): string[] {
    if (width < MIN_FRAME_WIDTH) {
      const rule = this.theme.fg("border", FRAME.horizontal.repeat(width));
      return content.map(() => rule);
    }
    // Одна колонка справа зарезервирована под тень.
    const innerWidth = innerWidthFor(width);
    const { vertical: side, horizontal: bar, topLeft, topRight, bottomLeft, bottomRight } = FRAME;
    const border = (text: string): string => this.theme.fg("border", text);
    const shadow = (text: string): string => this.theme.fg("dim", text);
    const shadowTail = shadow(SHADOW);
    const top = `${border(`${topLeft}${bar.repeat(innerWidth)}${topRight}`)}${shadowTail}`;
    const bottom = `${border(`${bottomLeft}${bar.repeat(innerWidth)}${bottomRight}`)}${shadowTail}`;
    const rows = content.map(
      (line) => `${border(side)}${padVisible(line, innerWidth)}${border(side)}${shadowTail}`,
    );
    // Строка тени ниже нижней границы, со сдвигом вправо, как у боковой тени.
    return [top, ...rows, bottom, ` ${shadow(SHADOW.repeat(width - 1))}`];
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
export function openTuiQuestion(
  ctx: ExtensionContext,
  record: QuestionRecord,
  opts?: {
    onSubmitAnswer?: (
      payload: TuiAnswerPayload,
      closeOverlay: (value: TuiOutcome) => void,
    ) => void | Promise<void>;
  },
): TuiSession {
  let finish: ((outcome: TuiOutcome) => void) | null = null;
  let doneFn: ((result: TuiOutcome) => void) | null = null;
  let component: AskUserTuiComponent | null = null;
  let handle: OverlayHandle | null = null;
  // Видимость, запрошенная до получения handle overlay (буфер до монтирования).
  let desiredVisible = true;
  let finished = false;

  const outcome = new Promise<TuiOutcome>((resolve) => {
    finish = resolve;
  });

  function finishOutcome(value: TuiOutcome): void {
    if (finished) return;
    finished = true;
    finish?.(value);
  }

  function closeOverlay(value: TuiOutcome): void {
    if (finished) return;
    component?.clearPasteBuffer();
    doneFn?.(value);
    finishOutcome(value);
  }

  const customPromise = ctx.ui.custom<TuiOutcome>(
    (_tui, theme, _keybindings, done) => {
      doneFn = done;
      component = new AskUserTuiComponent(
        record,
        {
          onAnswer: opts?.onSubmitAnswer
            ? (payload) => opts.onSubmitAnswer!(payload, closeOverlay)
            : (payload) => done({ kind: "answer", payload }),
          onError: (message) => done({ kind: "error", message }),
        },
        theme,
      );
      return component;
    },
    {
      overlay: true,
      // Диалог центрируется, занимает доступную ширину и не выше терминала,
      // чтобы рамка и тень помещались на экране (M-08).
      overlayOptions: { anchor: "center", width: "100%", maxHeight: "100%" },
      blocked: { kind: "question", message: `Вопрос ${record.question_id}` },
      onHandle: (overlayHandle) => {
        handle = overlayHandle;
        component?.setOverlayHandle(overlayHandle);
        if (!desiredVisible) overlayHandle.setHidden(true);
      },
    },
  );

  customPromise
    .then((result) => {
      component?.clearPasteBuffer();
      finishOutcome(normalizeDone(result));
    })
    .catch((error) => finishOutcome({ kind: "error", message: (error as Error).message }));

  return {
    outcome,
    close(value) {
      if (finished) return;
      closeOverlay(value);
    },
    setVisible(visible) {
      desiredVisible = visible;
      if (!visible) component?.clearPasteBuffer();
      if (!handle) return;
      handle.setHidden(!visible);
      if (visible) handle.focus();
    },
    isHidden() {
      return handle ? handle.isHidden() : !desiredVisible;
    },
    focus() {
      handle?.focus();
    },
  };
}
