/*
 * pi-context
 *
 * Lets the agent manage its own context through an editable mirror file,
 * modeled on Microsoft FreeHand. See PLAN.md.
 */

import type {
  BoundaryResult,
  BoundaryState,
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  SessionBoundaryDraft,
} from '@earendil-works/pi-coding-agent';

import { config } from './config.js';
import { type Adoption, adoptMirror, JOURNAL_TYPE, NOTICE_TYPE } from './diff.js';
import { openInEditor } from './editor.js';
import {
  applyDrafts,
  collectStats,
  contextMessages,
  estimateAfterEdit,
  formatMeter,
  type MeterStats,
  measure,
  meterDrafts,
} from './meter.js';
import { buildMirror, IMAGE_TOKENS, type MirrorMeter, type MirrorState, mirrorPath, readMirror, writeMirror } from './mirror.js';
import { previewMessages } from './preview.js';
import { buildPromptSection, PROMPT_SECTION } from './prompt.js';
import { type Pending, REJECT_STATUSES, revertDrafts, trackPending } from './revert.js';
import { type AdoptionSummary, contextStats, formatAdoption, formatStats, renderAdoption } from './stats.js';
import { registerContextTool, toolTraceDrafts } from './tool.js';
import { showView } from './view.js';

/** customType of the `/context on|off` toggle entry (not sent to the model). */
export const TOGGLE_TYPE = 'pi-context-toggle';
/** Footer status key. */
const STATUS_KEY = 'pi-context';

/** Session toggle from the latest toggle entry on the branch; on by default. */
function activeOn(ctx: ExtensionContext): boolean {
  let active = true;
  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry.type === 'custom' && entry.customType === TOGGLE_TYPE) active = (entry.data as { enabled?: boolean })?.enabled !== false;
  }
  return active;
}

/** Estimated token change from `before` to `after` messages. */
function tokenDelta(tokens: number | undefined, before: unknown, after: unknown): number {
  if (typeof tokens === 'number') return estimateAfterEdit(tokens, before, after) - tokens;
  const a = measure(before);
  const b = measure(after);
  return Math.round((b.chars - a.chars) / 4 + (b.images - a.images) * IMAGE_TOKENS);
}

/** Add the token change to the adoption journal entry so the renderer can show it. */
function withTokens(drafts: SessionBoundaryDraft[], tokens: number): SessionBoundaryDraft[] {
  return drafts.map((d) =>
    d.type === 'custom' && d.customType === JOURNAL_TYPE ? { ...d, data: { ...(d.data as AdoptionSummary), tokens } } : d,
  );
}

