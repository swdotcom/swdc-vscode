import {execFile} from 'child_process';
import {logIt} from '../Util';

const pending: Array<() => void> = [];
let running = 0;

// Keep background Git work bounded; failures must never block the extension host.
export function runGit(args: string[], projectDir: string, input?: string): Promise<string[] | null> {
  if (!projectDir || pending.length >= 32) return Promise.resolve(null);

  return new Promise(resolve => {
    const start = () => {
      running++;
      let settled = false;
      const finish = (result: string[] | null) => {
        if (settled) return;
        settled = true;
        running--;
        resolve(result);
        pending.shift()?.();
      };
      try {
        const child = execFile('git', args, {
          cwd: projectDir,
          encoding: 'utf8',
          timeout: 5000,
          maxBuffer: 1024 * 1024,
          windowsHide: true,
        }, (error, stdout) => {
          if (error) {
            logIt(`Git ${args[0]} failed: ${error.message}`);
            finish(null);
          } else {
            finish(stdout.trim() ? stdout.trim().split(/\r?\n/) : []);
          }
        });
        // The child may exit before consuming stdin, for example when a ref was deleted.
        child.stdin?.on('error', () => {});
        child.stdin?.end(input);
      } catch (error: any) {
        logIt(`Unable to start Git: ${error.message}`);
        finish(null);
      }
    };
    if (running < 2) start();
    else pending.push(start);
  });
}
