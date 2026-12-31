/**
 * Фальшивый набор пакета MODES (M-01…M-05).
 *
 * Проверяет интерактивный контур `execute()` через публичные границы: TUI
 * overlay (рендер на разных ширинах, клавиши, фокус, прокрутку, Escape,
 * свободный ответ, повторное открытие, статус/виджет) и штатные RPC-диалоги
 * (select/input с `blockedKind`, сопоставление строк, cancel). Внутренние
 * модули `src/` не импортируются.
 */

import assert from "node:assert/strict";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CURSOR_MARKER, visibleWidth } from "@earendil-works/pi-tui";
import { createExtensionApiDouble, createToolContextDouble } from "../drivers/extension-api.mjs";
import { installClockDoubles } from "../drivers/clocks.mjs";
import { loadBuiltExtension } from "../drivers/loader.mjs";
import { ROOT } from "../drivers/paths.mjs";
import { createRpcUiDouble } from "../drivers/rpc.mjs";
import { createSessionDouble } from "../drivers/session.mjs";
import { createTuiDouble, createTuiUiDouble, stripThemeMarks } from "../drivers/tui.mjs";

const { defaultExport } = await loadBuiltExtension(ROOT);

const ENV_KEYS = [
  "PI_ASK_USER_STATE_DIR",
  "PI_COORDINATOR_TASK_DIR",
  "PI_COORDINATOR_TASK",
  "HERDR_WORKSPACE_ID",
  "HERDR_TAB_ID",
  "HERDR_PANE_ID",
  "HOME",
];

