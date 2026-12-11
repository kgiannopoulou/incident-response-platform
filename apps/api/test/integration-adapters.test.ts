import { describe, expect, it } from "vitest";
import { mapSeverity, type IntegrationProvider } from "@irp/shared";
import { ADAPTERS } from "../src/integrations";
import { alertmanagerPayload } from "../src/integrations/alertmanager";
import { bearerMatches, hmacHex, PayloadShapeError, verifyHexHmac, type AdapterSettings, type InboundRequest } from "../src/integrations/types";

// The adapters are pure (no database): verification and normalization of
// each provider's format into the common alert format.

const settings = (over: Partial<AdapterSettings> = {}): AdapterSettings => ({
  publicId: "int_01JA5Q3M7W8X9Y0Z1A2B3C4D5E",
  defaultSeverity: "high",
  config: {},
  ...over,
});

const inbound = (body: unknown, headers: Record<string, string> = {}): InboundRequest => {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return { rawBody: Buffer.from(typeof body === "string" ? body : JSON.stringify(body)), header: (n) => lower[n.toLowerCase()] };
};

function run(provider: IntegrationProvider, body: unknown, headers: Record<string, string> = {}, s = settings()) {
  const adapter = ADAPTERS[provider];
  const req = inbound(body, headers);
  return adapter.normalize(adapter.schema.parse(JSON.parse(req.rawBody.toString())), req, s);
}

describe("mapSeverity", () => {
  it("maps the vocabulary monitoring tools use onto Fireline's four levels", () => {
    expect(["critical", "FATAL", "page", "P1", "sev1"].map((v) => mapSeverity(v, "info"))).toEqual(Array(5).fill("critical"));
    expect(["error", "high", "major", "p2"].map((v) => mapSeverity(v, "info"))).toEqual(Array(4).fill("high"));
    expect(["warning", "warn", " Minor "].map((v) => mapSeverity(v, "info"))).toEqual(Array(3).fill("warning"));
    expect(["info", "debug", "low"].map((v) => mapSeverity(v, "critical"))).toEqual(Array(3).fill("info"));
  });

  it("falls back to the integration's default for anything else", () => {
    expect(mapSeverity("bananas", "warning")).toBe("warning");
    expect(mapSeverity(undefined, "high")).toBe("high");
    expect(mapSeverity(3, "info")).toBe("info");
  });
});

describe("verification helpers", () => {
  it("compares bearer secrets exactly", () => {
    expect(bearerMatches("Bearer s3cret-s3cret-s3cret", "s3cret-s3cret-s3cret")).toBe(true);
    expect(bearerMatches("bearer   s3cret-s3cret-s3cret ", "s3cret-s3cret-s3cret")).toBe(true);
    expect(bearerMatches("Bearer s3cret-s3cret-s3cre", "s3cret-s3cret-s3cret")).toBe(false);
    expect(bearerMatches("Basic czNjcmV0", "s3cret-s3cret-s3cret")).toBe(false);
    expect(bearerMatches(undefined, "s3cret-s3cret-s3cret")).toBe(false);
  });

  it("accepts only well-formed matching hex HMACs", () => {
    const sig = hmacHex("key", "body");
    expect(verifyHexHmac("key", "body", sig)).toBe(true);
    expect(verifyHexHmac("key", "body", sig.toUpperCase())).toBe(true);
    expect(verifyHexHmac("key", "body!", sig)).toBe(false);
    expect(verifyHexHmac("key", "body", sig.slice(0, 63))).toBe(false);
    expect(verifyHexHmac("key", "body", "z".repeat(64))).toBe(false);
    expect(verifyHexHmac("key", "body", undefined)).toBe(false);
  });

  it("round-trips every adapter's sign() through its verify()", () => {
    for (const adapter of Object.values(ADAPTERS)) {
      const body = JSON.stringify(adapter.sample(settings()).body);
      const secret = "fl_int_0123456789abcdef0123456789abcdef";
      expect(adapter.verify(inbound(body, adapter.sign(body, secret)), secret), adapter.provider).toEqual({ ok: true });
      expect(adapter.verify(inbound(body, adapter.sign(body, "another-secret-entirely")), secret).ok, adapter.provider).toBe(false);
      expect(adapter.verify(inbound(body), secret).ok, adapter.provider).toBe(false);
    }
  });
});

