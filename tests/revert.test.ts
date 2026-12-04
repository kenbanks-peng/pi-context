import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import type { ProjectedSessionEntry, SessionBoundaryDraft, SessionEntry } from '@earendil-works/pi-coding-agent';

import extension from '../index.ts';
import { config } from '../src/config.ts';
import { NOTE_TYPE, NOTICE_TYPE } from '../src/diff.ts';
import { applyDrafts, METER_TYPE } from '../src/meter.ts';
import { mirrorPath, parseMirror } from '../src/mirror.ts';
import { revertDrafts, trackPending } from '../src/revert.ts';

function message(id: string, msg: Record<string, unknown>, shown: unknown = msg): ProjectedSessionEntry {
  const sourceEntry = { id, parentId: null, timestamp: 't', type: 'message', message: msg } as unknown as SessionEntry;
  return { sourceEntry, messages: shown === null ? [] : [shown as never] };
}

function custom(id: string, customType: string, content: string): ProjectedSessionEntry {
  const sourceEntry = { id, parentId: null, timestamp: 't', type: 'custom_message', customType, content, display: false } as SessionEntry;
  return { sourceEntry, messages: [{ role: 'custom', customType, content } as never] };
}

/** Apply drafts to a projection the way pi's projection would (latest edit per target wins). */
function project(entries: ProjectedSessionEntry[], drafts: readonly SessionBoundaryDraft[], prefix: string): ProjectedSessionEntry[] {
  const edits = new Map<string, { content: unknown } | null>();
  for (const d of drafts) if (d.type === 'context_edit') edits.set(d.targetId, d.replacement);
  const next = entries.map((e) => {
    if (!edits.has(e.sourceEntry.id)) return e;
    const r = edits.get(e.sourceEntry.id);
    const base = (e.sourceEntry as { message?: object }).message ?? e.messages[0];
    return { ...e, messages: r ? [{ ...(base as object), content: r.content } as never] : [] };
  });
  drafts.forEach((d, i) => {
    if (d.type === 'custom_message') next.push(custom(`${prefix}${i}`, d.customType, String(d.content)));
  });
  return next;
}

const user = { role: 'user', content: 'hello' };
const asst = { role: 'assistant', content: [{ type: 'text', text: 'long answer' }] };

describe('revertDrafts', () => {
  test('restores pre-edit state, earliest wins, omits added notes', () => {
    const before = [
      message('u1', user),
      message('a1', asst, { ...asst, content: [{ type: 'text', text: 'earlier edit' }] }),
      message('u2', { role: 'user', content: 'gone' }, null),
      custom('n0', NOTE_TYPE, 'old note'),
    ];
    const first: SessionBoundaryDraft[] = [
      { type: 'context_edit', targetId: 'u1', replacement: null },
      { type: 'context_edit', targetId: 'a1', replacement: { content: [{ type: 'text', text: 'short' }] } },
      { type: 'custom_message', customType: NOTE_TYPE, content: 'new note', display: false },
    ];
    let pending = trackPending(undefined, first, before);
    const mid = project(before, first, 'x');

    const second: SessionBoundaryDraft[] = [
      { type: 'context_edit', targetId: 'a1', replacement: null },
      { type: 'context_edit', targetId: 'u2', replacement: { content: 'back' } },
    ];
    pending = trackPending(pending, second, mid);
    const after = project(mid, second, 'y');

    const drafts = revertDrafts(pending, after, 400);
    expect(drafts.slice(0, -1)).toEqual([
      { type: 'context_edit', targetId: 'u1', replacement: { content: 'hello' } },
      { type: 'context_edit', targetId: 'a1', replacement: { content: [{ type: 'text', text: 'earlier edit' }] } },
      { type: 'context_edit', targetId: 'u2', replacement: null },
      { type: 'context_edit', targetId: 'x2', replacement: null },
    ]);
    const notice = drafts.at(-1) as { customType: string; content: string };
    expect(notice.customType).toBe(NOTICE_TYPE);
    expect(notice.content).toContain('HTTP 400');

    // Applying the revert yields the pre-edit messages.
    expect(applyDrafts(after, drafts.slice(0, -1))).toEqual(before.flatMap((e) => e.messages));
  });
});

