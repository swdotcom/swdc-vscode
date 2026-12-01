import { isGitProject } from '../Util';
import { CacheManager } from '../cache/CacheManager';
import {runGit} from './GitCommand';

const cacheMgr: CacheManager = CacheManager.getInstance();
const cacheTimeoutSeconds = 60 * 15;

//
// use "git symbolic-ref --short HEAD" to get the git branch
// use "git config --get remote.origin.url" to get the remote url
export async function getResourceInfo(projectDir: string) {
  if (!projectDir || !isGitProject(projectDir)) {
    return null;
  }

  const noSpacesProjDir = projectDir.replace(/^\s+/g, '');
  const cacheId = `resource-info-${noSpacesProjDir}`;

  let resourceInfo = cacheMgr.get(cacheId);
  // return from cache if we have it
  if (resourceInfo) {
    return resourceInfo;
  }

  resourceInfo = {};

  const [branchLines, remotes, emailLines, tagLines] = await Promise.all([
    runGit(['symbolic-ref', '--short', 'HEAD'], projectDir),
    runGit(['remote'], projectDir),
    runGit(['config', 'user.email'], projectDir),
    runGit(['describe', '--all'], projectDir),
  ]);
  if (!remotes?.length) return null;
  const remoteName = remotes.includes('origin') ? 'origin' : remotes[0];
  const identifierLines = await runGit(['remote', 'get-url', remoteName], projectDir);
  const branch = branchLines?.[0];
  const identifier = identifierLines?.[0];
  const email = emailLines?.[0];
  const tag = tagLines?.[0];

  // both should be valid to return the resource info
  if (branch && identifier) {
    resourceInfo = { branch, identifier, email, tag };
    cacheMgr.set(cacheId, resourceInfo, cacheTimeoutSeconds);
  }
  return resourceInfo;
}
