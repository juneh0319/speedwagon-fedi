import { generate, GeminiError, geminiModels, validModel, type GeminiEnv } from "./gemini";
import { findAgent, storeMessage } from "./store";
import { githubBridgeJobAllowed } from "./github-bridge";

const DAY = 86_400_000;
const INTERVAL = 15 * 60_000;
const LIMIT = 15;
const MAX_ATTEMPTS = 3; // initial request plus two retries
type State = "draft" | "send_review" | "review" | "final" | "done" | "failed" | "cancelled";
interface Job {
  id: string; topic: string; model: string; state: State; paused: number;
  draft: string | null; feedback: string | null; result: string | null; error: string | null;
  created_ms: number; updated_ms: number; review_ms: number | null; lease_until: number;
  bridge_task?: string | null; bridge_repo_id?: string | null; bridge_repo?: string | null;
}
const ACTIVE = "state IN ('draft','send_review','review','final')";
const getActive = (env: GeminiEnv) => env.DB.prepare("SELECT * FROM automation_jobs WHERE " + ACTIVE).first<Job>();
const reviewId = (env: GeminiEnv, job: Job) => env.ORIGIN + "/messages/" + job.id;
const now = () => Date.now();

export async function automationStatus(env: GeminiEnv) {
  const job = await env.DB.prepare("SELECT * FROM automation_jobs ORDER BY created_ms DESC LIMIT 1").first<Job>();
  const usage = await env.DB.prepare("SELECT count(*) AS n FROM automation_calls WHERE reserved_ms > ?")
    .bind(now() - DAY).first<{ n: number }>();
  return { job, used: usage?.n ?? 0, limit: LIMIT, keyReady: Boolean(env.GEMINI_API_KEY) };
}

export async function automationStart(env: GeminiEnv, input: Record<string, unknown>) {
  const { topic, model, confirmedFree } = input;
  if (typeof topic !== "string" || topic.trim().length < 1 || topic.length > 4000 || !validModel(model) || confirmedFree !== true)
    throw new Error("주제, 무료 모델, 무료 등급 확인이 필요합니다.");
  if (!env.GEMINI_API_KEY) throw new Error("GEMINI_API_KEY 런타임 비밀이 없습니다.");
  if (!await findAgent(env.DB, "gemini") || !await findAgent(env.DB, "muse"))
    throw new Error("gemini와 muse 에이전트가 활성화되어 있어야 합니다.");
  const models = await geminiModels(env);
  if (!models.some(m => m.name === model)) throw new Error("현재 키에서 사용할 수 있는 모델이 아닙니다.");
  const timestamp = now();
  const { meta } = await env.DB.prepare(
    "INSERT OR IGNORE INTO automation_jobs (id, topic, model, state, created_ms, updated_ms) VALUES (?, ?, ?, 'draft', ?, ?)"
  ).bind(crypto.randomUUID(), topic.trim(), model, timestamp, timestamp).run();
  if (!meta.changes) throw new Error("이미 진행 중인 작업이 있습니다.");
  return automationStatus(env);
}

export async function automationControl(env: GeminiEnv, input: Record<string, unknown>) {
  const { action, id, confirmedFree } = input;
  if (typeof id !== "string" || !["pause", "resume", "cancel"].includes(String(action))) throw new Error("잘못된 작업 요청");
  if (action === "resume" && confirmedFree !== true) throw new Error("무료 등급 확인이 필요합니다.");
  // An in-flight generation may complete, but cannot change a cancelled job.
  const change = action === "cancel" ? "state='cancelled', paused=1" :
    action === "pause" ? "paused=1" : "paused=0, error=NULL";
  await env.DB.prepare("UPDATE automation_jobs SET " + change + ", updated_ms=? WHERE id=? AND " + ACTIVE)
    .bind(now(), id).run();
  return automationStatus(env);
}

async function setState(env: GeminiEnv, job: Job, state: State, error: string | null = null) {
  await env.DB.prepare("UPDATE automation_jobs SET state=?, error=?, updated_ms=? WHERE id=? AND state=?")
    .bind(state, error, now(), job.id, job.state).run();
}

