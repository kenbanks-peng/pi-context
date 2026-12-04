import { describe, expect, test } from 'bun:test';

import type { ProjectedSessionEntry, SessionEntry } from '@earendil-works/pi-coding-agent';

import extension from '../index.ts';
import { config } from '../src/config.ts';
import {
  applyDrafts,
  collectStats,
  compact,
  estimateAfterEdit,
  formatMeter,
  measure,
  METER_TYPE,
  meterDrafts,
} from '../src/meter.ts';
import { IMAGE_TOKENS } from '../src/mirror.ts';

function assistant(id: string, usage?: Record<string, unknown>): SessionEntry {
  return {
    id,
    parentId: null,
    timestamp: 't',
    type: 'message',
    message: { role: 'assistant', content: [{ type: 'text', text: 'x' }], usage },
  } as unknown as SessionEntry;
}

function usage(input: number, cacheRead: number, output: number, cost: number) {
  return { input, cacheRead, cacheWrite: 0, output, totalTokens: input + cacheRead + output, cost: { total: cost } };
}

function projected(id: string, message: Record<string, unknown>): ProjectedSessionEntry {
  const sourceEntry = { id, parentId: null, timestamp: 't', type: 'message', message } as unknown as SessionEntry;
  return { sourceEntry, messages: [message as never] };
}

function meterEntry(id: string, omitted = false): ProjectedSessionEntry {
  const sourceEntry = {
    id,
    parentId: null,
    timestamp: 't',
    type: 'custom_message',
    customType: METER_TYPE,
    content: 'm',
    display: false,
  } as SessionEntry;
  return { sourceEntry, messages: omitted ? [] : [{ role: 'custom', customType: METER_TYPE, content: 'm' } as never] };
}

describe('meter', () => {
  test('formats the status line', () => {
    const line = formatMeter({
      turn: 12,
      tokens: 41200,
      estimated: false,
      window: 200000,
      input: 380000,
      cached: 310000,
      output: 22000,
      cost: 0.83,
      minutes: 6.1,
    });
    expect(line).toBe('[pi-context] turn 12 | context 41,200 / 200,000 | in 380k (cached 310k) out 22k | $0.83 | 6.1 min');
  });

  test('marks estimates and unknowns', () => {
    const base = { turn: 1, input: 0, cached: 0, output: 0, cost: 0, minutes: 0 };
    expect(formatMeter({ ...base, tokens: 1000, estimated: true, window: 2000 })).toContain('context ~1,000 / 2,000');
    expect(formatMeter({ ...base, tokens: null, estimated: false, window: null })).toContain('context ? / ?');
  });

  test('compact units', () => {
    expect(compact(999)).toBe('999');
    expect(compact(22_000)).toBe('22k');
    expect(compact(1_250_000)).toBe('1.3M');
  });

  test('collects turns, usage and cost from the branch', () => {
    const branch = [
      assistant('a1', usage(100, 1000, 50, 0.25)),
      { id: 'u', parentId: null, timestamp: 't', type: 'message', message: { role: 'user', content: 'hi' } } as unknown as SessionEntry,
      assistant('a2', usage(200, 3000, 70, 0.5)),
      assistant('a3'),
    ];
    const stats = collectStats(branch, { tokens: 5000, window: 10000 }, 0, 6 * 60_000);
    expect(stats).toEqual({
      turn: 3,
      tokens: 5000,
      estimated: false,
      window: 10000,
      input: 4300,
      cached: 4000,
      output: 120,
      cost: 0.75,
      minutes: 6,
    });
    expect(collectStats([], { tokens: null, window: null }, Number.NaN).minutes).toBe(0);
  });

  test('post-edit estimate scales by JSON size and counts images separately', () => {
    const big = [{ role: 'user', content: 'x'.repeat(1000) }];
    const half = big.map((m) => ({ ...m, content: 'x'.repeat(500) }));
    const before = measure(big).chars;
    const after = measure(half).chars;
    expect(estimateAfterEdit(1000, big, half)).toBe(Math.round((1000 * after) / before));

    const image = { type: 'image', data: 'A'.repeat(10_000), mimeType: 'image/png' };
    const withImage = [{ role: 'user', content: [{ type: 'text', text: 'hi' }, image] }];
    const withoutImage = [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }];
    expect(measure(withImage)).toEqual({ chars: measure(withoutImage).chars, images: 1 });
    expect(estimateAfterEdit(IMAGE_TOKENS + 100, withImage, withoutImage)).toBe(100);
    expect(estimateAfterEdit(100, withoutImage, withImage)).toBe(100 + IMAGE_TOKENS);
  });

  test('applyDrafts omits, replaces and appends notes', () => {
    const entries = [projected('u1', { role: 'user', content: 'long' }), projected('a1', { role: 'assistant', content: [] })];
    const messages = applyDrafts(entries, [
      { type: 'context_edit', targetId: 'u1', replacement: { content: 'short' } },
      { type: 'context_edit', targetId: 'a1', replacement: null },
      { type: 'custom_message', customType: 'n', content: 'note', display: false },
    ]);
    expect(messages).toEqual([
      { role: 'user', content: 'short' },
      { role: 'custom', customType: 'n', content: 'note' },
    ]);
  });

  test('meter drafts per mode', () => {
    const stats = collectStats([], { tokens: 1, window: 2 }, 0, 0);
    const context = [meterEntry('m1'), meterEntry('m0', true), projected('u1', { role: 'user', content: 'x' })];

    expect(meterDrafts('off', stats, context)).toEqual([]);

    const persist = meterDrafts('persist', stats, context);
    expect(persist).toEqual([{ type: 'custom_message', customType: METER_TYPE, content: formatMeter(stats), display: false }]);

    const latest = meterDrafts('latest', stats, context);
    expect(latest[0]).toEqual({ type: 'context_edit', targetId: 'm1', replacement: null });
    expect(latest.slice(1)).toEqual(persist);
  });
});

describe('compaction cancel', () => {
  type Handler = (event: unknown, ctx: unknown) => unknown;
  const handlers = new Map<string, Handler>();
  extension({ on: (name: string, handler: Handler) => handlers.set(name, handler) } as never);
  const compactHandler = handlers.get('session_before_compact');

  test.if(config.enabled)('cancels threshold compaction only when compaction is off', () => {
    expect(compactHandler).toBeDefined();
    const off = config.compaction === 'off';
    expect(compactHandler?.({ type: 'session_before_compact', reason: 'threshold' }, {})).toEqual(off ? { cancel: true } : undefined);
    expect(compactHandler?.({ type: 'session_before_compact', reason: 'overflow' }, {})).toBeUndefined();
    expect(compactHandler?.({ type: 'session_before_compact', reason: 'manual' }, {})).toBeUndefined();
  });
});
