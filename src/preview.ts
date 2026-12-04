/*
 * Between-turn edits (PLAN.md §6). Extensions cannot append context_edit entries outside a
 * boundary, so an edit made while idle (e.g. via /context) is applied in memory through the
 * `context` hook until the next turn_end persists it as drafts.
 */

import type { ProjectedSessionEntry, SessionBoundaryDraft } from '@earendil-works/pi-coding-agent';

import { NOTE_TYPE } from './diff.js';
import { applyDrafts } from './meter.js';

type Message = { role: string; timestamp?: unknown } & Record<string, unknown>;

/** True when `messages` starts with the projection's messages (same role and timestamp, in order). */
function startsWith(messages: readonly Message[], prefix: readonly Message[]): boolean {
  if (prefix.length > messages.length) return false;
  return prefix.every((m, i) => messages[i]?.role === m.role && messages[i]?.timestamp === m.timestamp);
}

/**
 * Apply adoption drafts to the request messages. The projection's messages must be a prefix of
 * `messages`; anything after (the current turn) is kept untouched and notes go before it.
 * Returns undefined when nothing applies or the prefix does not match.
 */
export function previewMessages<T>(
  messages: readonly T[],
  entries: readonly ProjectedSessionEntry[],
  drafts: readonly SessionBoundaryDraft[],
  now = Date.now(),
): T[] | undefined {
  const edits = drafts.filter((d) => d.type === 'context_edit');
  const notes = drafts.filter((d) => d.type === 'custom_message' && d.customType === NOTE_TYPE);
  if (edits.length === 0 && notes.length === 0) return undefined;
  const prefix = entries.flatMap((e) => e.messages) as unknown as Message[];
  if (!startsWith(messages as unknown as Message[], prefix)) return undefined;
  const head = applyDrafts(entries, edits);
  const added = notes.map((d) => ({
    role: 'custom',
    customType: NOTE_TYPE,
    content: (d as { content: unknown }).content,
    display: false,
    timestamp: now,
  }));
  return [...head, ...added, ...messages.slice(prefix.length)] as T[];
}