describe("Alertmanager / Grafana", () => {
  const am = (alerts: Record<string, unknown>[], extra: Record<string, unknown> = {}) => ({
    version: "4",
    status: "firing",
    receiver: "fireline",
    alerts,
    ...extra,
  });

  it("builds title, description and severity from labels and annotations", () => {
    const { alerts, event } = run(
      "prometheus",
      am([
        {
          status: "firing",
          labels: { alertname: "DiskFull", severity: "warning" },
          annotations: { summary: "Disk above 90%", description: "/var is at 93%" },
          fingerprint: "abc",
        },
      ])
    );
    expect(event).toBe("alertmanager.firing");
    expect(alerts[0]).toMatchObject({
      action: "trigger",
      title: "DiskFull: Disk above 90%",
      description: "/var is at 93%",
      severity: "warning",
      source: "prometheus",
      deduplicationKey: "prometheus:abc",
    });
  });

  it("uses an explicit dedup_key label to group label sets, and hashes labels when there's no fingerprint", () => {
    const grouped = run("prometheus", am([{ status: "firing", labels: { alertname: "PodCrash", pod: "a", dedup_key: "crashloop:checkout" } }]));
    expect(grouped.alerts[0].deduplicationKey).toBe("crashloop:checkout");

    const a = run("prometheus", am([{ status: "firing", labels: { alertname: "X", b: "2", a: "1" } }])).alerts[0];
    const b = run("prometheus", am([{ status: "resolved", labels: { a: "1", alertname: "X", b: "2" } }])).alerts[0];
    expect(a.deduplicationKey).toMatch(/^prometheus:[0-9a-f]{16}$/);
    expect(b.deduplicationKey).toBe(a.deduplicationKey); // label order doesn't matter
    expect(b.action).toBe("resolve");
  });

  it("uses the default severity when the labels carry none and clips long text", () => {
    const { alerts } = run(
      "grafana",
      am([{ status: "firing", labels: { alertname: "A".repeat(600) }, annotations: { description: "d".repeat(6000) } }]),
      {},
      settings({ defaultSeverity: "info" })
    );
    expect(alerts[0].severity).toBe("info");
    expect(alerts[0].title).toHaveLength(500);
    expect(alerts[0].description).toHaveLength(5000);
    expect(alerts[0].source).toBe("grafana");
  });

  it("rejects payloads that aren't Alertmanager notifications", () => {
    expect(alertmanagerPayload.safeParse({ status: "firing", alerts: [] }).success).toBe(false); // empty group
    expect(alertmanagerPayload.safeParse({ status: "firing", alerts: [{ status: "pending", labels: {} }] }).success).toBe(false);
    expect(alertmanagerPayload.safeParse({ status: "firing", alerts: [{ status: "firing", labels: { n: 1 } }] }).success).toBe(false);
  });

  it("checks Grafana's signature over timestamp:body, or the body alone without a timestamp header", () => {
    const body = JSON.stringify(am([{ status: "firing", labels: { alertname: "X" } }]));
    const secret = "grafana-secret-0123456789";
    const now = 1_765_000_000;
    const adapter = ADAPTERS.grafana;
    expect(adapter.verify(inbound(body, adapter.sign(body, secret, now)), secret, now + 299)).toEqual({ ok: true });
    expect(adapter.verify(inbound(body, adapter.sign(body, secret, now)), secret, now + 301).ok).toBe(false);
    expect(adapter.verify(inbound(body, { "X-Grafana-Alerting-Signature": hmacHex(secret, body) }), secret)).toEqual({ ok: true });
    expect(adapter.verify(inbound(body, { "X-Grafana-Alerting-Signature": hmacHex(secret, body), "X-Grafana-Alerting-Timestamp": "soon" }), secret).ok).toBe(false);
  });
});

