/*
 * pi-context
 *
 * Lets the agent manage its own context through an editable mirror file,
 * modeled on Microsoft FreeHand. See PLAN.md.
 */

import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';

import { config } from './config.js';
import { adoptMirror } from './diff.js';
import { applyDrafts, collectStats, contextMessages, estimateAfterEdit, type MeterStats, meterDrafts } from './meter.js';
import { buildMirror, type MirrorMeter, type MirrorState, mirrorPath, writeMirror } from './mirror.js';
import { buildPromptSection, PROMPT_SECTION } from './prompt.js';

function stats(ctx: ExtensionContext, estimate: number | null): MeterStats {
  const usage = ctx.getContextUsage();
  const startedAt = Date.parse(ctx.sessionManager.getHeader()?.timestamp ?? '');
  return collectStats(
    ctx.sessionManager.getBranch(),
    { tokens: estimate ?? usage?.tokens ?? null, window: usage?.contextWindow ?? null, estimated: estimate !== null },
    startedAt,
  );
}

function meter(ctx: ExtensionContext, estimate: number | null): MirrorMeter {
  const s = stats(ctx, estimate);
  return { tokens: s.tokens, window: s.window, cost: s.cost };
}

export default function (pi: ExtensionAPI): void {
  if (!config.enabled) return;

  let state: MirrorState | undefined;
  /** Post-edit token estimate, shown until the next usage report (next turn_end). */
  let estimate: number | null = null;

  const rebuild = (ctx: ExtensionContext): void => {
    const path = mirrorPath(ctx.sessionManager.getSessionId(), config.path);
    const { file, images } = buildMirror(ctx.sessionManager.buildSessionProjection().entries, meter(ctx, estimate));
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
  pi.on('turn_end', (event, ctx) => {
    // This turn's assistant message carries a real usage report.
    estimate = null;
    const entries = event.context.contextEntries;
    const adoption = state ? adoptMirror(state, entries) : undefined;
    if (state) stale = true;
    if (adoption?.adopted) {
      const tokens = ctx.getContextUsage()?.tokens;
      if (typeof tokens === 'number') {
        estimate = estimateAfterEdit(tokens, contextMessages(entries), applyDrafts(entries, adoption.drafts));
      }
    }
    const adopted = adoption?.drafts ?? [];
    const edited = new Set(adopted.flatMap((d) => (d.type === 'context_edit' ? [d.targetId] : [])));
    const metered = meterDrafts(config.meter, stats(ctx, estimate), entries).filter(
      (d) => d.type !== 'context_edit' || !edited.has(d.targetId),
    );
    const drafts = [...adopted, ...metered];
    if (drafts.length === 0) return;
    return { entries: [...event.entries, ...drafts] };
  });

  // §3.3 step 7: the model owns its memory; overflow compaction stays as a safety net.
  pi.on('session_before_compact', (event) => {
    if (config.compaction === 'off' && event.reason === 'threshold') return { cancel: true };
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
