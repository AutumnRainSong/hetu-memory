// Probe: SQLite behaviors critical to Migration 006 design.
// Uses node:sqlite (DatabaseSync). Prints raw output for evidence.
import { DatabaseSync } from 'node:sqlite';

function sep(msg) { console.log('\n=== ' + msg + ' ==='); }

// 1) Does ADD COLUMN allow a column CHECK referencing typeof()?
sep('ADD COLUMN ... CHECK(typeof(gen)=\x27integer\x27 AND gen>=0)');
{
  const d = new DatabaseSync(':memory:');
  d.exec('CREATE TABLE t(id INTEGER PRIMARY KEY AUTOINCREMENT, k TEXT)');
  try {
    d.exec("ALTER TABLE t ADD COLUMN gen INTEGER NOT NULL DEFAULT 0 CHECK(typeof(gen)='integer' AND gen>=0)");
    console.log('ADD COLUMN WITH CHECK: ACCEPTED');
    try { d.exec('UPDATE t SET gen=-1 WHERE id IS NULL'); console.log('  (no rows updated so no error)'); }
    catch (e) { console.log('  gen=-1 check enforced:', e.message); }
    d.exec('INSERT INTO t(k,gen) VALUES(\'x\',0)'); // row id auto
    try { d.exec('UPDATE t SET gen=-1'); console.log('  gen=-1 : NOT enforced (column CHECK dropped by ADD COLUMN?)'); }
    catch (e) { console.log('  gen=-1 check enforced:', e.message); }
  } catch (e) {
    console.log('ADD COLUMN WITH CHECK REJECTED:', e.message);
  }
}

// 2) sqlite_sequence behavior across ALTER TABLE RENAME
sep('sqlite_sequence across RENAME/recreate');
{
  const d = new DatabaseSync(':memory:');
  d.exec('CREATE TABLE t(id INTEGER PRIMARY KEY AUTOINCREMENT, k TEXT)');
  d.exec("INSERT INTO t(k) VALUES('a'),('b')"); // seq=2
  console.log('seq before:', JSON.stringify(d.prepare('SELECT name,seq FROM sqlite_sequence').all()));
  d.exec('ALTER TABLE t RENAME TO t_dep');
  console.log('seq after RENAME->_dep:', JSON.stringify(d.prepare('SELECT name,seq FROM sqlite_sequence').all()));
  d.exec('CREATE TABLE t(id INTEGER PRIMARY KEY AUTOINCREMENT, k TEXT)');
  console.log('seq after CREATE (reuse name):', JSON.stringify(d.prepare('SELECT name,seq FROM sqlite_sequence').all()));
  d.exec('INSERT INTO t(k) VALUES(\'x\')');
  console.log('inserted id into empty recreated t:', JSON.stringify(d.prepare('SELECT id FROM t').all()), 'seq now', JSON.stringify(d.prepare('SELECT name,seq FROM sqlite_sequence').all()));
  d.exec('ALTER TABLE t RENAME TO t_new');
  console.log('seq after RENAME->_new:', JSON.stringify(d.prepare('SELECT name,seq FROM sqlite_sequence').all()));
  d.exec('DROP TABLE t_new');
  console.log('seq after DROP t_new:', JSON.stringify(d.prepare('SELECT name,seq FROM sqlite_sequence').all()));
}

// 3) INSERT INTO sqlite_sequence to restore high-water
sep('INSERT/UPDATE sqlite_sequence high-water');
{
  const d = new DatabaseSync(':memory:');
  d.exec('CREATE TABLE a(id INTEGER PRIMARY KEY AUTOINCREMENT, k TEXT)');
  d.exec('CREATE TABLE b(id INTEGER PRIMARY KEY AUTOINCREMENT, k TEXT)');
  d.exec("INSERT INTO a(k) VALUES('x'),('y')");
  d.exec("INSERT INTO b(k) VALUES('p')");
  console.log('both seq:', JSON.stringify(d.prepare('SELECT name,seq FROM sqlite_sequence ORDER BY name').all()));
  // simulate a was renamed & recreated losing its row: restore via INSERT
  d.exec("DELETE FROM sqlite_sequence WHERE name='a'");
  d.exec("INSERT INTO sqlite_sequence(name,seq) VALUES('a',2)");
  // now insert into a -> next id must be 3
  d.exec("INSERT INTO a(k) VALUES('z')");
  console.log('a ids after restore:', JSON.stringify(d.prepare('SELECT id FROM a ORDER BY id').all()));
  console.log('b seq unaffected:', JSON.stringify(d.prepare('SELECT name,seq FROM sqlite_sequence WHERE name=\'b\'').get()));
}

// 4) MAX(id) when table empty but sequence has history
sep('MAX(id) vs sqlite_sequence history');
{
  const d = new DatabaseSync(':memory:');
  d.exec('CREATE TABLE t(id INTEGER PRIMARY KEY AUTOINCREMENT, k TEXT)');
  d.exec("INSERT INTO t(k) VALUES('a'),('b'),('c')"); // seq 3
  d.exec('DELETE FROM t'); // empty, but seq stays 3
  console.log('MAX(id) in empty table:', JSON.stringify(d.prepare('SELECT MAX(id) m FROM t').get()));
  console.log('sequence:', JSON.stringify(d.prepare('SELECT name,seq FROM sqlite_sequence').get()));
  console.log('=> high-water = MAX(sequence.seq, MAX(id)) = 3 must be preserved');
}

