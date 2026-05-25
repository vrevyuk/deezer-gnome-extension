// User preferences, stored in ~/.config/.deezer-gnome-extension.conf (INI via
// GLib.KeyFile). Shared by extension.js (panel menu) and prefs.js.
// Legacy (GNOME 42–44) module format.

const {GLib} = imports.gi;

var CONFIG_PATH = GLib.build_filenamev([GLib.get_home_dir(), '.config', '.deezer-gnome-extension.conf']);
const GROUP = 'preferences';

var DEFAULTS = {
    shuffle: true,
    playlistRows: 10,
};

var Config = class Config {
    constructor() {
        this._kf = new GLib.KeyFile();
        this.reload();
    }

    reload() {
        this._kf = new GLib.KeyFile();
        try {
            this._kf.load_from_file(CONFIG_PATH, GLib.KeyFileFlags.NONE);
        } catch (_e) {
            // Missing/invalid file → defaults apply.
        }
    }

    // get_* throw (GError) when the group/key is absent → fall back to default.
    _getBool(key, def) {
        try { return this._kf.get_boolean(GROUP, key); } catch (_e) { return def; }
    }

    _getInt(key, def) {
        try { return this._kf.get_integer(GROUP, key); } catch (_e) { return def; }
    }

    _save() {
        try {
            GLib.mkdir_with_parents(GLib.path_get_dirname(CONFIG_PATH), 0o755);
            this._kf.save_to_file(CONFIG_PATH);
        } catch (e) {
            log(`[deezer-ext] could not save config: ${e}`);
        }
    }

    get shuffle() { return this._getBool('shuffle', DEFAULTS.shuffle); }
    set shuffle(v) { this._kf.set_boolean(GROUP, 'shuffle', !!v); this._save(); }

    get playlistRows() { return Math.max(1, this._getInt('playlist_rows', DEFAULTS.playlistRows)); }
    set playlistRows(n) {
        this._kf.set_integer(GROUP, 'playlist_rows', Math.max(1, Number(n) || DEFAULTS.playlistRows));
        this._save();
    }
};
