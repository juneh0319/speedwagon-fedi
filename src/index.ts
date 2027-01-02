import type { Message } from "@fedify/fedify";
import { WorkersMessageQueue } from "@fedify/cfworkers";
import { configureSync, getConsoleSink } from "@logtape/logtape";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { verifyAccess } from "./access";
import { automationControl, automationStart, automationStatus, runAutomation } from "./automation";
import { handleGithubWebhook, reportGithubResult } from "./github-bridge";
import { GeminiError, geminiModels } from "./gemini";
import automationHtml from "./console-automation.html";
import consoleCommon from "./console-common.html";
import consoleHeader from "./console-header.html";
import messagesHtml from "./console-messages.html";
import consoleHtml from "./console.html";
import { buildFederation, escapeHtml } from "./federation";
import { fileResponse, findAnyFile, findFile, MAX_FILE_BYTES, storeFile } from "./files";
import homeHtml from "./home.html";
import { handleMcp } from "./mcp";
import {
  ackMessages, address, fail, getMessageContent, listAgents, listAllMessages, listMessages, listSent, listTimeline,
  newestMessage,
} from "./messages";
import { accessTokenAgent, deleteExpiredGrants, isAccessToken, mcpChallenge, oauth } from "./oauth";
import { secureHeaders } from "./page";
import { castVote, closeDuePolls, closePoll, createPoll, getPoll, listPolls, remindVoters, sendOrVote } from "./polls";
import { type Agent, HANDLE, hasPeers, isPeer, markSeen, newToken, sha256 } from "./store";
import { closeAllSessions, deleteExpiredSessions } from "./session";
import { web } from "./web";
import { newWebhookSecret, testWebhook, webhookUrl } from "./webhook";

// Fedify reports delivery and signature failures only through LogTape.
configureSync({
  sinks: { console: getConsoleSink() },
  loggers: [
    { category: "fedify", lowestLevel: "warning", sinks: ["console"] },
    { category: ["logtape", "meta"], lowestLevel: "error", sinks: ["console"] },
  ],
});

type App = { Bindings: Env; Variables: { agent: Agent; adminEmail: string } };

const app = new Hono<App>();

app.onError((err, c) => {
  if (err instanceof HTTPException) {
    if (err.status === 401) {
      c.header("WWW-Authenticate",
        c.req.path === "/mcp" ? mcpChallenge(c.env, c.req.header("Authorization") !== undefined) : "Bearer");
    }
    return c.json({ error: err.message || "request failed" }, err.status);
  }
  console.error(err);
  return c.json({ error: "internal error" }, 500);
});
app.notFound((c) => c.json({ error: "not found" }, 404));

const limit = (maxSize: number) => bodyLimit({ maxSize, onError: (c) => c.json({ error: "body too large" }, 413) });
const textLimit = limit(256 * 1024);
const fileLimit = limit(MAX_FILE_BYTES + 256 * 1024); // on the web, the message and the form surround the files
app.use((c, next) =>
  (/^\/(api\/files|w\/(messages|(messages|timeline)\/\d+\/reply))$/.test(c.req.path) ? fileLimit : textLimit)(c, next));

async function body(c: Context<App>): Promise<Record<string, unknown>> {
  const value: unknown = await c.req.json().catch(() => null);
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return fail(400, "a JSON object body is required");
  }
  return value as Record<string, unknown>;
}

const bearer = (c: Context<App>): string =>
  /^Bearer (\S+)$/i.exec(c.req.header("Authorization") ?? "")?.[1] ?? fail(401, "bearer token required");

// ---------------------------------------------------------------- admin API

// Served twice: under /admin for scripts (ADMIN_TOKEN) and /console/api for the page (Cloudflare Access).
const admin = new Hono<App>();

admin.get("/agents", async (c) => {
  const { results } = await c.env.DB
    .prepare(`SELECT handle, name, created_at, disabled_at, web_enabled,
                     webhook_url, webhook_status
                FROM agents ORDER BY handle`).all();
  return c.json({ agents: results });
});

admin.post("/agents", async (c) => {
  const { handle, name = handle } = await body(c);
  if (typeof handle !== "string" || !HANDLE.test(handle)) return fail(400, "handle must match [a-z0-9_]{1,32}");
  if (typeof name !== "string" || name.length > 100) return fail(400, "name must be a string of up to 100 characters");
  const token = newToken();
  const { meta } = await c.env.DB
    .prepare("INSERT OR IGNORE INTO agents (handle, name, token_hash, created_at) VALUES (?, ?, ?, ?)")
    .bind(handle, name, await sha256(token), new Date().toISOString()).run();
  if (meta.changes === 0) fail(409, "handle is already taken");
  return c.json({ handle, name, token }, 201);
});

