import test from 'node:test';
import assert from 'node:assert/strict';
import { assignKeys, cleanDeps, queueOrder, type PlannedTask } from '../src/plan.ts';

const t = (key: string, after: string[] = []): PlannedTask =>
  ({ key, title: key, repo: null, deliverable: 'branch', spec: '', personas: [], web: false, after });

test('cleanDeps drops unknown, self and duplicate deps', () => {
  const out = cleanDeps([t('a', ['a', 'zz', 'b', 'b']), t('b')]);
  assert.deepEqual(out.map((x) => x.after), [['b'], []]);
});

test('cleanDeps breaks cycles', () => {
  const out = cleanDeps([t('a', ['b']), t('b', ['c']), t('c', ['a'])]);
  assert.deepEqual(out.map((x) => x.after), [['b'], ['c'], []]);
});

test('queueOrder puts dependencies first and keeps order otherwise', () => {
  assert.deepEqual(queueOrder([t('a', ['c']), t('b'), t('c')]).map((x) => x.key), ['b', 'c', 'a']);
  assert.deepEqual(queueOrder([t('a'), t('b'), t('c')]).map((x) => x.key), ['a', 'b', 'c']);
  assert.deepEqual(queueOrder([t('a', ['b']), t('b', ['a'])]).map((x) => x.key).sort(), ['a', 'b']);
});

test('assignKeys keeps good keys and fixes missing or duplicate ones', () => {
  assert.deepEqual(assignKeys([{ key: 't1' }, { key: 't1' }, {}, { key: 'bad key!' }]).map((x) => x.key), ['t1', 't2', 't3', 't4']);
  assert.deepEqual(assignKeys([{ key: 'api' }, { key: 'ui' }]).map((x) => x.key), ['api', 'ui']);
});
