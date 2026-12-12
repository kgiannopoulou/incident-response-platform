"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense, useState } from "react";
import { CHAT_PROVIDER_LABEL, type ChatProvider } from "@irp/shared";
import { Button, Card, ErrorState, Loading } from "@/components/ui";
import { post } from "@/lib/api";
import { useUser } from "@/lib/auth";

// Opened from the private message Fireline sends a chat user it doesn't
// know yet. Confirming links that Slack / Discord account to the signed-in
// Fireline user, so their button clicks act as them (with their role).
// The token only says which chat account it is; the API checks it is
// genuine, fresh and from a workspace of this user's organization.

function describe(token: string): { provider: ChatProvider; name: string } | null {
  try {
    const binary = atob(token.split(".")[0].replace(/-/g, "+").replace(/_/g, "/"));
    const body = JSON.parse(new TextDecoder().decode(Uint8Array.from(binary, (c) => c.charCodeAt(0))));
    return { provider: body.p, name: body.n || "your account" };
  } catch {
    return null;
  }
}

export default function ChatLinkPage() {
  return (
    <Suspense fallback={<Loading />}>
      <LinkAccount />
    </Suspense>
  );
}

function LinkAccount() {
  const user = useUser();
  const token = useSearchParams().get("token");
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);

  const info = token ? describe(token) : null;
  const label = info ? (CHAT_PROVIDER_LABEL[info.provider] ?? "chat") : "chat";

  async function confirm() {
    setBusy(true);
    setError(null);
    try {
      await post("/chat-integrations/links", { token });
      setDone(true);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mx-auto max-w-lg space-y-4">
      <h1 className="text-2xl font-semibold">Link your {label} account</h1>
      <Card>
        {!token || !info ? (
          <ErrorState message="This link is incomplete. Click the button in chat again to get a new one." />
        ) : done ? (
          <div className="space-y-3 text-sm">
            <p className="text-emerald-300">
              Linked. {label} user <strong>{info.name}</strong> now acts as {user?.name} in Fireline.
            </p>
            <p className="text-zinc-400">Go back to {label} and click the button again.</p>
            <Link href="/chat-integrations" className="text-zinc-300 hover:text-white">
              Manage linked accounts →
            </Link>
          </div>
        ) : (
          <div className="space-y-3 text-sm">
            <p className="text-zinc-300">
              Buttons clicked by {label} user <strong>{info.name}</strong> will act as <strong>{user?.name}</strong> ({user?.email}), with your
              permissions, and show in the audit log under your name.
            </p>
            <p className="text-xs text-zinc-500">Only confirm if you clicked a Fireline button in {label} just now.</p>
            {error && <ErrorState message={error} />}
            <Button onClick={confirm} disabled={busy}>
              {busy ? "Linking…" : `Link ${label} account`}
            </Button>
          </div>
        )}
      </Card>
    </div>
  );
}
