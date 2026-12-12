import { isUtf8 } from 'node:buffer';
import { constants } from 'node:fs';
import { open, unlink } from 'node:fs/promises';
import path from 'node:path';
import pino from 'pino';
import { ConnectionAcquireTimeoutError, ConnectionError, DatabaseError } from 'sequelize';
import { createDatabase } from '../config/database';
import { loadSettings, projectRoot } from '../config/environment';
import { assertCurrentSchema, SchemaReadinessError } from '../config/schemaReadiness';
import { isStrongPassword, isValidLogin, normalizeLogin } from '../modules/auth/credentials';
import { hashPassword } from '../modules/auth/passwords';
import { EducationMigrationError, migrateEducation } from '../modules/education/migration';
import { MediaMigrationError, migrateMedia } from '../modules/media/migration';
import { CourseMigrationError, migrateCourses } from '../modules/courses/migration';
import { LearningMediaMigrationError, migrateLearningMedia } from '../modules/learning-media/migration';
import { LearningMediaAltMigrationError, migrateLearningMediaAltText } from '../modules/learning-media/altMigration';
import { BookMigrationError, migrateBooks } from '../modules/books/migration';
import { QuizMigrationError, migrateQuizzes } from '../modules/quizzes/migration';
import { DiscoveryMigrationError, migrateCollections, migrateDiscovery } from '../modules/discovery/migration';
import { CertificateMigrationError, migrateCertificates } from '../modules/certificates/migration';
import { migrateCertificateManagement } from '../modules/certificates/management';
import { CorrectionMigrationError, migrateCorrections } from '../modules/corrections/migration';
import { StaffMigrationError, migrateStaff } from '../modules/staff/migration';
import { migrateOperations, OperationsMigrationError } from '../modules/operations/migration';
import { CurriculumAuthoringMigrationError, migrateCurriculumAuthoring } from '../modules/courses/authoringMigration';
import { HomepageMigrationError, migrateHomepage } from '../modules/homepage/migration';
import { IdentityMigrationError, migrateIdentity } from './migration';
import {
  AdministratorAlreadyInitializedError, AdministratorUnavailableError, createIdentityStore,
  DuplicateLoginError, IdentitySchemaUnavailableError,
} from './store';

class CommandError extends Error {}

const adminBootstrapFile = path.join(projectRoot, '.env.admin-bootstrap');

const databaseHints = new Map([
  ['ER_ACCESS_DENIED_ERROR', 'Check DB_USER and DB_PASSWORD and confirm the hosting database accepts that user.'],
  ['ER_DBACCESS_DENIED_ERROR', 'Assign the configured user to the database in cPanel and check its grants.'],
  ['ER_BAD_DB_ERROR', 'Check DB_NAME against the full database name shown in cPanel.'],
  ['AUTH_SWITCH_PLUGIN_ERROR', 'Ask the hosting provider which authentication plugin the database user uses.'],
  ['ER_TABLEACCESS_DENIED_ERROR', 'Check the database user has the table privileges required for this command.'],
  ['ER_SPECIFIC_ACCESS_DENIED_ERROR', 'Check the database user has the privileges required for this command.'],
  ['ER_TOO_MANY_USER_CONNECTIONS', 'Allow at least two database connections for migrations or retry when connections are available.'],
  ['ER_USER_LIMIT_REACHED', 'Check the hosting database connection and query limits.'],
  ['ECONNREFUSED', 'Check DB_HOST and DB_PORT and confirm MySQL accepts TCP connections there.'],
  ['ENOTFOUND', 'Check the database hostname in DB_HOST.'],
  ['ETIMEDOUT', 'Check the database address, port and hosting service connectivity.'],
  ['ER_PARSE_ERROR', 'Confirm the hosting database engine and version support the migration SQL.'],
  ['ER_UNKNOWN_COLLATION', 'Confirm the hosting database supports the migration collations.'],
  ['ER_CANT_CREATE_TABLE', 'Check InnoDB support and the existing schema before retrying.'],
]);

