import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDatabase } from '../src/config/database';
import { readSettings } from '../src/config/environment';
import { assertCurrentSchema, SchemaReadinessError } from '../src/config/schemaReadiness';

test('the newest ledger entry alone cannot make a partially migrated schema ready', async t => {
  const db = createDatabase(readSettings({}).database);
  t.after(() => db.close());
  t.mock.method(db, 'query', async () => [{ version: '019-operations' }]);
  await assert.rejects(assertCurrentSchema(db), SchemaReadinessError);
});

test('a completed migration ledger can contain a newer entry during rollback', async t => {
  const db = createDatabase(readSettings({}).database);
  t.after(() => db.close());
  const versions = [
    '001-initial-identity', '002-admin-session-scope', '003-education-organization', '004-centralized-media',
    '005-course-learning', '006-learning-media', '007-digital-library', '008-quizzes', '009-discovery',
    '010-certificates', '011-homepage', '012-staff', '013-curriculum-authoring', '015-corrections',
    '016-course-collections', '017-certificate-management', '018-learning-media-alt-text', '019-operations',
    '020-future-compatible-migration',
  ];
  const query = t.mock.method(db, 'query', async () => versions.map(version => ({ version })));
  await assertCurrentSchema(db);
  versions.splice(8, 1);
  await assert.rejects(assertCurrentSchema(db), SchemaReadinessError);
  assert.equal(query.mock.callCount(), 2);
});
