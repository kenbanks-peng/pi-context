/*
 * `/context stats` table and the adoption entry renderer. See PLAN.md §3.5.
 */

import type { EntryRenderer } from '@earendil-works/pi-coding-agent';
import { Text } from '@earendil-works/pi-tui';

import type { DiffSummary } from './diff.js';
import { compact } from './meter.js';
import { estimateTokens, type MirrorItem, type MirrorRole } from './mirror.js';

export interface RoleStats {
  role: MirrorRole;
  count: number;
  tokens: number;
}

export interface LargestItem {
  id: string;
  role: MirrorRole;
  tokens: number;
  preview: string;
}

export interface ContextStats {
  total: number;
  roles: RoleStats[];
  largest: LargestItem[];
}

const ROLE_ORDER: readonly MirrorRole[] = ['user', 'assistant', 'toolResult', 'custom_message'];

function tokensOf(item: MirrorItem): number {
  return item.tokens ?? estimateTokens(item.content);
}

/** First line of an item's text, truncated. */
export function preview(item: MirrorItem, max = 60): string {
  const text =
    typeof item.content === 'string'
      ? item.content
      : item.content
          .map((block) => {
            if (typeof block.text === 'string') return block.text;
            if (block.type === 'toolCall') return `${String(block.name)}(${JSON.stringify(block.arguments ?? {})})`;
            if (block.type === 'image') return '[image]';
            return '';
          })
          .filter(Boolean)
          .join(' ');
  const line = text.trim().split('\n')[0] ?? '';
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** Per-role token totals and the `top` largest items. */
export function contextStats(items: readonly MirrorItem[], top = 5): ContextStats {
  const byRole = new Map<MirrorRole, RoleStats>();
  let total = 0;
  for (const item of items) {
    const tokens = tokensOf(item);
    total += tokens;
    const row = byRole.get(item.role) ?? { role: item.role, count: 0, tokens: 0 };
    row.count += 1;
    row.tokens += tokens;
    byRole.set(item.role, row);
  }
  const roles = ROLE_ORDER.flatMap((role) => byRole.get(role) ?? []);
  const largest = items
    .filter((item): item is MirrorItem & { id: string } => item.id !== undefined)
    .map((item) => ({ id: item.id, role: item.role, tokens: tokensOf(item), preview: preview(item) }))
    .sort((a, b) => b.tokens - a.tokens)
    .slice(0, top);
  return { total, roles, largest };
}

const pct = (part: number, total: number): string => (total > 0 ? `${Math.round((part / total) * 100)}%` : '0%');

export function formatStats(stats: ContextStats): string {
  if (stats.roles.length === 0) return '[pi-context] context is empty';
  const lines = [`[pi-context] ~${compact(stats.total)} tokens in ${stats.roles.reduce((n, r) => n + r.count, 0)} items`];
  const width = Math.max(...stats.roles.map((r) => r.role.length));
  for (const r of stats.roles) {
    lines.push(
      `  ${r.role.padEnd(width)}  ${String(r.count).padStart(4)} items  ${compact(r.tokens).padStart(5)}  ${pct(r.tokens, stats.total).padStart(4)}`,
    );
  }
  if (stats.largest.length > 0) {
    lines.push('largest:');
    for (const item of stats.largest) {
      lines.push(`  ${compact(item.tokens).padStart(5)}  ${item.id}  ${item.role}  ${item.preview}`);
    }
  }
  return lines.join('\n');
}

/** Data of the adoption journal entry. */
export interface AdoptionSummary extends DiffSummary {
  /** Estimated token change (negative when the context shrank). */
  tokens?: number;
}

const signed = (n: number): string => (n < 0 ? `−${compact(-n)}` : `+${compact(n)}`);

/** "context edited: −14 items, ~−32k tokens". */
export function formatAdoption(summary: AdoptionSummary): string {
  const parts: string[] = [];
  const delta = summary.restored - summary.omitted;
  if (summary.omitted || summary.restored) parts.push(`${signed(delta)} items`);
  if (summary.replaced) parts.push(`${summary.replaced} rewritten`);
  if (summary.notes) parts.push(`${summary.notes} note${summary.notes === 1 ? '' : 's'}`);
  if (typeof summary.tokens === 'number' && summary.tokens !== 0) parts.push(`~${signed(summary.tokens)} tokens`);
  return `context edited: ${parts.length > 0 ? parts.join(', ') : 'no changes'}`;
}

export const renderAdoption: EntryRenderer<AdoptionSummary> = (entry, options, theme) => {
  const summary = entry.data;
  if (!summary) return undefined;
  let text = `${theme.fg('accent', '[pi-context]')} ${formatAdoption(summary)}`;
  if (options.expanded) {
    text += `\n${theme.fg('dim', `omitted ${summary.omitted}, rewritten ${summary.replaced}, restored ${summary.restored}, notes ${summary.notes}`)}`;
  }
  return new Text(text, 0, 0);
};
