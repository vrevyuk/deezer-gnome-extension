#!/usr/bin/env -S gjs -m

// deezer-player-helper — GTK3 + WebKit2GTK 4.1 process that embeds the real
// Deezer web player (https://www.deezer.com) in a hidden WebView and exposes
// Play/Pause/Next/etc + login/playlists over D-Bus.
//
// No Deezer developer app, app_id, or OAuth is involved: the user signs into
// deezer.com once inside this WebView, the session cookie persists on disk, and
// helper/deezer-content.js drives the page the same way the site's own JS does.
//
// Spawned by the GNOME Shell extension on enable(); killed on disable().
// Set DEEZER_HELPER_DEBUG=1 to make the window visible at startup.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk?version=3.0';
import WebKit2 from 'gi://WebKit2?version=4.1';
import Soup from 'gi://Soup?version=3.0';
import system from 'system';

const BUS_NAME = 'org.gnome.shell.extensions.Deezer.PlayerHelper';
const OBJECT_PATH = '/org/gnome/shell/extensions/Deezer/PlayerHelper';
const DEEZER_URL = 'https://www.deezer.com';
const SETTINGS_SCHEMA_ID = 'org.gnome.shell.extensions.deezer';

// Deezer's personalized Flow + its moods. The `id` is the `config_id` passed to
// radio.getUserRadio; the `title` is Deezer's own label. Sourced from the live
// /flow page's flow grid (the genre-* flows are intentionally omitted).
const FLOWS = [
    {id: 'default',     title: 'Flow'},
    {id: 'happy',       title: 'Happy'},
    {id: 'motivation',  title: 'Workout'},
    {id: 'chill',       title: 'Chill'},
    {id: 'discovery',   title: 'Discovery'},
    {id: 'party',       title: 'Party'},
    {id: 'focus',       title: 'Focus'},
    {id: 'melancholy',  title: 'Sad'},
    {id: 'you_and_me',  title: 'Love'},
];

const helperDir = GLib.path_get_dirname(system.programInvocationName);
const dbusXmlPath = GLib.build_filenamev([helperDir, 'org.gnome.shell.extensions.Deezer.PlayerHelper.xml']);
const contentScriptPath = GLib.build_filenamev([helperDir, 'deezer-content.js']);

const decoder = new TextDecoder();
const [, dbusXmlBytes] = GLib.file_get_contents(dbusXmlPath);
const dbusXmlStr = decoder.decode(dbusXmlBytes);
const [, contentBytes] = GLib.file_get_contents(contentScriptPath);
const contentScriptSrc = decoder.decode(contentBytes);

const DEBUG = GLib.getenv('DEEZER_HELPER_DEBUG') === '1';

// ---------------------------------------------------------------------------
// PlayerHelper — D-Bus service + WebKit driver.
// ---------------------------------------------------------------------------

class PlayerHelper {
    constructor(app) {
        this._app = app;
        this._settings = this._openSettings();
        this._loggedIn = false;
        this._user = null;
        this._avatarPath = '';
        this._currentTrack = null;
        this._state = 'stopped';
        this._ready = false;
        this._readyEmitted = false;
        this._rpcId = 0;
        this._rpcPromises = new Map();
        this._positions = {};
        this._shuffle = true;
        this._favorite = false;
        this._favoriteKnown = false;
        this._currentPlaylistId = '';
        this._currentFlowId = '';
        this._progress = 0;
        // The user's last explicitly-chosen context — {type:'playlist'|'flow', id}.
        // Recorded ONLY on PlayPlaylistTrack/PlayFlow, never from passive playback,
        // so the web player's auto-loaded default playlist can't overwrite it.
        this._lastContext = null;
        this._restoreContext = null;   // snapshot of _lastContext, taken at load
        this._restoreIndex = 0;
        this._restored = false;

        this._buildWebContext();
        this._loadState();
        this._buildWindow();
        this._buildWebView();
        this._registerDBus();

        if (DEBUG) this._presentWindow();
    }

