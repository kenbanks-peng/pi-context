import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import type { ProjectedSessionEntry, SessionBoundaryDraft, SessionEntry } from '@earendil-works/pi-coding-agent';

import extension, { TOGGLE_TYPE } from '../src/pi-context.ts';
import { config } from '../src/config.ts';
import { JOURNAL_TYPE, NOTE_TYPE, NOTICE_TYPE } from '../src/diff.ts';
import { METER_TYPE } from '../src/meter.ts';
import { type MirrorItem, mirrorPath, parseMirror } from '../src/mirror.ts';
import { previewMessages } from '../src/preview.ts';
import { PROMPT_SECTION } from '../src/prompt.ts';
import { contextStats, formatAdoption, formatStats, preview, renderAdoption } from '../src/stats.ts';
import { mockPi } from './helpers.ts';

const items: MirrorItem[] = [
  { id: 'u1', role: 'user', tokens: 100, content: 'first line\nsecond' },
  { id: 'a1', role: 'assistant', tokens: 300, content: [{ type: 'toolCall', id: 'c1', name: 'bash', arguments: { cmd: 'ls' } }] },
  { id: 't1', role: 'toolResult', tokens: 9000, toolCallId: 'c1', content: 'x'.repeat(200) },
  { id: 't2', role: 'toolResult', tokens: 600, toolCallId: 'c2', content: [{ type: 'image', ref: 'abc' }] },
];

describe('stats', () => {
  test('per-role totals and largest items', () => {
    const stats = contextStats(items, 2);
    expect(stats.total).toBe(10000);
    expect(stats.roles).toEqual([
      { role: 'user', count: 1, tokens: 100 },
      { role: 'assistant', count: 1, tokens: 300 },
      { role: 'toolResult', count: 2, tokens: 9600 },
    ]);
    expect(stats.largest.map((i) => i.id)).toEqual(['t1', 't2']);
  });

  test('estimates tokens when missing; ignores id-less items in largest', () => {
    const stats = contextStats([{ role: 'user', content: 'abcdefgh' }]);
    expect(stats.total).toBe(2);
    expect(stats.largest).toEqual([]);
  });

  test('preview takes the first line and truncates', () => {
    expect(preview(items[0] as MirrorItem)).toBe('first line');
    expect(preview(items[1] as MirrorItem)).toBe('bash({"cmd":"ls"})');
    expect(preview(items[3] as MirrorItem)).toBe('[image]');
    expect(preview(items[2] as MirrorItem, 10)).toBe(`${'x'.repeat(9)}…`);
  });

  test('formats the table', () => {
    const text = formatStats(contextStats(items));
    expect(text).toContain('~10k tokens in 4 items');
    expect(text).toMatch(/toolResult\s+2 items\s+10k\s+96%/);
    expect(text).toMatch(/9k\s+t1\s+toolResult/);
    expect(formatStats(contextStats([]))).toContain('empty');
  });
});

describe('adoption renderer', () => {
  test('summarizes an adoption', () => {
    expect(formatAdoption({ omitted: 14, replaced: 0, restored: 0, notes: 0, tokens: -32000 })).toBe(
      'context edited: −14 items, ~−32k tokens',
    );
    expect(formatAdoption({ omitted: 1, replaced: 2, restored: 3, notes: 1 })).toBe('context edited: +2 items, 2 rewritten, 1 note');
    expect(formatAdoption({ omitted: 0, replaced: 0, restored: 0, notes: 0 })).toBe('context edited: no changes');
  });

  test('renders a component', () => {
    const theme = { fg: (_c: string, t: string) => t } as never;
    const entry = { type: 'custom', customType: JOURNAL_TYPE, data: { omitted: 2, replaced: 0, restored: 0, notes: 0, tokens: -500 } };
    const hints = { keyText: () => '', keyHint: () => '' };
    const collapsed = renderAdoption(entry as never, { expanded: false, ...hints }, theme);
    expect(collapsed?.render(80).join('\n')).toContain('context edited: −2 items, ~−500 tokens');
    const expanded = renderAdoption(entry as never, { expanded: true, ...hints }, theme);
    expect(expanded?.render(80).join('\n')).toContain('omitted 2');
    expect(renderAdoption({ ...entry, data: undefined } as never, { expanded: false, ...hints }, theme)).toBeUndefined();
  });
});