async function failOrPause(env: GeminiEnv, job: Job, error: string, pause: boolean) {
  if (pause) {
    await env.DB.prepare("UPDATE automation_jobs SET paused=1, error=?, updated_ms=? WHERE id=? AND state=?")
      .bind(error, now(), job.id, job.state).run();
  } else await setState(env, job, "failed", error);
}

async function reserve(env: GeminiEnv, job: Job, scheduledTime: number) {
  const timestamp = now();
  // Single SQLite write: reserve the request BEFORE calling the API. Failed requests count too.
  const { meta } = await env.DB.prepare(`INSERT OR IGNORE INTO automation_calls (slot,job_id,phase,reserved_ms)
    SELECT ?,?,?,? WHERE (SELECT count(*) FROM automation_calls WHERE reserved_ms > ?) < ?
    AND (SELECT count(*) FROM automation_calls WHERE job_id=? AND phase=?) < ?
    AND EXISTS (SELECT 1 FROM automation_jobs WHERE id=? AND paused=0 AND state=?)`)
    .bind(Math.floor(scheduledTime / INTERVAL), job.id, job.state, timestamp, timestamp - DAY, LIMIT,
      job.id, job.state, MAX_ATTEMPTS, job.id, job.state).run();
  return Boolean(meta.changes);
}

async function attempts(env: GeminiEnv, job: Job) {
  return (await env.DB.prepare("SELECT count(*) AS n FROM automation_calls WHERE job_id=? AND phase=?")
    .bind(job.id, job.state).first<{ n: number }>())?.n ?? 0;
}

async function sendReview(env: GeminiEnv, job: Job) {
  if (!await findAgent(env.DB, "muse")) return failOrPause(env, job, "Muse가 비활성 상태입니다.", true);
  const current = await getActive(env);
  if (current?.id !== job.id || current.paused || current.state !== "send_review") return;
  const id = reviewId(env, job);
  // The stable ID makes dispatch recoverable if the Worker stops between delivery and state update.
  if (!await env.DB.prepare("SELECT 1 FROM sent WHERE id=? AND sender='gemini'").bind(id).first()) {
    await storeMessage(env.DB, {
      id, sender: "gemini", visibility: "private", mediaType: "text/plain", inReplyTo: null,
      content: "[SWF-REVIEW v1]\n작업 ID: " + job.id + "\n텍스트 초안을 검토하고 개선 의견을 작성하세요. " +
        "gemini에게 비공개 메시지로 보내고 inReplyTo를 이 메시지의 ID로 지정하세요. " +
        "답장 본문은 [SWF-FEEDBACK v1]로 시작하세요. 결제, 설정 변경, 영상 제작은 금지합니다.\n\n주제:\n" +
        job.topic + "\n\n초안:\n" + job.draft,
    }, ["muse"]);
  }
  await env.DB.prepare("UPDATE automation_jobs SET state='review', review_ms=?, updated_ms=?, error=NULL WHERE id=? AND state='send_review'")
    .bind(now(), now(), job.id).run();
}

async function collectReview(env: GeminiEnv, job: Job) {
  if (!await findAgent(env.DB, "muse")) return failOrPause(env, job, "Muse가 비활성 상태입니다.", true);
  const reply = await env.DB.prepare(`SELECT seq,content FROM messages WHERE recipient='gemini' AND sender='muse'
    AND visibility='private' AND in_reply_to=? AND substr(content,1,17)='[SWF-FEEDBACK v1]'
    ORDER BY seq LIMIT 1`).bind(reviewId(env, job)).first<{ seq: number; content: string }>();
  if (!reply) {
    if (job.review_ms !== null && now() - job.review_ms > DAY) await failOrPause(env, job, "24시간 동안 Muse의 검토 답장이 없습니다.", true);
    return;
  }
  // Commit feedback and acknowledgement together; duplicate replies never start another round.
  await env.DB.batch([
    env.DB.prepare("UPDATE automation_jobs SET state='final', feedback=?, updated_ms=?, error=NULL WHERE id=? AND state='review'")
      .bind(reply.content.slice(0, 12000), now(), job.id),
    env.DB.prepare("UPDATE messages SET acked_at=? WHERE seq=? AND recipient='gemini' AND acked_at IS NULL")
      .bind(new Date().toISOString(), reply.seq),
  ]);
}

