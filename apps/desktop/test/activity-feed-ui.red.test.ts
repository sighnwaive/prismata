import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { renderShellPage } from '../electron/shell-page.js';

const page = renderShellPage('offline', 'Prismata');

function assertPageMatches(pattern: RegExp, description: string): void {
  assert.ok(pattern.test(page), `shell page should include ${description}`);
}

test('desktop shell renders Activity Feed entries and human-readable relative timestamps', () => {
  assertPageMatches(/id="activity-feed-tab"[^>]*role="tab"/,
    'Activity Feed is presented as an accessible desktop activity tab');
  assertPageMatches(/id="activity-feed-panel"[^>]*role="tabpanel"/,
    'Activity Feed has its own panel');
  assertPageMatches(/id="activity-feed-list"[^>]*role="list"/,
    'feed entries render in a dedicated accessible list');
  assertPageMatches(/prismataDesktop\.activityFeed/,
    'the renderer reads the dedicated preload API');
  assertPageMatches(/activityFeed\.list\s*\(\)/,
    'the renderer restores persisted feed entries on startup');
  assertPageMatches(/activityFeed\.onListChanged\s*\(/,
    'the renderer displays newly received live feed entries');
  assertPageMatches(/pagehide[\s\S]{0,220}unsubscribeActivityFeed\s*\(/,
    'the renderer removes its feed subscription when the page is hidden');
  assertPageMatches(/function formatActivityFeedAgo\s*\(/,
    'feed timestamps use a dedicated relative-ago formatter');
  assertPageMatches(/function renderActivityFeed\s*\(/,
    'feed snapshots have a dedicated renderer');

  const renderStart = page.indexOf('function renderActivityFeed(');
  const renderEnd = page.indexOf('\n', renderStart);
  const renderer = page.slice(renderStart, renderEnd);
  assert.match(renderer, /username/,
    'rendered entries include the followed/subscribed username');
  assert.match(renderer, /followed/,
    'follow events render with the followed verb');
  assert.match(renderer, /subscribed/,
    'subscription events render with the subscribed verb');
  assert.match(renderer, /formatActivityFeedAgo/,
    'rendered entries show the relative time since the event');
  assert.match(renderer, /has/,
    'entry text reads as “Username has followed/subscribed”');

  const formatterStart = page.indexOf('function formatActivityFeedAgo(');
  const formatterEnd = page.indexOf('function renderActivityFeed(', formatterStart);
  const formatter = page.slice(formatterStart, formatterEnd).trim();
  const now = Date.parse('2026-11-30T12:00:00.000Z');
  class FixedDate extends Date {
    constructor(value?: string | number | Date) {
      super(value === undefined ? now : value instanceof Date ? value.getTime() : value);
    }
    static now() { return now; }
  }
  const formatActivityFeedAgo = vmFormatter(formatter, FixedDate);
  assert.equal(formatActivityFeedAgo('2026-11-28T12:00:00.000Z'), '2 days ago');
  assert.equal(formatActivityFeedAgo('2026-11-30T11:45:00.000Z'), '15 minutes ago');
});

function vmFormatter(
  source: string,
  DateImpl: { new(value?: string | number): Date; now(): number },
): (value: string) => string {
  // The shell is inline HTML, so evaluate just its formatter against a fixed clock.
  return vm.runInNewContext(`(${source})`, { Date: DateImpl }) as (value: string) => string;
}
