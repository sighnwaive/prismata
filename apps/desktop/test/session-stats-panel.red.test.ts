import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { renderShellPage } from '../electron/shell-page.js';

type SessionStatsSnapshot = {
  sessionId: string;
  startedAt: string;
  followedCount: number;
  subscribedCount: number;
  tokenTotal: number;
};

const PANEL_SESSION_ID = 'panel-session-1';
const PANEL_SESSION_STARTED_AT = '2026-12-03T09:00:00.000Z';

async function flushMicrotasks() {
  for (let index = 0; index < 8; index += 1) await Promise.resolve();
}

function makePanelElement() {
  return {
    textContent: '', innerHTML: '', value: '', checked: false, hidden: false, disabled: false, className: '',
    attributes: new Map<string, string>(),
    classList: {
      classes: new Set<string>(),
      add(...names: string[]) { names.forEach((name) => this.classes.add(name)); },
      remove(...names: string[]) { names.forEach((name) => this.classes.delete(name)); },
      contains(name: string) { return this.classes.has(name); },
      toggle(name: string, force?: boolean) {
        const shouldAdd = force ?? !this.classes.has(name);
        if (shouldAdd) this.classes.add(name); else this.classes.delete(name);
        return shouldAdd;
      },
    },
    setAttribute(name: string, value: string) { this.attributes.set(name, value); },
    append: (..._children: unknown[]) => {},
    replaceChildren: (..._children: unknown[]) => {},
    focus: () => {},
  };
}

function makePanelDocument(elements: Map<string, Record<string, any>>) {
  return {
    getElementById(id: string) {
      if (!elements.has(id)) elements.set(id, makePanelElement());
      return elements.get(id)!;
    },
    createElement: makePanelElement,
  };
}

function makePanelShellApi(sessionStats: Record<string, any>) {
  return {
    admin: {
      getStatus: async () => ({ state: 'offline', lanEnabled: false, protocol: 'https', discovery: 'stopped' }),
      listNetworkInterfaces: async () => [], listDevices: async () => [], listConnectionRequests: async () => [],
      setLanEnabled: async () => ({}), setAdvertisedAddress: async () => ({}), retryAdvertising: async () => ({}),
      revokeDevice: async () => {}, approveConnectionRequest: async () => {},
    },
    auth: {
      onStateChanged: () => () => {},
      getSnapshot: async () => ({ state: 'signed-out' }),
      signInWithJoystick: async () => {},
      signOut: async () => {}, cancel: () => {},
    },
    joystickWhispers: {
      onStatusChanged: () => () => {},
      getStatus: async () => ({
        connection: { state: 'connected', message: null },
        delivery: { state: 'idle', rule: null, message: null },
        stream: { state: 'unknown', viewerCount: 0 },
      }),
      getSettings: async () => ({}),
      updateSettings: async (next: unknown) => next,
    },
    todos: { onListChanged: () => () => {}, list: async () => [], add: async () => ({}), complete: async () => {} },
    tipHistory: { onListChanged: () => () => {}, list: async () => [] },
    reminder: {
      list: async () => [], create: async () => {}, updateRecord: async () => {}, remove: async () => {},
      test: async () => {}, testRecord: async () => {},
    },
    directMessage: { send: async () => {} },
    sessionStats,
  };
}

test('the first panel renders an accessible text-based session token total', () => {
  const html = renderShellPage('ready', 'Prismata desktop');
  const panelBar = html.match(/<div class="panel-bar">[\s\S]*?<\/div>/)?.[0];
  assert.ok(panelBar, 'the shell keeps its first panel bar');
  assert.ok(panelBar?.includes('id="panel-viewer-count"'), 'the viewer count stays in the first panel bar');
  assert.ok(panelBar?.includes('id="panel-session-stats"'),
    'the per-run session token total renders inside the first panel bar');
  assert.match(html, /id="panel-session-stats"[^>]*>\s*0\s*</,
    'the session token total starts at zero');
  const statsMarkup = html.match(/id="panel-session-stats"[^>]*>[\s\S]*?<\/span>/)?.[0] ?? '';
  assert.ok(statsMarkup, 'the session token total element closes with a span');
  assert.equal(statsMarkup.includes('<svg'), false,
    'the session token total is rendered as text, not an icon');
  const idIndex = html.indexOf('id="panel-session-stats"');
  const labelContext = html.slice(Math.max(0, idIndex - 300), idIndex + 120);
  assert.match(labelContext, /aria-label="[^"]*"/,
    'the session token total is announced through an accessible label');
  assert.match(html, /id="panel-viewer-count">0</,
    'the existing first-panel viewer count markup is untouched');
});

