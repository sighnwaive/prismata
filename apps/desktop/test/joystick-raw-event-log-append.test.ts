import assert from 'node:assert/strict';
import {
  appendFile as appendFileToDisk,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename as renameToDisk,
  rm,
  stat,
  unlink as unlinkFromDisk,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createJoystickRawEventTracker } from '../src/joystick-raw-event-log.js';

const RAW_LOG_MAX_BYTES = 100 * 1024 * 1024;
const RAW_LOG_FILE_NAME = 'joystick-raw-events.jsonl';

type ObservedFileSystem = {
  readFileCalls: string[];
  writeFileCalls: string[];
  statCalls: string[];
  renameCalls: Array<[string, string]>;
  unlinkCalls: string[];
  appendCalls: string[];
};

/**
 * Wraps the real filesystem so every access is observable. `readFile` and
 * `writeFile` record the path and then throw: an append-only tracker must
 * never call them at all, and if it does, the whole-file read/rewrite it was
 * attempting would surface as a dropped record instead of silent cost.
 */
function observedFileSystem(directory: string): {
  fileSystem: {
    readFile: (file: string, encoding: 'utf8') => Promise<string>;
    writeFile: (file: string, content: string, options: { encoding: 'utf8'; mode: number }) => Promise<unknown>;
    statFile: (file: string) => Promise<{ size: number }>;
    renameFile: (from: string, to: string) => Promise<unknown>;
    unlinkFile: (file: string) => Promise<unknown>;
    appendFile: (file: string, content: string, options: { encoding: 'utf8'; mode: number }) => Promise<unknown>;
  };
  observed: ObservedFileSystem;
} {
  const observed: ObservedFileSystem = {
    readFileCalls: [],
    writeFileCalls: [],
    statCalls: [],
    renameCalls: [],
    unlinkCalls: [],
    appendCalls: [],
  };
  return {
    observed,
    fileSystem: {
      readFile: async (file, encoding) => {
        observed.readFileCalls.push(file);
        throw new Error(`whole-file read attempted against ${file === join(directory, RAW_LOG_FILE_NAME) ? 'the raw log' : file}`);
      },
      writeFile: async (file, _content, _options) => {
        observed.writeFileCalls.push(file);
        throw new Error(`whole-file rewrite attempted against ${file}`);
      },
      statFile: async (file) => {
        observed.statCalls.push(file);
        return stat(file);
      },
      renameFile: async (from, to) => {
        observed.renameCalls.push([from, to]);
        return renameToDisk(from, to);
      },
      unlinkFile: async (file) => {
        observed.unlinkCalls.push(file);
        return unlinkFromDisk(file);
      },
      appendFile: async (file, content, options) => {
        observed.appendCalls.push(file);
        return appendFileToDisk(file, content, options);
      },
    },
  };
}

