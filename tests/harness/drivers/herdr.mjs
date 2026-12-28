/**
 * Двойники Herdr: сокет, `HookAuthority`, уведомления и render buffer.
 *
 * Используются проверками контракта Herdr (`herdr:blocked`, полный
 * notification text, смена message, многострочная отрисовка, wire fixtures)
 * без живых панелей и сети. Двойник не содержит продуктовой логики пакета и
 * не отправляет данные по сети.
 */

/** Двойник сокета Herdr: подписка и доставка сообщений в буфер. */
export function createHerdrSocketDouble() {
  const sent = [];
  const listeners = new Map();
  return {
    sent,
    send(message) {
      sent.push(message);
    },
    on(event, handler) {
      const set = listeners.get(event) ?? new Set();
      set.add(handler);
      listeners.set(event, set);
      return () => set.delete(handler);
    },
    dispatch(event, payload) {
      for (const handler of [...(listeners.get(event) ?? [])]) {
        handler(payload);
      }
    },
    clear() {
      sent.length = 0;
    },
  };
}

/** Двойник `HookAuthority` (источник и сообщение состояния). */
export function createHookAuthorityDouble({ source = "herdr:pi", message } = {}) {
  return { source, message };
}

/** Двойник изменения эффективного состояния (`EffectiveStateChange`). */
export function createEffectiveStateChangeDouble({ source = "herdr:pi", message, state = "blocked", previous } = {}) {
  return {
    source,
    message,
    state,
    previous: previous ?? state,
    message_only: previous === state && message !== undefined,
  };
}

/** Двойник `PaneStateUpdate`. */
export function createPaneStateUpdateDouble({ source = "herdr:pi", message, state = "blocked", previous } = {}) {
  return {
    source,
    message,
    state,
    previous: previous ?? state,
    message_only: previous === state && message !== undefined,
  };
}

/** Двойник отложенного уведомления агента (`PendingAgentNotification`). */
export function createPendingAgentNotificationDouble({ sound = undefined, messageOnly = false } = {}) {
  return { sound, messageOnly };
}

/** Двойник буфера уведомлений: записывает уведомления и события доставки. */
export function createNotificationBufferDouble() {
  const notifications = [];
  return {
    notifications,
    add(notification) {
      notifications.push(notification);
      return notification;
    },
    replaceByPane(notification) {
      const index = notifications.findIndex((n) => n.pane === notification.pane);
      if (index >= 0) notifications[index] = notification;
      else notifications.push(notification);
      return notification;
    },
    clear() {
      notifications.length = 0;
    },
  };
}

/** Двойник render buffer: рендерит body в строки заданной ширины и записывает кадры. */
export function createRenderBufferDouble({ width = 80, height = 24 } = {}) {
  const frames = [];
  let overflowLines = 0;

  /** Простой перенос строк по словам (без ANSI-разметки). */
  function wrap(body, lineWidth) {
    const lines = [];
    for (const raw of body.split("\n")) {
      if (raw === "") {
        lines.push("");
        continue;
      }
      const words = raw.split(" ");
      let current = "";
      for (const word of words) {
        if (current === "") {
          current = word;
        } else if ((current + " " + word).length <= lineWidth) {
          current += " " + word;
        } else {
          lines.push(current);
          current = word;
        }
      }
      lines.push(current);
    }
    return lines;
  }

  return {
    frames,
    render(body, options = {}) {
      const lineWidth = options.width ?? width;
      const lines = wrap(body, lineWidth);
      const available = options.height ?? height;
      overflowLines = Math.max(0, lines.length - available);
      const visible = lines.slice(0, available);
      frames.push({ body, width: lineWidth, lines: visible, overflowLines });
      return { visible, overflowLines };
    },
    get overflow() {
      return overflowLines;
    },
    clear() {
      frames.length = 0;
      overflowLines = 0;
    },
  };
}
