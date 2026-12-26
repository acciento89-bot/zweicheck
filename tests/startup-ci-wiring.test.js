const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const root = path.join(__dirname,'..');
const script = path.join(root,'scripts','ci-startup-notification-regression.sh');
const fakeDocker = `#!${process.execPath}
const fs=require('node:fs');const a=process.argv.slice(2), log=process.env.MOCK_LOG, st=process.env.MOCK_STATE, mode=process.env.MOCK_MODE||'pass';
fs.appendFileSync(log,JSON.stringify(a)+'\\n');let s=JSON.parse(fs.readFileSync(st,'utf8'));const save=()=>fs.writeFileSync(st,JSON.stringify(s));const reply=x=>console.log(x);const die=()=>process.exit(1);const opt=k=>a[a.indexOf(k)+1];const name=a[a.length-1];const label=()=>opt('--label').split('=')[1];
if(a.join(' ')==='context show'){reply('default');return;}
if(a[0]==='image'&&a[1]==='inspect'){if(name==='postgres:17-alpine')reply('sha256:'+'1'.repeat(64));else if(name==='zweicheck:test')reply('sha256:'+'2'.repeat(64));else die();return;}
if(a[0]==='network'&&a[1]==='create'){s.net={name,id:'3'.repeat(64),label:label()};save();reply(s.net.id);return;}
if(a[0]==='network'&&a[1]==='inspect'){if(s.net&&(name===s.net.name||name===s.net.id)){reply(s.net.id+' '+s.net.label);return;}die();}
if(a[0]==='network'&&a[1]==='ls'){if(s.net&&opt('--filter').includes(s.net.name))reply(s.net.id);return;}
if(a[0]==='network'&&a[1]==='rm'){if(!s.net||name!==s.net.id)die();s.net=null;save();reply(name);return;}
if(a[0]==='container'&&a[1]==='create'){const n=opt('--name');const isPg=a.includes('startup-db');const id=(isPg?'4':'5').repeat(64);s.containers[n]={id,label:label(),pg:isPg,exit:(!isPg&&mode==='failed-exit'?1:0)};save();if(!isPg&&mode==='partial-create')die();reply(id);return;}
if(a[0]==='container'&&a[1]==='inspect'){let v=s.containers[name]||Object.values(s.containers).find(x=>x.id===name);if(!v)die();if(opt('--format').includes('ExitCode'))reply(v.exit);else reply(v.id+' '+v.label);return;}
if(a[0]==='container'&&a[1]==='ls'){const f=opt('--filter');for(const [n,v] of Object.entries(s.containers))if(f==='name=^/'+n+'$')reply(v.id);return;}
if(a[0]==='container'&&a[1]==='start'){if(a.includes('-a')){reply('TAP version 13\\n# tests 1\\n# pass '+(mode==='skip'?'0':'1')+'\\n# fail 0\\n# skipped '+(mode==='skip'?'1':'0')+(mode==='duplicate'?'\\n# pass 1':''));return;}reply(name);return;}
if(a[0]==='container'&&a[1]==='exec'){reply('accepting connections');return;}
if(a[0]==='container'&&a[1]==='rm'){let n=Object.keys(s.containers).find(k=>s.containers[k].id===name);if(!n)die();delete s.containers[n];save();reply(name);return;}
die();`;
function fixture(mode='pass', extra={}) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'zc-ci-wiring-')); const log=path.join(dir,'commands'), state=path.join(dir,'state');fs.writeFileSync(state,JSON.stringify({containers:{},net:null}));fs.writeFileSync(log,'');
  fs.writeFileSync(path.join(dir,'docker'),fakeDocker,{mode:0o700});fs.writeFileSync(path.join(dir,'timeout'),'#!/bin/sh\n[ \"$1\" != -k ] || shift 2\nshift\nexec "$@"\n',{mode:0o700});
  const env={PATH:dir+':'+process.env.PATH,GITHUB_ACTIONS:'true',RUNNER_OS:'Linux',GITHUB_RUN_ID:'123',GITHUB_RUN_ATTEMPT:'1',RUNNER_TEMP:dir,MOCK_LOG:log,MOCK_STATE:state,MOCK_MODE:mode,...extra};
  try {const r=spawnSync('bash',[script],{cwd:root,env,encoding:'utf8',timeout:15000});return {status:r.status,out:r.stdout||'',err:r.stderr||'',calls:fs.readFileSync(log,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse),state:JSON.parse(fs.readFileSync(state,'utf8'))};} finally {fs.rmSync(dir,{recursive:true,force:true});}
}
test('actual-image CI wire uses only synthetic internal scratch and verifies non-skipped test',()=>{
 const r=fixture();assert.equal(r.status,0,r.err+r.out);const calls=r.calls;
 const net=calls.find(a=>a[0]==='network'&&a[1]==='create');assert.ok(net.includes('--internal'));
 const pg=calls.find(a=>a[0]==='container'&&a[1]==='create'&&a.includes('startup-db'));const app=calls.find(a=>a[0]==='container'&&a[1]==='create'&&!a.includes('startup-db'));assert.ok(pg&&app);
 assert.ok(pg.includes('POSTGRES_DB=zweicheck_startup_scratch')&&pg.includes('POSTGRES_PASSWORD=synthetic-only'));assert.ok(pg.includes('--tmpfs'));
 assert.ok(app.includes('ZWEICHECK_STARTUP_QA_DATABASE_URL=postgresql://startupqa:synthetic-only@startup-db:5432/zweicheck_startup_scratch'));assert.ok(app.includes('ZWEICHECK_STARTUP_QA_RUNTIME=/app')&&app.includes('/app/tests/startup-notification-schema.test.js'));
 assert.ok(pg.includes('--pull')&&app.includes('--pull')&&pg.includes('never')&&app.includes('never'));assert.ok(![...pg,...app].some(a=>['--publish','-p','--privileged','--volume','-v','--env-file'].includes(a)));assert.ok(!calls.some(a=>a.includes('prune')||a.includes('pull')));assert.deepEqual(r.state,{containers:{},net:null});
});
test('silent skip fails and exact owned synthetic resources cleaned',()=>{const r=fixture('skip');assert.notEqual(r.status,0,r.out+r.err);assert.deepEqual(r.state,{containers:{},net:null});});
test('partially created container recovered only by exact label and name',()=>{const r=fixture('partial-create');assert.notEqual(r.status,0);assert.deepEqual(r.state,{containers:{},net:null});assert.equal(r.calls.filter(a=>a[0]==='container'&&a[1]==='rm').length,2);});
test('non-CI or nonlocal Docker context refused before any Docker operation',()=>{for(const extra of [{GITHUB_ACTIONS:'false'},{DOCKER_HOST:'tcp://example.invalid:2375'},{DOCKER_CONTEXT:'unsafe'}]){const r=fixture('pass',extra);assert.notEqual(r.status,0);assert.equal(r.calls.length,0);}});
test('workflow invokes the exact harness after existing built-image step',()=>{const ci=fs.readFileSync(path.join(root,'.github','workflows','ci.yml'),'utf8');const i=ci.indexOf('docker build -t zweicheck:test .'), j=ci.indexOf('bash scripts/ci-startup-notification-regression.sh');assert.ok(i>=0&&j>i);});

test('nonzero container exit or duplicate TAP proof fails; exact cleanup',()=>{for(const mode of ['failed-exit','duplicate']){const r=fixture(mode);assert.notEqual(r.status,0,r.out+r.err);assert.deepEqual(r.state,{containers:{},net:null});}});
