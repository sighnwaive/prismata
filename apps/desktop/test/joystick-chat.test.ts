import assert from 'node:assert/strict';
import test from 'node:test';
import { createJoystickChatClient, createAuthenticatedJoystickChatSender } from '../src/joystick-chat.js';

test('Joystick public chat sends an ActionCable action for its authenticated channel without impersonation fields', async () => {
  const actions: Record<string, unknown>[] = [];
  const client = createJoystickChatClient({
    getStreamState: () => 'live',
    sendAction: async (action) => { actions.push(action); },
  });

  await client.sendMessage({ text: 'Hello ActionCable' });

  assert.deepEqual(actions, [{ action: 'send_message', text: 'Hello ActionCable' }]);
});

test('Joystick chat client forwards the documented ActionCable send_message action', async () => {
  const actions: Record<string, unknown>[] = [];
  const client = createJoystickChatClient({
    getStreamState: () => 'live',
    sendAction: async (action) => { actions.push(action); },
  });
  await client.sendMessage({ text: 'Flip a Coin' });
  assert.deepEqual(actions, [{ action: 'send_message', text: 'Flip a Coin' }]);
});

test('Joystick chat rejects invalid text and does not invent a channel field', async () => {
  const client = createJoystickChatClient({ getStreamState: () => 'live', sendAction: async () => {} });
  await assert.rejects(client.sendMessage({ text: '   ' }), /text is required/);
  await assert.rejects(client.sendMessage({ text: 42 as unknown as string }), /text must be a string/);
});

test('Joystick chat propagates ActionCable send errors', async () => {
  const client = createJoystickChatClient({
    getStreamState: () => 'live',
    sendAction: async () => { throw new Error('Joystick ActionCable connection is unavailable'); },
  });
  await assert.rejects(client.sendMessage({ text: 'hello' }), (error: unknown) =>
    error instanceof Error && /ActionCable connection is unavailable/.test(error.message));
});

test('authenticated sender uses the session token and safely skips without a session', async () => {
  const sent: string[] = [];
  const diagnostics: string[] = [];
  const sender = createAuthenticatedJoystickChatSender({
    getAccessToken: () => undefined,
    getStreamState: () => 'live',
    createClient: (accessToken) => ({ sendMessage: async ({ text }) => { sent.push(`${accessToken}:${text}`); return {}; } }),
    log: (message) => diagnostics.push(message),
  });

  await sender({ message: 'Flip a Coin' });
  assert.deepEqual(sent, []);
  assert.deepEqual(diagnostics, ['Joystick chat send skipped: authenticated session unavailable']);
});

test('stream-gate diagnostics do not falsely identify a reminder as Flip a Coin', async () => {
  const diagnostics: string[] = [];
  const sender = createAuthenticatedJoystickChatSender({
    getAccessToken: () => 'session-token',
    getStreamState: () => 'offline',
    log: (message) => diagnostics.push(message),
  });

  await sender({ message: 'My custom reminder' });

  assert.deepEqual(diagnostics, ['Joystick chat send skipped: stream is not live']);
  assert.doesNotMatch(diagnostics[0]!, /Flip a Coin/);
});

test('authenticated public sender sends a plain ActionCable message action', async () => {
  const actions: Array<Record<string, unknown>> = [];
  const sender = createAuthenticatedJoystickChatSender({
    getAccessToken: () => 'session-token',
    getStreamState: () => 'live',
    sendAction: async (action) => { actions.push(action); },
  });
  await sender({ message: 'Scheduled from Prismata' });
  assert.deepEqual(actions, [{ action: 'send_message', text: 'Scheduled from Prismata' }]);
});

test('manual reminder sender reports unavailable authentication to its caller', async () => {
  const sender = createAuthenticatedJoystickChatSender({
    getAccessToken: () => undefined,
    getStreamState: () => 'live',
    throwIfUnavailable: true,
  });
  await assert.rejects(sender({ message: 'Test reminder' }), /authenticated Joystick session unavailable/i);
});
