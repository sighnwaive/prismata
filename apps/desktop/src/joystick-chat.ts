import type { FlipACoinMessage } from './flip-a-coin-scheduler.js';
import { isJoystickStreamLive, type JoystickStreamStateReader } from './joystick-stream-state.js';

type PublicChatDelivery = () => Promise<unknown>;
type PublicChatAction = { action: 'send_message'; text: string };
type ActionCableSender = (action: PublicChatAction) => Promise<unknown> | unknown;

export type JoystickChatCooldown = {
  onGatewayEvent: (event: unknown) => void;
  send: (text: string, deliver: PublicChatDelivery) => Promise<boolean>;
};

type JoystickChatEventHandler = (event: unknown) => unknown;

const JOYSTICK_CHAT_COOLDOWN_EVENTS = 10;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isQualifyingPublicChatEvent(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const event = isRecord(value.event) ? value.event : value;
  if (event.v !== 2 || event.type !== 'new_message'
    || (event.topic !== undefined && event.topic !== 'chat.message')
    || !isRecord(event.data)) return false;
  const author = event.data.author;
  return isRecord(author)
    && isRecord(author.badges)
    && author.badges.bot === false
    && event.data.visibility === 'public';
}

export function createJoystickChatCooldown(): JoystickChatCooldown {
  const remainingEvents = new Map<string, number>();
  const deliveriesInProgress = new Set<string>();

  return {
    onGatewayEvent(event) {
      if (!isQualifyingPublicChatEvent(event)) return;
      for (const [text, remaining] of remainingEvents) {
        if (remaining <= 1) remainingEvents.delete(text);
        else remainingEvents.set(text, remaining - 1);
      }
    },
    async send(text, deliver) {
      if (remainingEvents.has(text) || deliveriesInProgress.has(text)) return false;
      deliveriesInProgress.add(text);
      try {
        await deliver();
        remainingEvents.set(text, JOYSTICK_CHAT_COOLDOWN_EVENTS);
        return true;
      } finally {
        deliveriesInProgress.delete(text);
      }
    },
  };
}

export function createJoystickChatEventHandler(
  cooldown: Pick<JoystickChatCooldown, 'onGatewayEvent'>,
  onEvent: JoystickChatEventHandler,
): JoystickChatEventHandler {
  return (event) => {
    cooldown.onGatewayEvent(event);
    return onEvent(event);
  };
}

export function createJoystickChatClient(input: {
  getStreamState: JoystickStreamStateReader;
  sendAction: ActionCableSender;
}) {
  return {
    async sendMessage(message: { text: string }): Promise<void> {
      if (typeof message.text !== 'string') throw new TypeError('text must be a string');
      if (message.text.trim() === '') throw new TypeError('text is required');
      if (!isJoystickStreamLive(input.getStreamState)) {
        throw new Error('Joystick chat is only available while your stream is live');
      }
      await input.sendAction({ action: 'send_message', text: message.text });
    },
  };
}

export function createAuthenticatedJoystickChatSender(input: {
  getAccessToken: () => string | undefined;
  getStreamState: JoystickStreamStateReader;
  sendAction?: ActionCableSender;
  cooldown?: JoystickChatCooldown;
  createClient?: (accessToken: string) => Pick<ReturnType<typeof createJoystickChatClient>, 'sendMessage'>;
  log?: (message: string) => void;
  throwIfUnavailable?: boolean;
  throwOnError?: boolean;
}) {
  const log = input.log ?? (() => undefined);
  return async (payload: FlipACoinMessage): Promise<void> => {
    if (!isJoystickStreamLive(input.getStreamState)) {
      log('Joystick chat send skipped: stream is not live');
      if (input.throwOnError) throw new Error('Joystick chat is only available while your stream is live');
      return;
    }
    const accessToken = input.getAccessToken();
    if (!accessToken) {
      log('Joystick chat send skipped: authenticated session unavailable');
      if (input.throwIfUnavailable) throw new Error('Authenticated Joystick session unavailable');
      return;
    }
    try {
      const client = input.createClient?.(accessToken) ?? createJoystickChatClient({
        getStreamState: input.getStreamState,
        sendAction: input.sendAction ?? (() => { throw new Error('Joystick ActionCable sender is unavailable'); }),
      });
      const deliver = async () => {
        await client.sendMessage({ text: payload.message });
      };
      if (input.cooldown) await input.cooldown.send(payload.message, deliver);
      else await deliver();
    } catch (error) {
      log('Flip a Coin delivery failed');
      if (input.throwOnError) throw error;
    }
  };
}
