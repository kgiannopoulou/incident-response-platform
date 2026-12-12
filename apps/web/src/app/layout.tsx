import type { Metadata } from "next";
import type { ReactNode } from "react";
import "./globals.css";

export const metadata: Metadata = {
  title: "Fireline · Incident Response",
  description: "Alert ingestion, incident lifecycle, escalations and postmortems.",
};

// The document only. The signed-in console ((console)/layout.tsx) and the
// public status pages (status/) each bring their own shell, so a status page
// visitor never loads the console's session check or navigation.
export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
