/*
 * Diff an edited mirror against the last written one and turn it into boundary drafts.
 * See PLAN.md §3.2 (diff + integrity) and §6 (thinking blocks).
 */

import { readFileSync } from 'fs';

import type { ProjectedSessionEntry, SessionBoundaryDraft } from '@earendil-works/pi-coding-agent';

import {
  type ImageData,
  type MirrorBlock,
  type MirrorContent,
  type MirrorFile,
  type MirrorItem,
  type MirrorRole,
  type MirrorState,
  parseMirror,
  resolveImages,
  sha256,
  stubContent,
} from './mirror.js';

/** customType of notes the model appends (id-less items). */
export const NOTE_TYPE = 'pi-context-note';
/** customType of harness notices (repairs, rejections). */
export const NOTICE_TYPE = 'pi-context-harness';
/** customType of the adoption journal entry (not sent to the model). */
export const JOURNAL_TYPE = 'pi-context-adopt';

export interface DiffSummary {
  omitted: number;
  replaced: number;
  restored: number;
  notes: number;
}

export interface DiffResult {
  /** context_edit drafts in context order, then note custom_message drafts. */
  drafts: SessionBoundaryDraft[];
  /** Harness notices about automatic repairs. */
  notices: string[];
  /** Set when the edit is rejected; drafts is then empty. */
  error?: string;
  summary: DiffSummary;
}

type Block = Record<string, unknown> & { type: string };

interface Node {
  id: string;
  index: number;
  role: MirrorRole;
  toolCallId?: string;
  /** Raw content currently visible, or undefined when the entry is omitted. */
  original: unknown;
  /** Raw content of the source entry, ignoring edits. */
  source: unknown;
  /** Content after the edit, or null when omitted. */
  next: unknown;
  restored: boolean;
}

class Rejection extends Error {}

