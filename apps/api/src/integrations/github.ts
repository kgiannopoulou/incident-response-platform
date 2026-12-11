import { z } from "zod";
import { clip, DEDUP_KEY_MAX, DESCRIPTION_MAX, TITLE_MAX } from "@irp/shared";
import { hmacHex, PayloadShapeError, verifyHexHmac, type Adapter, type AdapterSettings, type InboundRequest, type Normalized } from "./types";

// GitHub Actions, through a repository or organization webhook subscribed to
// "Workflow runs" (content type application/json, secret = the integration's):
//
//   X-GitHub-Event: workflow_run | ping
//   X-GitHub-Delivery: <GUID>              (same GUID on "Redeliver")
//   X-Hub-Signature-256: sha256=<hex HMAC-SHA256(secret, raw body)>
//
//   workflow_run completed, conclusion failure / timed_out / startup_failure → trigger
//   workflow_run completed, conclusion success                              → resolve
//   anything else (requested, in_progress, cancelled, skipped)             → nothing
//
// The key "github:<repo>:<workflow id>:<branch>" makes repeated failures of
// one workflow on one branch a single incident, and the next green run on
// that branch resolve it. By default only the repository's default branch
// pages — a red feature branch is the author's business, not on-call's.

const FAILED = new Set(["failure", "timed_out", "startup_failure"]);

const workflowRun = z.looseObject({
  id: z.number(),
  name: z.string().nullable().optional(),
  display_title: z.string().optional(),
  head_branch: z.string().nullable(),
  head_sha: z.string(),
  run_number: z.number(),
  run_attempt: z.number().optional(),
  event: z.string().optional(),
  status: z.string().nullable().optional(),
  conclusion: z.string().nullable(),
  workflow_id: z.number(),
  html_url: z.string(),
  actor: z.looseObject({ login: z.string() }).nullable().optional(),
  updated_at: z.string().optional(),
});

const repository = z.looseObject({
  full_name: z.string(),
  name: z.string(),
  default_branch: z.string().optional(),
  html_url: z.string().optional(),
});

// Any JSON object passes the envelope check (GitHub sends many event types to
// one webhook); a workflow_run event must then match workflowRunEvent.
export const githubPayload = z.looseObject({ action: z.string().optional() });
const workflowRunEvent = z.looseObject({
  action: z.string(),
  workflow_run: workflowRun,
  workflow: z.looseObject({ name: z.string() }).optional(),
  repository,
});
type GithubPayload = z.infer<typeof githubPayload>;

function normalize(payload: GithubPayload, req: InboundRequest, settings: AdapterSettings): Normalized {
  const kind = req.header("x-github-event") ?? "unknown";
  if (kind === "ping") return { event: "ping", alerts: [], ignored: "Ping: the webhook is connected" };
  const action = payload.action;
  const event = action ? `${kind}.${action}` : kind;
  const ignore = (why: string): Normalized => ({ event, alerts: [], ignored: why });
  if (kind !== "workflow_run") return ignore(`GitHub event "${kind}" is not handled; subscribe the webhook to "Workflow runs" only`);
  const parsed = workflowRunEvent.safeParse(payload);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new PayloadShapeError(`workflow_run event: ${issue.path.join(".") || "body"}: ${issue.message}`);
  }
  const { workflow_run: run, repository: repo, workflow } = parsed.data;
  const workflowName = run.name ?? workflow?.name ?? `workflow ${run.workflow_id}`;
  if (action !== "completed") return ignore(`Run ${action}; only completed runs matter`);

  const branch = run.head_branch ?? "(detached)";
  const branches = settings.config.branches?.length ? settings.config.branches : [repo.default_branch ?? "main"];
  if (!branches.includes(branch)) return ignore(`Branch "${branch}" is not watched (${branches.join(", ")})`);
  const workflows = settings.config.workflows ?? [];
  if (workflows.length && !workflows.includes(workflowName)) return ignore(`Workflow "${workflowName}" is not watched`);

  const failed = run.conclusion !== null && FAILED.has(run.conclusion);
  if (!failed && run.conclusion !== "success") return ignore(`Run concluded ${run.conclusion ?? "without a conclusion"}`);

  return {
    event,
    alerts: [
      {
        action: failed ? "trigger" : "resolve",
        service: repo.name,
        title: clip(`CI failed: ${workflowName} on ${repo.full_name}@${branch}`, TITLE_MAX),
        description: clip(
          `Run #${run.run_number}${run.run_attempt && run.run_attempt > 1 ? ` (attempt ${run.run_attempt})` : ""}` +
            `${run.display_title ? ` "${run.display_title}"` : ""} concluded ${run.conclusion}` +
            ` — commit ${run.head_sha.slice(0, 7)}${run.actor ? ` by ${run.actor.login}` : ""}.\n${run.html_url}`,
          DESCRIPTION_MAX
        ),
        severity: settings.defaultSeverity,
        source: "github-actions",
        deduplicationKey: clip(`github:${repo.full_name}:${run.workflow_id}:${branch}`, DEDUP_KEY_MAX),
        metadata: {
          repository: repo.full_name,
          workflow: workflowName,
          workflowId: run.workflow_id,
          runId: run.id,
          runNumber: run.run_number,
          runAttempt: run.run_attempt,
          branch,
          commit: run.head_sha,
          conclusion: run.conclusion,
          triggeredBy: run.event,
          actor: run.actor?.login,
          url: run.html_url,
        },
      },
    ],
  };
}


export const githubAdapter: Adapter<GithubPayload> = {
  provider: "github",
  verify(req, secret) {
    const header = req.header("x-hub-signature-256");
    if (!header) return { ok: false, reason: "Missing X-Hub-Signature-256 header (set a secret on the GitHub webhook)" };
    const signature = header.startsWith("sha256=") ? header.slice(7) : undefined;
    return verifyHexHmac(secret, req.rawBody, signature) ? { ok: true } : { ok: false, reason: "Invalid signature" };
  },
  deliveryId: (req) => req.header("x-github-delivery"),
  schema: githubPayload,
  normalize,
  sample: () => ({
    headers: { "X-GitHub-Event": "workflow_run", "X-GitHub-Delivery": crypto.randomUUID() },
    body: {
      action: "completed",
      workflow_run: {
        id: 9876543210,
        name: "Deploy",
        display_title: "Bump payment gateway client to 4.2",
        head_branch: "main",
        head_sha: "3f9a1c27e5d84b0c9a6f12e7d0b4c8a9e1f23456",
        run_number: 412,
        run_attempt: 1,
        event: "push",
        status: "completed",
        conclusion: "failure",
        workflow_id: 161335,
        html_url: "https://github.com/acme/checkout-api/actions/runs/9876543210",
        actor: { login: "riley" },
        updated_at: new Date().toISOString(),
      },
      workflow: { id: 161335, name: "Deploy", path: ".github/workflows/deploy.yml" },
      repository: { full_name: "acme/checkout-api", name: "checkout-api", default_branch: "main", html_url: "https://github.com/acme/checkout-api" },
      sender: { login: "riley" },
    },
  }),
  sign: (body, secret) => ({ "X-Hub-Signature-256": `sha256=${hmacHex(secret, body)}` }),
};
