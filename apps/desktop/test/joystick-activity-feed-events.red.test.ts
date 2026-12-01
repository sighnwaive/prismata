import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import * as desktopServiceBoundary from '../src/desktop-service.js';

type ActivityFeedRecord = {
  eventId: string;
  type: 'followed' | 'subscribed';
  username: string;
  occurredAt: string;
};

const parseJoystickActivityFeedEvent = (desktopServiceBoundary as unknown as {
  parseJoystickActivityFeedEvent?: (event: unknown) => ActivityFeedRecord | null;
}).parseJoystickActivityFeedEvent;

test('activity feed parser accepts only normalized follow and subscription events', () => {
  assert.equal(typeof parseJoystickActivityFeedEvent, 'function',
    'desktop service exposes a parser dedicated to Activity Feed entries');
  if (!parseJoystickActivityFeedEvent) return;

  const followed = parseJoystickActivityFeedEvent({
    v: 2,
    type: 'followed',
    id: 'activity-follow-1',
    occurred_at: '2026-11-28T12:00:00.000-05:00',
    data: {
      who: '  Ada\n Lovelace  ',
      private_note: 'must not be retained',
      nested: { access_token: 'must not be retained' },
    },
    rawEnvelope: 'must not be retained',
  });
  assert.deepEqual(followed, {
    eventId: 'activity-follow-1',
    type: 'followed',
    username: 'Ada Lovelace',
    occurredAt: '2026-11-28T17:00:00.000Z',
  });
  assert.deepEqual(Object.keys(followed!).sort(), ['eventId', 'occurredAt', 'type', 'username'],
    'the parser returns only allowlisted event fields');
  assert.doesNotMatch(JSON.stringify(followed), /private_note|access_token|rawEnvelope|must not be retained/);

  assert.deepEqual(parseJoystickActivityFeedEvent({
    v: 2,
    type: 'subscribed',
    id: 'activity-subscribe-1',
    occurred_at: '2026-11-28T16:45:00.000Z',
    data: { who: 'Cy' },
  }), {
    eventId: 'activity-subscribe-1',
    type: 'subscribed',
    username: 'Cy',
    occurredAt: '2026-11-28T16:45:00.000Z',
  });

  for (const ignored of [
    { v: 2, type: 'resubscribed', id: 'not-in-feed', occurred_at: '2026-11-28T16:45:00.000Z', data: { who: 'Cy' } },
    { v: 2, type: 'tipped', id: 'not-in-feed', occurred_at: '2026-11-28T16:45:00.000Z', data: { who: 'Cy' } },
    { v: 1, type: 'followed', id: 'wrong-version', occurred_at: '2026-11-28T16:45:00.000Z', data: { who: 'Cy' } },
    { v: 2, type: 'followed', id: 'missing-time', data: { who: 'Cy' } },
    { v: 2, type: 'subscribed', id: 'invalid-time', occurred_at: 'not-a-date', data: { who: 'Cy' } },
    { v: 2, type: 'followed', id: 'missing-user', occurred_at: '2026-11-28T16:45:00.000Z', data: {} },
    { v: 2, type: 'followed', id: 'invalid-data', occurred_at: '2026-11-28T16:45:00.000Z', data: null },
  ]) {
    assert.equal(parseJoystickActivityFeedEvent(ignored), null,
      `only well-formed followed/subscribed v2 events are accepted: ${JSON.stringify(ignored)}`);
  }
});

test('Electron persists feed entries only from the shared live gateway event hook', async () => {
  const source = await readFile(new URL('../electron/main.mjs', import.meta.url), 'utf8');
  const hookStart = source.indexOf('todoEventHandler: async (event) =>');
  const hookEnd = source.indexOf('\n    createGateway:', hookStart);
  assert.ok(hookStart >= 0 && hookEnd > hookStart,
    'main wires event handling into the shared live Joystick gateway runtime');
  const hook = source.slice(hookStart, hookEnd);

  assert.match(hook, /parseJoystickActivityFeedEvent\s*\(\s*event\s*\)/,
    'live gateway envelopes are passed through the allowlisting parser');
  assert.match(hook, /activeLifecycle\.addActivityFeedFromJoystickEvent\s*\(/,
    'accepted follow/subscription events are persisted through the lifecycle');
  assert.doesNotMatch(hook, /joystickEventLogger|readFile|readdir|replay|backfill/i,
    'the feed is not imported from diagnostic event logs');
});
