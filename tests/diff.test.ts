import { describe, expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import type { ProjectedSessionEntry, SessionEntry } from '@earendil-works/pi-coding-agent';

import { adoptMirror, diffMirror, JOURNAL_TYPE, NOTE_TYPE, NOTICE_TYPE } from '../src/diff.ts';
import { buildMirror, type MirrorFile, type MirrorItem, serializeMirror, sha256, writeMirror } from '../src/mirror.ts';

const IMAGE_DATA = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const REF = sha256(IMAGE_DATA);
const THINK = {
  type: 'thinking' as const,
  thinking: 'hmm',
  thinkingSignature: 'sig',
};

function entry(id: string, message: Record<string, unknown>, omitted = false): ProjectedSessionEntry {
  const sourceEntry = {
    id,
    parentId: null,
    timestamp: 't',
    type: 'message',
    message,
  } as unknown as SessionEntry;
  return { sourceEntry, messages: omitted ? [] : [message as never] };
}

function context(): ProjectedSessionEntry[] {
  return [
    entry('u1', {
      role: 'user',
      content: [
        { type: 'text', text: 'look' },
        { type: 'image', data: IMAGE_DATA, mimeType: 'image/png' },
      ],
    }),
    entry('a1', {
      role: 'assistant',
      content: [
        THINK,
        { type: 'text', text: 'running' },
        {
          type: 'toolCall',
          id: 'c1',
          name: 'bash',
          arguments: { command: 'ls' },
        },
      ],
    }),
    entry('t1', {
      role: 'toolResult',
      toolCallId: 'c1',
      toolName: 'bash',
      content: [{ type: 'text', text: 'a\nb' }],
    }),
    entry('a2', {
      role: 'assistant',
      content: [
        { type: 'text', text: 'two' },
        { type: 'toolCall', id: 'c2', name: 'bash', arguments: {} },
        { type: 'toolCall', id: 'c3', name: 'bash', arguments: {} },
      ],
    }),
    entry('t2', {
      role: 'toolResult',
      toolCallId: 'c2',
      toolName: 'bash',
      content: [{ type: 'text', text: 'x' }],
    }),
    entry('t3', {
      role: 'toolResult',
      toolCallId: 'c3',
      toolName: 'bash',
      content: [{ type: 'text', text: 'y' }],
    }),
    entry('gone', { role: 'user', content: 'old' }, true),
  ];
}

function setup() {
  const ctx = context();
  const { file, images } = buildMirror(ctx);
  const edited: MirrorFile = structuredClone(file);
  const run = (items: MirrorItem[] = edited.items, current = ctx) => diffMirror(file.items, { items }, current, images);
  return { ctx, file, images, edited, run };
}

const item = (items: MirrorItem[], id: string): MirrorItem => items.find((i) => i.id === id) as MirrorItem;
const without = (items: MirrorItem[], ...ids: string[]) => items.filter((i) => !ids.includes(i.id ?? ''));

describe('diff', () => {
  test('unchanged file emits nothing', () => {
    const { run } = setup();
    expect(run()).toMatchObject({ drafts: [], notices: [] });
  });

  test('removed item omits its entry', () => {
    const { edited, run } = setup();
    const result = run(without(edited.items, 'u1'));
    expect(result.drafts).toEqual([{ type: 'context_edit', targetId: 'u1', replacement: null }]);
    expect(result.summary.omitted).toBe(1);
  });

  test('changed content replaces, resolving image stubs', () => {
    const { edited, run } = setup();
    item(edited.items, 'u1').content = [
      { type: 'text', text: 'see' },
      { type: 'image', ref: REF },
    ];
    item(edited.items, 't2').content = 'short';
    const result = run();
    expect(result.drafts).toEqual([
      {
        type: 'context_edit',
        targetId: 'u1',
        replacement: {
          content: [
            { type: 'text', text: 'see' },
            { type: 'image', data: IMAGE_DATA, mimeType: 'image/png' },
          ],
        },
      },
      {
        type: 'context_edit',
        targetId: 't2',
        replacement: { content: 'short' },
      },
    ]);
  });

  test('removed image stub drops the image; unknown ref is rejected', () => {
    const { edited, run } = setup();
    item(edited.items, 'u1').content = [{ type: 'text', text: 'look' }];
    expect(run().drafts).toEqual([
      {
        type: 'context_edit',
        targetId: 'u1',
        replacement: { content: [{ type: 'text', text: 'look' }] },
      },
    ]);
    item(edited.items, 'u1').content = [{ type: 'image', ref: 'nope' }];
    expect(run().error).toMatch(/u1.*unknown image ref/);
  });

  test('new trailing items become hidden notes', () => {
    const { edited, run } = setup();
    edited.items.push({ role: 'user', content: 'summary: ls showed a, b' });
    const result = run();
    expect(result.drafts).toEqual([
      {
        type: 'custom_message',
        customType: NOTE_TYPE,
        content: 'summary: ls showed a, b',
        display: false,
      },
    ]);
    expect(result.summary.notes).toBe(1);
  });

  test('previously omitted item can be restored', () => {
    const { edited, run } = setup();
    edited.items.push({ id: 'gone', role: 'user', content: 'old' });
    expect(run().drafts).toEqual([
      {
        type: 'context_edit',
        targetId: 'gone',
        replacement: { content: 'old' },
      },
    ]);
  });

  test('rejects reorder, mid-list insertion, role and id changes', () => {
    const { edited, run } = setup();
    const [u1, a1, ...rest] = edited.items as [MirrorItem, MirrorItem, ...MirrorItem[]];
    expect(run([a1, u1, ...rest]).error).toMatch(/items\[1\] \(u1\).*reordered/);
    expect(run([u1, { role: 'user', content: 'x' }, a1, ...rest]).error).toMatch(/items\[2\] \(a1\).*after all existing/);
    expect(run([{ ...u1, role: 'custom_message' }, a1, ...rest]).error).toMatch(/u1.*role changed/);
    expect(run([{ ...u1, id: 'zzz' }, a1, ...rest]).error).toMatch(/zzz.*unknown id/);
    expect(run([u1, u1, a1]).error).toMatch(/duplicate/);
    expect(run().drafts).toEqual([]);
  });

  test('current-turn items stay untouched and cannot be edited', () => {
    const { ctx, edited, run } = setup();
    const tail = [
      ...ctx,
      entry('a9', {
        role: 'assistant',
        content: [{ type: 'text', text: 'new' }],
      }),
    ];
    expect(run(without(edited.items, 'u1'), tail).drafts).toEqual([{ type: 'context_edit', targetId: 'u1', replacement: null }]);
    expect(
      run(
        [
          ...edited.items,
          {
            id: 'a9',
            role: 'assistant',
            content: [{ type: 'text', text: 'x' }],
          },
        ],
        tail,
      ).error,
    ).toMatch(/a9.*current turn/);
  });
});

describe('tool-pair integrity', () => {
  test('removing a tool result drops its call from the assistant', () => {
    const { edited, run } = setup();
    const result = run(without(edited.items, 't3'));
    expect(result.drafts).toEqual([
      {
        type: 'context_edit',
        targetId: 'a2',
        replacement: {
          content: [
            { type: 'text', text: 'two' },
            { type: 'toolCall', id: 'c2', name: 'bash', arguments: {} },
          ],
        },
      },
      { type: 'context_edit', targetId: 't3', replacement: null },
    ]);
    expect(result.notices[0]).toMatch(/c3.*a2/);
  });

  test('removing a tool call block drops its result', () => {
    const { edited, run } = setup();
    const a2 = item(edited.items, 'a2');
    a2.content = (a2.content as Record<string, unknown>[]).filter((b) => b.id !== 'c2') as MirrorItem['content'];
    const result = run();
    expect(
      result.drafts.map((d) => [d.type === 'context_edit' && d.targetId, d.type === 'context_edit' && d.replacement === null]),
    ).toEqual([
      ['a2', false],
      ['t2', true],
    ]);
    expect(result.notices[0]).toMatch(/t2.*c2/);
  });

  test('removing an assistant drops its results; dropping all results of a call-only assistant drops it', () => {
    const { edited, run } = setup();
    expect(run(without(edited.items, 'a2')).drafts.map((d) => d.type === 'context_edit' && d.targetId)).toEqual(['a2', 't2', 't3']);
    item(edited.items, 'a1').content = [
      THINK,
      {
        type: 'toolCall',
        id: 'c1',
        name: 'bash',
        arguments: { command: 'ls' },
      },
    ];
    const result = run(without(edited.items, 't1'));
    expect(result.drafts).toEqual([
      { type: 'context_edit', targetId: 'a1', replacement: null },
      { type: 'context_edit', targetId: 't1', replacement: null },
    ]);
  });

  test('tool call ids cannot be invented', () => {
    const { edited, run } = setup();
    item(edited.items, 'a1').content = [{ type: 'toolCall', id: 'cX', name: 'bash', arguments: {} }];
    expect(run().error).toMatch(/a1.*unknown tool call id cX/);
  });
});

describe('thinking blocks', () => {
  test('edited text keeps original thinking blocks with signatures', () => {
    const { edited, run } = setup();
    item(edited.items, 'a1').content = [
      { type: 'thinking', thinking: 'tampered' },
      { type: 'text', text: 'ran ls' },
      {
        type: 'toolCall',
        id: 'c1',
        name: 'bash',
        arguments: { command: 'ls' },
      },
    ];
    const draft = run().drafts[0];
    expect(draft).toEqual({
      type: 'context_edit',
      targetId: 'a1',
      replacement: {
        content: [
          THINK,
          { type: 'text', text: 'ran ls' },
          {
            type: 'toolCall',
            id: 'c1',
            name: 'bash',
            arguments: { command: 'ls' },
          },
        ],
      },
    });
  });

  test('removed thinking blocks are restored at the front', () => {
    const { edited, run } = setup();
    item(edited.items, 'a1').content = [
      { type: 'text', text: 'ran' },
      {
        type: 'toolCall',
        id: 'c1',
        name: 'bash',
        arguments: { command: 'ls' },
      },
    ];
    const draft = run().drafts[0];
    expect(draft?.type === 'context_edit' && (draft.replacement?.content as unknown[])[0]).toEqual(THINK);
  });

  test('assistant must stay a non-empty array with more than thinking', () => {
    const { edited, run } = setup();
    item(edited.items, 'a1').content = [THINK];
    expect(run().error).toMatch(/a1.*only thinking/);
    item(edited.items, 'a1').content = [];
    expect(run().error).toMatch(/a1.*non-empty array/);
    item(edited.items, 'a1').content = 'plain';
    expect(run().error).toMatch(/a1.*non-empty array/);
  });
});

describe('adoptMirror', () => {
  function written() {
    const ctx = context();
    const { file, images } = buildMirror(ctx);
    const path = join(mkdtempSync(join(tmpdir(), 'pi-context-diff-')), 'context.json');
    return { ctx, file, state: writeMirror(path, file, images), path };
  }

  test('unchanged sha emits nothing', () => {
    const { ctx, state } = written();
    expect(adoptMirror(state, ctx)).toEqual({
      drafts: [],
      changed: false,
      adopted: false,
      sha: state.sha,
    });
  });

  test('edit adopts drafts, repair notice and journal', () => {
    const { ctx, file, state, path } = written();
    writeFileSync(path, serializeMirror({ items: without(file.items, 't1') }));
    const result = adoptMirror(state, ctx);
    expect(result.adopted).toBe(true);
    expect(result.drafts.map((d) => (d.type === 'context_edit' ? d.targetId : 'customType' in d ? d.customType : d.type))).toEqual([
      'a1',
      't1',
      NOTICE_TYPE,
      JOURNAL_TYPE,
    ]);
  });

  test('invalid edits are rejected with a notice', () => {
    const { ctx, state, path } = written();
    writeFileSync(path, '{"items": [');
    const bad = adoptMirror(state, ctx);
    expect(bad).toMatchObject({ changed: true, adopted: false });
    expect(bad.drafts).toHaveLength(1);
    expect(String(bad.drafts[0]?.type === 'custom_message' && bad.drafts[0].content)).toMatch(/Edit rejected.*invalid JSON/);

    writeFileSync(
      path,
      serializeMirror({
        items: [{ id: 'a1', role: 'assistant', content: [] }],
      }),
    );
    expect(String((adoptMirror(state, ctx).drafts[0] as { content: unknown }).content)).toMatch(/a1.*non-empty/);
  });
});
