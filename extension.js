// Deezer GNOME Shell extension (GNOME 42–44 legacy module format).
// Spawns the WebKit helper process, attaches a D-Bus client, and renders the
// four-button panel indicator.

const {GObject, St, Gio, GLib, Clutter} = imports.gi;
const Main = imports.ui.main;
const PanelMenu = imports.ui.panelMenu;
const PopupMenu = imports.ui.popupMenu;
const ExtensionUtils = imports.misc.extensionUtils;
const Me = ExtensionUtils.getCurrentExtension();
const HelperBridge = Me.imports.lib.helperBridge.HelperBridge;
const PlaylistMenuController = Me.imports.lib.playlistMenu.PlaylistMenuController;
const ICONS = Me.imports.lib.icons.ICONS;
const Config = Me.imports.lib.config.Config;
const _ = ExtensionUtils.gettext;

const DeezerIndicator = GObject.registerClass(
class DeezerIndicator extends PanelMenu.Button {
    _init(bridge, config) {
        super._init(0.0, 'Deezer');
        this._bridge = bridge;
        this._config = config;
        this._loggedIn = false;
        this._playing = false;
        this._avatarPath = '';
        this._currentTrackId = '';
        this._currentPlaylistId = '';
        this._currentFlowId = '';

        const box = new St.BoxLayout({style_class: 'deezer-indicator-box', y_align: Clutter.ActorAlign.CENTER});

        // The button strip doubles as a playback progress bar: a fill widget sits
        // behind the buttons, spans the full width, and is scaled horizontally
        // from its left edge to the track's percent played. It must live inside
        // this BinLayout container rather than beside the box — PanelMenu.Button
        // (ButtonBox) only allocates its first child. Scaling from a left pivot
        // (instead of animating width) guarantees the fill grows end-to-end from
        // the left, independent of the layout manager's child alignment.
        this._progress = 0;
        this._progressFill = new St.Widget({
            style_class: 'deezer-progress-fill',
            x_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            y_expand: true,
            visible: false,
        });
        this._progressFill.set_pivot_point(0.0, 0.5);
        this._progressFill.scale_x = 0;
        const root = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            x_expand: true,
            y_expand: true,
        });
        root.add_child(this._progressFill);   // painted first → behind the buttons
        root.add_child(box);
        this.add_child(root);

        this._prevBtn      = this._makeBtn(ICONS.prev,   () => this._bridge.previous());
        this._playPauseBtn = this._makeBtn(ICONS.play,   () => this._togglePlayPause());
        this._nextBtn      = this._makeBtn(ICONS.next,   () => this._bridge.next());
        this._authBtn      = this._makeBtn(ICONS.signIn, () => this.menu.toggle());

        box.add_child(this._prevBtn);
        box.add_child(this._playPauseBtn);
        box.add_child(this._nextBtn);
        box.add_child(this._authBtn);

        // Now-playing row: a Deezer-style favorite heart (left) + track text.
        this._favIconFilled = Gio.icon_new_for_string(`${Me.path}/icons/deezer-heart-filled.svg`);
        this._favIconOutline = Gio.icon_new_for_string(`${Me.path}/icons/deezer-heart-outline.svg`);
        this._nowPlayingItem = new PopupMenu.PopupBaseMenuItem({reactive: true, activate: false, can_focus: false});
        this._favBtn = new St.Button({
            style_class: 'deezer-fav-btn',
            can_focus: true,
            child: new St.Icon({gicon: this._favIconOutline, icon_size: 16, style_class: 'deezer-fav-icon'}),
        });
        this._favBtn.visible = false;
        this._favBtn.connect('clicked', () => this._bridge.toggleFavorite());
        this._nowPlayingLabel = new St.Label({text: _('Not playing'), y_align: Clutter.ActorAlign.CENTER, x_expand: true});
        this._nowPlayingItem.add_child(this._favBtn);
        this._nowPlayingItem.add_child(this._nowPlayingLabel);
        this.menu.addMenuItem(this._nowPlayingItem);

        this._shuffleSwitch = new PopupMenu.PopupSwitchMenuItem(_('Shuffle'), this._config.shuffle);
        this._shuffleSwitch.connect('toggled', (_item, state) => {
            this._config.shuffle = state;
            this._bridge.setShuffle(state);
        });
        // Toggle in place without dismissing the menu (default activate closes it).
        this._shuffleSwitch.activate = (_event) => this._shuffleSwitch.toggle();
        this.menu.addMenuItem(this._shuffleSwitch);
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        this._playlistController = new PlaylistMenuController(this.menu, this._bridge, this._config);
        this._playlistController.setLoggedIn(false);

        this.menu.connect('open-state-changed', (_menu, open) => {
            if (!open) return;
            this._playlistController.refreshFlows();
            this._playlistController.refreshPlaylists();
            // Re-sync the now-playing playlist/track from the helper. _currentPlaylistId
            // is otherwise only set at startup (when nothing is playing), so without this
            // the menu never learns which playlist is active and can't mark it.
            this._bridge.getStatus().then((status) => {
                if (!status) return;
                if (typeof status.playlistId === 'string') this._currentPlaylistId = String(status.playlistId || '');
                if (typeof status.flowId === 'string') this._currentFlowId = String(status.flowId || '');
                if (status.track && status.track.id) this._currentTrackId = String(status.track.id);
                this._playlistController.setNowPlaying(this._currentPlaylistId, this._currentTrackId, this._currentFlowId);
            });
        });

        this._bridge.on('track',     (t) => this._onTrack(t));
        this._bridge.on('state',     (s) => this._onState(s));
        this._bridge.on('favorite',  (f) => this._onFavorite(f, true));
        this._bridge.on('progress',  (p) => this._onProgress(p));
        this._bridge.on('login',     ()  => this._refreshFromHelper());
        this._bridge.on('ready',     ()  => this._refreshFromHelper());
        this._bridge.on('available', (a) => { if (a) { this._refreshFromHelper(); this._bridge.setShuffle(this._config.shuffle); } });
    }

    _makeBtn(iconName, onClick) {
        const btn = new St.Button({
            style_class: 'panel-button deezer-btn',
            can_focus: true,
            track_hover: true,
            reactive: true,
        });
        btn.set_child(new St.Icon({icon_name: iconName, style_class: 'system-status-icon deezer-icon'}));
        btn.connect('clicked', onClick);
        return btn;
    }

    _setIcon(btn, iconName) {
        const child = btn.get_child();
        if (child && child.set_icon_name) child.set_icon_name(iconName);
    }

    // Swap the auth button's child between a symbolic icon and the user avatar.
    _setAuthIcon(iconName) {
        this._avatarPath = '';
        this._authBtn.remove_style_class_name('deezer-avatar-btn');
        this._authBtn.set_child(new St.Icon({
            icon_name: iconName,
            style_class: 'system-status-icon deezer-icon',
        }));
    }

    _setAuthAvatar(path) {
        if (!path || this._avatarPath === path) return;
        this._avatarPath = path;
        // Render as a clipped background-image (not an St.Icon): St clips the
        // background to border-radius, so the image becomes a true circle and
        // `background-size: cover` fills the whole button.
        const uri = GLib.filename_to_uri(path, null);
        this._authBtn.add_style_class_name('deezer-avatar-btn');
        // Fixed square, centred — not expanded — so the image stays 1:1 (a
        // circle) instead of stretching to the button width (an oval).
        this._authBtn.set_child(new St.Widget({
            style_class: 'deezer-avatar',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            style: `background-image: url("${uri}");`,
        }));
    }

    _togglePlayPause() {
        if (this._playing) this._bridge.pause();
        else this._bridge.play();
    }

    _onTrack(track) {
        if (!track) return;
        const label = (track.title && track.artist)
            ? `${track.title} — ${track.artist}`
            : (track.title || _('Unknown track'));
        this._nowPlayingLabel.text = label;
        this._favBtn.visible = true;
        if (track.id) {
            this._currentTrackId = String(track.id);
            this._playlistController.setNowPlaying(this._currentPlaylistId, this._currentTrackId, this._currentFlowId);
        }
    }

    _onFavorite(favorite, known) {
        this._favBtn.visible = !!known;
        if (!known) return;
        const icon = this._favBtn.get_child();
        if (icon && icon.set_gicon) {
            icon.set_gicon(favorite ? this._favIconFilled : this._favIconOutline);
        }
    }

    _onState(state) {
        this._playing = (state === 'playing');
        this._setIcon(this._playPauseBtn, this._playing ? ICONS.pause : ICONS.play);
        if (state === 'stopped') this._clearProgress();
    }

    // Background fill width tracks the track's percent played. Holds on pause
    // (no further progress messages arrive), resets on stop / track change.
    _onProgress(percent) {
        let p = Number(percent);
        if (!isFinite(p)) p = 0;
        this._progress = Math.max(0, Math.min(1, p));
        if (this._progress <= 0) { this._clearProgress(); return; }
        this._progressFill.visible = true;
        this._applyProgress();
    }

    _applyProgress() {
        if (!this._progressFill || !this._progressFill.visible) return;
        const target = this._progress;
        if (target >= this._progressFill.scale_x) {
            // Smoothly advance between the ~1s progress updates.
            this._progressFill.ease({
                scale_x: target,
                duration: 950,
                mode: Clutter.AnimationMode.LINEAR,
            });
        } else {
            // Track change / seek-back: snap rather than animate backwards.
            this._progressFill.remove_all_transitions();
            this._progressFill.scale_x = target;
        }
    }

    _clearProgress() {
        this._progress = 0;
        if (this._progressFill) {
            this._progressFill.remove_all_transitions();
            this._progressFill.visible = false;
            this._progressFill.scale_x = 0;
        }
    }

    _applyLogin(loggedIn, avatarPath) {
        this._loggedIn = !!loggedIn;
        this._playlistController.setLoggedIn(this._loggedIn);
        if (this._loggedIn) {
            if (avatarPath) this._setAuthAvatar(avatarPath);
            else this._setAuthIcon(ICONS.playlists);
        } else {
            this._avatarPath = '';
            this._setAuthIcon(ICONS.signIn);
        }
        if (this.menu.isOpen) this._playlistController.refreshPlaylists();
    }

    _refreshFromHelper() {
        this._bridge.getStatus().then((status) => {
            if (!status) return;
            if (typeof status.loggedIn === 'boolean') this._applyLogin(status.loggedIn, status.avatarPath);
            if (typeof status.playlistId === 'string') this._currentPlaylistId = String(status.playlistId || '');
            if (typeof status.flowId === 'string') this._currentFlowId = String(status.flowId || '');
            if (status.state) this._onState(status.state);
            if (status.track) this._onTrack(status.track);
            if (typeof status.progress === 'number' && status.state !== 'stopped') this._onProgress(status.progress);
            if (typeof status.favorite === 'boolean') this._onFavorite(status.favorite, !!status.favoriteKnown);
            this._playlistController.setNowPlaying(this._currentPlaylistId, this._currentTrackId, this._currentFlowId);
        });
    }
});

