import { existsSync, readFileSync } from 'fs';
import { homedir } from 'os';
import { fileURLToPath } from 'url';
import { dirname, join, resolve } from 'path';

export type CompactionMode = 'off' | 'pi';
export type MeterMode = 'persist' | 'latest' | 'off';

export interface PiContextConfig {
  enabled: boolean;
  compaction: CompactionMode;
  meter: MeterMode;
  /** Mirror directory override; empty means the default agent-dir location. */
  path: string;
  tool: boolean;
}

const COMPACTION_MODES: readonly CompactionMode[] = ['off', 'pi'];
const METER_MODES: readonly MeterMode[] = ['persist', 'latest', 'off'];

export function defaultConfig(): PiContextConfig {
  return {
    enabled: true,
    compaction: 'off',
    meter: 'persist',
    path: '',
    tool: false,
  };
}

export function agentDir(): string {
  const configured = process.env.PI_CODING_AGENT_DIR;
  return configured
    ? configured.replace(/^~(?=$|[\\/])/, homedir())
    : join(homedir(), '.pi', 'agent');
}

export function userConfigPath(): string {
  return join(agentDir(), 'pi-context', 'config.toml');
}

export function bundledConfigPath(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), '..', 'config.toml');
}

/** Strip a trailing `# comment` that is outside a quoted string. */
function stripComment(line: string): string {
  let inString = false;
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i];
    if (inString && char === '\\') {
      i += 1;
      continue;
    }
    if (char === '"') inString = !inString;
    else if (char === '#' && !inString) return line.slice(0, i);
  }
  return line;
}

function parseValue(raw: string): string | boolean {
  const trimmed = raw.trim();
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return JSON.parse(trimmed) as string;
  }
  throw new Error(`Unsupported TOML value: ${raw}`);
}

function expectBoolean(key: string, value: string | boolean): boolean {
  if (typeof value !== 'boolean') throw new Error(`${key} must be a boolean`);
  return value;
}

function expectOneOf<T extends string>(key: string, value: string | boolean, options: readonly T[]): T {
  if (typeof value !== 'string' || !(options as readonly string[]).includes(value)) {
    throw new Error(`${key} must be one of: ${options.join(', ')}`);
  }
  return value as T;
}

export function parseConfigToml(source: string): PiContextConfig {
  const config = defaultConfig();
  for (const rawLine of source.split(/\r?\n/)) {
    const line = stripComment(rawLine).trim();
    if (!line) continue;

    const match = /^(?<key>[A-Za-z0-9_]+)\s*=\s*(?<value>.+)$/.exec(line);
    if (!match?.groups) throw new Error(`Unsupported TOML line: ${rawLine}`);
    const { key } = match.groups;
    const value = parseValue(match.groups.value);

    switch (key) {
      case 'enabled':
        config.enabled = expectBoolean(key, value);
        break;
      case 'tool':
        config.tool = expectBoolean(key, value);
        break;
      case 'compaction':
        config.compaction = expectOneOf(key, value, COMPACTION_MODES);
        break;
      case 'meter':
        config.meter = expectOneOf(key, value, METER_MODES);
        break;
      case 'path':
        if (typeof value !== 'string') throw new Error('path must be a string');
        config.path = value;
        break;
      default:
        throw new Error(`Unsupported config key: ${key}`);
    }
  }
  return config;
}

export function loadConfig(paths: readonly string[] = [userConfigPath(), bundledConfigPath()]): PiContextConfig {
  for (const path of paths) {
    try {
      if (existsSync(path)) return parseConfigToml(readFileSync(path, 'utf8'));
    } catch {
      // Try the next config source before falling back to built-in defaults.
    }
  }
  return defaultConfig();
}

export const config = loadConfig();
