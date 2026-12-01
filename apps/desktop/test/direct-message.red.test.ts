import assert from 'node:assert/strict';
import test from 'node:test';
import { createDirectMessageSender, normalizeDirectMessage } from '../src/direct-message.js';
import { createDirectMessagePreloadApi, type DirectMessagePreloadApi } from '../electron/preload-api.js';
import { renderShellPage } from '../electron/shell-page.js';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

test('direct message text validation rejects empty input and bounds while preserving text', () => {
  assert.throws(() => normalizeDirectMessage(' \n\t '), /message is required/i);
  const text = '  hello\nworld  ';
  assert.equal(normalizeDirectMessage(text), text);
  assert.throws(() => normalizeDirectMessage('x'.repeat(501)), /500 characters/i);
});

test('manual direct message sends a recipient-targeted ActionCable whisper action', async () => {
  const actions: Record<string, unknown>[] = [];
  const sender = createDirectMessageSender({
    getAccessToken: () => 'session-token',
    getStreamState: () => 'live',
    sendAction: async (action) => { actions.push(action); },
  });
  await sender({ username: 'Viewer', text: '  send this now  ' });
  assert.deepEqual(actions, [{
    action: 'send_whisper',
    username: 'Viewer',
    text: '  send this now  ',
  }]);
});

test('manual direct message reports missing authentication without logging recipient, text, or token', async () => {
  const diagnostics: string[] = [];
  const sender = createDirectMessageSender({ getAccessToken: () => undefined, getStreamState: () => 'live', log: (message) => diagnostics.push(message) });
  await assert.rejects(sender({ username: 'private-viewer', text: 'private text' }), /authenticated Joystick session unavailable/i);
  assert.deepEqual(diagnostics, ['Direct message skipped: authenticated Joystick session unavailable']);
  assert.doesNotMatch(diagnostics.join(' '), /private-viewer|private text|token/i);
});

test('direct message preload contract forwards structured whispers and legacy text-only public sends through send', async () => {
  const calls: unknown[] = [];
  const api: DirectMessagePreloadApi = createDirectMessagePreloadApi({
    send: async (request) => { calls.push(request); return { ok: true as const }; },
  });
  const request = { username: 'Viewer', text: 'hello' };
  assert.deepEqual(await api.send(request), { ok: true });
  assert.deepEqual(await api.send('legacy public message'), { ok: true });
  assert.deepEqual(calls, [request, 'legacy public message']);
  assert.deepEqual(Object.keys(api), ['send']);
});

test('manual whisper preload forwards a structured recipient and text request', () => {
  const preload = readFileSync(fileURLToPath(new URL('../electron/preload.mjs', import.meta.url)), 'utf8');
  assert.ok(/send: \(request\) => ipcRenderer\.invoke\('direct-message:send', request\)/.test(preload),
    'the preload must forward the structured whisper request through the dedicated IPC channel');
});

