import assert from "node:assert/strict";
import { test } from "node:test";
import { CURSOR_MARKER, StdinBuffer } from "@earendil-works/pi-tui";
import { StringDecoder } from "node:string_decoder";
import { loadBuiltExtension } from "../drivers/loader.mjs";
import { ROOT } from "../drivers/paths.mjs";
import { createTuiDouble, createTuiUiDouble, stripThemeMarks } from "../drivers/tui.mjs";

const {
  module: { openTuiQuestion, normalizeFreeAnswerPaste },
} = await loadBuiltExtension(ROOT);

function record() {
  return {
    question_id: "q-paste",
    state: "waiting",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    expires_at: "2027-01-01T00:00:00.000Z",
    question: {
      topic: "Вставка и отправка",
      step: "Проверка",
      context: "Контекст",
      docs: "Документы",
      question: "Что проверить?",
      options: [
        { id: "one", label: "Первый", consequence: "Выбрать первый", recommended: true },
        { id: "two", label: "Второй", consequence: "Выбрать второй" },
      ],
    },
  };
}

async function open(options) {
  const env = createTuiDouble({ width: 100, height: 50 });
  const ui = createTuiUiDouble(env);
  let doneCalls = 0;
  const custom = ui.custom.bind(ui);
  ui.custom = (factory, customOptions) =>
    custom(
      (tui, theme, keybindings, done) =>
        factory(tui, theme, keybindings, (value) => {
          doneCalls += 1;
          done(value);
        }),
      customOptions,
    );
  const session = openTuiQuestion({ ui }, record(), options);
  await Promise.resolve();
  await Promise.resolve();
  return { env, ui, session, get doneCalls() { return doneCalls; } };
}

async function openEditor(options) {
  const opened = await open(options);
  opened.env.pressKey("3");
  opened.env.pressKey("\r");
  return opened;
}

function text(env) {
  return stripThemeMarks(env.buffer().join("\n")).split(CURSOR_MARKER).join("");
}

async function flush() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

function connectStdin(env) {
  const stdin = new StdinBuffer({ escapeTimeout: 0 });
  stdin.on("data", (sequence) => env.pressKey(sequence));
  stdin.on("paste", (content) => env.pressKey(`\x1b[200~${content}\x1b[201~`));
  return stdin;
}

test("нормализация paste сохраняет Unicode/пробелы и удаляет только управляющие", () => {
  assert.equal(
    normalizeFreeAnswerPaste("  a\r\nb\rc\nd\te\u2028f\u2029g  "),
    "  a b c d e f g  ",
  );
  assert.equal(normalizeFreeAnswerPaste("\x1b[31mкрасный\x1b[0m"), "[31mкрасный[0m");
  assert.equal(normalizeFreeAnswerPaste("a\x00\x1f\x7f\x80\x9fb"), "ab");
  assert.equal(normalizeFreeAnswerPaste("Ки🙂界  x"), "Ки🙂界  x");
  assert.equal(normalizeFreeAnswerPaste(" \r\n "), "   ");
});

test("реальный StdinBuffer: многострочный paste и один Enter дают один submit", async () => {
  const payloads = [];
  const opened = await openEditor({
    onSubmitAnswer(payload) {
      payloads.push(payload);
      return new Promise(() => {});
    },
  });
  const stdin = connectStdin(opened.env);
  stdin.process("\x1b[200~line1\r\nline2\nline3\x1b[201~");
  stdin.process("\r");
  await flush();
  assert.deepEqual(payloads, [{ kind: "free", text: "line1 line2 line3" }]);
  assert.equal(opened.doneCalls, 0, "фасад сам решает, когда закрывать overlay");
  stdin.destroy();
  opened.session.close({ kind: "aborted" });
});

test("реальный StdinBuffer: байтовые разрывы маркеров и UTF-8 не теряют Unicode", async () => {
  const payloads = [];
  const opened = await openEditor({
    onSubmitAnswer(payload) {
      payloads.push(payload);
      return new Promise(() => {});
    },
  });
  const stdin = connectStdin(opened.env);
  const decoder = new StringDecoder("utf8");
  const bytes = Buffer.from("\x1b[200~Ки🙂界\nстрока\x1b[201~");
  const cuts = [1, 4, 9, 17, 23, 29, bytes.length - 2, bytes.length]
    .filter((value, index, all) => value > 0 && all.indexOf(value) === index)
    .sort((a, b) => a - b);
  let start = 0;
  for (const end of cuts) {
    // ProcessTerminal устанавливает UTF-8 encoding до StdinBuffer. Декодер
    // повторяет это на байтовых разрывах, а process по-прежнему получает Buffer.
    const decoded = decoder.write(bytes.subarray(start, end));
    if (decoded) stdin.process(Buffer.from(decoded));
    start = end;
  }
  const decodedTail = decoder.end();
  if (decodedTail) stdin.process(Buffer.from(decodedTail));
  stdin.process("\r");
  await flush();
  assert.deepEqual(payloads, [{ kind: "free", text: "Ки🙂界 строка" }]);
  stdin.destroy();
  opened.session.close({ kind: "aborted" });
});

