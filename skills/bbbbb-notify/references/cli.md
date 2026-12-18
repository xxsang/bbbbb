# Optional encrypted CLI

Use the [CLI guide](https://bbbbb.app/docs/cli-source/) for encryption before
transmission or command exit-status reporting. With permission, install
`@bbbbbapp/cli` from npm or use a matching verified GitHub Release.
Run `bbbbb setup --name <owner-visible-source>` and show the large terminal QR
and six-digit same-phone fallback. Never wait for approval in unattended CI.

Reuse an approved owner-only (0600) profile at `BBBBB_SOURCE_PROFILE` or
`~/.config/bbbbb/source.json`. Never display its contents. Verify
`bbbbb --version` and require `bbbbb check` to print `Ready.` without sending.

- Send one agent update with `bbbbb send --category activity --label Succeeded --work "Release checks" --message "All checks passed"`.
- Wrap a local program with `bbbbb run -- npm test` to send one terminal update and preserve its exit status.
- Run on the remote host or use `bbbbb run -- ssh <host> <command>` for the SSH client's exit status.

Do not send a second update for a wrapped command. Relay acceptance does not
mean the agent has exited.