    // Persisted playback state: per-playlist last-played track index plus the
    // user's last-chosen context (cued on the next startup). Reads the current
    // {positions, last:{type,id}} format and the legacy flat {playlistId: index}.
    _loadState() {
        let data = null;
        try {
            if (this._positionsPath && GLib.file_test(this._positionsPath, GLib.FileTest.EXISTS)) {
                const [ok, bytes] = GLib.file_get_contents(this._positionsPath);
                if (ok) data = JSON.parse(decoder.decode(bytes));
            }
        } catch (e) {
            log(`[deezer-helper] could not load state: ${e}`);
        }
        this._positions = {};
        this._lastContext = null;
        if (data && typeof data === 'object' && data.positions && typeof data.positions === 'object') {
            this._positions = data.positions;
            if (data.last && data.last.id) {
                this._lastContext = {type: String(data.last.type || 'playlist'), id: String(data.last.id)};
            }
            // An older `lastPlaylistId` field is intentionally ignored: it was
            // recorded from passive playback (incl. the auto-loaded default) and
            // is unreliable. The next user-initiated play repopulates `last`.
        } else if (data && typeof data === 'object') {
            this._positions = data;            // legacy flat {playlistId: index}
        }
        this._restoreContext = this._lastContext;
        this._restoreIndex = (this._lastContext && this._lastContext.type === 'playlist')
            ? (Number(this._positions[this._lastContext.id]) || 0) : 0;
    }

    _saveState() {
        try {
            GLib.file_set_contents(this._positionsPath, JSON.stringify({
                positions: this._positions,
                last: this._lastContext || null,
            }));
        } catch (e) {
            log(`[deezer-helper] could not save state: ${e}`);
        }
    }

    _openSettings() {
        try {
            const src = Gio.SettingsSchemaSource.get_default();
            if (src && src.lookup(SETTINGS_SCHEMA_ID, true)) {
                return new Gio.Settings({schema_id: SETTINGS_SCHEMA_ID});
            }
            const extSchemaDir = GLib.build_filenamev([helperDir, '..', 'schemas']);
            if (GLib.file_test(GLib.build_filenamev([extSchemaDir, 'gschemas.compiled']), GLib.FileTest.EXISTS)) {
                const customSrc = Gio.SettingsSchemaSource.new_from_directory(extSchemaDir, src, false);
                const schema = customSrc.lookup(SETTINGS_SCHEMA_ID, false);
                if (schema) return new Gio.Settings({settings_schema: schema});
            }
        } catch (e) {
            log(`[deezer-helper] could not open settings: ${e}`);
        }
        return null;
    }

    _buildWebContext() {
        const dataDir = GLib.build_filenamev([GLib.get_user_data_dir(), 'deezer-gnome-extension', 'webkit-data']);
        const cacheDir = GLib.build_filenamev([GLib.get_user_cache_dir(), 'deezer-gnome-extension', 'webkit-cache']);
        this._avatarDir = GLib.build_filenamev([GLib.get_user_cache_dir(), 'deezer-gnome-extension', 'avatars']);
        this._positionsPath = GLib.build_filenamev([GLib.get_user_data_dir(), 'deezer-gnome-extension', 'positions.json']);
        GLib.mkdir_with_parents(dataDir, 0o700);
        GLib.mkdir_with_parents(cacheDir, 0o700);
        GLib.mkdir_with_parents(this._avatarDir, 0o700);

        this._dataManager = new WebKit2.WebsiteDataManager({
            base_data_directory: dataDir,
            base_cache_directory: cacheDir,
        });
        this._webContext = WebKit2.WebContext.new_with_website_data_manager(this._dataManager);

        const cookies = this._webContext.get_cookie_manager();
        cookies.set_persistent_storage(
            GLib.build_filenamev([dataDir, 'cookies.sqlite']),
            WebKit2.CookiePersistentStorage.SQLITE
        );
    }

