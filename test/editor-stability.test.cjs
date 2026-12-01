const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const childProcess = require('node:child_process');
const ts = require('typescript');

function load(file, dependencies, globals = {}) {
  const exports = {};
  const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  const code = ts.transpileModule(source, {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020}}).outputText;
  vm.runInNewContext(code, {exports, ...globals, require(name) {
    assert(name in dependencies, `Unexpected dependency: ${name}`);
    return dependencies[name];
  }}, {filename: file});
  return exports;
}

function gitRunner(execFile) {
  return load('src/repo/GitCommand.ts', {'child_process': {execFile}, '../Util': {logIt() {}}}).runGit;
}

const input = {on() {}, end() {}};

test('Git jobs have bounded concurrency and queue size without blocking the event loop', async () => {
  const jobs = [];
  let active = 0, peak = 0;
  const run = gitRunner((file, args, options, callback) => {
    assert.equal(file, 'git');
    assert.equal(options.timeout, 5000);
    assert.equal(options.maxBuffer, 1024 * 1024);
    assert.equal(options.shell, undefined);
    active++;
    peak = Math.max(peak, active);
    jobs.push(() => {active--; callback(null, 'ok\n');});
    return {stdin: input};
  });
  const promises = Array.from({length: 40}, () => run(['status'], '/repo'));
  assert.equal(jobs.length, 2);
  await new Promise(setImmediate);
  assert.equal(jobs.length, 2, 'the event loop ran while Git was still pending');
  while (jobs.length) jobs.shift()();
  const results = await Promise.all(promises);
  assert.equal(peak, 2);
  assert.equal(results.filter(result => result === null).length, 6);
});

test('a genuinely stalled child times out while the event loop remains responsive', async () => {
  const run = gitRunner((file, args, options, callback) =>
    childProcess.execFile(process.execPath, ['-e', 'setInterval(() => {}, 100)'], options, callback));
  let ticks = 0;
  const timer = setInterval(() => ticks++, 10);
  try {
    assert.equal(await run(['status'], process.cwd()), null);
    assert(ticks > 10, 'event loop must remain responsive during the Git timeout');
  } finally {
    clearInterval(timer);
  }
});

test('spawn and output-limit failures resolve safely', async () => {
  const failed = gitRunner(() => {throw new Error('Git unavailable');});
  assert.equal(await failed(['status'], '/repo'), null);
  const overflow = gitRunner((file, args, options, callback) =>
    childProcess.execFile(process.execPath, ['-e', 'process.stdout.write("x".repeat(2 * 1024 * 1024))'], options, callback));
  assert.equal(await overflow(['status'], process.cwd()), null);
});

test('missing remotes do not throw while reading repository metadata', async () => {
  const {getResourceInfo} = load('src/repo/KpmRepoManager.ts', {
    '../Util': {isGitProject: () => true},
    '../cache/CacheManager': {CacheManager: {getInstance: () => ({get() {}})}},
    './GitCommand': {runGit: async () => []},
  });
  assert.equal(await getResourceInfo('/repo'), null);
});

test('ref deletion races and tracker rejections are handled by the Git watcher', async () => {
  const logs = [];
  let missing = true;
  const {KpmManager} = load('src/managers/KpmManager.ts', {
    vscode: {},
    '../DataController': {getUserPreferences: async () => ({})},
    '../Util': {logIt: message => logs.push(message)},
    './TrackerManager': {},
    fs: {promises: {stat: async () => {
      if (missing) throw Object.assign(new Error('Ref deleted'), {code: 'ENOENT'});
      return {isFile: () => true};
    }}},
  });
  const tracker = {trackGitRemoteEvent: async () => {throw new Error('Tracking failed');}};
  const receiver = {tracker};
  const event = {path: '/repo/.git/refs/remotes/origin/main'};
  await KpmManager.prototype._onCommitHandler.call(receiver, event);
  assert.equal(logs.length, 0);
  missing = false;
  await KpmManager.prototype._onCommitHandler.call(receiver, event);
  assert.equal(logs.length, 1);
});

test('signed-out startup creates no websocket; logout closes it and suppresses retries', () => {
  const values = new Map(), sockets = [], timers = new Map();
  class Socket {
    constructor() {this.handlers = {}; sockets.push(this);}
    on(event, callback) {this.handlers[event] = callback;}
    close() {this.closed = true;}
  }
  let timerId = 0;
  const deps = {
    '../Constants': {ONE_MIN_MILLIS: 60000, websockets_url: 'wss://example.test'},
    '../Util': {getItem: key => values.get(key), logIt() {}, getPluginId: () => 2, getPluginName: () => 'Code Time',
      getVersion: () => 'test', getOs: () => 'test', getPluginUuid: () => 'test', getRandomNumberWithinRange: () => 0},
    ws: Socket,
    '../DataController': {},
    './notifications/endOfDay': {},
  };
  // Websocket module uses paths relative to src rather than src/repo.
  deps['./Constants'] = deps['../Constants'];
  deps['./Util'] = deps['../Util'];
  deps['./DataController'] = deps['../DataController'];
  for (const name of ['flow_score', 'integration_connection', 'current_day_stats_update', 'flow_state', 'authenticated_plugin_user']) {
    deps[`./message_handlers/${name}`] = {};
  }
  const ws = load('src/websockets.ts', deps, {setTimeout: callback => {timers.set(++timerId, callback); return timerId;}, clearTimeout: id => timers.delete(id)});
  ws.initializeWebsockets();
  assert.equal(sockets.length, 0);
  values.set('jwt', 'legacy-anonymous');
  ws.initializeWebsockets();
  assert.equal(sockets.length, 0);
  values.set('name', 'test@example.test');
  ws.initializeWebsockets();
  assert.equal(sockets.length, 1);
  sockets[0].handlers.open();
  assert.equal(ws.websocketAlive(), true);
  sockets[0].handlers.close(1006);
  assert.equal(timers.size, 1);
  values.clear();
  ws.initializeWebsockets();
  assert.equal(timers.size, 0);
  assert.equal(ws.websocketAlive(), false);
  assert.equal(sockets[0].closed, true);
  sockets[0].handlers.close(1006); // Late callback from the old connection.
  assert.equal(timers.size, 0);
  assert.equal(sockets.length, 1);
});