function message(id: string, msg: Record<string, unknown>, shown: unknown = msg): ProjectedSessionEntry {
  const sourceEntry = { id, parentId: null, timestamp: 't', type: 'message', message: msg } as unknown as SessionEntry;
  return { sourceEntry, messages: shown === null ? [] : [shown as never] };
}

const user = { role: 'user', content: 'hello', timestamp: 1 };
const asst = { role: 'assistant', content: [{ type: 'text', text: 'long answer' }], timestamp: 2 };

describe('previewMessages', () => {
  const entries = [message('u1', user), message('a1', asst)];
  const tail = { role: 'user', content: 'new prompt', timestamp: 3 };

  test('applies edits to the prefix, notes before the current turn', () => {
    const drafts: SessionBoundaryDraft[] = [
      { type: 'context_edit', targetId: 'u1', replacement: null },
      { type: 'custom_message', customType: NOTE_TYPE, content: 'note', display: false },
      { type: 'custom', customType: JOURNAL_TYPE, data: {} },
    ];
    const out: unknown[] | undefined = previewMessages<unknown>([user, asst, tail], entries, drafts, 9);
    expect(out).toEqual([asst, { role: 'custom', customType: NOTE_TYPE, content: 'note', display: false, timestamp: 9 }, tail]);
  });

  test('skips when nothing applies or the prefix differs', () => {
    expect(previewMessages([user, asst], entries, [{ type: 'custom', customType: JOURNAL_TYPE, data: {} }])).toBeUndefined();
    const drafts: SessionBoundaryDraft[] = [{ type: 'context_edit', targetId: 'u1', replacement: null }];
    expect(previewMessages([asst, user], entries, drafts)).toBeUndefined();
    expect(previewMessages([user], entries, drafts)).toBeUndefined();
  });
});