async function withEnv(overrides, fn) {
  const saved = {};
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  try {
    for (const key of ENV_KEYS) {
      if (overrides[key] === undefined) delete process.env[key];
      else process.env[key] = overrides[key];
    }
    return await fn();
  } finally {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

function tempDir(prefix = "pi-ask-user-modes-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

function validParams(overrides = {}) {
  return {
    question_id: "q-modes",
    topic: "Хранение решения",
    step: "Подготовка реализации",
    context: "Первая строка контекста.\nВторая строка контекста без сокращения.",
    docs: "По документам: найденное решение отсутствует.",
    question: "Какой вариант использовать?",
    options: [
      { id: "task-state", label: "Сохранить в состоянии задачи", consequence: "Переживёт перезапуск", recommended: true },
      { id: "session-only", label: "Сохранить только в сессии", consequence: "Не переживёт перезапуск", recommended: false },
      { id: "file-only", label: "Сохранить в файле", consequence: "Явный файл решения", recommended: false },
    ],
    ...overrides,
  };
}

/** Запускает TUI-вопрос и дожидается создания overlay. */
/**
 * Текст между боковыми сторонами рамки (M-08): строка содержимого начинается
 * левой стороной `│` и заканчивается правой стороной с тенью `│░`.
 */
function insideFrame(line) {
  const plain = stripThemeMarks(line);
  if (!plain.startsWith("│") || !plain.endsWith("│░")) return null;
  // Строка имеет вид `│` + inner + `│` + `░`: справа отсекаются ровно два
  // символа, иначе теряется последний видимый символ содержимого.
  return plain.slice(1, -2);
}

async function openTui(stateDir, params = validParams(), options = {}) {  const cwd = tempDir("cwd-");
  const env = createTuiDouble({ width: options.width ?? 80, height: options.height ?? 40 });
  const ui = createTuiUiDouble(env);
  const api = createExtensionApiDouble({
    mode: "tui",
    cwd,
    ui,
    sessionManager: options.sessionManager ?? createSessionDouble({ cwd }),
  });
  defaultExport(api);
  const invoke = api.invokeTool("ask_user", params, options.invoke ?? {});
  await Promise.resolve();
  await Promise.resolve();
  return { api, env, ui, invoke };
}

test("M-08: insideFrame возвращает содержимое без потери последнего видимого символа", () => {
  // Строка рамки имеет вид `│` + inner + `│` + `░`: помощник обязан отсекать
  // ровно два правых символа, иначе рендер-проверки теряют последний символ.
  for (const inner of ["Вариант 1", "x", "Свободный ответ: да", "  1. Сохранить в состоянии задачи"]) {
    assert.equal(insideFrame(`│${inner}│░`), inner);
  }
  assert.equal(insideFrame("без рамки"), null);
});

test("M-01-2 / M-02-3 (tui): рендер помещается в видимую ширину и рекомендация выбирается первой", async () => {
  for (const width of [20, 40, 80, 200]) {
    const stateDir = tempDir();
    await withEnv({ PI_ASK_USER_STATE_DIR: stateDir }, async () => {
      const { env, invoke } = await openTui(stateDir, validParams(), { width });
      const lines = env.buffer();
      assert.ok(lines.length > 0, `ширина ${width}: рендер не пуст`);
      for (const line of lines) {
        assert.ok(visibleWidth(line) <= width, `ширина ${width}: строка «${line}» шире видимой`);
      }
      // Рекомендация первая — Enter подтверждает первый (рекомендованный) вариант.
      env.pressKey("\r");
      const { result } = await invoke;
      assert.equal(result.structuredContent.status, "answered");
      assert.equal(result.structuredContent.answer.option_id, "task-state");
    });
  }
});

test("M-01-4 / M-01-6 (tui): Unicode-ширина, фокус и CURSOR_MARKER в редакторе", async () => {
  const stateDir = tempDir();
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir }, async () => {
    const params = validParams({
      context: "Кириллица и CJK: 漢字テスト 🐕 пример. Эмодзи и широкие символы не ломают разметку.",
    });
    const { env, invoke } = await openTui(stateDir, params, { width: 40 });
    const lines = env.buffer();
    for (const line of lines) {
      assert.ok(visibleWidth(line) <= 40, `строка «${line}» шире 40`);
    }
    // Компонент в фокусе после показа overlay.
    assert.equal(env.overlays[0].handle.isFocused(), true);
    assert.equal(env.tui.getFocused(), env.overlays[0].component);

    // Перейти к свободному ответу (последний пункт) и открыть редактор.
    for (let index = 0; index < params.options.length; index += 1) env.pressKey("j");
    env.pressKey("\r");
    const editorLines = env.buffer().join("\n");
    assert.match(editorLines, /Свободный ответ \(Enter/);
    // При фокусе редактора для IME ставится CURSOR_MARKER.
    assert.ok(editorLines.includes(CURSOR_MARKER), "CURSOR_MARKER присутствует");

    // Завершить свободным ответом.
    for (const char of "да") env.pressKey(char);
    env.pressKey("\r");
    const { result } = await invoke;
    assert.equal(result.structuredContent.status, "answered");
    assert.equal(result.structuredContent.answer.text, "да");
  });
});

test("M-01-3 (tui): прокрутка длинного контекста PageUp/PageDown", async () => {
  const stateDir = tempDir();
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir }, async () => {
    const context = Array.from({ length: 40 }, (_, index) => `Строка контекста номер ${index + 1}.`).join("\n");
    const { env, invoke } = await openTui(stateDir, validParams({ context }), { width: 60 });

    let lines = env.buffer().join("\n");
    assert.match(lines, /Строка контекста номер 1\./);
    assert.ok(!lines.includes("Строка контекста номер 40."), "хвост контекста не виден сразу");

    env.pressKey("\u001b[6~"); // PageDown
    lines = env.buffer().join("\n");
    assert.ok(lines.includes("Строка контекста номер 9."), "после PageDown виден более поздний фрагмент");

    for (let index = 0; index < 8; index += 1) env.pressKey("\u001b[6~");
    lines = env.buffer().join("\n");
    assert.ok(lines.includes("Строка контекста номер 40."), "в конце прокрутки виден хвост");

    env.pressKey("\u001b[5~"); // PageUp
    lines = env.buffer().join("\n");
    assert.ok(!lines.includes("Строка контекста номер 40."), "после PageUp хвост снова скрыт");

    // Завершить ответом, чтобы не оставить зависший вызов.
    env.pressKey("\r");
    await invoke;
  });
});

