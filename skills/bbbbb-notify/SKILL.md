---
name: bbbbb-notify
description: Put one short Activity or Attention update from a coding-agent session, HTTP-capable service, or local or remote command in the user's private bbbbb iPhone inbox. Use when the user asks for an alert or when substantial finite work should be safe to leave unattended. Do not use for remote control or claims that an agent process has exited.
---

# bbbbb Notify

Send one Activity or Attention update when requested, for substantial finite
work, or when a real blocker needs the owner. Skip routine progress and quick
questions. Finish the work and checks first, then send as the last action.

Use the installed helper with curl. It reads `BBBBB_SOURCE_URL`, macOS
Keychain, Linux Secret Service or the owner-only file automatically.

```sh
scripts/send-http.sh --category activity --label Succeeded \
  --work "Release checks" --message "All checks passed"
```

- **Activity** reports completion, failure or cancellation. Label the outcome accurately.
- **Attention** asks for a specific decision, permission or action.
- Expect `Accepted.` once. Never retry an accepted update.
- Keep code, prompts, personal data, identifiers, logs, credentials and private URLs out of updates.
- Never print, paste, log or pass Source URLs or profiles in command arguments.

For new setup follow [bbbbb.app/setup](https://bbbbb.app/setup/) with permission.
For services follow [Connect backend alerts](https://bbbbb.app/docs/connect-services.md).
For an existing CLI Source, encryption or command wrapping see [CLI](references/cli.md).
