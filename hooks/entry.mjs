#!/usr/bin/env node
import { defaultResponseForEvent, readStdin } from "../lib/protocol.mjs";
import { handleEvent } from "../lib/handlers.mjs";

async function main() {
  const raw = await readStdin();
  let fallbackEvent = "";

  if (!raw || !raw.trim()) {
    process.stdout.write("{}\n");
    return;
  }

  const eventMatch = /"hookEventName"\s*:\s*"([^"]+)"/.exec(raw);
  if (eventMatch?.[1]) {
    fallbackEvent = eventMatch[1];
  }

  let payload;
  try {
    payload = JSON.parse(raw);
    if (typeof payload?.hookEventName === "string") {
      fallbackEvent = payload.hookEventName;
    }
  } catch {
    process.stdout.write(JSON.stringify(defaultResponseForEvent(fallbackEvent)) + "\n");
    return;
  }

  try {
    const result = handleEvent(payload, process.env);
    process.stdout.write(JSON.stringify(result) + "\n");
  } catch {
    process.stdout.write(JSON.stringify(defaultResponseForEvent(fallbackEvent)) + "\n");
  }
}

main().catch(() => {
  process.stdout.write("{}\n");
});
