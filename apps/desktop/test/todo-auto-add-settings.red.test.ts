import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { renderShellPage } from '../electron/shell-page.js';
import * as preloadApiBoundary from '../electron/preload-api.js';
import { createLocalStore } from '../src/local-store.js';
import { normalizePersistedSettings } from '../src/reminder-settings.js';

type TodoSettingsApi = {
  getAutoAddTodos: () => Promise<{ autoAddTodos: boolean }>;
  setAutoAddTodos: (enabled: boolean) => Promise<{ autoAddTodos: boolean }>;
};

const mainSource = readFileSync(fileURLToPath(new URL('../electron/main.mjs', import.meta.url)), 'utf8');

function todoEventHandlerSource(): string {
  const hookStart = mainSource.indexOf('todoEventHandler: async (event) =>');
  const hookEnd = mainSource.indexOf('\n    createGateway:', hookStart);
  assert.ok(hookStart >= 0 && hookEnd > hookStart, 'main wires the TODO event hook into the shared runtime');
  return mainSource.slice(hookStart, hookEnd)
    .replace(/^todoEventHandler:\s*/, '')
    .trimEnd()
    .replace(/,\s*$/, '');
}

async function runTodoEventHandler(options: {
  settings?: Record<string, unknown>;
  settingsThrows?: boolean;
}): Promise<Array<[string, unknown]>> {
  const calls: Array<[string, unknown]> = [];
  const activeLifecycle = {
    async getSettings() {
      if (options.settingsThrows) throw new Error('settings unavailable');
      return { settings: options.settings ?? {} };
    },
    async addTodoFromJoystickEvent(parsed: unknown) { calls.push(['todo', parsed]); },
    async addTipHistoryFromJoystickEvent(parsed: unknown) { calls.push(['history', parsed]); },
    async addActivityFeedFromJoystickEvent(parsed: unknown) { calls.push(['feed', parsed]); },
  };
  const handler = vm.runInNewContext(`(${todoEventHandlerSource()})`, {
    parseJoystickTodoEvent: () => ({ itemName: 'Joystick reward' }),
    parseJoystickTipHistoryEvent: () => ({ eventId: 'tip-1', title: 'Tip' }),
    parseJoystickActivityFeedEvent: () => ({ eventId: 'follow-1', type: 'followed', username: 'Bea' }),
    activeLifecycle,
  }, { filename: 'main:todoEventHandler' }) as (event: unknown) => Promise<void>;
  await handler({});
  return calls;
}

test('autoAddTodos normalizes to a strict boolean only when it is persisted', () => {
  assert.equal('autoAddTodos' in normalizePersistedSettings({}), false,
    'an unset key stays unset so automatic TODO additions remain enabled by default');
  assert.equal(normalizePersistedSettings({ autoAddTodos: false }).autoAddTodos, false);
  assert.equal(normalizePersistedSettings({ autoAddTodos: true }).autoAddTodos, true);
  assert.equal(normalizePersistedSettings({ autoAddTodos: 'disabled' }).autoAddTodos, false,
    'only a literal true counts as enabled');
  assert.equal(normalizePersistedSettings({ autoAddTodos: 1 }).autoAddTodos, false);
  assert.equal(normalizePersistedSettings({ autoAddTodos: null }).autoAddTodos, false);
});

