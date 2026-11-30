import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { renderShellPage } from '../electron/shell-page.js';

const mainSource = readFileSync(new URL('../electron/main.mjs', import.meta.url), 'utf8');
const preloadSource = readFileSync(new URL('../electron/preload.mjs', import.meta.url), 'utf8');
const page = renderShellPage('starting desktop shell', 'Prismata desktop');
const updateCheck = await import('../electron/update-check.js').catch(() => ({}));

test('latest release comparison does not report the installed version as an update', () => {
  const isNewerVersion = (updateCheck as {
    isNewerVersion?: (installedVersion: string, latestVersion: string) => boolean;
  }).isNewerVersion;

  assert.equal(typeof isNewerVersion, 'function',
    'the update-check module must provide a version comparison function');
  assert.equal(isNewerVersion!('0.1.5', 'v0.1.5'), false);
});

test('latest release comparison reports a newer published version', () => {
  const isNewerVersion = (updateCheck as {
    isNewerVersion?: (installedVersion: string, latestVersion: string) => boolean;
  }).isNewerVersion;

  assert.equal(typeof isNewerVersion, 'function',
    'the update-check module must provide a version comparison function');
  assert.equal(isNewerVersion!('0.1.5', 'v0.1.6'), true);
});

test('startup checks stable GitHub latest-release metadata', () => {
  const latestReleaseEndpoint = (updateCheck as {
    LATEST_RELEASE_ENDPOINT?: string;
  }).LATEST_RELEASE_ENDPOINT;

  assert.equal(latestReleaseEndpoint, 'https://api.github.com/repos/sighnwaive/prismata/releases/latest',
    'the update-check module defines the canonical stable GitHub latest-release endpoint');
  assert.match(mainSource,
    /import\s*\{\s*LATEST_RELEASE_ENDPOINT,\s*fetchLatestRelease,\s*isNewerVersion\s*\}\s*from\s*['"]\.\/update-check\.js['"]/,
    'the main process imports the canonical endpoint and update-check helpers');
  assert.match(mainSource, /fetchLatestRelease\(fetch,\s*LATEST_RELEASE_ENDPOINT\)/,
    'startup fetches stable GitHub latest-release metadata through the canonical endpoint');
});

test('the main process relays update availability only after a newer-version decision', () => {
  assert.ok(/isNewerVersion/.test(mainSource),
    'the main process compares the installed version with the release tag');
  assert.ok(/if\s*\(\s*isNewerVersion\s*\(/.test(mainSource),
    'the main process does not relay an update when the installed version is current');
  assert.ok(/update:available|updates:available/.test(mainSource),
    'the main process relays a detected update over a dedicated IPC channel');
});

test('the sandboxed preload exposes a narrow update notification listener', () => {
  assert.ok(/onUpdateAvailable|onAvailable/.test(preloadSource),
    'the sandboxed preload exposes a narrow update notification listener');
});

test('the startup shell subscribes to updates and shows the existing success toast', () => {
  assert.ok(/onUpdateAvailable|onAvailable/.test(page),
    'the shell subscribes to update notifications through the preload bridge');
  assert.ok(/(?:onUpdateAvailable|onAvailable)[\s\S]{0,250}showSuccess\(/.test(page),
    'the shell displays a received update notification through its existing success-toast UI');
});
