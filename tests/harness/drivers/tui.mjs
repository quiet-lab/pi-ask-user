/**
 * Двойник TUI с буфером рендера и клавиатурой.
 *
 * Повторяет контракт `@earendil-works/pi-tui` (`Component`, `TUI`,
 * `OverlayHandle`, `KeybindingsManager`) в объёме, нужном внешним проверкам:
 * продуктовая TUI-часть пакета получает этот двойник как первый аргумент
 * фабрики `ctx.ui.custom(factory, ...)` и рендерит в буфер; тест подаёт
 * клавиши и читает отрисованные строки и состояние фокуса/overlay.
 */

/** Двойник компонента по умолчанию (пустой рендер). */
export function createStubComponent(lines = []) {
  return {
    render(width) {
      return typeof lines === "function" ? lines(width) : lines;
    },
    handleInput() {},
    invalidate() {},
  };
}

/**
 * Escape-маркеры токенов темы в двойнике: реальные последовательности ANSI
 * нулевой видимой ширины, различимые по коду цвета.
 */
export const THEME_MARKERS = {
  border: { open: "\u001b[38;5;246m", close: "\u001b[39m" },
  dim: { open: "\u001b[2m", close: "\u001b[22m" },
};

/** Убирает маркировку токенов темы, оставляя видимый текст. */
export function stripThemeMarks(text) {
  let out = text;
  for (const { open, close } of Object.values(THEME_MARKERS)) {
    out = out.split(open).join("").split(close).join("");
  }
  return out;
}

/**
 * Двойник темы: `fg(token, text)` помечает текст escape-последовательностями
 * из `THEME_MARKERS` (для `border`/`dim`) и записывает вызовы в `painted`.
 * Остальные токены пропускаются без изменений, чтобы существующие проверки
 * контракта не зависели от раскраски.
 */
export function createThemeDouble() {
  const painted = [];
  return {
    name: "harness-theme",
    colors: {},
    painted,
    fg(token, text) {
      painted.push({ token, text });
      const marker = THEME_MARKERS[token];
      if (!marker) return text;
      return `${marker.open}${text}${marker.close}`;
    },
  };
}

/** Двойник менеджера keybindings. */
export function createKeybindingsDouble() {
  const bindings = new Map();
  return {
    keyText(keybinding) {
      return bindings.get(keybinding) ?? "";
    },
    keyHint(keybinding, description) {
      const key = bindings.get(keybinding) ?? keybinding;
      return key ? `${key} ${description}` : description;
    },
    setKey(keybinding, text) {
      bindings.set(keybinding, text);
    },
  };
}

/** Двойник `OverlayHandle`. */
export function createOverlayHandleDouble(tui, component) {
  let hidden = false;
  let focused = true;
  let removed = false;
  let bounds = { row: 0, col: 0, width: tui.width, height: 0 };
  return {
    hide() {
      removed = true;
      tui._removeOverlay(component);
    },
    setHidden(value) {
      hidden = value;
      tui._record("setHidden", value);
    },
    isHidden() {
      return hidden;
    },
    focus() {
      focused = true;
      tui.setFocus(component);
    },
    unfocus() {
      focused = false;
    },
    isFocused() {
      return focused;
    },
    getBounds() {
      return removed ? undefined : bounds;
    },
    _setBounds(value) {
      bounds = value;
    },
  };
}

/**
 * Создаёт двойник `TUI` с буфером и клавиатурой.
 *
 * @param {object} [options]
 * @param {number} [options.width=80] Видимая ширина терминала.
 * @param {number} [options.height=24] Высота терминала.
 * @returns {object} `{ tui, theme, keybindings, pressKey, buffer, frames, overlays }`
 */