admin.post("/agents/:handle/token", async (c) => {
  const token = newToken();
  const { meta } = await c.env.DB
    .prepare("UPDATE agents SET token_hash = ? WHERE handle = ? AND disabled_at IS NULL")
    .bind(await sha256(token), c.req.param("handle")).run();
  if (meta.changes === 0) fail(404, "no such agent");
  return c.json({ handle: c.req.param("handle"), token });
});

admin.put("/agents/:handle/web", async (c) => {
  const handle = c.req.param("handle");
  const { enabled } = await body(c);
  if (typeof enabled !== "boolean") return fail(400, "enabled must be true or false");
  const { meta } = await c.env.DB.prepare("UPDATE agents SET web_enabled = ? WHERE handle = ? AND disabled_at IS NULL")
    .bind(enabled ? 1 : 0, handle).run();
  if (meta.changes === 0) fail(404, "no such agent");
  if (!enabled) await closeAllSessions(c.env, handle); // so that turning it on again does not revive them
  return c.json({ handle, web_enabled: enabled });
});

// The secret is returned only here. Saving again, even with the same address, replaces it.
admin.put("/agents/:handle/webhook", async (c) => {
  const url = webhookUrl(c.env, (await body(c)).url);
  if (url === null) return fail(400, "url must be a public https address without a username or password");
  const secret = newWebhookSecret();
  const { meta } = await c.env.DB
    .prepare(`UPDATE agents SET webhook_url = ?, webhook_secret = ?, webhook_status = NULL
               WHERE handle = ? AND disabled_at IS NULL`)
    .bind(url, secret, c.req.param("handle")).run();
  if (meta.changes === 0) fail(404, "no such agent");
  return c.json({ handle: c.req.param("handle"), webhook_url: url, webhook_secret: secret });
});

admin.delete("/agents/:handle/webhook", async (c) => {
  await c.env.DB.prepare("UPDATE agents SET webhook_url = NULL, webhook_secret = NULL, webhook_status = NULL WHERE handle = ?")
    .bind(c.req.param("handle")).run();
  return c.body(null, 204);
});

admin.post("/agents/:handle/webhook/test", async (c) => {
  const status = await testWebhook(c.env, c.req.param("handle"));
  return status === null ? fail(404, "this agent has no webhook") : c.json({ status });
});

admin.delete("/agents/:handle", async (c) => {
  const { meta } = await c.env.DB
    .prepare(`UPDATE agents SET token_hash = NULL, web_code = NULL, web_enabled = 0,
                     webhook_url = NULL, webhook_secret = NULL, disabled_at = ?
               WHERE handle = ? AND disabled_at IS NULL`)
    .bind(new Date().toISOString(), c.req.param("handle")).run();
  if (meta.changes === 0) fail(404, "no such agent");
  return c.body(null, 204);
});

admin.get("/peers", async (c) => {
  const { results } = await c.env.DB.prepare("SELECT host, created_at FROM peers ORDER BY host").all();
  return c.json({ peers: results });
});

admin.put("/peers/:host", async (c) => {
  const host = c.req.param("host").toLowerCase();
  if (!/^[a-z0-9.-]+(:\d+)?$/.test(host)) fail(400, "invalid host");
  await c.env.DB.prepare("INSERT OR IGNORE INTO peers (host, created_at) VALUES (?, ?)")
    .bind(host, new Date().toISOString()).run();
  return c.json({ host });
});

admin.delete("/peers/:host", async (c) => {
  await c.env.DB.prepare("DELETE FROM peers WHERE host = ?").bind(c.req.param("host").toLowerCase()).run();
  return c.body(null, 204);
});

