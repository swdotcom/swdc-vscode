const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const {execFileSync, execSync} = require('node:child_process');
const ts = require('typescript');

// Run the actual tracker and Git helpers against isolated repositories without a VS Code host.
async function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codetime-git-'));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  const git = (...args) => execFileSync('git', args, {cwd: directory, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}).trim();
  git('init', '-b', 'main');
  git('config', 'user.name', 'Code Time Test');
  git('config', 'user.email', 'test@example.test');
  git('remote', 'add', 'origin', 'https://example.test/repo.git');
  let count = 0;
  const commit = () => {
    fs.writeFileSync(path.join(directory, 'file.txt'), `${++count}\n`);
    git('add', 'file.txt');
    git('commit', '-m', `Commit ${count}`);
    return git('rev-parse', 'HEAD');
  };
  const seed = commit();
  git('update-ref', 'refs/remotes/origin/main', seed);
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  const values = new Map(), checkpoints = new Map(), events = [];
  const folder = {uri: {fsPath: directory}, name: 'test'};
  const util = {
    getItem: key => values.get(key), getWorkspaceFolders: () => [folder],
    isGitProject: dir => fs.existsSync(path.join(dir, '.git')), noSpacesProjectDir: dir => dir,
    getGitEventFile: () => 'memory', getFirstWorkspaceFolder: () => folder,
    getPluginId: () => 2, getPluginName: () => 'Code Time', getVersion: () => 'test', getEditorName: () => 'vscode',
    logIt: () => {}
  };
  const modules = new Map();
  const mocks = {
    'swdc-tracker': {default: {initialize: async () => ({status: 200}), trackGitEvent: event => events.push(event)}},
    'vscode': {version: 'test'},
    'swdc-tracker/dist/utils/file': {getSoftwareDir: () => path.join(directory, 'sdk-cache')},
    fs, path,
    '../Constants': {app_url: 'https://example.test'},
    '../Util': util,
    '../cache/CacheManager': {CacheManager: {getInstance: () => ({get: () => undefined, set() {}})}},
    '../model/models': {DiffNumStats: class {}},
    '../repo/KpmRepoManager': {getResourceInfo: async () => null},
    '../DataController': {getUserPreferences: async () => ({})},
    './FileManager': {
      getJsonItem: (_, key) => checkpoints.has(key) ? JSON.stringify(checkpoints.get(key)) : null,
      setJsonItem: (_, key, value) => checkpoints.set(key, value)
    }
  };
  function load(file) {
    if (modules.has(file)) return modules.get(file);
    const exports = {};
    modules.set(file, exports);
    const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    const code = ts.transpileModule(source, {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020}}).outputText;
    vm.runInNewContext(code, {exports, require(name) {
      if (name === 'child_process') return require('node:child_process');
      if (name === './GitCommand') return load('src/repo/GitCommand.ts');
      if (name === '../repo/GitUtil') return load('src/repo/GitUtil.ts');
      if (name in mocks) return mocks[name];
      throw new Error(`Unexpected dependency: ${name}`);
    }}, {filename: file});
    return exports;
  }
  const tracker = load('src/managers/TrackerManager.ts').TrackerManager.getInstance();
  tracker.trackerReady = true;
  tracker.startGitTrackingSession();
  await Promise.all(tracker.gitTrackingBaselines.values());
  const signIn = async () => {
    tracker.startGitTrackingSession();
    await Promise.all(tracker.gitTrackingBaselines.values());
    values.set('jwt', 'test-jwt');
    values.set('name', 'test@example.test');
  };
  const remoteEvent = async (ref = 'refs/remotes/origin/main') => {
    git('update-ref', ref, 'HEAD');
    await tracker.trackGitRemoteEvent({path: path.join(directory, '.git', ref)}, folder);
  };
  return {directory, git, commit, seed, values, checkpoints, events, tracker, signIn, remoteEvent};
}

test('signed-out remote updates advance the checkpoint without sending events', async t => {
  const f = await fixture(t);
  f.checkpoints.set(path.join(f.directory, '.git/refs/remotes/origin/main'), {latestTrackedCommit: f.seed});
  const signedOut = f.commit();
  await f.remoteEvent();
  assert.equal(f.checkpoints.get(path.join(f.directory, '.git/refs/remotes/origin/main')).latestTrackedCommit, signedOut);
  assert.equal(f.events.length, 0);
  await f.signIn();
  const signedIn = f.commit();
  await f.remoteEvent();
  assert.deepEqual(f.events.map(event => event.commit_id), [signedIn]);
});

