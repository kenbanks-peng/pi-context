import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import type { ProjectedSessionEntry, SessionEntry } from '@earendil-works/pi-coding-agent';

import {
  buildMirror,
  estimateTokens,
  IMAGE_TOKENS,
  mirrorPath,
  parseMirror,
  readMirror,
  resolveImages,
  sha256,
  writeMirror,
} from '../src/mirror.ts';
import { buildPromptSection } from '../src/prompt.ts';

const IMAGE_DATA = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

function base(id: string): Pick<SessionEntry, 'id' | 'parentId' | 'timestamp'> {
  return { id, parentId: null, timestamp: '2026-01-01T00:00:00Z' };
}

function messageEntry(id: string, message: Record<string, unknown>): ProjectedSessionEntry {
  const sourceEntry = { ...base(id), type: 'message', message } as unknown as SessionEntry;
  return { sourceEntry, messages: [message as never] };
}

function fixture(): ProjectedSessionEntry[] {
  const user = { role: 'user', timestamp: 1, content: [{ type: 'text', text: 'look' }, { type: 'image', data: IMAGE_DATA, mimeType: 'image/png' }] };
  const assistant = {
    role: 'assistant',
    timestamp: 2,
    content: [
      { type: 'text', text: 'running' },
      { type: 'toolCall', id: 'call_1', name: 'bash', arguments: { command: 'ls' } },
    ],
  };
  const toolResult = { role: 'toolResult', timestamp: 3, toolCallId: 'call_1', toolName: 'bash', isError: false, content: [{ type: 'text', text: 'a\nb' }] };
  const custom = { role: 'custom', timestamp: 4, customType: 'note', content: 'remember', display: false };
  const systemish = { role: 'compactionSummary', timestamp: 0, summary: 's', tokensBefore: 1 };
  return [
    { sourceEntry: { ...base('m0'), type: 'model_change', provider: 'p', modelId: 'm' } as SessionEntry, messages: [] },
    messageEntry('c0', systemish),
    messageEntry('u1', user),
    messageEntry('a1', assistant),
    messageEntry('t1', toolResult),
    {
      sourceEntry: { ...base('n1'), type: 'custom_message', customType: 'note', content: 'remember', display: false } as SessionEntry,
      messages: [custom as never],
    },
    // Omitted by a context_edit: no messages.
    { sourceEntry: { ...base('gone'), type: 'message', message: user } as unknown as SessionEntry, messages: [] },
  ];
}

describe('mirror', () => {
  test('builds editable items with ids, tokens and image stubs', () => {
    const { file, images } = buildMirror(fixture(), { tokens: 100, window: 1000, cost: 0.5 });
    expect(file.meter).toEqual({ tokens: 100, window: 1000, cost: 0.5 });
    expect(file.items.map((item) => [item.id, item.role])).toEqual([
      ['u1', 'user'],
      ['a1', 'assistant'],
      ['t1', 'toolResult'],
      ['n1', 'custom_message'],
    ]);
    const ref = sha256(IMAGE_DATA);
    expect(file.items[0]?.content).toEqual([{ type: 'text', text: 'look' }, { type: 'image', ref }]);
    expect(file.items[0]?.tokens).toBe(1 + IMAGE_TOKENS);
    expect(file.items[2]).toMatchObject({ toolCallId: 'call_1', toolName: 'bash' });
    expect(file.items[3]).toMatchObject({ customType: 'note', content: 'remember' });
    expect(images.get(ref)).toEqual({ data: IMAGE_DATA, mimeType: 'image/png' });
  });

  test('round-trips through the file without base64', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pi-context-'));
    const path = join(dir, 's1', 'context.yaml');
    const { file, images } = buildMirror(fixture());
    const state = writeMirror(path, file, images);

    const text = readFileSync(path, 'utf8');
    expect(text).not.toContain(IMAGE_DATA);
    expect(state.sha).toBe(sha256(text));
    expect([...state.ids]).toEqual(['u1', 'a1', 't1', 'n1']);

    const read = readMirror(path);
    expect(read.sha).toBe(state.sha);
    expect(read.file).toEqual(file);

    writeFileSync(path, text.replace('remember', 'forget'));
    expect(readMirror(path).sha).not.toBe(state.sha);
  });

  test('writes multi-line text as literal YAML blocks and hides thinking signatures', () => {
    const assistant = {
      role: 'assistant',
      timestamp: 1,
      content: [
        { type: 'thinking', thinking: 'plan', thinkingSignature: 'SIGNATURE_BLOB' },
        { type: 'text', text: 'say "hi"\nline two' },
      ],
    };
    const { file, images } = buildMirror([messageEntry('a1', assistant)]);
    const path = join(mkdtempSync(join(tmpdir(), 'pi-context-')), 'context.yaml');
    writeMirror(path, file, images);
    const text = readFileSync(path, 'utf8');
    expect(text).not.toContain('SIGNATURE_BLOB');
    expect(text).toContain('|-\n');
    expect(text).toContain('say "hi"');
    expect(text).not.toContain('\\');
    expect(readMirror(path).file.items[0]?.content).toEqual([
      { type: 'thinking', thinking: 'plan' },
      { type: 'text', text: 'say "hi"\nline two' },
    ]);
  });

  test('image stubs resolve back to original data', () => {
    const { file, images } = buildMirror(fixture());
    const content = file.items[0]?.content ?? [];
    expect(resolveImages(content, images)).toEqual([
      { type: 'text', text: 'look' },
      { type: 'image', data: IMAGE_DATA, mimeType: 'image/png' },
    ]);
    expect(resolveImages('plain', images)).toBe('plain');
    expect(() => resolveImages([{ type: 'image', ref: 'nope' }], images)).toThrow(/unknown image ref/);
  });

  test('parse rejects malformed files and accepts new id-less items', () => {
    expect(() => parseMirror('{')).toThrow(/invalid YAML/);
    expect(() => parseMirror('{"items": 1}')).toThrow(/items/);
    expect(() => parseMirror('{"items":[{"role":"system","content":"x"}]}')).toThrow(/items\[0\]\.role/);
    expect(() => parseMirror('{"items":[{"role":"user","content":5}]}')).toThrow(/content/);
    expect(() => parseMirror('{"items":[{"role":"user","content":[{"type":"image"}]}]}')).toThrow(/ref/);
    expect(parseMirror('{"items":[{"role":"user","content":"note"}]}').items).toEqual([{ role: 'user', content: 'note' }]);
  });

  test('token estimate and path', () => {
    expect(estimateTokens('abcdefgh')).toBe(2);
    expect(estimateTokens([{ type: 'image', ref: 'x' }])).toBe(IMAGE_TOKENS);
    expect(mirrorPath('abc', '/tmp/m')).toBe('/tmp/m/abc/context.yaml');
  });
});

test('prompt section names the mirror path', () => {
  const text = buildPromptSection('/x/context.yaml');
  expect(text).toContain('/x/context.yaml');
  expect(text).toContain('without an `id`');
});

test('prompt section mentions the context tool only when enabled', () => {
  expect(buildPromptSection('/x/context.yaml')).not.toContain('`context` tool');
  expect(buildPromptSection('/x/context.yaml', true)).toContain('`context` tool');
});
