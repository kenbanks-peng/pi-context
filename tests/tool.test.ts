import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import type { ProjectedSessionEntry, SessionBoundaryDraft, SessionEntry } from '@earendil-works/pi-coding-agent';

import extension from '../src/pi-context.ts';
import { config } from '../src/config.ts';
import { adoptMirror, NOTE_TYPE } from '../src/diff.ts';
import { buildMirror, type MirrorState, parseMirror, writeMirror } from '../src/mirror.ts';
import { applyAction, contextTool, listItems, runContextTool, TOOL_NAME, toolTraceDrafts } from '../src/tool.ts';
import { mockPi } from './helpers.ts';

const THINK = { type: 'thinking', thinking: 'hmm', thinkingSignature: 'sig' };

function entry(id: string, message: Record<string, unknown>): ProjectedSessionEntry {
  const sourceEntry = { id, parentId: null, timestamp: 't', type: 'message', message } as unknown as SessionEntry;
  return { sourceEntry, messages: [message as never] };
}

function context(): ProjectedSessionEntry[] {
  return [
    entry('u1', { role: 'user', content: 'please list files\nthanks' }),
    entry('a1', {
      role: 'assistant',
      content: [THINK, { type: 'text', text: 'running' }, { type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'ls' } }],
    }),
    entry('t1', { role: 'toolResult', toolCallId: 'c1', toolName: 'bash', content: 'a\nb' }),
    entry('a2', { role: 'assistant', content: [{ type: 'text', text: 'done' }] }),
  ];
}

const dir = mkdtempSync(join(tmpdir(), 'pi-context-tool-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function setup(): { state: MirrorState; entries: ProjectedSessionEntry[] } {
  const entries = context();
  const { file, images } = buildMirror(entries);
  const state = writeMirror(join(mkdtempSync(join(dir, 's')), 'context.yaml'), file, images);
  return { state, entries };
}

describe('context tool', () => {
  test('list shows id, role, tokens and first line', () => {
    const { state, entries } = setup();
    const text = runContextTool(state, entries, { action: 'list' });
    const lines = text.split('\n');
    expect(lines).toHaveLength(4);
    expect(lines[0]).toMatch(/^u1 {2}user {2}\d+ {2}please list files$/);
    expect(lines[1]).toContain('running bash({"command":"ls"})');
    expect(listItems({ items: [] })).toBe('context is empty');
  });

  test('omit writes the mirror and repairs the tool pair; adoption emits the edits', () => {
    const { state, entries } = setup();
    const text = runContextTool(state, entries, { action: 'omit', ids: ['t1'] });
    expect(text).toContain('omitted 1');
    expect(text).toContain('Removed tool call c1');
    const file = parseMirror(readFileSync(state.path, 'utf8'));
    expect(file.items.map((i) => i.id)).toEqual(['u1', 'a1', 'a2']);
    const adoption = adoptMirror(state, entries);
    expect(adoption.adopted).toBe(true);
    expect(adoption.drafts).toContainEqual({ type: 'context_edit', targetId: 't1', replacement: null });
    const a1 = adoption.drafts.find((d) => d.type === 'context_edit' && d.targetId === 'a1') as Extract<
      SessionBoundaryDraft,
      { type: 'context_edit' }
    >;
    expect(a1.replacement).toEqual({ content: [THINK, { type: 'text', text: 'running' }] as never });
  });

  test('replace keeps assistant thinking and tool calls; plain roles become text', () => {
    const { state } = setup();
    const file = parseMirror(readFileSync(state.path, 'utf8'));
    const a1 = applyAction(file, { action: 'replace', id: 'a1', text: 'ran ls' }).items[1];
    expect(a1?.content).toEqual([{ type: 'thinking', thinking: 'hmm' }, { type: 'text', text: 'ran ls' }, { type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'ls' } }]);
    expect(applyAction(file, { action: 'replace', id: 't1', text: '[trimmed]' }).items[2]?.content).toBe('[trimmed]');
  });

  test('note appends an id-less item that adopts as a note', () => {
    const { state, entries } = setup();
    expect(runContextTool(state, entries, { action: 'note', text: 'summary' })).toContain('notes 1');
    const adoption = adoptMirror(state, entries);
    expect(adoption.drafts).toContainEqual({ type: 'custom_message', customType: NOTE_TYPE, content: 'summary', display: false });
  });

  test('bad arguments and validator rejections throw without writing', () => {
    const { state, entries } = setup();
    const before = readFileSync(state.path, 'utf8');
    expect(() => runContextTool(state, entries, { action: 'omit' })).toThrow('omit needs "ids"');
    expect(() => runContextTool(state, entries, { action: 'omit', ids: ['zz'] })).toThrow('unknown id zz');
    expect(() => runContextTool(state, entries, { action: 'replace', text: 'x' })).toThrow('replace needs "id"');
    expect(() => runContextTool(state, entries, { action: 'note', text: ' ' })).toThrow('note needs "text"');
    expect(() => runContextTool(state, entries, { action: 'replace', id: 'a2', text: '' })).toThrow('Edit rejected');
    expect(readFileSync(state.path, 'utf8')).toBe(before);
    expect(() => runContextTool(undefined, entries, { action: 'list' })).toThrow('pi-context is off');
    writeFileSync(state.path, '{');
    expect(() => runContextTool(state, entries, { action: 'list' })).toThrow('invalid YAML');
  });

  test('execute returns text content', async () => {
    const { state, entries } = setup();
    const tool = contextTool(() => state);
    const ctx = { sessionManager: { buildSessionProjection: () => ({ entries }) } } as never;
    const result = await tool.execute('call', { action: 'list' }, undefined, undefined, ctx);
    expect(result.content[0]).toMatchObject({ type: 'text' });
    expect(tool.name).toBe(TOOL_NAME);
  });
});

