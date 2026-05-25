# Deezer GNOME Shell Extension

A GNOME Shell (42–44) panel indicator that plays Deezer in the background. Four
buttons in the top bar: **prev**, **play/pause**, **next**, and
**sign-in / playlists** (the fourth button shows your Deezer avatar once you're
signed in, and opens a playlists menu).

No Deezer developer account, app ID, or API key is required. The extension
embeds the real Deezer web player in a hidden WebKit window and drives it the
same way the website does — you sign into deezer.com once and the session is
remembered.

## Screenshots

The four transport buttons and your avatar sit in the top bar:

![Panel indicator in the top bar](screenshots/panel.png)

Clicking the avatar opens the playlists menu. The now-playing track shows at the
top, and the playlist currently playing is marked with a dot and a bold accent
label. Expanding a playlist lists its tracks, with the playing track highlighted
the same way:

<p>
  <img src="screenshots/menu.png" alt="Playlists menu with the playing playlist highlighted" width="360">
  &nbsp;
  <img src="screenshots/playlist.png" alt="Expanded playlist with the playing track highlighted" width="360">
</p>

## Architecture

Two cooperating processes communicating over the session D-Bus:

```
GNOME Shell extension (gjs)        deezer-player-helper (gjs + GTK3 + WebKit2)
─ Panel indicator + popup menu     ─ Hidden WebKit window loads www.deezer.com
─ Transport buttons                ─ Injects helper/deezer-content.js, which
─ Avatar + playlists submenu         reads __DZR_APP_STATE__ / dzPlayer and
                  │  D-Bus session  │  clicks the player's own controls
                  └──────────────────┘
```

The helper window stays hidden except when you click **Sign in**, when it shows
the deezer.com login page. After you log in it hides itself again.

## Prerequisites

System packages (Debian/Ubuntu names; adjust for your distro):

```
gnome-shell-extension-prefs gjs gir1.2-webkit2-4.1 gir1.2-gtk-3.0 \
    gir1.2-adw-1 gir1.2-soup-3.0
```

The helper uses WebKit2GTK 4.1 (GTK3-based), the default on Debian 12 /
Ubuntu 22.04 LTS / Fedora 36–38 / GNOME 42–44.

## Installation

1. Install the extension locally:

   ```bash
   UUID=deezer@reviuk.olearis.com
   DEST=$HOME/.local/share/gnome-shell/extensions/$UUID
   ln -sfn "$(pwd)" "$DEST"
   glib-compile-schemas "$DEST/schemas"
   ```

2. Restart GNOME Shell:
   - **X11**: Alt-F2, type `r`, Enter.
   - **Wayland**: log out and back in.

3. Enable it:

   ```bash
   gnome-extensions enable deezer@reviuk.olearis.com
   ```

4. Click the rightmost panel button → **Sign in to Deezer**. A window appears
   with the Deezer login. Sign in; the window hides itself. The button now shows
   your avatar, and clicking it lists your playlists.

## Buttons

| Button | Action |
|---|---|
| ⏮  | Previous track |
| ⏯  | Play / Pause (toggles icon based on state) |
| ⏭  | Next track |
| 👤 / avatar | Sign in (logged out) or playlists menu + your avatar (logged in) |

When you're not signed in, the fourth button's menu lists Deezer's chart
playlists so you have something to browse before logging in.

## Troubleshooting

Watch logs:

```bash
journalctl --user -f -o cat /usr/bin/gnome-shell
journalctl --user -f -o cat _COMM=gjs
```

Check the helper is running:

```bash
pgrep -af deezer-player-helper
```

Run the helper standalone with the window visible — useful for debugging login
and the injected content script:

```bash
DEEZER_HELPER_DEBUG=1 gjs -m \
    ~/.local/share/gnome-shell/extensions/deezer@reviuk.olearis.com/helper/deezer-player-helper.js
```

Inspect the D-Bus interface:

```bash
busctl --user introspect \
    org.gnome.shell.extensions.Deezer.PlayerHelper \
    /org/gnome/shell/extensions/Deezer/PlayerHelper
```

## How it works

`helper/deezer-content.js` is injected into every deezer.com page at
`DOCUMENT_END`. It:

- reads login identity (and the avatar image hash) from
  `window.__DZR_APP_STATE__.USER`;
- reads the now-playing track and play/pause state from `window.dzPlayer`;
- drives transport via `dzPlayer.control.*`, falling back to clicking the
  player's DOM buttons (matched by `data-testid`, which is more stable than
  Deezer's content-hashed CSS classes);
- fetches playlists via the same-origin `/ajax/gw-light.php` endpoint, which
  authenticates with your own session cookies.

The avatar image is downloaded from Deezer's public image CDN by the helper and
shown on the fifth panel button.

## Fragility note

Embedding a third-party site means the DOM selectors and internal globals can
change when Deezer redesigns. All DOM coupling is isolated in the `SELECTORS`
object at the top of `helper/deezer-content.js`; state reading prefers the
`dzPlayer` / `__DZR_APP_STATE__` globals over scraping. If a future Deezer build
renames these, that one file is where to adjust.

## Forward-compatibility note (GNOME 45+)

This branch targets GNOME 42–44. GNOME 45 switched extensions to ES modules and
WebKitGTK 6.0. To run on GNOME 45+ you would:

- Convert `extension.js` / `prefs.js` / `lib/*.js` from `imports.gi` to ES
  modules (`import {Extension} from 'resource:///...'`, `export default class`).
- Change the helper's `gi://Gtk?version=3.0` to `4.0`,
  `gi://WebKit2?version=4.1` to `gi://WebKit?version=6.0`, and update API calls
  (`WebKit.NetworkSession` replaces `WebKit2.WebsiteDataManager`,
  `evaluate_javascript()` replaces `run_javascript()`).
- Bump `metadata.json` shell-version to `["45","46","47","48"]`.

## Limitations

- Full-track playback requires a Deezer account; otherwise Deezer plays 30-second
  previews.
- Playlist playback navigates the embedded player to the playlist page; pressing
  a playlist starts it there.
