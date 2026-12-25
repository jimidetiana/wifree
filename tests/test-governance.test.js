import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import { moduleTests } from '../scripts/run-module-tests.mjs';

test('run-module-tests.mjs maps every test file and references only existing files', () => {
  const allTestFiles = readdirSync(new URL('.', import.meta.url))
    .filter((name) => name.endsWith('.test.js'))
    .map((name) => 'tests/' + name)
    .sort();
  const mapped = new Set(Object.values(moduleTests).flat());

  const unmapped = allTestFiles.filter((file) => !mapped.has(file));
  assert.deepEqual(unmapped, [], 'unmapped test files in scripts/run-module-tests.mjs');

  const missing = [...mapped].filter((file) => !existsSync(new URL('../' + file, import.meta.url)));
  assert.deepEqual(missing, [], 'missing test files referenced in scripts/run-module-tests.mjs');
});
