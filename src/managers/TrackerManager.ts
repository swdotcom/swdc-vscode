import swdcTracker from 'swdc-tracker';
import {getSoftwareDir as getTrackerSoftwareDir} from 'swdc-tracker/dist/utils/file';
import {promises as fs} from 'fs';
import {join} from 'path';
import { app_url } from '../Constants';
import { version } from 'vscode';
import {
  getPluginName,
  getItem,
  getPluginId,
  getVersion,
  getWorkspaceFolders,
  getGitEventFile,
  isGitProject,
  getEditorName,
  logIt,
  getFirstWorkspaceFolder
} from '../Util';
import { KpmItem } from '../model/models';
import { getResourceInfo } from '../repo/KpmRepoManager';
import {
  getDefaultBranchFromRemoteBranch,
  getGitTrackingBaseline,
  getRepoIdentifierInfo,
  getLocalChanges,
  getLatestCommitForBranch,
  getChangesForCommit,
  authors,
  getCommitsForAuthors,
  getInfoForCommit,
  commitAlreadyOnRemote,
  isMergeCommit,
} from '../repo/GitUtil';
import { getFileDataAsJson, getJsonItem, setJsonItem, storeJsonData } from './FileManager';
import { DocChangeInfo, ProjectChangeInfo } from '@swdotcom/editor-flow';
import { LocalStorageManager } from './LocalStorageManager';
import { getUserPreferences } from '../DataController';

export class TrackerManager {
  private static instance: TrackerManager;

  private trackerReady: boolean = false;
  private pluginParams: any = this.getPluginParams();
  private gitTrackingBaselines: Map<string, Promise<string[] | null>> = new Map();
  private eventVersions: Map<string, number> = new Map();
  public static storageMgr: LocalStorageManager | undefined = undefined;

  private constructor() { }

  static getInstance(): TrackerManager {
    if (!TrackerManager.instance) {
      TrackerManager.instance = new TrackerManager();
    }

    return TrackerManager.instance;
  }

  public dispose() {
    swdcTracker.dispose();
  }

  // Reset at startup and sign-in so earlier history cannot be backfilled into this session.
  public startGitTrackingSession() {
    this.gitTrackingBaselines = new Map();
    for (const folder of getWorkspaceFolders()) {
      const projectDir = folder.uri.fsPath;
      this.gitTrackingBaselines.set(projectDir, getGitTrackingBaseline(projectDir));
    }
  }

  public async init() {
    this.startGitTrackingSession();
    try {
      // The SDK recursively initializes a missing hash cache. Create it asynchronously first.
      const directory = getTrackerSoftwareDir(false);
      await fs.mkdir(directory, {recursive: true});
      try {
        await fs.writeFile(join(directory, 'hashed_values.json'), '{}', {flag: 'wx'});
      } catch (error: any) {
        if (error.code !== 'EEXIST') throw error;
      }
      const result = await swdcTracker.initialize(app_url, 'CodeTime', 'swdc-vscode');
      this.trackerReady = result.status === 200;
      if (!this.trackerReady) logIt(`swdc-tracker failed to initialize - ${JSON.stringify(result)}`);
    } catch (error: any) {
      this.trackerReady = false;
      logIt(`Unable to initialize Code Time tracking: ${error.message}`);
    }
  }

  public async trackCodeTimeEvent(projectChangeInfo: ProjectChangeInfo) {
    if (!this.trackerReadyWithJwt()) {
      return;
    }

    const session = this.gitTrackingBaselines;
    // extract the project info from the keystroke stats
    const projectInfo = {
      project_directory: projectChangeInfo.project_directory,
      project_name: projectChangeInfo.project_name,
    };

    // loop through the files in the keystroke stats "source"
    const fileKeys = Object.keys(projectChangeInfo.docs_changed);
    for await (const file of fileKeys) {
      const docChangeInfo: DocChangeInfo = projectChangeInfo.docs_changed[file];

      const startDate = new Date(docChangeInfo.start).toISOString();
      const endDate = new Date(docChangeInfo.end).toISOString();

      // check if this is a dup (i.e. secondary workspace or window sending the same event)
      if (this.isDupCodeTimeEvent(startDate, endDate)) return;

      const codetime_entity = {
        keystrokes: docChangeInfo.keystrokes,
        lines_added: docChangeInfo.linesAdded,
        lines_deleted: docChangeInfo.linesDeleted,
        characters_added: docChangeInfo.charactersAdded,
        characters_deleted: docChangeInfo.charactersDeleted,
        ai_characters_added: docChangeInfo.aiCharactersAdded,
        ai_characters_reverted: docChangeInfo.aiCharactersReverted,
        ai_lines_added: docChangeInfo.aiLinesAdded,
        ai_lines_reverted: docChangeInfo.aiLinesReverted,
        single_deletes: docChangeInfo.singleDeletes,
        multi_deletes: docChangeInfo.multiDeletes,
        single_adds: docChangeInfo.singleAdds,
        multi_adds: docChangeInfo.multiAdds,
        auto_indents: docChangeInfo.autoIndents,
        replacements: docChangeInfo.replacements,
        start_time: startDate,
        end_time: endDate,
      };

      const file_entity = {
        file_name: docChangeInfo.file_name,
        file_path: docChangeInfo.file_path,
        syntax: docChangeInfo.syntax,
        line_count: docChangeInfo.line_count,
        character_count: docChangeInfo.character_count,
      };

      const repoParams = await this.getRepoParams(projectChangeInfo.project_directory);

      const codetime_event = {
        ...codetime_entity,
        ...file_entity,
        ...projectInfo,
        ...this.pluginParams,
        ...this.getJwtParams(),
        ...repoParams,
      };

      if (!this.trackerReadyWithJwt() || this.gitTrackingBaselines !== session) return;
      swdcTracker.trackCodeTimeEvent(codetime_event);
    }
  }

