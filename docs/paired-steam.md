# Paired Steam saves

This branch adds an opt-in Windows and Linux desktop policy to [Carryover](https://github.com/akfaiz/carryover). A Steam shortcut can have different IDs on the two computers. One shared Carryover game ID connects them. Each side must approve the other device and confirm its own installed game.

## Before playing

1. Build the same paired branch on both devices. Keep it in a stable location. A stock release cannot enforce this policy. The paired desktop build disables the upstream updater. Use the fork's merge workflow below to update.
2. Open the launcher on each machine. Connect the same private remote through Carryover's settings and leave library sync enabled. Google Drive uses the built-in rclone integration and browser authorization. The Drive desktop client is unnecessary. The paired default uses a separate **Carryover Paired** local configuration and remote folder, ten backup versions and local artwork. A custom `CARRYOVER_HOME` overrides the local folder. Keep the configuration private.
3. Back up both original saves before first sync. Create one game in Carryover and refresh the other computer's catalog. Configure each installation locally. Use the exact executable and arguments. Point each slot to its own existing save directory. Select narrow **Include** rules for the actual progress files. Exclude executables, ROMs, artwork, controls and hardware settings. Confirm both ports use a compatible save format. Never point both sides at the same network folder.
4. Run `carryover steam-refresh` on each device, then `carryover steam-inventory`. Use the other machine's Carryover device ID and this machine's Steam shortcut ID. Inventory never enrolls a title. Don't assume the two Steam IDs match.
5. Run `carryover steam-pair <game-id> <other-device-id> <local-shortcut-id>` on each side. Run `carryover steam-refresh` on the first computer to pick up the second approval. Use `carryover sync <game-id> --dry-run` and check both sides before attempting a real sync. If progress differs, resolve it in the launcher. Reapprove after changes to paths, file filters or launch settings.
6. **Route Play through Carryover.** Pairing and the Millennium plugin leave Steam entries unchanged. For an existing non-Steam game set its launch options to `"FULL_PATH_TO_CARRYOVER" run GAME_ID -- %command%` followed by the original arguments. Keep the original target and shortcut ID. Use an absolute path and the ID from `carryover list`. Back up original options first. Alternatively use Carryover's own direct shortcut when creating a *new* entry. With custom launchers, verify they wait for the game to close. Do a reversible test with a throwaway save in both directions before relying on it.

For **Steam store games**, use the actual store ID on both sides and add `--verified-no-cloud` to both pair commands only after confirming there is no native Cloud support. Configure the store ID in the catalog. Use the same Steam launch options with the original command. Both installations must exist and the live store listing must be unambiguous. Steam Cloud category 23 or local Steam Cloud metadata blocks pairing. Disabling Steam Cloud in Settings does not make a game eligible. A listing can be incomplete, so explicit confirmation matters. Avoid alternate shortcuts into Steam's own game folders.

This first version supports one native save profile per approved entry. A launcher that selects different saves after pressing Play needs a profile-aware handoff. Leave that entry unpaired. The remote installation check uses the last catalog approval. It cannot detect an uninstall on an offline computer immediately. Use `carryover steam-unpair <game-id>` while online before uninstalling. Local revocation takes effect first. If publication fails, refresh the catalog before using the other computer.

## What happens at launch

Carryover checks other devices before applying a plan. Each session gets an individual record with no time limit. It survives a long sleep, lost connection or failed upload. The older 12-hour lock remains for compatibility with older clients. Online launches publish and check their own record before starting. If another device has an unfinished session, cancel to wait or explicitly play with local progress. An override defers uploads until the earlier session finishes. A headless launch cannot choose to ignore a warning. Conflict decisions stay with the player.

The detached watcher retries interrupted uploads with backoff for up to 72 hours. After that the warning remains until recovery, a successful sync or explicit retirement. A fully offline start cannot inform the other device until the first device reconnects. Cloud object storage cannot guarantee atomic exclusion of two simultaneous launches. Avoid starting the game on both devices at once.

If a device is lost, first preserve all surviving saves. Run `carryover steam-pending <game-id>` to find the device and session IDs. Only when that particular session is unrecoverable, run `carryover steam-retire <game-id> <device-id> <session-id> --confirm-lost-device`. This removes a warning. It cannot recover unsent progress. If the lost device returns, back up its local data before reconnecting.

## Play with Steam’s own dialogs

For an approved game with a single native profile and an existing launcher, Steam can show **Cloud Status** beside Play and ask you what to do if a save needs attention. Carryover uses your configured storage. These games remain outside Valve’s Steam Cloud service.

1. Install the updated paired binary, the status watcher and the matching plugin below. Check that the plugin lists the paired game once. Keep the watcher running.
2. In the outer launcher, set `CARRYOVER_STEAM_APPID` to this machine’s approved unsigned shortcut ID **only for the child process** running `carryover run GAME_ID`. Keep the original target, launch options, approval check and any recursion guard. Both modes of a graphics picker must use the same save profile. Don’t wrap the launcher a second time.
3. Use the standard `Carryover Paired` profile under the user’s roaming configuration directory on Windows or `~/.config` on SteamOS. The in-client route uses the registered launch command. Keep the ordinary wrapper for custom `-- %command%` overrides or emulator selection. Omit `--headless` and `--no-sync`.
4. Test with disposable saves. Check the cloud next to Play, a clean launch and exit, Cancel on an unfinished session, and both sides of a conflict. Verify that an unpaired title and a Steam Cloud title are unchanged.

Routine checks and uploads have no Carryover window. If another device has an unfinished session, close the game there and let it sync. **Play anyway** can create divergent progress. A conflict offers the local and cloud copies with a second confirmation before replacing one. Cancel before launch leaves the game closed. Deferring a conflict after play keeps both copies.

Only the launcher can perform a transfer. It publishes a short-lived `steam-session.json` beside the status report. The plugin returns one choice for the current prompt ID. The two-minute prompt timeout cancels an unanswered launch even when the plugin fails or Steam closes. It never expires a device’s save lock. If prompts stop appearing, check the plugin and watcher before retrying. Removing the per-process variable restores the ordinary Carryover interface while keeping sync checks enabled.

## Steam Deck status

Follow the [Decky plugin guide](../integrations/decky/README.md) to install the user status watcher and the Decky ZIP. Open Quick Access → Decky → Carryover for details. The Library indicator is passive so controller focus stays on the normal Steam controls. Launch-time checks run even when the panel is closed.

## Windows status

Follow the [Millennium plugin guide](../integrations/millennium/README.md). `carryover steam-status` publishes one snapshot. `carryover steam-status --watch` checks about once per minute until stopped. It can run at sign-in. Start the watcher after configuring the remote. Only eligible games appear. The plugin reads the local report and displays a stale indication after two minutes. Steam updates may affect the Play bar. Launch checks run in Carryover independently.

## Builds and maintenance

Use the version of Go in `go.mod`. From PowerShell in the checkout, build the Windows and Linux x86-64 launchers with

```powershell
$env:CGO_ENABLED = '0'
go test ./...
go build -trimpath -ldflags="-s -w -H windowsgui" -o dist/carryover.exe .
$env:GOOS = 'linux'
$env:GOARCH = 'amd64'
go build -trimpath -ldflags="-s -w" -o dist/carryover .
Remove-Item Env:GOOS,Env:GOARCH
```

Make the Linux binary executable after transferring it. Use the normal desktop runtime dependencies described in the [upstream guide](steam-deck.md). Run `npm ci --ignore-scripts` and `npm test` in each of `integrations/millennium` and `integrations/decky` to verify and package the plugins.

Keep the fork's `main` as an unmodified upstream mirror. The working release branch is `paired`. Preserve the original Go module path. To refresh it, configure `upstream` once to point at `https://github.com/akfaiz/carryover.git`. Fetch upstream and origin, create an update branch from `origin/paired`, then merge `upstream/main` there. Run the Go and plugin checks, review session and catalog changes, and merge a PR into the fork's `paired` branch. Fast-forward the fork's mirror separately. Never force-push the mirror or publish your private settings, reports or game files.
