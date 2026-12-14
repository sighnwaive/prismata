import assert from 'node:assert/strict';
import {
  appendFile,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  stat,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createSupportLogService } from '../src/support-log.js';

const RAW_LOG_FILE_NAME = 'joystick-raw-events.jsonl';
const RAW_LOG_MAX_BYTES = 100 * 1024 * 1024;
// Peak RSS growth the export may add while streaming. Whole-file buffering of
// the raw log allocates at least the raw log itself (>= 100 MB) in memory, so
// any bound below that size separates a streaming export from a buffered one.
const MAX_EXPORT_RSS_GROWTH_BYTES = 32 * 1024 * 1024;

test('export streams the oversized raw log into the ZIP without buffering it in memory', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'prismata-support-log-export-streaming-'));
  try {
    const userDataPath = join(directory, 'user-data');
    const downloadsPath = join(directory, 'Downloads');
    const logsPath = join(userDataPath, 'logs');
    await mkdir(logsPath, { recursive: true });
    const rawLogPath = join(logsPath, RAW_LOG_FILE_NAME);

    // Seed past the cap directly on disk, bypassing the tracker, in the same
    // fixture spirit as joystick-raw-event-log-append.test.ts.
    const line = `${JSON.stringify({
      receivedAt: '2026-01-01T00:00:00.000Z',
      frame: { v: 2, type: 'message', id: 'streaming-seed', message: { text: 'x'.repeat(100_000) } },
    })}\n`;
    let seededBytes = 0;
    while (seededBytes <= RAW_LOG_MAX_BYTES) {
      await appendFile(rawLogPath, line);
      seededBytes += Buffer.byteLength(line);
    }
    const rawSize = (await stat(rawLogPath)).size;
    assert.ok(rawSize > RAW_LOG_MAX_BYTES, 'fixture seeds the raw log past the 100 MB cap');

    const service = createSupportLogService({ userDataPath, downloadsPath });
    await service.reportError({ source: 'main', message: 'streaming export probe' });

    // Sample RSS while the export runs: a whole-file readFile pushes the raw
    // log into memory, and even if the GC frees it quickly the peak sample
    // catches the allocation.
    const baselineRss = process.memoryUsage().rss;
    let peakRss = baselineRss;
    const sampler = setInterval(() => {
      peakRss = Math.max(peakRss, process.memoryUsage().rss);
    }, 5);
    try {
      await service.exportLogs();
    } finally {
      clearInterval(sampler);
      peakRss = Math.max(peakRss, process.memoryUsage().rss);
    }
    assert.ok(peakRss - baselineRss < MAX_EXPORT_RSS_GROWTH_BYTES,
      `export must stream the raw log instead of buffering it whole `
      + `(peak RSS grew by ${peakRss - baselineRss} bytes, limit ${MAX_EXPORT_RSS_GROWTH_BYTES} bytes)`);

    const downloads = await readdir(downloadsPath);
    const archives = downloads.filter((name) => name.endsWith('.zip'));
    assert.equal(archives.length, 1, 'export writes exactly one ZIP archive');
    assert.deepEqual(downloads.filter((name) => name.endsWith('.tmp')), [],
      'export leaves no temporary files behind');

    const archiveSize = (await stat(join(downloadsPath, archives[0]!))).size;
    // Store-method overhead is a few hundred bytes per entry: the raw log must
    // appear in full without duplication or padding.
    assert.ok(archiveSize > rawSize, 'the ZIP carries the raw log in full');
    assert.ok(archiveSize - rawSize < 16 * 1024,
      `archive overhead stays small (raw log streamed in, not duplicated): ${archiveSize - rawSize} bytes`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});