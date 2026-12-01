import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import * as preloadApiBoundary from '../electron/preload-api.js';

type ActivityFeedRecord = {
  eventId: string;
  type: 'followed' | 'subscribed';
  username: string;
  occurredAt: string;
};

type ActivityFeedPreloadApi = {
  list: () => Promise<ActivityFeedRecord[]>;
  onListChanged: (listener: (snapshot: ActivityFeedRecord[]) => void) => () => void;
};

const createActivityFeedPreloadApi = (preloadApiBoundary as unknown as {
  createActivityFeedPreloadApi?: (input: ActivityFeedPreloadApi) => ActivityFeedPreloadApi;
}).createActivityFeedPreloadApi;

test('typed Activity Feed preload boundary is read-only and unsubscribes safely', async () => {
  assert.equal(typeof createActivityFeedPreloadApi, 'function',
    'preload-api defines a typed Activity Feed boundary');
  if (!createActivityFeedPreloadApi) return;

  const entry: ActivityFeedRecord = {
    eventId: 'activity-follow',
    type: 'followed',
    username: 'Ada',
    occurredAt: '2026-11-28T17:00:00.000Z',
  };
  let publish!: (snapshot: ActivityFeedRecord[]) => void;
  let unsubscribed = false;
  const api = createActivityFeedPreloadApi({
    list: async () => [entry],
    onListChanged(listener) {
      publish = listener;
      return () => { unsubscribed = true; };
    },
  });

  assert.deepEqual(Object.keys(api).sort(), ['list', 'onListChanged'],
    'the renderer receives no feed mutation or deletion operation');
  assert.deepEqual(await api.list(), [entry]);
  const received: ActivityFeedRecord[][] = [];
  const unsubscribe = api.onListChanged((snapshot) => received.push(snapshot));
  publish([entry]);
  unsubscribe();
  publish([]);
  assert.deepEqual(received, [[entry]]);
  assert.equal(unsubscribed, true);
});

test('sandboxed preload and main process expose dedicated Activity Feed IPC channels', async () => {
  const preloadSource = await readFile(new URL('../electron/preload.mjs', import.meta.url), 'utf8');
  const exposed: Record<string, any> = {};
  const listeners = new Map<string, (event: unknown, payload: unknown) => void>();
  const invocations: string[] = [];
  const entry: ActivityFeedRecord = {
    eventId: 'activity-subscribe',
    type: 'subscribed',
    username: 'Cy',
    occurredAt: '2026-11-30T11:45:00.000Z',
  };
  const ipcRenderer = {
    invoke: async (channel: string) => {
      invocations.push(channel);
      return channel === 'activity-feed:list' ? [entry] : undefined;
    },
    on: (channel: string, handler: (event: unknown, payload: unknown) => void) => listeners.set(channel, handler),
    removeListener: (channel: string, handler: (event: unknown, payload: unknown) => void) => {
      if (listeners.get(channel) === handler) listeners.delete(channel);
    },
  };

  vm.runInNewContext(preloadSource, {
    require: (specifier: string) => {
      assert.equal(specifier, 'electron');
      return {
        contextBridge: { exposeInMainWorld: (name: string, value: unknown) => { exposed[name] = value; } },
        ipcRenderer,
      };
    },
  }, { filename: 'preload.mjs' });

  const api = exposed.prismataDesktop?.activityFeed as ActivityFeedPreloadApi | undefined;
  assert.ok(api, 'preload exposes an Activity Feed namespace');
  if (!api) return;
  assert.deepEqual(Object.keys(api).sort(), ['list', 'onListChanged']);
  assert.deepEqual(await api.list(), [entry]);
  const snapshots: ActivityFeedRecord[][] = [];
  const unsubscribe = api.onListChanged((snapshot) => snapshots.push(snapshot));
  const listener = listeners.get('activity-feed:listChanged');
  assert.equal(typeof listener, 'function');
  listener?.({}, [entry]);
  unsubscribe();
  assert.equal(listeners.has('activity-feed:listChanged'), false);
  assert.deepEqual(snapshots, [[entry]]);
  assert.deepEqual(invocations, ['activity-feed:list']);

  const mainSource = await readFile(new URL('../electron/main.mjs', import.meta.url), 'utf8');
  const listStart = mainSource.indexOf("handle('activity-feed:list'");
  assert.ok(listStart >= 0, 'main registers a dedicated Activity Feed list channel');
  const listEnd = mainSource.indexOf('\n  });', listStart);
  assert.ok(listEnd > listStart, 'Activity Feed list registration has a bounded handler');
  const listHandler = mainSource.slice(listStart, listEnd);
  assert.match(listHandler, /await\s+lifecycleReady/,
    'feed reads wait for lifecycle startup');
  assert.match(listHandler, /activeLifecycle\.listActivityFeed\s*\(\)/,
    'feed reads use the persistent Activity Feed list');
  assert.match(mainSource, /onActivityFeedChanged\s*\(/,
    'main subscribes to lifecycle feed updates');
  assert.match(mainSource, /webContents\.send\(['"]activity-feed:listChanged['"]/,
    'feed snapshots use a dedicated renderer event');
});
