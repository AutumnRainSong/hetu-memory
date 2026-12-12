import {it,expect,beforeEach,afterEach} from 'vitest';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {SqliteStorageProvider} from '../../src/storage/sqlite-provider.ts';
import {runMigrations} from '../../src/storage/migrate.ts';
import type {PersistMemoryCommand} from '../../src/storage/persist.ts';
import type {AuthContext} from '../../src/auth/context.ts';
const a:AuthContext={agentId:'a',ownerId:'o',projectIds:['p','q'],capabilities:['memory:write','memory:minimize','memory:revive','memory:purge'],maxSensitivity:'restricted',canReadGlobal:false};
const principal=()=>({authContext:a,jti:'j',exp:4102444800});
const cmd=(project='p',content='河图 memory'):PersistMemoryCommand=>({scope:{owner_id:'o',agent_id:null,layer:'project',project_id:project,visibility:'project_agents',shared_with:[]},content,sensitivity:'normal',modality:'text',provenance:{method:'rule',confidence:1,source_refs:[]},relations:[],outboxIntents:[{kind:'index'}]});
let sp:SqliteStorageProvider,root:string;
beforeEach(()=>{
 root=mkdtempSync(join(tmpdir(),'hetu-'));
 sp=new SqliteStorageProvider({blobRoot:root});
 runMigrations(sp.raw);
 sp.raw.exec("INSERT INTO agent_state(agent_id,owner_id) VALUES('a','o');INSERT INTO agent_membership VALUES('a','p'),('a','q')");
});
afterEach(()=>{sp.close();rmSync(root,{recursive:true,force:true})});
const count=(name:string)=>sp.raw.prepare('SELECT COUNT(*) AS n FROM '+name).get()?.n;
it('同项目去重，跨项目隔离，BM25 按可见域计分',async()=>{
 await sp.persistMemory(cmd(),principal);
 await sp.persistMemory(cmd(),principal);
 await sp.persistMemory(cmd('q'),principal);
 expect(count('blob_objects')).toBe(2);
 expect(count('blob_refs')).toBe(3);
 expect(count('outbox')).toBe(3);
 const auth={...a,projectIds:['p']};
 const hits=await sp.query({text:'MEMORY'},auth);
 expect(hits).toHaveLength(2);
 expect(hits[0].score).toBeGreaterThan(0);
 expect(await sp.query({text:'memory MEMORY'},auth)).toEqual(hits);
 expect(await sp.query({text:'河图'},auth)).toHaveLength(2);
});
it.each(["DELETE FROM agent_membership","UPDATE agent_state SET disabled=1","INSERT INTO token_revocation VALUES('j',1,4102444800)"])('T2 权限变化 %s 不发布',async sql=>{
 let calls=0;
 await expect(sp.persistMemory(cmd(),()=>{
 if(++calls===2)sp.raw.exec(sql);
 return principal();
 })).rejects.toThrow('PERMISSION_DENIED');
 for(const table of ['nodes','search_terms','outbox','blob_refs'])expect(count(table)).toBe(0);
 expect(count('blob_cleanup_tasks')).toBe(1);
});
it('索引失败时事务回滚，保留其他节点已有引用',async()=>{
 await sp.persistMemory(cmd(),principal);
 sp.raw.exec("CREATE TRIGGER fail BEFORE INSERT ON search_terms BEGIN SELECT RAISE(ABORT,'index failed'); END");
 await expect(sp.persistMemory(cmd(),principal)).rejects.toThrow('index failed');
 for(const table of ['nodes','outbox','blob_refs'])expect(count(table)).toBe(1);
 expect(count('blob_cleanup_tasks')).toBe(0);
});
it('精简移除正文索引，恢复重建，清除级联删除',async()=>{
 const {nodeId,revisionId}=await sp.persistMemory(cmd(),principal);
 const cas={expectedRevision:revisionId};
 expect(await sp.minimize(nodeId,a,cas)).toMatchObject({ok:true});
 expect(await sp.query({text:'memory'},a)).toEqual([]);
 expect(await sp.revive(revisionId,a,cas)).toMatchObject({ok:true});
 expect(await sp.query({text:'memory'},a)).toHaveLength(1);
 expect(await sp.purge(nodeId,a,'user',cas)).toMatchObject({ok:true});
 expect(count('search_terms')).toBe(0);
});
const owner:AuthContext={...a,capabilities:[...a.capabilities,'memory:forget']};
it('Forget 隐藏历史及派生链，独立恢复权限，旧派生不会复活',async()=>{
 const src=await sp.persistMemory(cmd(),principal);
 const child=cmd('p','summary');child.provenance.source_refs=[src.revisionId];
 child.relations=[{type:'link',to:src.nodeId,weight:1}];
 const derived=await sp.persistMemory(child,principal);
 const b={maxNodes:5,maxEdges:4,maxFanOut:3,maxTimeMs:500};
 expect((await sp.graphTraverse({kind:'node',nodeId:derived.nodeId},b,a)).nodes).toHaveLength(2);
 const cas={expectedRevision:src.revisionId};
 expect((await sp.forget(src.nodeId,a,cas)).ok).toBe(false);
 expect((await sp.forget(src.nodeId,owner,cas)).ok).toBe(true);
 expect(await sp.query({},a)).toEqual([]);
 expect(await sp.get({kind:'revision',revisionId:src.revisionId},a,{includeArchived:true})).toBeNull();
 expect((await sp.graphTraverse({kind:'node',nodeId:derived.nodeId},b,a)).nodes).toEqual([]);
 expect((await sp.unforget(src.nodeId,{...a,capabilities:['memory:forget']},cas)).ok).toBe(false);
 expect((await sp.unforget(src.nodeId,a,cas)).ok).toBe(true);
 expect((await sp.query({},a)).map(h=>h.node_id)).toEqual([src.nodeId]);
});
it('Forget 后 Purge 清除归档，拒绝同项目重放，其他项目仍可写',async()=>{
 const src=await sp.persistMemory(cmd(),principal);
 const cas={expectedRevision:src.revisionId};
 expect((await sp.minimize(src.nodeId,a,cas)).ok).toBe(true);
 expect((await sp.forget(src.nodeId,owner,cas)).ok).toBe(true);
 expect((await sp.purge(src.nodeId,a,'user',cas)).ok).toBe(true);
 expect(sp.raw.prepare("SELECT COUNT(*) n FROM blob_objects WHERE state='DELETED'").get()?.n).toBe(2);
 await expect(sp.persistMemory(cmd(),principal)).rejects.toThrow('MARKER_CONFLICT');
 expect((await sp.persistMemory(cmd('q'),principal)).nodeId).toBeTruthy();
});