test("M-01-1 (tui): клавиши выбора ↑/↓, j/k и цифры", async () => {
  const stateDir = tempDir();
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir }, async () => {
    const { env, invoke } = await openTui(stateDir, validParams());

    // Строки вариантов ищутся внутри рамки; маркер выбора стоит в начале строки варианта.
    const markerFor = (inner) => inner.startsWith("→ ");
    const optionsLines = () =>
      env
        .buffer()
        .map(insideFrame)
        .filter((inner) => inner !== null && /^(→ |  )\d\. /.test(inner));

    // Начальный выбор — первый вариант.
    assert.equal(optionsLines().filter(markerFor).length, 1);
    assert.match(optionsLines().find(markerFor), /1\. Сохранить в состоянии задачи/);

    // ↓ и j сдвигают выбор вниз.
    env.pressKey("\u001b[B");
    assert.match(optionsLines().find(markerFor), /2\. Сохранить только в сессии/);
    env.pressKey("j");
    assert.match(optionsLines().find(markerFor), /3\. Сохранить в файле/);
    // k возвращает вверх.
    env.pressKey("k");
    assert.match(optionsLines().find(markerFor), /2\. Сохранить только в сессии/);

    // Цифра 3 выбирает третий вариант.
    env.pressKey("3");
    assert.match(optionsLines().find(markerFor), /3\. Сохранить в файле/);

    env.pressKey("\r");
    const { result } = await invoke;
    assert.equal(result.structuredContent.status, "answered");
    assert.equal(result.structuredContent.answer.option_id, "file-only");
  });
});

test("M-02-1 / M-02-2 (tui): Escape в редакторе возвращает к вариантам, Escape в основном окне скрывает overlay", async () => {
  const stateDir = tempDir();
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir }, async () => {
    const { api, env, invoke } = await openTui(stateDir, validParams());

    // Перейти к свободному ответу и открыть редактор.
    for (let index = 0; index < validParams().options.length; index += 1) env.pressKey("j");
    env.pressKey("\r");
    assert.match(env.buffer().join("\n"), /Свободный ответ \(Enter/);

    // Escape в редакторе возвращает к вариантам без ответа.
    env.pressKey("\u001b");
    assert.match(env.buffer().join("\n"), /↑\/↓ — выбор, Enter — подтвердить/);
    assert.ok(!env.buffer().join("\n").includes("Свободный ответ (Enter"), "редактор закрыт");

    // Escape в основном окне скрывает overlay без done: вызов остаётся активным.
    env.pressKey("\u001b");
    assert.equal(env.overlays[0].handle.isHidden(), true);
    let settled = false;
    invoke.finally(() => {
      settled = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(settled, false, "вызов не завершён после скрытия overlay");

    // Повторное открытие через /ask-user open восстанавливает видимость.
    const command = api.commands.get("ask-user");
    await command.handler("open", createToolContextDouble(api));
    assert.equal(env.overlays[0].handle.isHidden(), false);

    // Завершить вызов: выбор всё ещё на «Свободный ответ», поэтому вернуться
    // к первому варианту и подтвердить его (Enter иначе откроет редактор).
    env.pressKey("1");
    env.pressKey("\r");
    const { result } = await invoke;
    assert.equal(result.structuredContent.status, "answered");
    assert.equal(result.structuredContent.answer.option_id, "task-state");
  });
});

test("M-02-2 / M-05-8 (tui): /ask-user open и shortcut повторно открывают скрытый overlay", async () => {
  const stateDir = tempDir();
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir }, async () => {
    const cwd = tempDir("cwd-");
    const env = createTuiDouble({ width: 80, height: 40 });
    const ui = createTuiUiDouble(env);
    const api = createExtensionApiDouble({ mode: "tui", cwd, ui, sessionManager: createSessionDouble({ cwd }) });
    defaultExport(api);
    const invoke = api.invokeTool("ask_user", validParams());
    await Promise.resolve();
    await Promise.resolve();

    env.pressKey("\u001b");
    assert.equal(env.overlays[0].handle.isHidden(), true);

    const command = api.commands.get("ask-user");
    assert.ok(command, "команда ask-user зарегистрирована");
    await command.handler("open", createToolContextDouble(api));
    assert.equal(env.overlays[0].handle.isHidden(), false);

    env.pressKey("\u001b");
    assert.equal(env.overlays[0].handle.isHidden(), true);

    const shortcut = api.shortcuts.get("ctrl+g");
    assert.ok(shortcut, "shortcut ctrl+g зарегистрирован");
    shortcut.handler(createToolContextDouble(api));
    assert.equal(env.overlays[0].handle.isHidden(), false);

    env.pressKey("\r");
    const { result } = await invoke;
    assert.equal(result.structuredContent.status, "answered");
  });
});

