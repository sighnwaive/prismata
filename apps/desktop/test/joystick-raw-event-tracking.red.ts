import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  appendFile as appendFileToDisk,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import * as zipZlib from 'node:zlib';
import { createSupportLogService } from '../src/support-log.js';

const RAW_LOG_FILE_NAME = 'joystick-raw-events.jsonl';
const RAW_LOG_MAX_BYTES = 100 * 1024 * 1024;
const REDACTED_MARKER = '[REDACTED]';

type RawEventLogAppender = (
  file: string,
  content: string,
  options: { encoding: 'utf8'; mode: number },
) => Promise<unknown>;

type RawEventTracker = {
  filePath: string;
  recordInboundFrame: (frame: unknown) => Promise<void>;
};

type RawEventTrackerOptions = {
  userDataPath: string;
  now?: () => Date;
  appendFile?: RawEventLogAppender;
};

type RawLogRecord = {
  receivedAt?: unknown;
  frame?: {
    type?: unknown;
    id?: unknown;
    message?: Record<string, unknown>;
    nested?: Record<string, unknown>;
    authorization?: unknown;
    token?: unknown;
  };
};

const mainSource = readFileSync(new URL('../electron/main.mjs', import.meta.url), 'utf8');
const gatewaySource = readFileSync(new URL('../src/joystick-gateway.ts', import.meta.url), 'utf8');

async function createRawEventTracker(input: RawEventTrackerOptions): Promise<RawEventTracker | undefined> {
  const modulePath = '../src/joystick-raw-event-log.js';
  let boundary: {
    createJoystickRawEventTracker?: (options: RawEventTrackerOptions) => RawEventTracker;
  };
  try {
    boundary = await import(modulePath) as typeof boundary;
  } catch (cause) {
    const moduleUrl = new URL('../src/joystick-raw-event-log.js', import.meta.url).href;
    const missingExpectedModule = cause !== null
      && typeof cause === 'object'
      && 'code' in cause
      && cause.code === 'ERR_MODULE_NOT_FOUND'
      && 'url' in cause
      && cause.url === moduleUrl;
    if (!missingExpectedModule) throw cause;
    boundary = {};
  }
  assert.equal(typeof boundary.createJoystickRawEventTracker, 'function',
    'desktop exposes an always-on raw event tracker that appends inbound joystick frames to a JSONL log');
  return boundary.createJoystickRawEventTracker?.(input);
}

