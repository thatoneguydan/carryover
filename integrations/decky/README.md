# Carryover for Decky Loader

On a paired game’s Library page, a small cloud beside Play shows its last known save status. An unfinished session names the device to check. Open **Quick Access → Decky → Carryover** and press **A** on a game for the source device, check time and any recovery advice. Press **A** again to collapse the details.

The Library indicator is passive. Play, controller focus, the hero image and the existing game menu keep their controls. The plugin never enrolls a game, changes a shortcut or forces a transfer. Carryover handles launch warnings and save transfers separately. A completely offline session can only appear on the peer after reconnection.

## Build from the checkout

Use Node.js 22.18 or newer and Python 3.10 or newer. Run the following in `integrations/decky` with the sibling Millennium source present. Both integrations compile the same status decoder and Steam AppID matching code.

```sh
npm ci --ignore-scripts
npm test
python3 -B -m unittest discover -s tests -p 'test_*.py' -v
```

The build uses the [official Decky toolchain](https://github.com/SteamDeckHomebrew/decky-plugin-template) and targets [Decky Loader 4](https://github.com/SteamDeckHomebrew/decky-loader/releases/tag/v4.0.0). Tests exercise the packaged plugin on simulated Library pages, malformed reports, stale checks, navigation, timeouts and unload. The ZIP contains only plugin metadata, the compiled frontend and a read-only Python backend.

## Install on SteamOS

1. [Pair the game](../../docs/paired-steam.md) and test the launcher first. This configuration expects the paired binary at `~/.local/bin/carryover-paired` and the existing profile at `~/.config/Carryover Paired`.
2. If the user already runs `steam-status --watch`, keep just one watcher. Otherwise install the supplied systemd unit as the same user that runs Steam. From this directory on the Deck run

   ```sh
   install -Dm644 service/carryover-steam-status.service ~/.config/systemd/user/carryover-steam-status.service
   systemctl --user daemon-reload
   systemctl --user enable --now carryover-steam-status.service
   systemctl --user status carryover-steam-status.service
   ```

3. In Decky’s developer settings, install `dist/Carryover.zip` from a local ZIP file. The plugin requests no elevated permissions.
4. Check the Carryover panel, then compare a paired and an unpaired game page. Check that **Up** from Play and any custom hero actions still work. The indicator disappears if the Steam layout, visible page or AppID is ambiguous. The Quick Access panel works independently of the Library layout.

## Status and removal

The user service runs `steam-status --watch` and checks paired games about once per minute. Decky rereads the local `steam-status.json` every five seconds while a game page or the plugin panel is open. An old or invalid check time shows **Check status**. A report more than two minutes old may mean the watcher stopped or the Deck was sleeping. Give the watcher a chance to refresh after waking. The launcher checks again at play time.

For a missing report, check `systemctl --user status carryover-steam-status.service`. The backend rejects links, non-regular files and files larger than 512 KiB. Keep credentials private and out of diagnostics.

To remove the display, uninstall Carryover from Decky. If this integration installed the watcher and nothing else uses it, run `systemctl --user disable --now carryover-steam-status.service`, remove the user unit and run `systemctl --user daemon-reload`. This leaves paired games and launch-time checks intact.