test("M-05-2 (tui): статус и виджет ожидания появляются и снимаются", async () => {
  const stateDir = tempDir();
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir }, async () => {
    const { env, ui, invoke } = await openTui(stateDir, validParams());

    assert.ok(ui.getStatuses().has("ask_user"), "статус ожидания установлен");
    assert.ok(typeof ui.getStatuses().get("ask_user") === "string");
    assert.ok(ui.getWidgets().has("ask_user"), "виджет ожидания установлен");

    env.pressKey("\r");
    const { result } = await invoke;
    assert.equal(result.structuredContent.status, "answered");

    assert.equal(ui.getStatuses().get("ask_user"), undefined, "статус снят после ответа");
    assert.equal(ui.getWidgets().get("ask_user"), undefined, "виджет снят после ответа");
  });
});

test("M-01-5 (tui): пустой свободный ответ не принимается, непустой — принимается", async () => {
  const stateDir = tempDir();
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir }, async () => {
    const { env, invoke } = await openTui(stateDir, validParams());
    for (let index = 0; index < validParams().options.length; index += 1) env.pressKey("j");
    env.pressKey("\r");
    assert.match(env.buffer().join("\n"), /Свободный ответ \(Enter/);

    // Пустой ответ: редактор остаётся открытым, вопрос не завершён.
    env.pressKey("\r");
    assert.match(env.buffer().join("\n"), /Свободный ответ \(Enter/);
    let settled = false;
    invoke.finally(() => {
      settled = true;
    });
    await Promise.resolve();
    assert.equal(settled, false, "пустой ответ не завершает вызов");

    // Непустой ответ.
    for (const char of "свой вариант") env.pressKey(char);
    env.pressKey("\r");
    const { result } = await invoke;
    assert.equal(result.structuredContent.status, "answered");
    assert.equal(result.structuredContent.answer.text, "свой вариант");
  });
});

test("M-03-1 (tui): abort по AbortSignal закрывает overlay и оставляет вопрос ожидающим", async () => {
  const stateDir = tempDir();
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir }, async () => {
    const controller = new AbortController();
    const { env, invoke } = await openTui(stateDir, validParams(), {
      invoke: { signal: controller.signal },
    });

    controller.abort();
    const { result } = await invoke;
    assert.equal(result.structuredContent.status, "aborted");
    assert.ok(!existsSync(join(stateDir, "resolutions", "q-modes.json")), "ответ не записан");
    assert.ok(existsSync(join(stateDir, "pending.json")), "вопрос остаётся ожидающим");
  });
});

test("M-03-3 (tui): ошибка компонента возвращает error и оставляет вопрос ожидающим", async () => {
  const stateDir = tempDir();
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir }, async () => {
    const cwd = tempDir("cwd-");
    const env = createTuiDouble({ width: 80, height: 40 });
    const ui = createTuiUiDouble(env);
    ui.custom = () => Promise.reject(new Error("компонент упал"));
    const api = createExtensionApiDouble({ mode: "tui", cwd, ui, sessionManager: createSessionDouble({ cwd }) });
    defaultExport(api);

    const { result } = await api.invokeTool("ask_user", validParams());
    assert.equal(result.structuredContent.status, "error");
    assert.match(result.content[0].text, /компонент упал/);
    assert.ok(!existsSync(join(stateDir, "resolutions", "q-modes.json")), "ответ не записан");
    assert.ok(existsSync(join(stateDir, "pending.json")), "вопрос остаётся ожидающим");
  });
});