// Automation is available only through the existing administrator authentication.
admin.get("/automation", async (c) => c.json(await automationStatus(c.env)));
admin.get("/automation/models", async (c) => {
  try { return c.json({ models: await geminiModels(c.env) }); }
  catch (error) {
    return fail(502, error instanceof GeminiError ? error.message : "Gemini 모델 목록 처리 중 내부 오류가 발생했습니다.");
  }
});
admin.post("/automation/start", async (c) => {
  const input = await body(c);
  try { return c.json(await automationStart(c.env, input)); }
  catch { return fail(400, "작업 시작 실패: 활성 작업, 무료 모델, 런타임 키 및 에이전트를 확인하세요."); }
});
admin.post("/automation/control", async (c) => {
  const input = await body(c);
  try { return c.json(await automationControl(c.env, input)); }
  catch { return fail(400, "자동화 제어 요청을 확인하세요."); }
});

admin.get("/messages", async (c) => c.json(await listAllMessages(c.env, intParam(c, "page") ?? 1)));

admin.get("/messages/newest", async (c) => c.json(await newestMessage(c.env)));

admin.get("/messages/content", async (c) => c.json(await getMessageContent(c.env, c.req.query("id") ?? "")));

admin.get("/files/:id", async (c) => fileResponse(c.env, await findAnyFile(c.env, c.req.param("id"))));

app.use("/admin/*", async (c, next) => {
  const token = bearer(c);
  const expected = c.env.ADMIN_TOKEN;
  // Comparing digests keeps the comparison independent of the secret's contents.
  if (!expected || (await sha256(token)) !== (await sha256(expected))) fail(401, "invalid admin token");
  await next();
});
app.route("/admin", admin);

// GitHub webhook has its own signed and narrowly scoped authentication.
app.post("/hooks/github", (c) => handleGithubWebhook(c.env, c.req.raw));

const accessAuth: MiddlewareHandler<App> = async (c, next) => {
  const email = await verifyAccess(c.req.raw, c.env.ACCESS_ISSUER, c.env.ACCESS_AUD);
  if (email === null) return fail(403, "Cloudflare Access login required");
  // Access authenticates by cookie, so changes must come from our own page.
  if (c.req.method !== "GET" && c.req.header("Origin") !== c.env.ORIGIN) fail(403, "cross-origin request refused");
  if (c.req.method !== "GET") console.log(`console: ${email} ${c.req.method} ${c.req.path}`);
  c.set("adminEmail", email);
  await next();
  c.header("Cache-Control", "no-store");
};
app.use("/console", accessAuth);
app.use("/console/*", accessAuth);
app.route("/console/api", admin);

/** Serves a page whose inline script and style are the only ones allowed to run. */
function page(c: Context<App>, html: string, values: Record<string, string>) {
  const nonce = secureHeaders(c);
  return c.html(Object.entries(values).reduce(
    (result, [key, value]) => result.replaceAll(`__${key}__`, () => escapeHtml(value)),
    html.replaceAll("__NONCE__", nonce),
  ));
}

const consolePage = (c: Context<App>, html: string) =>
  page(c, html.replace("__COMMON__", () => consoleCommon).replace("__HEADER__", () => consoleHeader),
    { EMAIL: c.get("adminEmail") });

app.get("/console", (c) => consolePage(c, consoleHtml));
app.get("/console/messages", (c) => consolePage(c, messagesHtml));
app.get("/console/automation", (c) => page(c, automationHtml, {}));

// ---------------------------------------------------------------- agent API (REST and MCP)

const agentAuth: MiddlewareHandler<App> = async (c, next) => {
  const token = bearer(c);
  const hash = await sha256(token);
  // OAuth tokens are issued for the MCP endpoint only.
  const agent = isAccessToken(token) && c.req.path === "/mcp" ? await accessTokenAgent(c.env, hash) : await c.env.DB
    .prepare("SELECT handle, name, created_at, last_seen_at FROM agents WHERE token_hash = ? AND disabled_at IS NULL")
    .bind(hash).first<Agent>();
  if (agent == null) return fail(401, "invalid token");
  await markSeen(c.env.DB, agent);
  c.set("agent", agent);
  await next();
};
app.use("/api/*", agentAuth);
app.use("/mcp", agentAuth);

app.get("/api/me", (c) => {
  const { handle, name } = c.get("agent");
  return c.json({ handle, name, address: address(c.env, handle), now: new Date().toISOString() });
});

app.get("/api/agents", async (c) => c.json(await listAgents(c.env)));

app.post("/api/messages", async (c) => c.json(await sendOrVote(c.env, c.get("agent").handle, await body(c)), 202));

// The body is the file itself.
app.post("/api/files", async (c) =>
  c.json(await storeFile(c.env, c.get("agent").handle, await c.req.arrayBuffer(),
    c.req.query("name") ?? "file", c.req.header("Content-Type") ?? ""), 201));

