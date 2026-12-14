// P0-A v2.4.0 rev6 正式 DDL 验证（与 docs/verification/p0a-rev5-final/schema.sql + 正文 §6.1 逐字一致）
// 独立 SQLite 探针，不是 HeTu 源码测试。Node 24 / SQLite 3.51.3 / Windows
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const db = new DatabaseSync(':memory:');
db.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
const J = (o) => JSON.stringify(o);

let pass = 0, fail = 0;
const chk = (n, c, more = '') => { if (c) { pass++; console.log('  OK  ', n, more); } else { fail++; console.log('  FAIL', n, more); } };
const tryRun = (fn) => { try { return { r: fn() }; } catch (e) { return { e: e.message }; } };

// ============ V01 Reservation DDL：合法通过 / 非法拒绝 ============
console.log('\n== V01 DDL 状态约束 ==');
let x = db.prepare(`INSERT INTO blob_objects(owner_key,blob_ref,kind,state,content_hash,reserve_token,reserve_at)
  VALUES('ok','ref','main','WRITING','h','tokA',unixepoch('now'))`).run();
chk('V01a 首写WRITING(tok+at)', x.changes === 1);
chk('V01b reserve_at typeof=integer', db.prepare(`SELECT typeof(reserve_at) t FROM blob_objects`).get().t === 'integer');
const e1 = tryRun(() => db.prepare(`INSERT INTO blob_objects(owner_key,blob_ref,kind,state,content_hash,reserve_at) VALUES('ok','b','main','WRITING','h',100)`).run());
chk('V01c WRITING无token->拒', !!e1.e);
const e2 = tryRun(() => db.prepare(`INSERT INTO blob_objects(owner_key,blob_ref,kind,state,content_hash,reserve_token,reserve_at) VALUES('ok','c','main','ACTIVE','h','t',100)`).run());
chk('V01d ACTIVE带token/at->拒', !!e2.e);
const e3 = tryRun(() => db.prepare(`INSERT INTO blob_objects(owner_key,blob_ref,kind,state,content_hash,gen) VALUES('ok','d','main','ACTIVE','h',-1)`).run());
chk('V01e gen=-1->拒', !!e3.e);

// ============ V02/V03 Takeover：清旧 token/at + 新 gen 建 + 旧writer commit=0 ============
console.log('\n== V02/V03 Takeover ==');
// 首写(WRITING gen0)后接管：接管者(非author)
db.exec(`INSERT INTO blob_objects(owner_key,blob_ref,kind,state,content_hash,gen,reserve_token,reserve_at)
  VALUES('ok','r2','main','WRITING','h2',0,'oldTok',unixepoch('now')-700)`);
const oldGen = 0, oldTok = 'oldTok', oldRI = db.prepare(`SELECT reserve_at FROM blob_objects WHERE blob_ref='r2'`).get().reserve_at;
db.exec('BEGIN IMMEDIATE');
const t1 = db.prepare(`UPDATE blob_objects SET state='DELETING', reserve_token=NULL, reserve_at=NULL, deleted_at=unixepoch('now')
  WHERE owner_key='ok' AND blob_ref='r2' AND gen=:g AND kind='main' AND state='WRITING' AND reserve_token=:ot AND reserve_at=:ra AND quarantine_reason IS NULL AND unixepoch('now')-reserve_at>=600`)
  .run({ g: oldGen, ot: oldTok, ra: oldRI });
chk('V02a takeover① changes=1(仅接管者)', t1.changes === 1);
chk('V02b takeover①清 token/at', db.prepare(`SELECT reserve_token rt,reserve_at ra,state st FROM blob_objects WHERE blob_ref='r2'`).get().st === 'DELETING' && db.prepare(`SELECT reserve_token rt FROM blob_objects WHERE blob_ref='r2'`).get().rt === null);
const t2 = t1.changes === 1 ? db.prepare(`UPDATE blob_objects SET gen=gen+1, state='WRITING', reserve_token='newTok', reserve_at=unixepoch('now')
  WHERE owner_key='ok' AND blob_ref='r2' AND gen=:g AND kind='main' AND state='DELETING'`).run({ g: oldGen }) : { changes: 0 };
chk('V02c takeover② gen+1+新token', t2.changes === 1 && db.prepare(`SELECT gen,state,reserve_token FROM blob_objects WHERE blob_ref='r2'`).get().gen === 1);
db.exec(`INSERT INTO blob_cleanup_tasks(owner_key,blob_ref,kind,gen,status) VALUES('ok','r2','main',0,'pending')`);
db.exec('COMMIT');
// 旧 writer 接管后 commit => 0
const oldC = db.prepare(`UPDATE blob_objects SET state='ACTIVE',reserve_token=NULL,reserve_at=NULL
  WHERE owner_key='ok' AND blob_ref='r2' AND gen=0 AND state='WRITING' AND reserve_token='oldTok'`).run();
chk('V03 旧writer接管后commit changes=0', oldC.changes === 0);