describe.if(config.enabled)('extension commands and between-turn edits', () => {
  type Handler = (event: unknown, ctx: unknown) => unknown;
  const dir = mkdtempSync(join(tmpdir(), 'pi-context-stats-'));
  const savedDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  afterAll(() => {
    if (savedDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = savedDir;
    rmSync(dir, { recursive: true, force: true });
  });

  function setup() {
    const handlers = new Map<string, Handler>();
    const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
    const renderers = new Map<string, unknown>();
    const branch: SessionEntry[] = [];
    const notes: { text: string; type?: string }[] = [];
    const statuses = new Map<string, string | undefined>();
    extension(
      mockPi(handlers, {
        registerCommand: (name: string, options: never) => commands.set(name, options),
        registerEntryRenderer: (type: string, r: unknown) => renderers.set(type, r),
        appendEntry: (customType: string, data: unknown) =>
          branch.push({ id: `e${branch.length}`, parentId: null, timestamp: 't', type: 'custom', customType, data } as SessionEntry),
      }),
    );
    const projection: ProjectedSessionEntry[] = [message('u1', user), message('a1', asst)];
    const sessionId = `s${Math.random().toString(36).slice(2)}`;
    const ctx = {
      mode: 'print',
      hasUI: true,
      ui: {
        notify: (text: string, type?: string) => notes.push({ text, type }),
        setStatus: (key: string, text: string | undefined) => statuses.set(key, text),
      },
      waitForIdle: async () => {},
      getContextUsage: () => ({ tokens: 1000, contextWindow: 10000 }),
      sessionManager: {
        getSessionId: () => sessionId,
        getHeader: () => ({ timestamp: new Date().toISOString() }),
        getBranch: () => branch,
        buildSessionProjection: () => ({ entries: projection }),
      },
    };
    const fire = (name: string, event: Record<string, unknown> = {}) => handlers.get(name)?.({ type: name, ...event }, ctx);
    const run = (args: string) => commands.get('context')?.handler(args, ctx);
    const path = mirrorPath(sessionId, config.path);
    const editMirror = () => {
      const file = parseMirror(readFileSync(path, 'utf8'));
      file.items = file.items.filter((item) => item.id !== 'u1');
      writeFileSync(path, JSON.stringify(file));
    };
    const turnEnd = () =>
      (fire('turn_end', { entries: [], context: { contextEntries: projection } }) as { entries?: SessionBoundaryDraft[] } | undefined)
        ?.entries ?? [];
    fire('session_start');
    return { fire, run, notes, statuses, renderers, branch, editMirror, turnEnd };
  }

  test('registers the command and journal renderer', () => {
    const { renderers } = setup();
    expect(renderers.get(JOURNAL_TYPE)).toBe(renderAdoption);
  });

  test('/context stats reports meter and table', async () => {
    const { run, notes } = setup();
    await run('stats');
    expect(notes.at(-1)?.text).toContain('[pi-context] turn 0');
    expect(notes.at(-1)?.text).toMatch(/assistant\s+1 items/);
  });

  test('/context off disables adoption, meter, prompt and compaction cancel; on restores', async () => {
    const { run, fire, statuses, branch, editMirror, turnEnd } = setup();
    await run('off');
    expect(branch.at(-1)).toMatchObject({ customType: TOGGLE_TYPE, data: { enabled: false } });
    expect(statuses.get('pi-context')).toBe('context off');
    const sections: Record<string, string> = { [PROMPT_SECTION]: 'stale' };
    fire('before_agent_start', { systemPromptOptions: { sections } });
    expect(sections[PROMPT_SECTION]).toBeUndefined();
    expect(turnEnd()).toEqual([]);
    expect(fire('session_before_compact', { reason: 'threshold' })).toBeUndefined();

    // The toggle persists across session reloads.
    fire('session_start');
    expect(turnEnd()).toEqual([]);

    await run('on');
    expect(statuses.get('pi-context')).toBeUndefined();
    fire('before_agent_start', { systemPromptOptions: { sections } });
    expect(sections[PROMPT_SECTION]).toContain('context.json');
    editMirror();
    const drafts = turnEnd();
    expect(drafts.some((d) => d.type === 'context_edit' && d.targetId === 'u1')).toBe(true);
    expect(drafts.some((d) => d.type === 'custom_message' && d.customType === METER_TYPE)).toBe(config.meter !== 'off');
  });

  test('between-turn edit applies in memory, then persists at turn_end with a token delta', () => {
    const { fire, editMirror, turnEnd } = setup();
    editMirror();
    const tail = { role: 'user', content: 'next', timestamp: 3 };
    const result = fire('context', { messages: [user, asst, tail] }) as { messages: unknown[] } | undefined;
    expect(result?.messages).toEqual([asst, tail]);
    fire('after_provider_response', { status: 200, headers: {} });
    const drafts = turnEnd();
    expect(drafts.find((d) => d.type === 'context_edit')).toEqual({ type: 'context_edit', targetId: 'u1', replacement: null });
    const journal = drafts.find((d) => d.type === 'custom' && d.customType === JOURNAL_TYPE) as { data: { tokens: number } };
    expect(journal.data.tokens).toBeLessThan(0);
  });

  test('rejected in-memory edit is not persisted', () => {
    const { fire, editMirror, turnEnd } = setup();
    editMirror();
    expect(fire('context', { messages: [user, asst] })).toBeDefined();
    fire('after_provider_response', { status: 400, headers: {} });
    expect(fire('context', { messages: [user, asst] })).toBeUndefined();
    const drafts = turnEnd();
    expect(drafts.some((d) => d.type === 'context_edit' && d.targetId === 'u1')).toBe(false);
    expect(drafts.some((d) => d.type === 'custom_message' && d.customType === NOTICE_TYPE)).toBe(true);
  });

  test('/context outside the TUI reports the path; unknown args error', async () => {
    const { run, notes } = setup();
    await run('');
    expect(notes.at(-1)?.text).toContain('context.json');
    await run('bogus');
    expect(notes.at(-1)).toMatchObject({ type: 'error' });
  });
});
