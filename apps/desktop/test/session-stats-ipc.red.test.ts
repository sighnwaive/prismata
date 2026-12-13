import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import * as preloadApiBoundary from '../electron/preload-api.js';

type SessionStatsSnapshot = {
  sessionId: string;
  startedAt: string;
  followedCount: number;
  subscribedCount: number;
  tokenTotal: number;
};

type SessionStatsPreloadApi = {
  current: () => Promise<SessionStatsSnapshot>;
  onChanged: (listener: (snapshot: SessionStatsSnapshot) => void) => () => void;
};

const createSessionStatsPreloadApi = (preloadApiBoundary as unknown as {
  createSessionStatsPreloadApi?: (input: SessionStatsPreloadApi) => SessionStatsPreloadApi;
}).createSessionStatsPreloadApi;

test('typed session stats preload boundary is read-only and unsubscribes safely', async () => {
  assert.equal(typeof createSessionStatsPreloadApi, 'function',
    'preload-api defines a typed session stats boundary');
  if (!createSessionStatsPreloadApi) return;

  const snapshot: SessionStatsSnapshot = {
    sessionId: 'boundary-session-1',
    startedAt: '2026-12-03T09:00:00.000Z',
    followedCount: 1,
    subscribedCount: 2,
    tokenTotal: 300,
  };
  let publish!: (snapshot: SessionStatsSnapshot) => void;
  let unsubscribed = false;
  const api = createSessionStatsPreloadApi({
    current: async () => snapshot,
    onChanged(listener) {
      publish = listener;
      return () => { unsubscribed = true; };
    },
  });

  assert.deepEqual(Object.keys(api).sort(), ['current', 'onChanged'],
    'the renderer receives no session stats mutation operation');
  assert.deepEqual(await api.current(), snapshot);
  const received: SessionStatsSnapshot[] = [];
  const unsubscribe = api.onChanged((next) => received.push(next));
  publish(snapshot);
  unsubscribe();
  publish({ ...snapshot, tokenTotal: 400 });
  assert.deepEqual(received, [snapshot],
    'unsubscribed listeners stop receiving session stats snapshots');
  assert.equal(unsubscribed, true);
});

test('the sandboxed preload exposes a sessionStats namespace on the pinned IPC channels', async () => {
  const preloadSource = await readFile(new URL('../electron/preload.mjs', import.meta.url), 'utf8');
  const exposed: Record<string, any> = {};
  const listeners = new Map<string, (event: unknown, payload: unknown) => void>();
  const invocations: string[] = [];
  const snapshot: SessionStatsSnapshot = {
    sessionId: 'preload-session-1',
    startedAt: '2026-12-03T09:00:00.000Z',
    followedCount: 0,
    subscribedCount: 0,
    tokenTotal: 250,
  };
  const ipcRenderer = {
    invoke: async (channel: string) => {
      invocations.push(channel);
      return channel === 'session-stats:current' ? snapshot : undefined;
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

  const api = exposed.prismataDesktop?.sessionStats as SessionStatsPreloadApi | undefined;
  assert.ok(api, 'preload exposes a session stats namespace');
  if (!api) return;
  assert.deepEqual(Object.keys(api).sort(), ['current', 'onChanged']);
  assert.deepEqual(await api.current(), snapshot);
  const snapshots: SessionStatsSnapshot[] = [];
  const unsubscribe = api.onChanged((next) => snapshots.push(next));
  const listener = listeners.get('session-stats:changed');
  assert.equal(typeof listener, 'function',
    'session stats changes arrive on the session-stats:changed channel');
  listener?.({}, snapshot);
  unsubscribe();
  assert.equal(listeners.has('session-stats:changed'), false,
    'unsubscribing removes the session stats channel listener');
  assert.deepEqual(snapshots, [snapshot]);
  assert.deepEqual(invocations, ['session-stats:current']);
});

test('the main process serves the current session stats snapshot over dedicated IPC channels', async () => {
  const mainSource = await readFile(new URL('../electron/main.mjs', import.meta.url), 'utf8');
  const currentStart = mainSource.indexOf("handle('session-stats:current'");
  assert.ok(currentStart >= 0, 'main registers a dedicated session stats snapshot channel');
  const currentEnd = mainSource.indexOf('\n  });', currentStart);
  assert.ok(currentEnd > currentStart, 'the session stats registration has a bounded handler');
  const currentHandler = mainSource.slice(currentStart, currentEnd);
  assert.match(currentHandler, /await\s+lifecycleReady/,
    'session stats reads wait for lifecycle startup');
  assert.match(currentHandler, /activeLifecycle\.(currentSessionStats|getSessionStats|listSessionStats)\s*\(\)/,
    'session stats reads use the lifecycle session stats accessor');
  assert.match(mainSource, /activeLifecycle\.on(SessionStats|SessionTokenStats|SessionToken)Changed\s*\(/,
    'main subscribes to lifecycle session stats updates');
  assert.match(mainSource, /webContents\.send\(['"]session-stats:changed['"]/,
    'session stats snapshots use a dedicated renderer event');
});