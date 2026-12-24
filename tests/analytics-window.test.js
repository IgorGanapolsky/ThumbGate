'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert');
const {
  resolveAnalyticsWindow,
  eventOccursInWindow,
  filterEntriesForWindow,
  formatLocalDate,
} = require('../scripts/analytics-window');

describe('analytics-window', () => {
  it('resolveAnalyticsWindow defaults to lifetime', () => {
    const w = resolveAnalyticsWindow({});
    assert.strictEqual(w.window, 'lifetime');
    assert.strictEqual(w.bounded, false);
    assert.strictEqual(w.__kind, 'analytics_window');
  });

  it('resolveAnalyticsWindow normalizes day to today', () => {
    const w = resolveAnalyticsWindow({ window: 'day', now: '2026-03-15T12:00:00Z', timeZone: 'UTC' });
    assert.strictEqual(w.window, 'today');
    assert.strictEqual(w.bounded, true);
    assert.strictEqual(w.startLocalDate, w.endLocalDate);
  });

  it('resolveAnalyticsWindow throws on invalid window', () => {
    assert.throws(() => resolveAnalyticsWindow({ window: 'invalid' }), /Invalid analytics window/);
  });

  it('eventOccursInWindow returns true for lifetime window', () => {
    assert.strictEqual(eventOccursInWindow('2020-01-01T00:00:00Z', { window: 'lifetime' }), true);
  });

  it('filterEntriesForWindow filters by date', () => {
    const entries = [
      { timestamp: '2026-03-15T10:00:00Z', data: 'a' },
      { timestamp: '2026-03-10T10:00:00Z', data: 'b' },
      { timestamp: '2026-01-01T10:00:00Z', data: 'c' },
    ];
    const filtered = filterEntriesForWindow(entries, {
      window: '7d',
      now: '2026-03-15T12:00:00Z',
      timeZone: 'UTC',
    });
    assert.strictEqual(filtered.length, 2);
  });

  it('makes one date formatter per time zone, however many rows it checks', (t) => {
    const RealFormat = Intl.DateTimeFormat;
    let made = 0;
    t.mock.method(Intl, 'DateTimeFormat', function DateTimeFormat(...args) { made += 1; return new RealFormat(...args); });
    const window = resolveAnalyticsWindow({ window: '30d', now: '2026-03-15T12:00:00Z', timeZone: 'Pacific/Chatham' });
    made = 0;
    const entries = Array.from({ length: 500 }, (_, i) => ({ timestamp: new Date(Date.parse(window.now) - i * 3_600_000).toISOString() }));
    assert.strictEqual(filterEntriesForWindow(entries, window).length, 500);
    assert.strictEqual(made, 0, 'resolving the window made the only one');
  });

  it('keeps the local dates of different time zones apart, also past the number of formatters it keeps', () => {
    const instant = new Date('2026-03-08T04:30:00Z');
    const zones = Intl.supportedValuesOf('timeZone').slice(0, 80);
    for (let round = 0; round < 2; round += 1) {
      assert.strictEqual(formatLocalDate(instant, 'America/New_York'), '2026-03-07');
      assert.strictEqual(formatLocalDate(instant, 'Asia/Tokyo'), '2026-03-08');
      for (const timeZone of zones) {
        const expected = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(instant);
        assert.strictEqual(formatLocalDate(instant, timeZone), expected, timeZone);
      }
    }
  });
});