test('autoAddTodos persists across local-store reopen and leaves other settings intact', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'prismata-todo-auto-add-'));
  const file = path.join(directory, 'state.sqlite');
  try {
    const store = await createLocalStore(file);
    const initial = await store.getSettings();
    assert.equal('autoAddTodos' in initial.settings, false, 'automatic TODO additions start enabled by default');
    await store.updateSettings({
      ...initial.settings,
      autoAddTodos: false,
      joystickWhispers: { followed: { enabled: true, message: 'Thanks for following' } },
    }, 'desktop');
    store.close();

    const reopened = await createLocalStore(file);
    const saved = await reopened.getSettings();
    assert.equal(saved.settings.autoAddTodos, false);
    assert.equal((saved.settings.joystickWhispers as { followed: { enabled: boolean } }).followed.enabled, true,
      'saving the TODO automation leaves whisper settings intact');

    await reopened.updateSettings({ ...saved.settings, autoAddTodos: true }, 'desktop');
    reopened.close();

    const reopenedAgain = await createLocalStore(file);
    assert.equal((await reopenedAgain.getSettings()).settings.autoAddTodos, true);
    reopenedAgain.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('the shared TODO event hook gates only automatic insertion and fails open on settings errors', async () => {
  const hook = mainSource.slice(mainSource.indexOf('todoEventHandler: async (event) =>'),
    mainSource.indexOf('\n    createGateway:'));
  assert.match(hook, /autoAddTodos !== false/, 'a missing setting fails open to enabled');
  assert.match(hook, /try\s*\{[\s\S]*autoAddTodos[\s\S]*\}\s*catch\s*\{\s*\}/,
    'a settings-read failure cannot skip the history and feed writes');
  assert.match(hook, /if \(autoAddTodos\) await activeLifecycle\.addTodoFromJoystickEvent\(parsed\)/,
    'only the automatic TODO insertion is gated');
  assert.match(hook, /if \(parsedHistory\) await activeLifecycle\.addTipHistoryFromJoystickEvent\(parsedHistory\);/,
    'tip history stays visible regardless of the setting');
  assert.match(hook, /if \(parsedActivity\) await activeLifecycle\.addActivityFeedFromJoystickEvent\(parsedActivity\);/,
    'the activity feed stays visible regardless of the setting');

  assert.deepEqual((await runTodoEventHandler({})).map(([kind]) => kind), ['todo', 'history', 'feed'],
    'without a persisted setting the event still creates the TODO and both feed entries');
  assert.deepEqual((await runTodoEventHandler({ settings: { autoAddTodos: true } })).map(([kind]) => kind),
    ['todo', 'history', 'feed'], 'an enabled setting keeps automatic TODO additions');
  assert.deepEqual((await runTodoEventHandler({ settings: { autoAddTodos: false } })).map(([kind]) => kind),
    ['history', 'feed'], 'disabling skips only the TODO insertion, not the feed entries');
  assert.deepEqual((await runTodoEventHandler({ settingsThrows: true })).map(([kind]) => kind),
    ['todo', 'history', 'feed'], 'a settings-read failure fails open');
});

test('todo-settings IPC reads and saves the setting behind the lifecycle readiness barrier', async () => {
  const wireStart = mainSource.indexOf('function wireIpc()');
  const createWindowStart = mainSource.indexOf('async function createWindow()');
  assert.ok(wireStart >= 0 && createWindowStart > wireStart, 'main defines IPC wiring before window startup');
  const wiring = mainSource.slice(wireStart, createWindowStart);

  function extractRegistration(channel: string): string {
    const start = wiring.indexOf(`handle('${channel}'`);
    assert.ok(start >= 0, `main wires ${channel}`);
    let depth = 0;
    let quote = '';
    let escaped = false;
    for (let cursor = wiring.indexOf('(', start); cursor < wiring.length; cursor += 1) {
      const character = wiring[cursor]!;
      if (quote) {
        if (escaped) escaped = false;
        else if (character === '\\') escaped = true;
        else if (character === quote) quote = '';
        continue;
      }
      if (character === "'" || character === '"' || character === '`') {
        quote = character;
      } else if (character === '(') {
        depth += 1;
      } else if (character === ')') {
        depth -= 1;
        if (depth === 0) {
          let end = cursor + 1;
          while (/\s/.test(wiring[end] ?? '')) end += 1;
          if (wiring[end] === ';') return wiring.slice(start, end + 1);
        }
      }
    }
    assert.fail(`could not extract main's ${channel} registration`);
  }

  for (const channel of ['todo-settings:get', 'todo-settings:update']) {
    assert.match(extractRegistration(channel), /await\s+lifecycleReady/,
      `${channel} waits for the lifecycle readiness barrier`);
  }

  let releaseLifecycleReady!: () => void;
  const lifecycleReady = new Promise<void>((resolve) => { releaseLifecycleReady = resolve; });
  const lifecycleCalls: string[] = [];
  let savedSettings: Record<string, unknown> | undefined;
  const activeLifecycle = {
    async getSettings() {
      lifecycleCalls.push('getSettings');
      return { settings: { reminders: [{ id: 'default-reminder' }] } };
    },
    async saveSettings(settings: Record<string, unknown>) {
      lifecycleCalls.push('saveSettings');
      savedSettings = settings;
    },
  };
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  for (const channel of ['todo-settings:get', 'todo-settings:update']) {
    vm.runInNewContext(extractRegistration(channel), {
      handle: (registeredChannel: string, listener: (...args: unknown[]) => unknown) => handlers.set(registeredChannel, listener),
      activeLifecycle,
      lifecycleReady,
    }, { filename: `main:${channel}` });
  }

  const get = handlers.get('todo-settings:get')!();
  const update = handlers.get('todo-settings:update')!(undefined, false);
  await Promise.resolve();
  assert.deepEqual(lifecycleCalls, [], 'the setting IPC must not touch the unstarted lifecycle before readiness');

  releaseLifecycleReady();
  assert.deepEqual(JSON.parse(JSON.stringify(await get)), { autoAddTodos: true }, 'a missing persisted setting reads as enabled');
  assert.deepEqual(JSON.parse(JSON.stringify(await update)), { autoAddTodos: false });
  assert.deepEqual(JSON.parse(JSON.stringify(savedSettings)), { reminders: [{ id: 'default-reminder' }], autoAddTodos: false },
    'saving preserves unrelated settings');
  assert.deepEqual(lifecycleCalls, ['getSettings', 'getSettings', 'saveSettings']);

  assert.deepEqual(JSON.parse(JSON.stringify(await handlers.get('todo-settings:update')!(undefined, 'disabled'))), { autoAddTodos: false },
    'only a literal true enables automatic TODO additions');
});

test('sandboxed preload exposes only the narrow todoSettings IPC surface', async () => {
  const source = await readFile(new URL('../electron/preload.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /^\s*import\s/m, 'the sandboxed preload remains runtime-compatible');
  const exposed: Record<string, unknown> = {};
  const invocations: Array<{ channel: string; args: unknown[] }> = [];
  const ipcRenderer = {
    invoke: async (channel: string, ...args: unknown[]) => {
      invocations.push({ channel, args });
      return { autoAddTodos: true };
    },
    on: () => {},
    removeListener: () => {},
  };
  vm.runInNewContext(source, {
    require: (specifier: string) => {
      assert.equal(specifier, 'electron');
      return { contextBridge: { exposeInMainWorld: (name: string, value: unknown) => { exposed[name] = value; } }, ipcRenderer };
    },
  }, { filename: 'preload.mjs' });

  const desktop = exposed.prismataDesktop as Record<string, unknown> | undefined;
  const todoSettings = desktop?.todoSettings as TodoSettingsApi | undefined;
  assert.ok(todoSettings, 'preload exposes a todoSettings API under prismataDesktop');
  assert.deepEqual(Object.keys(todoSettings!).sort(), ['getAutoAddTodos', 'setAutoAddTodos']);
  assert.deepEqual(await todoSettings!.getAutoAddTodos(), { autoAddTodos: true });
  assert.deepEqual(await todoSettings!.setAutoAddTodos(false), { autoAddTodos: true });
  assert.deepEqual(invocations, [
    { channel: 'todo-settings:get', args: [] },
    { channel: 'todo-settings:update', args: [false] },
  ]);
});

test('typed todo settings preload boundary passes through only its two narrow methods', async () => {
  const createTodoSettingsPreloadApi = (preloadApiBoundary as unknown as {
    createTodoSettingsPreloadApi?: (input: TodoSettingsApi) => TodoSettingsApi;
  }).createTodoSettingsPreloadApi;
  assert.equal(typeof createTodoSettingsPreloadApi, 'function', 'preload-api must define the typed TODO settings boundary');

  const api = createTodoSettingsPreloadApi!({
    getAutoAddTodos: async () => ({ autoAddTodos: false }),
    setAutoAddTodos: async (enabled) => ({ autoAddTodos: enabled }),
  });
  assert.deepEqual(Object.keys(api).sort(), ['getAutoAddTodos', 'setAutoAddTodos']);
  assert.deepEqual(await api.getAutoAddTodos(), { autoAddTodos: false });
  assert.deepEqual(await api.setAutoAddTodos(true), { autoAddTodos: true });
});

test('the TODO list panel exposes an auto-add switch wired to the todoSettings IPC', () => {
  const page = renderShellPage('ready', 'Prismata desktop');
  assert.match(page, /id="todo-auto-add-enabled" type="checkbox" role="switch"/,
    'the switch uses the same accessible control shape as the other automation toggles');
  assert.match(page, /for="todo-auto-add-enabled"/);
  assert.match(page, />Automatically add Joystick events to TODO<\/label>/,
    'the switch labels what it controls');

  const taskListStart = page.indexOf('<section aria-label="Task list">');
  const tipHistoryStart = page.indexOf('<section id="tip-history-panel"');
  const formStart = page.indexOf('<form id="todo-form"');
  const itemNameStart = page.indexOf('for="todo-item-name"');
  const toggleIndex = page.indexOf('id="todo-auto-add-enabled"');
  assert.ok(taskListStart >= 0 && tipHistoryStart > taskListStart, 'the Task list section precedes Tip History');
  assert.ok(toggleIndex > taskListStart && toggleIndex < tipHistoryStart,
    'the switch lives at the top of the TODO list panel');
  assert.ok(toggleIndex > page.indexOf('<p class="eyebrow">Task list</p>') && toggleIndex < itemNameStart,
    'the switch sits directly above the Item name field');
  assert.ok(toggleIndex < formStart,
    'the switch stays outside the TODO form so form resets cannot revert it');

  const automationsStart = page.indexOf('<section aria-label="Automations">');
  const remindersStart = page.indexOf('<section aria-label="Reminders">');
  assert.ok(automationsStart >= 0 && remindersStart > automationsStart, 'the Automations section precedes Reminders');
  assert.equal(page.slice(automationsStart, remindersStart).includes('todo-auto-add-enabled'), false,
    'the switch no longer lives in the Automations section');

  assert.match(page, /#drop-in-chat-enabled:checked, #todo-auto-add-enabled:checked/,
    'the switch shares the automation switch styling');
  assert.match(page, /window\.prismataDesktop\.todoSettings \|\|/,
    'the shell falls back when the preload surface is unavailable');
  assert.match(page, /todoSettings\.getAutoAddTodos\(\)\.then/, 'the switch loads its persisted state');
  assert.match(page, /\$\('todo-auto-add-enabled'\)\.onchange\s*=\s*\(\)\s*=>\s*saveTodoAutoAddSettings/,
    'toggling the switch saves the setting');
  assert.match(page, /todoSettings\.setAutoAddTodos\(enabled\)/, 'the save routes through the narrow IPC boundary');

  assert.match(page, /\$\(['"]todo-add['"]\)\.onclick\s*=\s*addTodo/, 'manual TODO addition remains available');
  assert.match(page, /todos\.add\s*\(/, 'manual TODO addition still uses the todos IPC');
});
