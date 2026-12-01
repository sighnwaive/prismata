import { createJoystickWhisperClient } from './joystick-whispers.js';
import { isJoystickStreamLive, type JoystickStreamStateReader } from './joystick-stream-state.js';

export const DIRECT_MESSAGE_MAX_LENGTH = 500;

export type DirectMessageRequest = { username: string; text: string };
type WhisperAction = { action: 'send_whisper'; username: string; text: string };

export function normalizeDirectMessage(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') throw new TypeError('Message is required');
  if (value.length > DIRECT_MESSAGE_MAX_LENGTH) throw new TypeError(`Message must be ${DIRECT_MESSAGE_MAX_LENGTH} characters or fewer`);
  return value;
}

function normalizeRecipientUsername(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '' || /\s/.test(value)) {
    throw new TypeError('Recipient username is required');
  }
  return value;
}

export function createDirectMessageSender(input: {
  getAccessToken: () => string | undefined;
  getStreamState: JoystickStreamStateReader;
  sendAction?: (action: WhisperAction) => Promise<unknown> | unknown;
  createClient?: (accessToken: string) => Pick<ReturnType<typeof createJoystickWhisperClient>, 'sendWhisper'>;
  log?: (message: string) => void;
}) {
  const log = input.log ?? (() => undefined);
  return async (value: unknown): Promise<void> => {
    const request = value && typeof value === 'object' && !Array.isArray(value)
      ? value as Record<string, unknown>
      : {};
    const username = normalizeRecipientUsername(request.username);
    const text = normalizeDirectMessage(request.text);
    if (!isJoystickStreamLive(input.getStreamState)) {
      log('Direct message skipped: stream is not live');
      throw new Error('Joystick whispers are only available while your stream is live');
    }
    const accessToken = input.getAccessToken();
    if (!accessToken) {
      log('Direct message skipped: authenticated Joystick session unavailable');
      throw new Error('Authenticated Joystick session unavailable');
    }
    try {
      const client = input.createClient?.(accessToken) ?? createJoystickWhisperClient({
        getStreamState: input.getStreamState,
        sendAction: input.sendAction ?? (() => { throw new Error('Joystick ActionCable sender is unavailable'); }),
      });
      await client.sendWhisper({ username, text });
    } catch (error) {
      log('Direct message delivery failed');
      throw error instanceof Error ? error : new Error('Direct message delivery failed');
    }
  };
}
