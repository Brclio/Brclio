import {adminModules} from './modules/index.js';
import {overview as updateProxyOverview} from './modules/update-proxy.js';

export const service = Object.freeze({
  id: 'brclio-client-services',
  name: 'Brclio客户端服务'
});

export async function adminOverview(env, session, dependencies) {
  return {
    service,
    account: {email: session.email},
    modules: adminModules(env, session).map(module => module.metadata),
    updates: session.scope === 'accounts' ? null : await updateProxyOverview(env, dependencies),
    csrf: session.csrf
  };
}
