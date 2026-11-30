import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { renderShellPage } from '../electron/shell-page.js';
import { fetchLatestRelease } from '../electron/update-check.js';

const mainSource = readFileSync(new URL('../electron/main.mjs', import.meta.url), 'utf8');
const preloadSource = readFileSync(new URL('../electron/preload.mjs', import.meta.url), 'utf8');
const preloadApiSource = readFileSync(new URL('../electron/preload-api.ts', import.meta.url), 'utf8');
const page = renderShellPage('starting desktop shell', 'Prismata desktop');

const releasePage = 'https://github.com/sighnwaive/prismata/releases/tag/v0.1.6';
const releaseResponse = (release: unknown) => ({
  ok: true,
  json: async () => release,
});

test('latest release metadata preserves its validated GitHub release page URL', async () => {
  const release = await fetchLatestRelease(
    async () => releaseResponse({ tag_name: 'v0.1.6', html_url: releasePage }),
  );

  assert.equal(release.tag_name, 'v0.1.6');
  assert.equal(release.html_url, releasePage);
});

test('latest release metadata rejects URLs outside the canonical HTTPS release page', async (t) => {
  for (const html_url of [
    'http://github.com/sighnwaive/prismata/releases/tag/v0.1.6',
    'https://github.com.attacker.example/sighnwaive/prismata/releases/tag/v0.1.6',
    'https://github.com/other-project/prismata/releases/tag/v0.1.6',
    'https://github.com/sighnwaive/prismata/issues/42',
  ]) {
    await t.test(html_url, async () => {
      await assert.rejects(fetchLatestRelease(
        async () => releaseResponse({ tag_name: 'v0.1.6', html_url }),
      ));
    });
  }
});

