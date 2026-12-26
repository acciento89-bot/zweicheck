const test = require('node:test');
const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const {spawn} = require('node:child_process');
const path = require('node:path');
const url = process.env.ZWEICHECK_STARTUP_QA_DATABASE_URL;
const runtime = process.env.ZWEICHECK_STARTUP_QA_RUNTIME;
const types = ['check_created','check_answered','check_rerouted','check_reminder'];
const guard = /^postgresql:\/\/[^@]+@localhost:\d+\/zweicheck_startup_scratch\?host=%2Ftmp%2Fzweicheck-startup-qa\.[A-Za-z0-9]+%2Fsocket$/;
const dockerUrl='postgresql://startupqa:synthetic-only@startup-db:5432/zweicheck_startup_scratch';
const sleep = ms => new Promise(resolve=>setTimeout(resolve,ms));

test('legacy reminder does not prevent real application restart; preserves rows and canonical CHECK identity', {skip: !url}, async()=>{
  assert.ok(guard.test(url)||url===dockerUrl,'disposable PostgreSQL only');
  assert.ok(/^\/tmp\/zweicheck-startup-qa\.[A-Za-z0-9]+\/runtime$/.test(runtime)||runtime==='/app','isolated patched runtime only');
  Object.assign(process.env,{DATABASE_URL:url,DATABASE_SSL:'false'});
  const db=require('../server/db');
  const q=(sql,args)=>db.query(sql,args);
  const constraint=async()=> (await q("SELECT oid::text id,convalidated,pg_get_constraintdef(oid) definition FROM pg_constraint WHERE conrelid='public.push_notifications'::regclass AND conname='push_notifications_event_type_check'")).rows[0];
  const rows=async()=> (await q('SELECT id,check_id,event_type,status,attempts,created_at,updated_at FROM push_notifications ORDER BY id')).rows;
  let child;
  async function stopChild(){
    if(!child)return;
    if(child.exitCode===null&&child.signalCode===null){
      child.kill('SIGTERM');
      await Promise.race([new Promise(r=>child.once('exit',r)),sleep(1500)]);
      if(child.exitCode===null&&child.signalCode===null){child.kill('SIGKILL');await new Promise(r=>child.once('exit',r));}
    }
    child=null;
  }
  async function boot(){
    const port='3135';
    child=spawn(process.execPath,['server/index.js'],{cwd:runtime,env:{PATH:process.env.PATH,DATABASE_URL:url,DATABASE_SSL:'false',PORT:port,APP_BASE_URL:'http://127.0.0.1:'+port,UPLOAD_DIR:runtime==='/app'?'/tmp/zweicheck-startup-qa-uploads':path.join(runtime,'../uploads'),EMAIL_MODE:'log',SESSION_COOKIE_SECURE:'false',NODE_ENV:'production'},stdio:['ignore','pipe','pipe']});
    let logs='';child.stdout.on('data',d=>logs+=d);child.stderr.on('data',d=>logs+=d);
    for(let i=0;i<100;i++){
      if(child.exitCode!==null)assert.fail('actual startup exited '+child.exitCode+' '+logs.slice(-1000));
      try{const response=await fetch('http://127.0.0.1:'+port+'/api/health',{signal:AbortSignal.timeout(250)});if(response.ok){assert.ok(logs.includes('[server] ZweiCheck läuft'));return;}}catch{}
      await sleep(50);
    }
    assert.fail('actual startup never healthy');
  }
  try{
    await q('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
    await db.migrate();
    // Simulate valid persisted rows from the deployed previous four-event constraint.
    await q("ALTER TABLE push_notifications DROP CONSTRAINT push_notifications_event_type_check; ALTER TABLE push_notifications ADD CONSTRAINT push_notifications_event_type_check CHECK(event_type IN ('check_created','check_answered','check_rerouted','check_reminder'))");
    const a=randomUUID(),b=randomUUID(),check=randomUUID();
    await q("INSERT INTO users(id,email,name,password_hash) VALUES($1,'a@example.invalid','Fixture','not-real'),($2,'b@example.invalid','Fixture','not-real')",[a,b]);
    await q("INSERT INTO check_requests(id,requester_id,reviewer_id,category,description,urgency) VALUES($1,$2,$3,'message','Synthetic check','none')",[check,a,b]);
    for(const type of types)await q("INSERT INTO push_notifications(check_id,event_type,status,attempts) VALUES($1,$2,'sent',1)",[check,type]);
    const oldRows=await rows(), oldConstraint=await constraint();
    await boot();await stopChild();assert.deepEqual(await rows(),oldRows);assert.deepEqual(await constraint(),oldConstraint);
    await boot();await stopChild();assert.deepEqual(await rows(),oldRows);assert.deepEqual(await constraint(),oldConstraint);
    await assert.rejects(q("INSERT INTO push_notifications(check_id,event_type,status) VALUES($1,'unknown_fixture','sent')",[check]),{code:'23514'});
    // A genuinely older table without reminders must be able to widen once, and stay stable.
    await q("DELETE FROM push_notifications WHERE event_type IN ('check_rerouted','check_reminder'); ALTER TABLE push_notifications DROP CONSTRAINT push_notifications_event_type_check; ALTER TABLE push_notifications ADD CONSTRAINT push_notifications_event_type_check CHECK(event_type IN ('check_created','check_answered'))");
    const narrow=await constraint();
    await boot();await stopChild();const widened=await constraint();assert.notEqual(widened.id,narrow.id);assert.equal(widened.definition,oldConstraint.definition);
    await q("INSERT INTO push_notifications(check_id,event_type,status) VALUES($1,'check_reminder','sent')",[check]);
    await boot();await stopChild();assert.deepEqual(await constraint(),widened);
    // Unknown future constraint/row is not rewritten or purged.
    await q("ALTER TABLE push_notifications DROP CONSTRAINT push_notifications_event_type_check; ALTER TABLE push_notifications ADD CONSTRAINT push_notifications_event_type_check CHECK(event_type IN ('check_created','check_answered','check_rerouted','check_reminder','future_fixture'))");
    await q("INSERT INTO push_notifications(check_id,event_type,status) VALUES($1,'future_fixture','sent')",[check]);
    const futureConstraint=await constraint(),futureRows=await rows();
    const {ensurePushNotificationEventConstraint}=require('../server/push-notification-schema');
    await assert.rejects(ensurePushNotificationEventConstraint(),/ZWEICHECK_PUSH_CONSTRAINT_REVIEW_REQUIRED/);
    assert.deepEqual(await constraint(),futureConstraint);assert.deepEqual(await rows(),futureRows);
  } finally {await stopChild();await db.pool.end();}
});