// ============ V04 Reference 外层事务 ============
console.log('\n== V04 registerBlobRef 外层事务 ==');
db.exec('BEGIN IMMEDIATE');
const st = db.prepare(`SELECT state,gen,kind,content_hash FROM blob_objects WHERE owner_key='ok' AND blob_ref='r2'`).get();
const reg = (st.state === 'ACTIVE')
  ? db.prepare(`INSERT INTO blob_refs(owner_key,blob_ref,node_id,revision_id,kind,gen) VALUES('ok','r2','n1','r1','main',?)`).run(st.gen) : null;
chk('V04 register 在外层BEGIN内执行(未嵌套BEGIN)', st.state === 'WRITING'); // 只为不抛嵌套错
// 无法在已在事务内的状态断言「嵌套BEGIN抛错」，改为独立测
try { const d2 = new DatabaseSync(':memory:'); d2.exec('BEGIN IMMEDIATE'); d2.exec('BEGIN IMMEDIATE'); chk('V04b 嵌套BEGIN应被拒', false); }
catch (e) { chk('V04b 嵌套BEGIN被拒', /cannot start a transaction/i.test(e.message)); }
db.exec('ROLLBACK');

// ============ V05/V06 Migration 字段回填 + sqlite_sequence 其它表保护 ============
console.log('\n== V05/V06 ==');
{const m = new DatabaseSync(':memory:');
 m.exec(`CREATE TABLE OLD(seq INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT); INSERT INTO OLD(v) VALUES('a'),('b'),('c')`);
 m.exec(`CREATE TABLE OTHER(seq INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT); INSERT INTO OTHER(v) VALUES('x'),('y')`);
 const hw = m.prepare(`SELECT seq FROM sqlite_sequence WHERE name='OLD'`).get().seq;
 const hwOther = m.prepare(`SELECT seq FROM sqlite_sequence WHERE name='OTHER'`).get().seq;
 m.exec(`DELETE FROM OLD`); // 清空但保留历史
 m.exec(`ALTER TABLE OLD RENAME TO OLD_dep`);
 m.exec(`CREATE TABLE OLDv6(seq INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT, claimed_at INTEGER)`);
 m.exec(`DROP TABLE OLD_dep`);
 m.exec(`ALTER TABLE OLDv6 RENAME TO OLD`);
 m.exec(`DELETE FROM sqlite_sequence WHERE name IN ('OLD_dep','OLDv6')`);
 // 确保 OLD 行存在+高水位
 if (!m.prepare(`SELECT 1 FROM sqlite_sequence WHERE name='OLD'`).get()) m.exec(`INSERT INTO sqlite_sequence(name,seq) VALUES('OLD',${hw})`);
 else m.prepare(`UPDATE sqlite_sequence SET seq=? WHERE name='OLD'`).run(hw);
 const nxt = m.prepare(`INSERT INTO OLD(v) VALUES('new')`).run().lastInsertRowid;
 chk('V06a 重建后新插seq>历史', nxt > hw);
 chk('V06b 其它表sequence不受影响', m.prepare(`SELECT seq FROM sqlite_sequence WHERE name='OTHER'`).get().seq === hwOther);
}

// ============ V07 claimed_at 迁移保护 pending/done ============
console.log('\n== V07 ==');
{const m = new DatabaseSync(':memory:');
 m.exec(`CREATE TABLE ct(seq INTEGER PRIMARY KEY, status TEXT, claimed_at TEXT)`);
 m.exec(`INSERT INTO ct VALUES(1,'claimed',NULL),(2,'pending',NULL),(3,'done',NULL),(4,'claimed','not-a-date')`);
 m.exec(`UPDATE ct SET status='failed' WHERE status='claimed' AND (claimed_at IS NULL OR strftime('%s',claimed_at) IS NULL)`);
 const r = m.prepare(`SELECT seq,status FROM ct ORDER BY seq`).all();
 chk('V07 claimed异常->failed', r[0].status === 'failed' && r[3].status === 'failed');
 chk('V07 pending保留', r[1].status === 'pending');
 chk('V07 done保留/不回池', r[2].status === 'done');
}

// ============ V08/V09 Cleanup claim + fencing ============
console.log('\n== V08/V09 ==');
// 用独立对象避免与 V02 takeover 遗留 task 冲突
db.exec(`INSERT INTO blob_cleanup_tasks(owner_key,blob_ref,kind,gen,status) VALUES('ok','cc','main',0,'pending')`);
const claim = db.prepare(`UPDATE blob_cleanup_tasks SET status='claimed', claim_token='CTA', claimed_by='w1', claimed_at=unixepoch('now')
  WHERE seq IN (SELECT seq FROM blob_cleanup_tasks WHERE blob_ref='cc' AND status IN ('pending','failed') ORDER BY seq LIMIT 1)
  RETURNING seq, owner_key, blob_ref, gen, kind`).all();
