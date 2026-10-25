import { test } from 'node:test';
import assert from 'node:assert/strict';
import { exemptPaths } from '../src/pipeline/envelope.ts';

const plan = { filesToChange: [{ path: '.github/workflows/ci.yml' }, { path: 'src/a.ts' }] };

test('protected-file exemption applies only to an individual human approval', () => {
  assert.deepEqual(exemptPaths({ approvedBy: 'human' }, plan).paths, ['.github/workflows/ci.yml', 'src/a.ts']);
  assert.deepEqual(exemptPaths({ approvedBy: 'human', approvedBulk: true }, plan).paths, []);
  assert.deepEqual(exemptPaths({ approvedBy: 'auto' }, plan).paths, []);
  assert.deepEqual(exemptPaths({}, plan).paths, []);
  // a person's individual approval never needs the notes exemption; without a context there is none
  assert.equal(exemptPaths({ approvedBy: 'human' }, plan, { active: () => true }).notes, null);
  assert.equal(exemptPaths({ approvedBy: 'auto' }, plan).notes, null);
  assert.deepEqual(exemptPaths({ approvedBy: 'auto' }, plan, { active: () => true }).notes?.listed, ['.github/workflows/ci.yml', 'src/a.ts']);
});
