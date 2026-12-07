// Phase A verification: A-VERIFY-01 / 02 / A6 / Down — plain JS (runs under --experimental-strip-types for .ts imports)
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { runMigrations } from '../../../src/storage/migrate.ts';

process.env.R4_QA_STRICT = '1';
const OK = [];
const FAIL = [];
const pass = (n, d = '') => { OK.push(n); console.log(`PASS  ${n}${d ? ' — ' + d : ''}`); };
const fail = (n, d = '') => { FAIL.push(n); console.log(`FAIL  ${n}${d ? ' — ' + d : ''}`); };
const assert = (cond, m) => { if (!cond) throw new Error(m); };

console.log(`NODE=${process.version}`);
console.log(`OS=${process.platform} ${process.arch}`);
{
  const d = new DatabaseSync(':memory:');
  console.log(`SQLITE=${d.prepare('select sqlite_version() v').get().v}`);
  d.close();
}

function build005(d) {
  const r = runMigrations(d, { target: 5 });
  const applied = (r.applied ?? []);
  assert(applied.includes(5), `runner applied up to 005 (${JSON.stringify(applied)})`);
  d.exec(`INSERT INTO blob_objects(owner_key,blob_ref,kind,state,content_hash,size_bytes) VALUES
    ('okA','ws/okA/blobs/aa/aaaa','main','ACTIVE','sha256:'||hex(randomblob(32)),123),
    ('okA','ws/okA/blobs/bb/bbbb','archive','DELETING','sha256:'||hex(randomblob(32)),456),
    ('okA','ws/okA/blobs/cc/cccc','archive','DELETED','sha256:'||hex(randomblob(32)),NULL)`);
  d.exec(`INSERT INTO blob_refs(owner_key,blob_ref,node_id,revision_id,kind) VALUES
    ('okA','ws/okA/blobs/aa/aaaa','n1','r1','main'),
    ('okA','ws/okA/blobs/aa/aaaa','n2','r2','main'),
    ('okA','ws/okA/blobs/bb/bbbb','n1','r1','archive')`);
  d.exec(`INSERT INTO blob_cleanup_tasks(owner_key,blob_ref,kind,status,claim_token,claimed_by,claimed_at,retry_count,last_error,created_at,updated_at) VALUES
    ('okA','ws/okA/blobs/bb/bbbb','main','pending',NULL,NULL,NULL,0,NULL,strftime('%Y-%m-%dT%H:%M:%SZ','now'),strftime('%Y-%m-%dT%H:%M:%SZ','now')),
    ('okA','ws/okA/blobs/cc/cccc','archive','claimed','tok-valid','w1','2026-01-01T10:00:00Z',0,NULL,strftime('%Y-%m-%dT%H:%M:%SZ','now'),strftime('%Y-%m-%dT%H:%M:%SZ','now')),
    ('okA','ws/okA/blobs/cd/cdcd','main','claimed','tok-bad','w2','not-a-date',2,'old-err',strftime('%Y-%m-%dT%H:%M:%SZ','now'),strftime('%Y-%m-%dT%H:%M:%SZ','now')),
    ('okA','ws/okA/blobs/dd/dddd','main','failed',NULL,NULL,NULL,1,'orig-failed-err',strftime('%Y-%m-%dT%H:%M:%SZ','now'),strftime('%Y-%m-%dT%H:%M:%SZ','now')),
    ('okA','ws/okA/blobs/ee/eeee','archive','done',NULL,NULL,NULL,0,NULL,strftime('%Y-%m-%dT%H:%M:%SZ','now'),strftime('%Y-%m-%dT%H:%M:%SZ','now'))`);
}
function newDb() {
  const dir = mkdtempSync(join(tmpdir(), 'hetu-v6-'));
  return { dir, d: new DatabaseSync(join(dir, 'hetu.db')) };
}

