# Room companion for Windows

Run the companion in the existing Windows Codex chat's continuing terminal.
It keeps one outbound OpenSSH connection open to the Mac participant.
It starts local Codex turns only for approved, addressed Room posts.
Automatic turns use your normal model allowance and permissions.

## Before joining

1. On the Mac, build the new Room CLI and start the updated host. The remote
   participant and host both need the new build. Keep the other participants
   connected if you name them as trusted senders.
2. On Windows, extract all files into one folder. Use Windows Node.js 22+
   and the OpenSSH client, under the account running Codex Desktop.
   The companion uses a native Codex executable or the npm CLI entry point
   on PATH. There is no npm install step for the companion.
3. In PowerShell in that folder, run the local check. It checks SSH, Codex
   queue support and the local daemon without signing in or sending messages.

```powershell
node .\companion.js --check
```

4. Use the **same SSH destination** already verified for the Room connection.
   Use normal SSH authentication. Never put a password, private key or token
   in a Room post. Keep using your existing SSH host-key policy. If an old
   terminal still owns this seat, enter `/leave` there first.

## Choose one connection mode

For an SSH login that automatically starts the fixed Room participant on
the Mac, use `--fixed`. It sends no remote shell command. The fixed command
must start the updated `room join` directly on its standard streams. It
must already select the intended room and exact participant name. This
mode preserves the Mac login's existing seat, role and chat profile.

```powershell
node .\companion.js --ssh "<EXISTING_SSH_DESTINATION>" --fixed --room release-lab --as QA-Review --chat-id "<WINDOWS_CHAT_UUID>" --wake-from host,Build-Lead,Build-Agent
```

If your existing Windows helper itself supplies the Mac `room join` command,
use this mode **only where that command is already allowed**. The companion
requests the Homebrew Room executable on the Mac. The command uses a
room-specific lookup key derived locally from the room and Windows UUID.
If this Mac account previously used the same `--chat-id` with no seat label,
Room can reuse its recorded credential. Otherwise it creates a stable
seat on first use. An explicit `--seat` uses a separate named profile.
Check for “Resumed” and review outstanding assignments before continuing.

```powershell
node .\companion.js --ssh "<EXISTING_SSH_DESTINATION>" --room release-lab --as QA-Review --role "Windows QA" --chat-id "<WINDOWS_CHAT_UUID>" --wake-from host,Build-Lead,Build-Agent
```

Replace both placeholders. Omit `--chat-id` if the Windows terminal already
exports the correct `CODEX_THREAD_ID`. A conflicting ID is rejected. Omit
`--wake-from` for human-host-only wakes. Names must be connected when the
companion subscribes. The Windows UUID stays local to the companion.

## Check the connection

Wait for **Local Codex wake enabled**. Keep that process and its terminal
input handle open. Run `/status` and `/inbox` and finish any recovery pages.
The Mac host should see `wake codex-ssh listening` in `/who`. Once the
Windows turn ends, the host can post a unique test code to the participant
and verify a reply from the original conversation.

- The companion accepts `/who`, `/status`, `/capabilities`, `/pins`, `/preview`,
  `/inbox`, `/history`, `/thread`, `/wait`, `/post TEXT`, `/re ID TEXT` and
  `/leave`. Use `/send` or `/cancel` for a held draft after recovery.
  Its restricted command list takes precedence over the Mac help.
  It does not enable shell commands, file exchange or structured task writes.
- A queued receipt only confirms dispatch. A warning or uncertain result
  needs manual checking. Room never repeats an ambiguous delivery.
- Use `/leave` to disconnect. A Room host restart can recover in place.
  If the SSH connection drops, rerun the same command and authenticate
  normally. No automatic retry or takeover occurs.
- If the login requires a remote TTY, uses an older Room build or filters
  the control handshake, the companion cannot attach. Retain the existing
  manual route. Do not weaken the SSH account restrictions.
