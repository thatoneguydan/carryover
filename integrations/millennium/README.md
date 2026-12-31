# Carryover for Millennium

The Windows desktop plugin adds **Cloud Status** beside Play for paired games. A checked cloud and **Up to date** indicate a recent successful check. The icon changes during transfers and when a save needs attention. Hover or focus the button to preview Carryover’s latest report. Click or press Enter to keep the details open. Escape, another click or moving focus dismisses them. In narrow windows the button can collapse to the icon. The button leaves Steam's Play control, game art and existing cloud indicators alone.

During a supported desktop launch, the Play bar shows **Checking saves…**, **Playing** and **Uploading…** as the session progresses. The same live status is available in Carryover’s Millennium settings. Carryover’s launcher handles downloads and uploads. If it needs a decision, the plugin uses Steam’s own dialog components, even when launched from Home. Steam can host these in its own modal window. Older layouts can fall back to a dialog embedded in the Library. A Steam update that changes the Play bar can hide the button without affecting those checks. Open Carryover's panel in Millennium to review all paired games. Tab to a game and use Enter or Space for details.

If another device may still be playing or the check failed, **Cancel launch** is the safe default. **Play anyway** risks a conflict. For conflicting saves, compare both versions, choose one and confirm the replacement. Dismissing a conflict cancels a pending launch or keeps both copies pending after play. An unanswered request expires after two minutes. Carryover creates no separate window for these decisions.

## Build and test

Use Node.js 22.18 or later, npm, and Windows x64 or Linux x64. From `integrations/millennium` run

```powershell
npm ci --ignore-scripts
npm test
```

The test script builds the unsigned release package at `dist/io.carryover.status.star`, verifies its Starlight sections, checks TypeScript and runs the compiled JavaScript and Lua against mock Steam and filesystem APIs. Tests require no Steam instance, real saves or cloud account. Use `npm run build` to build and verify the package alone. Both commands leave the Steam installation untouched.

This uses the [official Millennium template](https://github.com/SteamClientHomebrew/PluginTemplate) and [Starlight compiler](https://github.com/SteamClientHomebrew/Millennium/tree/main/starlight). The pinned npm package is 1.1.7. Its Windows binary records 1.1.6 in the package metadata. Structural verification checks package integrity. Local builds have no publisher signature.

## Install and remove on Windows

1. Use a Starlight-compatible [Millennium release](https://github.com/SteamClientHomebrew/Millennium/releases) with desktop Steam. Build from trusted source. This local package is unsigned.
2. With Steam closed, copy `dist/io.carryover.status.star` into `<Steam>\millennium\plugins\`, using the [standard Windows plugin location](https://github.com/SteamClientHomebrew/Millennium/blob/main/starlight/src/pack.rs).
3. Reopen Steam and enable **Carryover** under **Millennium Settings → Plugins**. Follow any reload prompt.
4. Check a paired game in Carryover, then open its Steam Library page. Check the device and timestamp in the status button or the Carryover panel. Switch to an unpaired title to verify the button disappears.
5. To remove it, disable **Carryover**, exit Steam and remove just `io.carryover.status.star` from the plugin folder.

## Status and compatibility

The Lua backend reads two fixed, regular UTF-8 JSON files in `%LOCALAPPDATA%\Carryover`. It accepts `steam-status.json` up to 512 KiB and the optional `steam-session.json` up to 16 KiB. The caller cannot specify another file. The plugin has no cloud connection and never starts a process.

The frontend rereads the local report every five seconds. This interval does not schedule a cloud check. An older report can mean the other machine has played since then. A check two minutes old, missing a valid time or more than 30 seconds ahead of this PC is marked **Last known**. Device names and messages are displayed as plain text.

While the report has a paired game, the frontend also checks the local session every 750 ms on all Steam desktop pages. The launcher provides `appId`, `state`, `detail` and an ISO 8601 `updatedAt` on phase changes and every 30 seconds. A session can annotate only an existing, uniquely paired Steam ID. Missing or invalid data, a timestamp more than five seconds ahead or 90 seconds without an update restores the normal report. A newer cloud check supersedes a finished session after the local lock clears. Unsupported states appear as **Unverified**.

The optional `prompt` carries an expiring request ID, kind, phase and relevant device or save summaries. The Lua backend checks the live request and pairing before writing a one-time `steam-answer-<uuid>.txt` beside the session. It accepts only `yes` or `no` for launch warnings and `local`, `cloud` or `skip` for conflicts. It rejects symbolic links and existing answers. The launcher consumes the file. The plugin logs only status codes and capability flags under `[Carryover]` in Steam’s `logs\webhelper_js.txt`.

The version 1 report has an ISO 8601 `updatedAt` and a `games` array. Each item includes the local Steam shortcut's 32-bit `appId`, Carryover's `gameId`, `name`, `state`, `device`, ISO 8601 `checkedAt` and optional `detail`. Supported states are `synced`, `playing`, `pending`, `conflict`, `offline`, `unknown`, `syncing` and `error`.

The Play bar button requires a single visible stats area and an unambiguous matching Steam ID. It uses Millennium's class map first. A second check can recognize the Play and status columns from their matching game information if the map changes. Signed and unsigned representations of the same ID match. Duplicate IDs are hidden. Names and artwork never select a game. If a plugin or Steam update changes the layout, the panel remains available. The automated checks use a simulated Library. Confirm the layout against the installed desktop client before depending on the indicator.
