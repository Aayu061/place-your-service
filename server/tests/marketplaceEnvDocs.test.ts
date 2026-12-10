import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

// S14 F1: MARKETPLACE_ENABLED must be documented OFF, and the deploy file must never set it.
const here = dirname(fileURLToPath(import.meta.url));
const envExample = readFileSync(resolve(here, '../.env.example'), 'utf8');
const renderYaml = readFileSync(resolve(here, '../../render.yaml'), 'utf8');

describe('MARKETPLACE_ENABLED deployment docs', () => {
  it('.env.example lists it exactly once, set to false', () => {
    const lines = envExample.split(/\r?\n/).filter((l) => /^\s*MARKETPLACE_ENABLED\s*=/.test(l));
    expect(lines).toEqual(['MARKETPLACE_ENABLED=false']);
  });

  it('render.yaml declares it once with sync: false and no value', () => {
    const lines = renderYaml.split(/\r?\n/);
    const idx = lines.map((l, i) => (/^\s*- key: MARKETPLACE_ENABLED\s*$/.test(l) ? i : -1)).filter((i) => i >= 0);
    expect(idx).toHaveLength(1);
    expect(lines[idx[0] + 1].trim()).toBe('sync: false');
    // The entry has only `key` and `sync`: no `value:` that could switch it on at deploy time.
    const next = lines[idx[0] + 2] ?? '';
    expect(next).not.toMatch(/^\s*value:/);
  });
});
