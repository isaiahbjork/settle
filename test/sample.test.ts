import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { sampleFiles } from '../src/sample/generate.js';
import { ROOT } from './helpers.js';

describe('sample data', () => {
  it('is exactly what the seeded generator writes', () => {
    for (const [file, text] of sampleFiles()) {
      expect(readFileSync(join(ROOT, 'data', 'sample', file), 'utf8'), file).toBe(text);
    }
  });
});
