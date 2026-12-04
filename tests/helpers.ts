import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

type Handler = (event: unknown, ctx: unknown) => unknown;

/** Minimal ExtensionAPI capturing handlers, commands, renderers and appended entries. */
export function mockPi(handlers: Map<string, Handler>, extra: Partial<Record<string, unknown>> = {}): ExtensionAPI {
  return {
    on: (name: string, h: Handler) => handlers.set(name, h),
    registerCommand: () => {},
    registerEntryRenderer: () => {},
    appendEntry: () => {},
    ...extra,
  } as unknown as ExtensionAPI;
}
