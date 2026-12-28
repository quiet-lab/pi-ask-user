/**
 * Двойник RPC: штатные диалоги через
 * `extension_ui_request`/`extension_ui_response`.
 *
 * `select` и `input` порождают запись `extension_ui_request` и возвращают
 * обещание, которое тест разрешает вызовом `respond()` (штатный ответ) либо
 * `cancel()` (ответ с `cancelled: true`). `custom()`, `editor()` и таймеры в
 * RPC не используются — двойник фиксирует их вызов, чтобы продуктовые тесты
 * могли проверять запрет.
 */

export function createRpcUiDouble() {
  const requests = [];
  const calls = [];
  const pending = [];
  let nextId = 1;

  function enqueue(kind, payload, options) {
    const request = {
      id: nextId++,
      kind,
      title: payload.title,
      options: payload.options ?? {},
      ...options,
    };
    requests.push(request);
    calls.push({ kind, request });
    return new Promise((resolve) => {
      pending.push({ request, resolve });
    });
  }

  const ui = {
    requests,
    calls,
    select(title, options, opts) {
      return enqueue("select", { title, options, opts }, { blockedKind: opts?.blockedKind });
    },
    confirm(title, message, opts) {
      return enqueue("confirm", { title, message, opts });
    },
    input(title, placeholder, opts) {
      return enqueue("input", { title, placeholder, opts }, { blockedKind: opts?.blockedKind });
    },
    notify(message, type) {
      calls.push({ kind: "notify", message, type });
    },
    onTerminalInput() {
      return () => {};
    },
    setStatus() {},
    setWorkingMessage() {},
    setWorkingVisible() {},
    setWorkingIndicator() {},
    setHiddenThinkingLabel() {},
    setWidget() {},
    setFooter() {},
    setHeader() {},
    setTitle() {},
    async custom() {
      calls.push({ kind: "custom" });
      return undefined;
    },
    pasteToEditor() {},
    setEditorText() {},
    getEditorText() {
      return "";
    },
    async editor() {
      calls.push({ kind: "editor" });
      return undefined;
    },
    addAutocompleteProvider() {
      return () => {};
    },
    setEditorComponent() {},
    getEditorComponent() {
      return undefined;
    },
    theme: { name: "harness-theme" },
    getAllThemes() {
      return [];
    },
    getTheme() {
      return undefined;
    },
    setTheme() {
      return { success: true };
    },
    getToolsExpanded() {
      return true;
    },
    setToolsExpanded() {},
    /**
     * Штатный `extension_ui_response`: разрешает первый ожидающий запрос
     * значением.
     */
    respond(value, options = {}) {
      const entry = pending.shift();
      if (!entry) throw new Error("нет ожидающего RPC-запроса");
      entry.request.response = { value, ...options };
      entry.resolve(options.cancelled ? undefined : value);
      return entry.request;
    },
    /** Ответ с `cancelled: true` — диалог закрыт без значения. */
    cancel() {
      const entry = pending.shift();
      if (!entry) throw new Error("нет ожидающего RPC-запроса");
      entry.request.response = { cancelled: true };
      entry.resolve(undefined);
      return entry.request;
    },
    /** Число ещё не разрешённых запросов. */
    pendingCount() {
      return pending.length;
    },
  };

  return ui;
}
