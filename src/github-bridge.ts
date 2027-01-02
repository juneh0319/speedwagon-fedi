import { type GeminiEnv, validModel } from "./gemini";
import { findAgent } from "./store";

// Optional runtime bindings: no change to existing deployments until explicitly enabled.
export type BridgeEnv = GeminiEnv & {
  GITHUB_BRIDGE_ENABLED?: string;
  GITHUB_BRIDGE_FREE_CONFIRMED?: string;
  GITHUB_BRIDGE_MODEL?: string;
  GITHUB_BRIDGE_REPOSITORY?: string;
  GITHUB_BRIDGE_REPO_ID?: string;
  GITHUB_BRIDGE_ACTOR?: string;
  GITHUB_BRIDGE_WEBHOOK_SECRET?: string;
  GITHUB_BRIDGE_COMMENT_TOKEN?: string;
};

const MAX_BODY = 256 * 1024;
const DAY = 86_400_000;
const INTERVAL = 15 * 60_000;
// Same rolling limit used by automation.ts: reserve() remains authoritative per call.
const GENERATION_LIMIT = 15;
const TITLE = /^\[SWF-JOB v1\] ([A-Z0-9][A-Z0-9_-]{2,63})$/;
const DELIVERY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REPO = /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i;
const LOGIN = /^[a-z0-9-]+(?:\[bot\])?$/i;

interface Config {
  repo: string; repoId: string; actor: string; model: string; secret: string; token: string;
}
const clean = (v: unknown) => typeof v === "string" ? v.trim() : "";
function config(env: BridgeEnv): Config | null {
  const repo = clean(env.GITHUB_BRIDGE_REPOSITORY).toLowerCase();
  const repoId = clean(env.GITHUB_BRIDGE_REPO_ID);
  const actor = clean(env.GITHUB_BRIDGE_ACTOR).toLowerCase();
  const model = clean(env.GITHUB_BRIDGE_MODEL);
  const secret = clean(env.GITHUB_BRIDGE_WEBHOOK_SECRET);
  const token = clean(env.GITHUB_BRIDGE_COMMENT_TOKEN);
  if (env.GITHUB_BRIDGE_ENABLED !== "true" || env.GITHUB_BRIDGE_FREE_CONFIRMED !== "true" ||
      !REPO.test(repo) || !/^[1-9]\d{0,15}$/.test(repoId) || !LOGIN.test(actor) || !validModel(model) ||
      secret.length < 32 || !token || secret === token || token === clean(env.ADMIN_TOKEN) ||
      token === clean(env.GEMINI_API_KEY) || secret === clean(env.ADMIN_TOKEN) || secret === clean(env.GEMINI_API_KEY)) return null;
  return { repo, repoId, actor, model, secret, token };
}

// Existing manual jobs do not require bridge configuration. Bridge jobs must still be
// authorized at every stage, especially if an operator revokes the free-tier confirmation.
export function githubBridgeJobAllowed(env: BridgeEnv, job: {
  model: string; bridge_task?: string | null; bridge_repo_id?: string | null; bridge_repo?: string | null;
}): boolean {
  if (!job.bridge_task) return true;
  const cfg = config(env);
  return Boolean(cfg && cfg.model === job.model && cfg.repoId === job.bridge_repo_id && cfg.repo === job.bridge_repo);
}

const json = (status: number, data: Record<string, unknown>) => Response.json(data, {
  status, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
});
const object = (v: unknown): Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};
const positiveId = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? String(v) : "";
const login = (v: unknown) => clean(object(v).login).toLowerCase();

async function signatureValid(raw: ArrayBuffer, header: string | null, secret: string) {
  if (!header || !/^sha256=[0-9a-f]{64}$/i.test(header)) return false;
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 32; i++) bytes[i] = Number.parseInt(header.slice(7 + i * 2, 9 + i * 2), 16);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  // Verify the exact raw request bytes; do not parse/re-serialize before checking.
  return crypto.subtle.verify("HMAC", key, bytes, raw);
}

interface BridgeJob { id: string; state: string; bridge_task: string; bridge_pr: number }
function duplicate(env: BridgeEnv, cfg: Config, task: string, pr: number) {
  // One job per task ID and per PR. Header delivery ID is additionally unique, but never the only dedupe key.
  return env.DB.prepare(`SELECT id,state,bridge_task,bridge_pr FROM automation_jobs
    WHERE bridge_repo_id=? AND (bridge_task=? OR bridge_pr=?) LIMIT 1`).bind(cfg.repoId, task, pr).first<BridgeJob>();
}

