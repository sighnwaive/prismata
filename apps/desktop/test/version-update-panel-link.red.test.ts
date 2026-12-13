import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { renderShellPage } from '../electron/shell-page.js';

const page = renderShellPage('starting desktop shell', 'Prismata desktop');
const releasePage = 'https://github.com/sighnwaive/prismata/releases/tag/v0.1.6';

test('the panel bar renders a hidden update link directly beside the version', () => {
  assert.match(page, /<span class="panel-version">v[\d.]+<\/span><a id="version-update-link" class="version-update-link" href="#" hidden title="Download the update">\(update\)<\/a>/,
    'the update link sits immediately after the version number and starts hidden');
  assert.match(page, /\.version-update-link \{[^}]*color: #[\da-f]{3,6};/,
    'the update link is styled in green');
  assert.match(page, /\.version-update-link\[hidden\] \{ display: none; \}/,
    'the hidden update link takes no space in the panel bar');
});

test('an available update reveals the panel link and routes its click through the bridge', () => {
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
  let versionLinkClickListener: ((event: { preventDefault: () => void }) => void) | undefined;
  const versionLink = {
    hidden: true,
    href: '',
    addEventListener(type: string, listener: (event: { preventDefault: () => void }) => void) {
      assert.equal(type, 'click');
      versionLinkClickListener = listener;
    },
  };
  const updates = {
    onUpdateAvailable(listener: (metadata: { version: string; url: string }) => void) {
      publishUpdate = listener;
      return () => {};
    },
    openRelease() { openedReleaseCount += 1; },
  };

  vm.runInNewContext(updateSubscription, {
    document: {
      createElement: () => ({ textContent: '', href: '', addEventListener: () => {} }),
      createTextNode: (text: string) => ({ textContent: text }),
      getElementById: (id: string) => {
        assert.equal(id, 'version-update-link',
          'the update notification looks up the panel update link by id');
        return versionLink;
      },
    },
    successMessage: { textContent: '', append() {}, replaceChildren() {} },
    showSuccess() {},
    window: {
      prismataDesktop: { updates },
      addEventListener: () => {},
    },
  });
  publishUpdate?.({ version: 'v0.1.6', url: releasePage });

  assert.equal(versionLink.hidden, false,
    'the panel update link becomes visible when an update is available');
  assert.equal(versionLink.href, releasePage,
    'the panel link carries the release page URL for hover and accessibility');
  assert.doesNotMatch(updateSubscription, /innerHTML\s*=/,
    'the update link is revealed without HTML injection');
  let defaultPrevented = false;
  versionLinkClickListener?.({ preventDefault() { defaultPrevented = true; } });
  assert.equal(defaultPrevented, true,
    'the panel link prevents navigation in the data-URL shell');
  assert.equal(openedReleaseCount, 1,
    'the panel link click opens the release through the preload bridge');
});