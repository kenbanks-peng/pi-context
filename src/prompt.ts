/*
 * System prompt section describing the editable context mirror. See PLAN.md §2, §3.3 step 2.
 * Pi wraps the section in <pi-context> tags.
 */

export const PROMPT_SECTION = 'pi-context';

export function buildPromptSection(mirrorPath: string, tool = false): string {
  const lines = [
    `Your editable context is stored in ${mirrorPath}. It is a YAML file you can read and edit with ordinary shell commands (yq works well). After each turn it is rewritten with the context you will see next.`,
    '',
    'Format: top-level `meter` and `items`. Each item has an `id` (the session entry it came from), a `role` (user, assistant, toolResult or custom_message), an estimated `tokens` count and `content` (a string or a list of content blocks). Multi-line text is stored as literal `|` blocks. Images appear as `{type: image, ref: <sha>}` stubs. Thinking blocks are shown without signatures and are always kept verbatim. System messages and summaries are not listed and cannot be edited.',
    '',
    '`meter` shows the current context size (`tokens` of `window`) and the session cost so far. A large context is slower, costlier and harder to attend to.',
    '',
    'Avoid printing the whole file: it repeats content already in your context. Get an overview with `yq \'.items[] | [.id, .role, .tokens] | @tsv\'` and read one item with `yq \'.items[] | select(.id == "<id>")\'`. After editing, verify with the overview, not a full dump.',
    '',
    'You may remove, shorten or rewrite items to keep the context focused. If the file changes, your version is what gets sent next; the originals stay in the session log but you cannot read them again. Keep each `id`, `role` and the order of items unchanged. Removing a tool call also removes its result, and the reverse. Keep or remove an image stub as a whole. To add your own notes or summaries, append new items without an `id` at the end of `items`.',
  ];
  if (tool) {
    lines.push(
      '',
      'Use the `context` tool for these edits, not shell commands: `list`, `omit`, `replace` and `note`. Its calls and results are removed from context when the run ends, so using it leaves no trace; shell edits leave their commands and output behind.',
    );
  }
  return lines.join('\n');
}
