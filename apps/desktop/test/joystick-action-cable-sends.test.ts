import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { renderShellPage } from '../electron/shell-page.js';

test('public chat UI has no unsupported sender-attribution control or field', () => {
  const page = renderShellPage('offline', 'Prismata');
  assert.doesNotMatch(page, /public-chat-attribution|impersonateStreamer|impersonate_streamer/);
  assert.match(page, /publicChat\.sendMessage\(\{ text: \$\('public-chat-input'\)\.value \}\)/);
});

test('public chat and whisper controls remain separate ActionCable actions', () => {
  const page = renderShellPage('offline', 'Prismata');
  assert.match(page, /id="public-chat-send"[^>]*>Send Message<\/button>/);
  assert.match(page, /id="direct-message-send"[^>]*>Send Whisper<\/button>/);
  assert.match(page, /directMessage\.send\(\{ username: \$\('direct-message-recipient'\)\.value, text: \$\('direct-message-input'\)\.value \}\)/);
  assert.doesNotMatch(page, /impersonateStreamer|impersonate_streamer/);
});

test('ActionCable server action errors are surfaced in the desktop UI without forwarding server text', () => {
  const page = renderShellPage('offline', 'Prismata');
  const main = readFileSync(new URL('../electron/main.mjs', import.meta.url), 'utf8');
  const preload = readFileSync(new URL('../electron/preload.mjs', import.meta.url), 'utf8');
  assert.match(main, /onActionError:\s*\(\)\s*=>\s*\{[\s\S]*?webContents\.send\('joystick-action-cable:error'\)/);
  assert.match(preload, /onActionError:\s*\(listener\)\s*=>\s*\{[\s\S]*?ipcRenderer\.on\('joystick-action-cable:error', handler\)/);
  assert.match(page, /actionCable\?\.onActionError\?\.\(\(\) => \{\s*showError\('Joystick rejected a chat action\./);
});
