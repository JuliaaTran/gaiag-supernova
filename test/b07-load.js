// Run through b07-run.mjs. Never run directly against an unapproved host.
import http from 'k6/http';
import exec from 'k6/execution';
import { sleep } from 'k6';
import { Counter, Trend } from 'k6/metrics';

const full = __ENV.B07_MODE === 'full';
const local = __ENV.B07_MODE === 'local-check';
const base = __ENV.B07_BASE;
const run = __ENV.B07_RUN;
const fixture = JSON.parse(open(__ENV.B07_TOKEN_FILE));
const { classId, students } = fixture;
if (!(full || local) || __ENV.B07_APPROVED_ORIGIN !== base ||
    !(local ? /^http:\/\/127\.0\.0\.1:\d+$/.test(base) : /^https:\/\/[a-z0-9.-]+(?::\d+)?$/.test(base)) ||
    !/^[a-zA-Z0-9_-]{1,60}$/.test(run) ||
    students.length !== 50 || new Set(students.map(s => s.token)).size !== 50) {
  throw Error('Invalid PoC run configuration');
}

const result = new Counter('b07_result');
const validCount = new Counter('b07_valid');
const latency = new Trend('b07_latency_ms', true);
const thresholds = { http_req_failed: ['rate==0'] };
if (full) {
  for (const phase of ['p31','p50']) {
    for (const endpoint of ['read','write','presign']) {
      const tags = '{phase:'+phase+',endpoint:'+endpoint+'}';
      thresholds['b07_valid'+tags] = ['count>=100'];
      thresholds['b07_latency_ms'+tags] = ['p(95)<='+(endpoint==='write'?1500:1000)];
    }
  }
}

export const options = {
  scenarios: { workload: full ? {
    executor: 'ramping-vus', startVUs: 31,
    stages: [
      { duration:'30s', target:31 }, { duration:'5m', target:31 },
      { duration:'60s', target:50 }, { duration:'5m', target:50 },
    ], gracefulStop:'15s',
  } : { executor:'per-vu-iterations', vus:2, iterations:10, maxDuration:'45s' } },
  thresholds, summaryTrendStats:['med','p(95)','max','count'],
  systemTags:['status','name','method','scenario','error_code'],
  maxRedirects:0,
};

export default function () {
  const elapsed = Date.now() - exec.scenario.startTime;
  const phase = local ? 'local-check' : elapsed<30000 ? 'warm' : elapsed<330000 ? 'p31' : elapsed<390000 ? 'ramp' : 'p50';
  const actor = students[exec.vu.idInTest-1];
  const mix = full ? ['read','write','read','presign','read'] : ['read','write','read','write','read'];
  const endpoint = mix[(exec.vu.idInTest+exec.vu.iterationInScenario)%mix.length];
  const key = run+'-'+exec.vu.idInTest+'-'+exec.vu.iterationInScenario;
  const headers = { Authorization:'Bearer '+actor.token, 'Content-Type':'application/json' };
  let path, body;
  if (endpoint==='read') path='/poc/leaderboard?class_id='+classId;
  if (endpoint==='write') {
    path='/poc/fixture/events'; headers['Idempotency-Key']=key;
    body=JSON.stringify({class_id:classId,event_type:'load_probe'});
  }
  if (endpoint==='presign') {
    path='/poc/uploads/presign';
    body=JSON.stringify({class_id:classId,content_type:'image/png',size_bytes:102400});
  }
  const tags={phase,endpoint,name:endpoint};
  const res=http.request(body?'POST':'GET',base+path,body||null,{headers,tags,timeout:'10s',redirects:0});
  let ok=false;
  try {
    const data=res.json('data');
    if (endpoint==='read' && res.status===200 && Array.isArray(data?.entries)) {
      const ids=new Set(data.entries.map(e=>e.recipient_id));
      ok=data.entries.length===50 && ids.size===50 && students.every(s=>ids.has(s.id)) &&
        data.entries.every(e=>e.total_earned===10);
    } else if (endpoint==='write') {
      ok=res.status===201 && !!data?.event_id;
    } else if (endpoint==='presign') {
      ok=res.status===201 && !!(data?.media_id && data.upload_url && data.expires_at && data.required_headers);
    }
  } catch (_) { ok=false; }
  result.add(1,{...tags,outcome:String(res.status),valid:ok?'yes':'no',timeout:res.error_code===1050?'yes':'no'});
  validCount.add(ok?1:0,tags);
  if (ok) latency.add(res.timings.duration,tags);
  // No retry: each logical write is represented by one request.
  // Never print response bodies, signed URLs or JWTs.
  if (!ok && (res.status>=200 && res.status<300 || res.status>=300 && res.status<500)) {
    exec.test.abort('Unexpected response or data; stop fixture workload');
  }
  sleep(1);
}
