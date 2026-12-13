import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createLocalStore } from '../src/local-store.js';

type SessionTokenEventInput = {
  eventId: string;
  amount?: number;
  occurredAt?: string;
};

type SessionHistoryRow = {
  sessionId: string;
  startedAt: string;
  followedCount: number;
  subscribedCount: number;
  tokenTotal: number;
};

type SessionStatsStore = {
  schemaVersion?: number;
  recordSessionEvent(input: { eventId: string; type: 'followed' | 'subscribed'; occurredAt: string }): Promise<boolean | undefined>;
  recordSessionTokenEvent(input: SessionTokenEventInput): Promise<boolean | undefined>;
  listSessionHistory(): Promise<unknown[]>;
  close(): void;
};

const openLocalStore = createLocalStore as unknown as (
  file: string,
  options?: { now?: () => number; sessionId?: string; sessionStartedAt?: string },
) => Promise<SessionStatsStore>;

// The exact v12 schema shape the store produced before per-run token totals:
// session_history has no token_total column and session_events only counts
// followed/subscribed events. Built directly so the upgrade path is exercised
// against a real pre-v13 database rather than a freshly migrated one.
const V12_SCHEMA = `
  CREATE TABLE settings (id INTEGER PRIMARY KEY CHECK (id = 1), value TEXT NOT NULL, revision INTEGER NOT NULL, updated_at TEXT NOT NULL, origin TEXT NOT NULL);
  INSERT INTO settings VALUES (1, '{}', 0, '1970-01-01T00:00:00.000Z', 'desktop');
  CREATE TABLE devices (device_id TEXT PRIMARY KEY, device_name TEXT NOT NULL, public_key TEXT NOT NULL, created_at TEXT NOT NULL, revoked_at TEXT, last_seen_at TEXT);
  CREATE TABLE pairing_challenges (challenge TEXT PRIMARY KEY, expires_at TEXT NOT NULL);
  CREATE TABLE sessions (session_id TEXT PRIMARY KEY, device_id TEXT NOT NULL, refresh_hash TEXT NOT NULL, expires_at TEXT NOT NULL, created_at TEXT NOT NULL, revoked_at TEXT, FOREIGN KEY (device_id) REFERENCES devices(device_id));
  CREATE TABLE connection_requests (request_id TEXT PRIMARY KEY, device_id TEXT NOT NULL, device_name TEXT NOT NULL, public_key TEXT NOT NULL, code_hash TEXT NOT NULL, expires_at TEXT NOT NULL, status TEXT NOT NULL, attempts INTEGER NOT NULL, created_at TEXT NOT NULL, approved_at TEXT, request_proof_hash TEXT NOT NULL DEFAULT '');
  CREATE TABLE joystick_whisper_attempts (
    event_id TEXT NOT NULL,
    rule TEXT NOT NULL CHECK (rule IN ('followed', 'subscribed', 'resubscribed', 'giftSender')),
    normalized_recipient TEXT NOT NULL,
    attempted_at TEXT NOT NULL,
    PRIMARY KEY (event_id, rule, normalized_recipient)
  );
  CREATE INDEX joystick_whisper_attempts_attempted_at ON joystick_whisper_attempts (attempted_at);
  CREATE TABLE todos (
    id TEXT PRIMARY KEY,
    item_name TEXT NOT NULL,
    viewer TEXT,
    note TEXT,
    created_at TEXT NOT NULL,
    completed_at TEXT,
    token_amount REAL,
    occurred_at TEXT,
    source TEXT
  );
  CREATE INDEX todos_completed_at ON todos (completed_at);
  CREATE TABLE joystick_todo_event_ids (
    event_id TEXT PRIMARY KEY,
    claimed_at TEXT NOT NULL
  );
  CREATE INDEX joystick_todo_event_ids_claimed_at ON joystick_todo_event_ids (claimed_at);
  CREATE TABLE tip_history (
    event_id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    viewer TEXT,
    amount REAL,
    occurred_at TEXT,
    source TEXT
  );
  CREATE TABLE activity_feed (
    event_id TEXT PRIMARY KEY,
    type TEXT NOT NULL CHECK (type IN ('followed', 'subscribed')),
    username TEXT NOT NULL,
    occurred_at TEXT NOT NULL
  );
  CREATE INDEX activity_feed_occurred_at ON activity_feed (occurred_at DESC);
  CREATE TABLE session_history (
    session_id TEXT PRIMARY KEY,
    started_at TEXT NOT NULL,
    followed_count INTEGER NOT NULL DEFAULT 0,
    subscribed_count INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE session_events (
    event_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    type TEXT NOT NULL CHECK (type IN ('followed', 'subscribed')),
    occurred_at TEXT NOT NULL
  );
  CREATE INDEX session_events_session_id ON session_events (session_id);
  PRAGMA user_version = 12;`;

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

function requireTokenStoreApi(store: SessionStatsStore): void {
  if (typeof store.recordSessionTokenEvent !== 'function') {
    assert.fail('createLocalStore must expose recordSessionTokenEvent({ eventId, amount, occurredAt }) once per-run session token totals are implemented');
  }
}

