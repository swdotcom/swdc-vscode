import {workspace, Disposable, RelativePattern, Uri} from 'vscode';
import { getUserPreferences } from '../DataController';
import { getFirstWorkspaceFolder, logIt } from '../Util';
import { TrackerManager } from './TrackerManager';

import * as fs from 'fs';

export class KpmManager {
  private static instance: KpmManager;

  private _disposable: Disposable;

  private tracker: TrackerManager;

  constructor() {
    let subscriptions: Disposable[] = [];
    this.tracker = TrackerManager.getInstance();

    const workspaceFolder = getFirstWorkspaceFolder();
    if (workspaceFolder) {
      // Watch .git directory changes
      // Only works if the git directory is in the workspace
      const localGitWatcher = workspace.createFileSystemWatcher(
        new RelativePattern(workspaceFolder, '{**/.git/refs/heads/**}')
      );
      const remoteGitWatcher = workspace.createFileSystemWatcher(
        new RelativePattern(workspaceFolder, '{**/.git/refs/remotes/**}')
      );
      subscriptions.push(localGitWatcher);
      subscriptions.push(remoteGitWatcher);
      subscriptions.push(localGitWatcher.onDidChange(this._onCommitHandler, this));
      subscriptions.push(localGitWatcher.onDidCreate(this._onCommitHandler, this));
      subscriptions.push(remoteGitWatcher.onDidChange(this._onCommitHandler, this));
      subscriptions.push(remoteGitWatcher.onDidCreate(this._onCommitHandler, this));
      subscriptions.push(remoteGitWatcher.onDidDelete(this._onBranchDeleteHandler, this));
    }

    this._disposable = Disposable.from(...subscriptions);
  }

  static getInstance(): KpmManager {
    if (!KpmManager.instance) {
      KpmManager.instance = new KpmManager();
    }

    return KpmManager.instance;
  }

  private async _onCommitHandler(event: Uri) {
    try {
      const preferences: any = await getUserPreferences();
      if (preferences?.disableGitData) return;

      // Ref files may disappear between the watcher event and this read.
      const stat = await fs.promises.stat(event.path);
      if (!stat.isFile()) return;
      const fsPath = event.path.split('/.git/')[0].trim();
      if (!fsPath) return;
      const folder = {uri: {fsPath}, name: fsPath.split('/').pop()};

      if (event.path.includes('/.git/refs/heads/')) {
        const branch = event.path.split('.git/')[1];
        const commit = (await fs.promises.readFile(event.path, 'utf8')).trimEnd();
        await this.tracker.trackGitLocalEvent('local_commit', branch, commit, folder);
      } else if (event.path.includes('/.git/refs/remotes/')) {
        await this.tracker.trackGitRemoteEvent(event, folder);
      }
    } catch (err: any) {
      if (err.code !== 'ENOENT') logIt(`Unable to process Git ref: ${err.message}`);
    }
  }

  private async _onBranchDeleteHandler(event: Uri) {
    try {
      await this.tracker.trackGitDeleteEvent(event);
    } catch (err: any) {
      logIt(`Unable to process deleted Git ref: ${err.message}`);
    }
  }

  public dispose() {
    this._disposable.dispose();
  }
}