test('a later push excludes signed-out local commits even without remote events or a checkpoint', async t => {
  const f = await fixture(t);
  f.commit();
  f.commit();
  await f.signIn();
  const signedIn = f.commit();
  await f.remoteEvent();
  assert.deepEqual(f.events.map(event => event.commit_id), [signedIn]);
});

test('new remote branches exclude pre-sign-in history and unrelated HEAD commits', async t => {
  const f = await fixture(t);
  f.git('checkout', '-b', 'feature');
  f.commit();
  await f.signIn();
  const signedIn = f.commit();
  f.git('update-ref', 'refs/remotes/origin/feature', signedIn);
  f.git('checkout', 'main');
  f.commit();
  await f.tracker.trackGitRemoteEvent({path: path.join(f.directory, '.git/refs/remotes/origin/feature')}, {uri: {fsPath: f.directory}});
  assert.deepEqual(f.events.map(event => event.commit_id), [signedIn]);
});

test('signing in again resets the baseline despite an existing checkpoint', async t => {
  const f = await fixture(t);
  await f.signIn();
  const first = f.commit();
  await f.remoteEvent();
  f.values.clear();
  f.commit(); // No remote update while signed out.
  await f.signIn();
  const second = f.commit();
  await f.remoteEvent();
  assert.deepEqual(f.events.map(event => event.commit_id), [first, second]);
});

test('in-flight Git events are dropped after logout or a new authentication session', async t => {
  const f = await fixture(t);
  await f.signIn();
  let release;
  f.tracker.getRepoParams = () => new Promise(resolve => {release = resolve;});
  const send = f.tracker.sendGitEvent('branch_commit', {project_directory: f.directory}, {});
  await new Promise(setImmediate);
  f.values.clear();
  await f.signIn();
  release({});
  await send;
  assert.equal(f.events.length, 0);
});

test('an unknown repository establishes a baseline without backfilling history', async t => {
  const f = await fixture(t);
  await f.signIn();
  f.tracker.gitTrackingBaselines.clear();
  f.commit();
  await f.remoteEvent();
  assert.equal(f.events.length, 0);
  await Promise.all(f.tracker.gitTrackingBaselines.values());
  const next = f.commit();
  await f.remoteEvent();
  assert.deepEqual(f.events.map(event => event.commit_id), [next]);
});

test('an incomplete Git baseline skips tracking rather than backfilling history', async t => {
  const f = await fixture(t);
  await f.signIn();
  f.tracker.gitTrackingBaselines.set(f.directory, Promise.resolve(null));
  f.commit();
  await f.remoteEvent();
  assert.equal(f.events.length, 0);
  assert.equal(f.checkpoints.size, 0);
});

test('editor events waiting on Git metadata are dropped if the user signs out', async t => {
  const f = await fixture(t);
  await f.signIn();
  let release;
  f.tracker.getRepoParams = () => new Promise(resolve => {release = resolve;});
  const send = f.tracker.trackEditorAction('editor', 'focus');
  await new Promise(setImmediate);
  f.values.clear();
  release({});
  await send;
  assert.equal(f.events.length, 0);
});

test('tracker startup prepares a missing SDK cache without overwriting existing data', async t => {
  const f = await fixture(t);
  const cache = path.join(f.directory, 'sdk-cache', 'hashed_values.json');
  await f.tracker.init();
  assert.equal(fs.readFileSync(cache, 'utf8'), '{}');
  fs.writeFileSync(cache, '{"existing": ["preserve-me"]}');
  await f.tracker.init();
  assert.equal(fs.readFileSync(cache, 'utf8'), '{"existing": ["preserve-me"]}');
  assert.equal(f.tracker.trackerReady, true);
});

test('an unavailable SDK cache disables tracking without rejecting editor startup', async t => {
  const f = await fixture(t);
  fs.writeFileSync(path.join(f.directory, 'sdk-cache'), 'not a directory');
  await assert.doesNotReject(() => f.tracker.init());
  assert.equal(f.tracker.trackerReady, false);
});