describe.if(config.enabled)('extension revert + settle adoption', () => {
  type Handler = (event: unknown, ctx: unknown) => unknown;
  const dir = mkdtempSync(join(tmpdir(), 'pi-context-revert-'));
  const savedDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  afterAll(() => {
    if (savedDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = savedDir;
    rmSync(dir, { recursive: true, force: true });
  });

  function setup() {
    const handlers = new Map<string, Handler>();
    extension({ on: (name: string, h: Handler) => handlers.set(name, h) } as never);
    let projection: ProjectedSessionEntry[] = [message('u1', user), message('a1', asst)];
    const sessionId = `s${Math.random().toString(36).slice(2)}`;
    const ctx = {
      getContextUsage: () => ({ tokens: 1000, contextWindow: 10000 }),
      sessionManager: {
        getSessionId: () => sessionId,
        getHeader: () => ({ timestamp: new Date().toISOString() }),
        getBranch: () => [],
        buildSessionProjection: () => ({ entries: projection }),
      },
    };
    const path = mirrorPath(sessionId, config.path);
    let n = 0;
    const fire = (name: string, event: Record<string, unknown> = {}) => handlers.get(name)?.({ type: name, ...event }, ctx);
    /** Run a boundary and commit its drafts into the projection. */
    const boundary = (name: 'turn_end' | 'agent_before_settle') => {
      const result = fire(name, { entries: [], continue: false, context: { contextEntries: projection } }) as
        | { entries?: SessionBoundaryDraft[]; continue?: boolean }
        | undefined;
      const drafts = result?.entries ?? [];
      projection = project(projection, drafts, `c${n++}-`);
      return { result, drafts };
    };
    const editMirror = () => {
      const file = parseMirror(readFileSync(path, 'utf8'));
      file.items = file.items.filter((item) => item.id !== 'u1');
      writeFileSync(path, JSON.stringify(file));
    };
    const visible = (id: string) => projection.find((e) => e.sourceEntry.id === id)?.messages.length;
    fire('session_start');
    return { fire, boundary, editMirror, visible, path };
  }

  const edits = (drafts: SessionBoundaryDraft[]) => drafts.filter((d) => d.type === 'context_edit' && !d.targetId.startsWith('c'));

  test('provider 400 after an edit reverts at the next boundary', () => {
    const { fire, boundary, editMirror, visible } = setup();
    editMirror();
    const adopted = boundary('turn_end');
    expect(edits(adopted.drafts)).toEqual([{ type: 'context_edit', targetId: 'u1', replacement: null }]);
    expect(visible('u1')).toBe(0);

    fire('turn_start');
    fire('after_provider_response', { status: 400, headers: {} });
    const reverted = boundary('turn_end');
    expect(edits(reverted.drafts)).toEqual([{ type: 'context_edit', targetId: 'u1', replacement: { content: 'hello' } }]);
    expect(reverted.drafts.some((d) => d.type === 'custom_message' && d.customType === NOTICE_TYPE)).toBe(true);
    expect(visible('u1')).toBe(1);

    // The revert is one-shot.
    fire('turn_start');
    fire('after_provider_response', { status: 400, headers: {} });
    expect(edits(boundary('turn_end').drafts)).toEqual([]);
  });

  test('a 2xx response settles the edit; later 4xx does not revert', () => {
    const { fire, boundary, editMirror, visible } = setup();
    editMirror();
    boundary('turn_end');
    fire('turn_start');
    fire('after_provider_response', { status: 200, headers: {} });
    fire('after_provider_response', { status: 422, headers: {} });
    const next = boundary('turn_end');
    expect(edits(next.drafts)).toEqual([]);
    expect(visible('u1')).toBe(0);
  });

  test('agent_before_settle adopts a final edit without continuing or metering', () => {
    const { boundary, editMirror, visible } = setup();
    editMirror();
    const { result, drafts } = boundary('agent_before_settle');
    expect(result?.continue).toBeUndefined();
    expect(edits(drafts)).toEqual([{ type: 'context_edit', targetId: 'u1', replacement: null }]);
    expect(drafts.some((d) => d.type === 'custom_message' && d.customType === METER_TYPE)).toBe(false);
    expect(visible('u1')).toBe(0);
  });

  test('settle-adopted edit reverts on rejection of the next run', () => {
    const { fire, boundary, editMirror, visible } = setup();
    editMirror();
    boundary('agent_before_settle');
    fire('agent_settled', { aborted: false });
    fire('after_provider_response', { status: 400, headers: {} });
    boundary('turn_end');
    expect(visible('u1')).toBe(1);
  });

  test('same file is not adopted twice before the mirror is rewritten', () => {
    const { boundary, editMirror } = setup();
    editMirror();
    boundary('turn_end');
    expect(edits(boundary('agent_before_settle').drafts)).toEqual([]);
  });
});
