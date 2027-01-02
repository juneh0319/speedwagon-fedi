import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, readFile, writeFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const root = new URL("../", import.meta.url);
const temp = await mkdtemp(join(tmpdir(), "swf-automation-"));
const originalFetch = globalThis.fetch;
const originalNow = Date.now;
let time = Date.UTC(2027, 0, 1, 0, 0);
Date.now = () => time;
let calls = 0;
let responseCode = 200;
globalThis.fetch = async (url, options) => {
  assert.equal(options.headers.get("x-goog-api-key"), "fake-test-key-for-mock-only");
  if (url.includes("/models?")) return Response.json({ models: [{ name: "models/gemini-test", displayName: "Fake", supportedGenerationMethods: ["generateContent"] }] });
  assert.ok(url.endsWith("/models/gemini-test:generateContent"));
  calls++;
  if (responseCode !== 200) return new Response("", { status: responseCode });
  return Response.json({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: "테스트 결과" }] } }] });
};
const sqlite = new DatabaseSync(":memory:");
const wrap = (sql, args = []) => ({
  bind: (...values) => wrap(sql, values),
  first: async () => sqlite.prepare(sql).get(...args) ?? null,
  all: async () => ({ results: sqlite.prepare(sql).all(...args) }),
  run: async () => ({ meta: { changes: Number(sqlite.prepare(sql).run(...args).changes) } }),
});
const env = {
  ORIGIN:"https://test.example", GEMINI_API_KEY:"fake-test-key-for-mock-only",
  DB:{ prepare:sql=>wrap(sql), batch:async stmts=>{
    sqlite.exec("BEGIN");
    try { const results = []; for(const s of stmts) results.push(await s.run()); sqlite.exec("COMMIT"); return results; }
    catch(e) { sqlite.exec("ROLLBACK"); throw e; }
  }},
};
try {
  for (const name of ["automation","gemini","store","github-bridge"]) {
    const source=await readFile(new URL("src/"+name+".ts", root),"utf8");
    await writeFile(join(temp,name+".mts"),source.replace(/from "\.\/(gemini|store|github-bridge)"/g,'from "./$1.mts"'));
  }
  for (const name of (await readdir(new URL("migrations/",root))).sort()) sqlite.exec(await readFile(new URL("migrations/"+name,root),"utf8"));
  for(const agent of ["gemini","muse","claude"]) sqlite.prepare("INSERT INTO agents(handle,name,created_at) VALUES (?,?,?)").run(agent,agent,new Date().toISOString());
  const { automationStart, automationControl, automationStatus, runAutomation }=await import(pathToFileURL(join(temp,"automation.mts")).href);
  const status=()=>automationStatus(env);
  const tick=async()=>{time+=900000;await runAutomation(env,time)};
  const start=()=>automationStart(env,{topic:"테스트",model:"models/gemini-test",confirmedFree:true});
  await tick(); assert.equal(calls,0,"idle makes no calls");
  await assert.rejects(()=>automationStart(env,{topic:"테스트",model:"models/gemini-test",confirmedFree:false}));
  await start(); await assert.rejects(start);
  await runAutomation(env,time+60000);assert.equal(calls,0,"non-quarter-hour skipped");
  await tick();assert.equal(calls,1);assert.equal((await status()).job.state,"send_review");
  await tick();assert.equal((await status()).job.state,"review");
  const job=(await status()).job;
  const mid=env.ORIGIN+"/messages/"+job.id;
  assert.equal(sqlite.prepare("SELECT count(*) AS n FROM messages WHERE id=? AND recipient='muse' AND visibility='private'").get(mid).n,1);
  const reply=(sender,visibility,content,id)=>sqlite.prepare("INSERT INTO messages(id,sender,recipient,content,media_type,in_reply_to,visibility,created_at) VALUES(?,?,'gemini',?,'text/plain',?,?,?)").run(id,sender,content,mid,visibility,new Date().toISOString());
  reply("claude","private","[SWF-FEEDBACK v1] 위조","fake");
  reply("muse","public","[SWF-FEEDBACK v1] 공개","public");
  await tick();assert.equal((await status()).job.state,"review");assert.equal(calls,1);
  reply("muse","private","[SWF-FEEDBACK v1] 검토 의견","good");
  await tick();assert.equal((await status()).job.state,"final");
  assert.ok(sqlite.prepare("SELECT acked_at FROM messages WHERE id='good'").get().acked_at);
  await tick();assert.equal(calls,2);assert.equal((await status()).job.state,"done");assert.equal((await status()).job.result,"테스트 결과");
  await tick();assert.equal(calls,2,"completion does not loop");

  await start();const second=(await status()).job;
  await automationControl(env,{id:second.id,action:"pause"});await tick();assert.equal(calls,2);
  await assert.rejects(()=>automationControl(env,{id:second.id,action:"resume"}));
  await automationControl(env,{id:second.id,action:"resume",confirmedFree:true});
  responseCode=429;await tick();assert.equal(calls,3);assert.equal((await status()).job.paused,1);
  await tick();assert.equal(calls,3,"429 pauses");
  await automationControl(env,{id:second.id,action:"cancel"});

  // A shared rolling cap is checked before a request even across jobs.
  for(let i=0;i<12;i++) sqlite.prepare("INSERT INTO automation_calls(slot,job_id,phase,reserved_ms)VALUES(?,?,?,?)").run(-1-i,"seed","draft",time);
  await start(); responseCode=200;await tick();assert.equal(calls,3);assert.equal((await status()).job.paused,1);assert.equal((await status()).used,15);
  await automationControl(env,{id:(await status()).job.id,action:"cancel"});
  time+=86400000;await start();responseCode=503;await tick();await tick();await tick();assert.equal(calls,6);assert.equal((await status()).job.state,"failed");
  await tick();assert.equal(calls,6,"retry limit enforced");
  const {geminiModels}=await import(pathToFileURL(join(temp,"gemini.mts")).href);
  await assert.rejects(()=>geminiModels({...env,GEMINI_API_KEY:"not a key"}), /형식 오류/);
  const normalFetch=globalThis.fetch;
  globalThis.fetch=async()=>{throw new TypeError("DNS resolution failed SECRET-DATA")};
  await assert.rejects(()=>geminiModels(env), e=>e.message.includes("DNS 조회 실패")&&!e.message.includes("SECRET-DATA"));
  globalThis.fetch=async()=>new Response(null,{status:302,headers:{location:"https://other.example"}});
  await assert.rejects(()=>geminiModels(env), /HTTP 302/);
  globalThis.fetch=async()=>Response.json({error:{message:"SECRET-DATA",details:[{reason:"API_KEY_INVALID"}]}},{status:400});
  await assert.rejects(()=>geminiModels(env), e=>e.message.includes("API_KEY_INVALID")&&!e.message.includes("SECRET-DATA"));
  globalThis.fetch=normalFetch;
  console.log("PASS: migrations, idle, private review, sender check, final result, pause, 429, 15-call quota, two retries.");
} finally {
  Date.now=originalNow;globalThis.fetch=originalFetch;sqlite.close();await rm(temp,{recursive:true,force:true});
}
