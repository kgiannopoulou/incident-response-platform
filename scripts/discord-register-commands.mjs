#!/usr/bin/env node
// Registers Fireline's Discord slash command (once per application; Discord
// keeps it). Run after creating the Discord application:
//
//   npm run discord:commands
//
// Uses DISCORD_APPLICATION_ID and DISCORD_BOT_TOKEN from .env (or the
// environment). Global commands can take a few minutes to show up in clients.
//
//   /incident ack number:142      acknowledge INC-142
//   /incident assign number:142   take command (or join as responder)
//   /incident details number:142  status, responders, latest timeline (only you see it)
//   /incident open number:142     link to the incident in Fireline
import { readFileSync } from "node:fs";

function loadDotEnv() {
  try {
    for (const line of readFileSync(new URL("../.env", import.meta.url), "utf8").split(/\r?\n/)) {
      const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
      if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
    }
  } catch {
    // no .env: use the environment
  }
}
loadDotEnv();

const appId = process.env.DISCORD_APPLICATION_ID;
const token = process.env.DISCORD_BOT_TOKEN;
if (!appId || !token) {
  console.error("Set DISCORD_APPLICATION_ID and DISCORD_BOT_TOKEN first (see docs/chat-integrations.md).");
  process.exit(1);
}
const api = (process.env.DISCORD_API_URL || "https://discord.com/api/v10").replace(/\/$/, "");

const number = { type: 4, name: "number", description: "Incident number (142 for INC-142)", required: true, min_value: 1 };
const sub = (name, description) => ({ type: 1, name, description, options: [number] });
const commands = [
  {
    name: "incident",
    description: "Work a Fireline incident",
    type: 1,
    contexts: [0], // servers only: a server is what maps to a Fireline organization
    options: [
      sub("ack", "Acknowledge the incident (stops escalation)"),
      sub("assign", "Take the incident (commander if nobody leads yet)"),
      sub("details", "Status, responders and latest timeline (only you see it)"),
      sub("open", "Link to the incident in Fireline"),
    ],
  },
];

const res = await fetch(`${api}/applications/${appId}/commands`, {
  method: "PUT", // bulk overwrite: re-running is safe
  headers: { Authorization: `Bot ${token}`, "Content-Type": "application/json" },
  body: JSON.stringify(commands),
});
if (!res.ok) {
  console.error(`Discord answered ${res.status}: ${await res.text()}`);
  process.exit(1);
}
console.log(`Registered ${(await res.json()).map((c) => `/${c.name}`).join(", ")} for application ${appId}.`);
