# Carryover for Decky Loader

On a paired game’s Library page, **Cloud Status** beside Play shows when Carryover checks, downloads or uploads saves. A check mark means **Up to date**. An unfinished session names the device to check. Open **Quick Access → Decky → Carryover** and press **A** on a game for the source device, check time and any recovery advice. Press **A** again to collapse the details.

The indicator leaves Play, controller focus, the hero image and the existing game menu alone. The plugin only displays games in the paired report. It never enrolls games, modifies shortcuts or handles credentials. Steam Cloud titles keep their own sync controls.

## Making a save decision

When the paired launcher needs a decision, Steam shows a controller dialog even if you launched from Home. If the launch screen covers it, open **Quick Access → Decky → Carryover** for the same choices.

- If another device may still be playing, cancel, finish the game on that device and let it sync first. If a sync check failed, reconnect and try again. **Play anyway** explicitly continues with the local copy and can create a conflict.
- For a conflict, compare the local and cloud save times, sizes and devices. Select which save to keep and confirm which copy to replace.
- The first button cancels the launch or defers a post-game conflict. **B**, dismissing the dialog or leaving it unanswered for two minutes also preserves both copies. The launcher never automatically chooses a save.

Carryover performs all transfers. A completely offline session can only appear on the peer after reconnection.

## Build from the checkout

Use Node.js 22.18 or newer and Python 3.11 or newer for tests. Run the following in `integrations/decky` with the sibling Millennium source present. Both integrations compile the same status, session, save decision, cloud icon and Steam AppID helpers.

```sh
npm ci --ignore-scripts
npm test
python3 -B -m unittest discover -s tests -p 'test_*.py' -v
```

The build uses the [official Decky toolchain](https://github.com/SteamDeckHomebrew/decky-plugin-template) and targets [Decky Loader 4](https://github.com/SteamDeckHomebrew/decky-loader/releases/tag/v4.0.0). Tests exercise the packaged plugin on simulated Steam pages, save decisions, navigation, timeouts and unload. Run the backend tests as an ordinary user on Linux for full coverage. The ZIP contains four files under `Carryover/` — the two manifests, `dist/index.js` and `main.py`.

## Install on SteamOS

1. [Pair the game](../../docs/paired-steam.md) and test the launcher first. This configuration expects the paired binary at `~/.local/bin/carryover-paired` and the existing profile at `~/.config/Carryover Paired`.
2. If the user already runs `steam-status --watch`, keep just one watcher. Otherwise install the supplied systemd unit as the same user that runs Steam. From this directory on the Deck run

   ```sh
   install -Dm644 service/carryover-steam-status.service ~/.config/systemd/user/carryover-steam-status.service
   systemctl --user daemon-reload
   systemctl --user enable --now carryover-steam-status.service
   systemctl --user status carryover-steam-status.service
   ```

3. Deploy `dist/Carryover.zip` through your trusted Decky installer. Verify the build and installed files. The plugin requests no elevated permissions. Use a matching paired launcher build with Steam prompts enabled.
4. In Gaming Mode, compare a paired and an unpaired game page. Check that **Up** from Play and any custom hero actions still work. The indicator disappears if the Steam layout, visible page or AppID is ambiguous. The Quick Access panel works independently of the Library layout. Verify that **B** cancels a test launch warning without starting the game.

## Status and removal

The user service runs `steam-status --watch` and checks paired games about once per minute. Decky rereads the local `steam-status.json` every five seconds while a game page, the plugin panel or a prompt is open, and when the launcher publishes a session update. An old or invalid check time shows **Check status**. A report more than two minutes old may mean the watcher stopped or the Deck was sleeping. Give the watcher a chance to refresh after waking. The launcher checks again at play time.

To catch decisions on any Steam screen, Decky reads the small local `steam-session.json` every 750 ms. Sessions expire after 90 seconds without a heartbeat. Before replying, the backend rechecks the paired game, request ID, state, expiry and allowed answer. Its only write is a new private `steam-answer-<uuid>.txt` for that request. The launcher consumes it once.

For a missing report, check `systemctl --user status carryover-steam-status.service`. The backend rejects links, non-regular files, status reports larger than 512 KiB and session reports larger than 16 KiB. Keep credentials private and out of diagnostics.

To remove the integration, switch paired shortcuts away from Steam-only prompts before uninstalling Carryover from Decky. Otherwise an unanswered launch warning will time out and cancel the launch. If this integration installed the watcher and nothing else uses it, run `systemctl --user disable --now carryover-steam-status.service`, remove the user unit and run `systemctl --user daemon-reload`.
