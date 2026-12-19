import sys, time, json, math, os, tempfile, sqlite3, struct, statistics
from pathlib import Path
kind=sys.argv[1]
seed=973
def vec():
 global seed
 v=[]
 for i in range(64):
  seed=(1664525*seed+1013904223) % 2**32
  v.append(seed/2**32-.5)
 n=math.sqrt(sum(x*x for x in v))
 return list(struct.unpack('64f',struct.pack('64f',*(x/n for x in v))))
rows=1000
queries=120
data=[vec() for i in range(rows+queries)]
qv=data[rows:]
serialize=(lambda x:json.dumps(x,separators=(',',':'))) if kind=='seekdb' else (lambda x:struct.pack('64f',*x))
inputs=list(map(serialize,data))
def top(v):
 return set(sorted(range(rows),key=lambda j:-sum(x*y for x,y in zip(data[j],v)))[:8])
truth=list(map(top,qv))
root=tempfile.mkdtemp(prefix='db-bench-')
dur={}
def measured(name,fn):
 t=time.perf_counter()
 r=fn()
 dur.setdefault(name,[]).append((time.perf_counter()-t)*1000)
 return r
if kind=='seekdb':
 import pylibseekdb as engine
 db=measured('open',lambda:engine.open(db_dir=root+'/store'))
 conn=engine.connect(database='test',autocommit=True)
 c=conn.cursor()
 c.execute("SELECT VERSION()")
 print(c.fetchall(),flush=True)
 c.execute("""CREATE TABLE vbench (id INT PRIMARY KEY, embedding VECTOR(64), VECTOR INDEX idx_vec (embedding) WITH (DISTANCE=l2,TYPE=hnsw,LIB=vsag)) ORGANIZATION = HEAP""")
 def put(i):
  c.execute(f"INSERT INTO vbench VALUES({i},'{inputs[i]}')")
 def get(i):
  c.execute(f"SELECT id, l2_distance(embedding,'{inputs[i]}') AS dist FROM vbench ORDER BY dist APPROXIMATE LIMIT 8")
  return [int(r[0]) for r in c.fetchall()]
else:
 import sqlite_vec
 conn=measured('open',lambda:sqlite3.connect(root+'/vec.db',isolation_level=None))
 conn.enable_load_extension(True)
 sqlite_vec.load(conn)
 conn.enable_load_extension(False)
 c=conn.cursor()
 c.execute('PRAGMA journal_mode=WAL')
 c.execute('PRAGMA synchronous=FULL')
 c.execute('CREATE VIRTUAL TABLE vbench USING vec0(id INTEGER PRIMARY KEY, embedding float[64])')
 def put(i):
  c.execute("INSERT INTO vbench(id,embedding) VALUES(?,?)",(i,inputs[i]))
 def get(i):
  c.execute("SELECT id FROM vbench WHERE embedding MATCH ? AND k=8 ORDER BY distance",(inputs[i],))
  return [r[0] for r in c.fetchall()]
try:
 visible=0
 for i in range(rows):
  measured('write',lambda:put(i))
  if i%10==9:
   visible+=int(i in measured('immediate',lambda:get(i)))
 hit=0
 for i in range(queries):
  out=measured('search',lambda:get(i+rows))
  hit+=len(set(out)&truth[i])
 print(json.dumps(dict(engine=kind,rows=rows,queries=queries,immediate_self=visible,recall=hit/960,ms={k:[round(sorted(v)[math.ceil(x*len(v))-1],3) for x in [.5,.95,.99]] for k,v in dur.items()})), flush=True)
finally:
 c.close()
 conn.close()
 if kind=='seekdb': engine.close()