function databaseErrorMessage(error: unknown): string | undefined {
  if (error instanceof ConnectionAcquireTimeoutError) {
    return 'The database did not provide a connection in time. Check connectivity and connection limits.';
  }
  if (!(error instanceof ConnectionError || error instanceof DatabaseError)) return undefined;

  const cause = error.original;
  const code = cause && 'code' in cause ? cause.code : undefined;
  if (typeof code === 'string') {
    const hint = databaseHints.get(code);
    if (hint) return `Database command failed (${code}). ${hint}`;
  }
  const number = cause && 'errno' in cause ? cause.errno : undefined;
  if (typeof number === 'number' && Number.isSafeInteger(number)) {
    return `The database rejected this operation (error ${number}). Review the database engine, grants and schema.`;
  }
  return error instanceof ConnectionError
    ? 'The database connection failed. Check the database address, credentials and hosting limits.'
    : 'The database rejected this operation. Review the database engine, grants and schema.';
}

async function readPassword() {
  if (process.stdin.isTTY) {
    throw new CommandError('Provide the password on standard input from a source that does not echo it.');
  }
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    const data = Buffer.from(chunk);
    length += data.length;
    if (length > 1024) throw new CommandError('The supplied password is too long.');
    chunks.push(data);
  }
  const input = Buffer.concat(chunks);
  if (!isUtf8(input)) throw new CommandError('The supplied password must use valid UTF-8.');
  return input.toString('utf8').replace(/\r?\n$/, '');
}