test("M-04 (rpc): select/input с blockedKind и без timeout/custom/editor", async () => {
  const stateDir = tempDir();
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir }, async () => {
    const cwd = tempDir("cwd-");
    const rpc = createRpcUiDouble();
    const api = createExtensionApiDouble({ mode: "rpc", cwd, ui: rpc, sessionManager: createSessionDouble({ cwd }) });
    defaultExport(api);

    const invoke = api.invokeTool("ask_user", validParams());
    await Promise.resolve();

    assert.equal(rpc.pendingCount(), 1);
    const request = rpc.requests[0];
    assert.equal(request.kind, "select");
    assert.equal(request.blockedKind, "question");
    assert.equal(request.timeout, undefined);
    assert.deepEqual(
      request.options,
      [
        "1. Сохранить в состоянии задачи — Переживёт перезапуск",
        "2. Сохранить только в сессии — Не переживёт перезапуск",
        "3. Сохранить в файле — Явный файл решения",
        "Свободный ответ",
      ],
    );
    assert.equal(rpc.calls.filter((call) => call.kind === "custom").length, 0);
    assert.equal(rpc.calls.filter((call) => call.kind === "editor").length, 0);

    // Ответ вариантом по точной строке.
    rpc.respond("2. Сохранить только в сессии — Не переживёт перезапуск");
    const { result } = await invoke;
    assert.equal(result.structuredContent.status, "answered");
    assert.equal(result.structuredContent.answer.option_id, "session-only");
  });
});

test("M-04-3 / M-04-5 (rpc): свободный ответ через select+input, пустой ввод повторяет запрос", async () => {
  const stateDir = tempDir();
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir }, async () => {
    const cwd = tempDir("cwd-");
    const rpc = createRpcUiDouble();
    const api = createExtensionApiDouble({ mode: "rpc", cwd, ui: rpc, sessionManager: createSessionDouble({ cwd }) });
    defaultExport(api);

    const invoke = api.invokeTool("ask_user", validParams());
    await Promise.resolve();

    rpc.respond("Свободный ответ");
    await Promise.resolve();
    assert.equal(rpc.pendingCount(), 1, "запрошен свободный ввод");
    assert.equal(rpc.requests[1].kind, "input");
    assert.equal(rpc.requests[1].blockedKind, "question");

    // Пустой ввод отклоняется и повторяет запрос.
    rpc.respond("");
    await Promise.resolve();
    assert.equal(rpc.pendingCount(), 1, "пустой ввод повторяет запрос");
    assert.equal(rpc.requests[2].kind, "input");

    rpc.respond("свободный текст");
    const { result } = await invoke;
    assert.equal(result.structuredContent.status, "answered");
    assert.equal(result.structuredContent.answer.text, "свободный текст");
  });
});

test("M-04-4 (rpc): cancel без значения даёт aborted и оставляет вопрос ожидающим", async () => {
  const stateDir = tempDir();
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir }, async () => {
    const cwd = tempDir("cwd-");
    const rpc = createRpcUiDouble();
    const api = createExtensionApiDouble({ mode: "rpc", cwd, ui: rpc, sessionManager: createSessionDouble({ cwd }) });
    defaultExport(api);

    const invoke = api.invokeTool("ask_user", validParams());
    await Promise.resolve();
    rpc.cancel();

    const { result } = await invoke;
    assert.equal(result.structuredContent.status, "aborted");
    assert.ok(!existsSync(join(stateDir, "resolutions", "q-modes.json")), "ответ не записан");
    assert.ok(existsSync(join(stateDir, "pending.json")), "вопрос остаётся ожидающим");
  });
});