// 5) Full rebuild preserving high-water for an AUTOINCREMENT table
sep('full rebuild high-water protocol (blob_cleanup_tasks analog)');
{
  const d = new DatabaseSync(':memory:');
  d.exec('CREATE TABLE tasks(seq INTEGER PRIMARY KEY AUTOINCREMENT, owner_key TEXT, blob_ref TEXT, kind TEXT, status TEXT, claim_token TEXT, claimed_by TEXT, claimed_at TEXT, retry_count INTEGER NOT NULL DEFAULT 0, last_error TEXT, created_at TEXT, updated_at TEXT)');
  d.exec("INSERT INTO tasks(owner_key,blob_ref,kind,status,claim_token,claimed_by,claimed_at,retry_count,created_at,updated_at) VALUES('o','r1','main','claimed','tok1','w1','2026-01-01T00:00:00Z',0,strftime('%Y-%m-%dT%H:%M:%SZ','now'),strftime('%Y-%m-%dT%H:%M:%SZ','now'))");
  d.exec("INSERT INTO tasks(owner_key,blob_ref,kind,status,retry_count,created_at,updated_at) VALUES('o','r2','main','pending',0,strftime('%Y-%m-%dT%H:%M:%SZ','now'),strftime('%Y-%m-%dT%H:%M:%SZ','now'))");
  d.exec("INSERT INTO tasks(owner_key,blob_ref,kind,status,retry_count,created_at,updated_at) VALUES('o','r3','main','done',0,strftime('%Y-%m-%dT%H:%M:%SZ','now'),strftime('%Y-%m-%dT%H:%M:%SZ','now'))");
  console.log('orig seq:', JSON.stringify(d.prepare('SELECT name,seq FROM sqlite_sequence').all()));
  const hw = Number(d.prepare("SELECT seq FROM sqlite_sequence WHERE name='tasks'").get().seq);
  console.log('read high-water before any rename:', hw);
  d.exec('ALTER TABLE tasks RENAME TO tasks_dep');
  d.exec('CREATE TABLE tasks(seq INTEGER PRIMARY KEY AUTOINCREMENT, owner_key TEXT, blob_ref TEXT, kind TEXT, gen INTEGER NOT NULL DEFAULT 0 CHECK(typeof(gen)=\'integer\' AND gen>=0), status TEXT NOT NULL CHECK(status IN (\'pending\',\'claimed\',\'failed\',\'done\')), claim_token TEXT, claimed_by TEXT, claimed_at INTEGER CHECK(claimed_at IS NULL OR typeof(claimed_at)=\'integer\'), last_error TEXT, terminal_reason TEXT, retry_count INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (strftime(\'%Y-%m-%dT%H:%M:%SZ\',\'now\')), updated_at TEXT NOT NULL DEFAULT (strftime(\'%Y-%m-%dT%H:%M:%SZ\',\'now\')))');
  // copy pending/done rows: claimed_at NULL, gen 0 (parseable claimed handled separately)
  d.exec("INSERT INTO tasks(owner_key,blob_ref,kind,gen,status,claim_token,claimed_by,claimed_at,last_error,terminal_reason,retry_count,created_at,updated_at) SELECT owner_key,blob_ref,kind,0,status,NULL,NULL,NULL,NULL,NULL,retry_count,created_at,updated_at FROM tasks_dep WHERE status<>'claimed'");
  // copy parseable claimed rows -> INTEGER epoch
  d.exec("INSERT INTO tasks(owner_key,blob_ref,kind,gen,status,claim_token,claimed_by,claimed_at,last_error,terminal_reason,retry_count,created_at,updated_at) SELECT owner_key,blob_ref,kind,0,status,claim_token,claimed_by,CAST(strftime('%s',claimed_at) AS INTEGER),NULL,NULL,retry_count,created_at,updated_at FROM tasks_dep WHERE status='claimed' AND claimed_at IS NOT NULL AND strftime('%s',claimed_at) IS NOT NULL");
  d.exec('DROP TABLE tasks_dep');
  d.exec("DELETE FROM sqlite_sequence WHERE name='tasks_dep'");
  console.log('seq rows after rebuild (tasks_dep removed):', JSON.stringify(d.prepare('SELECT name,seq FROM sqlite_sequence').all()));
  // restore high-water: tasks may have seq=3 (rows copied preserve AUTOINCREMENT column value)
  const seqRow = d.prepare("SELECT seq FROM sqlite_sequence WHERE name='tasks'").get();
  console.log('tasks seq currently:', seqRow ? seqRow.seq : 'MISSING');
  if (!seqRow) { d.exec("INSERT INTO sqlite_sequence(name,seq) VALUES('tasks'," + hw + ")"); console.log('restored via INSERT ->', hw); }
  else if (Number(seqRow.seq) < hw) { d.exec("UPDATE sqlite_sequence SET seq=" + hw + " WHERE name='tasks'"); console.log('raised via UPDATE ->', hw); }
  console.log('final tasks seq:', JSON.stringify(d.prepare("SELECT * FROM sqlite_sequence WHERE name='tasks'").get()));
  d.exec("INSERT INTO tasks(owner_key,blob_ref,kind,status) VALUES('o','r-new','main','pending')");
  console.log('new task seq (must be > hw):', JSON.stringify(d.prepare('SELECT seq FROM tasks WHERE blob_ref=\'r-new\'').get()));
  console.log('all copied seqs:', JSON.stringify(d.prepare('SELECT seq,blob_ref,status,typeof(claimed_at) t,claimed_at FROM tasks ORDER BY seq').all()));
}