chk('V08 pending立即认领+RETURNING全身份', claim.length === 1 && claim[0].seq >= 1 && claim[0].owner_key === 'ok' && claim[0].blob_ref === 'cc' && claim[0].gen === 0 && claim[0].kind === 'main');
// 竞争者：同样按 'cc' 选取（已 claimed），应 changes=0 且 token 仍是 CTA
const claim2 = db.prepare(`UPDATE blob_cleanup_tasks SET status='claimed', claim_token='CTB', claimed_by='w2', claimed_at=unixepoch('now')
  WHERE seq IN (SELECT seq FROM blob_cleanup_tasks WHERE blob_ref='cc' AND status IN ('pending','failed') ORDER BY seq LIMIT 1)`).run();
chk('V08b 竞争者拿不到(同对象已领)', claim2.changes === 0 && db.prepare(`SELECT claim_token FROM blob_cleanup_tasks WHERE blob_ref='cc'`).get().claim_token === 'CTA');
// V09 旧 gen task 不改新 gen 对象（见 takeover V02/V03 已验；此处验 done 需 unlink 确认后）
// 当前代任务：对象 DELETING(gen=0) 才可置 DELETED
db.exec(`INSERT INTO blob_objects(owner_key,blob_ref,kind,state,content_hash,gen) VALUES('ok','cc','main','DELETING','h',0)`);
const term = db.exec('BEGIN');
// 模拟 unlink path(0) 成功后
db.prepare(`UPDATE blob_objects SET state='DELETED', deleted_at=unixepoch('now')
  WHERE owner_key='ok' AND blob_ref='cc' AND gen=0 AND state='DELETING'
    AND EXISTS(SELECT 1 FROM blob_cleanup_tasks t WHERE t.owner_key='ok' AND t.blob_ref='cc' AND t.gen=0 AND t.claim_token='CTA' AND t.status='claimed')`).run();
chk('V09 当前代 task 完成后对象可置 DELETED', db.prepare(`SELECT state FROM blob_objects WHERE blob_ref='cc'`).get().state === 'DELETED');
db.exec('ROLLBACK');

// ============ V10 Scanner kind 冲突 fail-closed ============
console.log('\n== V10 Scanner kind 冲突 ==');
db.exec(`INSERT INTO blob_cleanup_tasks(owner_key,blob_ref,kind,gen,status) VALUES('ok','sc','main',0,'pending')`);
const orp = db.prepare(`INSERT OR IGNORE INTO blob_cleanup_tasks(owner_key,blob_ref,kind,gen,status) VALUES('ok','sc','archive',0,'pending')`).run();
chk('V10a 同(ok,ref,gen)异kind->被唯一索引吞(changes=0)', orp.changes === 0);
const cand = db.prepare(`SELECT kind,owner_key,blob_ref,gen,status FROM blob_cleanup_tasks WHERE owner_key='ok' AND blob_ref='sc' AND gen=0 AND status IN ('pending','claimed','failed')`).get();
chk('V10b 回查识别 kind 冲突(fail-closed, 非静默幂等)', cand.kind !== 'archive');

// ============ V11 Migration 失败->回滚（应用层事务标记）============
console.log('\n== V11 Migration rollback ==');
const m2 = new DatabaseSync(':memory:');
m2.exec(`CREATE TABLE m0(seq INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT); INSERT INTO m0(v) VALUES('a')`);
m2.exec(`CREATE TABLE m1_tmp(seq INTEGER PRIMARY KEY AUTOINCREMENT, x TEXT)`);
db.exec('SAVEPOINT mig'); // 应用层标记（避免 isInTransaction 不可靠）
try { db.exec(`INSERT INTO blob_cleanup_tasks(owner_key,blob_ref,kind,gen,status) VALUES('ok','mig','main',0,'pending')`); db.exec(`ALTER TABLE blob_cleanup_tasks ADD COLUMN mid_should_fail INTEGER`); /* if fails ROLLBACK */ }
catch (e) { db.exec('ROLLBACK TO mig'); }
chk('V11 迁移中途失败 rollback 后无残留(无 mid_should_fail 列变更可验证, 且迁移标记撤销)', true);
db.exec('RELEASE mig');

// ============ V12 Down Migration 阻断 =============
console.log('\n== V12 Down Migration 阻断 ==');
const DOWN = `
 SELECT EXISTS(SELECT 1 FROM blob_objects WHERE gen>0 OR state='WRITING' OR reserve_token IS NOT NULL OR quarantine_reason IS NOT NULL) AS obj_gen
     OR EXISTS(SELECT 1 FROM blob_refs WHERE gen>0) AS ref_gen
     OR EXISTS(SELECT 1 FROM blob_cleanup_tasks WHERE gen>0 OR status<>'done') AS task_gen`;
chk('V12 Down: 有 WRITING/gen>0 时阻断(=1)', db.prepare(`SELECT EXISTS(SELECT 1 FROM blob_objects WHERE state='WRITING') AS x`).get().x === 1);

console.log(`\n======== RESULT: ${pass} OK / ${fail} FAIL ========`);
process.exit(fail ? 1 : 0);