function noticeText(adoption: Adoption): string {
  const notice = adoption.drafts.find((d) => d.type === 'custom_message' && d.customType === NOTICE_TYPE);
  return notice && typeof (notice as { content: unknown }).content === 'string' ? String((notice as { content: unknown }).content) : '';
}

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
  /** Session toggle (`/context off`). */
  let active = true;
  /** Post-edit token estimate, shown until the next usage report (next turn_end). */
  let estimate: number | null = null;

  const rebuild = (ctx: ExtensionContext): void => {
    const path = mirrorPath(ctx.sessionManager.getSessionId(), config.path);
    const { file, images } = buildMirror(ctx.sessionManager.buildSessionProjection().entries, meter(ctx, estimate));
    state = writeMirror(path, file, images);
  };

  /** Set when adoption ran at turn_end; the mirror is rewritten once the drafts are committed. */
  let stale = false;

  const status = (ctx: ExtensionContext): void => {
    if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, active ? undefined : 'context off');
  };

  const start = (ctx: ExtensionContext): void => {
    reset();
    active = activeOn(ctx);
    status(ctx);
    if (active) rebuild(ctx);
    else state = undefined;
  };

  pi.on('session_start', (_event, ctx) => start(ctx));
  pi.on('session_tree', (_event, ctx) => start(ctx));
  pi.on('agent_settled', (_event, ctx) => {
    stale = false;
    if (active) rebuild(ctx);
  });

  /** Adopted edits awaiting provider acceptance (§3.3 step 4). */
  let pending: Pending | undefined;
  /** HTTP status of a provider rejection while edits were pending; reverted at the next boundary. */
  let revertStatus: number | undefined;

  /** A between-turn edit applied in memory (§6) that the provider rejected: sha and HTTP status. */
  let previewRejected: { sha: string; status: number } | undefined;
  /** sha of the edit last applied in memory by the `context` hook. */
  let previewSha: string | undefined;
  /** sha of an in-memory edit the provider accepted; adopted without pending revert. */
  let previewAccepted: string | undefined;

  const reset = (): void => {
    pending = undefined;
    revertStatus = undefined;
    estimate = null;
    previewRejected = undefined;
    previewSha = undefined;
    previewAccepted = undefined;
  };

  /** Adoption (or a queued revert) plus the meter, shared by turn_end and agent_before_settle. */
  const boundary = (event: BoundaryState, ctx: ExtensionContext, settling: boolean): BoundaryResult | undefined => {
    const metered = !settling;
    const entries = event.context.contextEntries;
    let adopted: SessionBoundaryDraft[] = [];
    if (!active) {
      // Toggled off: no adoption or meter.
    } else if (revertStatus !== undefined && pending) {
      adopted = revertDrafts(pending, entries, revertStatus);
      reset();
      if (state) stale = true;
    } else if (state) {
      const adoption = adoptMirror(state, entries);
      stale = true;
      // Drafts commit after all handlers; don't adopt the same file again before the rebuild.
      if (adoption.sha) state = { ...state, sha: adoption.sha };
      const rejected = previewRejected;
      const accepted = previewAccepted;
      previewRejected = undefined;
      previewSha = undefined;
      previewAccepted = undefined;
      if (adoption.adopted && rejected && rejected.sha === adoption.sha) {
        adopted = [
          {
            type: 'custom_message',
            customType: NOTICE_TYPE,
            content: `[pi-context] Edit rejected: the provider rejected the request (HTTP ${rejected.status}) after the last context.yaml edit. context.yaml was rewritten.`,
            display: false,
          },
        ];
      } else if (adoption.adopted) {
        if (accepted !== adoption.sha) pending = trackPending(pending, adoption.drafts, entries);
        const tokens = ctx.getContextUsage()?.tokens ?? undefined;
        const before = contextMessages(entries);
        const after = applyDrafts(entries, adoption.drafts);
        if (typeof tokens === 'number') estimate = estimateAfterEdit(tokens, before, after);
        adopted = withTokens(adoption.drafts, tokenDelta(tokens, before, after));
      } else {
        adopted = adoption.drafts;
      }
    }
    const edited = new Set(adopted.flatMap((d) => (d.type === 'context_edit' ? [d.targetId] : [])));
    const meterEntries = metered && active
      ? meterDrafts(config.meter, stats(ctx, estimate), entries).filter((d) => d.type !== 'context_edit' || !edited.has(d.targetId))
      : [];
    // The context tool erases its own calls and results once the run settles.
    const trace = settling && active && config.tool ? toolTraceDrafts(entries, edited) : [];
    const drafts = [...adopted, ...meterEntries, ...trace];
    if (trace.length > 0) stale = true;
    if (drafts.length === 0) return;
    return { entries: [...event.entries, ...drafts] };
  };

  // §3.3 step 3: adopt mirror edits as boundary drafts. Pi commits them after all handlers run,
  // so the mirror is rewritten from the committed session at the next turn_start.
  pi.on('turn_end', (event, ctx) => {
    // This turn's assistant message carries a real usage report.
    estimate = null;
    return boundary(event, ctx, false);
  });

  // §3.3 step 5: same adoption before settling so a final edit isn't lost. Never sets `continue`.
  pi.on('agent_before_settle', (event, ctx) => boundary(event, ctx, true));

  // §3.3 step 4: a rejected request after an edit queues a revert; an accepted one settles the edit.
  pi.on('after_provider_response', (event) => {
    if (previewSha !== undefined) {
      if (REJECT_STATUSES.includes(event.status)) previewRejected = { sha: previewSha, status: event.status };
      else if (event.status >= 200 && event.status < 300 && !previewRejected) previewAccepted = previewSha;
    }
    if (!pending) return;
    if (REJECT_STATUSES.includes(event.status)) revertStatus = event.status;
    else if (event.status >= 200 && event.status < 300 && revertStatus === undefined) pending = undefined;
  });

  // §3.3 step 7: the model owns its memory; overflow compaction stays as a safety net.
  pi.on('session_before_compact', (event) => {
    if (active && config.compaction === 'off' && event.reason === 'threshold') return { cancel: true };
  });

  pi.on('turn_start', (_event, ctx) => {
    if (!stale) return;
    stale = false;
    if (active) rebuild(ctx);
  });

  // §6: edits made outside a boundary (between turns, or by a tool mid-turn) are applied in memory
  // for the next request; the following boundary persists them as drafts.
  pi.on('context', (event, ctx) => {
    if (!active || !state) return;
    const entries = ctx.sessionManager.buildSessionProjection().entries;
    const adoption = adoptMirror(state, entries);
    if (!adoption.adopted || !adoption.sha || adoption.sha === previewRejected?.sha) return;
    const messages = previewMessages(event.messages, entries, adoption.drafts);
    if (!messages) return;
    previewSha = adoption.sha;
    return { messages };
  });

  pi.on('before_agent_start', (event, ctx) => {
    const sections = event.systemPromptOptions.sections;
    if (!active) {
      delete sections[PROMPT_SECTION];
      return;
    }
    const path = state?.path ?? mirrorPath(ctx.sessionManager.getSessionId(), config.path);
    sections[PROMPT_SECTION] = buildPromptSection(path, config.tool);
  });

  pi.registerEntryRenderer<AdoptionSummary>(JOURNAL_TYPE, renderAdoption);

  // §3.7: structured alternative to editing the mirror with bash.
  if (config.tool) {
    registerContextTool(pi, (ctx) => {
      if (!active) return undefined;
      if (stale || !state) {
        stale = false;
        rebuild(ctx);
      }
      return state;
    });
  }

  const setActive = (ctx: ExtensionCommandContext, next: boolean): void => {
    if (active === next) {
      ctx.ui.notify(`pi-context is already ${next ? 'on' : 'off'}`, 'info');
      return;
    }
    pi.appendEntry(TOGGLE_TYPE, { enabled: next });
    active = next;
    reset();
    status(ctx);
    if (next) rebuild(ctx);
    else state = undefined;
    ctx.ui.notify(next ? 'pi-context on' : 'pi-context off: no mirror adoption, meter or prompt section', 'info');
  };

  const showStats = (ctx: ExtensionContext): void => {
    const { file } = buildMirror(ctx.sessionManager.buildSessionProjection().entries);
    ctx.ui.notify(`${formatMeter(stats(ctx, estimate))}\n${formatStats(contextStats(file.items))}`, 'info');
  };

  /** Open the mirror in $EDITOR and validate the result; it applies to the next request (§6). */
  const edit = async (ctx: ExtensionCommandContext): Promise<void> => {
    await ctx.waitForIdle();
    // Keep an earlier unadopted edit; only refresh a stale or missing mirror.
    if (stale || !state) {
      stale = false;
      rebuild(ctx);
    }
    const current = state;
    if (!current) return;
    const opened = await openInEditor(current.path, ctx);
    if (!opened) return;
    const adoption = adoptMirror(current, ctx.sessionManager.buildSessionProjection().entries);
    if (!adoption.changed) {
      ctx.ui.notify('context.yaml unchanged', 'info');
      return;
    }
    if (!adoption.adopted) {
      const text = noticeText(adoption);
      if (text) {
        ctx.ui.notify(text.replace(/^\[pi-context\] /, ''), 'error');
        rebuild(ctx);
      }
      return;
    }
    const journal = adoption.drafts.find((d) => d.type === 'custom' && d.customType === JOURNAL_TYPE);
    const summary = (journal as { data?: AdoptionSummary } | undefined)?.data;
    const notices = noticeText(adoption);
    ctx.ui.notify(
      `${summary ? formatAdoption(summary) : 'context edited'} (applies to the next request)${notices ? `\n${notices}` : ''}`,
      'info',
    );
  };

  /** Show what the next request contains: the mirror when its edits are valid, else the projection. */
  const view = async (ctx: ExtensionCommandContext): Promise<void> => {
    if (stale || !state) {
      stale = false;
      rebuild(ctx);
    }
    const current = state;
    if (!current) return;
    const adoption = adoptMirror(current, ctx.sessionManager.buildSessionProjection().entries);
    if (adoption.changed && !adoption.adopted) {
      const { file } = buildMirror(ctx.sessionManager.buildSessionProjection().entries);
      ctx.ui.notify(`context.yaml edit is invalid and will not apply: ${noticeText(adoption).replace(/^\[pi-context\] /, '')}`, 'warning');
      return showView(file.items, 'context (pending edit invalid; system prompt not shown)', ctx);
    }
    const { file } = readMirror(current.path);
    return showView(file.items, `context${adoption.changed ? ' (pending edit applied)' : ''} · system prompt not shown`, ctx);
  };

  pi.registerCommand('context', {
    description: 'Edit the context mirror in $EDITOR; `view` to see what the model receives; `stats` for a token breakdown; `on`/`off` to toggle pi-context',
    getArgumentCompletions: (prefix) => {
      const items = ['view', 'stats', 'off', 'on'].filter((v) => v.startsWith(prefix.trim()));
      return items.length > 0 ? items.map((value) => ({ value, label: value })) : null;
    },
    handler: async (args, ctx) => {
      const arg = args.trim();
      if (arg === 'on' || arg === 'off') return setActive(ctx, arg === 'on');
      if (!active) {
        ctx.ui.notify('pi-context is off; run /context on to enable it', 'warning');
        return;
      }
      if (arg === 'stats') return showStats(ctx);
      if (arg === 'view') return view(ctx);
      if (arg === '') return edit(ctx);
      ctx.ui.notify(`Unknown /context argument: ${arg} (use view, stats, on or off)`, 'error');
    },
  });
}
