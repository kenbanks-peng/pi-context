/*
 * Revert adopted edits the provider rejects (FreeHand's transcript_revert). See PLAN.md §3.3 step 4.
 */

import type { ProjectedSessionEntry, SessionBoundaryDraft } from '@earendil-works/pi-coding-agent';

import { NOTE_TYPE, NOTICE_TYPE } from './diff.js';

type Replacement = Extract<SessionBoundaryDraft, { type: 'context_edit' }>['replacement'];

/** HTTP statuses that mean the provider rejected the request itself (FreeHand: 400/422). */
export const REJECT_STATUSES: readonly number[] = [400, 422];

/** Adopted edits not yet accepted by the provider. */
export interface Pending {
  /** Target id → visible state before the first pending adoption. */
  restore: Map<string, Replacement>;
  /** Entry ids in context before the first pending adoption; newer notes get omitted on revert. */
  known: Set<string>;
}

/** Visible state of a projected entry: null when omitted, else its current content. */
function visible(entry: ProjectedSessionEntry): Replacement {
  const message = entry.messages[0] as { content?: unknown } | undefined;
  if (entry.messages.length === 0 || message?.content === undefined) return null;
  return { content: message.content as never };
}

/**
 * Record adopted drafts as pending. `context` is the projection before the drafts apply.
 * Merges with an existing pending set; the earliest restore state per target wins.
 */
export function trackPending(
  pending: Pending | undefined,
  drafts: readonly SessionBoundaryDraft[],
  context: readonly ProjectedSessionEntry[],
): Pending {
  const next: Pending = pending ?? { restore: new Map(), known: new Set(context.map((e) => e.sourceEntry.id)) };
  const byId = new Map(context.map((e) => [e.sourceEntry.id, e]));
  for (const draft of drafts) {
    if (draft.type !== 'context_edit' || next.restore.has(draft.targetId)) continue;
    const entry = byId.get(draft.targetId);
    if (entry) next.restore.set(draft.targetId, visible(entry));
  }
  return next;
}

function revertNotice(status: number): SessionBoundaryDraft {
  return {
    type: 'custom_message',
    customType: NOTICE_TYPE,
    content:
      `[pi-context] Edit reverted: the provider rejected the request (HTTP ${status}) after your last context.yaml edit. ` +
      'The previous context was restored and context.yaml was rewritten.',
    display: false,
  };
}

/** Drafts restoring the pre-edit context: restoring edits (latest edit wins), note omissions and a notice. */
export function revertDrafts(pending: Pending, context: readonly ProjectedSessionEntry[], status: number): SessionBoundaryDraft[] {
  const drafts: SessionBoundaryDraft[] = [];
  for (const entry of context) {
    const id = entry.sourceEntry.id;
    if (pending.restore.has(id)) {
      drafts.push({ type: 'context_edit', targetId: id, replacement: pending.restore.get(id) ?? null });
      continue;
    }
    const source = entry.sourceEntry;
    const added = source.type === 'custom_message' && (source.customType === NOTE_TYPE || source.customType === NOTICE_TYPE);
    if (added && !pending.known.has(id) && entry.messages.length > 0) {
      drafts.push({ type: 'context_edit', targetId: id, replacement: null });
    }
  }
  drafts.push(revertNotice(status));
  return drafts;
}
