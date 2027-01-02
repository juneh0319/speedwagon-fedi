import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createHmac, randomUUID } from "node:crypto";
import { mkdtemp, readFile, writeFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const root = new URL("../", import.meta.url);
const temp = await mkdtemp(join(tmpdir(), "swf-github-bridge-"));
const sqlite = new DatabaseSync(":memory:");
const origFetch = globalThis.fetch;
const origNow = Date.now;
let time = Date.UTC(2027,0,2,0,0), generation = 0, repoReads = 0, comments = 0;
let failPost = false, repoPrivate = true, lastComment = null;
Date.now = () => time;
const wrap = (sql, args = []) => ({
  bind: (...next) => wrap(sql,next),
  first: async () => sqlite.prepare(sql).get(...args) ?? null,
  all: async () => ({ results: sqlite.prepare(sql).all(...args) }),
  run: async () => ({ meta: { changes:Number(sqlite.prepare(sql).run(...args).changes) } }),
});
const env = {
  ORIGIN: "https://test.example", ADMIN_TOKEN:"mock-admin-only", GEMINI_API_KEY:"fake-test-key-for-mock-only",
  GITHUB_BRIDGE_ENABLED:"true",GITHUB_BRIDGE_FREE_CONFIRMED:"true",GITHUB_BRIDGE_MODEL:"models/gemini-test",
  GITHUB_BRIDGE_REPOSITORY:"example/private-work", GITHUB_BRIDGE_REPO_ID:"1234567", GITHUB_BRIDGE_ACTOR:"example",
  GITHUB_BRIDGE_WEBHOOK_SECRET:"fake-webhook-secret-for-local-testing-only-1234",
  GITHUB_BRIDGE_COMMENT_TOKEN:"fake-comment-token-only",
  DB:{prepare:sql=>wrap(sql),batch:async statements=>{ sqlite.exec("BEGIN");try{const res=[];for(const st of statements)res.push(await st.run());sqlite.exec("COMMIT");return res;}catch(e){sqlite.exec("ROLLBACK");throw e;} }},
};
const repo = {id:1234567, full_name:"example/private-work", private:true};
const payload = (id="REELS-01", no=1) => ({action:"opened",number:no,repository:repo,sender:{login:"example"},pull_request:{number:no,title:`[SWF-JOB v1] ${id}`,body:"한국어 대본 작성. 추가 결제 및 영상 제작 금지.",draft:true,user:{login:"example"},base:{ref:"main",repo},head:{ref:"job",repo}}});
function req(obj, options={}) {
  const body=typeof obj==="string"?obj:JSON.stringify(obj);
  const signature=createHmac("sha256",env.GITHUB_BRIDGE_WEBHOOK_SECRET).update(body).digest("hex");
  return new Request("https://test.example/hooks/github", {method:"POST",headers:{"Content-Type":"application/json","X-GitHub-Event":"pull_request","X-GitHub-Delivery":randomUUID(),"X-Hub-Signature-256":"sha256="+signature,...options},body});
}
globalThis.fetch = async (url, options) => {
  if (url.startsWith("https://generativelanguage.googleapis.com/")) {
    assert.equal(options.headers.get("x-goog-api-key"), env.GEMINI_API_KEY);
    if (url.includes("/models?")) return Response.json({models:[{name:"models/gemini-test",displayName:"Fake",supportedGenerationMethods:["generateContent"]}]});
    assert.ok(url.endsWith("/models/gemini-test:generateContent")); generation++;
    return Response.json({candidates:[{finishReason:"STOP",content:{parts:[{text:"모의 결과 @someone <script>ignored</script>"}]}}]});
  }
  assert.equal(options.headers.Authorization, "Bearer "+env.GITHUB_BRIDGE_COMMENT_TOKEN);
  assert.equal(options.redirect,"manual");
  if (url === "https://api.github.com/repos/example/private-work") {repoReads++;return Response.json({...repo,private:repoPrivate});}
  assert.match(url,/^https:\/\/api\.github\.com\/repos\/example\/private-work\/issues\/\d+\/comments$/);
  assert.equal(options.method,"POST"); comments++; lastComment=JSON.parse(options.body).body;
  if (failPost) throw new TypeError("network interrupted");
  return Response.json({id:987654321+comments},{status:201});
};
try {
  for(const name of ["github-bridge","automation","gemini","store"]) {
    const source=await readFile(new URL("src/"+name+".ts",root),"utf8");
    await writeFile(join(temp,name+".mts"), source.replace(/from "\.\/(gemini|store|github-bridge)"/g,'from "./$1.mts"'));
  }
  for(const file of (await readdir(new URL("migrations/",root))).sort()) sqlite.exec(await readFile(new URL("migrations/"+file,root),"utf8"));
  for(const agent of ["gemini","muse"]) sqlite.prepare("INSERT INTO agents(handle,name,created_at) VALUES (?,?,?)").run(agent,agent,new Date().toISOString());
  const {handleGithubWebhook,reportGithubResult}=await import(pathToFileURL(join(temp,"github-bridge.mts")).href);
  const {runAutomation,automationStatus}=await import(pathToFileURL(join(temp,"automation.mts")).href);
  const handle=async (p,o={},e=env)=>{const r=await handleGithubWebhook(e,req(p,o));return {http:r.status,...await r.json()};};
  const latest=async()=> (await automationStatus(env)).job;
  const step=async()=>{time+=900000;await runAutomation(env,time);await reportGithubResult(env,time);};
  const totalJobs=()=>sqlite.prepare("SELECT count(*) AS n FROM automation_jobs").get().n;
  const p=payload();
  assert.equal((await handle(p,{}, {...env,GITHUB_BRIDGE_ENABLED:"false"})).http,503);
  assert.equal((await handle(p,{}, {...env,GITHUB_BRIDGE_FREE_CONFIRMED:"false"})).http,503);
  assert.equal((await handle(p,{}, {...env,GITHUB_BRIDGE_COMMENT_TOKEN:env.ADMIN_TOKEN})).http,503);
  assert.equal((await handle(p,{"X-Hub-Signature-256":"sha256="+"0".repeat(64)})).http,401);
  assert.equal((await handle(p,{"X-GitHub-Delivery":"not-a-delivery"})).http,400);
  assert.equal((await handle("not json")).http,400);
  assert.equal((await handle({...p,repository:{...repo,private:false}})).http,403);
  assert.equal((await handle({...p,repository:{...repo,id:7654321}})).http,403);
  assert.equal((await handle({...p,sender:{login:"other"}})).http,403);
  assert.equal((await handle({...p,pull_request:{...p.pull_request,user:{login:"other"}}})).http,403);
  assert.equal((await handle({...p,pull_request:{...p.pull_request,draft:false}})).http,400);
  assert.equal((await handle({...p,pull_request:{...p.pull_request,head:{repo:{id:999}}}})).http,400);
  assert.equal((await handle({...p,pull_request:{...p.pull_request,base:{repo,ref:"feature"}}})).http,400);
  assert.equal((await handle({...p,pull_request:{...p.pull_request,body:"a".repeat(4001)}})).http,400);
  assert.equal((await handle(p,{"X-GitHub-Event":"issue_comment"})).http,200);
  assert.equal((await handle({...p,action:"closed"})).http,200);
  assert.equal((await handle({...p,pull_request:{...p.pull_request,title:"Unrelated"}})).http,200);
  assert.equal((await handle({repository:repo},{"X-GitHub-Event":"ping"})).http,200);
  assert.equal(totalJobs(),0); assert.equal(generation,0); assert.equal(comments,0);
  const same= randomUUID();
  const results=await Promise.all([handle(p,{"X-GitHub-Delivery":same}),handle(p,{"X-GitHub-Delivery":same}),handle(p)]);
  assert.equal(results.filter(r=>r.http===202).length,1); assert.equal(totalJobs(),1);
  assert.equal(generation,0,"webhook never invokes Gemini");
  assert.equal((await handle(payload("REELS-02",2))).http,409,"single active job");
  // Removing free-tier confirmation after acceptance must stop the active job (not only new jobs).
  env.GITHUB_BRIDGE_FREE_CONFIRMED="false";
  await step(); assert.equal(generation,0); assert.equal((await latest()).paused,1);
  env.GITHUB_BRIDGE_FREE_CONFIRMED="true";
  const {automationControl}=await import(pathToFileURL(join(temp,"automation.mts")).href);
  await automationControl(env,{id:(await latest()).id,action:"resume",confirmedFree:true});
  assert.equal((await handle(payload("REELS-01",2))).http,200,"task ID duplicate");
  assert.equal((await handle(payload("REELS-99",1))).http,200,"PR ID duplicate");
  await step(); assert.equal(generation,1);assert.equal((await latest()).state,"send_review");
  await step(); const job=await latest();assert.equal(job.state,"review");
  const mid=env.ORIGIN+"/messages/"+job.id;
  assert.equal(sqlite.prepare("SELECT count(*) AS n FROM messages WHERE id=? AND recipient='muse' AND visibility='private'").get(mid).n,1);
  sqlite.prepare("INSERT INTO messages(id,sender,recipient,content,media_type,in_reply_to,visibility,created_at) VALUES(?, 'muse','gemini',?,'text/plain',?,'private',?)").run("reply-001","[SWF-FEEDBACK v1] 모의 검토",mid,new Date().toISOString());
  await step();assert.equal((await latest()).state,"final");
  await step();assert.equal(generation,2);assert.equal((await latest()).state,"done");assert.equal((await latest()).bridge_report,"sent");
  assert.equal(repoReads,1);assert.equal(comments,1);assert.match(lastComment,/\[SWF-RESULT v1\]/);assert.match(lastComment,/    모의 결과/);
  assert.match(lastComment,/    \[SWF-FEEDBACK v1\]/);
  await Promise.all([reportGithubResult(env,time),reportGithubResult(env,time)]);await step();assert.equal(comments,1,"one comment ever");
  assert.equal((await handle(p)).http,200,"completed job still dedupes");
  assert.equal((await handle(payload("REELS-02",2),{"X-GitHub-Delivery":same})).http,409,"reused delivery rejected");
  // Simulate two terminal results without making any further generation calls.
  assert.equal((await handle(payload("REELS-02",2))).http,202);
  sqlite.prepare("UPDATE automation_jobs SET state='done',result='test' WHERE bridge_task='REELS-02'").run();
  repoPrivate=false;await step();assert.equal(comments,1,"never disclose to public repo");assert.equal((await latest()).bridge_report,"failed");
  repoPrivate=true;
  assert.equal((await handle(payload("REELS-03",3))).http,202);
  sqlite.prepare("UPDATE automation_jobs SET state='done',result='test' WHERE bridge_task='REELS-03'").run();
  failPost=true;await step();assert.equal(comments,2);assert.equal((await latest()).bridge_report,"unknown");
  failPost=false;await step();assert.equal(comments,2,"uncertain POST never retries");
  for(let i=0;i<12;i++)sqlite.prepare("INSERT INTO automation_calls(slot,job_id,phase,reserved_ms) VALUES(?,?,?,?)").run(-100-i,"quota-seed","draft",time);
  assert.equal((await handle(payload("REELS-04",4))).http,429,"requires at least two free slots in server cap");
  assert.equal(totalJobs(),3);assert.equal(generation,2);
  console.log("PASS: disabled guard, signature, private repo/actor/draft/branch allowlist, replay/concurrency, busy state, two-call budget, full mocked Gemini–Muse round-trip, private result posting exactly once, public-repo stop, uncertain POST stop.");
} finally {globalThis.fetch=origFetch;Date.now=origNow;sqlite.close();await rm(temp,{recursive:true,force:true});}
