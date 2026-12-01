import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createLocalStore } from '../src/local-store.js';

type ActivityFeedRecord = {
  eventId: string;
  type: 'followed' | 'subscribed';
  username: string;
  occurredAt: string;
};

type ActivityFeedStore = {
  recordActivityFeed(input: ActivityFeedRecord): Promise<ActivityFeedRecord | null>;
  listActivityFeed(): Promise<ActivityFeedRecord[]>;
  close(): void;
};

const openLocalStore = createLocalStore as unknown as (
  file: string,
) => Promise<ActivityFeedStore>;

test('Activity Feed persists across SQLite reopen, lists newest first, and deduplicates event IDs', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'prismata-activity-feed-'));
  const file = path.join(directory, 'state.sqlite');
  let store: ActivityFeedStore | undefined;

  try {
    store = await openLocalStore(file);
    assert.equal(typeof store.recordActivityFeed, 'function',
      'SQLite store exposes durable Activity Feed recording');
    assert.equal(typeof store.listActivityFeed, 'function',
      'SQLite store exposes a distinct Activity Feed list');
    if (typeof store.recordActivityFeed !== 'function' || typeof store.listActivityFeed !== 'function') return;

    const older: ActivityFeedRecord = {
      eventId: 'activity-follow-old',
      type: 'followed',
      username: 'Ada',
      occurredAt: '2026-11-28T17:00:00.000Z',
    };
    const newer: ActivityFeedRecord = {
      eventId: 'activity-subscribe-new',
      type: 'subscribed',
      username: 'Cy',
      occurredAt: '2026-11-30T11:45:00.000Z',
    };
    const unsafeInput = {
      ...older,
      rawEnvelope: { data: { access_token: 'activity-raw-event-must-not-be-persisted' } },
    } as ActivityFeedRecord;

    assert.deepEqual(await store.recordActivityFeed(unsafeInput), older,
      'storage returns only the normalized feed record');
    assert.deepEqual(await store.recordActivityFeed(newer), newer);
    assert.equal(await store.recordActivityFeed(older), null,
      'duplicate event IDs do not create duplicate feed rows');
    assert.deepEqual(await store.listActivityFeed(), [newer, older],
      'entries are listed in reverse chronological order');

    store.close();
    store = await openLocalStore(file);
    assert.deepEqual(await store.listActivityFeed(), [newer, older],
      'feed entries survive closing and reopening the app database');
    assert.equal(await store.recordActivityFeed(older), null,
      'event-ID deduplication survives a restart');
  } finally {
    store?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('Activity Feed retains and lists only the newest 200 events across SQLite reopen', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'prismata-activity-feed-retention-'));
  const file = path.join(directory, 'state.sqlite');
  let store: ActivityFeedStore | undefined;

  try {
    store = await openLocalStore(file);
    const events: ActivityFeedRecord[] = Array.from({ length: 205 }, (_, index) => ({
      eventId: `activity-event-${String(index).padStart(3, '0')}`,
      type: index % 2 === 0 ? 'followed' : 'subscribed',
      username: `viewer-${index}`,
      occurredAt: new Date(Date.UTC(2026, 10, 1) + index * 1_000).toISOString(),
    }));
    const expected = events.slice(-200).reverse();

    for (const event of events) {
      assert.deepEqual(await store.recordActivityFeed(event), event);
    }

    store.close();
    store = await openLocalStore(file);
    const retained = await store.listActivityFeed();
    assert.equal(retained.length, 200,
      'only 200 distinct events should remain listed after reopening SQLite');
    assert.deepEqual(retained, expected,
      'the newest 200 distinct events should be listed newest first after reopening SQLite');
  } finally {
    store?.close();
    await rm(directory, { recursive: true, force: true });
  }
});