function reject(message: string): never {
  throw new Rejection(message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  if (isRecord(a) && isRecord(b)) {
    const keys = Object.keys(a).filter((k) => a[k] !== undefined);
    const other = Object.keys(b).filter((k) => b[k] !== undefined);
    return keys.length === other.length && keys.every((k) => deepEqual(a[k], b[k]));
  }
  return false;
}

/** Role and raw content of an editable source entry, or undefined. */
function sourceOf(projected: ProjectedSessionEntry): { role: MirrorRole; content: unknown; toolCallId?: string } | undefined {
  const entry = projected.sourceEntry;
  if (entry.type === 'custom_message') return { role: 'custom_message', content: entry.content };
  if (entry.type !== 'message') return undefined;
  const message = entry.message;
  if (message.role === 'user' || message.role === 'assistant') return { role: message.role, content: message.content };
  if (message.role === 'toolResult')
    return {
      role: 'toolResult',
      content: message.content,
      toolCallId: message.toolCallId,
    };
  return undefined;
}

function buildNodes(context: readonly ProjectedSessionEntry[]): Map<string, Node> {
  const nodes = new Map<string, Node>();
  context.forEach((projected, index) => {
    const source = sourceOf(projected);
    if (!source || projected.messages.length > 1) return;
    const original = (projected.messages[0] as { content?: unknown } | undefined)?.content;
    nodes.set(projected.sourceEntry.id, {
      id: projected.sourceEntry.id,
      index,
      role: source.role,
      toolCallId: source.toolCallId,
      original,
      source: source.content,
      next: original === undefined ? null : original,
      restored: false,
    });
  });
  return nodes;
}

const isThinking = (block: Block): boolean => block.type === 'thinking' || block.type === 'redacted_thinking';

function toolCallIds(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  return content.filter((b: Block) => b.type === 'toolCall' && typeof b.id === 'string').map((b: Block) => b.id as string);
}

function checkBlocks(content: MirrorBlock[], allowed: readonly string[], where: string): void {
  content.forEach((block, i) => {
    if (!allowed.includes(block.type)) reject(`${where}: content[${i}] type "${block.type}" is not allowed (use ${allowed.join(', ')})`);
    if (block.type === 'text' && typeof block.text !== 'string') reject(`${where}: content[${i}] text block needs a string "text"`);
    if (block.type === 'toolCall' && (typeof block.id !== 'string' || typeof block.name !== 'string' || !isRecord(block.arguments))) {
      reject(`${where}: content[${i}] toolCall needs "id", "name" and object "arguments"`);
    }
  });
}

function resolve(content: MirrorContent, images: Map<string, ImageData>, where: string): unknown {
  try {
    return resolveImages(content, images);
  } catch (error) {
    reject(`${where}: ${(error as Error).message.replace(/^context\.yaml: /, '')}`);
  }
}

/**
 * Keep thinking blocks verbatim (signatures break otherwise). Edited thinking blocks are
 * swapped back for the originals in place; if their count changed, all originals are prepended.
 */
function preserveThinking(edited: Block[], original: Block[]): Block[] {
  const thinking = original.filter(isThinking);
  const editedThinking = edited.filter(isThinking).length;
  if (editedThinking === thinking.length) {
    let k = 0;
    return edited.map((block) => (isThinking(block) ? (thinking[k++] as Block) : block));
  }
  return [...thinking, ...edited.filter((block) => !isThinking(block))];
}

/** Validate one edited item's content for its role and return the raw replacement. */
function replacementFor(node: Node, item: MirrorItem, images: Map<string, ImageData>, where: string): unknown {
  const { content } = item;
  if (node.role === 'assistant') {
    if (!Array.isArray(content) || content.length === 0) reject(`${where}: assistant content must stay a non-empty array of blocks`);
    checkBlocks(content, ['text', 'thinking', 'redacted_thinking', 'toolCall'], where);
    if (!content.some((block) => !isThinking(block)))
      reject(`${where}: assistant content cannot be only thinking blocks (remove the item instead)`);
    const known = new Set(toolCallIds(node.source));
    for (const id of toolCallIds(content)) if (!known.has(id)) reject(`${where}: unknown tool call id ${id}`);
    const base = Array.isArray(node.original) ? node.original : Array.isArray(node.source) ? node.source : [];
    return preserveThinking(content, base as Block[]);
  }
  if (typeof content === 'string') {
    if (node.role === 'custom_message' && content.length === 0) reject(`${where}: content is empty`);
    return content;
  }
  checkBlocks(content, ['text', 'image'], where);
  return resolve(content, images, where);
}

function describe(node: Node): string {
  return `${node.role} ${node.id}`;
}

/** Repair tool pairs broken by the edit. Pre-existing orphans are left alone. */
function repairPairs(nodes: Map<string, Node>, notices: string[]): void {
  const visible = (node: Node, key: 'original' | 'next'): boolean =>
    key === 'original' ? node.original !== undefined : node.next !== null;
  const pairs = (key: 'original' | 'next') => {
    const calls = new Set<string>();
    const results = new Set<string>();
    for (const node of nodes.values()) {
      if (!visible(node, key)) continue;
      if (node.role === 'assistant') for (const id of toolCallIds(node[key])) calls.add(id);
      if (node.role === 'toolResult' && node.toolCallId) results.add(node.toolCallId);
    }
    return { calls, results };
  };
  const baseline = pairs('original');
  const orphanCalls = new Set([...baseline.calls].filter((id) => !baseline.results.has(id)));
  const orphanResults = new Set([...baseline.results].filter((id) => !baseline.calls.has(id)));

  for (let changed = true; changed; ) {
    changed = false;
    const { calls, results } = pairs('next');
    for (const node of nodes.values()) {
      if (node.next === null) continue;
      if (node.role === 'toolResult' && node.toolCallId && !calls.has(node.toolCallId) && !orphanResults.has(node.toolCallId)) {
        node.next = null;
        notices.push(`Removed ${describe(node)} because its tool call ${node.toolCallId} is not in context.`);
        changed = true;
      } else if (node.role === 'assistant') {
        const missing = toolCallIds(node.next).filter((id) => !results.has(id) && !orphanCalls.has(id));
        if (missing.length === 0) continue;
        const drop = new Set(missing);
        const kept = (node.next as Block[]).filter((b) => !(b.type === 'toolCall' && drop.has(b.id as string)));
        if (kept.some((b) => !isThinking(b))) {
          node.next = kept;
          notices.push(`Removed tool call ${missing.join(', ')} from ${describe(node)} because its result is not in context.`);
        } else {
          node.next = null;
          notices.push(`Removed ${describe(node)} because its tool call ${missing.join(', ')} lost its result and nothing else was left.`);
        }
        changed = true;
      }
    }
  }
}

/**
 * Diff the edited file against the items last written.
 * `context` is the current projection (including the turn written since, which stays untouched).
 */
export function diffMirror(
  previous: readonly MirrorItem[],
  edited: MirrorFile,
  context: readonly ProjectedSessionEntry[],
  images: Map<string, ImageData>,
): DiffResult {
  const summary: DiffSummary = {
    omitted: 0,
    replaced: 0,
    restored: 0,
    notes: 0,
  };
  const notices: string[] = [];
  try {
    const nodes = buildNodes(context);
    const prevById = new Map<string, MirrorItem>();
    for (const item of previous) if (item.id) prevById.set(item.id, item);

    const seen = new Set<string>();
    const notes: MirrorItem[] = [];
    let lastIndex = -1;
    let lastId = '';

    edited.items.forEach((item, i) => {
      const where = item.id ? `items[${i}] (${item.id})` : `items[${i}]`;
      if (!item.id) {
        notes.push(item);
        return;
      }
      if (notes.length > 0) reject(`${where}: new items without an id must come after all existing items`);
      if (seen.has(item.id)) reject(`${where}: duplicate id`);
      seen.add(item.id);
      const node = nodes.get(item.id);
      if (!node) reject(`${where}: unknown id`);
      const prev = prevById.get(item.id);
      if (!prev && node.original !== undefined) reject(`${where}: id is not in the mirror (current turn items cannot be edited yet)`);
      if (item.role !== node.role) reject(`${where}: role changed from ${node.role} to ${item.role}`);
      if (item.toolCallId !== undefined && item.toolCallId !== node.toolCallId) reject(`${where}: toolCallId changed`);
      if (node.index <= lastIndex) reject(`${where}: items cannot be reordered (it must come before ${lastId})`);
      lastIndex = node.index;
      lastId = item.id;

      if (!prev) {
        // Restore a previously omitted entry; stubs resolve against its original images too.
        const localImages = new Map(images);
        const stubbed = stubContent(node.source, localImages);
        node.next = deepEqual(item.content, stubbed) ? node.source : replacementFor(node, item, localImages, where);
        node.restored = true;
        return;
      }
      if (deepEqual(item.content, prev.content)) return;
      node.next = replacementFor(node, item, images, where);
    });

    for (const item of previous) {
      if (item.id && !seen.has(item.id)) {
        const node = nodes.get(item.id);
        if (node) node.next = null;
      }
    }

    const noteDrafts: SessionBoundaryDraft[] = notes.map((item, n) => {
      const where = `items[${edited.items.length - notes.length + n}] (new)`;
      const { content } = item;
      if (typeof content === 'string') {
        if (!content.trim()) reject(`${where}: content is empty`);
        return {
          type: 'custom_message',
          customType: NOTE_TYPE,
          content,
          display: false,
        };
      }
      if (content.length === 0) reject(`${where}: content is empty`);
      checkBlocks(content, ['text', 'image'], where);
      const resolved = resolve(content, images, where) as Extract<SessionBoundaryDraft, { type: 'custom_message' }>['content'];
      return {
        type: 'custom_message',
        customType: NOTE_TYPE,
        content: resolved,
        display: false,
      };
    });

    repairPairs(nodes, notices);

    const drafts: SessionBoundaryDraft[] = [];
    for (const node of [...nodes.values()].sort((a, b) => a.index - b.index)) {
      if (node.next === null) {
        if (node.original === undefined) continue;
        drafts.push({
          type: 'context_edit',
          targetId: node.id,
          replacement: null,
        });
        summary.omitted += 1;
      } else if (node.original === undefined || !deepEqual(node.next, node.original)) {
        drafts.push({
          type: 'context_edit',
          targetId: node.id,
          replacement: { content: node.next as never },
        });
        if (node.original === undefined) summary.restored += 1;
        else summary.replaced += 1;
      }
    }
    drafts.push(...noteDrafts);
    summary.notes = noteDrafts.length;
    return { drafts, notices, summary };
  } catch (error) {
    if (!(error instanceof Rejection)) throw error;
    return { drafts: [], notices: [], error: error.message, summary };
  }
}

export interface Adoption {
  /** Drafts to append at the boundary (edits, notes, notice, journal). Empty when unchanged. */
  drafts: SessionBoundaryDraft[];
  /** True when the file changed (whether adopted or rejected). */
  changed: boolean;
  /** True when edits were adopted. */
  adopted: boolean;
  /** sha of the file as read, when it could be read. */
  sha?: string;
}

function notice(text: string): SessionBoundaryDraft {
  return {
    type: 'custom_message',
    customType: NOTICE_TYPE,
    content: `[pi-context] ${text}`,
    display: false,
  };
}

/** Adopt edits to the mirror file, if its sha changed since `state` was written. */
export function adoptMirror(state: MirrorState, context: readonly ProjectedSessionEntry[]): Adoption {
  let text: string;
  try {
    text = readFileSync(state.path, 'utf8');
  } catch (error) {
    return {
      drafts: [notice(`context.yaml could not be read (${(error as Error).message}); it was rewritten.`)],
      changed: true,
      adopted: false,
    };
  }
  const sha = sha256(text);
  if (sha === state.sha) return { drafts: [], changed: false, adopted: false, sha };

  let file: MirrorFile;
  try {
    file = parseMirror(text);
  } catch (error) {
    return {
      drafts: [notice(`Edit rejected: ${(error as Error).message}. context.yaml was rewritten.`)],
      changed: true,
      adopted: false,
      sha,
    };
  }
  const result = diffMirror(state.items, file, context, state.images);
  if (result.error) {
    return {
      drafts: [notice(`Edit rejected: context.yaml: ${result.error}. context.yaml was rewritten.`)],
      changed: true,
      adopted: false,
      sha,
    };
  }
  if (result.drafts.length === 0) return { drafts: [], changed: true, adopted: false, sha };

  const drafts = [...result.drafts];
  if (result.notices.length > 0) drafts.push(notice(result.notices.join('\n')));
  drafts.push({
    type: 'custom',
    customType: JOURNAL_TYPE,
    data: result.summary,
  });
  return { drafts, changed: true, adopted: true, sha };
}
