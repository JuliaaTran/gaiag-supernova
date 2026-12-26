// Local wiring check only. Run through node test/b07-prepare-local.mjs smoke.
import http from 'k6/http';
import exec from 'k6/execution';
import { sleep } from 'k6';
const base=__ENV.B07_BASE;
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(base)) throw Error('Loopback only');
const {classId,students}=JSON.parse(open('../database/private/b07-local.json'));
if (classId!==__ENV.B07_CLASS) throw Error('Local class mismatch');
export const options={scenarios:{smoke:{executor:'per-vu-iterations',vus:2,iterations:1,maxDuration:'25s'}},maxRedirects:0,
  thresholds:{http_req_failed:['rate==0']}};
export default function() {
  const {username,password,id}=students[__VU-1];
  const headers={'Content-Type':'application/json'};
  const auth=http.post(base+'/poc/auth',JSON.stringify({username,password}),{headers});
  if (auth.status!==200 || auth.json('data.user_id')!==id) exec.test.abort('Login failed');
  headers.Authorization='Bearer '+auth.json('data.access_token');
  const read=http.get(base+'/poc/leaderboard?class_id='+classId,{headers});
  if (read.status!==200 || read.json('data.entries').length!==50) exec.test.abort('Leaderboard mismatch');
  sleep(1);
  headers['Idempotency-Key']=__ENV.B07_RUN+'-'+__VU;
  const write=http.post(base+'/poc/fixture/events',JSON.stringify({class_id:classId,event_type:'load_probe'}),{headers});
  if (write.status!==201 || !write.json('data.event_id')) exec.test.abort('Event failed');
}