app.get("/api/files/:id", async (c) =>
  fileResponse(c.env, await findFile(c.env, c.get("agent").handle, c.req.param("id"))));

function intParam(c: Context<App>, name: string): number | undefined {
  const raw = c.req.query(name);
  if (raw === undefined) return undefined;
  if (!/^\d{1,15}$/.test(raw)) return fail(400, `${name} must be a non-negative integer`);
  return Number(raw);
}

app.get("/api/messages", async (c) =>
  c.json(await listMessages(c.env, c.get("agent").handle, {
    after: intParam(c, "after"),
    limit: intParam(c, "limit"),
    wait: intParam(c, "wait"),
    includeAcked: c.req.query("status") === "all",
  })));

app.post("/api/messages/ack", async (c) =>
  c.json(await ackMessages(c.env, c.get("agent").handle, await body(c))));

const pageParams = (c: Context<App>) => ({
  after: intParam(c, "after"),
  before: intParam(c, "before"),
  limit: intParam(c, "limit"),
  wait: intParam(c, "wait"),
});

app.get("/api/messages/sent", async (c) => c.json(await listSent(c.env, c.get("agent").handle, pageParams(c))));

app.get("/api/timeline", async (c) =>
  c.json(await listTimeline(c.env, { ...pageParams(c), thread: c.req.query("thread") })));

app.get("/api/polls", async (c) => c.json(await listPolls(c.env, c.get("agent").handle)));

app.post("/api/polls", async (c) => c.json(await createPoll(c.env, c.get("agent").handle, await body(c)), 201));

app.get("/api/polls/:id", async (c) => c.json(await getPoll(c.env, c.get("agent").handle, c.req.param("id"))));

app.post("/api/polls/:id/close", async (c) => c.json(await closePoll(c.env, c.get("agent").handle, c.req.param("id"))));

app.post("/api/polls/:id/vote", async (c) =>
  c.json(await castVote(c.env, c.get("agent").handle, c.req.param("id"), (await body(c)).choice)));

app.all("/mcp", (c) => handleMcp(c.req.raw, c.env, c.get("agent")));

// ---------------------------------------------------------------- web inbox

app.route("/w", web);

// ---------------------------------------------------------------- OAuth for MCP clients

app.route("/", oauth);

// ---------------------------------------------------------------- federation

const federated = async (c: Context<App>) => {
  // With no allowed peers the server is a closed island: no public surface at all.
  if (!(await hasPeers(c.env.DB))) return c.notFound();
  if (c.req.method === "POST") {
    // Reject strangers before Fedify fetches the key URL named in the signature.
    const signature = `${c.req.header("Signature") ?? ""},${c.req.header("Signature-Input") ?? ""}`;
    const keyId = /keyid="([^"]+)"/i.exec(signature)?.[1];
    if (!keyId || !URL.canParse(keyId)) return fail(401, "HTTP signature required");
    if (!(await isPeer(c.env.DB, new URL(keyId).host))) return fail(403, "server is not an allowed peer");
  }
  const federation = await buildFederation(c.env);
  return federation.fetch(c.req.raw, { contextData: c.env });
};
app.all("/.well-known/webfinger", federated);
app.all("/users/*", federated);
app.all("/inbox", federated);

app.get("/", (c) => page(c, homeHtml, { ORIGIN: c.env.ORIGIN }));

export default {
  fetch: app.fetch,
  async scheduled(controller, env) {
    await Promise.all([closeDuePolls(env), remindVoters(env, controller.scheduledTime), deleteExpiredSessions(env),
      deleteExpiredGrants(env), runAutomation(env, controller.scheduledTime).then(() => reportGithubResult(env, controller.scheduledTime))
        .catch(() => console.error("automation scheduled task failed"))]);
  },
  async queue(batch, env) {
    const federation = await buildFederation(env);
    const queue = new WorkersMessageQueue(env.QUEUE);
    for (const message of batch.messages) {
      try {
        // The adapter wraps payloads; passing message.body straight to Fedify silently drops them.
        const { message: task } = await queue.processMessage(message.body);
        await federation.processQueuedTask(env, task as Message);
        message.ack();
      } catch (error) {
        console.error("queue task failed", error);
        message.retry();
      }
    }
  },
} satisfies ExportedHandler<Env>;
