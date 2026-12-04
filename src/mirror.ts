/*
 * Mirror file: projection → simplified YAML file, file → parsed items, hashing.
 * See PLAN.md §3.1.
 */

import { createHash } from 'crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { dirname, join } from 'path';

import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';

import type { ProjectedSessionEntry } from '@earendil-works/pi-coding-agent';

import { agentDir } from './config.js';

/** Approximate token cost of one image (FreeHand's estimate). */
export const IMAGE_TOKENS = 1500;

export type MirrorRole = 'user' | 'assistant' | 'toolResult' | 'custom_message';

export interface ImageStub {
  type: 'image';
  ref: string;
}

/** Any content block with images replaced by stubs. Other blocks are kept verbatim. */
export type MirrorBlock = { type: string } & Record<string, unknown>;

export type MirrorContent = string | MirrorBlock[];

export interface MirrorItem {
  /** Session entry id. Absent for items the model appends (notes). */
  id?: string;
  role: MirrorRole;
  tokens?: number;
  toolCallId?: string;
  toolName?: string;
  customType?: string;
  content: MirrorContent;
}

export interface MirrorMeter {
  tokens: number | null;
  window: number | null;
  cost: number;
}

export interface MirrorFile {
  meter?: MirrorMeter;
  items: MirrorItem[];
}

export interface ImageData {
  data: string;
  mimeType: string;
}

/** What the extension remembers about the last mirror it wrote. */
export interface MirrorState {
  path: string;
  sha: string;
  ids: Set<string>;
  /** Items as written; the baseline for diffing edits. */
  items: MirrorItem[];
  images: Map<string, ImageData>;
}

const ROLES: readonly MirrorRole[] = ['user', 'assistant', 'toolResult', 'custom_message'];

export function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export function mirrorDir(override = ''): string {
  return override ? override.replace(/^~(?=$|[\\/])/, homedir()) : join(agentDir(), 'pi-context');
}

export function mirrorPath(sessionId: string, override = ''): string {
  return join(mirrorDir(override), sessionId, 'context.yaml');
}

export function stubContent(content: unknown, images: Map<string, ImageData>): MirrorContent {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return [];
  return content.map((block: { type: string } & Record<string, unknown>) => {
    if (block.type === 'image' && typeof block.data === 'string') {
      const ref = sha256(block.data);
      images.set(ref, { data: block.data, mimeType: String(block.mimeType) });
      return { type: 'image', ref } satisfies ImageStub;
    }
    // Signatures are opaque base64; the validator restores thinking blocks verbatim.
    if (block.type === 'thinking' && 'thinkingSignature' in block) {
      const { thinkingSignature: _signature, ...rest } = block;
      return rest as MirrorBlock;
    }
    return { ...block };
  });
}

/** Rough per-item token estimate: chars/4, images ~1500. */
export function estimateTokens(content: MirrorContent): number {
  if (typeof content === 'string') return Math.ceil(content.length / 4);
  let chars = 0;
  let images = 0;
  for (const block of content) {
    if (block.type === 'image') images += 1;
    else if (typeof block.text === 'string') chars += block.text.length;
    else if (typeof block.thinking === 'string') chars += block.thinking.length;
    else if (block.type === 'toolCall') chars += String(block.name ?? '').length + JSON.stringify(block.arguments ?? {}).length;
    else chars += JSON.stringify(block).length;
  }
  return Math.ceil(chars / 4) + images * IMAGE_TOKENS;
}

/** Convert one projected entry to a mirror item, or undefined when it is not editable or omitted. */
function toItem(projected: ProjectedSessionEntry, images: Map<string, ImageData>): MirrorItem | undefined {
  const { sourceEntry, messages } = projected;
  if (messages.length !== 1) return undefined;
  const message = messages[0] as { role: string } & Record<string, unknown>;
  const id = sourceEntry.id;

  if (sourceEntry.type === 'custom_message' && message.role === 'custom') {
    const content = stubContent(message.content, images);
    return { id, role: 'custom_message', customType: String(message.customType), tokens: estimateTokens(content), content };
  }
  if (sourceEntry.type !== 'message') return undefined;

  switch (message.role) {
    case 'user':
    case 'assistant': {
      const content = stubContent(message.content, images);
      return { id, role: message.role, tokens: estimateTokens(content), content };
    }
    case 'toolResult': {
      const content = stubContent(message.content, images);
      return {
        id,
        role: 'toolResult',
        toolCallId: String(message.toolCallId),
        toolName: String(message.toolName),
        tokens: estimateTokens(content),
        content,
      };
    }
    default:
      return undefined;
  }
}