function statsMarkupHasSvg(html: string) {
  const statsMarkup = html.match(/id="panel-session-stats"[^>]*>[\s\S]*?<\/span>/)?.[0] ?? '';
  return statsMarkup.includes('<svg');
}

test('the first-panel session stats render left of the viewer cluster and the cluster is right-aligned', () => {
  const html = renderShellPage('ready', 'Prismata desktop');
  const panelBar = html.match(/<div class="panel-bar">[\s\S]*?<\/div>/)?.[0];
  assert.ok(panelBar, 'the shell keeps its first panel bar');
  const versionIndex = panelBar!.indexOf('class="panel-version"');
  const statsIndex = panelBar!.indexOf('id="panel-session-stats"');
  const viewersIndex = panelBar!.indexOf('<span class="panel-viewers"');
  assert.ok(versionIndex >= 0 && statsIndex >= 0 && viewersIndex >= 0,
    'the version, session stats, and viewer container all render inside the first panel bar');
  assert.ok(statsIndex < viewersIndex,
    'the session stats render to the LEFT of the eyeball/viewer container inside the first panel bar');
  assert.ok(versionIndex < statsIndex,
    'the version stays leftmost in the panel bar');
  assert.match(html, /\.panel-session-stats \{[^}]*margin-left: auto;/,
    'the session stats push the stats-plus-viewer cluster to the right side of the panel bar');
  assert.match(html, /\.panel-session-stats \{[^}]*margin-right: 8px;/,
    'a small gap separates the session stats text from the eyeball icon');
  assert.ok(panelBar!.includes('id="panel-viewer-count"'),
    'the viewer count stays in the first panel bar');
  assert.ok(panelBar!.includes('aria-label="Session totals for this run"'),
    'the session stats element keeps its accessible label');
  assert.equal(statsMarkupHasSvg(html), false,
    'the session token total is rendered as text, not an icon');
});

test('the first-panel session stats follow pushed snapshots', async () => {
  const html = renderShellPage('ready', 'Prismata desktop');
  const script = html.match(/<script>([\s\S]*)<\/script>/)?.[1];
  assert.ok(script, 'the shell page includes its UI script');

  let publishSessionStats: ((snapshot: SessionStatsSnapshot) => void) | undefined;
  let currentSessionStatsCalls = 0;
  const sessionStats = {
    current: async () => {
      currentSessionStatsCalls += 1;
      return {
        sessionId: PANEL_SESSION_ID,
        startedAt: PANEL_SESSION_STARTED_AT,
        followedCount: 0,
        subscribedCount: 0,
        tokenTotal: 0,
      };
    },
    onChanged(listener: (snapshot: SessionStatsSnapshot) => void) {
      publishSessionStats = listener;
      return () => {};
    },
  };

  const elements = new Map<string, Record<string, any>>();
  runInNewContext(script!, {
    document: makePanelDocument(elements),
    window: { prismataDesktop: makePanelShellApi(sessionStats), addEventListener: () => {} },
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    queueMicrotask: (task: () => void) => { void Promise.resolve().then(task); },
    confirm: () => true,
  });
  await flushMicrotasks();

  assert.ok(currentSessionStatsCalls >= 1,
    'the shell loads the current session stats snapshot on startup');
  const statsElement = elements.get('panel-session-stats');
  assert.ok(statsElement, 'the shell renders the session token total element');
  assert.match(String(statsElement?.textContent ?? ''), /0/,
    'the session token total starts at zero in the first panel');
  assert.equal(typeof publishSessionStats, 'function',
    'the shell subscribes to pushed session stats snapshots');

  publishSessionStats?.({
    sessionId: PANEL_SESSION_ID,
    startedAt: PANEL_SESSION_STARTED_AT,
    followedCount: 0,
    subscribedCount: 0,
    tokenTotal: 250,
  });
  await flushMicrotasks();
  assert.match(String(elements.get('panel-session-stats')?.textContent ?? ''), /250/,
    'pushed session stats snapshots update the first-panel token total');
});