    _buildWindow() {
        this._window = new Gtk.Window({
            title: 'Deezer',
            default_width: 980,
            default_height: 720,
            type: Gtk.WindowType.TOPLEVEL,
        });
        // Hide instead of destroy when the user closes it (e.g. after login).
        this._window.connect('delete-event', () => {
            this._window.hide();
            return true;
        });
    }

    _buildWebView() {
        this._ucm = new WebKit2.UserContentManager();
        this._ucm.register_script_message_handler('deezerBridge');
        this._ucm.connect('script-message-received::deezerBridge', (_ucm, jsResult) => {
            this._handleBridgeMessage(jsResult);
        });

        // Inject the content script into every page at DOCUMENT_END (main world,
        // so it can read window.__DZR_APP_STATE__ / window.dzPlayer).
        const userScript = WebKit2.UserScript.new(
            contentScriptSrc,
            WebKit2.UserContentInjectedFrames.TOP_FRAME,
            WebKit2.UserScriptInjectionTime.END,
            null,
            null
        );
        this._ucm.add_script(userScript);

        // Allow autoplay: our Play comes over D-Bus, not an in-page click, so
        // WebKit's default user-gesture requirement rejects it (NotAllowedError).
        const policies = new WebKit2.WebsitePolicies({autoplay: WebKit2.AutoplayPolicy.ALLOW});
        this._webView = new WebKit2.WebView({
            user_content_manager: this._ucm,
            web_context: this._webContext,
            website_policies: policies,
        });

        this._window.add(this._webView);
        this._webView.show();

        // Deezer streams audio through MediaSource Extensions and protects it
        // with Encrypted Media Extensions — both are OFF by default in
        // WebKitGTK, so playback fails with "An error occurred" until enabled.
        const settings = this._webView.get_settings();
        if (settings.set_enable_mediasource) settings.set_enable_mediasource(true);
        if (settings.set_enable_encrypted_media) settings.set_enable_encrypted_media(true);
        if (settings.set_enable_media_capabilities) settings.set_enable_media_capabilities(true);
        if (settings.set_enable_webaudio) settings.set_enable_webaudio(true);
        // Our transport commands arrive over D-Bus, not from an in-page click,
        // so playback must be allowed without a user gesture.
        if (settings.set_media_playback_requires_user_gesture) {
            settings.set_media_playback_requires_user_gesture(false);
        }
        if (DEBUG && settings.set_enable_write_console_messages_to_stdout) {
            settings.set_enable_write_console_messages_to_stdout(true);
        }

        // Keep popups (rare) inside the same view.
        this._webView.connect('create', (_view, navAction) => {
            const req = navAction.get_request();
            if (req && req.get_uri()) this._webView.load_uri(req.get_uri());
            return null;
        });

        this._webView.load_uri(DEEZER_URL);
    }

    _presentWindow() {
        this._window.show_all();
        this._window.present();
    }

