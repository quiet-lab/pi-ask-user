/**
 * Фальшивый набор пакета TUI-FRAME (M-08).
 *
 * Проверяет рамку и псевдотень видимого TUI-overlay через публичные границы:
 * собранный пакет получает TUI-двойник с маркирующей темой, тест читает
 * отрисованные строки и подаёт клавиши. Внутренние модули `src/` и `dist/`
 * не импортируются.
 */

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CURSOR_MARKER, visibleWidth } from "@earendil-works/pi-tui";
import { createExtensionApiDouble } from "../drivers/extension-api.mjs";
import { loadBuiltExtension } from "../drivers/loader.mjs";
import { ROOT } from "../drivers/paths.mjs";
import { createSessionDouble } from "../drivers/session.mjs";
import { THEME_MARKERS, createTuiDouble, createTuiUiDouble, stripThemeMarks } from "../drivers/tui.mjs";

const { defaultExport } = await loadBuiltExtension(ROOT);

const ENV_KEYS = ["PI_ASK_USER_STATE_DIR", "PI_COORDINATOR_TASK_DIR", "PI_COORDINATOR_TASK", "HERDR_WORKSPACE_ID", "HERDR_TAB_ID", "HERDR_PANE_ID", "HOME"];
const PAGE_DOWN = "\u001b[6~";
const PAGE_UP = "\u001b[5~";