/** Accept one signed, explicitly authorized draft PR; no network Gemini request here. */
export async function handleGithubWebhook(env: BridgeEnv, request: Request): Promise<Response> {
  const cfg = config(env);
  if (!cfg) return json(503, { error: "bridge_disabled_or_not_configured" });
  if (request.method !== "POST") return json(405, { error: "method_not_allowed" });
  if (!(request.headers.get("Content-Type") ?? "").toLowerCase().startsWith("application/json")) return json(415, { error: "json_required" });
  const length = Number(request.headers.get("Content-Length") ?? 0);
  if (length > MAX_BODY) return json(413, { error: "payload_too_large" });
  try {
    const raw = await request.arrayBuffer();
    if (raw.byteLength > MAX_BODY) return json(413, { error: "payload_too_large" });
    if (!await signatureValid(raw, request.headers.get("X-Hub-Signature-256"), cfg.secret)) return json(401, { error: "invalid_signature" });
    const delivery = clean(request.headers.get("X-GitHub-Delivery")).toLowerCase();
    if (!DELIVERY.test(delivery)) return json(400, { error: "invalid_delivery" });
    let payload: Record<string, unknown>;
    try { payload = object(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw))); }
    catch { return json(400, { error: "invalid_json" }); }
    const repo = object(payload.repository);
    if (repo.private !== true || clean(repo.full_name).toLowerCase() !== cfg.repo || positiveId(repo.id) !== cfg.repoId)
      return json(403, { error: "repository_not_allowed" });
    const event = request.headers.get("X-GitHub-Event");
    if (event === "ping") return json(200, { status: "ping_ok" });
    if (event !== "pull_request" || payload.action !== "opened") return json(200, { status: "ignored_event" });
    const pr = object(payload.pull_request);
    const task = TITLE.exec(typeof pr.title === "string" ? pr.title : "")?.[1];
    if (!task) return json(200, { status: "ignored_title" });
    if (login(payload.sender) !== cfg.actor || login(pr.user) !== cfg.actor) return json(403, { error: "actor_not_allowed" });
    const number = payload.number;
    if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 1 || number !== pr.number || pr.draft !== true ||
        positiveId(object(object(pr.head).repo).id) !== cfg.repoId || positiveId(object(object(pr.base).repo).id) !== cfg.repoId ||
        object(pr.base).ref !== "main") return json(400, { error: "same_repository_draft_pr_required" });
    const topic = clean(pr.body);
    if (!topic || topic.length > 4000) return json(400, { error: "task_body_length_1_to_4000" });
    if (await duplicate(env, cfg, task, number)) return json(200, { status: "duplicate", task });
    if (!clean(env.GEMINI_API_KEY) || !await findAgent(env.DB, "gemini") || !await findAgent(env.DB, "muse"))
      return json(503, { error: "gemini_or_muse_not_ready" });
    const id = crypto.randomUUID();
    const now = Date.now();
    // D1's unique active-job index + these unique bridge indexes enforce dedupe atomically,
    // even with concurrent webhook deliveries. No client-supplied model, billing flag or credential.
    const result = await env.DB.prepare(`INSERT OR IGNORE INTO automation_jobs
      (id,topic,model,state,created_ms,updated_ms,bridge_task,bridge_repo_id,bridge_repo,bridge_pr,bridge_delivery,bridge_report)
      SELECT ?,?,?,'draft',?,?,?,?,?,?,?,'pending'
      WHERE (SELECT count(*) FROM automation_calls WHERE reserved_ms > ?) <= ?`)
      .bind(id, topic, cfg.model, now, now, task, cfg.repoId, cfg.repo, number, delivery, now - DAY, GENERATION_LIMIT - 2).run();
    if (result.meta.changes) return json(202, { status: "accepted", jobId: id, task });
    if (await duplicate(env, cfg, task, number)) return json(200, { status: "duplicate", task });
    if (await env.DB.prepare("SELECT 1 FROM automation_jobs WHERE bridge_delivery=?").bind(delivery).first())
      return json(409, { error: "delivery_conflict" });
    const quota = await env.DB.prepare("SELECT count(*) AS n FROM automation_calls WHERE reserved_ms > ?").bind(now - DAY).first<{ n: number }>();
    if ((quota?.n ?? GENERATION_LIMIT) > GENERATION_LIMIT - 2) return json(429, { error: "insufficient_generation_budget" });
    return json(409, { error: "another_job_active" });
  } catch {
    // Do not expose, log or reflect webhook payloads, secrets or provider errors.
    return json(500, { error: "bridge_internal_error" });
  }
}