    // -----------------------------------------------------------------------
    // Bridge messages from the injected content script.
    // -----------------------------------------------------------------------
    _handleBridgeMessage(jsResult) {
        let raw = null;
        try {
            const jsValue = (jsResult && typeof jsResult.get_js_value === 'function')
                ? jsResult.get_js_value()
                : jsResult;
            if (jsValue && typeof jsValue.to_string === 'function') raw = jsValue.to_string();
            else if (jsValue && typeof jsValue.to_json === 'function') raw = jsValue.to_json(0);
            else raw = String(jsValue);
        } catch (e) {
            log(`[deezer-helper] could not decode bridge payload: ${e}`);
            return;
        }
        let payload;
        try { payload = JSON.parse(raw); } catch (e) {
            log(`[deezer-helper] bad bridge payload (not JSON): ${e}`);
            return;
        }

        switch (payload.kind) {
            case 'ready':
                this._ready = true;
                if (!this._readyEmitted) {
                    this._readyEmitted = true;
                    this._emit('Ready', null);
                }
                this._maybeRestore();
                break;
            case 'login_state':
                this._onLoginState(!!payload.loggedIn, payload.user || null);
                break;
            case 'track':
                this._currentTrack = payload.track || null;
                if (this._currentTrack) {
                    this._emit('TrackChanged', new GLib.Variant('(a{sv})', [this._trackToVariantDict(this._currentTrack)]));
                }
                break;
            case 'state':
                this._state = payload.state || 'stopped';
                this._emit('PlaybackStateChanged', new GLib.Variant('(s)', [this._state]));
                break;
            case 'position':
                if (payload.playlistId && typeof payload.index === 'number') {
                    // Per-playlist resume index + now-playing marker only. The
                    // last-chosen context is recorded on user action, not here, so
                    // the auto-loaded default playlist doesn't become "last played".
                    this._positions[String(payload.playlistId)] = payload.index;
                    this._currentPlaylistId = String(payload.playlistId);
                    this._saveState();
                }
                break;
            case 'favorite':
                this._favorite = !!payload.favorite;
                this._favoriteKnown = !!payload.known;
                this._emit('FavoriteChanged', new GLib.Variant('(b)', [this._favorite]));
                break;
            case 'progress': {
                let pct = Number(payload.percent);
                if (!isFinite(pct)) pct = 0;
                this._progress = Math.max(0, Math.min(1, pct));
                this._emit('ProgressChanged', new GLib.Variant('(d)', [this._progress]));
                break;
            }
            case 'flow':
                this._currentFlowId = String(payload.flowId || '');
                // A flow and a playlist can't both be the current context.
                if (this._currentFlowId) this._currentPlaylistId = '';
                break;
            case 'rpc_result': {
                const handler = this._rpcPromises.get(payload.id);
                if (handler) {
                    this._rpcPromises.delete(payload.id);
                    if (payload.ok) handler.resolve(payload.value);
                    else handler.reject(new Error(payload.error || 'rpc failed'));
                }
                break;
            }
            default:
                log(`[deezer-helper] unknown bridge message kind: ${payload.kind}`);
        }
    }

    _onLoginState(loggedIn, user) {
        const wasLoggedIn = this._loggedIn;
        this._loggedIn = loggedIn;
        this._user = loggedIn ? user : null;

        if (!loggedIn) {
            this._avatarPath = '';
        } else if (user && user.avatarUrl) {
            this._fetchAvatar(user.avatarUrl);
        }

        // Always emit so the panel updates the auth button promptly.
        if (loggedIn !== wasLoggedIn || loggedIn) {
            this._emit('LoginStateChanged', new GLib.Variant('(b)', [loggedIn]));
        }

        this._maybeRestore();
    }

    // Once per session, when the player is ready and the user is signed in, cue
    // (paused) the playlist or flow the user last chose — the embedded web player
    // otherwise loads its own default playlist. Uses the snapshot taken at load.
    _maybeRestore() {
        if (this._restored || !this._ready || !this._loggedIn) return;
        const ctx = this._restoreContext;
        if (!ctx || !ctx.id) { this._restored = true; return; }
        this._restored = true;
        if (ctx.type === 'flow') {
            this._runJS(`window.dzBridge && window.dzBridge.cueFlow(${JSON.stringify(ctx.id)});`);
        } else {
            const idx = Number(this._restoreIndex) || 0;
            this._runJS(`window.dzBridge && window.dzBridge.cuePlaylistTrack(${JSON.stringify(ctx.id)}, ${idx});`);
        }
    }

