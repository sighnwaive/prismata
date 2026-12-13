import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createDesktopLifecycle } from '../src/desktop-lifecycle.js';
import { createDesktopService, parseJoystickTipHistoryEvent } from '../src/desktop-service.js';
import { createLocalStore } from '../src/local-store.js';

type TipHistoryEntry = {
  eventId: string;
  title: string;
  viewer?: string;
  amount?: number;
  occurredAt?: string;
  source?: 'Tips';
};

type SessionHistoryRow = {
  sessionId: string;
  startedAt: string;
  followedCount: number;
  subscribedCount: number;
  tokenTotal: number;
};

type SessionTokenLifecycle = {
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

const SESSION_ID = 'lifecycle-session-tokens-1';
const SESSION_STARTED_AT = '2026-12-03T09:00:00.000Z';

function readSessionRow(row: unknown): SessionHistoryRow {
  const source = row as Record<string, unknown>;
  return {
    sessionId: String(source.sessionId ?? source.session_id),
    startedAt: String(source.startedAt ?? source.started_at),
    followedCount: Number(source.followedCount ?? source.followed_count),
    subscribedCount: Number(source.subscribedCount ?? source.subscribed_count),
    tokenTotal: Number(source.tokenTotal ?? source.token_total),
  };
}

function findSessionTokenRecordingEntryPoint(lifecycle: SessionTokenLifecycle): string | undefined {
  const surface = lifecycle as unknown as Record<string, unknown>;
  return ['recordSessionTokenEventFromJoystickEvent', 'addSessionTokenEventFromJoystickEvent', 'recordTokenEvent', 'addTokenEvent']
    .find((name) => typeof surface[name] === 'function');
}

function findSessionStatsChangeListenerName(lifecycle: SessionTokenLifecycle): string | undefined {
  const surface = lifecycle as unknown as Record<string, unknown>;
  return ['onSessionStatsChanged', 'onSessionTokenStatsChanged', 'onSessionTokenChanged', 'onSessionChanged']
    .find((name) => typeof surface[name] === 'function');
}

function tipEnvelope(id: string, amount?: number) {
  return {
    v: 2,
    type: 'tipped',
    topic: 'channel.tip',
    id,
    occurred_at: '2026-12-03T10:00:00.000Z',
    data: { who: 'Ada', is_test: false, ...(amount === undefined ? {} : { how_much: amount }) },
  };
}

async function flushMicrotasks() {
  for (let index = 0; index < 8; index += 1) await Promise.resolve();
}

test('lifecycle records parsed tip token amounts onto the session row with replay dedupe', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'prismata-session-token-lifecycle-'));
  const dataFile = path.join(directory, 'state.sqlite');
  let lifecycle: SessionTokenLifecycle | undefined;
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
    }) as unknown as SessionTokenLifecycle;
    await lifecycle.start();

    const entryName = findSessionTokenRecordingEntryPoint(lifecycle);
    if (!entryName) {
      assert.fail('lifecycle exposes no session token recording entry point (expected something like recordSessionTokenEventFromJoystickEvent) once per-run session token wiring lands');
    }
    const entry = (lifecycle as unknown as Record<string, (input: unknown) => Promise<unknown>>)[entryName];

    const first = parseJoystickTipHistoryEvent(tipEnvelope('lifecycle-token-tip-1', 10));
    const second = parseJoystickTipHistoryEvent(tipEnvelope('lifecycle-token-tip-2', 5));
    const withoutAmount = parseJoystickTipHistoryEvent(tipEnvelope('lifecycle-token-tip-3'));
    assert.ok(first, 'the tipped gateway envelope parses into a tip history record');
    assert.ok(second, 'a second tipped envelope parses into a tip history record');
    assert.ok(withoutAmount, 'a tipped envelope without an amount still parses');
    assert.equal(first.amount, 10, 'the parsed tip carries its token amount');
    assert.equal(withoutAmount.amount, undefined, 'a tip without how_much carries no amount');

    await entry.call(lifecycle, first);
    await entry.call(lifecycle, first);
    await entry.call(lifecycle, second);
    await entry.call(lifecycle, withoutAmount);

    reader = await openReaderStore(dataFile);
    if (typeof reader.listSessionHistory !== 'function') {
      assert.fail('the local store must expose listSessionHistory() for the lifecycle test to verify session token totals');
    }
    const history = (await reader.listSessionHistory()).map(readSessionRow);
    assert.ok(history.length >= 1, 'the lifecycle wiring creates a session_history row for the current run');
    const [row] = history;
    assert.equal(row.sessionId, SESSION_ID, 'the session row belongs to the current run identity');
    assert.equal(row.tokenTotal, 15, 'token amounts from parsed tip events accumulate, replays dedupe, and amount-less tips contribute zero');
  } finally {
    reader?.close();
    await lifecycle?.stop();
    await rm(directory, { recursive: true, force: true });
  }
});

test('lifecycle publishes session stats snapshots carrying the token total on counter changes', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'prismata-session-token-listener-'));
  const dataFile = path.join(directory, 'state.sqlite');
  let lifecycle: SessionTokenLifecycle | undefined;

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
    }) as unknown as SessionTokenLifecycle;
    await lifecycle.start();

    const entryName = findSessionTokenRecordingEntryPoint(lifecycle);
    if (!entryName) {
      assert.fail('lifecycle exposes no session token recording entry point (expected something like recordSessionTokenEventFromJoystickEvent) once per-run session token wiring lands');
    }
    const entry = (lifecycle as unknown as Record<string, (input: unknown) => Promise<unknown>>)[entryName];
    const listenerName = findSessionStatsChangeListenerName(lifecycle);
    if (!listenerName) {
      assert.fail('lifecycle exposes no session stats change listener (expected something like onSessionStatsChanged) once per-run session token wiring lands');
    }

    const snapshots: Array<Record<string, unknown>> = [];
    const unsubscribe = (lifecycle as unknown as Record<string, (listener: (snapshot: Record<string, unknown>) => void) => () => void>)[listenerName]
      ((snapshot) => snapshots.push(snapshot));

    const tip = parseJoystickTipHistoryEvent(tipEnvelope('lifecycle-listener-tip-1', 10));
    assert.ok(tip, 'the tipped gateway envelope parses into a tip history record');
    await entry.call(lifecycle, tip);
    await flushMicrotasks();

    assert.ok(snapshots.length >= 1, 'recording a new token event publishes a session stats snapshot to listeners');
    const latest = snapshots.at(-1)!;
    assert.equal(String(latest.sessionId), SESSION_ID, 'the published snapshot carries the session identity');
    assert.equal(String(latest.startedAt), SESSION_STARTED_AT, 'the published snapshot carries the session start time');
    assert.equal(Number(latest.followedCount), 0, 'the published snapshot carries followed counts');
    assert.equal(Number(latest.subscribedCount), 0, 'the published snapshot carries subscribed counts');
    assert.equal(Number(latest.tokenTotal), 10, 'the published snapshot carries the session token total');

    const publishedCount = snapshots.length;
    await entry.call(lifecycle, tip);
    await flushMicrotasks();
    assert.equal(snapshots.length, publishedCount, 'replaying an already counted token event does not republish an unchanged counter');

    unsubscribe();
    await entry.call(lifecycle, parseJoystickTipHistoryEvent(tipEnvelope('lifecycle-listener-tip-2', 5)));
    await flushMicrotasks();
    assert.equal(snapshots.length, publishedCount, 'unsubscribed listeners stop receiving session stats snapshots');
  } finally {
    await lifecycle?.stop();
    await rm(directory, { recursive: true, force: true });
  }
});