import { expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, readdirSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { DatabaseSync } from '../../src/storage/sqlite.ts';
import { runMigrations } from '../../src/storage/migrate.ts';
import { openLocalProject, defaultProjectSettings } from '../../src/host/local-project.ts';
import { enrollMcp } from '../../src/host/connections.ts';
import { panel } from '../../src/host/panel.ts';
import { authorizeObservation, observe, changes } from '../../src/host/observe.ts';
import { overview } from '../../src/host/collaboration.ts';

it('snapshots 021 before adding priorities and leaves no partial tables after failure',()=>{
  const dir=mkdtempSync(join(tmpdir(),'hetu-021-'));
  const db=new DatabaseSync(join(dir,'memory.sqlite'));
  try{
    runMigrations(db,{target:21});
    db.exec("CREATE TRIGGER fail22 BEFORE INSERT ON schema_migrations WHEN NEW.version=22 BEGIN SELECT RAISE(ABORT,'stop22'); END");
    expect(()=>runMigrations(db)).toThrow('stop22');
    expect(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_hits'").get()).toBeUndefined();
    db.exec('DROP TRIGGER fail22');
    expect(runMigrations(db)).toEqual({applied:[22]});
    expect(readdirSync(dir).filter(name=>name.startsWith('.hetu-before-21-'))).toHaveLength(2);
    expect(runMigrations(db)).toEqual({applied:[]});
  }finally{db.close();rmSync(dir,{recursive:true,force:true});}
});
it('backs up a real WAL database, rolls back an injected upgrade error and refuses old writers', () => {
  const root = mkdtempSync(join(tmpdir(), 'hetu-upgrade-')),
    file = join(root, 'memory.sqlite');
  const db = new DatabaseSync(file);
  const Old = createRequire(import.meta.url)('node:sqlite').DatabaseSync;
  const old = new Old(file);
  try {
    db.exec('PRAGMA journal_mode=WAL');
    runMigrations(db, { target: 19 });
    old.exec("INSERT INTO agent_state(agent_id,owner_id) VALUES('before','owner')");
    db.exec(
      "CREATE TRIGGER inject BEFORE INSERT ON schema_migrations WHEN NEW.version=21 BEGIN SELECT RAISE(ABORT,'upgrade_test'); END",
    );
    expect(() => runMigrations(db)).toThrow('upgrade_test');
    expect(db.prepare('SELECT max(version) v FROM schema_migrations').get()?.v).toBe(19);
    expect(
      db.prepare("SELECT name FROM sqlite_schema WHERE name='work_presence'").get(),
    ).toBeUndefined();
    db.exec('DROP TRIGGER inject');
    expect(runMigrations(db)).toEqual({ applied: [20, 21, 22] });
    expect(() => old.exec('UPDATE agent_state SET disabled=1')).toThrow(/hetu_writer21/);
    const saves = readdirSync(root).filter((n) => n.startsWith('.hetu-before-19-'));
    expect(saves.length).toBe(2);
    for (const save of saves) {
      const copy = new DatabaseSync(join(root, save, 'memory.sqlite'), { readOnly: true });
      try {
        expect(copy.prepare('SELECT max(version) v FROM schema_migrations').get()?.v).toBe(19);
        expect(copy.prepare('SELECT agent_id FROM agent_state').get()?.agent_id).toBe('before');
      } finally {
        copy.close();
      }
    }
  } finally {
    old.close();
    db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
});
it('observes only authorized active paths and reports indirect impacts without assigning file authors', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hetu-paths-')),
    root = join(dir, 'project'),
    code = join(dir, 'src');
  const db = new DatabaseSync(':memory:');
  try {
    mkdirSync(root);
    mkdirSync(code);
    runMigrations(db);
    db.exec(
      "INSERT INTO agent_state(agent_id,owner_id) VALUES('dev','own');INSERT INTO agent_membership VALUES('dev','proj')",
    );
    const work = (id: string, provides: string[], dependsOn: string[]) =>
      db
        .prepare(
          "INSERT INTO work_presence VALUES('own','proj','dev',?,'v',?,unixepoch()+120,'g',NULL)",
        )
        .run(id, JSON.stringify({ workingOn: [], provides, dependsOn }));
    work('1', ['view'], ['GET /orders']);
    work('2', ['GET /orders'], ['table.sql']);
    work('3', ['table.sql'], ['.env', '../app.ts']);
    expect(() => authorizeObservation(db, 'own', 'proj', root, dir)).toThrow();
    authorizeObservation(db, 'own', 'proj', root, code);
    observe(db, 'own', 'proj');
    writeFileSync(join(code, 'table.sql'), 'query');
    writeFileSync(join(code, '.env'), 'no');
    observe(db, 'own', 'proj');
    expect(changes(db, 'own', 'proj').map((r) => r.topic)).toEqual(['table.sql']);
    const rows = overview(db, 'own', 'proj').workers;
    expect(rows[0].alerts.some((a) => a.kind === 'indirect' && a.topic === 'table.sql')).toBe(true);
    expect(rows[2].alerts.find((a) => a.kind === 'file_changed')?.agent).toBe('');
    authorizeObservation(db, 'own', 'proj', root, '');
    expect(changes(db, 'own', 'proj')).toHaveLength(0);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});
it('switches hosts across compaction, scopes transcript access and checks exclusive mode before accepting an event', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hetu-events-')),
    root = join(dir, 'db');
  const { settings } = openLocalProject(root, defaultProjectSettings);
  const cfg = enrollMcp(root, 'dev');
  const second = enrollMcp(root, 'new');
  const agent = Object.keys(cfg.mcpServers)[0];
  const db = new DatabaseSync(join(root, 'memory.sqlite'));
  const dispatch = panel(root, db, settings.workspace, settings.project, settings.agent);
  const run = async (action: string, data: object = {}) =>
    (await dispatch({ action, agent, ...data }, 'test')) as any;
  function event(event: string, options: object = {}, other = false) {
    const launch = Object.values((other ? second : cfg).mcpServers)[0];
    const out = spawnSync(launch.command, [...launch.args, '--event'], {
      input: JSON.stringify({ event, session: 'local', ...options }),
      encoding: 'utf8',
      timeout: 15000,
    });
    return out.status === 0 ? JSON.parse(out.stdout) : null;
  }
  try {
    writeFileSync(join(root,'project.json'),JSON.stringify({...settings,tokenCap:50}));
    expect(event('session_start').mode).toBe('priority');
    expect(JSON.parse(readFileSync(join(root,'project.json'),'utf8')).tokenCap).toBe(50);
    expect(readdirSync(join(root,'logs')).some(f=>readFileSync(join(root,'logs',f),'utf8').includes('bridge.budget'))).toBe(true);
    writeFileSync(join(root,'project.json'),JSON.stringify(settings));
    expect(event('prompt', { text: 'no retention' }).mode).toBe('priority');
    expect((await run('sources')).rows).toHaveLength(0);
    await expect(run('access', { mode: 'exclusive', capture: false })).rejects.toThrow(
      'ADAPTER_REQUIRED',
    );
    await run('access', { mode: 'priority', capture: true });
    event('prompt', { text: 'private source' });
    const result = event('stop', {
      text: 'unabridged private response',
      publicProgress: 'order checkpoint',
    });
    expect(result.shared).toBe(true);
    const rows = (await run('sources')).rows;
    expect(rows).toHaveLength(2);
    expect(rows.some((r: { body: string }) => r.body === 'private source')).toBe(true);
    expect(
      db
        .prepare('SELECT body FROM original_turns')
        .all()
        .every((r) => String(r.body).startsWith('hetu-gcm1.')),
    ).toBe(true);
    expect(rows.every((r: { revisions: string }) => r.revisions === result.revisionId)).toBe(true);
    expect(JSON.stringify(event('after_compact'))).toContain('order checkpoint');
    const restore = JSON.stringify(event('session_start', {}, true));
    expect(restore).toContain('order checkpoint');
    expect(restore).not.toContain('private');
    expect((await run('sources', { agent: Object.keys(second.mcpServers)[0] })).rows).toHaveLength(
      0,
    );
    await run('access', { mode: 'exclusive', capture: false });
    expect(event('session_start')).toBeNull();
    expect(event('session_start', { nativeMemory: 'disabled' }).mode).toBe('exclusive');
    await run('access', { mode: 'compatible', capture: false });
    expect(event('prompt', { text: 'orders' })).toEqual({ mode: 'compatible', automatic: false });
    await run('eraseTurn', { id: rows[0].id, hash: rows[0].hash, confirm: '删除原文' });
    expect((await run('sources')).rows).toHaveLength(1);
    expect(readFileSync(join(root, 'project.json'), 'utf8')).not.toContain('private source');
    const config = join(root, 'project.json');
    writeFileSync(
      config,
      JSON.stringify({ ...JSON.parse(readFileSync(config, 'utf8')), contextLevel: 0 }),
    );
    expect(event('session_start', {}, true)).toMatchObject({ automatic: false, context: null });
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}, 60000);

it('shares a controller across local clients and degrades on controller exit', async () => {
  const { shareModel, controller } = await import('../../src/coordination/inference-bus.ts');
  const root = mkdtempSync(join(tmpdir(), 'hetu-inference-')),
    file = join(root, 'workspace');
  const close = shareModel(file, async (text) => ({ size: text.length }));
  try {
    for (let i = 0; i < 100 && !controller(file); i++) await new Promise((r) => setTimeout(r, 10));
    expect(controller(file)).toBe(true);
    const { promisify } = await import('node:util');
    const { execFile } = await import('node:child_process');
    const call = async () =>
      JSON.parse(
        (
          await promisify(execFile)(
            process.execPath,
            [
              '--experimental-transform-types',
              '--input-type=module',
              '-e',
              `
 import {requestPrediction} from './src/coordination/inference-bus.ts';
 console.log(JSON.stringify(await requestPrediction(process.argv[1],'sample')));
 `,
              file,
            ],
            { timeout: 15000 },
          )
        ).stdout,
      );
    expect(await Promise.all([call(), call()])).toEqual([{ size: 6 }, { size: 6 }]);
    close();
    expect(await call()).toBeNull();
  } finally {
    close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}, 40000);
