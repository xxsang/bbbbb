# Use an HTTP Source

Use HTTP for coding agents, webhooks, services, automation, scripts, or any tool that can make one HTTPS request. It is the default setup path and requires no permanent CLI.

## Coding agent

1. Open bbbbb on iPhone and create the private inbox.
2. Tell the agent: `bbbbb.app/setup`.
3. In **Sources → Add Source**, scan the small QR image in your agent or enter the six-digit code. Check the Source name and approve within 10 minutes. If Python 3 or local image display is unavailable, use the code.
4. Wait for the accepted setup test. The temporary helper chooses a generic Source label and stores the private link in supported private storage.

No permanent CLI or phone-to-computer credential copying is required. The optional CLI is offered only after the HTTP setup test succeeds.

## App or automation

1. Connect the service using the [backend guide](https://bbbbb.app/docs/connect-services.md).
2. Run `sh bootstrap.sh --stdin sh configure.sh` with your trusted configuration script.
3. In **Sources → Add Source**, enter the six-digit code or scan the QR code. Approve within 10 minutes.
4. The first alert, **Backend alerts connected**, confirms pairing. The script receives the private link on stdin as one line. Test each service separately.

Use curl with `--config -` so the credential stays out of arguments, logs and chat.

The storage choice is yours, including config, database, or code. Anyone who reads the URL can send to that Source; replace it after unintended exposure.

## Send

An empty request creates a neutral `Activity · Update` event:

```sh
printf 'url = "%s"\n' "$BBBBB_SOURCE_URL" | curl -qfs --config - -X POST -o /dev/null
```

Form fields create a readable update:

```sh
printf 'url = "%s"\n' "$BBBBB_SOURCE_URL" | curl -qfs --config - -X POST -o /dev/null \
  --data-urlencode "category=activity" \
  --data-urlencode "label=Started" \
  --data-urlencode "work=Nightly backup" \
  --data-urlencode "message=Backup is running"
```

Categories are `activity` and `attention`; labels are user-defined.

## Coding agents

Keep the credential outside the conversation:

1. Tell the agent `bbbbb.app/setup` and approve its temporary code on iPhone.
2. The helper stores `BBBBB_SOURCE_URL` outside the conversation and sends a setup test.
3. Never paste the exact link into the prompt or logs.
4. For later tasks, copy this prompt:

> Use `BBBBB_SOURCE_URL` without printing or sharing it. Notify me when the task finishes. Send Attention only if I need to act. No progress updates.

```sh
printf 'url = "%s"\n' "$BBBBB_SOURCE_URL" | curl -qfs --config - -X POST -o /dev/null
```

No helper, skill, or CLI is required. This is prompt hygiene, not process isolation: an unrestricted shell agent can inspect its environment. Use a restricted injector or isolated sender for a stronger boundary.

The temporary QR, code, and browser URL never contain the private Source link.

## Move an existing Source

Open an enabled HTTP Source in the app and choose **Move sending access**. Open the advanced access receiver on the destination, approve its temporary code, and confirm **Move access**. The destination receives one encrypted replacement; the old private link stops working. This path is not used for a new Source.

## Recover

- Missing update: open bbbbb and refresh.
- Rejected request: check whether the Source is disabled or replaced.
- Lost or exposed URL: replace the Source on iPhone and update the secret store.