test('upgrading a v12 database to schema v13 adds token totals without rebuilding the event ledger', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'prismata-session-token-upgrade-'));
  const file = path.join(directory, 'state.sqlite');
  let fixture: Database.Database | undefined;
  let store: SessionStatsStore | undefined;
  let reader: Database.Database | undefined;

  try {
    fixture = new Database(file);
    fixture.exec(V12_SCHEMA);
    fixture.prepare('INSERT INTO session_history (session_id, started_at, followed_count, subscribed_count) VALUES (?, ?, ?, ?)')
      .run('session-alpha', '2026-12-01T09:00:00.000Z', 2, 1);
    fixture.prepare('INSERT INTO session_events (event_id, session_id, type, occurred_at) VALUES (?, ?, ?, ?)')
      .run('v12-follow-1', 'session-alpha', 'followed', '2026-12-01T09:05:00.000Z');
    fixture.close();
    fixture = undefined;

    store = await openLocalStore(file, { sessionId: 'session-alpha', sessionStartedAt: '2026-12-01T09:00:00.000Z' });

    reader = new Database(file, { readonly: true });
    assert.equal(Number(reader.pragma('user_version', { simple: true })), 13,
      'opening a v12 database advances user_version to 13');
    assert.equal(store.schemaVersion, 13,
      'the store reports schema version 13 once per-run token totals land');

    const historyColumns = (reader.prepare('PRAGMA table_info(session_history)').all() as Array<{ name: string }>)
      .map((column) => column.name);
    assert.ok(historyColumns.includes('token_total'),
      'session_history gains a token_total column in schema v13');

    const tokenEventTables = reader.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session_token_events'").all();
    assert.equal(tokenEventTables.length, 1,
      'schema v13 adds a dedicated session_token_events dedupe ledger');

    const tokenEventColumns = (reader.prepare('PRAGMA table_info(session_token_events)').all() as Array<{ name: string }>)
      .map((column) => column.name);
    for (const column of ['event_id', 'session_id', 'amount', 'occurred_at']) {
      assert.ok(tokenEventColumns.includes(column), `session_token_events has a ${column} column`);
    }

    const tokenEventIndexes = reader.prepare('PRAGMA index_list(session_token_events)').all() as Array<{ name: string }>;
    let hasSessionIdIndex = false;
    for (const index of tokenEventIndexes) {
      const columns = reader.prepare(`PRAGMA index_info("${index.name}")`).all() as Array<{ name: string }>;
      if (columns.some((column) => column.name === 'session_id')) hasSessionIdIndex = true;
    }
    assert.ok(hasSessionIdIndex, 'session_token_events has an index on session_id');

    const sessionEventTable = reader.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'session_events'").get() as { sql: string } | undefined;
    assert.ok(sessionEventTable, 'the v12 session_events ledger survives the upgrade');
    assert.match(sessionEventTable.sql, /CHECK\s*\(\s*type\s+IN\s*\(\s*'followed'\s*,\s*'subscribed'\s*\)\s*\)/i,
      'the token-total migration is purely additive: session_events keeps its followed/subscribed-only CHECK and is not rebuilt');
    const eventCount = (reader.prepare('SELECT COUNT(*) AS count FROM session_events').get() as { count: number }).count;
    assert.equal(eventCount, 1, 'existing session_events rows survive the upgrade');

    store.close();
    store = await openLocalStore(file, { sessionId: 'session-alpha', sessionStartedAt: '2026-12-01T09:00:00.000Z' });
    const history = (await store.listSessionHistory()).map(readSessionRow);
    assert.equal(history.length, 1, 'the upgraded database keeps exactly one session row');
    const [row] = history;
    assert.equal(row.sessionId, 'session-alpha');
    assert.equal(row.followedCount, 2, 'the v12 followed count survives the upgrade');
    assert.equal(row.subscribedCount, 1, 'the v12 subscribed count survives the upgrade');
    assert.equal(row.tokenTotal, 0, 'an upgraded session starts counting tokens at zero');
  } finally {
    fixture?.close();
    reader?.close();
    store?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('recordSessionTokenEvent accumulates tip token amounts on the session row', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'prismata-session-token-amounts-'));
  const file = path.join(directory, 'state.sqlite');
  let store: SessionStatsStore | undefined;

  try {
    store = await openLocalStore(file, { sessionId: 'session-alpha', sessionStartedAt: '2026-12-01T09:00:00.000Z' });
    requireTokenStoreApi(store);

    let [row] = (await store.listSessionHistory()).map(readSessionRow);
    assert.equal(row.tokenTotal, 0, 'a fresh session starts with a zero token total');

    assert.equal(
      await store.recordSessionTokenEvent({ eventId: 'token-tip-1', amount: 10, occurredAt: '2026-12-01T09:05:00.000Z' }),
      true,
      'a newly counted token event is reported as new',
    );
    [row] = (await store.listSessionHistory()).map(readSessionRow);
    assert.equal(row.tokenTotal, 10, 'the first token event adds its amount to the session token total');

    assert.equal(
      await store.recordSessionTokenEvent({ eventId: 'token-tip-2', amount: 5, occurredAt: '2026-12-01T09:10:00.000Z' }),
      true,
      'a second distinct token event is also newly counted',
    );
    [row] = (await store.listSessionHistory()).map(readSessionRow);
    assert.equal(row.tokenTotal, 15, 'token amounts accumulate across events');
  } finally {
    store?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('replaying a token event id does not double-count while distinct ids keep accumulating', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'prismata-session-token-dedupe-'));
  const file = path.join(directory, 'state.sqlite');
  let store: SessionStatsStore | undefined;

  try {
    store = await openLocalStore(file, { sessionId: 'session-alpha', sessionStartedAt: '2026-12-01T09:00:00.000Z' });
    requireTokenStoreApi(store);

    await store.recordSessionTokenEvent({ eventId: 'token-tip-1', amount: 10, occurredAt: '2026-12-01T09:05:00.000Z' });
    assert.equal(
      await store.recordSessionTokenEvent({ eventId: 'token-tip-1', amount: 10, occurredAt: '2026-12-01T09:05:00.000Z' }),
      false,
      'replaying the same token event id is not newly counted',
    );
    let [row] = (await store.listSessionHistory()).map(readSessionRow);
    assert.equal(row.tokenTotal, 10, 'replaying a token event id does not double-count the token total');

    await store.recordSessionTokenEvent({ eventId: 'token-tip-2', amount: 7, occurredAt: '2026-12-01T09:15:00.000Z' });
    [row] = (await store.listSessionHistory()).map(readSessionRow);
    assert.equal(row.tokenTotal, 17, 'a distinct token event id accumulates again');
  } finally {
    store?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('invalid or missing token amounts contribute zero but stay deduped', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'prismata-session-token-invalid-'));
  const file = path.join(directory, 'state.sqlite');
  let store: SessionStatsStore | undefined;

  try {
    store = await openLocalStore(file, { sessionId: 'session-alpha', sessionStartedAt: '2026-12-01T09:00:00.000Z' });
    requireTokenStoreApi(store);

    const invalidEvents: SessionTokenEventInput[] = [
      { eventId: 'token-missing-amount', occurredAt: '2026-12-01T09:05:00.000Z' },
      { eventId: 'token-negative-amount', amount: -5, occurredAt: '2026-12-01T09:06:00.000Z' },
      { eventId: 'token-string-amount', amount: '10' as unknown as number, occurredAt: '2026-12-01T09:07:00.000Z' },
      { eventId: 'token-unsafe-amount', amount: Number.MAX_SAFE_INTEGER + 1, occurredAt: '2026-12-01T09:08:00.000Z' },
    ];
    for (const event of invalidEvents) {
      assert.equal(
        await store.recordSessionTokenEvent(event),
        true,
        `an event with an invalid amount (${event.eventId}) is still newly recorded even though it contributes zero`,
      );
      assert.equal(
        await store.recordSessionTokenEvent(event),
        false,
        `an invalid-amount event (${event.eventId}) stays deduped on replay`,
      );
    }
    const [row] = (await store.listSessionHistory()).map(readSessionRow);
    assert.equal(row.tokenTotal, 0, 'invalid or missing token amounts never add to the session token total');
  } finally {
    store?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('token totals continue across reopen and stay absent without a session identity', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'prismata-session-token-reopen-'));
  const file = path.join(directory, 'state.sqlite');
  let store: SessionStatsStore | undefined;
  let anonymous: SessionStatsStore | undefined;

  try {
    store = await openLocalStore(file, { sessionId: 'session-alpha', sessionStartedAt: '2026-12-01T09:00:00.000Z' });
    requireTokenStoreApi(store);
    assert.equal(await store.recordSessionTokenEvent({ eventId: 'reopen-token-1', amount: 10, occurredAt: '2026-12-01T09:05:00.000Z' }), true);
    store.close();

    store = await openLocalStore(file, { sessionId: 'session-alpha', sessionStartedAt: '2026-12-01T09:00:00.000Z' });
    let [row] = (await store.listSessionHistory()).map(readSessionRow);
    assert.equal(row.tokenTotal, 10, 'reopening with the same session id continues the existing token total');
    await store.recordSessionTokenEvent({ eventId: 'reopen-token-2', amount: 5, occurredAt: '2026-12-01T09:06:00.000Z' });
    [row] = (await store.listSessionHistory()).map(readSessionRow);
    assert.equal(row.tokenTotal, 15, 'token accumulation continues onto the reopened row');
    store.close();

    anonymous = await openLocalStore(file);
    requireTokenStoreApi(anonymous);
    assert.equal(
      await anonymous.recordSessionTokenEvent({ eventId: 'anonymous-token-1', amount: 10, occurredAt: '2026-12-01T09:07:00.000Z' }),
      false,
      'a store opened without a session identity reports token events as uncounted',
    );
    const history = (await anonymous.listSessionHistory()).map(readSessionRow);
    assert.equal(history.length, 1, 'the anonymous connection still sees the existing session row');
    assert.equal(history[0].tokenTotal, 15, 'the anonymous connection does not mutate the token total');
  } finally {
    anonymous?.close();
    store?.close();
    await rm(directory, { recursive: true, force: true });
  }
});