interface CompletedJob {
  id: string; bridge_task: string; bridge_repo_id: string; bridge_repo: string; bridge_pr: number;
  state: "done" | "failed" | "cancelled"; result: string | null; feedback: string | null;
}
const asCode = (value: string) => value.slice(0, 12000).split(/\r?\n/).map(line => "    " + line).join("\n");
function comment(job: CompletedJob) {
  const heading = `<!-- swf-bridge:${job.id} -->\n[SWF-RESULT v1]\n\n작업: ${job.bridge_task}\n상태: ${job.state}\n`;
  // Generated content is data, not markup or commands. Indent to avoid mentions and active links.
  if (job.state !== "done") return heading + "\n작업이 완료되지 않았습니다. 관리자 콘솔에서 상태를 확인하세요. 자동 재실행하지 않습니다.";
  return heading + "\n최종 결과:\n\n" + asCode(job.result ?? "") +
    "\n\nMuse 검토:\n\n" + asCode(job.feedback ?? "");
}

async function github(cfg: Config, path: string, body?: Record<string, unknown>) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  try {
    const response = await fetch("https://api.github.com" + path, {
      method: body === undefined ? "GET" : "POST", redirect: "manual", signal: controller.signal,
      headers: { Authorization: "Bearer " + cfg.token, Accept: "application/vnd.github+json", "Content-Type": "application/json", "User-Agent": "speedwagon-fedi-bridge" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    // Parse while the abort timer is still running. Redirects are never followed with credentials.
    const data = response.ok ? object(await response.json()) : {};
    return { status: response.status, data };
  } finally { clearTimeout(timeout); }
}

/** Runs only alongside the existing quarter-hour automation tick; never polls GitHub.
 * One durable claim, one POST at most. An unknown POST outcome is deliberately not retried.
 */
export async function reportGithubResult(env: BridgeEnv, scheduledTime: number): Promise<void> {
  if (new Date(scheduledTime).getUTCMinutes() % 15 !== 0 || Math.abs(Date.now() - scheduledTime) > INTERVAL) return;
  const cfg = config(env);
  if (!cfg) return;
  const job = await env.DB.prepare(`SELECT id,bridge_task,bridge_repo_id,bridge_repo,bridge_pr,state,result,feedback FROM automation_jobs
    WHERE bridge_report='pending' AND bridge_repo_id=? AND bridge_repo=? AND state IN ('done','failed','cancelled')
    ORDER BY updated_ms LIMIT 1`).bind(cfg.repoId, cfg.repo).first<CompletedJob>();
  if (!job) return;
  const claim = await env.DB.prepare("UPDATE automation_jobs SET bridge_report='sending' WHERE id=? AND bridge_report='pending'").bind(job.id).run();
  if (!claim.meta.changes) return;
  const finish = (state: "sent" | "failed" | "unknown", error: string | null, id: string | null = null) => env.DB.prepare(
    "UPDATE automation_jobs SET bridge_report=?,bridge_report_error=?,bridge_comment_id=? WHERE id=? AND bridge_report='sending'"
  ).bind(state, error, id, job.id).run();
  const repoPath = "/repos/" + cfg.repo.split("/").map(encodeURIComponent).join("/");
  let posting = false;
  try {
    // Before disclosing a result, verify the repository is still the same private repository.
    const repo = await github(cfg, repoPath);
    if (repo.status !== 200 || repo.data.private !== true || positiveId(repo.data.id) !== cfg.repoId || clean(repo.data.full_name).toLowerCase() !== cfg.repo) {
      await finish("failed", "github_repository_verification_failed"); return;
    }
    posting = true;
    const sent = await github(cfg, `${repoPath}/issues/${job.bridge_pr}/comments`, { body: comment(job) });
    const id = positiveId(sent.data.id);
    if (sent.status === 201 && id) await finish("sent", null, id);
    else await finish("unknown", "github_comment_outcome_unconfirmed");
  } catch {
    await finish(posting ? "unknown" : "failed", posting ? "github_comment_outcome_unconfirmed" : "github_repository_verification_failed");
  }
}