async function readCpanelCredentials() {
  const windows = process.platform === 'win32';
  const flags = constants.O_RDONLY | (windows ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const file = await open(adminBootstrapFile, flags).catch(() => {
    throw new CommandError('Create .env.admin-bootstrap beside app.js as a private regular file.');
  });
  try {
    const status = await file.stat();
    if (!status.isFile() || (!windows && (status.mode & 0o077) !== 0)) {
      throw new CommandError('Set .env.admin-bootstrap to owner-only file permissions (0600).');
    }
    const buffer = Buffer.alloc(1025);
    const { bytesRead } = await file.read(buffer);
    const input = buffer.subarray(0, bytesRead);
    if (bytesRead > 1024 || !isUtf8(input)) {
      throw new CommandError('Use a short UTF-8 text file for .env.admin-bootstrap.');
    }
    const [username, password, ...extra] = input.toString('utf8').replace(/\r?\n$/, '').split(/\r?\n/);
    if (!username || password === undefined || extra.length) {
      throw new CommandError('Put the administrator username and passphrase on two separate lines in .env.admin-bootstrap.');
    }
    return { username, password };
  } finally {
    await file.close();
  }
}

async function run(args: string[]) {
  const [command, name, ...remaining] = args;
  const cpanelBootstrap = command === 'bootstrap-cpanel';
  const requiresLogin = command === 'bootstrap' || command === 'recover';
  const takesNoArguments = cpanelBootstrap || command === 'migrate' || command === 'purge-sessions';
  if (remaining.length || (requiresLogin ? !name : (!takesNoArguments || name !== undefined))) {
    throw new CommandError('Use migrate, bootstrap USERNAME, bootstrap-cpanel, recover USERNAME, or purge-sessions.');
  }

  const credentials = cpanelBootstrap ? await readCpanelCredentials() : undefined;
  const username = credentials?.username ?? name ?? '';
  let passwordHash = '';
  if (requiresLogin || cpanelBootstrap) {
    if (!isValidLogin(username)) throw new CommandError('The username does not satisfy the account username policy.');
    const password = credentials?.password ?? await readPassword();
    if (!isStrongPassword(password)) throw new CommandError('The password does not satisfy the account password policy.');
    passwordHash = await hashPassword(password);
  }
  const login = normalizeLogin(username);
  const settings = loadSettings();
  if (cpanelBootstrap && settings.environment !== 'production') {
    throw new CommandError('Set the cPanel application mode to Production before running auth:bootstrap:cpanel.');
  }
  const db = createDatabase(settings.database);
  const logger = pino({ level: settings.logLevel, base: undefined }, process.stderr);
  try {
    if (command === 'migrate') {
      console.log(await migrateIdentity(db) ? 'Identity migration applied.' : 'Identity schema is current.');
      console.log(await migrateEducation(db) ? 'Education migration applied.' : 'Education schema is current.');
      console.log(await migrateMedia(db) ? 'Media migration applied.' : 'Media schema is current.');
      console.log(await migrateCourses(db) ? 'Course migration applied.' : 'Course schema is current.');
      console.log(await migrateLearningMedia(db) ? 'Learning media migration applied.' : 'Learning media schema is current.');
      console.log(await migrateBooks(db) ? 'Book migration applied.' : 'Book schema is current.');
      console.log(await migrateQuizzes(db) ? 'Quiz migration applied.' : 'Quiz schema is current.');
      console.log(await migrateDiscovery(db) ? 'Discovery migration applied.' : 'Discovery schema is current.');
      console.log(await migrateCertificates(db) ? 'Certificate migration applied.' : 'Certificate schema is current.');
      console.log(await migrateHomepage(db) ? 'Homepage migration applied.' : 'Homepage schema is current.');
      console.log(await migrateStaff(db) ? 'Staff migration applied.' : 'Staff schema is current.');
      console.log(await migrateCurriculumAuthoring(db) ? 'Curriculum authoring migration applied.' : 'Curriculum authoring schema is current.');
      console.log(await migrateCorrections(db) ? 'Correction migration applied.' : 'Correction schema is current.');
      console.log(await migrateCollections(db) ? 'Collection migration applied.' : 'Collection schema is current.');
      console.log(await migrateCertificateManagement(db) ? 'Certificate management migration applied.' : 'Certificate management schema is current.');
      console.log(await migrateLearningMediaAltText(db) ? 'Illustration descriptions migration applied.' : 'Illustration descriptions schema is current.');
      console.log(await migrateOperations(db) ? 'Operations migration applied.' : 'Operations schema is current.');
      await assertCurrentSchema(db);
      return;
    }
    const store = createIdentityStore(db);
    if (command === 'bootstrap' || cpanelBootstrap) {
      const account = await store.bootstrapAdministrator(login, passwordHash);
      logger.info({ event: 'admin_initialized', targetId: account.id, result: 'success' });
      console.log('Super administrator initialized.');
      if (cpanelBootstrap) {
        await unlink(adminBootstrapFile).catch(() => {
          console.error('Remove .env.admin-bootstrap manually from the private application folder.');
        });
      }
    } else if (command === 'recover') {
      const { userId, revoked } = await store.recoverAdministrator(login, passwordHash);
      logger.info({ event: 'admin_password_recovered', targetId: userId, revoked, result: 'success' });
      console.log('Administrator password reset. Revoked sessions:', revoked);
    } else {
      console.log('Expired sessions removed:', await store.purgeExpiredSessions());
    }
  } finally {
    await db.close();
  }
}

void run(process.argv.slice(2)).catch(error => {
  if (error instanceof CommandError || error instanceof AdministratorAlreadyInitializedError ||
      error instanceof AdministratorUnavailableError || error instanceof DuplicateLoginError ||
      error instanceof IdentitySchemaUnavailableError || error instanceof IdentityMigrationError ||
      error instanceof EducationMigrationError || error instanceof MediaMigrationError ||
      error instanceof CourseMigrationError || error instanceof LearningMediaMigrationError || error instanceof BookMigrationError ||
      error instanceof QuizMigrationError || error instanceof DiscoveryMigrationError || error instanceof CertificateMigrationError ||
      error instanceof HomepageMigrationError || error instanceof CorrectionMigrationError ||
      error instanceof StaffMigrationError || error instanceof CurriculumAuthoringMigrationError ||
      error instanceof LearningMediaAltMigrationError || error instanceof OperationsMigrationError ||
      error instanceof SchemaReadinessError) {
    console.error(error.message);
  } else if (error instanceof Error &&
      /^(Invalid environment settings:|Unable to read the project environment file)/.test(error.message)) {
    console.error(error.message);
  } else {
    console.error(databaseErrorMessage(error) ?? 'Identity command failed. Check the database connection, permissions, and migration status.');
  }
  process.exitCode = 1;
});
