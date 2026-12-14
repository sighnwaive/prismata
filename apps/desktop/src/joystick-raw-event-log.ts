import {
  appendFile as defaultAppendFile,
  mkdir as defaultMkdir,
  rename as defaultRename,
  stat as defaultStat,
  unlink as defaultUnlink,
} from 'node:fs/promises';
import { join } from 'node:path';
import { redactValue } from './joystick-traffic-diagnostics.js';

export const RAW_LOG_FILE_NAME = 'joystick-raw-events.jsonl';
/**
 * Active-log cap. The logs directory can hold up to ~2x this cap (~200 MB):
 * the active log plus one `.old` backup generation. That peak is deliberate
 * and documented in the README: rotation is an O(1) rename, so the previous
 * generation is preserved verbatim instead of being copied or rewritten on
 * the main thread, and the backup holds exactly the events that preceded an
 * overflow. Lowering the cap would not bound the worst case anyway — an
 * externally oversized log is renamed whole into the backup regardless of
 * the cap — so the cap governs the active generation only.
 */
export const RAW_LOG_MAX_BYTES = 100 * 1024 * 1024;

export type JoystickRawEventLogAppender = (
  file: string,
  content: string,
  options: { encoding: 'utf8'; mode: number },
) => Promise<unknown>;

/**
 * Filesystem seams. `readFile`/`writeFile` exist for observability only: the
 * append-only implementation must never call them (see the perf test
 * `joystick-raw-event-log-append.test.ts`, which fails if either is used).
 */
export type JoystickRawEventLogFileSystem = {
  appendFile?: JoystickRawEventLogAppender;
  statFile?: (file: string) => Promise<{ size: number }>;
  renameFile?: (from: string, to: string) => Promise<unknown>;
  unlinkFile?: (file: string) => Promise<unknown>;
  mkdir?: (path: string, options: { recursive: boolean; mode: number }) => Promise<unknown>;
  readFile?: (file: string, encoding: 'utf8') => Promise<string>;
  writeFile?: (file: string, content: string, options: { encoding: 'utf8'; mode: number }) => Promise<unknown>;
};

export type JoystickRawEventTrackerOptions = JoystickRawEventLogFileSystem & {
  userDataPath: string;
  now?: () => Date;
};

export type JoystickRawEventTracker = {
  filePath: string;
  recordInboundFrame: (frame: unknown) => Promise<void>;
  flush: () => Promise<void>;
};

function readNow(now: (() => Date) | undefined): Date {
  try {
    const value = now?.();
    if (value instanceof Date && Number.isFinite(value.getTime())) return value;
  } catch {
    // A clock failure must not interrupt event consumers.
  }
  return new Date();
}

function isMissingFile(cause: unknown): boolean {
  return (cause as NodeJS.ErrnoException)?.code === 'ENOENT';
}

export function createJoystickRawEventTracker(options: JoystickRawEventTrackerOptions): JoystickRawEventTracker {
  if (!options || typeof options.userDataPath !== 'string' || !options.userDataPath) {
    throw new TypeError('Raw event tracker storage path is required');
  }

  const logsPath = join(options.userDataPath, 'logs');
  const filePath = join(logsPath, RAW_LOG_FILE_NAME);
  const backupPath = `${filePath}.old`;
  const appendFile = options.appendFile ?? defaultAppendFile;
  const statFile = options.statFile ?? defaultStat;
  const renameFile = options.renameFile ?? defaultRename;
  const unlinkFile = options.unlinkFile ?? defaultUnlink;
  const mkdir = options.mkdir ?? defaultMkdir;
  let writeQueue: Promise<void> = Promise.resolve();

  async function currentSize(): Promise<number> {
    try {
      return (await statFile(filePath)).size;
    } catch (cause) {
      if (isMissingFile(cause)) return 0;
      throw cause;
    }
  }

  /**
   * Rotate an over-cap log by renaming it aside (O(1)) instead of reading or
   * rewriting it. The old backup is unlinked before the rename, so at most
   * two generations (active + one backup) ever coexist: the disk budget is
   * ~2x RAW_LOG_MAX_BYTES (see the cap's doc comment). One backup generation
   * is kept until the next rotation, so the cap is enforced with amortized
   * constant cost per overflow event.
   */
  async function rotateOversizedLog(): Promise<void> {
    await unlinkFile(backupPath).catch(() => {});
    await renameFile(filePath, backupPath);
  }

  async function record(frame: unknown): Promise<void> {
    await mkdir(logsPath, { recursive: true, mode: 0o700 });
    const record = { receivedAt: readNow(options.now).toISOString(), frame: redactValue(frame) };
    const line = `${JSON.stringify(record)}\n`;
    const lineBytes = Buffer.byteLength(line);

    if ((await currentSize()) + lineBytes > RAW_LOG_MAX_BYTES) {
      await rotateOversizedLog();
    }
    // Exactly one append per record; never a whole-file read or rewrite.
    await appendFile(filePath, line, { encoding: 'utf8', mode: 0o600 });
  }

  function recordInboundFrame(frame: unknown): Promise<void> {
    const pending = writeQueue.then(() => record(frame)).catch(() => {
      // Diagnostic writes are best-effort: a failed frame is dropped and must
      // never block, reject, or poison later records.
    });
    writeQueue = pending;
    return pending;
  }

  function flush(): Promise<void> {
    return writeQueue.then(() => {});
  }

  return { filePath, recordInboundFrame, flush };
}