async function withTempDirectory(run: (directory: string) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'prismata-raw-event-tracking-'));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function readZipEntries(bytes: Buffer): Array<{ name: string; contents: Buffer }> {
  let endOffset = -1;
  for (let offset = Math.max(0, bytes.length - 65_557); offset <= bytes.length - 22; offset += 1) {
    if (bytes.readUInt32LE(offset) === 0x06054b50) endOffset = offset;
  }
  assert.notEqual(endOffset, -1, 'export is a ZIP archive with an end-of-central-directory record');
  const entryCount = bytes.readUInt16LE(endOffset! + 10);
  let offset = bytes.readUInt32LE(endOffset! + 16);
  const entries: Array<{ name: string; contents: Buffer }> = [];

  for (let index = 0; index < entryCount; index += 1) {
    assert.equal(bytes.readUInt32LE(offset), 0x02014b50, 'ZIP contains a valid central-directory entry');
    const method = bytes.readUInt16LE(offset + 10);
    const compressedSize = bytes.readUInt32LE(offset + 20);
    const nameLength = bytes.readUInt16LE(offset + 28);
    const extraLength = bytes.readUInt16LE(offset + 30);
    const commentLength = bytes.readUInt16LE(offset + 32);
    const localHeaderOffset = bytes.readUInt32LE(offset + 42);
    const name = bytes.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    const localNameLength = bytes.readUInt16LE(localHeaderOffset + 26);
    const localExtraLength = bytes.readUInt16LE(localHeaderOffset + 28);
    const dataOffset = localHeaderOffset + 30 + localNameLength + localExtraLength;
    const compressed = bytes.subarray(dataOffset, dataOffset + compressedSize);
    let contents: Buffer;
    if (method === 0) contents = Buffer.from(compressed);
    else if (method === 8) {
      contents = zipZlib.inflateRawSync(compressed);
    } else {
      assert.fail(`unsupported ZIP compression method ${method}`);
    }
    entries.push({ name, contents });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

function parseJsonLines(contents: string): Array<Record<string, unknown>> {
  return contents
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => {
      let record: unknown;
      assert.doesNotThrow(() => { record = JSON.parse(line); },
        'every raw log line is valid JSON');
      assert.equal(typeof record, 'object', 'every raw log line is a JSON object');
      return record as Record<string, unknown>;
    });
}

test('inbound frames are appended as one JSONL record per frame at the pinned log path', async () => {
  await withTempDirectory(async (userDataPath) => {
    const tracker = await createRawEventTracker({ userDataPath });
    assert.ok(tracker);
    assert.equal(tracker.filePath, join(userDataPath, 'logs', RAW_LOG_FILE_NAME),
      'raw event log lives at userDataPath/logs/joystick-raw-events.jsonl');

    await tracker.recordInboundFrame({ v: 2, type: 'message', id: 'evt-1', message: { text: 'first frame' } });
    await tracker.recordInboundFrame({
      v: 2,
      type: 'whisper',
      id: 'evt-2',
      message: { text: 'second frame', recipient: 'bob' },
    });

    const contents = await readFile(tracker.filePath, 'utf8');
    const records = parseJsonLines(contents);
    assert.equal(records.length, 2, 'each inbound frame produces exactly one JSONL line');

    for (const record of records) {
      assert.equal(typeof record.receivedAt, 'string', 'records carry a receivedAt timestamp');
      assert.ok(!Number.isNaN(Date.parse(record.receivedAt as string)), 'receivedAt is a parseable timestamp');
      assert.equal(typeof record.frame, 'object', 'records carry the raw frame');
    }

    const first = records[0] as unknown as RawLogRecord;
    const second = records[1] as unknown as RawLogRecord;
    assert.equal(first.frame?.type, 'message');
    assert.equal(first.frame?.id, 'evt-1');
    assert.equal(first.frame?.message?.text, 'first frame');
    assert.equal(second.frame?.type, 'whisper');
    assert.equal(second.frame?.id, 'evt-2');
    assert.equal(second.frame?.message?.text, 'second frame');
    assert.equal(second.frame?.message?.recipient, 'bob');
  });
});

test('credentials and secrets are redacted while type, id, and payload data survive', async () => {
  await withTempDirectory(async (userDataPath) => {
    const tracker = await createRawEventTracker({ userDataPath });
    assert.ok(tracker);

    await tracker.recordInboundFrame({
      v: 2,
      type: 'message',
      id: 'evt-secret',
      authorization: 'Bearer super-secret-token',
      token: 'raw-token-value',
      message: { text: 'visible payload', author: 'ana' },
      nested: { password: 'hunter2', apiKey: 'sk-live-123', keep: 'still-visible' },
    });

    const contents = await readFile(tracker.filePath, 'utf8');
    assert.doesNotMatch(contents, /super-secret-token/, 'bearer secrets are not persisted');
    assert.doesNotMatch(contents, /raw-token-value/, 'token values are not persisted');
    assert.doesNotMatch(contents, /hunter2/, 'passwords are not persisted');
    assert.doesNotMatch(contents, /sk-live-123/, 'API keys are not persisted');
    assert.match(contents, new RegExp(`\\${REDACTED_MARKER}`), 'redacted fields carry the redaction marker');

    const record = JSON.parse(contents.trim()) as RawLogRecord;
    assert.equal(record.frame?.type, 'message', 'frame type survives redaction');
    assert.equal(record.frame?.id, 'evt-secret', 'frame id survives redaction');
    assert.equal(record.frame?.message?.text, 'visible payload', 'non-secret payload survives redaction');
    assert.equal(record.frame?.message?.author, 'ana', 'non-secret payload survives redaction');
    assert.equal(record.frame?.nested?.keep, 'still-visible', 'non-secret nested values survive redaction');
    assert.equal(record.frame?.authorization, REDACTED_MARKER);
    assert.equal(record.frame?.token, REDACTED_MARKER);
    assert.equal(record.frame?.nested?.password, REDACTED_MARKER);
    assert.equal(record.frame?.nested?.apiKey, REDACTED_MARKER);
  });
});

test('raw tracking is wired to inbound frames only, never to the outbound send path', () => {
  assert.match(mainSource, /joystick-raw-event-log/,
    'the main process boots the raw event tracker module');
  assert.match(mainSource, /recordInboundFrame/,
    'the main process records inbound frames through the raw event tracker');

  const sendActionStart = gatewaySource.indexOf('async sendAction(');
  assert.ok(sendActionStart >= 0, 'gateway exposes an outbound sendAction path');
  const sendActionEnd = gatewaySource.indexOf('\n    stop,', sendActionStart);
  assert.ok(sendActionEnd > sendActionStart, 'gateway sendAction path is readable');
  const sendActionBody = gatewaySource.slice(sendActionStart, sendActionEnd);
  assert.doesNotMatch(sendActionBody, /recordInboundFrame|joystick-raw-event/,
    'the outbound send path never references the raw event tracker');
});

test('the raw log stays under the 100 MB cap and keeps the newest records as valid JSONL', async () => {
  await withTempDirectory(async (userDataPath) => {
    const tracker = await createRawEventTracker({ userDataPath });
    assert.ok(tracker);
    await mkdir(join(userDataPath, 'logs'), { recursive: true });

    const padding = 'x'.repeat(900);
    const seedLines: string[] = [];
    for (let index = 0; index < 1_000; index += 1) {
      seedLines.push(JSON.stringify({
        receivedAt: '2026-01-01T00:00:00.000Z',
        frame: { v: 2, type: 'message', id: `seed-${index}`, message: { text: padding } },
      }));
    }
    const chunk = `${seedLines.join('\n')}\n`;
    let seededBytes = 0;
    while (seededBytes < RAW_LOG_MAX_BYTES + chunk.length) {
      await appendFileToDisk(tracker.filePath, chunk);
      seededBytes += Buffer.byteLength(chunk);
    }
    assert.ok((await stat(tracker.filePath)).size > RAW_LOG_MAX_BYTES,
      'fixture seeds the raw log past the 100 MB cap');

    await tracker.recordInboundFrame({
      v: 2,
      type: 'message',
      id: 'tail-record',
      message: { text: 'newest frame' },
    });

    const size = (await stat(tracker.filePath)).size;
    assert.ok(size <= RAW_LOG_MAX_BYTES,
      `raw log must not exceed 100 MB after enforcement (was ${size} bytes)`);

    const contents = await readFile(tracker.filePath, 'utf8');
    const records = parseJsonLines(contents);
    assert.ok(records.length > 0, 'the capped log still contains records');
    for (const record of records) {
      assert.equal(typeof record.receivedAt, 'string');
      assert.equal(typeof record.frame, 'object');
    }

    const newest = records[records.length - 1] as unknown as RawLogRecord;
    assert.equal(newest.frame?.id, 'tail-record',
      'the newest record survives at the tail of the capped log');
  });
});

test('write failures are swallowed and never block later records', async () => {
  await withTempDirectory(async (userDataPath) => {
    const rejectingTracker = await createRawEventTracker({
      userDataPath,
      appendFile: async () => { throw new Error('disk on fire'); },
    });
    assert.ok(rejectingTracker);
    await rejectingTracker.recordInboundFrame({ v: 2, type: 'message', id: 'evt-a', message: {} });
    await rejectingTracker.recordInboundFrame({ v: 2, type: 'message', id: 'evt-b', message: {} });

    const throwingTracker = await createRawEventTracker({
      userDataPath,
      appendFile: (() => { throw new Error('synchronous failure'); }) as unknown as RawEventLogAppender,
    });
    assert.ok(throwingTracker);
    await throwingTracker.recordInboundFrame({ v: 2, type: 'message', id: 'evt-c', message: {} });

    let calls = 0;
    const flakyTracker = await createRawEventTracker({
      userDataPath,
      appendFile: async (file, content, options) => {
        calls += 1;
        if (calls === 1) throw new Error('transient failure');
        return appendFileToDisk(file, content, options);
      },
    });
    assert.ok(flakyTracker);
    await flakyTracker.recordInboundFrame({ v: 2, type: 'message', id: 'evt-first', message: {} });
    await flakyTracker.recordInboundFrame({ v: 2, type: 'message', id: 'evt-second', message: {} });

    const contents = await readFile(flakyTracker.filePath, 'utf8');
    assert.match(contents, /evt-second/,
      'a failed write does not poison the tracker: later frames are still recorded');
    assert.doesNotMatch(contents, /evt-first/,
      'the failed frame is dropped instead of corrupting the log');
  });
});

test('the bug-report export ZIP contains the application error log and the raw event file', async () => {
  await withTempDirectory(async (root) => {
    const userDataPath = join(root, 'user-data');
    const downloadsPath = join(root, 'downloads');
    await mkdir(join(userDataPath, 'logs'), { recursive: true });

    const service = createSupportLogService({ userDataPath, downloadsPath });
    await service.reportError({ source: 'main', message: 'raw tracking export probe' });

    const rawContents = `${JSON.stringify({
      receivedAt: '2026-01-01T00:00:00.000Z',
      frame: { v: 2, type: 'message', id: 'evt-zip', message: { text: 'zipped frame' } },
    })}\n`;
    await writeFile(join(userDataPath, 'logs', RAW_LOG_FILE_NAME), rawContents);

    await service.exportLogs();

    const downloads = await readdir(downloadsPath);
    const archives = downloads.filter((name) => name.endsWith('.zip'));
    assert.equal(archives.length, 1, 'export writes exactly one ZIP archive');
    assert.deepEqual(downloads.filter((name) => name.endsWith('.tmp')), [],
      'export leaves no temporary files behind');

    const entries = readZipEntries(await readFile(join(downloadsPath, archives[0])));
    const names = entries.map((entry) => entry.name);
    assert.ok(names.includes('application-errors.jsonl'), 'ZIP contains the application error log');
    assert.ok(names.includes(RAW_LOG_FILE_NAME), 'ZIP contains the raw joystick event file');

    const rawEntry = entries.find((entry) => entry.name === RAW_LOG_FILE_NAME);
    assert.ok(rawEntry);
    assert.equal(rawEntry.contents.toString('utf8'), rawContents,
      'the raw event file is included verbatim');

    const errorEntry = entries.find((entry) => entry.name === 'application-errors.jsonl');
    assert.ok(errorEntry);
    const errorRecord = JSON.parse(errorEntry.contents.toString('utf8').trim()) as { message?: string };
    assert.equal(errorRecord.message, 'raw tracking export probe');
  });
});

test('the bug-report export still works when the raw event file is missing', async () => {
  await withTempDirectory(async (root) => {
    const userDataPath = join(root, 'user-data');
    const downloadsPath = join(root, 'downloads');

    const service = createSupportLogService({ userDataPath, downloadsPath });
    await service.reportError({ source: 'main', message: 'missing raw log probe' });

    await service.exportLogs();

    const archives = (await readdir(downloadsPath)).filter((name) => name.endsWith('.zip'));
    assert.equal(archives.length, 1, 'export writes exactly one ZIP archive even without a raw log');
    const entries = readZipEntries(await readFile(join(downloadsPath, archives[0])));
    const names = entries.map((entry) => entry.name);
    assert.ok(names.includes('application-errors.jsonl'), 'ZIP contains the application error log');
    assert.ok(names.includes(RAW_LOG_FILE_NAME),
      'the raw event file is present in the export even when no frames were recorded');
    const rawEntry = entries.find((entry) => entry.name === RAW_LOG_FILE_NAME);
    assert.ok(rawEntry);
    assert.equal(rawEntry.contents.length, 0, 'a missing raw log exports as an empty entry');
  });
});

test('the bug-report export still works when the raw event file is empty', async () => {
  await withTempDirectory(async (root) => {
    const userDataPath = join(root, 'user-data');
    const downloadsPath = join(root, 'downloads');
    await mkdir(join(userDataPath, 'logs'), { recursive: true });
    await writeFile(join(userDataPath, 'logs', RAW_LOG_FILE_NAME), '');

    const service = createSupportLogService({ userDataPath, downloadsPath });
    await service.reportError({ source: 'main', message: 'empty raw log probe' });

    await service.exportLogs();

    const archives = (await readdir(downloadsPath)).filter((name) => name.endsWith('.zip'));
    assert.equal(archives.length, 1, 'export writes exactly one ZIP archive');
    const entries = readZipEntries(await readFile(join(downloadsPath, archives[0])));
    const names = entries.map((entry) => entry.name);
    assert.ok(names.includes('application-errors.jsonl'), 'ZIP contains the application error log');
    assert.ok(names.includes(RAW_LOG_FILE_NAME), 'ZIP contains the raw joystick event file');
    const rawEntry = entries.find((entry) => entry.name === RAW_LOG_FILE_NAME);
    assert.ok(rawEntry);
    assert.equal(rawEntry.contents.length, 0, 'an empty raw log exports as an empty entry');
  });
});