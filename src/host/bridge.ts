import { withEnvelope } from './context-output.ts';
import { openHost } from './runtime.ts';
import { syncContext } from './context-sync.ts';
import { runtimeBudget } from './budget.ts';
import { captureTurn, seen, modeFor } from './continuity.ts';
import { safeContext } from './guard.ts';
import { progressText } from './context-output.ts';
import { sessionCommand } from '../storage/persist.ts';

// One authenticated local event per invocation. Arguments come from the enrolled launch command.
export async function bridge() {
  const host = openHost('hetu-stdio');
  try {
    let raw = '';
    process.stdin.setEncoding('utf8');
    for await (const part of process.stdin) {
      raw += part;
      if (raw.length > 524288) throw Error('EVENT_LIMIT');
    }
    const { event, session, text = '', taskId, nativeMemory, publicProgress } = JSON.parse(raw);
    if (
      typeof session !== 'string' ||
      !session.trim() ||
      session.length > 128 ||
      typeof text !== 'string' ||
      !safeContext(text)
    )
      throw Error('INVALID_EVENT');
    const { mode } = modeFor(host);
    const a = host.principal().authContext;
    const writable = a.capabilities.includes('memory:write') && process.env.HETU_AUTO_SAVE !== '0';
    if (mode === 'compatible') return { mode, automatic: false };
    if (mode === 'exclusive' && (nativeMemory !== 'disabled' || !writable))
      throw Error('NATIVE_MEMORY_UNVERIFIED');
    if (['session_start', 'after_compact', 'prompt'].includes(event)) {
      if (!runtimeBudget().policy.count) {
        if (event === 'prompt') captureTurn(host, session, 'user', text);
        return { mode, automatic: false, context: null };
      }
      const context = await withEnvelope(context=>({mode,context}),()=>syncContext(
        host,
        {
          taskId,
          session,
          query: event === 'prompt' ? text.slice(0, 512) : '',
        },
        undefined,
        true,
      ));
      if (event === 'prompt') captureTurn(host, session, 'user', text);
      seen(host, 'last_read');
      if (event !== 'prompt') seen(host, 'last_resume');
      return { mode, context };
    }
    if (!['before_compact', 'progress', 'stop'].includes(event) || !writable)
      throw Error('INVALID_EVENT');
    // A private transcript is never copied to a shared note by this adapter.
    if (publicProgress === undefined) {
      if (event === 'stop') captureTurn(host, session, 'assistant', text);
      return { mode, shared: false };
    }
    if (
      typeof publicProgress !== 'string' ||
      !safeContext(publicProgress) ||
      !progressText(publicProgress)
    )
      throw Error('INVALID_PROGRESS');
    const cmd = sessionCommand(a.ownerId, host.project, progressText(publicProgress));
    cmd.sensitivity = 'normal';
    cmd.provenance.method = 'model-assisted';
    const saved = await host.sp.persistMemory(cmd, host.principal, (rev) => {
      if (event === 'stop') captureTurn(host, session, 'assistant', text, rev);
    });
    seen(host, 'last_write');
    return { mode, shared: true, revisionId: saved.revisionId };
  } finally {
    host.sp.close();
  }
}
