import { describe, expect, test } from 'bun:test';

import type { Theme } from '@earendil-works/pi-coding-agent';
import { visibleWidth } from '@earendil-works/pi-tui';

import { itemText, viewLines } from '../src/view.js';

const theme = { fg: (_c: string, s: string) => s } as unknown as Theme;

describe('view', () => {
  test('itemText renders header and blocks', () => {
    const { header, body } = itemText({
      id: 'a1',
      role: 'assistant',
      tokens: 1200,
      content: [
        { type: 'text', text: 'hi' },
        { type: 'toolCall', name: 'bash', arguments: { command: 'ls' } },
      ],
    });
    expect(header).toBe('assistant · a1 ~1,200 tok');
    expect(body).toBe('hi\n[tool call] bash({"command":"ls"})');
  });

  test('notes and tool results', () => {
    expect(
      itemText({
        role: 'custom_message',
        customType: 'pi-context-note',
        content: 'x',
      }).header,
    ).toBe('pi-context-note · new');
    expect(itemText({ id: 'b', role: 'toolResult', toolName: 'read', content: 'y' }).header).toBe('toolResult read · b');
  });

  test('viewLines wraps to width', () => {
    const lines = viewLines([{ id: 'a', role: 'user', content: 'x'.repeat(25) }], 10, theme);
    expect(lines.every((l) => visibleWidth(l) <= 10)).toBe(true);
    expect(lines.slice(1, 4)).toEqual(['xxxxxxxxxx', 'xxxxxxxxxx', 'xxxxx']);
  });
});
