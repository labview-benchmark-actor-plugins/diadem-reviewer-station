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

test('JSON Schema numeric equality treats negative zero as zero in nested values', () => {
  const source = readFileSync(join(FIXTURES, 'local-private-unread.json'), 'utf8');
  const text = source.replace(
    '"distribution": { "L0": 0, "L1": 0, "L2": 0, "L3": 0, "L4": 0 }',
    '"distribution": { "L0": -0, "L1": 0, "L2": 0, "L3": 0, "L4": 0 }',
  );
  assert.notEqual(text, source);
  assert.equal(validateRequirementsSnapshot(JSON.parse(text)), null);
});

test('a deeply nested invalid TestID reports its JSON path without overflowing', () => {
  const source = readFileSync(join(FIXTURES, 'public.json'), 'utf8');
  const nested = `${'['.repeat(100_000)}"T-001"${']'.repeat(100_000)}`;
  const text = source.replace('"testIds": ["T-001"]', `"testIds": [${nested}]`);
  assert.notEqual(text, source);
  const snapshot = JSON.parse(text);
  assert.equal(
    validateRequirementsSnapshot(snapshot),
    '$.members[0].rows[0].testIds[0]: does not match ecosystem-requirements@1',
  );
});

const conditionalCases = [
  ['public scope excludes private members', 'local-private-unread.json', (s) => { s.scope = 'public'; }, '$.members[0].visibility'],
  ['unknown state needs a reason', 'local-private-unread.json', (s) => { delete s.members[1].stateReason; }, '$.members[1].stateReason'],
  ['unknown state needs UNKNOWN level', 'local-private-unread.json', (s) => { s.members[1].level = 'L0'; }, '$.members[1].level'],
  ['unknown state has no rows', 'local-private-unread.json', (s) => { s.members[1].rows = [{ id: 'TEST-1', status: '', normalized: 'other', testIds: [] }]; }, '$.members[1].rows[0]'],
  ['unknown state has no API', 'local-private-unread.json', (s) => { s.members[1].api = s.members[0].api; }, '$.members[1].api[0]'],
  ['unknown state has zero distribution', 'local-private-unread.json', (s) => { s.members[1].distribution.L0 = 1; }, '$.members[1].distribution'],
  ['unknown state without commit has no tables', 'local-private-unread.json', (s) => { s.members[1].tables = [{ path: 'requirements.csv', format: 'csv' }]; }, '$.members[1].tables[0]'],
  ['unknown state without commit has unknown CI', 'local-private-unread.json', (s) => { s.members[1].ci.state = 'passed'; }, '$.members[1].ci.state'],
  ['unknown state without commit has no check runs', 'local-private-unread.json', (s) => { s.members[1].ci.checkRuns = 1; }, '$.members[1].ci.checkRuns'],
  ['unknown state without commit has unknown ALW', 'local-private-unread.json', (s) => { s.members[1].alw.conclusion = 'success'; }, '$.members[1].alw.conclusion'],
  ['known state needs a commit', 'public.json', (s) => { delete s.members[0].commit; }, '$.members[0].commit'],
  ['known state has no state reason', 'public.json', (s) => { s.members[0].stateReason = 'reason'; }, '$.members[0].stateReason'],
  ['UNKNOWN level needs a reason', 'public.json', (s) => { delete s.members[5].levelReason; }, '$.members[5].levelReason'],
  ['known level has no level reason', 'public.json', (s) => { s.members[0].levelReason = 'reason'; }, '$.members[0].levelReason'],
  ['L4 label is audited', 'public.json', (s) => { s.members[4].label = 'heuristic'; }, '$.members[4].label'],
  ['other level label is heuristic', 'public.json', (s) => { s.members[0].label = 'audited'; }, '$.members[0].label'],
  ['private API omits names', 'local-private-unread.json', (s) => { s.members[0].api[0].name = 'private'; }, '$.members[0].api[0].name'],
];

for (const [label, fixture, mutate, path] of conditionalCases) {
  test(`conditional: ${label}`, () => {
    const snapshot = JSON.parse(readFileSync(join(FIXTURES, fixture), 'utf8'));
    mutate(snapshot);
    assert.equal(validateRequirementsSnapshot(snapshot), `${path}: does not match ecosystem-requirements@1`);
  });
}
