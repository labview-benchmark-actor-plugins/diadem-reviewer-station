import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { assertSupportedRequirementsSchema, validateRequirementsSnapshot } from '../src/requirements-schema.mjs';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'requirements');
const fixtures = ['public.json', 'local-private-unread.json'];

test('the vendored schema uses only implemented validation keywords', () => {
  assert.deepEqual(assertSupportedRequirementsSchema(), [
    '$defs', '$ref', 'additionalProperties', 'allOf', 'const', 'else', 'enum', 'if', 'items', 'maxLength',
    'minLength', 'minimum', 'pattern', 'properties', 'required', 'then', 'type', 'uniqueItems',
  ]);
});

for (const fixture of fixtures) {
  test(`${fixture} validates against ecosystem-requirements@1`, () => {
    const snapshot = JSON.parse(readFileSync(join(FIXTURES, fixture), 'utf8'));
    assert.equal(validateRequirementsSnapshot(snapshot), null);
  });
}

test('the schema validator reports the first failing JSON path', () => {
  const snapshot = JSON.parse(readFileSync(join(FIXTURES, 'public.json'), 'utf8'));
  snapshot.members[0].level = 'L9';
  assert.equal(validateRequirementsSnapshot(snapshot), '$.members[0].level: does not match ecosystem-requirements@1');
});
