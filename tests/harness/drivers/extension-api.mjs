/**
 * Двойник Extension API Pi.
 *
 * Публичная граница для вызова инструментов пакета: продуктовые тесты
 * регистрируют и вызывают инструменты через этот двойник и проверяют
 * результат через `structuredContent`, `details` и custom entries, не
 * импортируя внутренние модули `src/`.
 *
 * Двойник не содержит продуктовой логики `ask_user`: он лишь повторяет
 * контракт `ExtensionAPI` из `@earendil-works/pi-coding-agent` в той мере,
 * в какой он нужен внешним проверкам.
 */

/** Возвращает свежую метку времени в миллисекундах (монотонно, но детерминированно). */
export function makeTimestamp() {
  return Date.now();
}

/** Создаёт двойник шины событий `pi.events`. */
export function createEventBusDouble() {
  const listeners = new Map();
  const bus = {
    on(name, handler) {
      const set = listeners.get(name) ?? new Set();
      set.add(handler);
      listeners.set(name, set);
      return () => set.delete(handler);
    },
    once(name, handler) {
      const wrapper = (...args) => {
        bus.off(name, wrapper);
        return handler(...args);
      };
      return bus.on(name, wrapper);
    },
    off(name, handler) {
      listeners.get(name)?.delete(handler);
    },
    emit(name, ...args) {
      const results = [];
      for (const handler of [...(listeners.get(name) ?? [])]) {
        results.push(handler(...args));
      }
      return results;
    },
    hasListeners(name) {
      return (listeners.get(name)?.size ?? 0) > 0;
    },
    _clear() {
      listeners.clear();
    },
  };
  return bus;
}

/** Создаёт двойник контекста инструмента (`ExtensionToolContext`). */
export function createToolContextDouble(api, overrides = {}) {
  return {
    ui: api.ui,
    mode: api.mode,
    hasUI: api.hasUI,
    cwd: api.cwd,
    sessionManager: api.sessionManager,
    modelRegistry: api.modelRegistry,
    model: api.model,
    scopedModels: api.scopedModels ?? [],
    thinkingLevel: api.thinkingLevel,
    isIdle: () => api.isIdle ?? true,
    isProjectTrusted: () => api.isProjectTrusted ?? true,
    signal: overrides.signal ?? undefined,
    abort: () => api._abort?.() ?? undefined,
    hasPendingMessages: () => false,
    shutdown: () => undefined,
    getContextUsage: () => undefined,
    compact: () => undefined,
    getSystemPrompt: () => "",
    tools: api._callableTools ?? [],
    executeTool: async (name, args) => {
      if (api._executeTool) {
        return api._executeTool(name, args);
      }
      const outcome = await api.invokeTool(name, args);
      return {
        toolCall: { type: "toolCall", id: `nested-${name}`, name, arguments: args ?? {} },
        result: outcome.result,
        isError: outcome.result.isError ?? false,
      };
    },
    ...overrides,
  };
}

/**
 * Создаёт двойник `ExtensionAPI`.
 *
 * @param {object} [options]
 * @param {"tui"|"rpc"|"print"|"json"} [options.mode="tui"] Режим выполнения.
 * @param {string} [options.cwd] Канонический рабочий каталог.
 * @param {boolean} [options.hasUI=true] Доступен ли диалоговый UI.
 * @param {object} [options.ui] Двойник `ctx.ui` (TUI/RPC/print).
 * @param {object} [options.sessionManager] Двойник менеджера сессий.
 * @returns {object} Двойник API с регистрацией и вызовом инструментов.
 */