test("M-05-1 (rpc): совпадающие подписи вариантов различаются номером и сопоставляются точно", async () => {
  const stateDir = tempDir();
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir }, async () => {
    const cwd = tempDir("cwd-");
    const rpc = createRpcUiDouble();
    const api = createExtensionApiDouble({ mode: "rpc", cwd, ui: rpc, sessionManager: createSessionDouble({ cwd }) });
    defaultExport(api);

    const params = validParams({
      options: [
        { id: "a", label: "Одинаково", consequence: "X", recommended: true },
        { id: "b", label: "Одинаково", consequence: "X", recommended: false },
      ],
    });
    const invoke = api.invokeTool("ask_user", params);
    await Promise.resolve();

    assert.equal(rpc.pendingCount(), 1, "диалог показан");
    assert.deepEqual(
      rpc.requests[0].options,
      ["1. Одинаково — X", "2. Одинаково — X", "Свободный ответ"],
    );

    // Точное совпадение по строке с порядковым номером выбирает второй вариант.
    rpc.respond("2. Одинаково — X");
    const { result } = await invoke;
    assert.equal(result.structuredContent.status, "answered");
    assert.equal(result.structuredContent.answer.option_id, "b");
  });
});

test("X-04-1 (tui): долгое ожидание не использует таймеры", async () => {
  const stateDir = tempDir();
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir }, async () => {
    const clocks = installClockDoubles();
    try {
      const { env, invoke } = await openTui(stateDir, validParams());
      assert.equal(clocks.count(), 0, "создание вопроса не использует setTimeout/setInterval");

      // Проходит время без ответа — никаких таймеров не задействовано.
      for (let index = 0; index < 5; index += 1) await Promise.resolve();
      assert.equal(clocks.count(), 0, "ожидание ответа не использует таймеры");
      assert.equal(clocks.pendingCount(), 0);

      env.pressKey("\r");
      const { result } = await invoke;
      assert.equal(result.structuredContent.status, "answered");
      assert.equal(clocks.count(), 0, "завершение ответа не использует таймеры");
    } finally {
      clocks.restore();
    }
  });
});

test("M-04-3: RPC-вопрос повторно открывается через /ask-user open после cancel", async () => {
  const stateDir = tempDir();
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir }, async () => {
    const cwd = tempDir("cwd-");
    const rpc = createRpcUiDouble();
    const api = createExtensionApiDouble({ mode: "rpc", cwd, ui: rpc, sessionManager: createSessionDouble({ cwd }) });
    defaultExport(api);

    const invoke = api.invokeTool("ask_user", validParams());
    await Promise.resolve();
    rpc.cancel();
    const { result } = await invoke;
    assert.equal(result.structuredContent.status, "aborted");
    assert.ok(existsSync(join(stateDir, "pending.json")), "вопрос остаётся ожидающим");

    // Повторное открытие через штатный select.
    const command = api.commands.get("ask-user");
    const reopen = command.handler("open", createToolContextDouble(api));
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(rpc.pendingCount(), 1, "select показан повторно");
    assert.equal(rpc.requests[1].kind, "select");

    rpc.respond("1. Сохранить в состоянии задачи — Переживёт перезапуск");
    await reopen;
    assert.equal(api.sentMessages.length, 1, "ответ без активного execute доставлен");
    assert.equal(api.sentMessages[0].options.triggerTurn, true);
    assert.equal(api.appendedEntries.filter((entry) => entry.customType === "ask_user.answer").length, 1);
  });
});

test("M-03-3: синхронный throw ctx.ui.custom возвращает error с группой вопроса", async () => {
  const stateDir = tempDir();
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir }, async () => {
    const cwd = tempDir("cwd-");
    const env = createTuiDouble({ width: 80, height: 40 });
    const ui = createTuiUiDouble(env);
    ui.custom = () => {
      throw new Error("sync UI failure");
    };
    const api = createExtensionApiDouble({ mode: "tui", cwd, ui, sessionManager: createSessionDouble({ cwd }) });
    defaultExport(api);

    const { result } = await api.invokeTool("ask_user", validParams());
    assert.equal(result.structuredContent.status, "error");
    assert.equal(result.structuredContent.question_id, "q-modes", "группа вопроса присутствует");
    assert.match(result.content[0].text, /sync UI failure/);
    assert.ok(!existsSync(join(stateDir, "resolutions", "q-modes.json")), "ответ не записан");
    assert.ok(existsSync(join(stateDir, "pending.json")), "вопрос остаётся ожидающим");
  });
});
