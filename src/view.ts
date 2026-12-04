/*
 * `/context view`: read-only, scrollable rendering of exactly what the model receives next:
 * the projected context with any pending (not yet adopted) mirror edits applied.
 */

import type { ExtensionCommandContext, Theme } from '@earendil-works/pi-coding-agent';
import { matchesKey, truncateToWidth, wrapTextWithAnsi } from '@earendil-works/pi-tui';

import type { MirrorItem } from './mirror.js';

/** Plain text of one content block. */
function blockText(block: { type: string } & Record<string, unknown>): string {
  if (block.type === 'text' && typeof block.text === 'string') return block.text;
  if (block.type === 'thinking') return `[thinking] ${String(block.thinking ?? '')}`;
  if (block.type === 'toolCall') return `[tool call] ${String(block.name)}(${JSON.stringify(block.arguments ?? {})})`;
  if (block.type === 'image') return `[image ${String(block.ref ?? '')}]`;
  return JSON.stringify(block);
}

/** Header and body of one item, unstyled. */
export function itemText(item: MirrorItem): { header: string; body: string } {
  const role = item.role === 'custom_message' ? (item.customType ?? 'custom') : item.role;
  const tool = item.role === 'toolResult' && item.toolName ? ` ${item.toolName}` : '';
  const id = item.id ?? 'new';
  const tokens = typeof item.tokens === 'number' ? ` ~${item.tokens.toLocaleString('en-US')} tok` : '';
  const body = typeof item.content === 'string' ? item.content : item.content.map(blockText).join('\n');
  return { header: `${role}${tool} · ${id}${tokens}`, body };
}

/** All lines of the view for `width` columns. */
export function viewLines(items: readonly MirrorItem[], width: number, theme: Theme): string[] {
  const lines: string[] = [];
  for (const item of items) {
    const { header, body } = itemText(item);
    lines.push(truncateToWidth(theme.fg('accent', `── ${header} ${'─'.repeat(Math.max(0, width))}`), width));
    for (const raw of body.split('\n')) lines.push(...(raw === '' ? [''] : wrapTextWithAnsi(raw, width)));
    lines.push('');
  }
  return lines;
}

/** Open the full-screen view (TUI only). */
export async function showView(items: readonly MirrorItem[], title: string, ctx: ExtensionCommandContext): Promise<void> {
  if (ctx.mode !== 'tui') {
    ctx.ui.notify('/context view requires interactive mode', 'error');
    return;
  }
  await ctx.ui.custom<void>((tui, theme, _keybindings, done) => {
    let top = 0;
    /** First `g` of `gg`. */
    let pendingG = false;
    let cache: { width: number; lines: string[] } | undefined;
    const height = (): number => Math.max(3, tui.terminal.rows - 4);
    const all = (width: number): string[] => {
      if (cache?.width !== width) cache = { width, lines: viewLines(items, width, theme) };
      return cache.lines;
    };
    return {
      render(width: number): string[] {
        const lines = all(width);
        const h = height();
        top = Math.max(0, Math.min(top, lines.length - h));
        const end = Math.min(lines.length, top + h);
        const footer = `${title} · lines ${lines.length ? top + 1 : 0}-${end}/${lines.length} · j/k ↑/↓ ^d/^u ^f/^b gg/G · q/esc close`;
        return [...lines.slice(top, end), truncateToWidth(theme.fg('dim', footer), width)];
      },
      handleInput(data: string): void {
        const h = height();
        const g = pendingG;
        pendingG = false;
        if (matchesKey(data, 'escape') || data === 'q') {
          done();
          return;
        }
        if (matchesKey(data, 'up') || data === 'k') top -= 1;
        else if (matchesKey(data, 'down') || data === 'j') top += 1;
        else if (matchesKey(data, 'ctrl+u')) top -= Math.floor(h / 2);
        else if (matchesKey(data, 'ctrl+d')) top += Math.floor(h / 2);
        else if (matchesKey(data, 'ctrl+b')) top -= h;
        else if (matchesKey(data, 'ctrl+f')) top += h;
        else if (data === 'G') top = Number.MAX_SAFE_INTEGER;
        else if (data === 'g') {
          if (g) top = 0;
          else pendingG = true;
          return;
        } else return;
        tui.requestRender();
      },
      invalidate(): void {
        cache = undefined;
      },
    };
  });
}
