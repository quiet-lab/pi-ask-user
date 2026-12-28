/**
 * Двойник сессии: ветви, session JSONL, события жизненного цикла и
 * `context`-хук.
 *
 * Повторяет ту часть `SessionManager`, которую пакет использует через
 * `ctx.sessionManager` (`getBranch`, `getSessionFile`, `getSessionId`,
 * `getCwd`, `getEntries`, `getLeafId`), плюс чтение/запись session JSONL и
 * ветвление. Двойник не содержит продуктовой логики восстановления.
 */

let seq = 0;
function nextId(prefix) {
  seq += 1;
  return `${prefix}-${String(seq).padStart(6, "0")}`;
}

function nowIso() {
  return new Date().toISOString();
}

/**
 * Создаёт двойник менеджера сессий.
 *
 * @param {object} [options]
 * @param {string} [options.cwd="/tmp/pi-ask-user-work"] Рабочий каталог.
 * @param {string} [options.sessionId] Идентификатор сессии.
 * @param {string} [options.sessionFile] Путь к session JSONL.
 * @param {Array<object>} [options.entries] Начальные записи.
 */
export function createSessionDouble(options = {}) {
  const cwd = options.cwd ?? "/tmp/pi-ask-user-work";
  const sessionId = options.sessionId ?? `session-${nextId("s")}`;
  const sessionFile = options.sessionFile ?? null;
  const entries = [...(options.entries ?? [])];
  let leafId = entries.length > 0 ? entries[entries.length - 1].id : null;
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  let sessionName = options.sessionName;

  function appendEntry(entry) {
    entry.id ??= nextId("e");
    entry.parentId ??= leafId;
    entry.timestamp ??= nowIso();
    entries.push(entry);
    byId.set(entry.id, entry);
    leafId = entry.id;
    return entry;
  }

  const manager = {
    getCwd() {
      return cwd;
    },
    getSessionId() {
      return sessionId;
    },
    getSessionFile() {
      return sessionFile;
    },
    getSessionDir() {
      return null;
    },
    getLeafId() {
      return leafId;
    },
    getLeafEntry() {
      return byId.get(leafId);
    },
    getEntry(id) {
      return byId.get(id);
    },
    getChildren(parentId) {
      return entries.filter((entry) => entry.parentId === parentId);
    },
    getBranch(fromId = leafId) {
      const branch = [];
      let current = byId.get(fromId);
      while (current) {
        branch.unshift(current);
        current = current.parentId ? byId.get(current.parentId) : undefined;
      }
      return branch;
    },
    getEntries() {
      return [...entries];
    },
    getHeader() {
      return {
        type: "session",
        version: 3,
        id: sessionId,
        timestamp: nowIso(),
        cwd,
      };
    },
    getSessionName() {
      return sessionName;
    },
    appendCustomEntry(customType, data) {
      return appendEntry({ type: "custom", customType, data });
    },
    appendCustomMessageEntry(customType, content, display, details) {
      return appendEntry({ type: "custom_message", customType, content, display, details });
    },
    appendMessage(message) {
      return appendEntry({ type: "message", message });
    },
    appendContextEdit(targetId, replacement) {
      return appendEntry({ type: "context_edit", targetId, replacement });
    },
    branch(fromId) {
      leafId = fromId;
    },
    resetLeaf() {
      leafId = null;
    },
    setSessionName(name) {
      sessionName = name;
    },
    /**
     * Возвращает записи ветви выбранного типа custom (удобно для проверок
     * custom entries пакета).
     */
    customEntries(customType, fromId = leafId) {
      return manager.getBranch(fromId).filter((entry) => entry.type === "custom" && entry.customType === customType);
    },
    /**
     * События жизненного цикла удобнее диспетчеризовать через двойник
     * Extension API; здесь хранятся только данные сессии.
     */
  };

  return manager;
}

/** Сериализует записи сессии в session JSONL (header + entries). */
export function toSessionJsonl(manager) {
  const lines = [JSON.stringify(manager.getHeader())];
  for (const entry of manager.getEntries()) {
    lines.push(JSON.stringify(entry));
  }
  return lines.join("\n") + "\n";
}

/** Читает session JSONL и возвращает { header, entries }. */
export function fromSessionJsonl(text) {
  const lines = text.split("\n").filter((line) => line.trim() !== "");
  const header = JSON.parse(lines[0]);
  const entries = lines.slice(1).map((line) => JSON.parse(line));
  return { header, entries };
}

/**
 * Двойник `context`-хука: применяет обработчик к списку сообщений и
 * возвращает результат (`{ messages }` или `undefined`).
 *
 * @param {Array<Function>} handlers Обработчики события `context`.
 * @param {Array<object>} messages Сообщения агента (deep copy предоставляет тест).
 * @param {object} [ctx] Контекст расширения (второй аргумент обработчика).
 */
export async function applyContextHook(handlers, messages, ctx) {
  let result = { messages };
  for (const handler of handlers) {
    const next = await handler({ type: "context", messages: result.messages }, ctx);
    if (next && Array.isArray(next.messages)) {
      result = { messages: next.messages };
    }
  }
  return result;
}

/**
 * Строит сообщение ассистента с toolCall для проверок `context`-хука.
 */
export function assistantMessageWithToolCall(toolCall) {
  return {
    role: "assistant",
    content: [{ type: "toolCall", id: toolCall.id, name: toolCall.name, arguments: toolCall.arguments ?? {} }],
    api: "anthropic-messages",
    provider: "harness",
    model: "harness",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "toolUse",
    timestamp: Date.now(),
  };
}