describe("Sentry", () => {
  const issue = { id: 42, title: "TypeError: x is undefined", level: "warning", project: { slug: "web" }, culprit: "app.render" };

  it("maps issue actions to trigger / resolve / nothing", () => {
    const h = { "Sentry-Hook-Resource": "issue" };
    expect(run("sentry", { action: "created", data: { issue } }, h).alerts[0]).toMatchObject({
      action: "trigger",
      service: "web",
      severity: "warning",
      deduplicationKey: "sentry:issue:42",
      description: "In app.render",
    });
    expect(run("sentry", { action: "unresolved", data: { issue } }, h).alerts[0].description).toMatch(/Regression/);
    expect(run("sentry", { action: "resolved", data: { issue } }, h).alerts[0].action).toBe("resolve");
    for (const action of ["assigned", "archived", "ignored"]) {
      expect(run("sentry", { action, data: { issue } }, h)).toMatchObject({ alerts: [], ignored: expect.any(String) });
    }
  });

  it("maps metric alert levels and resolves by rule", () => {
    const h = { "Sentry-Hook-Resource": "metric_alert" };
    const data = { metric_alert: { id: 9, alert_rule: { id: 7, name: "Latency" } }, description_title: "Warning: Latency" };
    expect(run("sentry", { action: "warning", data }, h).alerts[0]).toMatchObject({ severity: "warning", deduplicationKey: "sentry:metric:7" });
    expect(run("sentry", { action: "resolved", data }, h).alerts[0].action).toBe("resolve");
  });

  it("refuses a resource whose data is missing", () => {
    expect(() => run("sentry", { action: "created", data: {} }, { "Sentry-Hook-Resource": "issue" })).toThrow(PayloadShapeError);
    expect(() => run("sentry", { action: "triggered", data: {} }, { "Sentry-Hook-Resource": "event_alert" })).toThrow(PayloadShapeError);
  });

  it("ignores resources it doesn't handle", () => {
    expect(run("sentry", { action: "created", data: {} }, { "Sentry-Hook-Resource": "comment" }).ignored).toMatch(/not handled/);
  });
});

describe("GitHub Actions", () => {
  const payload = (run: Record<string, unknown> = {}, repo: Record<string, unknown> = {}) => ({
    action: "completed",
    workflow_run: {
      id: 1,
      name: "CI",
      head_branch: "main",
      head_sha: "abcdef1234567",
      run_number: 7,
      conclusion: "failure",
      workflow_id: 99,
      html_url: "https://github.com/o/r/actions/runs/1",
      ...run,
    },
    repository: { full_name: "o/r", name: "r", default_branch: "main", ...repo },
  });
  const h = { "X-GitHub-Event": "workflow_run" };

  it("pages on failure, timeout and startup failure; resolves on success; ignores the rest", () => {
    for (const conclusion of ["failure", "timed_out", "startup_failure"]) {
      expect(run("github", payload({ conclusion }), h).alerts[0].action).toBe("trigger");
    }
    expect(run("github", payload({ conclusion: "success" }), h).alerts[0].action).toBe("resolve");
    for (const conclusion of ["cancelled", "skipped", "neutral", null]) {
      expect(run("github", payload({ conclusion }), h).alerts).toEqual([]);
    }
  });

  it("watches the default branch unless branches are configured, and can filter workflows", () => {
    expect(run("github", payload({ head_branch: "develop" }), h).alerts).toEqual([]);
    expect(run("github", payload({ head_branch: "develop" }, { default_branch: "develop" }), h).alerts).toHaveLength(1);
    expect(run("github", payload({ head_branch: "release" }), h, settings({ config: { branches: ["release"] } })).alerts).toHaveLength(1);
    expect(run("github", payload(), h, settings({ config: { workflows: ["Deploy"] } })).ignored).toMatch(/not watched/);
    expect(run("github", payload({ name: "Deploy" }), h, settings({ config: { workflows: ["Deploy"] } })).alerts).toHaveLength(1);
  });

  it("uses the integration's default severity and a per-workflow-and-branch key", () => {
    const [alert] = run("github", payload({ run_attempt: 2 }), h, settings({ defaultSeverity: "critical" })).alerts;
    expect(alert).toMatchObject({ severity: "critical", deduplicationKey: "github:o/r:99:main", service: "r" });
    expect(alert.description).toMatch(/Run #7 \(attempt 2\) concluded failure — commit abcdef1/);
  });

  it("explains which field is missing from a malformed workflow_run", () => {
    expect(() => run("github", { action: "completed", workflow_run: { id: 1 } }, h)).toThrow(/workflow_run event: /);
  });
});
