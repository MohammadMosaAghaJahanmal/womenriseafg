import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const require = createRequire(import.meta.url);
const releaseFiles = ['app.js', 'package-lock.json', '.env.example', 'docs/DEPLOYMENT.md', 'docs/PRIVACY-OPERATIONS.md'];
const workspaceManifests = ['package.json', 'client/package.json', 'server/package.json'];

function build(workspace, output) {
  execFileSync(process.execPath, [process.env.npm_execpath, 'run', 'build', '--workspace',
    '@womenriseafg/' + workspace, '--', '--outDir', output], { cwd: root, stdio: 'inherit' });
}

async function copyToRelease(from, release, relative) {
  const destination = path.join(release, relative);
  await mkdir(path.dirname(destination), { recursive: true });
  await copyFile(from, destination);
}

async function copyClientBuild(buildDirectory, release, isPublicAsset) {
  const entries = await readdir(buildDirectory, { recursive: true, withFileTypes: true });
  const files = new Set();
  for (const entry of entries) {
    if (entry.isDirectory()) continue;
    const relative = path.relative(buildDirectory, path.join(entry.parentPath, entry.name)).split(path.sep).join('/');
    if (relative === '.vite/manifest.json') continue;
    if (!entry.isFile()) throw new Error('Unexpected non-file in client build: ' + relative);
    files.add(relative);
  }
  for (const needed of ['index.html', 'sw.js', 'manifest.webmanifest', 'offline.html']) {
    if (!files.has(needed)) throw new Error('Missing client build file: ' + needed);
  }
  for (const relative of files) {
    const original = relative.replace(/\.(?:gz|br)$/, '');
    if (!files.has(original) || !isPublicAsset(original)) throw new Error('Unexpected client build file: ' + relative);
    await copyToRelease(path.join(buildDirectory, relative), release, path.join('client', 'dist', relative));
  }
}

async function writeRuntimeManifest(release) {
  const project = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
  const server = JSON.parse(await readFile(path.join(root, 'server/package.json'), 'utf8'));
  const lockFile = path.join(release, 'package-lock.json');
  const sourceLock = JSON.parse(await readFile(lockFile, 'utf8'));
  const runtimeScripts = ['start', 'db:migrate', 'auth:bootstrap', 'auth:bootstrap:cpanel', 'auth:recover', 'auth:purge-sessions'];
  const manifest = {
    name: project.name,
    version: project.version,
    private: true,
    type: server.type,
    engines: project.engines,
    packageManager: project.packageManager,
    scripts: Object.fromEntries(runtimeScripts.map(script => [script, project.scripts[script]])),
    dependencies: server.dependencies,
    overrides: { sequelize: project.overrides.sequelize },
  };
  await writeFile(path.join(release, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');

  // Use the source lock as npm's input so packaging never selects newer runtime dependencies.
  execFileSync(process.execPath, [
    process.env.npm_execpath, 'install', '--package-lock-only', '--omit=dev', '--ignore-scripts',
    '--offline', '--no-audit', '--no-fund',
  ], { cwd: release, stdio: 'inherit' });
  const runtimeLock = JSON.parse(await readFile(lockFile, 'utf8'));
  const packageId = entry => `${entry.resolved} ${entry.integrity}`;
  const lockedArtifacts = new Set(Object.values(sourceLock.packages).filter(entry => entry.integrity).map(packageId));
  for (const [location, entry] of Object.entries(runtimeLock.packages)) {
    if (!location) continue;
    if (entry.dev || !location.startsWith('node_modules/') || !lockedArtifacts.has(packageId(entry))) {
      throw new Error('Unexpected dependency in the runtime lock: ' + location);
    }
  }
}

function packRelease(release, archive, zip) {
  if (zip && process.platform !== 'win32') {
    execFileSync('zip', ['-q', '-r', archive, '.'], { cwd: release, stdio: 'inherit' });
  } else {
    execFileSync('tar', [zip ? '-acf' : '-czf', archive, '-C', release, '.'], { stdio: 'inherit' });
  }
}

async function packageDeployment() {
  const [filename, extra] = process.argv.slice(2);
  const zip = filename?.endsWith('.zip');
  if ((!zip && !filename?.endsWith('.tar.gz')) || extra || !process.env.npm_execpath) {
    throw new Error('Usage: npm run package:deployment -- /path/to/release.tar.gz or /path/to/release.zip');
  }
  const destination = path.resolve(filename);
  const temporary = await mkdtemp(path.join(tmpdir(), 'womenriseafg-release-'));
  try {
    const release = path.join(temporary, 'release');
    const serverBuild = path.join(release, 'server', 'dist');
    const clientBuild = path.join(temporary, 'client-build');
    for (const file of releaseFiles) await copyToRelease(path.join(root, file), release, file);
    if (zip) {
      await writeRuntimeManifest(release);
    } else {
      for (const file of workspaceManifests) await copyToRelease(path.join(root, file), release, file);
    }
    build('client', clientBuild);
    build('server', serverBuild);
    const { isPublicAsset } = require(path.join(serverBuild, 'config', 'staticAssets.js'));
    await copyClientBuild(clientBuild, release, isPublicAsset);

    const archive = path.join(temporary, zip ? 'womenriseafg.zip' : 'womenriseafg.tar.gz');
    packRelease(release, archive, zip);
    const checksum = createHash('sha256').update(await readFile(archive)).digest('hex');
    await copyFile(archive, destination, constants.COPYFILE_EXCL);
    console.log('Deployment archive: ' + destination);
    console.log('SHA-256: ' + checksum);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

try {
  await packageDeployment();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