// A-VERIFY-01
{
  const { dir, d } = newDb();
  try {
    build005(d);
    const hwBefore = Number(d.prepare("SELECT seq FROM sqlite_sequence WHERE name='blob_cleanup_tasks'").get().seq);
    assert(hwBefore === 5, `cleanup hw before=${hwBefore}`);

    const up = runMigrations(d, {});
    const applied = up.applied ?? [];
    assert(applied.includes(6), `applied contains 6: ${JSON.stringify(applied)}`);

    const objs = d.prepare('PRAGMA table_info(blob_objects)').all().map(c => c.name);
    for (const c of ['gen', 'reserve_token', 'reserve_at', 'quarantine_reason'])
      assert(objs.includes(c), `blob_objects has ${c}`);
    const obj = d.prepare('SELECT state,gen,reserve_token,reserve_at,quarantine_reason FROM blob_objects').all();
    assert(obj.length === 3);
    assert(obj.every(o => o.gen === 0 && o.reserve_token === null && o.reserve_at === null && o.quarantine_reason === null));
    assert(obj.some(o => o.state === 'DELETING'), 'DELETING preserved (not revived)');
    assert(obj.some(o => o.state === 'DELETED'), 'DELETED logical row preserved');
    assert(obj.some(o => o.state === 'ACTIVE'), 'ACTIVE preserved');
    d.prepare(`INSERT INTO blob_objects(owner_key,blob_ref,kind,state,gen,content_hash,reserve_token,reserve_at) VALUES('okA','ws/z','main','WRITING',0,'sha256:'||hex(randomblob(32)),'tok',1700000000)`).run();
    pass('AV1.1', 'blob_objects rebuilt: gen=0 all, WRITING allowed');

    let thrown = false;
    try { d.prepare(`INSERT INTO blob_objects(owner_key,blob_ref,kind,state,gen,content_hash,reserve_token) VALUES('okA','ws/y','main','WRITING',0,'sha256:'||hex(randomblob(32)),'tok')`).run(); } catch { thrown = true; }
    assert(thrown, 'WRITING without reserve_at rejected');
    pass('AV1.2', 'formal state CHECK enforced');

    const refs = d.prepare('SELECT node_id,revision_id,kind,gen FROM blob_refs ORDER BY seq').all();
    assert(refs.length === 3 && refs.every(r => r.gen === 0), 'blob_refs gen=0 backfill');
    let nodeDup = false;
    try { d.prepare(`INSERT INTO blob_refs(owner_key,blob_ref,node_id,revision_id,kind,gen) VALUES('okA','ws/okA/blobs/aa/aaaa','n-other','r1','main',0)`).run(); } catch (e) { nodeDup = /UNIQUE/.test(e.message); }
    assert(nodeDup, 'same (owner,ref,rev,kind) different node_id REJECTED (A2)');
    pass('AV1.3', 'blob_refs UNIQUE (owner,ref,rev,kind) preserved; gen=0');

    const t = d.prepare(`SELECT seq,status,claim_token,claimed_by,claimed_at,typeof(claimed_at) ty,retry_count,last_error FROM blob_cleanup_tasks ORDER BY seq`).all();
    assert(t.length === 5, `tasks ${t.length}`);
    assert(t[0].status === 'pending' && t[0].claimed_at === null);
    assert(t[1].status === 'claimed' && t[1].ty === 'integer' && t[1].claim_token === 'tok-valid', `valid ${JSON.stringify(t[1])}`);
    assert(t[2].status === 'failed' && t[2].claim_token === null && t[2].claimed_at === null && t[2].retry_count === 3, `unparseable ${JSON.stringify(t[2])}`);
    assert(t[3].status === 'failed');
    // §3.2：failed 任务的 last_error 必须保留（不得因复制清 NULL）
    assert(t[3].last_error === 'orig-failed-err', `failed last_error preserved: ${JSON.stringify(t[3])}`);
    assert(t[4].status === 'done');
    pass('AV1.4', 'claimed_at TEXT->INTEGER migration correct');

    // §3.1：blob_cleanup_tasks 的 kind CHECK 必须强制执行（坏 kind 拒绝）
    let kindBad = false;
    try { d.exec(`INSERT INTO blob_cleanup_tasks(owner_key,blob_ref,kind,status,gen) VALUES('okA','ws/badkind','bad','pending',0)`); } catch (e) { kindBad = /CHECK/.test(e.message); }
    assert(kindBad, 'blob_cleanup_tasks kind CHECK enforced (main/archive only)');
    pass('AV1.4b', 'blob_cleanup_tasks kind CHECK enforced (main/archive only)');

    const hwAfter = Number(d.prepare("SELECT seq FROM sqlite_sequence WHERE name='blob_cleanup_tasks'").get().seq);
    assert(hwAfter >= 5, `hw after=${hwAfter}`);
    d.exec(`INSERT INTO blob_cleanup_tasks(owner_key,blob_ref,kind,status,gen) VALUES('okA','ws/new','main','pending',0)`);
    const newId = Number(d.prepare("SELECT seq FROM blob_cleanup_tasks WHERE blob_ref='ws/new'").get().seq);
    assert(newId > 5, `new seq ${newId} > 5`);
    pass('AV1.5', `sqlite_sequence high-water preserved; new seq ${newId} > 5`);
    pass('AV1', 'real Migration 005->006 via runner succeeded');
  } catch (e) {
    fail('AV1', e.stack || e.message);
  } finally { d.close(); rmSync(dir, { recursive: true, force: true }); }
}