export function createExtensionApiDouble(options = {}) {
  const api = {
    mode: options.mode ?? "tui",
    hasUI: options.hasUI ?? true,
    cwd: options.cwd ?? "/tmp/pi-ask-user-work",
    ui: options.ui ?? null,
    sessionManager: options.sessionManager ?? null,
    modelRegistry: null,
    model: options.model ?? undefined,
    scopedModels: [],
    thinkingLevel: undefined,
    isIdle: true,
    isProjectTrusted: true,
    events: createEventBusDouble(),
    handlers: new Map(),
    tools: new Map(),
    commands: new Map(),
    shortcuts: new Map(),
    flags: new Map(),
    messageRenderers: new Map(),
    entryRenderers: new Map(),
    toolRenderers: [],
    markdownTransformers: [],
    appendedEntries: [],
    sentMessages: [],
    sentUserMessages: [],
    usage: [],
    labels: new Map(),
    sessionNames: new Set(),
    activeTools: [],
    allTools: [],
    providers: [],
    mcpServers: new Map(),
    virtualModels: [],
    pendingNamespaces: [],
    _callableTools: [],
    _executeTool: null,
    _abort: null,
  };

  api.on = function on(event, handler) {
    const set = api.handlers.get(event) ?? new Set();
    set.add(handler);
    api.handlers.set(event, set);
    return () => set.delete(handler);
  };

  /**
   * Диспетчеризует событие зарегистрированным обработчикам.
   * Возвращает массив результатов в порядке обработчиков.
   */
  api.emit = async function emit(event, payload) {
    const results = [];
    for (const handler of [...(api.handlers.get(event) ?? [])]) {
      results.push(await handler(payload, createToolContextDouble(api)));
    }
    return results;
  };

  api.registerTool = function registerTool(tool) {
    api.tools.set(tool.name, tool);
    return tool;
  };

  /**
   * Вызывает зарегистрированный инструмент через его `execute()`.
   *
   * @returns {Promise<{toolCallId: string, result: object}>}
   */
  api.invokeTool = async function invokeTool(name, params, options = {}) {
    const tool = api.tools.get(name);
    if (!tool) {
      throw new Error(`инструмент ${name} не зарегистрирован`);
    }
    const toolCallId = options.toolCallId ?? `call-${name}-${api.tools.size}-${makeTimestamp()}`;
    const ctx = createToolContextDouble(api, options.ctx ?? {});
    const result = await tool.execute(
      toolCallId,
      params,
      options.signal,
      options.onUpdate ?? (() => undefined),
      ctx,
    );
    return { toolCallId, result };
  };

  api.registerCommand = function registerCommand(name, options) {
    api.commands.set(name, { name, ...options });
  };

  api.registerShortcut = function registerShortcut(shortcut, options) {
    api.shortcuts.set(shortcut, options);
  };

  api.registerFlag = function registerFlag(name, options) {
    api.flags.set(name, options);
  };

  api.getFlag = function getFlag(name) {
    return api.flags.get(name)?.default;
  };

  api.registerMessageRenderer = function registerMessageRenderer(customType, renderer) {
    api.messageRenderers.set(customType, renderer);
  };

  api.registerEntryRenderer = function registerEntryRenderer(customType, renderer) {
    api.entryRenderers.set(customType, renderer);
  };

  api.registerToolRenderer = function registerToolRenderer(resolver) {
    api.toolRenderers.push(resolver);
  };

  api.registerMarkdownTransformer = function registerMarkdownTransformer(transformer, options) {
    api.markdownTransformers.push({ transformer, options });
  };

  api.sendMessage = function sendMessage(message, options) {
    api.sentMessages.push({ message, options: options ?? {} });
    // В реальном Pi `sendMessage` сохраняет custom message в сессии: это отметка
    // доставки, которую восстановление проверяет перед повторной отправкой.
    api.sessionManager?.appendCustomMessageEntry?.(
      message.customType,
      message.content,
      message.display ?? true,
      message.details,
    );
  };

  api.sendUserMessage = function sendUserMessage(content, options) {
    api.sentUserMessages.push({ content, options: options ?? {} });
  };

  api.appendEntry = function appendEntry(customType, data) {
    const entry = { customType, data };
    api.appendedEntries.push(entry);
    api.sessionManager?.appendCustomEntry?.(customType, data);
    return entry;
  };

  api.appendUsage = function appendUsage(record) {
    api.usage.push(record);
  };

  api.setSessionName = function setSessionName(name) {
    api.sessionNames.add(name);
  };

  api.getSessionName = function getSessionName() {
    return [...api.sessionNames].at(-1);
  };

  api.setLabel = function setLabel(entryId, label) {
    api.labels.set(entryId, label);
  };

  api.exec = async function exec(command, args) {
    api._execCalls ??= [];
    api._execCalls.push({ command, args });
    return { exitCode: 0, stdout: "", stderr: "" };
  };

  api.getActiveTools = function getActiveTools() {
    return api.activeTools;
  };

  api.getAllTools = function getAllTools() {
    return api.allTools;
  };

  api.registerPendingNamespace = function registerPendingNamespace(namespace) {
    api.pendingNamespaces.push(namespace);
  };

  api.getPendingNamespaces = function getPendingNamespaces() {
    return api.pendingNamespaces;
  };

  api.getSettings = function getSettings() {
    return {};
  };

  api.setActiveTools = function setActiveTools(names) {
    api.activeTools = [...names];
  };

  api.getCommands = function getCommands() {
    return [...api.commands.keys()].map((name) => ({ name }));
  };

  api.setModel = async function setModel() {
    return true;
  };

  api.getThinkingLevel = function getThinkingLevel() {
    return api.thinkingLevel ?? "off";
  };

  api.setThinkingLevel = function setThinkingLevel(level) {
    api.thinkingLevel = level;
  };

  api.registerProvider = function registerProvider() {
    return undefined;
  };

  api.unregisterProvider = function unregisterProvider() {
    return undefined;
  };

  api.registerMcpServer = function registerMcpServer(name, config) {
    api.mcpServers.set(name, config);
  };

  api.unregisterMcpServer = function unregisterMcpServer(name) {
    api.mcpServers.delete(name);
  };

  api.getMcpServers = function getMcpServers() {
    return [...api.mcpServers.entries()];
  };

  api.registerVirtualModel = function registerVirtualModel(model) {
    api.virtualModels.push(model);
  };

  api.unregisterVirtualModel = function unregisterVirtualModel(provider, id) {
    api.virtualModels = api.virtualModels.filter((m) => !(m.provider === provider && m.id === id));
  };

  return api;
}
