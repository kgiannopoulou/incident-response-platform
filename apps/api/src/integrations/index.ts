import type { IntegrationProvider } from "@irp/shared";
import { grafanaAdapter, prometheusAdapter } from "./alertmanager";
import { githubAdapter } from "./github";
import { sentryAdapter } from "./sentry";
import type { Adapter } from "./types";

// Provider name (the URL segment) → adapter. Adding a provider means one
// adapter file, one entry here and one value in INTEGRATION_PROVIDERS.
export const ADAPTERS: Record<IntegrationProvider, Adapter> = {
  prometheus: prometheusAdapter as Adapter,
  grafana: grafanaAdapter as Adapter,
  sentry: sentryAdapter as Adapter,
  github: githubAdapter as Adapter,
};
