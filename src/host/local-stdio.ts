import { privateHost } from './vault.ts';
import { aliasPattern } from './connections.ts';
import { readSignal } from './context-policy.ts';
import { join } from 'node:path';
import { openLocalProject } from './local-project.ts';
import { log, reason } from './log.ts';
try {
  const [, , root, alias, id] = process.argv;
  if (process.argv[5] === '--workspace-only') {
    const { inWorkspace }=await import('./client-setup.ts');
    const { location }=await import('./layout.ts');
    if(!alias || !inWorkspace(process.cwd(),location(root).folder))throw Error('WORKSPACE_REQUIRED');
  }
  if (alias !== undefined) {
    if (
      !aliasPattern.test(alias) ||
      !id ||
      readSignal(join(root, 'binding-mcp-' + alias + '.json'))?.id !== id
    )
      throw Error('NOT_CONNECTED');
    process.env.HETU_LINK_ID = id;
    process.env.HETU_LINK_ALIAS = alias;
  }
  Object.assign(
    process.env,
    openLocalProject(root, undefined, alias ? 'mcp' : undefined, true, alias,false,undefined,alias?id:undefined,alias && process.argv[5]==='--event' ? 'bridge':undefined).agentEnv,
  );
  if (alias && !process.env.HETU_PRIVATE_KEY_FILE && !process.env.HETU_PRIVATE_INSTALLATION) {
    try { Object.assign(process.env,privateHost(root)); }
    catch { log('private.open','error',{code:'UNSAFE_KEY'}); }
  }
  process.env.HETU_LOCAL_MCP = '1';
  if (process.argv[5] === '--event' && alias) {
    const { bridge } = await import('./bridge.ts');
    console.log(JSON.stringify(await bridge()));
  } else {
    process.env.HETU_LOCAL_RENEW = '1';
    await import('./stdio.ts');
  }
} catch (e) {
  log('mcp.open', 'error', { code: reason(e) });
  console.error('HETU_OPEN_FAILED');
  process.exitCode = 1;
}