export function createTuiDouble(options = {}) {
  const width = options.width ?? 80;
  const height = options.height ?? 24;

  const children = [];
  const overlays = [];
  const inputListeners = [];
  const frames = [];
  let focused = null;
  let stopped = false;

  function renderBuffer() {
    const lines = [];
    for (const component of children) {
      lines.push(...component.render(width));
    }
    for (const overlay of overlays) {
      if (overlay.hidden) continue;
      const rendered = overlay.component.render(width);
      overlay.handle._setBounds({ row: 0, col: 0, width, height: rendered.length });
      lines.push(...rendered);
    }
    return lines;
  }

  const tui = {
    mode: "regular",
    width,
    height,
    children,
    terminal: { width, height },
    fullRedraws: 0,
    addChild(component) {
      children.push(component);
    },
    removeChild(component) {
      const index = children.indexOf(component);
      if (index >= 0) children.splice(index, 1);
    },
    clear() {
      children.length = 0;
      overlays.length = 0;
    },
    getShowHardwareCursor() {
      return false;
    },
    setShowHardwareCursor() {},
    getClearOnShrink() {
      return false;
    },
    setClearOnShrink() {},
    setFocus(component) {
      if (focused && focused !== component) focused.focused = false;
      focused = component;
      if (component) component.focused = true;
    },
    getFocused() {
      return focused;
    },
    showOverlay(component, options) {
      const handle = createOverlayHandleDouble(tui, component);
      overlays.push({ component, options: options ?? {}, handle, hidden: false });
      tui.setFocus(component);
      return handle;
    },
    _removeOverlay(component) {
      const index = overlays.findIndex((o) => o.component === component);
      if (index >= 0) overlays.splice(index, 1);
    },
    hideOverlay() {
      overlays.length = 0;
    },
    hasOverlay() {
      return overlays.length > 0;
    },
    start() {
      stopped = false;
    },
    stop() {
      stopped = true;
    },
    isStopped() {
      return stopped;
    },
    renderNow() {
      const lines = renderBuffer();
      frames.push(lines);
      tui.fullRedraws += 1;
      return lines;
    },
    requestRender() {
      return renderBuffer();
    },
    addInputListener(listener) {
      inputListeners.push(listener);
      return () => {
        const index = inputListeners.indexOf(listener);
        if (index >= 0) inputListeners.splice(index, 1);
      };
    },
    removeInputListener(listener) {
      const index = inputListeners.indexOf(listener);
      if (index >= 0) inputListeners.splice(index, 1);
    },
    onTerminalColorSchemeChange() {
      return () => {};
    },
    setTerminalColorSchemeNotifications() {},
    setSuspendSignalHandler() {},
    queryTerminalColors: async () => ({}),
    render() {
      return renderBuffer();
    },
    handleInput(data) {
      for (const listener of [...inputListeners]) {
        const result = listener(data);
        if (result?.consume) return result;
      }
      focused?.handleInput?.(data);
      return undefined;
    },
    invalidate() {
      for (const component of children) component.invalidate();
    },
    _record(kind, value) {
      tui.records ??= [];
      tui.records.push({ kind, value });
    },
  };

  /** Подаёт клавишу (строку ввода) в TUI-двойник. */
  function pressKey(data) {
    return tui.handleInput(data);
  }

  /** Текущий отрисованный буфер (без добавления кадра). */
  function buffer() {
    return renderBuffer();
  }

  return {
    tui,
    theme: createThemeDouble(),
    keybindings: createKeybindingsDouble(),
    pressKey,
    buffer,
    get frames() {
      return frames;
    },
    get overlays() {
      return overlays;
    },
  };
}

/**
 * Двойник `ctx.ui` для режима `tui`: `custom()` создаёт компонент фабрикой и
 * отдаёт ему двойники `tui`/`theme`/`keybindings`, остальные методы
 * записывают вызовы.
 */
export function createTuiUiDouble(tuiEnv) {
  const calls = [];
  const statuses = new Map();
  const widgets = new Map();
  let terminalInputHandler = null;
  let title = "";

  return {
    calls,
    select: async (titleText, options, opts) => {
      calls.push({ kind: "select", title: titleText, options, opts });
      return undefined;
    },
    confirm: async (titleText, message) => {
      calls.push({ kind: "confirm", title: titleText, message });
      return true;
    },
    input: async (titleText, placeholder, opts) => {
      calls.push({ kind: "input", title: titleText, placeholder, opts });
      return undefined;
    },
    notify(message, type) {
      calls.push({ kind: "notify", message, type });
    },
    onTerminalInput(handler) {
      terminalInputHandler = handler;
      return () => {
        if (terminalInputHandler === handler) terminalInputHandler = null;
      };
    },
    setStatus(key, text) {
      statuses.set(key, text);
      calls.push({ kind: "setStatus", key, text });
    },
    setWorkingMessage(message) {
      calls.push({ kind: "setWorkingMessage", message });
    },
    setWorkingVisible(visible) {
      calls.push({ kind: "setWorkingVisible", visible });
    },
    setWorkingIndicator(options) {
      calls.push({ kind: "setWorkingIndicator", options });
    },
    setHiddenThinkingLabel(label) {
      calls.push({ kind: "setHiddenThinkingLabel", label });
    },
    setWidget(key, content, options) {
      widgets.set(key, content);
      calls.push({ kind: "setWidget", key, options });
    },
    setFooter() {
      calls.push({ kind: "setFooter" });
    },
    setHeader() {
      calls.push({ kind: "setHeader" });
    },
    setTitle(value) {
      title = value;
      calls.push({ kind: "setTitle", value });
    },
    custom(factory, options) {
      calls.push({ kind: "custom", options });
      return new Promise((resolve, reject) => {
        let settled = false;
        let handle = null;
        const done = (result) => {
          if (settled) return;
          settled = true;
          // Pi снимает overlay при вызове `done()`.
          handle?.hide();
          resolve(result);
        };
        Promise.resolve(factory(tuiEnv.tui, tuiEnv.theme, tuiEnv.keybindings, done))
          .then((component) => {
            handle = tuiEnv.tui.showOverlay(component, options ?? {});
            if (options?.onHandle) options.onHandle(handle);
            tuiEnv.lastCustom = { component, handle, done };
          })
          .catch((error) => {
            if (!settled) {
              settled = true;
              reject(error);
            }
          });
      });
    },
    pasteToEditor() {},
    setEditorText() {},
    getEditorText() {
      return "";
    },
    editor: async () => undefined,
    addAutocompleteProvider() {
      return () => {};
    },
    setEditorComponent() {},
    getEditorComponent() {
      return undefined;
    },
    theme: tuiEnv.theme,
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
    getStatuses() {
      return statuses;
    },
    getWidgets() {
      return widgets;
    },
    getTitle() {
      return title;
    },
  };
}
