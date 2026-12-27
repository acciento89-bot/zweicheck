const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const repo = path.join(__dirname, '..');
const origin = 'https://zweicheck.kamilunavo.com';
test('actual patched app serves public crawler files and legal pages without changing auth or SPA routing', async t => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'zc-public-seo-'));
  const previous = process.cwd(); let listener, db;
  try {
    fs.cpSync(path.join(repo,'server'),path.join(scratch,'server'),{recursive:true});
    fs.mkdirSync(path.join(scratch,'scripts'));
    fs.copyFileSync(path.join(repo,'scripts','patch-server-push.js'),path.join(scratch,'scripts','patch-server-push.js'));
    for (const f of ['index.html','imprint.html','privacy.html','privacy-choices.html','support.html','robots.txt','sitemap.xml','app.js','app.css','manifest.webmanifest','sw.js']) {
      if(fs.existsSync(path.join(repo,f))) fs.copyFileSync(path.join(repo,f),path.join(scratch,f));
    }
    fs.cpSync(path.join(repo,'assets'),path.join(scratch,'assets'),{recursive:true});
    fs.symlinkSync(path.dirname(path.dirname(require.resolve('express/package.json'))),path.join(scratch,'node_modules'),'dir');
    const patched=spawnSync(process.execPath,['scripts/patch-server-push.js'],{cwd:scratch,encoding:'utf8'});assert.equal(patched.status,0,patched.stderr);
    process.env.DATABASE_URL='postgresql://scratch:scratch@127.0.0.1:1/scratch';process.env.DATABASE_SSL='false';process.env.EMAIL_MODE='log';process.env.APP_BASE_URL='https://zweicheck.kamilunavo.com';
    process.chdir(scratch);db=require(path.join(scratch,'server','db'));const {buildApp}=require(path.join(scratch,'server','index'));const app=buildApp();listener=app.listen(0,'127.0.0.1');await new Promise(r=>listener.once('listening',r));const base='http://127.0.0.1:'+listener.address().port;
    const get=async (route,headers={})=>{const r=await fetch(base+route,{headers,redirect:'manual'});return {status:r.status,type:r.headers.get('content-type'),robots:r.headers.get('x-robots-tag'),body:await r.text()};};
    await t.test('robots and sitemap are real static types, canonical host and public URLs only',async()=>{
      const a=await get('/robots.txt',{'Host':'evil.example.invalid','Cookie':'zc_session=synthetic-cookie'});assert.equal(a.status,200);assert.match(a.type,/^text\/plain/);assert.match(a.body,/Sitemap: https:\/\/zweicheck\.kamilunavo\.com\/sitemap\.xml/);assert.doesNotMatch(a.body,/evil|<html/i);assert.deepEqual([...a.body.matchAll(/^Disallow:\s*(.*?)$/gm)].map(x=>x[1]),['/api/','/api$','/health']);
      const b=await get('/sitemap.xml',{'Host':'evil.example.invalid'});assert.equal(b.status,200);assert.match(b.type,/^(?:application|text)\/xml/);assert.deepEqual([...b.body.matchAll(/<loc>(.*?)<\/loc>/g)].map(x=>x[1]),['/','/privacy','/privacy-choices','/support'].map(x=>origin+x));assert.doesNotMatch(b.body,/evil|\/api\/|\?token|<html/i);
    });
    await t.test('existing public documents and root remain public, static canonical root text',async()=>{
      for(const [route,title] of [['/privacy','Datenschutz'],['/privacy-choices','Datenschutz-Einstellungen'],['/support','Support']]){const r=await get(route);assert.equal(r.status,200);assert.match(r.type,/^text\/html/);assert.match(r.body,new RegExp('<title>'+title));assert.doesNotMatch(r.body,/id="app"/);assert.equal(r.robots,null);assert.ok(r.body.includes('<link rel="canonical" href="'+origin+route+'">'));}
      const r=await get('/');assert.equal(r.status,200);assert.match(r.body,/id="app"/);assert.match(r.body,/ZweiCheck – Gemeinsam prüfen/);assert.ok(r.body.includes('<link rel="canonical" href="'+origin+'/">'));assert.match(r.body,/Vertrauensperson/);assert.equal(r.robots,null);assert.match(r.body,/deep-link\.js/);
    });
    await t.test('imprint remains a public legal document but all served aliases are noindex',async()=>{
      const expected=fs.readFileSync(path.join(repo,'imprint.html'),'utf8');
      for(const route of ['/imprint','/imprint.html','/imprint/','/IMPRINT','/imprint?ref=synthetic']){
        const r=await get(route);assert.equal(r.status,200);assert.match(r.type,/^text\/html/);
        assert.match(r.robots,/\bnoindex\b/i);
        assert.ok(/<meta name="robots" content="noindex(?:,\s*nofollow)?">/i.test(r.body),'HTML noindex missing');
        assert.ok(r.body.includes('<link rel="canonical" href="'+origin+'/imprint">'));
        assert.ok(r.body.includes('<h1>Impressum</h1>')&&!r.body.includes('id="app"'));
        assert.ok(r.body===expected,'imprint response must equal existing static document, never another page');
      }
    });
    await t.test('auth and noncanonical SPA paths unchanged except noindex',async()=>{
      const auth=await get('/api/auth/me');assert.equal(auth.status,401);assert.match(auth.type,/json/);assert.match(auth.robots,/noindex/);const attachment=await get('/api/attachments/not-real');assert.equal(attachment.status,401);assert.match(attachment.robots,/noindex/);
      for(const route of ['/private-placeholder','/?token=synthetic','/index.html']){const r=await get(route);assert.equal(r.status,200);assert.match(r.body,/id="app"/);assert.match(r.robots,/noindex/);}
      const alias=await get('/privacy.html');assert.equal(alias.status,200);assert.match(alias.robots,/noindex/);
      const manifest=await get('/manifest.webmanifest');assert.equal(manifest.status,200);assert.equal(JSON.parse(manifest.body).start_url,'/');
    });
  } finally {if(listener)await new Promise(r=>listener.close(r));if(db)await db.pool.end();process.chdir(previous);fs.rmSync(scratch,{recursive:true,force:true});}
});
