/*
 * pi-context
 *
 * Lets the agent manage its own context through an editable mirror file,
 * modeled on Microsoft FreeHand. See PLAN.md.
 */

import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

import { config } from './config.js';

export default function (_pi: ExtensionAPI): void {
  if (!config.enabled) return;
  // Event wiring lands in later milestones (PLAN.md §5).
}
