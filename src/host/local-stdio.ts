import { openLocalProject } from './local-project.ts';
import { log, reason } from './log.ts';
try {
  Object.assign(
    process.env,
    openLocalProject(process.argv[2], undefined, undefined, true).agentEnv,
  );
  await import('./stdio.ts');
} catch (e) {
  log('mcp.open', 'error', { code: reason(e) });
  console.error('HETU_OPEN_FAILED');
  process.exitCode = 1;
}
