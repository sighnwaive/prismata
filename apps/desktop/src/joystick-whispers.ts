import { interpolateMessageTemplate } from './message-template.js';
import { isJoystickStreamLive, type JoystickStreamStateReader } from './joystick-stream-state.js';

type WhisperAction = { action: 'send_whisper'; username: string; text: string };
type ActionCableSender = (action: WhisperAction) => Promise<unknown> | unknown;

function isUsername(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && !/\s/.test(value);
}

export function createJoystickWhisperClient(input: {
  getStreamState: JoystickStreamStateReader;
  sendAction: ActionCableSender;
}) {
  return {
    async sendWhisper(whisper: { username: string; text: string }): Promise<void> {
      if (!isUsername(whisper.username)) throw new TypeError('username is required');
      if (typeof whisper.text !== 'string' || whisper.text.trim() === '') throw new TypeError('text is required');
      if (!isJoystickStreamLive(input.getStreamState)) {
        throw new Error('Joystick whispers are only available while your stream is live');
      }
      await input.sendAction({
        action: 'send_whisper',
        username: whisper.username,
        text: whisper.text,
      });
    },
  };
}

type WhisperRule = { enabled: boolean; message: string };
type WhisperRuleName = 'followed' | 'subscribed' | 'resubscribed' | 'giftSender';
type WhisperAttemptStore = {
  claimWhisperAttempt(attempt: { eventId: string; rule: WhisperRuleName; recipient: string; attemptedAt: string }): Promise<boolean>;
};
type WhisperRules = {
  followed: WhisperRule;
  subscribed: WhisperRule;
  resubscribed: WhisperRule;
  giftSender: WhisperRule;
};
type GiftRecipientResolution =
  | { status: 'unverified' }
  | { status: 'complete'; usernames: string[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validRule(rule: WhisperRule | undefined): rule is WhisperRule {
  return rule?.enabled === true && typeof rule.message === 'string' && rule.message.trim() !== '';
}

function actorUsername(event: Record<string, unknown>): string | undefined {
  const data = isRecord(event.data) ? event.data : undefined;
  if (isUsername(data?.who)) return data.who;
  if (isUsername(event.text)) return event.text;
  return undefined;
}

export function createJoystickWhisperAutomation(input: {
  rules: WhisperRules;
  getStreamState: JoystickStreamStateReader;
  sendWhisper: (whisper: { username: string; text: string }) => Promise<unknown> | unknown;
  resolveGiftRecipients?: (event: unknown) => GiftRecipientResolution | Promise<GiftRecipientResolution>;
  attemptStore?: WhisperAttemptStore;
  now?: () => number;
}) {
  const attempted = new Set<string>();

  async function attempt(
    eventId: string,
    ruleName: keyof WhisperRules,
    rule: WhisperRule,
    username: string,
    errors: unknown[],
    sender?: string,
  ) {
    const key = JSON.stringify([eventId, ruleName, username.trim().toLowerCase()]);
    if (!isJoystickStreamLive(input.getStreamState)) return;
    if (input.attemptStore) {
      const claimed = await input.attemptStore.claimWhisperAttempt({
        eventId,
        rule: ruleName,
        recipient: username,
        attemptedAt: new Date((input.now ?? Date.now)()).toISOString(),
      });
      if (!claimed) return;
    } else {
      if (attempted.has(key)) return;
      // Mark before sending: a rejected action may still have reached Joystick.
      attempted.add(key);
    }
    if (!isJoystickStreamLive(input.getStreamState)) return;
    try {
      await input.sendWhisper({
        username,
        text: interpolateMessageTemplate(rule.message, { sender }),
      });
    } catch (error) {
      errors.push(error);
    }
  }

  return {
    async handleEvent(event: unknown, context: { subscriptionConfirmed: boolean }): Promise<void> {
      if (!isJoystickStreamLive(input.getStreamState)
        || context?.subscriptionConfirmed !== true || !isRecord(event) || event.v !== 2) return;
      if (typeof event.id !== 'string' || event.id.trim() === '') return;

      const route = event.type === 'followed' ? 'followed'
        : event.type === 'subscribed' ? 'subscribed'
          : event.type === 'resubscribed' ? 'resubscribed'
            : event.type === 'gifted_subscriptions' ? 'gifted_subscriptions'
              : undefined;
      if (!route) return;

      const errors: unknown[] = [];
      const data = isRecord(event.data) ? event.data : undefined;
      const sender = isUsername(data?.who) ? data.who : undefined;
      if (route === 'gifted_subscriptions') {
        if (validRule(input.rules.subscribed) && input.resolveGiftRecipients) {
          try {
            const resolution = await input.resolveGiftRecipients(event);
            if (resolution?.status === 'complete' && Array.isArray(resolution.usernames)
              && resolution.usernames.every(isUsername)) {
              for (const username of new Set(resolution.usernames)) {
                await attempt(event.id, 'subscribed', input.rules.subscribed, username, errors, sender);
              }
            }
          } catch (error) {
            // An unresolved recipient list is not evidence of a complete list.
            errors.push(error);
          }
        }

        const username = actorUsername(event);
        if (username && validRule(input.rules.giftSender)) {
          await attempt(event.id, 'giftSender', input.rules.giftSender, username, errors, sender);
        }
      } else {
        const username = actorUsername(event);
        const rule = input.rules[route];
        if (username && validRule(rule)) await attempt(event.id, route, rule, username, errors, sender);
      }

      if (errors.length > 0) throw errors[0];
    },
  };
}