describe.if(config.enabled)('tool registration', () => {
  const register = (enabled: boolean): string[] => {
    const saved = config.tool;
    config.tool = enabled;
    const names: string[] = [];
    try {
      extension(mockPi(new Map(), { registerTool: (t: { name: string }) => names.push(t.name) }));
    } finally {
      config.tool = saved;
    }
    return names;
  };

  test('registered only when tool = true', () => {
    expect(register(false)).toEqual([]);
    expect(register(true)).toEqual([TOOL_NAME]);
  });
});

describe('toolTraceDrafts', () => {
  const ctx = (): ProjectedSessionEntry[] => [
    entry('u1', { role: 'user', content: 'tidy up' }),
    entry('a1', { role: 'assistant', content: [THINK, { type: 'toolCall', id: 'k1', name: TOOL_NAME, arguments: { action: 'list' } }] }),
    entry('t1', { role: 'toolResult', toolCallId: 'k1', toolName: TOOL_NAME, content: 'u1 user 1 tidy up' }),
    entry('a2', {
      role: 'assistant',
      content: [
        { type: 'text', text: 'and ls' },
        { type: 'toolCall', id: 'k2', name: TOOL_NAME, arguments: { action: 'omit', ids: ['u1'] } },
        { type: 'toolCall', id: 'b1', name: 'bash', arguments: { command: 'ls' } },
      ],
    }),
    entry('t2', { role: 'toolResult', toolCallId: 'k2', toolName: TOOL_NAME, content: 'ok' }),
    entry('t3', { role: 'toolResult', toolCallId: 'b1', toolName: 'bash', content: 'x' }),
  ];

  test('omits results, drops thinking-only calls, strips mixed calls', () => {
    const drafts = toolTraceDrafts(ctx());
    expect(drafts).toEqual([
      { type: 'context_edit', targetId: 'a1', replacement: null },
      { type: 'context_edit', targetId: 't1', replacement: null },
      {
        type: 'context_edit',
        targetId: 'a2',
        replacement: { content: [{ type: 'text', text: 'and ls' }, { type: 'toolCall', id: 'b1', name: 'bash', arguments: { command: 'ls' } }] as never },
      },
      { type: 'context_edit', targetId: 't2', replacement: null },
    ]);
  });

  test('skips targets already edited and other tools', () => {
    const drafts = toolTraceDrafts(ctx(), new Set(['a1', 't1']));
    expect(drafts.map((d) => (d as { targetId: string }).targetId)).toEqual(['a2', 't2']);
    expect(toolTraceDrafts(context())).toEqual([]);
  });
});
