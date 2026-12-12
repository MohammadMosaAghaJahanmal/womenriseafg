import { QueryTypes, type Sequelize } from 'sequelize';

// Add each new migration's ledger entry here when adding it to the migration CLI.
const requiredVersions = [
  '001-initial-identity',
  '002-admin-session-scope',
  '003-education-organization',
  '004-centralized-media',
  '005-course-learning',
  '006-learning-media',
  '007-digital-library',
  '008-quizzes',
  '009-discovery',
  '010-certificates',
  '011-homepage',
  '012-staff',
  '013-curriculum-authoring',
  '015-corrections',
  '016-course-collections',
  '017-certificate-management',
  '018-learning-media-alt-text',
  '019-operations',
];

export class SchemaReadinessError extends Error {}

export async function assertCurrentSchema(db: Pick<Sequelize, 'query'>) {
  const rows = await db.query<{ version: string }>('SELECT version FROM identity_schema_migrations',
    { type: QueryTypes.SELECT });
  const applied = new Set(rows.map(row => row.version));
  if (requiredVersions.some(version => !applied.has(version))) {
    throw new SchemaReadinessError('Required database migrations are missing. Run npm run db:migrate.');
  }
}