test("split paste и хвост после закрывающего маркера обрабатываются атомарно", async () => {
  const payloads = [];
  const opened = await openEditor({
    onSubmitAnswer(payload) {
      payloads.push(payload);
      return new Promise(() => {});
    },
  });
  opened.env.pressKey("\x1b[200~abc");
  assert.equal(text(opened.env).includes("abc"), false);
  opened.env.pressKey("def\x1b[201~\r");
  await flush();
  assert.deepEqual(payloads, [{ kind: "free", text: "abcdef" }]);
  assert.equal(opened.doneCalls, 0);
  opened.session.close({ kind: "aborted" });
});

test("пустой черновик trim'ится при вставке, непустой сохраняет пробелы paste", async () => {
  const payloads = [];
  const opened = await openEditor({
    onSubmitAnswer(payload) {
      payloads.push(payload);
      return new Promise(() => {});
    },
  });
  opened.env.pressKey("\x1b[200~  alpha  \x1b[201~");
  assert.match(text(opened.env), /> alpha {2}/);
  opened.env.pressKey("\x1b[200~  beta  \x1b[201~");
  assert.match(text(opened.env), /alpha {2}beta {2}/);
  opened.env.pressKey("\r");
  await flush();
  assert.deepEqual(payloads, [{ kind: "free", text: "alpha  beta" }]);
  opened.session.close({ kind: "aborted" });
});

test("пустой paste не отправляется; Enter/Ctrl+C/ESC сбрасывают незакрытый буфер", async (t) => {
  await t.test("пустой split paste", async () => {
    const payloads = [];
    const opened = await openEditor({ onSubmitAnswer(payload) { payloads.push(payload); } });
    opened.env.pressKey("\x1b[200~ \r");
    opened.env.pressKey("\n \x1b[201~");
    opened.env.pressKey("\r");
    await flush();
    assert.equal(payloads.length, 0);
    opened.session.close({ kind: "aborted" });
  });

  await t.test("Enter немедленно подтверждает сброшенный текст", async () => {
    const payloads = [];
    const opened = await openEditor({ onSubmitAnswer(payload) { payloads.push(payload); return new Promise(() => {}); } });
    opened.env.pressKey("\x1b[200~abc");
    opened.env.pressKey("\r");
    opened.env.pressKey("x");
    await flush();
    assert.deepEqual(payloads, [{ kind: "free", text: "abc" }]);
    assert.match(text(opened.env), /abcx/);
    opened.session.close({ kind: "aborted" });
  });

  await t.test("Ctrl+C не глотается и не отправляет", async () => {
    const payloads = [];
    const opened = await openEditor({ onSubmitAnswer(payload) { payloads.push(payload); return new Promise(() => {}); } });
    opened.env.pressKey("\x1b[200~abc");
    opened.env.pressKey("\x03");
    opened.env.pressKey("x");
    opened.env.pressKey("\r");
    await flush();
    assert.deepEqual(payloads, [{ kind: "free", text: "abcx" }]);
    opened.session.close({ kind: "aborted" });
  });

  await t.test("ESC сбрасывает текст и возвращает к вариантам", async () => {
    const opened = await openEditor({ onSubmitAnswer() { return new Promise(() => {}); } });
    opened.env.pressKey("\x1b[200~abc");
    opened.env.pressKey("\x1b");
    assert.match(text(opened.env), /↑\/↓ — выбор/);
    opened.session.close({ kind: "aborted" });
  });

  await t.test("Enter сразу после открывающего маркера не глотается", async () => {
    const payloads = [];
    const opened = await openEditor({ onSubmitAnswer(payload) { payloads.push(payload); } });
    opened.env.pressKey("\x1b[200~\r");
    await flush();
    assert.equal(payloads.length, 0);
    opened.session.close({ kind: "aborted" });
  });
});

