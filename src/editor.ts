/*
 * Open a file in $VISUAL / $EDITOR with full terminal access (TUI only). See PLAN.md §3.5.
 */

import { spawnSync } from 'child_process';

import type { ExtensionCommandContext } from '@earendil-works/pi-coding-agent';

export function editorCommand(env: NodeJS.ProcessEnv = process.env): string {
  return env.VISUAL || env.EDITOR || 'vi';
}

const quote = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`;

/** Returns true when the editor exited successfully. Outside the TUI it only reports the path. */
export async function openInEditor(path: string, ctx: ExtensionCommandContext): Promise<boolean> {
  if (ctx.mode !== 'tui') {
    ctx.ui.notify(`Edit ${path}; changes apply to the next request.`, 'info');
    return false;
  }
  const command = `${editorCommand()} ${quote(path)}`;
  const status = await ctx.ui.custom<number | null>((tui, _theme, _keybindings, done) => {
    tui.stop();
    const result = spawnSync(process.env.SHELL || '/bin/sh', ['-c', command], { stdio: 'inherit', env: process.env });
    tui.start();
    tui.requestRender(true);
    done(result.status);
    return { render: () => [], invalidate: () => {} };
  });
  if (status !== 0) {
    ctx.ui.notify(`Editor exited with status ${status ?? 'unknown'}`, 'warning');
    return false;
  }
  return true;
}
