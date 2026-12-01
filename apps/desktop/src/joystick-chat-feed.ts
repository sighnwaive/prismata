export const JOYSTICK_CHAT_FEED_LIMIT = 26;

export type JoystickChatMessage = {
  id: string;
  author: string;
  text: string;
  authorColor: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function singleLine(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return undefined;
  let bounded = '';
  for (const character of cleaned) {
    if (bounded.length + character.length > maxLength) break;
    bounded += character;
  }
  return bounded || undefined;
}

function normalizeAuthorColor(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const color = value.trim();
  if (/^#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/i.test(color)) return color;
  if (/^(?:rgb|rgba|hsl|hsla)\([\d\s.,%+\-/]+\)$/i.test(color)) return color;
  if (/^[a-z]{3,20}$/i.test(color) && !/^(?:inherit|initial|unset|revert|currentcolor|transparent)$/i.test(color)) return color;
  return undefined;
}

/** A deterministic pseudo-random color keeps uncolored usernames consistent across sessions. */
export function generatedAuthorColor(author: string): string {
  const key = author.normalize('NFKC').trim().toLocaleLowerCase('en-US');
  let hash = 2166136261;
  for (const character of key) {
    hash ^= character.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 16777619);
  }
  const unsigned = hash >>> 0;
  const hue = unsigned % 360;
  const saturation = 68 + ((unsigned >>> 8) % 12);
  const lightness = 68 + ((unsigned >>> 16) % 7);
  return `hsl(${hue} ${saturation}% ${lightness}%)`;
}

export function parseJoystickChatMessage(value: unknown): JoystickChatMessage | null {
  if (!isRecord(value)) return null;
  const event = isRecord(value.event) ? value.event : value;
  if (event.v !== 2 || event.type !== 'new_message'
    || (event.topic !== undefined && event.topic !== 'chat.message')
    || typeof event.id !== 'string' || !event.id.trim() || event.id.trim().length > 512
    || !isRecord(event.data) || event.data.visibility !== 'public' || !isRecord(event.data.author)) return null;

  const author = event.data.author;
  const message = typeof event.data.text === 'string' ? event.data.text
    : typeof event.data.message === 'string' ? event.data.message
      : isRecord(event.data.message) && typeof event.data.message.text === 'string' ? event.data.message.text
        : typeof event.text === 'string' ? event.text : undefined;
  const name = singleLine(author.display_name ?? author.username ?? author.name, 80);
  const text = singleLine(message, 500);
  if (!name || !text) return null;

  const authorColor = normalizeAuthorColor(author.color ?? author.chat_color ?? author.username_color)
    ?? generatedAuthorColor(singleLine(author.username ?? author.name ?? name, 80) ?? name);
  return { id: event.id.trim(), author: name, text, authorColor };
}

export function createJoystickChatFeed() {
  let messages: JoystickChatMessage[] = [];
  let localMessageSequence = 0;
  const listeners = new Set<(messages: JoystickChatMessage[]) => void>();

  const snapshot = () => messages.map((message) => ({ ...message }));
  const publish = () => {
    const current = snapshot();
    for (const listener of listeners) {
      try { listener(current.map((message) => ({ ...message }))); } catch { /* UI listeners cannot interrupt gateway processing. */ }
    }
  };
  const addMessage = (message: JoystickChatMessage) => {
    if (messages.some((current) => current.id === message.id)) return;
    messages = [...messages, message].slice(-JOYSTICK_CHAT_FEED_LIMIT);
    publish();
  };

  return {
    list: snapshot,
    onListChanged(listener: (messages: JoystickChatMessage[]) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onMessageSent(text: string) {
      const safeText = singleLine(text, 500);
      if (!safeText) return;
      localMessageSequence += 1;
      addMessage({
        id: `sent-local-${localMessageSequence}`,
        author: 'You',
        text: safeText,
        authorColor: generatedAuthorColor('You'),
      });
    },
    onGatewayEvent(event: unknown) {
      const message = parseJoystickChatMessage(event);
      if (message) addMessage(message);
    },
  };
}
