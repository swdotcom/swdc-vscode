const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

// Run TrackerManager against isolated mocks without a VS Code host.
function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codetime-tracker-'));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  const values = new Map();
  const editorEvents = [];
  const codeTimeEvents = [];
  const gitEvents = [];
  const extensionEvents = [];
  const folder = {uri: {fsPath: directory}, name: 'test'};
  const util = {
    getItem: key => values.get(key),
    getFirstWorkspaceFolder: () => folder,
    getPluginId: () => 2,
    getPluginName: () => 'Code Time',
    getVersion: () => 'test',
    getEditorName: () => 'vscode',
    logIt: () => {},
  };
  const modules = new Map();
  const mocks = {
    'swdc-tracker': {
      default: {
        initialize: async () => ({status: 200}),
        trackEditorAction: event => editorEvents.push(event),
        trackCodeTimeEvent: event => codeTimeEvents.push(event),
        trackGitEvent: event => gitEvents.push(event),
        trackVSCodeExtension: event => extensionEvents.push(event),
      },
    },
    'vscode': {version: 'test'},
    'swdc-tracker/dist/utils/file': {getSoftwareDir: () => path.join(directory, 'sdk-cache')},
    fs,
    path,
    '../Constants': {app_url: 'https://example.test'},
    '../Util': util,
    '../model/models': {},
    '../repo/KpmRepoManager': {getResourceInfo: async () => null},
  };
  function load(file) {
    if (modules.has(file)) {
      return modules.get(file);
    }
    const exports = {};
    modules.set(file, exports);
    const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    const code = ts.transpileModule(source, {
      compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020},
    }).outputText;
    vm.runInNewContext(code, {
      exports,
      require(name) {
        if (name === '../repo/GitUtil') {
          return load('src/repo/GitUtil.ts');
        }
        if (name in mocks) {
          return mocks[name];
        }
        throw new Error(`Unexpected dependency: ${name}`);
      },
    }, {filename: file});
    return exports;
  }
  const tracker = load('src/managers/TrackerManager.ts').TrackerManager.getInstance();
  tracker.trackerReady = true;
  tracker.startTrackingSession();
  const signIn = () => {
    tracker.startTrackingSession();
    values.set('jwt', 'test-jwt');
    values.set('name', 'test@example.test');
  };
  return {directory, values, editorEvents, codeTimeEvents, gitEvents, extensionEvents, tracker, signIn};
}

test('save editor actions emit editor_action without emitting git_event and dedupe repeat saves', async t => {
  const f = fixture(t);
  f.signIn();
  const saveEvent = {
    fileName: path.join(f.directory, 'app.ts'),
    version: 1,
    languageId: 'typescript',
    lineCount: 10,
    getText: () => 'const x = 1;',
  };
  await f.tracker.trackEditorAction('file', 'save', saveEvent);
  await f.tracker.trackEditorAction('file', 'save', saveEvent);
  assert.equal(f.editorEvents.length, 1);
  assert.equal(f.editorEvents[0].entity, 'file');
  assert.equal(f.editorEvents[0].type, 'save');
  assert.equal(f.gitEvents.length, 0);
  assert.equal(f.extensionEvents.length, 0);
});

test('editor events waiting on Git metadata are dropped if the user signs out or starts a new session', async t => {
  const f = fixture(t);
  f.signIn();
  let release;
  f.tracker.getRepoParams = () => new Promise(resolve => {
    release = resolve;
  });
  const send = f.tracker.trackEditorAction('editor', 'focus');
  await new Promise(setImmediate);
  f.values.clear();
  f.signIn();
  release({});
  await send;
  assert.equal(f.editorEvents.length, 0);
});

test('codetime events waiting on Git metadata are dropped if the user signs out or starts a new session', async t => {
  const f = fixture(t);
  f.signIn();
  let release;
  f.tracker.getRepoParams = () => new Promise(resolve => {
    release = resolve;
  });
  const send = f.tracker.trackCodeTimeEvent({
    project_directory: f.directory,
    project_name: 'test',
    docs_changed: {
      'app.ts': {
        start: 1700000000000,
        end: 1700000060000,
        keystrokes: 5,
        linesAdded: 1,
        linesDeleted: 0,
        charactersAdded: 5,
        charactersDeleted: 0,
        file_name: '/app.ts',
        file_path: path.join(f.directory, 'app.ts'),
        syntax: 'typescript',
        line_count: 10,
        character_count: 100,
      },
    },
  });
  await new Promise(setImmediate);
  f.values.clear();
  f.signIn();
  release({});
  await send;
  assert.equal(f.codeTimeEvents.length, 0);
});

test('tracker startup prepares a missing SDK cache without overwriting existing data', async t => {
  const f = fixture(t);
  const cache = path.join(f.directory, 'sdk-cache', 'hashed_values.json');
  await f.tracker.init();
  assert.equal(fs.readFileSync(cache, 'utf8'), '{}');
  fs.writeFileSync(cache, '{"existing": ["preserve-me"]}');
  await f.tracker.init();
  assert.equal(fs.readFileSync(cache, 'utf8'), '{"existing": ["preserve-me"]}');
  assert.equal(f.tracker.trackerReady, true);
});

test('an unavailable SDK cache disables tracking without rejecting editor startup', async t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.directory, 'sdk-cache'), 'not a directory');
  await assert.doesNotReject(() => f.tracker.init());
  assert.equal(f.tracker.trackerReady, false);
});
