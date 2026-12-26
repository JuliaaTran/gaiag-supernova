// B07 runner. Full mode needs approved HTTPS backend and freshly seeded fixture DB.
// Local-check mode uses xh_b07_load only and does NOT exercise R2.
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { readFile, writeFile, mkdir, unlink, open } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { spawn, execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { Pool } from 'pg';
import { serve } from '@hono/node-server';
import { createApp } from '../dist/app.js';
import { startPoolMetrics } from '../dist/poc-pool-metrics.js';

const mode=process.argv[2];
const local=mode==='local-check';
const check=(test,message)=>{if(!test)throw Error(message);};
check(local || mode==='full','Choose local-check or full');
const run=local?'check-'+randomUUID():process.env.B07_RUN_ID;
check(/^[a-zA-Z0-9_-]{1,60}$/.test(run||''),'Invalid run ID');
const out=resolve('database/results',run);
const tokenFile=resolve('database/private',run+'-tokens.json');
const cfg=JSON.parse(await readFile(local?'database/private/b07-local.json':'database/private/b07-cloud.json','utf8'));
const {classId,students}=cfg;
check(students.length===50 && new Set(students.map(s=>s.id)).size===50,'50 distinct fixtures required');
const sha=execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim();
const dirty=execFileSync('git',['status','--porcelain'],{encoding:'utf8'}).trim();
if(!local){
  check(!dirty,'Commit the scripts before an official run');
  check(process.env.B07_CONFIRM==='B07_FIXTURE_ONLY' && /^https:\/\/[a-z0-9.-]+(?::\d+)?$/.test(cfg.baseUrl||'') &&
    cfg.baseUrl===process.env.B07_APPROVED_ORIGIN,'Approved HTTPS PoC origin required');
  check(/^[a-f0-9]{40}$/.test(cfg.deployedSha||'') && cfg.region && cfg.plan && cfg.approvalRef && cfg.databaseUrl,
    'Record deployed SHA, region, plan, approval and authorized DB connection');
  check(cfg.runId===run,'Backend POC_FIXTURE_RUN_ID must match this run');
}
const dbPassword=local?(await readFile('database/.env','utf8')).match(/^XH_DB_PASSWORD=([0-9a-f]+)\r?$/m)?.[1]:undefined;
if(local)check(dbPassword,'Missing local DB password');
const localDb=local?{host:'127.0.0.1',port:55432,user:'xh_local',database:'xh_b07_load',password:dbPassword,ssl:false,connectionTimeoutMillis:2000,query_timeout:2000}:null;
const pool=new Pool(local?{...localDb,max:1}:{connectionString:cfg.databaseUrl,max:1,connectionTimeoutMillis:5000,query_timeout:10000});
let server, apiPool, stopMetrics, proc, monitor, checking=false, lastMonitorError=false;
const q=async(sql,args)=>(await pool.query(sql,args)).rows;
const hash=(data)=>createHash('sha256').update(JSON.stringify(data)).digest('hex');
const queryMeta=async()=> (await q('SELECT current_database() AS db, version() AS pg'))[0];
async function snapshot(){
  const wallets=await q('SELECT * FROM xh_poc.wallets ORDER BY id');
  const ledger=await q('SELECT * FROM xh_poc.ledger ORDER BY id');
  const invalid=await q('SELECT wallet_id FROM xh_poc.wallet_audit WHERE balance<>expected_balance OR balance<0');
  const other=await q(`SELECT id,run_id,actor_id,request_key FROM xh_poc.fixture_events WHERE class_id<>$1 ORDER BY id`,[classId]);
  const media=await q(`SELECT * FROM xh_poc.media WHERE class_id<>$1 ORDER BY id`,[classId]);
  const demo=await Promise.all([
    q('SELECT id,code FROM xh_poc.classes ORDER BY id'),
    q('SELECT id,username FROM xh_poc.users ORDER BY id'),
    q('SELECT * FROM xh_poc.class_memberships ORDER BY class_id,user_id'),
    q('SELECT * FROM xh_poc.groups ORDER BY id'),
    q('SELECT * FROM xh_poc.group_memberships ORDER BY group_id,user_id'),
    q('SELECT * FROM xh_poc.task_instances ORDER BY id'),
    q('SELECT * FROM xh_poc.task_assignments ORDER BY task_instance_id,recipient_id'),
    q('SELECT * FROM xh_poc.items ORDER BY id'),
    q('SELECT * FROM xh_poc.ownership ORDER BY id'),
    q('SELECT * FROM xh_poc.job_occurrences ORDER BY business_key'),
  ]);
  return {wallets:wallets.length,ledger:ledger.length,invalid:invalid.length,
    loadWallets:wallets.filter(w=>w.class_id===classId).length,
    loadBalance:wallets.filter(w=>w.class_id===classId).reduce((n,w)=>n+w.balance,0),
    loadLedger:ledger.filter(l=>l.class_id===classId).length,
    loadPoints:ledger.filter(l=>l.class_id===classId).reduce((n,l)=>n+l.delta,0),
    invariantHash:hash([wallets,ledger,other,media,demo])};
}
await mkdir(out,{recursive:false,mode:0o700}).catch(async e=>{
  if(e.code!=='ENOENT')throw e;
  await mkdir('database/results',{recursive:true,mode:0o700}); await mkdir(out,{mode:0o700});
});
const write=(file,value)=>writeFile(resolve(out,file),JSON.stringify(value,null,2)+'\n',{mode:0o600});
const log=msg=>console.log(msg);
const events=()=>q('SELECT id,actor_id,run_id,request_key,event_type FROM xh_poc.fixture_events WHERE class_id=$1 ORDER BY id',[classId]);
let before,base,exit=null,stopReason=null;
async function request(path,opts={}){
  return fetch(base+path,{...opts,redirect:'error',signal:AbortSignal.timeout(12000)});
}
const report={mode,run,sha,dirty:!!dirty,deployedSha:local?sha:cfg.deployedSha,
  timestamp:new Date().toISOString(),timezone:'UTC',classId,approvalRef:local?null:cfg.approvalRef,region:local?'local':cfg.region,
  plan:local?'local':cfg.plan,k6:execFileSync('k6',['version'],{encoding:'utf8'}).trim(),
  node:process.version,profile:local?'2 VU x 10 iterations; 60% read / 40% write; no R2':'30s warm-up; 31 VU 5m; 60s ramp; 50 VU 5m; 60/20/20; 1s think'};
let rawCounts={};
try{
  report.database=await queryMeta();
  check(!local || report.database.db==='xh_b07_load','Unsafe local database');
  check((await q('SELECT code FROM xh_poc.classes WHERE id=$1',[classId]))[0]?.code==='class-load','Not the isolated load class');
  const members=await q("SELECT user_id FROM xh_poc.class_memberships WHERE class_id=$1 AND role='STUDENT'",[classId]);
  check(members.length===50 && students.every(s=>members.some(m=>m.user_id===s.id)),'Load class membership mismatch');
  before=await snapshot();
  check(before.invalid===0 && before.loadWallets===50 && before.loadBalance===500 &&
    before.loadLedger===50 && before.loadPoints===500,'Fixture wallet/ledger baseline mismatch');
  const previous=await events();
  const mediaBefore=await q('SELECT id FROM xh_poc.media WHERE class_id=$1',[classId]);
  check(mediaBefore.length===0,'Load class contains media: require an approved clean seed');
  if(local){
    check(previous.every(e=>/^(smoke-|check-)/.test(e.run_id) && e.event_type==='load_probe' &&
      students.some(s=>s.id===e.actor_id)),'Unexpected local events: no reset');
    // Only the dedicated local check class. Preserve wallets, ledger and other classes.
    const deleted=await q('DELETE FROM xh_poc.fixture_events WHERE class_id=$1 RETURNING id',[classId]);
    report.removedLocalCheckEvents=deleted.length;
  }else{
    check(previous.length===0,'Full run requires a clean approved seed; runner will not delete cloud data');
  }
  await write('before.json',before);
  if(local){
    apiPool=new Pool({...localDb,max:10});
    apiPool.on('error',()=>console.warn('Local API idle DB connection lost'));
    const app=createApp(async()=>{await apiPool.query('SELECT 1');},randomBytes(32).toString('hex'),apiPool,undefined,[],{classId,runId:run});
    server=serve({fetch:app.fetch,hostname:'127.0.0.1',port:0});
    if(!server.listening)await once(server,'listening');
    base='http://127.0.0.1:'+server.address().port;
  }else base=cfg.baseUrl;
  report.baseUrl=base;
  check((await request('/ready')).status===200,'Backend not ready');
  const tokens=[];
  for(const s of students){
    const res=await request('/poc/auth',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({username:s.username,password:s.password})});
    const d=(await res.json()).data;
    check(res.status===200 && d?.user_id===s.id && d.role==='STUDENT' && d.access_token,'Fixture authentication mismatch');
    tokens.push({id:s.id,token:d.access_token});
  }
  check(new Set(tokens.map(t=>t.token)).size===50,'JWTs not distinct');
  await writeFile(tokenFile,JSON.stringify({classId,students:tokens}),{flag:'wx',mode:0o600});
  log('50 logins verified. '+mode+' '+run);
  const raw=resolve(out,'raw.jsonl');
  await writeFile(raw,'',{mode:0o600});
  const env={PATH:process.env.PATH,HOME:process.env.HOME,B07_MODE:mode,B07_BASE:base,B07_APPROVED_ORIGIN:base,
    B07_RUN:run,B07_TOKEN_FILE:tokenFile};
  if(local)stopMetrics=startPoolMetrics(apiPool);
  const started=Date.now();
  report.workloadStarted=new Date(started).toISOString();
  proc=spawn('k6',['run','--quiet','--no-usage-report','--out','json='+raw,'test/b07-load.js'],{env,stdio:['ignore','inherit','inherit']});
  const childExit=new Promise((res,reject)=>{proc.on('error',reject);proc.on('close',res);});
  const stop=(reason)=>{if(!stopReason){stopReason=reason;log('STOP: '+reason);proc.kill('SIGINT');}};
  let offset=0,tail='',window=[],first=null;
  const consume=async()=>{
    const f=await open(raw,'r');
    try{
      const size=(await f.stat()).size;
      if(size>offset){
        const buffer=Buffer.alloc(size-offset);
        const {bytesRead}=await f.read(buffer,0,buffer.length,offset);
        offset+=bytesRead;
        const lines=(tail+buffer.subarray(0,bytesRead).toString()).split('\n');tail=lines.pop();
        for(const line of lines){
          if(!line)continue;
          const r=JSON.parse(line);
          if(r.type!=='Point'||r.metric!=='b07_result')continue;
          const t=r.data.tags, now=Date.parse(r.data.time), code=Number(t.outcome);
          if(first===null)first=now;
          window.push([now,code>=500]);
          window=window.filter(x=>x[0]>=now-30000);
          if(now-first>=30000 && window.filter(x=>x[1]).length/window.length>0.05)stop('5xx > 5% / 30s');
          const k=t.phase+':'+t.endpoint;
          const s=rawCounts[k]??={requests:0,valid:0,errors:0,server5xx:0,timeouts:0,status:{}};
          s.requests++;s.valid+=Number(t.valid==='yes');s.errors+=Number(t.valid!=='yes');
          s.server5xx+=Number(code>=500);s.timeouts+=Number(t.timeout==='yes');s.status[code]=(s.status[code]||0)+1;
        }
      }
    }finally{await f.close();}
  };
  let tick=0;
  monitor=setInterval(async()=>{
    if(checking)return;
    checking=true;
    try{
      await consume();
      if(++tick%10===0){
        const current=await snapshot();
        if(current.invalid || current.invariantHash!==before.invariantHash)stop('DB invariant or unrelated fixture changed');
      }
      if(Date.now()-started>(local?60000:12*60000+45000))stop('Run time budget reached');
    }catch{lastMonitorError=true;stop('Monitoring unavailable');}
    finally{checking=false;}
  },1000);
  exit=await childExit;
  report.workloadEnded=new Date().toISOString();
  if(stopMetrics){stopMetrics();stopMetrics=undefined;}
  clearInterval(monitor);
  while(checking)await new Promise(r=>setTimeout(r,20));
  await consume();
  const durations={};
  for await (const line of createInterface({input:createReadStream(raw),crlfDelay:Infinity})){
    const r=JSON.parse(line);
    if(r.type==='Point' && r.metric==='b07_latency_ms'){
      const t=r.data.tags,k=t.phase+':'+t.endpoint;
      (durations[k]??=[]).push(r.data.value);
    }
  }
  for(const [k,values] of Object.entries(durations)){
    values.sort((a,b)=>a-b);
    rawCounts[k].p50_ms=values[Math.ceil(values.length*.5)-1];
    rawCounts[k].p95_ms=values[Math.ceil(values.length*.95)-1];
  }
  const after=await snapshot();
  const rows=await events();
  const mediaAfter=await q('SELECT id,owner_user_id,state,final_key FROM xh_poc.media WHERE class_id=$1',[classId]);
  const total=(endpoint)=>Object.entries(rawCounts).filter(([k])=>k.endsWith(':'+endpoint)).reduce((n,[,v])=>n+v.valid,0);
  const eventCorrect=rows.length===total('write') && rows.every(r=>r.run_id===run &&
    r.request_key.startsWith(run+'-') && r.event_type==='load_probe' && students.some(s=>s.id===r.actor_id))
    && new Set(rows.map(r=>r.actor_id+':'+r.request_key)).size===rows.length;
  const mediaCorrect=mediaAfter.length===total('presign') && mediaAfter.every(r=>r.state==='PENDING' &&
    r.final_key===null && students.some(s=>s.id===r.owner_user_id));
  const dbCorrect=after.invalid===0 && after.invariantHash===before.invariantHash && eventCorrect && mediaCorrect;
  await write('after.json',{...after,eventCount:rows.length,mediaCount:mediaAfter.length,eventCorrect,mediaCorrect,dbCorrect});
  const expected=Object.values(rawCounts).reduce((n,s)=>n+s.errors,0)===0 &&
    (local?total('read')===12&&total('write')===8:['p31','p50'].every(p=>['read','write','presign'].every(e=>{
      const s=rawCounts[p+':'+e];return s?.valid>=100 && s.p95_ms<=(e==='write'?1500:1000);
    })));
  const ok=exit===0&&!lastMonitorError&&!stopReason&&dbCorrect&&expected;
  const insufficient=!local&&['p31','p50'].some(p=>['read','write','presign'].some(e=>(rawCounts[p+':'+e]?.valid||0)<100));
  const badLatency=Object.entries(rawCounts).some(([k,v])=>/^(p31|p50):/.test(k)&&v.p95_ms>(k.endsWith(':write')?1500:1000));
  const negative=!dbCorrect||badLatency||Object.values(rawCounts).some(v=>v.errors>0);
  report.status=local?'NOT_RUN':negative?'FAIL':(ok||insufficient||lastMonitorError||stopReason)?'INCONCLUSIVE':'FAIL';
  report.runResult=ok?(local?'LOCAL_CHECK_OK':'HTTP_DB_CHECK_OK; pool, second run and review pending'):'CHECK_FAILED';
  report.exit=exit;report.stopReason=stopReason;report.metrics=rawCounts;
  await write('summary.json',report);
  log(report.runResult+' | '+out);
  if(!ok)process.exitCode=1;
}catch(e){
  // Don't print errors that may contain connection strings, URLs or secrets.
  report.status=local?'NOT_RUN':'BLOCKED';report.runResult='Stopped before complete verification';
  report.exit=exit;report.stopReason=stopReason;
  await write('summary.json',report);
  console.error('B07 stopped. Check fixture DB, approved host, credentials or k6 output. No PASS recorded.');
  process.exitCode=1;
}finally{
  if(monitor)clearInterval(monitor);
  if(proc&&proc.exitCode===null&&proc.signalCode===null)proc.kill('SIGINT');
  await unlink(tokenFile).catch(()=>{});
  if(server){server.close();server.closeIdleConnections();}
  if(stopMetrics)stopMetrics();
  if(apiPool)await apiPool.end();
  await pool.end();
}
