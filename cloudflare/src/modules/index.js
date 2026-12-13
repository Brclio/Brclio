import * as updateProxy from './update-proxy.js';
import * as feedback from './feedback.js';
import * as accounts from './accounts.js';
import {accountAdminEmail} from '../auth.js';

// Register only implemented modules. Authentication and the admin shell stay shared.
export const modules = Object.freeze([updateProxy, feedback, accounts]);

// Apply the same grants to navigation and dispatch. The dedicated Google
// session has no authority over subscriptions or private feedback logs.
export function adminModules(env, session) {
  if (session.scope === 'accounts') return [accounts];
  return session.email.trim().toLowerCase() === accountAdminEmail(env) ? modules : [updateProxy, feedback];
}