class DeezerExtension {
    enable() {
        this._settings = ExtensionUtils.getSettings();
        this._config = new Config();
        this._bridge = new HelperBridge();

        this._spawnHelper();

        // Start watching for the helper's bus name; the indicator's 'available'
        // listener refreshes login/track state once it appears.
        this._bridge.waitForHelper();

        this._indicator = new DeezerIndicator(this._bridge, this._config);
        Main.panel.addToStatusArea('deezer', this._indicator, 1, 'right');
    }

    disable() {
        if (this._indicator) {
            this._indicator.destroy();
            this._indicator = null;
        }
        if (this._bridge) {
            this._bridge.destroy();
            this._bridge = null;
        }
        this._killHelper();
        this._settings = null;
    }

    _spawnHelper() {
        const helperPath = GLib.build_filenamev([Me.path, 'helper', 'deezer-player-helper.js']);
        try {
            this._helperProc = Gio.Subprocess.new(
                ['gjs', '-m', helperPath],
                Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_SILENCE
            );
            this._helperProc.wait_async(null, (proc, res) => {
                try { proc.wait_finish(res); } catch (_e) { /* ignore */ }
                log('[deezer-ext] helper exited');
            });
        } catch (e) {
            log(`[deezer-ext] failed to spawn helper: ${e}`);
        }
    }

    _killHelper() {
        if (this._helperProc) {
            try { this._helperProc.send_signal(15 /* SIGTERM */); } catch (_e) { /* ignore */ }
            this._helperProc = null;
        }
    }
}

function init() {
    ExtensionUtils.initTranslations();
    return new DeezerExtension();
}