  public async trackUIInteraction(item: KpmItem) {
    // ui interaction doesn't require a jwt, no need to check for that here
    if (!this.trackerReadyWithJwt() || !item) {
      return;
    }

    const ui_interaction = {
      interaction_type: item.interactionType,
    };

    const ui_element = {
      element_name: item.name,
      element_location: item.location,
      color: item.color ? item.color : null,
      icon_name: item.interactionIcon ? item.interactionIcon : null,
      cta_text: !item.hideCTAInTracker ? item.label || item.description || item.tooltip : 'redacted',
    };

    const ui_event = {
      ...ui_interaction,
      ...ui_element,
      ...this.pluginParams,
      ...this.getJwtParams(),
    };

    swdcTracker.trackUIInteraction(ui_event);
  }

  public async trackGitLocalEvent(gitEventName: string, branch?: string, commit?: string, folder?: any) {
    if (!this.trackerReadyWithJwt()) {
      return;
    }
    const projectParams = this.getProjectParams(folder);
    if (gitEventName === 'uncommitted_change') {
      await this.trackUncommittedChangeGitEvent(projectParams);
    } else if (gitEventName === 'local_commit' && branch) {
      await this.trackLocalCommitGitEvent(projectParams, branch, commit);
    } else {
      return;
    }
  }

  public async trackGitRemoteEvent(fileEvent: any, folder: any) {
    const projectParams = this.getProjectParams(folder);
    const remoteBranch = fileEvent.path.split('.git/')[1];
    const baselines = this.gitTrackingBaselines;
    if (!this.trackerReadyWithJwt() || !baselines.has(projectParams.project_directory)) {
      // Advance the checkpoint without sending events while signed out or on first observation.
      const commit = await getLatestCommitForBranch(projectParams.project_directory, remoteBranch);
      if (this.gitTrackingBaselines !== baselines) return;
      if (commit) this.setLatestTrackedCommit(fileEvent.path, commit);
      if (!this.gitTrackingBaselines.has(projectParams.project_directory)) {
        this.gitTrackingBaselines.set(projectParams.project_directory, getGitTrackingBaseline(projectParams.project_directory));
      }
      return;
    }

    await this.trackBranchCommitGitEvent(projectParams, remoteBranch, fileEvent.path);
  }

  public async trackGitDeleteEvent(event: any) {
    this.removeBranchFromTrackingHistory(event.path);
  }

  private async trackUncommittedChangeGitEvent(projectParams: any) {
    const session = this.gitTrackingBaselines;
    const uncommittedChanges = await this.getUncommittedChangesParams(projectParams.project_directory);

    if (this.gitTrackingBaselines !== session) return;
    await this.sendGitEvent('uncommitted_change', projectParams, uncommittedChanges);
  }

  private async trackLocalCommitGitEvent(projectParams: any, branch: string, commit?: string) {
    const session = this.gitTrackingBaselines;
    if (!commit) {
      commit = await getLatestCommitForBranch(projectParams.project_directory, branch);
    }
    if (await commitAlreadyOnRemote(projectParams.project_directory, commit)) {
      return;
    }
    if (await isMergeCommit(projectParams.project_directory, commit)) {
      return;
    }
    const commitInfo = await getInfoForCommit(projectParams.project_directory, commit);
    const file_changes = await getChangesForCommit(projectParams.project_directory, commit);
    const eventData = { commit_id: commit, git_event_timestamp: commitInfo.authoredTimestamp, file_changes };

    if (this.gitTrackingBaselines !== session) return;
    await this.sendGitEvent('local_commit', projectParams, eventData);
  }

