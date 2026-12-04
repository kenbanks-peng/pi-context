import { expect, test } from 'bun:test';

import extension from '../index.ts';

test('extension exports a factory', () => {
  expect(typeof extension).toBe('function');
});