test("paste свыше 1 МиБ немедленно вставляется, последующий Enter не теряется", async () => {
  const payloads = [];
  const opened = await openEditor({
    onSubmitAnswer(payload) {
      payloads.push(payload);
      return new Promise(() => {});
    },
  });
  const oversized = "a".repeat(1024 * 1024 + 1);
  opened.env.pressKey("\x1b[200~" + oversized);
  opened.env.pressKey("x");
  opened.env.pressKey("\r");
  await flush();
  assert.equal(payloads.length, 1);
  assert.equal(payloads[0].text, oversized + "x");
  opened.session.close({ kind: "aborted" });
});

test("в списке paste игнорируется, а Enter сразу после маркера выбирает пункт", async () => {
  const payloads = [];
  const opened = await open({
    onSubmitAnswer(payload) {
      payloads.push(payload);
      return new Promise(() => {});
    },
  });
  opened.env.pressKey("\x1b[200~ignored text\x1b[201~\r");
  await flush();
  assert.deepEqual(payloads, [{ kind: "option", optionId: "one" }]);
  opened.session.close({ kind: "aborted" });
});

test("setHidden очищает незавершённый paste", async () => {
  const payloads = [];
  const opened = await openEditor({
    onSubmitAnswer(payload) {
      payloads.push(payload);
      return new Promise(() => {});
    },
  });
  opened.env.pressKey("\x1b[200~secret");
  opened.session.setVisible(false);
  opened.session.setVisible(true);
  opened.env.pressKey("plain");
  opened.env.pressKey("\r");
  await flush();
  assert.deepEqual(payloads, [{ kind: "free", text: "plain" }]);
  opened.session.close({ kind: "aborted" });
});

test("baseline: посимвольный/пакетный/IME ввод, Backspace, Ctrl+C и Escape", async () => {
  const payloads = [];
  const opened = await openEditor({
    onSubmitAnswer(payload) {
      payloads.push(payload);
      return new Promise(() => {});
    },
  });
  let editorCalls = 0;
  let terminalCalls = 0;
  let listenerCalls = 0;
  opened.ui.setEditorText = () => { editorCalls += 1; };
  opened.ui.onTerminalInput = () => { terminalCalls += 1; };
  opened.env.tui.addInputListener = () => { listenerCalls += 1; return () => {}; };

  for (const char of "abc") opened.env.pressKey(char);
  opened.env.pressKey("д".repeat(100));
  opened.env.pressKey("IME-коммит🙂");
  opened.env.pressKey("\x7f");
  opened.env.pressKey("\x03");
  assert.equal(opened.session.isHidden(), false);
  assert.equal(payloads.length, 0);
  opened.env.pressKey("\r");
  await flush();
  assert.equal(payloads.length, 1);
  assert.equal(payloads[0].text, `abc${"д".repeat(100)}IME-коммит`);
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(payloads[0].text), false);
  opened.env.pressKey("\x1b");
  assert.match(text(opened.env), /↑\/↓ — выбор/);
  opened.env.pressKey("\x1b");
  assert.equal(opened.session.isHidden(), true);
  assert.equal(editorCalls + terminalCalls + listenerCalls, 0);
  opened.session.close({ kind: "aborted" });
});

test("повторный Enter игнорируется; reject виден и разрешает retry без done", async () => {
  let calls = 0;
  let rejectFirst;
  const first = new Promise((_, reject) => {
    rejectFirst = reject;
  });
  const opened = await openEditor({
    onSubmitAnswer() {
      calls += 1;
      return calls === 1 ? first : new Promise(() => {});
    },
  });
  opened.env.pressKey("ok");
  opened.env.pressKey("\r");
  opened.env.pressKey("\r");
  await flush();
  assert.equal(calls, 1);

  rejectFirst(new Error("гейт занят"));
  await flush();
  assert.match(text(opened.env), /не сохранено: гейт занят/);
  assert.equal(opened.doneCalls, 0);
  assert.equal(opened.env.tui.hasOverlay(), true);
  opened.env.pressKey("\r");
  await flush();
  assert.equal(calls, 2);
  opened.session.close({ kind: "aborted" });
});

test("успешный submit и повторный closeOverlay вызывают done ровно один раз", async () => {
  let calls = 0;
  const opened = await open({
    onSubmitAnswer(payload, closeOverlay) {
      calls += 1;
      closeOverlay({ kind: "answer", payload });
      closeOverlay({ kind: "answer", payload });
      return Promise.resolve();
    },
  });
  opened.env.pressKey("\r");
  opened.env.pressKey("\r");
  const outcome = await opened.session.outcome;
  assert.equal(calls, 1);
  assert.equal(opened.doneCalls, 1);
  assert.deepEqual(outcome, { kind: "answer", payload: { kind: "option", optionId: "one" } });
});