test('manual whisper main IPC route sends privately without publishing to the chat feed', () => {
  const main = readFileSync(fileURLToPath(new URL('../electron/main.mjs', import.meta.url)), 'utf8');
  assert.ok(/ipcMain\.handle\('direct-message:send', async \(_event, request\) =>/.test(main),
    'main must receive the recipient and message as one request');
  const directHandlerStart = main.indexOf("ipcMain.handle('direct-message:send'");
  const directHandlerEnd = main.indexOf("registeredIpcHandlers.add('direct-message:send')", directHandlerStart);
  assert.ok(directHandlerStart >= 0 && directHandlerEnd > directHandlerStart, 'main registers the manual whisper route');
  const directHandler = main.slice(directHandlerStart, directHandlerEnd);
  assert.ok(/createDirectMessageSender/.test(directHandler), 'main must route the request through the authenticated sender');
  assert.ok(!/onMessageSent|addSentJoystickChatMessage/.test(directHandler),
    'a private whisper must not be inserted into the public chat feed');
  assert.ok(/if \(typeof request === 'string'\) return sendManualPublicChatMessage\(request\);/.test(directHandler),
    'the legacy text-only API must continue to use the public-message sender');
  const publicSenderStart = main.indexOf('async function sendManualPublicChatMessage');
  const publicSenderEnd = main.indexOf('async function sendDropInChatMessage', publicSenderStart);
  assert.ok(publicSenderStart >= 0 && publicSenderEnd > publicSenderStart, 'the public-message sender is present');
  const publicSender = main.slice(publicSenderStart, publicSenderEnd);
  assert.ok(/createAuthenticatedJoystickChatSender/.test(publicSender), 'legacy sends use the authenticated public ActionCable sender');
  assert.ok(/sendAction:\s*sendJoystickAction/.test(publicSender), 'manual public sends use the shared ActionCable connection');
});

test('public chat and manual whisper UI have distinct inputs and send actions', () => {
  const page = renderShellPage('offline', 'Prismata');
  const firstPanel = page.indexOf('<section class="empty-panel"');
  const directMessagePanel = page.indexOf('<section aria-label="Direct message">');
  const streamActivityPanel = page.indexOf('<section aria-label="Stream activity">');
  const automationPanel = page.indexOf('<section aria-label="Automations">');
  assert.ok(firstPanel >= 0 && directMessagePanel > firstPanel && directMessagePanel < automationPanel,
    'Direct message should be the second top-level panel, immediately after the header panel');
  assert.ok(streamActivityPanel > directMessagePanel && streamActivityPanel < automationPanel,
    'Stream activity should appear one panel before Automations');
  assert.equal((page.slice(firstPanel, directMessagePanel).match(/<section\b/g) ?? []).length, 1,
    'no other panel should appear between the header and Direct message');
  assert.ok(/<label class="label" for="public-chat-input">Public message<\/label>/.test(page),
    'the public composer must have its own clearly labelled message field');
  assert.ok(/<textarea id="public-chat-input"[^>]*>/.test(page),
    'the public message field must not reuse the whisper message field');
  assert.ok(/id="public-chat-send"[^>]*>Send Message<\/button>/.test(page),
    'the public composer must have its own normal send action');
  assert.ok(/<label class="label" for="direct-message-recipient">Recipient username<\/label><input id="direct-message-recipient" type="text"[^>]*>/.test(page),
    'the composer must ask for a recipient username separately from the message');
  assert.ok(/<label class="label" for="direct-message-input">Message<\/label>/.test(page),
    'the message field must remain separately labelled');
  assert.ok(/id="direct-message-send"[^>]*>Send Whisper<\/button>/.test(page),
    'the action must clearly send a whisper');
});

test('public chat and whisper composers sit side by side and stack on narrow viewports', () => {
  const page = renderShellPage('offline', 'Prismata');
  assert.match(page, /\.message-composers\s*\{[^}]*display:\s*grid;[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\);/s,
    'the two composers should use side-by-side columns on wider viewports');
  assert.match(page, /@media\s*\(max-width:\s*680px\)\s*\{[^}]*\.message-composers\s*\{[^}]*grid-template-columns:\s*1fr;/s,
    'the composer columns should stack on narrow viewports');
});

test('public message action sends its text through the public Joystick chat API', () => {
  const page = renderShellPage('offline', 'Prismata');
  assert.ok(/publicChat\.sendMessage\(\{ text: \$\('public-chat-input'\)\.value \}\)/.test(page),
    'the public composer must send its field value through the public chat API');
  assert.ok(/\$\('public-chat-send'\)\.onclick = sendPublicMessage/.test(page),
    'the public send action must invoke the public message handler');
});

test('manual whisper UI sends its recipient and text together and keeps multiline entry behavior', () => {
  const page = renderShellPage('offline', 'Prismata');
  assert.ok(/directMessage\.send\(\{ username: \$\('direct-message-recipient'\)\.value, text: \$\('direct-message-input'\)\.value \}\)/.test(page),
    'the renderer must send both field values to the direct-message API');
  assert.match(page, /event\.key !== 'Enter' \|\| event\.shiftKey \|\| event\.isComposing/);
  assert.match(page, /event\.preventDefault\(\); void sendDirectMessage\(\)/);
  assert.match(page, /status\.textContent = ''/);
  assert.ok(/Unable to send message/.test(page), 'send failures should continue to be visible to the user');
  const whisperHandlerStart = page.indexOf('async function sendDirectMessage()');
  const whisperHandlerEnd = page.indexOf('const joystickChat =', whisperHandlerStart);
  assert.ok(whisperHandlerStart >= 0 && whisperHandlerEnd > whisperHandlerStart, 'the manual whisper handler is present');
  const whisperHandler = page.slice(whisperHandlerStart, whisperHandlerEnd);
  assert.ok(!/joystickChat\.sendMessage|api\/v1\/chat\/messages/.test(whisperHandler),
    'the manual whisper handler must not call the public chat API');
});

test('public and whisper message fields fit their section without horizontal overflow', () => {
  const page = renderShellPage('offline', 'Prismata');
  assert.match(page, /input,\s*textarea\s*\{[^}]*width:\s*100%;[^}]*box-sizing:\s*border-box;/s);
  assert.match(page, /\.direct-message-composer \{ display: flex; align-items: stretch; gap: 10px; \}/);
  assert.match(page, /\.direct-message-composer textarea \{ flex: 1 1 0; width: 0; min-width: 0; \}/);
});
