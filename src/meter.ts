/*
 * Meter: per-turn status line and post-edit token estimate. See PLAN.md §3.4.
 */

import type { ProjectedSessionEntry, SessionBoundaryDraft, SessionEntry } from '@earendil-works/pi-coding-agent';

import type { MeterMode } from './config.js';
import { IMAGE_TOKENS } from './mirror.js';

/** customType of meter messages. */
export const METER_TYPE = 'pi-context-meter';

export interface MeterStats {
  turn: number;
  /** Context tokens, or null when unknown. */
  tokens: number | null;
  /** True when `tokens` is a post-edit estimate rather than a usage report. */
  estimated: boolean;
  window: number | null;
  /** Total input tokens sent (uncached + cache read + cache write). */
  input: number;
  cached: number;
  output: number;
  cost: number;
  minutes: number;
}

export interface ContextFigure {
  tokens: number | null;
  window: number | null;
  estimated?: boolean;
}

/** Aggregate turn count, token usage and cost from assistant messages on the branch. */
export function collectStats(
  branch: readonly SessionEntry[],
  context: ContextFigure,
  startedAt: number,
  now = Date.now(),
): MeterStats {
  const stats: MeterStats = {
    turn: 0,
    tokens: context.tokens,
    estimated: context.estimated ?? false,
    window: context.window,
    input: 0,
    cached: 0,
    output: 0,
    cost: 0,
    minutes: Number.isFinite(startedAt) ? Math.max(0, (now - startedAt) / 60_000) : 0,
  };
  for (const entry of branch) {
    if (entry.type !== 'message' || entry.message.role !== 'assistant') continue;
    stats.turn += 1;
    const usage = entry.message.usage;
    if (!usage) continue;
    stats.input += usage.input + usage.cacheRead + usage.cacheWrite;
    stats.cached += usage.cacheRead;
    stats.output += usage.output;
    stats.cost += usage.cost?.total ?? 0;
  }
  return stats;
}

/** 380000 → "380k", 1250000 → "1.3M". */
export function compact(n: number): string {
  if (n < 1000) return String(Math.round(n));
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

const exact = (n: number): string => Math.round(n).toLocaleString('en-US');

/** `[pi-context] turn 12 | context 41,200 / 200,000 | in 380k (cached 310k) out 22k | $0.83 | 6.1 min` */
export function formatMeter(stats: MeterStats): string {
  const tokens = stats.tokens === null ? '?' : `${stats.estimated ? '~' : ''}${exact(stats.tokens)}`;
  const window = stats.window === null ? '?' : exact(stats.window);
  return [
    `[pi-context] turn ${stats.turn}`,
    `context ${tokens} / ${window}`,
    `in ${compact(stats.input)} (cached ${compact(stats.cached)}) out ${compact(stats.output)}`,
    `$${stats.cost.toFixed(2)}`,
    `${stats.minutes.toFixed(1)} min`,
  ].join(' | ');
}

/** JSON size of `value` with image data left out, plus the number of images. */
export function measure(value: unknown): { chars: number; images: number } {
  let images = 0;
  const isImage = (v: unknown): boolean => typeof v === 'object' && v !== null && (v as { type?: unknown }).type === 'image';
  const text = JSON.stringify(value, (_key, v: unknown) => {
    if (Array.isArray(v)) {
      const kept = v.filter((item) => !isImage(item));
      images += v.length - kept.length;
      return kept;
    }
    if (isImage(v)) {
      images += 1;
      return undefined;
    }
    return v;
  });
  return { chars: text?.length ?? 0, images };
}

/**
 * FreeHand's estimate_tokens: scale the last real token count by the change in JSON size,
 * counting images separately.
 */
export function estimateAfterEdit(tokens: number, before: unknown, after: unknown): number {
  const old = measure(before);
  const next = measure(after);
  const text = Math.max(0, tokens - old.images * IMAGE_TOKENS);
  const scaled = old.chars > 0 ? (text * next.chars) / old.chars : next.chars / 4;
  return Math.max(0, Math.round(scaled + next.images * IMAGE_TOKENS));
}

/** Context messages of a projection. */
export function contextMessages(entries: readonly ProjectedSessionEntry[]): unknown[] {
  return entries.flatMap((entry) => entry.messages);
}

/** Messages after applying boundary drafts to a projection (latest edit per target wins). */
export function applyDrafts(entries: readonly ProjectedSessionEntry[], drafts: readonly SessionBoundaryDraft[]): unknown[] {
  const edits = new Map<string, { content: unknown } | null>();
  for (const draft of drafts) if (draft.type === 'context_edit') edits.set(draft.targetId, draft.replacement);
  const messages: unknown[] = [];
  for (const entry of entries) {
    const id = entry.sourceEntry.id;
    if (!edits.has(id)) {
      messages.push(...entry.messages);
      continue;
    }
    const replacement = edits.get(id);
    const source = entry.sourceEntry as { message?: Record<string, unknown>; content?: unknown };
    if (replacement === null || replacement === undefined) continue;
    const base = entry.messages[0] ?? source.message ?? { role: 'custom', content: source.content };
    messages.push({ ...(base as object), content: replacement.content });
  }
  for (const draft of drafts) {
    if (draft.type === 'custom_message') messages.push({ role: 'custom', customType: draft.customType, content: draft.content });
  }
  return messages;
}

/** Visible meter entries in the projection. */
function meterIds(entries: readonly ProjectedSessionEntry[]): string[] {
  return entries
    .filter(
      (entry) =>
        entry.sourceEntry.type === 'custom_message' && entry.sourceEntry.customType === METER_TYPE && entry.messages.length > 0,
    )
    .map((entry) => entry.sourceEntry.id);
}

/**
 * Drafts for this turn's meter. `latest` also omits earlier meters still in context.
 * `off` emits nothing.
 */
export function meterDrafts(mode: MeterMode, stats: MeterStats, context: readonly ProjectedSessionEntry[]): SessionBoundaryDraft[] {
  if (mode === 'off') return [];
  const drafts: SessionBoundaryDraft[] = [];
  if (mode === 'latest') {
    for (const targetId of meterIds(context)) drafts.push({ type: 'context_edit', targetId, replacement: null });
  }
  drafts.push({ type: 'custom_message', customType: METER_TYPE, content: formatMeter(stats), display: false });
  return drafts;
}
