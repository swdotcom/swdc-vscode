import {getItem} from '../Util';
import { authentication } from 'vscode';
import { AUTH_TYPE, getAuthInstance } from '../auth/AuthProvider';

export async function authLogin() {
  const session = await authentication.getSession(AUTH_TYPE, [], { createIfNone: true });
  if (session) {
    const latestUpdate = getItem('updatedAt');
    if (!latestUpdate || new Date().getTime() - latestUpdate > (1000 * 3)) {
      await getAuthInstance().removeSession(session.account.id);
      await authentication.getSession(AUTH_TYPE, [], { createIfNone: true });
    }
  }
}
