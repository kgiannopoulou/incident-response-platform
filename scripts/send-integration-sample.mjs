#!/usr/bin/env node
// Sends one of the sample provider payloads in scripts/integration-samples/
// to a Fireline integration, signed exactly as the provider would sign it.
//
//   npm run integration:send -- <sample> --url <webhook URL> --secret <secret> [--repeat N] [--delivery <id>]
//
//   npm run integration:send -- github-workflow-failure \
//     --url http://localhost:4000/api/v1/integrations/github/int_01JF... --secret fl_int_...
//
// --delivery fixes the provider delivery id (X-GitHub-Delivery / Sentry
// Request-ID), so sending twice shows a redelivery being replayed.
// Samples: run without arguments to list them.

import { createHmac, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const SAMPLES = new URL("./integration-samples/", import.meta.url);
const samples = readdirSync(fileURLToPath(SAMPLES))
  .filter((f) => f.endsWith(".json"))
  .map((f) => f.replace(/\.json$/, ""));

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? undefined : args[i + 1];
};
const sample = args.find((a, i) => !a.startsWith("--") && !args[i - 1]?.startsWith("--"));
const url = flag("url");
const secret = flag("secret");
const repeat = Number(flag("repeat") ?? 1);

if (!sample || !url || !secret || !samples.includes(sample)) {
  console.error("usage: npm run integration:send -- <sample> --url <webhook URL> --secret <secret> [--repeat N] [--delivery <id>]");
  console.error(`samples: ${samples.join(", ")}`);
  process.exit(1);
}

const provider = new URL(url).pathname.match(/\/integrations\/(prometheus|grafana|sentry|github)\//)?.[1];
if (!provider) {
  console.error("The URL should look like http://<api>/api/v1/integrations/<provider>/<integration id>");
  process.exit(1);
}
const body = readFileSync(new URL(`${sample}.json`, SAMPLES), "utf8");
const hmac = (data) => createHmac("sha256", secret).update(data).digest("hex");

function headersFor(deliveryId) {
  const now = Math.floor(Date.now() / 1000);
  switch (provider) {
    case "prometheus":
      return { Authorization: `Bearer ${secret}` };
    case "grafana":
      return { "X-Grafana-Alerting-Timestamp": String(now), "X-Grafana-Alerting-Signature": hmac(`${now}:${body}`) };
    case "sentry": {
      const resource = sample.includes("metric") ? "metric_alert" : sample.includes("event") ? "event_alert" : "issue";
      return { "Sentry-Hook-Resource": resource, "Sentry-Hook-Timestamp": String(now), "Sentry-Hook-Signature": hmac(body), "Request-ID": deliveryId };
    }
    case "github":
      return { "X-GitHub-Event": sample.includes("ping") ? "ping" : "workflow_run", "X-GitHub-Delivery": deliveryId, "X-Hub-Signature-256": `sha256=${hmac(body)}` };
  }
}

for (let i = 0; i < repeat; i++) {
  const deliveryId = flag("delivery") ?? randomUUID();
  const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...headersFor(deliveryId) }, body });
  const text = await res.text();
  console.log(`HTTP ${res.status}`);
  try {
    console.log(JSON.stringify(JSON.parse(text), null, 2));
  } catch {
    console.log(text);
  }
}