async function withStateDir(fn) {
  const saved = {};
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  const stateDir = mkdtempSync(join(tmpdir(), "pi-ask-user-frame-"));
  try {
    for (const key of ENV_KEYS) delete process.env[key];
    process.env.PI_ASK_USER_STATE_DIR = stateDir;
    return await fn(stateDir);
  } finally {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

function longContext(lines = 40) {
  return Array.from({ length: lines }, (_, index) => `Строка контекста номер ${index + 1}. Достаточно длинное пояснение, чтобы переносить её.`).join("\n");
}

function params(overrides = {}) {
  return {
    question_id: "q-frame",
    topic: "Рамка и тень диалога вопроса к пользователю",
    step: "Реализация M-08 в фальшивом наборе",
    context: longContext(),
    docs: "По документам: docs/tui.md, design.md и delta spec",
    question: "Какой вариант использовать в рамке диалога?",
    options: [
      { id: "first", label: "Первый вариант с длинной подписью", consequence: "Переживёт перезапуск процесса и остаётся в состоянии задачи", recommended: true },
      { id: "second", label: "Второй вариант", consequence: "Не переживёт перезапуск, но короче", recommended: false },
      { id: "third", label: "Третий вариант", consequence: "Явный файл решения в каталоге задачи", recommended: false },
    ],
    ...overrides,
  };
}

/** Открывает TUI-вопрос на заданной ширине и дожидается создания overlay. */
async function openTui(question, width) {
  const cwd = mkdtempSync(join(tmpdir(), "cwd-"));
  const env = createTuiDouble({ width, height: 60 });
  const ui = createTuiUiDouble(env);
  const api = createExtensionApiDouble({ mode: "tui", cwd, ui, sessionManager: createSessionDouble({ cwd }) });
  defaultExport(api);
  const invoke = api.invokeTool("ask_user", question);
  await Promise.resolve();
  await Promise.resolve();
  return { api, env, ui, invoke };
}

/** Видимый текст строк без маркировки темы. */
function plain(lines) {
  return lines.map(stripThemeMarks);
}

/** Текст внутри боковых сторон рамки (без темы и CURSOR_MARKER), без пробелов. */
function innerText(lines) {
  return plain(lines)
    .map((line) => line.split(CURSOR_MARKER).join(""))
    .filter((line) => line.startsWith("│") && line.endsWith("│░"))
    .map((line) => line.slice(1, -2))
    .join("")
    .replace(/[ \n]/g, "");
}

function hasText(lines, text) {
  return innerText(lines).includes(text.replace(/[ \n]/g, ""));
}

function linesExceed(lines, width, label) {
  return plain(lines).filter((line) => visibleWidth(line) > width).map((line) => `${label}: «${line}» (${visibleWidth(line)} > ${width})`);
}

/**
 * Проверяет геометрию рамки: замкнутый контур, боковые стороны у каждой
 * строки содержимого и тень правее/ниже контура. Возвращает разобранные части.
 */
function assertFrame(lines, width, label = "") {
  const raw = lines;
  const text = plain(lines);
  assert.ok(raw.length >= 4, `${label}: рамка с тенью содержит минимум 4 строки, получено ${raw.length}`);
  const frameWidth = width - 1;
  const innerWidth = frameWidth - 2;
  const top = `╭${"─".repeat(innerWidth)}╮░`;
  const bottom = `╰${"─".repeat(innerWidth)}╯░`;
  assert.equal(text[0], top, `${label}: верхняя граница с углами и тенью справа`);
  assert.equal(text[raw.length - 2], bottom, `${label}: нижняя граница с углами и тенью справа`);
  assert.equal(text[raw.length - 1], ` ${"░".repeat(width - 1)}`, `${label}: строка тени ниже нижней границы, вне контура`);
  for (let index = 1; index < raw.length - 2; index += 1) {
    assert.ok(text[index].startsWith("│"), `${label}: строка ${index} начинается левой боковой стороной`);
    assert.ok(text[index].endsWith("│░"), `${label}: строка ${index} заканчивается правой боковой стороной и тенью`);
  }
  const tooWide = linesExceed(lines, width, label);
  assert.deepEqual(tooWide, [], `${label}: ни одна строка не превышает ширину ${width}`);
  return { raw, text, innerWidth };
}

/** Проверяет, что рамка окрашена токеном `border`, а тень — токеном `dim`. */
function assertFrameColors({ raw, text }) {
  const { open: borderOpen, close: borderClose } = THEME_MARKERS.border;
  const { open: dimOpen, close: dimClose } = THEME_MARKERS.dim;
  for (let index = 0; index < raw.length; index += 1) {
    const line = raw[index];
    const visible = text[index];
    // Части строки, окрашенные `border`, после снятия маркировки состоят только из символов рамки.
    const borderParts = line.split(borderClose).map((part) => part.split(borderOpen).pop()).slice(0, -1);
    for (const part of borderParts) {
      assert.ok(part.length > 0 && /^[╭╮╰╯─│]+$/.test(part), `строка ${index}: токен border окрашивает только рамку, получено «${part}»`);
    }
    assert.ok(borderParts.join("").length === (visible.match(/[╭╮╰╯─│]/g) ?? []).length, `строка ${index}: вся рамка окрашена токеном border`);
    const dimParts = line.split(dimClose).map((part) => part.split(dimOpen).pop()).slice(0, -1);
    for (const part of dimParts) {
      assert.ok(part.length > 0 && /^░+$/.test(part), `строка ${index}: токен dim окрашивает только тень, получено «${part}»`);
    }
    assert.equal(dimParts.join("").length, (visible.match(/░/g) ?? []).length, `строка ${index}: вся тень окрашена токеном dim`);
  }
}

test("M-08-1 (tui): рамка цвета border, тень цвета dim и перенос на ширинах 20/40/80/200", async () => {
  await withStateDir(async () => {
    for (const width of [20, 40, 80, 200]) {
      const question = params({ question_id: `q-frame-${width}` });
      const { env, invoke, ui } = await openTui(question, width);
      const label = `ширина ${width}`;
      const parts = assertFrame(env.buffer(), width, label);
      assertFrameColors(parts);
      const { raw, innerWidth } = parts;

      // Токены темы использованы именно для рамки и тени.
      const tokens = new Set(env.theme.painted.map((entry) => entry.token));
      assert.ok(tokens.has("border"), `${label}: рамка окрашена токеном темы border`);
      assert.ok(tokens.has("dim"), `${label}: тень окрашена токеном темы dim`);
      for (const entry of env.theme.painted) {
        const chars = stripThemeMarks(entry.text);
        assert.ok(chars.length > 0, `${label}: тема не окрашивает пустой текст`);
        if (entry.token === "border") assert.match(chars, /^[╭╮╰╯─│]+$/, `${label}: border — только рамка`);
        if (entry.token === "dim") assert.match(chars, /^░+$/, `${label}: dim — только тень`);
      }

      // Тень не занимает позиции текста, а содержимое перенесено, но не усечено.
      const lines = plain(env.buffer());
      for (const line of lines.slice(1, -2)) {
        assert.equal(line.length - 3, innerWidth, `${label}: содержимое занимает внутреннюю ширину`);
      }
      const visible = env.buffer();
      assert.ok(hasText(visible, `Вопрос: ${question.question}`), `${label}: вопрос присутствует целиком`);
      assert.ok(hasText(visible, question.options[0].label + " — " + question.options[0].consequence), `${label}: вариант с последствием присутствует целиком`);
      assert.ok(hasText(visible, "↑/↓ — выбор, Enter — подтвердить, Escape — скрыть"), `${label}: подсказка присутствует целиком`);
      assert.ok(hasText(visible, `Тема: ${question.topic}`), `${label}: тема присутствует целиком`);
      assert.ok(hasText(visible, "Строка контекста номер 1."), `${label}: начало контекста видно`);

      // Весь длинный контекст доступен через прокрутку; рамка остаётся замкнутой.
      let seenLast = false;
      let previous = innerText(env.buffer());
      for (let step = 0; step < 60 && !seenLast; step += 1) {
        env.pressKey(PAGE_DOWN);
        const scrolled = env.buffer();
        assertFrame(scrolled, width, `${label} после PageDown ${step + 1}`);
        const current = innerText(scrolled);
        assert.notEqual(current, previous, `${label}: после PageDown виден другой фрагмент (шаг ${step + 1})`);
        previous = current;
        seenLast = hasText(scrolled, "Строка контекста номер 40.");
      }
      assert.ok(seenLast, `${label}: хвост контекста достигается прокруткой`);
      env.pressKey(PAGE_UP);
      const back = env.buffer();
      assertFrame(back, width, `${label} после PageUp`);
      assert.ok(!hasText(back, "Строка контекста номер 40."), `${label}: после PageUp виден более ранний фрагмент`);

      // Тень не занимает позиции текста: вариант выбирается клавишей Enter.
      env.pressKey("\r");
      const { result } = await invoke;
      assert.equal(result.structuredContent.status, "answered", label);
      assert.equal(result.structuredContent.answer.option_id, "first", label);

      // overlay центрируется и ограничивается по высоте терминала (overlayOptions).
      const custom = ui.calls.filter((call) => call.kind === "custom").at(-1);
      assert.equal(custom.options.overlay, true, `${label}: диалог открывается как overlay`);
      assert.equal(custom.options.overlayOptions?.anchor, "center", `${label}: overlay центрирован`);
      assert.notEqual(custom.options.overlayOptions?.maxHeight, undefined, `${label}: высота overlay ограничена`);
    }
  });
});

test("M-08-2 (tui): прокрутка, редактор и курсор внутри рамки, тень вне позиций текста", async () => {
  await withStateDir(async () => {
    const width = 40;
    // Короткие строки контекста: каждая занимает одну строку рамки.
    const question = params({
      context: Array.from({ length: 40 }, (_, index) => `Строка контекста номер ${index + 1}.`).join("\n"),
    });
    const { env, invoke } = await openTui(question, width);
    const before = env.buffer();
    assertFrame(before, width, "до прокрутки");
    assert.ok(hasText(before, "Строка контекста номер 1."), "начало контекста видно");
    assert.ok(!hasText(before, "Строка контекста номер 9."), "девятая строка скрыта до прокрутки");

    env.pressKey(PAGE_DOWN);
    const after = env.buffer();
    assertFrame(after, width, "после PageDown");
    assert.ok(hasText(after, "Строка контекста номер 9."), "после PageDown виден другой фрагмент");
    assert.ok(!hasText(after, "Строка контекста номер 1."), "после PageDown начало скрыто");

    // Варианты остаются доступны после прокрутки.
    assert.ok(hasText(after, "1. Первый вариант с длинной подписью"), "варианты доступны после прокрутки");
    env.pressKey("j");
    const moved = env.buffer();
    assertFrame(moved, width, "после j");
    const marked = plain(moved).filter((line) => line.slice(1, -2).trimStart().startsWith("→ "));
    assert.equal(marked.length, 1, "ровно одна строка с маркером выбора");
    assert.ok(marked[0].includes("2. Второй вариант"), "маркер выбора переместился на второй вариант");

    // Открыть редактор свободного ответа и ввести длинный текст.
    env.pressKey("j");
    env.pressKey("j");
    env.pressKey("\r");
    const editor = env.buffer();
    assertFrame(editor, width, "редактор");
    assert.ok(hasText(editor, "Свободный ответ (Enter — подтвердить, Escape — к вариантам):"), "приглашение редактора внутри рамки");

    const typed = "Свой вариант ответа, который длиннее внутренней ширины рамки и переносится";
    for (const char of typed) env.pressKey(char);
    const filled = env.buffer();
    const parts = assertFrame(filled, width, "редактор с текстом");
    // Весь текст присутствует и не усечён.
    assert.ok(hasText(filled, typed), "введённый текст присутствует целиком");
    // Курсор ввода внутри рамки, в конце введённого текста.
    const cursorRows = filled.map((line, index) => (line.includes(CURSOR_MARKER) ? index : -1)).filter((index) => index >= 0);
    assert.equal(cursorRows.length, 1, "курсор ввода ровно один");
    const cursorLine = filled[cursorRows[0]];
    const beforeCursor = stripThemeMarks(cursorLine.split(CURSOR_MARKER)[0]);
    assert.ok(beforeCursor.startsWith("│"), "курсор правее левой боковой стороны");
    const cursorOffset = visibleWidth(beforeCursor);
    assert.ok(cursorOffset >= 1 && cursorOffset <= parts.innerWidth, `курсор внутри рамки (колонка ${cursorOffset} из ${parts.innerWidth})`);
    assert.ok(plain([filled[cursorRows[0]]])[0].endsWith("│░"), "строка с курсором заканчивается правой стороной и тенью");

    // Тень не занимает позиции текста вопроса, вариантов и подсказок редактора.
    const shadowFree = plain(filled).slice(1, -2).map((line) => line.slice(1, -2).trimEnd());
    for (const line of shadowFree) {
      assert.ok(!line.includes("░"), "внутри рамки нет символов тени");
    }
    assert.ok(shadowFree.some((line) => line.includes("> ")), "строка ввода внутри рамки");
    assert.ok(hasText(filled, "Enter — подтвердить, Escape — к вариантам"), "подсказка редактора внутри рамки");

    env.pressKey("\r");
    const { result } = await invoke;
    assert.equal(result.structuredContent.status, "answered");
    assert.equal(result.structuredContent.answer.text, typed);
  });
});

test("M-08-3 (tui): ширина 20 — длинные слова без пробелов переносятся без усечения", async () => {
  await withStateDir(async () => {
    const width = 20;
    const longWord = "оченьбезпробеловдлинноеслово";
    const question = params({
      context: `Кириллица и ${longWord}продолжение. Ещё одно слово.`,
      docs: `По документам: https://example.invalid/${longWord}`,
      question: `Проверка ${longWord} в вопросе?`,
      options: [
        { id: "a", label: longWord, consequence: "Последствие варианта", recommended: true },
        { id: "b", label: "Обычный вариант", consequence: longWord, recommended: false },
      ],
    });
    const { env, invoke } = await openTui(question, width);
    const lines = env.buffer();
    const parts = assertFrame(lines, width, "ширина 20");
    assertFrameColors(parts);
    assert.equal(parts.innerWidth, 17, "внутренняя ширина рамки на терминале 20");

    const text = innerText(lines);
    assert.ok(text.includes(longWord), "длинное слово без пробелов присутствует целиком");
    assert.ok(text.includes(longWord + "продолжение."), "слово с продолжением перенесено без усечения");
    assert.ok(text.includes(`https://example.invalid/${longWord}`), "длинный URL перенесён без усечения");
    assert.ok(text.includes(`Проверка${longWord}ввопросе?`), `вопрос с длинным словом не усечён: ${text.slice(0, 300)}`);
    assert.ok(
      text.includes(`2.Обычныйвариант—${longWord}`),
      `последствие варианта перенесено без усечения: ${text.slice(-400)}`,
    );

    // Углы и тень остаются видимыми справа и снизу; символы тени отличны от рамки и текста.
    const plainLines = plain(lines);
    assert.ok(plainLines[0].includes("╭") && plainLines[0].includes("╮"), "верхние углы видны");
    assert.ok(plainLines.at(-2).includes("╰") && plainLines.at(-2).includes("╯"), "нижние углы видны");
    assert.ok(plainLines.at(-1).trimEnd().length > 0 && plainLines.at(-1).includes("░"), "тень ниже рамки видна");
    assert.ok(plainLines.every((line) => line.at(-1) === "░"), "тень правее рамки видна в каждой строке");
    assert.deepEqual(linesExceed(lines, width, "ширина 20"), [], "ни одна строка не шире 20");
    assert.ok(!text.includes("░"), "тень не занимает позиции текста");

    // Вариант выбирается, рамка остаётся замкнутой.
    env.pressKey("j");
    assertFrame(env.buffer(), width, "после j");
    env.pressKey("\r");
    const { result } = await invoke;
    assert.equal(result.structuredContent.status, "answered");
    assert.equal(result.structuredContent.answer.option_id, "b");
  });
});
