import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createLocalStore } from '../src/local-store.js';

type SessionEventInput = {
  eventId: string;
  type: 'followed' | 'subscribed';
  occurredAt: string;
};

type SessionHistoryRow = {
  sessionId: string;
  startedAt: string;
  followedCount: number;
  subscribedCount: number;
};

type SessionStatsStore = {
  recordSessionEvent(input: SessionEventInput): Promise<boolean | undefined>;
  listSessionHistory(): Promise<unknown[]>;
  recordActivityFeed(input: { eventId: string; type: 'followed' | 'subscribed'; username: string; occurredAt: string }): Promise<unknown>;
  listActivityFeed(): Promise<unknown[]>;
  close(): void;
};

const openLocalStore = createLocalStore as unknown as (
  file: string,
  options?: { now?: () => number; sessionId?: string; sessionStartedAt?: string },
) => Promise<SessionStatsStore>;

function readSessionRow(row: unknown): SessionHistoryRow {
  const source = row as Record<string, unknown>;
  return {
    sessionId: String(source.sessionId ?? source.session_id),
    startedAt: String(source.startedAt ?? source.started_at),
    followedCount: Number(source.followedCount ?? source.followed_count),
    subscribedCount: Number(source.subscribedCount ?? source.subscribed_count),
  };
}

function requireSessionStoreApi(store: SessionStatsStore): void {
  if (typeof store.recordSessionEvent !== 'function' || typeof store.listSessionHistory !== 'function') {
    assert.fail('createLocalStore must expose recordSessionEvent({ eventId, type, occurredAt }) and listSessionHistory() once per-run session stats are implemented');
  }
}