  private async trackBranchCommitGitEvent(projectParams: any, remoteBranch: string, event_path: string) {
    const baselinePromise = this.gitTrackingBaselines.get(projectParams.project_directory)!;
    const baseline = await baselinePromise;
    if (!baseline || !this.trackerReadyWithJwt() || this.gitTrackingBaselines.get(projectParams.project_directory) !== baselinePromise) return;
    const latestCommit = await getLatestCommitForBranch(projectParams.project_directory, remoteBranch);
    if (!latestCommit) return;
    const defaultBranch = await getDefaultBranchFromRemoteBranch(projectParams.project_directory, remoteBranch);
    const gitAuthors = await authors(projectParams.project_directory);
    let lastTrackedRef = this.getLatestTrackedCommit(event_path);
    let gitEventName;

    if (remoteBranch === defaultBranch) {
      gitEventName = 'default_branch_commit';
    } else {
      gitEventName = 'branch_commit';
      // If we have not tracked this branch before, then pull all commits
      // based on the default branch being the parent. This may not be true
      // but it will prevent us from pulling the entire commit history of
      // the author.
      if (lastTrackedRef === '') {
        lastTrackedRef = defaultBranch;
      }
    }

    const commits = await getCommitsForAuthors(
      projectParams.project_directory,
      latestCommit,
      lastTrackedRef,
      gitAuthors,
      baseline
    );

    for (const commit of commits) {
      const file_changes = await getChangesForCommit(projectParams.project_directory, commit.commit);
      const eventData = { commit_id: commit.commit, git_event_timestamp: commit.authoredTimestamp, file_changes };

      if (!this.trackerReadyWithJwt() || this.gitTrackingBaselines.get(projectParams.project_directory) !== baselinePromise) return;
      await this.sendGitEvent(gitEventName, projectParams, eventData);
    }

    if (!this.trackerReadyWithJwt() || this.gitTrackingBaselines.get(projectParams.project_directory) !== baselinePromise) return;
    // Advance even when every commit was excluded by the session baseline or author filter.
    this.setLatestTrackedCommit(event_path, latestCommit);
  }

  private async sendGitEvent(gitEventName: string, projectParams: any, eventData?: any) {
    if (!this.trackerReadyWithJwt()) return;
    const baselines = this.gitTrackingBaselines;
    const preferences: any = await getUserPreferences();
    if (preferences?.disableGitData) return;

    const repoParams = await this.getRepoParams(projectParams.project_directory);
    const gitEvent = {
      git_event_type: gitEventName,
      ...eventData,
      ...this.pluginParams,
      ...this.getJwtParams(),
      ...projectParams,
      ...repoParams,
    };
    // Authentication may change while preferences or repository data are being fetched.
    if (!this.trackerReadyWithJwt() || this.gitTrackingBaselines !== baselines) return;
    swdcTracker.trackGitEvent(gitEvent);
  }

  public async trackEditorAction(entity: string, type: string, event?: any) {
    if (!this.trackerReadyWithJwt()) {
      return;
    }

    const session = this.gitTrackingBaselines;
    const projectParams = this.getProjectParams(getFirstWorkspaceFolder());

    if (type == 'save') {
      if (this.eventVersionIsTheSame(event)) return;
      if (isGitProject(projectParams.project_directory)) {
        this.trackGitLocalEvent('uncommitted_change', event);
      }
    }

    const repoParams = await this.getRepoParams(projectParams.project_directory);

    const editor_event = {
      entity,
      type,
      ...this.pluginParams,
      ...this.getJwtParams(),
      ...projectParams,
      ...this.getFileParams(event, projectParams.project_directory),
      ...repoParams,
    };
    // send the event
    if (!this.trackerReadyWithJwt() || this.gitTrackingBaselines !== session) return;
    swdcTracker.trackEditorAction(editor_event);
  }

  // action: installed | uninstalled | enabled | disabled
  public async trackVSCodeExtension(eventData: any) {
    if (!this.trackerReadyWithJwt()) {
      return;
    }

    const vscode_extension_event = {
      ...eventData,
      ...this.pluginParams,
      ...this.getJwtParams(),
    }

    swdcTracker.trackVSCodeExtension(vscode_extension_event)
  }