test('main relays the newer release version and validated page URL as update metadata', () => {
  assert.match(
    mainSource,
    /webContents\.send\(\s*['"]update:available['"]\s*,\s*\{\s*version:\s*release\.tag_name\s*,\s*url:\s*release\.html_url\s*\}\s*\)/,
    'the dedicated update notification carries both version and release URL',
  );
});

test('main opens the stored release URL through a no-argument update IPC handler', () => {
  const handler = mainSource.match(
    /handle\(\s*['"]updates:openRelease['"]\s*,\s*\(\s*\)\s*=>\s*(?:\{([^}]*)\}|(shell\.openExternal\(\s*\w+\s*\)))/,
  );
  assert.ok(handler, 'the release opener is registered with a zero-argument renderer handler');
  assert.match(
    handler?.[1] ?? handler?.[2] ?? '',
    /shell\.openExternal\(\s*\w+\s*\)/,
    'the handler opens a main-process-held URL instead of accepting a renderer URL',
  );
});

test('the startup update toast creates an exact “here” link routed through the bridge', () => {
  const script = page.match(/<script>([\s\S]*)<\/script>/)?.[1];
  assert.ok(script, 'the shell page includes its UI script');
  if (!script) return;
  const start = script.indexOf('const removeUpdateAvailableListener');
  const end = script.indexOf('if (removeUpdateAvailableListener)', start);
  assert.ok(start >= 0 && end > start, 'the shell has a bounded update subscription');
  if (start < 0 || end <= start) return;
  const updateSubscription = script.slice(start, end);

  let publishUpdate: ((metadata: { version: string; url: string }) => void) | undefined;
  let openedReleaseCount = 0;
  let anchor: {
    textContent: string;
    addEventListener: (type: string, listener: (event: { preventDefault: () => void }) => void) => void;
    clickListener?: (event: { preventDefault: () => void }) => void;
    [key: string]: unknown;
  } | undefined;
  const toastChildren: unknown[] = [];
  const successMessage = {
    textContent: '',
    append(...nodes: unknown[]) { toastChildren.push(...nodes); },
    replaceChildren(...nodes: unknown[]) { toastChildren.splice(0, toastChildren.length, ...nodes); },
  };
  const document = {
    createElement(tag: string) {
      assert.equal(tag, 'a', 'the update link is an anchor');
      anchor = {
        textContent: '',
        addEventListener(type, listener) {
          assert.equal(type, 'click');
          anchor!.clickListener = listener;
        },
      };
      return anchor;
    },
    createTextNode: (text: string) => ({ textContent: text }),
  };
  const updates = {
    onUpdateAvailable(listener: (metadata: { version: string; url: string }) => void) {
      publishUpdate = listener;
      return () => {};
    },
    openRelease() { openedReleaseCount += 1; },
  };

  vm.runInNewContext(updateSubscription, {
    document,
    successMessage,
    showSuccess(message: string) { successMessage.textContent = message; },
    window: {
      prismataDesktop: { updates },
      addEventListener: () => {},
    },
  });
  publishUpdate?.({ version: 'v0.1.6', url: releasePage });

  assert.ok(anchor, 'the update toast creates a link');
  assert.equal(anchor?.textContent, 'here', 'the link label is exactly here');
  assert.ok(toastChildren.includes(anchor), 'the link is inserted into the success toast');
  assert.doesNotMatch(updateSubscription, /innerHTML\s*=/, 'the update link is built without HTML injection');
  let defaultPrevented = false;
  anchor?.clickListener?.({ preventDefault() { defaultPrevented = true; } });
  assert.equal(defaultPrevented, true, 'the link prevents navigation in the data-URL shell');
  assert.equal(openedReleaseCount, 1, 'the click opens the release through the preload bridge');
});

test('the sandboxed preload forwards update metadata and exposes an argument-free release opener', async () => {
  const exposed: Record<string, any> = {};
  const listeners = new Map<string, (event: unknown, payload: unknown) => void>();
  const invocations: unknown[][] = [];
  const ipcRenderer = {
    invoke: async (...args: unknown[]) => {
      invocations.push(args);
      return undefined;
    },
    on: (channel: string, listener: (event: unknown, payload: unknown) => void) => listeners.set(channel, listener),
    removeListener: (channel: string, listener: (event: unknown, payload: unknown) => void) => {
      if (listeners.get(channel) === listener) listeners.delete(channel);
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

  const updates = exposed.prismataDesktop?.updates;
  assert.ok(updates, 'the preload exposes the update bridge');
  if (!updates) return;

  const notifications: unknown[] = [];
  const unsubscribe = updates.onUpdateAvailable((metadata: unknown) => notifications.push(metadata));
  const metadata = { version: 'v0.1.6', url: releasePage };
  listeners.get('update:available')?.({}, metadata);
  assert.deepEqual(notifications, [metadata]);

  assert.equal(typeof updates.openRelease, 'function', 'the preload exposes the release opener');
  if (typeof updates.openRelease !== 'function') return;
  assert.equal(updates.openRelease.length, 0, 'the release opener takes no renderer-supplied URL');
  await updates.openRelease('https://attacker.example');
  assert.deepEqual(invocations, [['updates:openRelease']],
    'the preload ignores any renderer argument and invokes only the dedicated channel');
  unsubscribe();
});

test('the typed desktop preload contract declares the update metadata and no-argument opener', () => {
  assert.match(preloadApiSource, /updates:\s*UpdatePreloadApi/);
  assert.match(preloadApiSource, /UpdatePreloadApi[\s\S]{0,500}onUpdateAvailable:\s*\(listener:\s*\(metadata:\s*(?:\{\s*version:\s*string;\s*url:\s*string\s*\}|[A-Za-z]\w*)\)\s*=>\s*void\)/);
  assert.match(preloadApiSource, /UpdatePreloadApi[\s\S]{0,500}openRelease:\s*\(\)\s*=>\s*Promise<void>/);
  assert.match(preloadApiSource, /UpdateNotificationMetadata\s*=\s*\{\s*version:\s*string;\s*url:\s*string\s*\}/);
});
