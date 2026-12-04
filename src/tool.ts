/*
 * Optional structured `context` tool (`tool = true`). See PLAN.md §3.7.
 * Edits go to the mirror file after passing the same validator as hand edits;
 * the usual adoption then turns them into drafts.
 */

import { readFileSync, renameSync, writeFileSync } from 'fs';

import type { ExtensionAPI, ExtensionContext, ProjectedSessionEntry, SessionBoundaryDraft, ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';

import { diffMirror } from './diff.js';
import { compact } from './meter.js';
import { type MirrorFile, type MirrorItem, type MirrorState, parseMirror, serializeMirror } from './mirror.js';
import { preview } from './stats.js';

export const TOOL_NAME = 'context';

/** Current mirror state, or undefined when pi-context is off. */
export type MirrorSource = (ctx: ExtensionContext) => MirrorState | undefined;

export const toolParameters = Type.Object({
  action: Type.Union([Type.Literal('list'), Type.Literal('omit'), Type.Literal('replace'), Type.Literal('note')], {
    description: 'list: show items; omit: remove items by id; replace: rewrite one item; note: append a note',
  }),
  ids: Type.Optional(Type.Array(Type.String(), { description: 'omit: item ids to remove' })),
  id: Type.Optional(Type.String({ description: 'replace: item id' })),
  text: Type.Optional(Type.String({ description: 'replace: new text; note: note text' })),
});

export interface ToolParams {
  action: 'list' | 'omit' | 'replace' | 'note';
  ids?: string[];
  id?: string;
  text?: string;
}

function tokensOf(item: MirrorItem): string {
  return typeof item.tokens === 'number' ? compact(item.tokens) : '?';
}

/** One line per item: id, role, tokens, first line. */
export function listItems(file: MirrorFile): string {
  if (file.items.length === 0) return 'context is empty';
  return file.items
    .map((item) => `${item.id ?? '(new)'}  ${item.role}  ${tokensOf(item)}  ${preview(item, 80)}`)
    .join('\n');
}

/** New content for `item` with `text`: assistant keeps its tool calls (thinking is preserved by the validator). */
function replaced(item: MirrorItem, text: string): MirrorItem {
  if (item.role !== 'assistant') return { ...item, content: text };
  const blocks = Array.isArray(item.content) ? item.content : [];
  const calls = blocks.filter((b) => b.type === 'toolCall');
  const kept = blocks.filter((b) => b.type === 'thinking' || b.type === 'redacted_thinking');
  return { ...item, content: [...kept, ...(text ? [{ type: 'text', text }] : []), ...calls] };
}

function need<T>(value: T | undefined, message: string): T {
  if (value === undefined || value === '' || (Array.isArray(value) && value.length === 0)) throw new Error(message);
  return value;
}

/** Apply one edit action to the file; throws on bad arguments. */
export function applyAction(file: MirrorFile, params: ToolParams): MirrorFile {
  switch (params.action) {
    case 'omit': {
      const ids = new Set(need(params.ids, 'omit needs "ids"'));
      for (const id of ids) if (!file.items.some((item) => item.id === id)) throw new Error(`unknown id ${id}`);
      return { ...file, items: file.items.filter((item) => !item.id || !ids.has(item.id)) };
    }
    case 'replace': {
      const id = need(params.id, 'replace needs "id"');
      const text = params.text ?? '';
      if (!file.items.some((item) => item.id === id)) throw new Error(`unknown id ${id}`);
      return { ...file, items: file.items.map((item) => (item.id === id ? replaced(item, text) : item)) };
    }
    case 'note': {
      const text = need(params.text?.trim() ? params.text : undefined, 'note needs "text"');
      return { ...file, items: [...file.items, { role: 'custom_message', content: text }] };
    }
    default:
      throw new Error(`unknown action ${String(params.action)}`);
  }
}

function writeAtomic(path: string, text: string): void {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}

/** Run the tool against the mirror file. Returns the text for the model; throws on failure. */
export function runContextTool(
  state: MirrorState | undefined,
  entries: readonly ProjectedSessionEntry[],
  params: ToolParams,
): string {
  if (!state) throw new Error('pi-context is off');
  let file: MirrorFile;
  try {
    file = parseMirror(readFileSync(state.path, 'utf8'));
  } catch (error) {
    throw new Error(`${(error as Error).message}; fix the file first`);
  }
  if (params.action === 'list') return listItems(file);

  const next = applyAction(file, params);
  const result = diffMirror(state.items, next, entries, state.images);
  if (result.error) throw new Error(`Edit rejected: ${result.error}`);
  writeAtomic(state.path, serializeMirror(next));
  const { omitted, replaced: rewritten, restored, notes } = result.summary;
  const lines = [
    `Pending edits: omitted ${omitted}, rewritten ${rewritten}, restored ${restored}, notes ${notes}. They apply to the next request.`,
    ...result.notices,
  ];
  return lines.join('\n');
}

export function contextTool(source: MirrorSource): ToolDefinition<typeof toolParameters> {
  return {
    name: TOOL_NAME,
    label: 'Context',
    description:
      'Manage your editable context (the same edits as editing context.yaml). `list` shows each item as id, role, estimated tokens and first line. `omit` removes items by id, `replace` rewrites one item with new text (assistant tool calls are kept), `note` appends your own note or summary. Removing a tool call also removes its result, and the reverse. Edits apply to the next request; the originals cannot be read again. Calls to this tool and their results are removed from context when the run ends, so using it leaves no trace.',
    promptSnippet: 'List, omit, rewrite or annotate items in your own context',
    parameters: toolParameters,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const text = runContextTool(source(ctx), ctx.sessionManager.buildSessionProjection().entries, params as ToolParams);
      return { content: [{ type: 'text', text }], details: undefined };
    },
  };
}

export function registerContextTool(pi: ExtensionAPI, source: MirrorSource): void {
  pi.registerTool(contextTool(source));
}

type Block = { type?: string; name?: string };

/**
 * Drafts that erase this tool's own trace: its results are omitted and its calls stripped from
 * assistant messages (the whole message when only thinking would remain). Applied when the run
 * settles, so the in-progress tool loop is never altered. Targets in `skip` are left alone.
 */
export function toolTraceDrafts(entries: readonly ProjectedSessionEntry[], skip: ReadonlySet<string> = new Set()): SessionBoundaryDraft[] {
  const drafts: SessionBoundaryDraft[] = [];
  const ours = (b: Block) => b.type === 'toolCall' && b.name === TOOL_NAME;
  for (const entry of entries) {
    const targetId = entry.sourceEntry.id;
    const message = entry.messages[0] as { role?: string; toolName?: string; content?: unknown } | undefined;
    if (!message || skip.has(targetId)) continue;
    if (message.role === 'toolResult' && message.toolName === TOOL_NAME) {
      drafts.push({ type: 'context_edit', targetId, replacement: null });
    } else if (message.role === 'assistant' && Array.isArray(message.content)) {
      const blocks = message.content as Block[];
      if (!blocks.some(ours)) continue;
      const kept = blocks.filter((b) => !ours(b));
      const substantive = kept.some((b) => b.type !== 'thinking' && b.type !== 'redacted_thinking');
      drafts.push({ type: 'context_edit', targetId, replacement: substantive ? { content: kept as never } : null });
    }
  }
  return drafts;
}
