// Local B2 setup only. From the repo root after npm run build.
// Use a dedicated xh_b07_load DB. Keep database/private out of Git.
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { hash } from 'argon2';
import { Pool } from 'pg';
import { serve } from '@hono/node-server';
import { createApp } from '../dist/app.js';
import { creditWallet } from '../dist/poc-credit.js';

const mode = process.argv[2];
if (!['seed', 'smoke'].includes(mode)) throw Error('Choose seed or smoke');
const file = 'database/private/b07-local.json';
const pass = (await readFile('database/.env','utf8')).match(/^XH_DB_PASSWORD=([0-9a-f]+)\r?$/m)?.[1];
if (!pass) throw Error('Check database/.env from manage.py config');
const pool = new Pool({host:'127.0.0.1',port:55432,user:'xh_local',database:'xh_b07_load',
  password:pass,ssl:false,max:10,connectionTimeoutMillis:3000,query_timeout:10000});
const check = (ok,msg) => { if (!ok) throw Error(msg); };
const secret = () => randomBytes(32).toString('hex');
const query = async (sql,args) => (await pool.query(sql,args)).rows;

async function seed() {
  const [{schema}] = await query("SELECT to_regnamespace('xh_poc') AS schema");
  if (!schema) await query(await readFile('database/schema.sql','utf8'));
  check(!(await query('SELECT 1 FROM xh_poc.classes LIMIT 1')).length,'DB already seeded. No reset performed.');
  await mkdir('database/private',{recursive:true,mode:0o700});
  const classId=randomUUID(), teacher=randomUUID(), task=randomUUID();
  const students=Array.from({length:50},(_,i)=>({id:randomUUID(),username:'load-'+String(i+1).padStart(2,'0'),password:secret()}));
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query("INSERT INTO xh_poc.classes(id,code) VALUES($1,'class-load')",[classId]);
    await db.query("INSERT INTO xh_poc.users(id,username,password_hash) VALUES($1,'load-teacher',$2)",[teacher,await hash(secret())]);
    await db.query("INSERT INTO xh_poc.class_memberships VALUES($1,$2,'TEACHER')",[classId,teacher]);
    await db.query("INSERT INTO xh_poc.task_instances(id,class_id,code,reward_points) VALUES($1,$2,'seed',10)",[task,classId]);
    for (const u of students) {
      await db.query('INSERT INTO xh_poc.users VALUES($1,$2,$3)',[u.id,u.username,await hash(u.password)]);
      await db.query("INSERT INTO xh_poc.class_memberships VALUES($1,$2,'STUDENT')",[classId,u.id]);
      await db.query('INSERT INTO xh_poc.wallets(class_id,owner_user_id) VALUES($1,$2)',[classId,u.id]);
      await db.query('INSERT INTO xh_poc.task_assignments VALUES($1,$2,$3)',[task,u.id,classId]);
      const result=await creditWallet(db,{actorId:teacher,ids:[task,u.id],key:'seed-'+u.username});
      check(result.status===200,'Baseline credit failed');
    }
    await writeFile(file,JSON.stringify({classId,students}),{flag:'wx',mode:0o600});
    await db.query('COMMIT');
  } catch (e) { await db.query('ROLLBACK'); throw e; }
  finally { db.release(); }
  console.log('Seed OK: class-load',classId,'| 50 students, 50 wallets, 50 credits (+10), 0 events');
}

async function smoke() {
  const {classId,students}=JSON.parse(await readFile(file,'utf8'));
  const runId='smoke-'+randomUUID();
  const app=createApp(async()=>{await query('SELECT 1');},secret(),pool,undefined,[],{classId,runId});
  const server=serve({fetch:app.fetch,hostname:'127.0.0.1',port:0});
  try {
    if (!server.listening) await once(server,'listening');
    const base='http://127.0.0.1:'+server.address().port;
    const tokens=new Set();
    for (const {username,password,id} of students) {
      const r=await fetch(base+'/poc/auth',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({username,password}),redirect:'error',signal:AbortSignal.timeout(8000)});
      const data=(await r.json()).data;
      check(r.status===200 && data?.user_id===id && data.role==='STUDENT' && data.access_token,'Fixture login failed');
      tokens.add(data.access_token);
    }
    check(tokens.size===50,'Expected 50 distinct JWTs');
    console.log('50 distinct logins OK. Local smoke only, R2 excluded. Run:',runId);
    const snapshot=async()=>JSON.stringify([await query('SELECT * FROM xh_poc.wallets ORDER BY id'),
      await query('SELECT * FROM xh_poc.ledger ORDER BY id')]);
    const before=await snapshot();
    const exit=await new Promise((resolve,reject)=>{
      const child=spawn('k6',['run','--no-usage-report','--quiet','test/b07-smoke.js'],{
        stdio:'inherit',env:{PATH:process.env.PATH,HOME:process.env.HOME,B07_BASE:base,B07_RUN:runId,B07_CLASS:classId}});
      child.on('error',reject); child.on('close',resolve);
    });
    check(exit===0,'k6 failed');
    const rows=await query('SELECT actor_id,class_id,request_key FROM xh_poc.fixture_events WHERE run_id=$1',[runId]);
    check(rows.length===2 && students.slice(0,2).every((u,i)=>rows.some(r=>r.actor_id===u.id &&
      r.class_id===classId && r.request_key===runId+'-'+(i+1))),'Event mismatch');
    check(await snapshot()===before,'Wallet or ledger changed');
    console.log('SMOKE OK: 2 VUs, 2 reads, 2 events, wallets and ledger unchanged. E-B07 NOT_RUN.');
  } finally { server.close(); server.closeIdleConnections(); }
}

try { await (mode==='seed'?seed():smoke()); }
catch(e) { console.error(e.code || 'Check setup',e.code?'See local DB, private file or k6 configuration':e.message); process.exitCode=1; }
finally { await pool.end(); }