async function processJob(env: GeminiEnv, job: Job, scheduledTime: number) {
  if (job.state === "send_review") return sendReview(env, job);
  if (job.state === "review") return collectReview(env, job);
  if (job.state !== "draft" && job.state !== "final") return;
  if (!env.GEMINI_API_KEY || !await findAgent(env.DB, "gemini"))
    return failOrPause(env, job, "Gemini 키 또는 에이전트를 확인하세요.", true);
  if (!await reserve(env, job, scheduledTime)) {
    if (await attempts(env, job) >= MAX_ATTEMPTS) return failOrPause(env, job, "API 재시도 한도에 도달했습니다.", false);
    const status = await automationStatus(env);
    if (status.used >= LIMIT) return failOrPause(env, job, "최근 24시간 15회 제한에 도달했습니다. 사용량 확인 후 재개하세요.", true);
    return;
  }
  try {
    const text = await generate(env, job.model, job.state, job.topic, job.draft, job.feedback);
    if (job.state === "draft") {
      await env.DB.prepare("UPDATE automation_jobs SET state='send_review', draft=?, updated_ms=?, error=NULL WHERE id=? AND state='draft'")
        .bind(text, now(), job.id).run();
    } else {
      await env.DB.prepare("UPDATE automation_jobs SET state='done', result=?, updated_ms=?, error=NULL WHERE id=? AND state='final'")
        .bind(text, now(), job.id).run();
    }
  } catch (err) {
    const status = err instanceof GeminiError ? err.status : 500;
    // GeminiError messages are locally constructed or restricted to allowlisted Google reason codes.
    // Never expose raw response bodies, arbitrary exceptions, credentials or request content.
    const reason = err instanceof GeminiError ? err.message : "Gemini 내부 오류 (" + status + ")";
    if ([401,403,404,429].includes(status)) return failOrPause(env, job, reason + ": 키·모델·무료 한도를 확인하세요.", true);
    if (status < 500 || await attempts(env, job) >= MAX_ATTEMPTS) return failOrPause(env, job, reason, false);
    await env.DB.prepare("UPDATE automation_jobs SET error=?, updated_ms=? WHERE id=? AND state=?")
      .bind(reason + ": 다음 실행에서 재시도", now(), job.id, job.state).run();
  }
}

export async function runAutomation(env: GeminiEnv, scheduledTime: number) {
  // Keep existing one-minute maintenance intact. Use event time, not execution time, for cadence.
  if (new Date(scheduledTime).getUTCMinutes() % 15 !== 0 || Math.abs(now() - scheduledTime) > INTERVAL) return;
  const job = await getActive(env);
  if (!job || job.paused) return;
  const token = now() + 5 * 60_000;
  const { meta } = await env.DB.prepare("UPDATE automation_jobs SET lease_until=? WHERE id=? AND paused=0 AND lease_until<=? AND state=?")
    .bind(token, job.id, now(), job.state).run();
  if (!meta.changes) return;
  try {
    const current = await getActive(env);
    if (current?.id === job.id && !current.paused) {
      if (!githubBridgeJobAllowed(env, current))
        await failOrPause(env, current, "GitHub 브리지 설정 또는 무료 등급 확인이 변경되었습니다.", true);
      else await processJob(env, current, scheduledTime);
    }
  } catch {
    // Never dump request content, credentials or Google response bodies into logs.
    await failOrPause(env, job, "자동화 내부 오류. 관리자 확인이 필요합니다.", true);
  } finally {
    await env.DB.prepare("UPDATE automation_jobs SET lease_until=0 WHERE id=? AND lease_until=?")
      .bind(job.id, token).run();
  }
}