test('opening the store with a session id guarantees one session_history row with zero counts', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'prismata-session-stats-open-'));
  const file = path.join(directory, 'state.sqlite');
  let store: SessionStatsStore | undefined;

  try {
    store = await openLocalStore(file, { sessionId: 'session-alpha', sessionStartedAt: '2026-12-01T09:00:00.000Z' });
    requireSessionStoreApi(store);

    const history = (await store.listSessionHistory()).map(readSessionRow);
    assert.equal(history.length, 1, 'opening with a session id guarantees exactly one session_history row');
    const [row] = history;
    assert.equal(row.sessionId, 'session-alpha');
    assert.equal(row.startedAt, '2026-12-01T09:00:00.000Z');
    assert.equal(row.followedCount, 0, 'a fresh session starts with zero followed counts');
    assert.equal(row.subscribedCount, 0, 'a fresh session starts with zero subscribed counts');
  } finally {
    store?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('recordSessionEvent increments only the counter matching the event type', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'prismata-session-stats-types-'));
  const file = path.join(directory, 'state.sqlite');
  let store: SessionStatsStore | undefined;

  try {
    store = await openLocalStore(file, { sessionId: 'session-alpha', sessionStartedAt: '2026-12-01T09:00:00.000Z' });
    requireSessionStoreApi(store);

    assert.equal(
      await store.recordSessionEvent({ eventId: 'session-follow-1', type: 'followed', occurredAt: '2026-12-01T09:05:00.000Z' }),
      true,
      'a newly counted followed event is reported as new',
    );
    let [row] = (await store.listSessionHistory()).map(readSessionRow);
    assert.equal(row.followedCount, 1, 'a followed event increments only followed_count');
    assert.equal(row.subscribedCount, 0, 'a followed event does not touch subscribed_count');

    assert.equal(
      await store.recordSessionEvent({ eventId: 'session-subscribe-1', type: 'subscribed', occurredAt: '2026-12-01T09:10:00.000Z' }),
      true,
      'a newly counted subscribed event is reported as new',
    );
    [row] = (await store.listSessionHistory()).map(readSessionRow);
    assert.equal(row.followedCount, 1, 'a subscribed event does not touch followed_count');
    assert.equal(row.subscribedCount, 1, 'a subscribed event increments only subscribed_count');
  } finally {
    store?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('replaying an event id does not double-count while distinct ids keep incrementing', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'prismata-session-stats-dedupe-'));
  const file = path.join(directory, 'state.sqlite');
  let store: SessionStatsStore | undefined;

  try {
    store = await openLocalStore(file, { sessionId: 'session-alpha', sessionStartedAt: '2026-12-01T09:00:00.000Z' });
    requireSessionStoreApi(store);

    await store.recordSessionEvent({ eventId: 'session-follow-1', type: 'followed', occurredAt: '2026-12-01T09:05:00.000Z' });
    assert.equal(
      await store.recordSessionEvent({ eventId: 'session-follow-1', type: 'followed', occurredAt: '2026-12-01T09:05:00.000Z' }),
      false,
      'replaying the same event id is not newly counted',
    );
    let [row] = (await store.listSessionHistory()).map(readSessionRow);
    assert.equal(row.followedCount, 1, 'replaying an event id does not double-count the session counter');

    await store.recordSessionEvent({ eventId: 'session-follow-2', type: 'followed', occurredAt: '2026-12-01T09:15:00.000Z' });
    [row] = (await store.listSessionHistory()).map(readSessionRow);
    assert.equal(row.followedCount, 2, 'a distinct event id increments the counter again');
  } finally {
    store?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('reopening with the same session id continues the existing row instead of duplicating it', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'prismata-session-stats-same-session-'));
  const file = path.join(directory, 'state.sqlite');
  let store: SessionStatsStore | undefined;

  try {
    store = await openLocalStore(file, { sessionId: 'session-alpha', sessionStartedAt: '2026-12-01T09:00:00.000Z' });
    requireSessionStoreApi(store);
    await store.recordSessionEvent({ eventId: 'reopen-follow-1', type: 'followed', occurredAt: '2026-12-01T09:05:00.000Z' });
    await store.recordSessionEvent({ eventId: 'reopen-follow-2', type: 'followed', occurredAt: '2026-12-01T09:06:00.000Z' });
    await store.recordSessionEvent({ eventId: 'reopen-subscribe-1', type: 'subscribed', occurredAt: '2026-12-01T09:07:00.000Z' });
    store.close();

    store = await openLocalStore(file, { sessionId: 'session-alpha', sessionStartedAt: '2026-12-01T09:00:00.000Z' });
    const history = (await store.listSessionHistory()).map(readSessionRow);
    assert.equal(history.length, 1, 'reopening with the same session id does not create a duplicate session row');
    const [row] = history;
    assert.equal(row.sessionId, 'session-alpha');
    assert.equal(row.startedAt, '2026-12-01T09:00:00.000Z', 'the original session start time is preserved');
    assert.equal(row.followedCount, 2);
    assert.equal(row.subscribedCount, 1);

    await store.recordSessionEvent({ eventId: 'reopen-follow-3', type: 'followed', occurredAt: '2026-12-01T09:20:00.000Z' });
    await store.recordSessionEvent({ eventId: 'reopen-follow-1', type: 'followed', occurredAt: '2026-12-01T09:05:00.000Z' });
    const [continued] = (await store.listSessionHistory()).map(readSessionRow);
    assert.equal(continued.followedCount, 3, 'counting continues onto the existing row after reopen');
    assert.equal(continued.subscribedCount, 1, 'the dedupe ledger survives reopen so replays stay uncounted');
  } finally {
    store?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('reopening with a different session id adds a second row newest-first and keeps old counts intact', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'prismata-session-stats-new-session-'));
  const file = path.join(directory, 'state.sqlite');
  let store: SessionStatsStore | undefined;

  try {
    store = await openLocalStore(file, { sessionId: 'session-alpha', sessionStartedAt: '2026-12-01T09:00:00.000Z' });
    requireSessionStoreApi(store);
    await store.recordSessionEvent({ eventId: 'alpha-follow-1', type: 'followed', occurredAt: '2026-12-01T09:05:00.000Z' });
    await store.recordSessionEvent({ eventId: 'alpha-subscribe-1', type: 'subscribed', occurredAt: '2026-12-01T09:06:00.000Z' });
    store.close();

    store = await openLocalStore(file, { sessionId: 'session-beta', sessionStartedAt: '2026-12-02T09:00:00.000Z' });
    await store.recordSessionEvent({ eventId: 'beta-follow-1', type: 'followed', occurredAt: '2026-12-02T09:05:00.000Z' });

    const history = (await store.listSessionHistory()).map(readSessionRow);
    assert.equal(history.length, 2, 'a different session id creates a second session row');
    assert.equal(history[0].sessionId, 'session-beta', 'listSessionHistory returns the newest started_at first');
    assert.equal(history[0].followedCount, 1);
    assert.equal(history[0].subscribedCount, 0);
    assert.equal(history[1].sessionId, 'session-alpha');
    assert.equal(history[1].followedCount, 1, 'the previous session row keeps its own counts');
    assert.equal(history[1].subscribedCount, 1, 'the previous session row is not mutated by the new session');
  } finally {
    store?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('a store opened without session identity creates no session rows and keeps existing behavior', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'prismata-session-stats-no-session-'));
  const file = path.join(directory, 'state.sqlite');
  let store: SessionStatsStore | undefined;
  let database: Database.Database | undefined;

  try {
    store = await openLocalStore(file);
    const feedEntry = { eventId: 'regression-feed-1', type: 'followed' as const, username: 'Ada', occurredAt: '2026-12-01T09:05:00.000Z' };
    assert.deepEqual(await store.recordActivityFeed(feedEntry), feedEntry, 'existing Activity Feed recording still works');
    assert.deepEqual(await store.listActivityFeed(), [feedEntry], 'existing Activity Feed listing still works');

    database = new Database(file, { readonly: true });
    const table = database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session_history'").get();
    const rowCount = table
      ? (database.prepare('SELECT COUNT(*) AS count FROM session_history').get() as { count: number }).count
      : 0;
    assert.equal(rowCount, 0, 'a store opened without a session id creates no session_history rows');

    assert.equal(typeof store.listSessionHistory, 'function',
      'createLocalStore must expose listSessionHistory() even when no session id is provided, so per-run session stats are testable');
    assert.deepEqual(await store.listSessionHistory(), [], 'a store opened without a session id lists no session history');
  } finally {
    database?.close();
    store?.close();
    await rm(directory, { recursive: true, force: true });
  }
});