// A-VERIFY-02
{
  const { dir, d } = newDb();
  try {
    build005(d);
    runMigrations(d, {});
    const objs = d.prepare('PRAGMA table_info(blob_objects)').all();
    const names = objs.map(o => o.name);
    const expectOrder = ['owner_key', 'blob_ref', 'kind', 'state', 'content_hash', 'size_bytes', 'gen', 'reserve_token', 'reserve_at', 'quarantine_reason', 'created_at', 'deleted_at'];
    assert(JSON.stringify(names) === JSON.stringify(expectOrder), `blob_objects col order: ${names.join(',')}`);
    const pks = objs.filter(o => o.pk).map(o => o.name).sort();
    assert(JSON.stringify(pks) === JSON.stringify(['blob_ref', 'owner_key']), 'PK correct');
    const idx = d.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='blob_objects' ORDER BY name").all().map(i => i.name);
    assert(idx.includes('idx_blob_objects_state') && idx.includes('idx_blob_writing') && idx.includes('idx_blob_quarantine'), `blob_objects idx ${idx}`);
    const refNames = d.prepare('PRAGMA table_info(blob_refs)').all().map(c => c.name);
    assert(refNames.includes('gen'), 'blob_refs has gen');
    const refIdx = d.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='blob_refs' ORDER BY name").all().map(i => i.name);
    assert(refIdx.includes('idx_blob_refs_gen'), 'blob_refs idx');
    const taskNames = d.prepare('PRAGMA table_info(blob_cleanup_tasks)').all().map(c => c.name);
    for (const c of ['gen','claimed_at','terminal_reason','retry_count','last_error','updated_at','created_at','claim_token','claimed_by']) assert(taskNames.includes(c), `cleanup ${c}`);
    const taskIdx = d.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='blob_cleanup_tasks' ORDER BY name").all().map(i => i.name);
    assert(taskIdx.includes('idx_cleanup_active_v6'), `cleanup idx ${taskIdx}`);
    assert(!taskIdx.includes('idx_cleanup_active'), 'old idx_cleanup_active dropped');
    d.exec(`INSERT INTO blob_cleanup_tasks(owner_key,blob_ref,kind,status,gen) VALUES('okA','q','main','pending',1)`);
    d.exec(`INSERT INTO blob_cleanup_tasks(owner_key,blob_ref,kind,status,gen) VALUES('okA','q','main','pending',2)`);
    let uniq = false;
    try { d.exec(`INSERT INTO blob_cleanup_tasks(owner_key,blob_ref,kind,status,gen) VALUES('okA','q','main','pending',1)`); } catch (e) { uniq = /UNIQUE/.test(e.message); }
    assert(uniq, 'cleanup partial unique (owner,ref,gen) enforced');
    const fk = d.prepare('PRAGMA foreign_key_check').all();
    assert(fk.length === 0, 'foreign_key_check clean');
    pass('AV2', 'migrated schema matches formal DDL (order/PK/index/CHECK/UNIQUE/FK)');
  } catch (e) {
    fail('AV2', e.stack || e.message);
  } finally { d.close(); rmSync(dir, { recursive: true, force: true }); }
}

