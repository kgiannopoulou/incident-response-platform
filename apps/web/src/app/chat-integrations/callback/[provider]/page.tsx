"use client";

import Link from "next/link";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useRef, useState } from "react";
import { CHAT_PROVIDER_LABEL, type ChatProvider } from "@irp/shared";
import { Card, ErrorState, Loading } from "@/components/ui";
import { post } from "@/lib/api";

// Where Slack / Discord send the admin back after they approve the install
// (?code=…&state=…). This page hands the code to the API with the admin's
// session; the API checks the state, exchanges the code and stores the
// encrypted credentials.
export default function ChatInstallCallbackPage() {
  return (
    <Suspense fallback={<Loading />}>
      <Callback />
    </Suspense>
  );
}

function Callback() {
  const { provider } = useParams<{ provider: ChatProvider }>();
  const params = useSearchParams();
  const router = useRouter();
  const code = params.get("code");
  const state = params.get("state");
  const denied = params.get("error");
  const [requestError, setRequestError] = useState<string | null>(null);
  const sent = useRef(false); // React strict mode runs effects twice; the code is single use

  const error = denied
    ? `${CHAT_PROVIDER_LABEL[provider] ?? provider} install was cancelled (${denied}).`
    : !code || !state
      ? "This page expects the code and state the provider sends back. Start again from Chat Integrations."
      : requestError;

  useEffect(() => {
    if (sent.current || denied || !code || !state) return;
    sent.current = true;
    post(`/chat-integrations/${provider}/callback`, { code, state }).then(
      () => router.replace("/chat-integrations"),
      (err) => setRequestError((err as Error).message)
    );
  }, [provider, router, code, state, denied]);

  return (
    <div className="mx-auto max-w-lg space-y-4">
      <h1 className="text-2xl font-semibold">Connecting {CHAT_PROVIDER_LABEL[provider] ?? provider}…</h1>
      {error ? (
        <Card>
          <ErrorState message={error} />
          <Link href="/chat-integrations" className="mt-3 inline-block text-sm text-zinc-300 hover:text-white">
            ← Back to Chat Integrations
          </Link>
        </Card>
      ) : (
        <Loading label="Finishing the install…" />
      )}
    </div>
  );
}
