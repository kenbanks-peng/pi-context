import { describe, expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { bundledConfigPath, defaultConfig, loadConfig, parseConfigToml } from '../src/config.ts';

describe('config', () => {
  test('bundled config.toml matches defaults', () => {
    expect(loadConfig([bundledConfigPath()])).toEqual(defaultConfig());
  });

  test('parses all keys with comments', () => {
    const parsed = parseConfigToml(
      [
        '# header',
        'enabled = false',
        'compaction = "pi"   # keep pi compaction',
        'meter = "latest"',
        'path = "/tmp/a#b"',
        'tool = true',
      ].join('\n')
    );
    expect(parsed).toEqual({
      enabled: false,
      compaction: 'pi',
      meter: 'latest',
      path: '/tmp/a#b',
      tool: true,
    });
  });

  test('rejects invalid values and unknown keys', () => {
    expect(() => parseConfigToml('meter = "sometimes"')).toThrow();
    expect(() => parseConfigToml('compaction = true')).toThrow();
    expect(() => parseConfigToml('enabled = "yes"')).toThrow();
    expect(() => parseConfigToml('bogus = true')).toThrow();
  });

  test('loadConfig falls through invalid files to defaults', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pi-context-'));
    const bad = join(dir, 'bad.toml');
    writeFileSync(bad, 'meter = 1');
    expect(loadConfig([bad, join(dir, 'missing.toml')])).toEqual(defaultConfig());
  });
});