test('recording one frame never reads or rewrites the 100 MB raw log', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'prismata-raw-log-append-'));
  try {
    const userDataPath = join(directory, 'user-data');
    const logsPath = join(userDataPath, 'logs');
    await mkdir(logsPath, { recursive: true });
    const filePath = join(logsPath, RAW_LOG_FILE_NAME);

    // Seed past the cap directly on disk, bypassing the tracker entirely.
    await appendFileToDisk(filePath, 'x'.repeat(RAW_LOG_MAX_BYTES + 1));
    assert.ok((await stat(filePath)).size > RAW_LOG_MAX_BYTES,
      'fixture seeds the raw log past the 100 MB cap');

    const { fileSystem, observed } = observedFileSystem(directory);
    const tracker = createJoystickRawEventTracker({ userDataPath, ...fileSystem });

    await tracker.recordInboundFrame({ v: 2, type: 'message', id: 'perf-frame', message: { text: 'y' } });

    assert.deepEqual(observed.readFileCalls, [],
      'recording one frame must not read the raw log (no whole-file read of up to 100 MB)');
    assert.deepEqual(observed.writeFileCalls, [],
      'recording one frame must not rewrite the raw log (no whole-file rewrite of up to 100 MB)');
    assert.equal(observed.appendCalls.length, 1,
      'recording one frame appends exactly one record');
    assert.deepEqual(observed.appendCalls, [filePath],
      'the single append targets the raw event log path');

    const size = (await stat(filePath)).size;
    assert.ok(size <= RAW_LOG_MAX_BYTES,
      `the raw log stays under the 100 MB cap after one frame (was ${size} bytes)`);
    const contents = await readFile(filePath, 'utf8');
    assert.match(contents, /perf-frame/, 'the recorded frame lands at the tail of the log');
    for (const line of contents.split('\n').filter((line) => line.length > 0)) {
      assert.doesNotThrow(() => { JSON.parse(line); }, 'every line in the capped log is valid JSON');
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('overflow rotation keeps exactly one backup generation inside the documented ~200 MB budget', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'prismata-raw-log-budget-'));
  try {
    const userDataPath = join(directory, 'user-data');
    const logsPath = join(userDataPath, 'logs');
    await mkdir(logsPath, { recursive: true });
    const filePath = join(logsPath, RAW_LOG_FILE_NAME);
    const backupPath = `${filePath}.old`;

    // Seed the active log past the cap, plus a stale backup generation with
    // distinguishable content, bypassing the tracker entirely.
    await appendFileToDisk(filePath, 'x'.repeat(RAW_LOG_MAX_BYTES + 1));
    await appendFileToDisk(backupPath, 'stale-backup-generation');
    assert.ok((await stat(filePath)).size > RAW_LOG_MAX_BYTES,
      'fixture seeds the active raw log past the 100 MB cap');

    const { fileSystem, observed } = observedFileSystem(directory);
    const tracker = createJoystickRawEventTracker({ userDataPath, ...fileSystem });

    await tracker.recordInboundFrame({ v: 2, type: 'message', id: 'budget-frame', message: { text: 'z' } });

    assert.deepEqual(observed.readFileCalls, [],
      'rotation must not read the oversized log whole (budget is kept with an O(1) rename)');
    assert.deepEqual(observed.writeFileCalls, [],
      'rotation must not rewrite the oversized log whole');
    assert.deepEqual(observed.renameCalls, [[filePath, backupPath]],
      'the oversized active log is rotated into the backup slot by rename');

    // The rotated generation is preserved verbatim as the single backup...
    const backupContents = await readFile(backupPath, 'utf8');
    assert.equal(backupContents.length, RAW_LOG_MAX_BYTES + 1,
      'the oversized active log is preserved verbatim as the backup generation');
    assert.doesNotMatch(backupContents, /stale-backup-generation/,
      'the previous backup generation is replaced, not appended to');

    // ...the fresh active log is small and holds the new record...
    const activeContents = await readFile(filePath, 'utf8');
    assert.match(activeContents, /budget-frame/, 'the new frame lands in the fresh active log');
    const activeSize = (await stat(filePath)).size;
    assert.ok(activeSize <= RAW_LOG_MAX_BYTES,
      `the fresh active log stays under the 100 MB cap (was ${activeSize} bytes)`);

    // ...and the whole logs directory stays within the documented budget:
    // active (<= cap) plus exactly one backup generation.
    const entries = await readdir(logsPath);
    let totalBytes = 0;
    for (const entry of entries) totalBytes += (await stat(join(logsPath, entry))).size;
    assert.ok(totalBytes <= 2 * RAW_LOG_MAX_BYTES + 4096,
      `logs directory stays within the ~200 MB active+backup budget (was ${totalBytes} bytes)`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('below the cap, recording one frame only appends and preserves existing records', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'prismata-raw-log-append-small-'));
  try {
    const userDataPath = join(directory, 'user-data');
    const logsPath = join(userDataPath, 'logs');
    await mkdir(logsPath, { recursive: true });
    const filePath = join(logsPath, RAW_LOG_FILE_NAME);

    const seeded = `${JSON.stringify({
      receivedAt: '2026-01-01T00:00:00.000Z',
      frame: { v: 2, type: 'message', id: 'seed-frame', message: { text: 'older record' } },
    })}\n`;
    await appendFileToDisk(filePath, seeded);

    const { fileSystem, observed } = observedFileSystem(directory);
    const tracker = createJoystickRawEventTracker({ userDataPath, ...fileSystem });

    await tracker.recordInboundFrame({ v: 2, type: 'message', id: 'new-frame', message: { text: 'newer record' } });

    assert.deepEqual(observed.readFileCalls, [],
      'recording one frame below the cap must not read the raw log');
    assert.deepEqual(observed.writeFileCalls, [],
      'recording one frame below the cap must not rewrite the raw log');
    assert.deepEqual(observed.renameCalls, [],
      'recording one frame below the cap must not rotate the raw log');
    assert.equal(observed.appendCalls.length, 1,
      'recording one frame below the cap appends exactly one record');

    const contents = await readFile(filePath, 'utf8');
    assert.ok(contents.startsWith(seeded),
      'existing records are preserved byte-for-byte before the appended record');
    assert.match(contents, /new-frame/, 'the new record is appended at the tail');
    assert.equal(contents.split('\n').filter((line) => line.length > 0).length, 2,
      'the log holds the seeded record plus exactly the new record');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});