    // Download the avatar to a per-hash cache file so the panel can show it.
    // The CDN image is public, so no cookies/auth are needed for this GET.
    _fetchAvatar(url) {
        const fname = `avatar-${GLib.compute_checksum_for_string(GLib.ChecksumType.MD5, url, -1)}.jpg`;
        const dest = GLib.build_filenamev([this._avatarDir, fname]);

        if (GLib.file_test(dest, GLib.FileTest.EXISTS)) {
            this._avatarPath = dest;
            this._emit('LoginStateChanged', new GLib.Variant('(b)', [this._loggedIn]));
            return;
        }

        const session = new Soup.Session();
        const msg = Soup.Message.new('GET', url);
        session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, null, (sess, res) => {
            try {
                const bytes = sess.send_and_read_finish(res);
                if (!bytes || msg.get_status() !== Soup.Status.OK) {
                    log(`[deezer-helper] avatar fetch failed: HTTP ${msg.get_status()}`);
                    return;
                }
                const data = bytes.get_data();
                if (!data || data.length === 0) return;
                GLib.file_set_contents(dest, data);
                this._avatarPath = dest;
                // Re-emit so the panel re-queries GetStatus and picks up the image.
                this._emit('LoginStateChanged', new GLib.Variant('(b)', [this._loggedIn]));
            } catch (e) {
                log(`[deezer-helper] avatar download error: ${e}`);
            }
        });
    }

    _trackToVariantDict(t) {
        return {
            id: GLib.Variant.new_string(String(t.id || '')),
            title: GLib.Variant.new_string(String(t.title || '')),
            artist: GLib.Variant.new_string(String(t.artist || '')),
            album: GLib.Variant.new_string(String(t.album || '')),
            artworkUrl: GLib.Variant.new_string(String(t.artworkUrl || '')),
            duration: GLib.Variant.new_int32(Number(t.duration) || 0),
        };
    }

    // -----------------------------------------------------------------------
    // Running JS in the WebView.
    // -----------------------------------------------------------------------
    _runJS(script) {
        this._webView.run_javascript(script, null, (view, result) => {
            try { view.run_javascript_finish(result); } catch (e) {
                log(`[deezer-helper] JS eval failed: ${e}`);
            }
        });
    }

    // Invoke an async window.dzBridge method that resolves via rpc_result.
    _invokeAsync(method, extraArgsJson) {
        const id = ++this._rpcId;
        const tail = extraArgsJson ? `, ${extraArgsJson}` : '';
        const script = `window.dzBridge && window.dzBridge.${method}(${id}${tail});`;
        return new Promise((resolve, reject) => {
            this._rpcPromises.set(id, {resolve, reject});
            this._runJS(script);
            GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 15, () => {
                if (this._rpcPromises.has(id)) {
                    this._rpcPromises.delete(id);
                    reject(new Error('rpc timeout'));
                }
                return GLib.SOURCE_REMOVE;
            });
        });
    }

    // -----------------------------------------------------------------------
    // D-Bus service.
    // -----------------------------------------------------------------------
    _registerDBus() {
        this._exported = Gio.DBusExportedObject.wrapJSObject(dbusXmlStr, this);
        this._ownerId = Gio.bus_own_name(
            Gio.BusType.SESSION,
            BUS_NAME,
            Gio.BusNameOwnerFlags.NONE,
            (connection) => {
                try {
                    this._exported.export(connection, OBJECT_PATH);
                    log(`[deezer-helper] D-Bus exported at ${OBJECT_PATH}`);
                } catch (e) {
                    log(`[deezer-helper] export failed: ${e}`);
                }
            },
            null,
            () => log(`[deezer-helper] could not acquire bus name ${BUS_NAME}`)
        );
    }

    _emit(signalName, parametersVariant) {
        try {
            this._exported.emit_signal(signalName, parametersVariant);
        } catch (e) {
            log(`[deezer-helper] emit_signal ${signalName} failed: ${e}`);
        }
    }

    // -----------------------------------------------------------------------
    // D-Bus method implementations.
    // -----------------------------------------------------------------------

    // Kept for backward compatibility with the extension's bridge contract.
    // The web-player approach needs no app_id, so this is a no-op.
    Init(_appId) { /* no-op */ }

    Login() {
        // Present the window so the user can sign into deezer.com. The content
        // script reports login_state once the session is established.
        this._presentWindow();
    }

    Logout() {
        const cookies = this._webContext.get_cookie_manager();
        for (const host of ['deezer.com', 'www.deezer.com', '.deezer.com']) {
            try { cookies.delete_cookies_for_domain(host); } catch (_e) { /* ignore */ }
        }
        this._loggedIn = false;
        this._user = null;
        this._avatarPath = '';
        this._emit('LoginStateChanged', new GLib.Variant('(b)', [false]));
        this._webView.load_uri(DEEZER_URL);
    }

    Play()     { this._runJS('window.dzBridge && window.dzBridge.play();'); }
    Pause()    { this._runJS('window.dzBridge && window.dzBridge.pause();'); }
    Stop()     { this._runJS('window.dzBridge && window.dzBridge.stop();'); }
    Next()     { this._runJS('window.dzBridge && window.dzBridge.next();'); }
    Previous() { this._runJS('window.dzBridge && window.dzBridge.prev();'); }

    PlayPlaylistTrack(playlistId, index) {
        const pid = String(playlistId || '');
        const idx = Number(index) || 0;
        // User-initiated → this is the context to resume next startup.
        this._lastContext = {type: 'playlist', id: pid};
        if (pid) this._positions[pid] = idx;
        this._saveState();
        this._runJS(`window.dzBridge && window.dzBridge.playPlaylistTrack(${JSON.stringify(pid)}, ${idx}, ${this._shuffle ? 'true' : 'false'});`);
    }

    // The static Flow catalog (no auth needed to list; playing one needs login).
    GetFlows() {
        return FLOWS.map((f) => ({
            id: GLib.Variant.new_string(f.id),
            title: GLib.Variant.new_string(f.title),
        }));
    }

    PlayFlow(configId) {
        const cfg = String(configId || 'default');
        // User-initiated → this is the context to resume next startup.
        this._lastContext = {type: 'flow', id: cfg};
        this._saveState();
        this._runJS(`window.dzBridge && window.dzBridge.playFlow(${JSON.stringify(cfg)});`);
    }

    SetShuffle(enabled) {
        this._shuffle = !!enabled;
        this._runJS(`window.dzBridge && window.dzBridge.setShuffle(${this._shuffle ? 'true' : 'false'});`);
    }

    ToggleFavorite() {
        this._runJS('window.dzBridge && window.dzBridge.toggleFavorite();');
    }

    SetVolume(v) {
        const clamped = Math.max(0, Math.min(1, Number(v) || 0));
        if (this._settings) this._settings.set_double('last-volume', clamped);
        this._runJS(`window.dzBridge && window.dzBridge.setVolume(${clamped});`);
    }

    _playlistVariant(p) {
        const id = String(p.id || '');
        return {
            id: GLib.Variant.new_string(id),
            title: GLib.Variant.new_string(String(p.title || '')),
            nb_tracks: GLib.Variant.new_int32(Number(p.nb_tracks) || 0),
            creator: GLib.Variant.new_string(String(p.creator || '')),
            last_index: GLib.Variant.new_int32(Number(this._positions[id]) || 0),
        };
    }

    // GET public JSON (no auth, no cookies) via Soup.
    _httpGetJson(url) {
        return new Promise((resolve, reject) => {
            const session = new Soup.Session();
            const msg = Soup.Message.new('GET', url);
            session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, null, (sess, res) => {
                try {
                    const bytes = sess.send_and_read_finish(res);
                    if (!bytes || msg.get_status() !== Soup.Status.OK) {
                        reject(new Error(`HTTP ${msg.get_status()}`));
                        return;
                    }
                    resolve(JSON.parse(decoder.decode(bytes.get_data())));
                } catch (e) { reject(e); }
            });
        });
    }

    async _collectPlaylists() {
        // Signed in: fetch the user's own library through the page's session
        // (gw-light authenticates with the deezer.com cookies).
        if (this._loggedIn) {
            try {
                const list = await this._invokeAsync('getPlaylists');
                if (Array.isArray(list) && list.length) return list.map((p) => this._playlistVariant(p));
            } catch (e) {
                log(`[deezer-helper] user playlists failed, falling back to charts: ${e}`);
            }
        }
        // Signed out (or empty library): Deezer's public chart playlists, which
        // the open REST API serves without any authentication.
        const data = await this._httpGetJson('https://api.deezer.com/chart/0/playlists?limit=40');
        const items = (data && data.data) ? data.data : [];
        return items.map((p) => this._playlistVariant({
            id: p.id,
            title: p.title,
            nb_tracks: p.nb_tracks,
            creator: (p.user && p.user.name) ? p.user.name : 'Deezer',
        }));
    }

    // Async D-Bus method: GJS calls the `<Name>Async` variant with the params
    // tuple + a Gio.DBusMethodInvocation, and waits for us to return a value.
    // (A plain method returning a Promise is NOT awaited, so the suffix matters.)
    GetPlaylistsAsync(_params, invocation) {
        this._collectPlaylists().then((arr) => {
            invocation.return_value(new GLib.Variant('(aa{sv})', [arr]));
        }).catch((e) => {
            log(`[deezer-helper] GetPlaylists failed: ${e}`);
            invocation.return_value(new GLib.Variant('(aa{sv})', [[]]));
        });
    }

    _trackListVariant(t) {
        return {
            id: GLib.Variant.new_string(String(t.id || '')),
            title: GLib.Variant.new_string(String(t.title || '')),
            artist: GLib.Variant.new_string(String(t.artist || '')),
            duration: GLib.Variant.new_int32(Number(t.duration) || 0),
        };
    }

    GetPlaylistTracksAsync(params, invocation) {
        // GJS hands async methods the parameters already unpacked as a JS array.
        const playlistId = Array.isArray(params) ? params[0] : params;
        const argJson = JSON.stringify(String(playlistId || ''));
        this._invokeAsync('getPlaylistTracks', argJson).then((list) => {
            const arr = Array.isArray(list) ? list.map((t) => this._trackListVariant(t)) : [];
            invocation.return_value(new GLib.Variant('(aa{sv})', [arr]));
        }).catch((e) => {
            log(`[deezer-helper] GetPlaylistTracks failed: ${e}`);
            invocation.return_value(new GLib.Variant('(aa{sv})', [[]]));
        });
    }

    GetStatus() {
        const dict = {
            loggedIn: GLib.Variant.new_boolean(this._loggedIn),
            state: GLib.Variant.new_string(this._state),
            ready: GLib.Variant.new_boolean(this._ready),
            userId: GLib.Variant.new_string(this._user && this._user.id ? String(this._user.id) : ''),
            userName: GLib.Variant.new_string(this._user && this._user.name ? String(this._user.name) : ''),
            avatarPath: GLib.Variant.new_string(this._avatarPath || ''),
            favorite: GLib.Variant.new_boolean(this._favorite),
            favoriteKnown: GLib.Variant.new_boolean(this._favoriteKnown),
            playlistId: GLib.Variant.new_string(this._currentPlaylistId || ''),
            flowId: GLib.Variant.new_string(this._currentFlowId || ''),
            progress: GLib.Variant.new_double(this._progress || 0),
        };
        if (this._currentTrack) {
            dict.track = new GLib.Variant('a{sv}', this._trackToVariantDict(this._currentTrack));
        }
        return dict;
    }
}

// ---------------------------------------------------------------------------
// Entry point.
// ---------------------------------------------------------------------------

const app = new Gtk.Application({
    application_id: 'org.gnome.shell.extensions.Deezer.PlayerHelperApp',
    flags: Gio.ApplicationFlags.NON_UNIQUE,
});

let helper = null;

app.connect('activate', () => {
    if (!helper) {
        helper = new PlayerHelper(app);
        app.hold();
    }
});

app.connect('shutdown', () => {
    log('[deezer-helper] shutting down');
});

GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, 15 /* SIGTERM */, () => {
    log('[deezer-helper] SIGTERM received');
    app.quit();
    return GLib.SOURCE_REMOVE;
});

app.run([system.programInvocationName, ...system.programArgs]);
