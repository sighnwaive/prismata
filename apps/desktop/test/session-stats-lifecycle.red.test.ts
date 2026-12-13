import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createDesktopLifecycle } from '../src/desktop-lifecycle.js';
import { createDesktopService, parseJoystickActivityFeedEvent } from '../src/desktop-service.js';
import { createLocalStore } from '../src/local-store.js';

type ActivityFeedRecord = {
  eventId: string;
  type: 'followed' | 'subscribed';
  username: string;
  occurredAt: string;
};

type SessionHistoryRow = {
  sessionId: string;
  startedAt: string;
  followedCount: number;
  subscribedCount: number;
};

type SessionStatsLifecycle = {
  start(): Promise<unknown>;
  stop(): Promise<unknown>;
};

type SessionHistoryReaderStore = {
  listSessionHistory(): Promise<unknown[]>;
  close(): void;
};

const openReaderStore = createLocalStore as unknown as (
  file: string,
) => Promise<SessionHistoryReaderStore>;

const SESSION_ID = 'lifecycle-session-stats-1';
const SESSION_STARTED_AT = '2026-12-03T09:00:00.000Z';

function readSessionRow(row: unknown): SessionHistoryRow {
  const source = row as Record<string, unknown>;
  return {
    sessionId: String(source.sessionId ?? source.session_id),
    startedAt: String(source.startedAt ?? source.started_at),
    followedCount: Number(source.followedCount ?? source.followed_count),
    subscribedCount: Number(source.subscribedCount ?? source.subscribed_count),
  };
}

function findSessionRecordingEntryPoint(lifecycle: SessionStatsLifecycle): string | undefined {
  const surface = lifecycle as unknown as Record<string, unknown>;
  return ['recordSessionEventFromJoystickEvent', 'addSessionEventFromJoystickEvent', 'recordSessionEvent', 'addSessionEvent']
    .find((name) => typeof surface[name] === 'function');
}

function findSessionStatsChangeListenerName(lifecycle: SessionStatsLifecycle): string | undefined {
  const surface = lifecycle as unknown as Record<string, unknown>;
  return ['onSessionStatsChanged', 'onSessionTokenStatsChanged', 'onSessionTokenChanged', 'onSessionChanged']
    .find((name) => typeof surface[name] === 'function');
}

async function flushMicrotasks() {
  for (let index = 0; index < 8; index += 1) await Promise.resolve();
}

test('lifecycle records parsed followed/subscribed gateway events onto the session history row', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'prismata-session-stats-lifecycle-'));
  const dataFile = path.join(directory, 'state.sqlite');
  let lifecycle: SessionStatsLifecycle | undefined;
  let reader: SessionHistoryReaderStore | undefined;

  try {
    lifecycle = createDesktopLifecycle({
      dataFile,
      sessionId: SESSION_ID,
      sessionStartedAt: SESSION_STARTED_AT,
      serviceFactory: async (options) => createDesktopService({
        ...options,
        sessionId: SESSION_ID,
        sessionStartedAt: SESSION_STARTED_AT,
      } as Parameters<typeof createDesktopService>[0]),
    }) as unknown as SessionStatsLifecycle;
    await lifecycle.start();

    const entryName = findSessionRecordingEntryPoint(lifecycle);
    if (!entryName) {
      assert.fail('lifecycle exposes no session event recording entry point (expected something like recordSessionEventFromJoystickEvent) once per-run session stats wiring lands');
    }
    const entry = (lifecycle as unknown as Record<string, (input: unknown) => Promise<unknown>>)[entryName];

    const followed = parseJoystickActivityFeedEvent({
      v: 2,
      type: 'followed',
      id: 'lifecycle-session-follow-1',
      occurred_at: '2026-12-03T10:00:00.000Z',
      data: { who: 'Ada', private_note: 'must not be retained' },
    });
    const subscribed = parseJoystickActivityFeedEvent({
      v: 2,
      type: 'subscribed',
      id: 'lifecycle-session-subscribe-1',
      occurred_at: '2026-12-03T10:05:00.000Z',
      data: { who: 'Cy' },
    });
    assert.ok(followed, 'the followed gateway envelope parses into an Activity Feed record');
    assert.ok(subscribed, 'the subscribed gateway envelope parses into an Activity Feed record');

    await entry.call(lifecycle, followed);
    await entry.call(lifecycle, subscribed);
    await entry.call(lifecycle, followed);

    reader = await openReaderStore(dataFile);
    if (typeof reader.listSessionHistory !== 'function') {
      assert.fail('the local store must expose listSessionHistory() for the lifecycle test to verify session counts');
    }
    const history = (await reader.listSessionHistory()).map(readSessionRow);
    assert.ok(history.length >= 1, 'the lifecycle wiring creates a session_history row for the current run');
    const [row] = history;
    assert.equal(row.followedCount, 1, 'a parsed followed gateway event counts once on the session row');
    assert.equal(row.subscribedCount, 1, 'a parsed subscribed gateway event counts once on the session row');
  } finally {
    reader?.close();
    await lifecycle?.stop();
    await rm(directory, { recursive: true, force: true });
  }
});