/** Build the mirror document from projected entries. Image data goes to the returned map, never the file. */
export function buildMirror(
  entries: readonly ProjectedSessionEntry[],
  meter?: MirrorMeter
): { file: MirrorFile; images: Map<string, ImageData> } {
  const images = new Map<string, ImageData>();
  const items: MirrorItem[] = [];
  for (const entry of entries) {
    const item = toItem(entry, images);
    if (item) items.push(item);
  }
  return { file: meter ? { meter, items } : { items }, images };
}

export function serializeMirror(file: MirrorFile): string {
  // Literal block scalars keep multi-line text unescaped.
  return stringifyYaml(file, { blockQuote: 'literal', lineWidth: 0, aliasDuplicateObjects: false });
}

/** Write the mirror atomically and return the state needed to detect later edits. */
export function writeMirror(path: string, file: MirrorFile, images: Map<string, ImageData>): MirrorState {
  const text = serializeMirror(file);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
  const ids = new Set<string>();
  for (const item of file.items) if (item.id) ids.add(item.id);
  return { path, sha: sha256(text), ids, items: file.items, images };
}

function fail(message: string): never {
  throw new Error(`context.yaml: ${message}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseContent(value: unknown, where: string): MirrorContent {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) fail(`${where}.content must be a string or an array`);
  return value.map((block, i) => {
    if (!isRecord(block) || typeof block.type !== 'string') fail(`${where}.content[${i}] needs a string "type"`);
    if (block.type === 'image' && typeof block.ref !== 'string') fail(`${where}.content[${i}] image needs a "ref"`);
    return block as MirrorBlock;
  });
}

function optionalString(record: Record<string, unknown>, key: string, where: string): string | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') fail(`${where}.${key} must be a string`);
  return value;
}

/** Parse and structurally validate mirror text. Throws with the offending item's location. */
export function parseMirror(text: string): MirrorFile {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (error) {
    fail(`invalid YAML (${(error as Error).message.split('\n')[0]})`);
  }
  if (!isRecord(raw) || !Array.isArray(raw.items)) fail('expected an object with an "items" array');

  const items = raw.items.map((value, i): MirrorItem => {
    const where = `items[${i}]`;
    if (!isRecord(value)) fail(`${where} must be an object`);
    const role = value.role;
    if (typeof role !== 'string' || !(ROLES as readonly string[]).includes(role)) {
      fail(`${where}.role must be one of: ${ROLES.join(', ')}`);
    }
    const item: MirrorItem = { role: role as MirrorRole, content: parseContent(value.content, where) };
    const id = optionalString(value, 'id', where);
    if (id !== undefined) item.id = id;
    for (const key of ['toolCallId', 'toolName', 'customType'] as const) {
      const field = optionalString(value, key, where);
      if (field !== undefined) item[key] = field;
    }
    if (typeof value.tokens === 'number') item.tokens = value.tokens;
    return item;
  });

  const file: MirrorFile = { items };
  if (isRecord(raw.meter)) file.meter = raw.meter as unknown as MirrorMeter;
  return file;
}

/** Read the mirror; `sha` lets callers compare against the last written state. */
export function readMirror(path: string): { sha: string; file: MirrorFile } {
  const text = readFileSync(path, 'utf8');
  return { sha: sha256(text), file: parseMirror(text) };
}

/** Resolve image stubs back to full image blocks. Unknown refs throw. */
export function resolveImages(content: MirrorContent, images: Map<string, ImageData>): unknown {
  if (typeof content === 'string') return content;
  return content.map((block) => {
    if (block.type !== 'image') return block;
    const ref = String(block.ref);
    const image = images.get(ref);
    if (!image) fail(`unknown image ref ${ref}`);
    return { type: 'image', data: image.data, mimeType: image.mimeType };
  });
}