  // Static attributes
  getPluginParams(): any {
    return {
      plugin_id: getPluginId(),
      plugin_name: getPluginName(),
      plugin_version: getVersion(),
      editor_name: getEditorName(),
      editor_version: version,
    };
  }

  // Dynamic attributes

  getJwtParams(): any {
    let token: string = getItem('jwt');

    return { jwt: token?.trim().split(' ').at(-1) };
  }

  getProjectParams(folder: any) {
    if (!folder || !folder?.uri?.fsPath) {
      folder = getFirstWorkspaceFolder();
    }
    const project_directory = folder ? folder.uri.fsPath : '';
    const project_name = folder ? folder.name : '';

    return { project_directory, project_name };
  }

  async getRepoParams(projectRootPath: string) {
    const resourceInfo = await getResourceInfo(projectRootPath);
    if (!resourceInfo || !resourceInfo.identifier) {
      // return empty data, no need to parse further
      return {
        identifier: '',
        org_name: '',
        repo_name: '',
        repo_identifier: '',
        git_branch: '',
        git_tag: '',
      };
    }

    // retrieve the git identifier info
    const gitIdentifiers = getRepoIdentifierInfo(resourceInfo.identifier);

    return {
      ...gitIdentifiers,
      repo_identifier: resourceInfo.identifier,
      git_branch: resourceInfo.branch,
      git_tag: resourceInfo.tag,
    };
  }

  async getUncommittedChangesParams(projectRootPath: string) {
    const stats = await getLocalChanges(projectRootPath);

    return { file_changes: stats };
  }

  eventVersionIsTheSame(event: any) {
    const isSame = this.eventVersions.get(event.fileName) == event.version;
    if (isSame) {
      return true;
    } else {
      // Add filename and version to map
      this.eventVersions.set(event.fileName, event.version);
      if (this.eventVersions.size > 5) {
        // remove oldest entry in map to stay small
        try {
          const key = this.eventVersions.keys().next().value;
          if (key !== undefined) {
            this.eventVersions.delete(key);
          }
        } catch (e) {
          // ignore
        }
      }
      return false;
    }
  }

  getFileParams(event: any, projectRootPath: string) {
    if (!event) return {};
    // File Open and Close have document attributes on the event.
    // File Change has it on a `document` attribute
    const textDoc = event.document || event;
    if (!textDoc) {
      return {
        file_name: '',
        file_path: '',
        syntax: '',
        line_count: 0,
        character_count: 0,
      };
    }

    let character_count = 0;
    if (typeof textDoc.getText === 'function') {
      character_count = textDoc.getText().length;
    }

    return {
      file_name: textDoc.fileName?.split(projectRootPath)?.[1],
      file_path: textDoc.fileName,
      syntax: textDoc.languageId || textDoc.fileName?.split('.')?.slice(-1)?.[0],
      line_count: textDoc.lineCount || 0,
      character_count,
    };
  }

  setLatestTrackedCommit(dotGitFilePath: string, commit: string) {
    // dotGitFilePath: /Users/somebody/code/repo_name/.git/refs/remotes/origin/main
    setJsonItem(getGitEventFile(), dotGitFilePath, { latestTrackedCommit: commit });
  }

  getLatestTrackedCommit(dotGitFilePath: string): string {
    // dotGitFilePath: /Users/somebody/code/repo_name/.git/refs/remotes/origin/main
    const data = getJsonItem(getGitEventFile(), dotGitFilePath, null);
    if (data) {
      try {
        const jsonData = JSON.parse(data)
        return jsonData.latestTrackedCommit || '';
      } catch (e) {
        // ignore
      }
    }
    return '';
  }

  removeBranchFromTrackingHistory(dotGitFilePath: string) {
    let data = getFileDataAsJson(getGitEventFile()) || {};

    delete data[dotGitFilePath];
    storeJsonData(getGitEventFile(), data);
  }

  isDupCodeTimeEvent(startDate: string, endDate: string) {
    // check if this is a dup (i.e. secondary workspace or window sending the same event)
    const key = `$ct_event_${startDate}`
    if (TrackerManager.storageMgr) {
      const dupEvent = TrackerManager.storageMgr.getValue(key);
      if (dupEvent) {
        return true;
      } else {
        TrackerManager.storageMgr.setValue(key, endDate);
        // delete the key/value after 10 seconds
        setTimeout(() => {
          TrackerManager.storageMgr?.deleteValue(key);
        }, 1000 * 10);
      }
    }
    return false;
  }

  trackerReadyWithJwt(): boolean {
    // only signed-in users are tracked; anonymous JWTs from older versions have no name
    return this.trackerReady && !!getItem('jwt')?.trim() && !!getItem('name');
  }
}