// A6 rollback
{
  const { dir, d } = newDb();
  try {
    build005(d);
    const hwBefore = JSON.stringify(d.prepare('SELECT * FROM sqlite_sequence ORDER BY name').all());
    const m006 = (await import('../../../src/storage/migrations/006_generation_reservation.ts')).migration;
    d.exec('BEGIN IMMEDIATE');
    m006.up(d);
    d.exec('ROLLBACK');
    const objs = d.prepare('PRAGMA table_info(blob_objects)').all().map(c => c.name);
    assert(!objs.includes('gen'), 'blob_objects back to 005 after rollback');
    const ci = d.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='blob_cleanup_tasks'").all().map(i => i.name);
    assert(ci.includes('idx_cleanup_active') && !ci.includes('idx_cleanup_active_v6'), 'cleanup index restored to 005');
    assert(hwBefore === JSON.stringify(d.prepare('SELECT * FROM sqlite_sequence ORDER BY name').all()), 'sqlite_sequence restored');
    assert(Number(d.prepare("SELECT seq FROM blob_cleanup_tasks WHERE blob_ref='ws/okA/blobs/bb/bbbb'").get().seq) === 1, 'cleanup task intact');
    assert(d.prepare("SELECT state FROM blob_objects WHERE blob_ref='ws/okA/blobs/aa/aaaa'").get().state === 'ACTIVE', 'object ACTIVE');
    const up = runMigrations(d, {});
    assert((up.applied ?? []).includes(6), 'clean retry applies 006');
    pass('AV6', 'mid-migration ROLLBACK restores 005 fully; clean retry succeeds');
  } catch (e) {
    fail('AV6', e.stack || e.message);
  } finally { d.close(); rmSync(dir, { recursive: true, force: true }); }
}

// Down refusal
{
  const { dir, d } = newDb();
  try {
    build005(d);
    runMigrations(d, {});
    d.exec(`INSERT INTO blob_objects(owner_key,blob_ref,kind,state,gen,content_hash,reserve_token,reserve_at) VALUES('okA','ws/g1','main','WRITING',1,'sha256:'||hex(randomblob(32)),'tok',1700000000)`);
    d.exec(`INSERT INTO blob_refs(owner_key,blob_ref,node_id,revision_id,kind,gen) VALUES('okA','ws/g1','n9','r9','main',1)`);
    const m006 = (await import('../../../src/storage/migrations/006_generation_reservation.ts')).migration;
    let refused = false;
    try { m006.down(d); } catch (e) { refused = /MIGRATION_ABORTED/.test(e.message); }
    assert(refused, 'Down refused on gen>0/WRITING');
    assert(d.prepare('PRAGMA table_info(blob_objects)').all().map(c => c.name).includes('gen'), 'schema untouched after refusal');
    pass('AVDown', 'Down migration safe-rejects on gen>0/WRITING');
  } catch (e) {
    fail('AVDown', e.stack || e.message);
  } finally { d.close(); rmSync(dir, { recursive: true, force: true }); }
}

console.log(`\n==== SUMMARY ====`);
console.log(`PASS: ${OK.length}`);
console.log(`FAIL: ${FAIL.length}`);
if (FAIL.length) { console.log('FAILED: ' + FAIL.join(', ')); process.exitCode = 1; }
else console.log('ALL PHASE-A MIGRATION CHECKS PASSED');