test('lifecycle publishes session stats snapshots carrying followed counts on counter changes', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'prismata-session-stats-follow-listener-'));
  const dataFile = path.join(directory, 'state.sqlite');
  let lifecycle: SessionStatsLifecycle | undefined;

  try {
    lifecycle = createDesktopLifecycle({
      dataFile,
      sessionId: SESSION_ID,
      sessionStartedAt: SESSION_STARTED_AT,
      serviceFactory: async (options) => createDesktopService({
        ...options,
        sessionId: SESSION_ID,
        sessionStartedAt: SESSION_STARTED_AT,
      } as Parameters<typeof createDesktopService>[0]),
    }) as unknown as SessionStatsLifecycle;
    await lifecycle.start();

    const entryName = findSessionRecordingEntryPoint(lifecycle);
    if (!entryName) {
      assert.fail('lifecycle exposes no session event recording entry point (expected something like recordSessionEventFromJoystickEvent) once per-run session stats wiring lands');
    }
    const entry = (lifecycle as unknown as Record<string, (input: unknown) => Promise<unknown>>)[entryName];
    const listenerName = findSessionStatsChangeListenerName(lifecycle);
    if (!listenerName) {
      assert.fail('lifecycle exposes no session stats change listener (expected something like onSessionStatsChanged) once per-run session stats wiring lands');
    }

    const snapshots: Array<Record<string, unknown>> = [];
    const unsubscribe = (lifecycle as unknown as Record<string, (listener: (snapshot: Record<string, unknown>) => void) => () => void>)[listenerName]
      ((snapshot) => snapshots.push(snapshot));

    const followed = parseJoystickActivityFeedEvent({
      v: 2,
      type: 'followed',
      id: 'stats-listener-follow-1',
      occurred_at: '2026-12-03T10:00:00.000Z',
      data: { who: 'Ada', private_note: 'must not be retained' },
    });
    assert.ok(followed, 'the followed gateway envelope parses into an Activity Feed record');

    await entry.call(lifecycle, followed);
    await flushMicrotasks();

    assert.equal(snapshots.length, 1, 'recording a genuinely new followed event publishes exactly one session stats snapshot to listeners');
    const latest = snapshots.at(-1)!;
    assert.equal(String(latest.sessionId), SESSION_ID, 'the published snapshot carries the session identity');
    assert.equal(String(latest.startedAt), SESSION_STARTED_AT, 'the published snapshot carries the session start time');
    assert.equal(Number(latest.followedCount), 1, 'the published snapshot carries the incremented followed count');
    assert.equal(Number(latest.subscribedCount), 0, 'the published snapshot carries the subscribed count');
    assert.equal(Number(latest.tokenTotal), 0, 'the published snapshot carries the token total');

    await entry.call(lifecycle, followed);
    await flushMicrotasks();
    assert.equal(snapshots.length, 1, 'replaying an already counted followed event does not republish an unchanged counter');

    unsubscribe();
  } finally {
    await lifecycle?.stop();
    await rm(directory, { recursive: true, force: true });
  }
});

test('lifecycle publishes session stats snapshots carrying subscribed counts on counter changes', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'prismata-session-stats-subscribe-listener-'));
  const dataFile = path.join(directory, 'state.sqlite');
  let lifecycle: SessionStatsLifecycle | undefined;

  try {
    lifecycle = createDesktopLifecycle({
      dataFile,
      sessionId: SESSION_ID,
      sessionStartedAt: SESSION_STARTED_AT,
      serviceFactory: async (options) => createDesktopService({
        ...options,
        sessionId: SESSION_ID,
        sessionStartedAt: SESSION_STARTED_AT,
      } as Parameters<typeof createDesktopService>[0]),
    }) as unknown as SessionStatsLifecycle;
    await lifecycle.start();

    const entryName = findSessionRecordingEntryPoint(lifecycle);
    if (!entryName) {
      assert.fail('lifecycle exposes no session event recording entry point (expected something like recordSessionEventFromJoystickEvent) once per-run session stats wiring lands');
    }
    const entry = (lifecycle as unknown as Record<string, (input: unknown) => Promise<unknown>>)[entryName];
    const listenerName = findSessionStatsChangeListenerName(lifecycle);
    if (!listenerName) {
      assert.fail('lifecycle exposes no session stats change listener (expected something like onSessionStatsChanged) once per-run session stats wiring lands');
    }

    const snapshots: Array<Record<string, unknown>> = [];
    const unsubscribe = (lifecycle as unknown as Record<string, (listener: (snapshot: Record<string, unknown>) => void) => () => void>)[listenerName]
      ((snapshot) => snapshots.push(snapshot));

    const subscribed = parseJoystickActivityFeedEvent({
      v: 2,
      type: 'subscribed',
      id: 'stats-listener-subscribe-1',
      occurred_at: '2026-12-03T10:05:00.000Z',
      data: { who: 'Cy' },
    });
    assert.ok(subscribed, 'the subscribed gateway envelope parses into an Activity Feed record');

    await entry.call(lifecycle, subscribed);
    await flushMicrotasks();

    assert.equal(snapshots.length, 1, 'recording a genuinely new subscribed event publishes exactly one session stats snapshot to listeners');
    const latest = snapshots.at(-1)!;
    assert.equal(String(latest.sessionId), SESSION_ID, 'the published snapshot carries the session identity');
    assert.equal(String(latest.startedAt), SESSION_STARTED_AT, 'the published snapshot carries the session start time');
    assert.equal(Number(latest.followedCount), 0, 'the published snapshot carries the followed count');
    assert.equal(Number(latest.subscribedCount), 1, 'the published snapshot carries the incremented subscribed count');
    assert.equal(Number(latest.tokenTotal), 0, 'the published snapshot carries the token total');

    await entry.call(lifecycle, subscribed);
    await flushMicrotasks();
    assert.equal(snapshots.length, 1, 'replaying an already counted subscribed event does not republish an unchanged counter');

    unsubscribe();
  } finally {
    await lifecycle?.stop();
    await rm(directory, { recursive: true, force: true });
  }
});