/*
 * pi-context
 *
 * Lets the agent manage its own context through an editable mirror file,
 * modeled on Microsoft FreeHand. See PLAN.md.
 */

import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';

import { config } from './config.js';
import { adoptMirror } from './diff.js';
import { buildMirror, type MirrorMeter, type MirrorState, mirrorPath, writeMirror } from './mirror.js';
import { buildPromptSection, PROMPT_SECTION } from './prompt.js';

/** Total session cost from assistant usage on the active branch. */
function sessionCost(ctx: ExtensionContext): number {
  let cost = 0;
  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry.type === 'message' && entry.message.role === 'assistant') cost += entry.message.usage?.cost?.total ?? 0;
  }
  return cost;
}

function meter(ctx: ExtensionContext): MirrorMeter {
  const usage = ctx.getContextUsage();
  return { tokens: usage?.tokens ?? null, window: usage?.contextWindow ?? null, cost: sessionCost(ctx) };
}

export default function (pi: ExtensionAPI): void {
  if (!config.enabled) return;

  let state: MirrorState | undefined;

  const rebuild = (ctx: ExtensionContext): void => {
    const path = mirrorPath(ctx.sessionManager.getSessionId(), config.path);
    const { file, images } = buildMirror(ctx.sessionManager.buildSessionProjection().entries, meter(ctx));
    state = writeMirror(path, file, images);
  };

  /** Set when adoption ran at turn_end; the mirror is rewritten once the drafts are committed. */
  let stale = false;

  pi.on('session_start', (_event, ctx) => rebuild(ctx));
  pi.on('session_tree', (_event, ctx) => rebuild(ctx));
  pi.on('agent_settled', (_event, ctx) => {
    stale = false;
    rebuild(ctx);
  });

  // §3.3 step 3: adopt mirror edits as boundary drafts. Pi commits them after all handlers run,
  // so the mirror is rewritten from the committed session at the next turn_start.
  pi.on('turn_end', (event) => {
    if (!state) return;
    const adoption = adoptMirror(state, event.context.contextEntries);
    stale = true;
    if (adoption.drafts.length === 0) return;
    return { entries: [...event.entries, ...adoption.drafts] };
  });

  pi.on('turn_start', (_event, ctx) => {
    if (!stale) return;
    stale = false;
    rebuild(ctx);
  });

  pi.on('before_agent_start', (event, ctx) => {
    const path = state?.path ?? mirrorPath(ctx.sessionManager.getSessionId(), config.path);
    event.systemPromptOptions.sections[PROMPT_SECTION] = buildPromptSection(path);
  });
}
