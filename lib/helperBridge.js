// Async wrapper around the D-Bus interface exposed by deezer-player-helper.
// Used by extension.js to drive the helper.
// Legacy (GNOME 42–44) module format.

const {Gio} = imports.gi;

var BUS_NAME = 'org.gnome.shell.extensions.Deezer.PlayerHelper';
var OBJECT_PATH = '/org/gnome/shell/extensions/Deezer/PlayerHelper';
var INTERFACE_NAME = 'org.gnome.shell.extensions.Deezer.PlayerHelper';

const INTERFACE_XML = `
<node>
  <interface name="${INTERFACE_NAME}">
    <method name="Init"><arg type="s" name="app_id" direction="in"/></method>
    <method name="Login"/>
    <method name="Logout"/>
    <method name="Play"/>
    <method name="Pause"/>
    <method name="Stop"/>
    <method name="Next"/>
    <method name="Previous"/>
    <method name="PlayPlaylistTrack"><arg type="s" name="playlist_id" direction="in"/><arg type="i" name="index" direction="in"/></method>
    <method name="GetPlaylists"><arg type="aa{sv}" name="playlists" direction="out"/></method>
    <method name="GetFlows"><arg type="aa{sv}" name="flows" direction="out"/></method>
    <method name="PlayFlow"><arg type="s" name="config_id" direction="in"/></method>
    <method name="GetPlaylistTracks"><arg type="s" name="playlist_id" direction="in"/><arg type="aa{sv}" name="tracks" direction="out"/></method>
    <method name="GetStatus"><arg type="a{sv}" name="status" direction="out"/></method>
    <method name="SetVolume"><arg type="d" name="volume" direction="in"/></method>
    <method name="SetShuffle"><arg type="b" name="enabled" direction="in"/></method>
    <method name="ToggleFavorite"/>
    <signal name="TrackChanged"><arg type="a{sv}" name="track"/></signal>
    <signal name="PlaybackStateChanged"><arg type="s" name="state"/></signal>
    <signal name="LoginStateChanged"><arg type="b" name="logged_in"/></signal>
    <signal name="FavoriteChanged"><arg type="b" name="favorite"/></signal>
    <signal name="ProgressChanged"><arg type="d" name="percent"/></signal>
    <signal name="Ready"/>
  </interface>
</node>`;

const HelperProxy = Gio.DBusProxy.makeProxyWrapper(INTERFACE_XML);

var HelperBridge = class HelperBridge {
    constructor() {
        this._proxy = null;
        this._watchId = 0;
        this._signalIds = [];
        this._listeners = {
            track: [], state: [], login: [], ready: [], available: [], favorite: [], progress: [],
        };
    }

    /** Resolves when the helper bus name appears. */
    waitForHelper() {
        return new Promise((resolve) => {
            this._watchId = Gio.bus_watch_name(
                Gio.BusType.SESSION,
                BUS_NAME,
                Gio.BusNameWatcherFlags.NONE,
                () => {
                    if (!this._proxy) this._attach().then(resolve).catch(() => resolve());
                    else resolve();
                },
                () => {
                    if (this._proxy) {
                        this._detachSignals();
                        this._proxy = null;
                        this._notify('available', false);
                    }
                }
            );
        });
    }

    _attach() {
        return new Promise((resolve) => {
            this._proxy = new HelperProxy(Gio.DBus.session, BUS_NAME, OBJECT_PATH);
            this._signalIds.push(this._proxy.connectSignal('TrackChanged', (_p, _s, [trackVariant]) => {
                this._notify('track', unpackDict(trackVariant));
            }));
            this._signalIds.push(this._proxy.connectSignal('PlaybackStateChanged', (_p, _s, [state]) => {
                this._notify('state', state);
            }));
            this._signalIds.push(this._proxy.connectSignal('LoginStateChanged', (_p, _s, [loggedIn]) => {
                this._notify('login', loggedIn);
            }));
            this._signalIds.push(this._proxy.connectSignal('FavoriteChanged', (_p, _s, [favorite]) => {
                this._notify('favorite', favorite);
            }));
            this._signalIds.push(this._proxy.connectSignal('ProgressChanged', (_p, _s, [percent]) => {
                this._notify('progress', percent);
            }));
            this._signalIds.push(this._proxy.connectSignal('Ready', () => this._notify('ready')));
            this._notify('available', true);
            resolve();
        });
    }

    _detachSignals() {
        if (!this._proxy) return;
        for (const id of this._signalIds) {
            try { this._proxy.disconnectSignal(id); } catch (_e) { /* ignore */ }
        }
        this._signalIds = [];
    }

    on(event, fn) {
        if (this._listeners[event]) this._listeners[event].push(fn);
    }

    _notify(event, ...args) {
        for (const fn of (this._listeners[event] || [])) {
            try { fn(...args); } catch (e) { log(`[deezer-ext] listener for ${event} threw: ${e}`); }
        }
    }

    isReady() { return !!this._proxy; }

    init(appId)      { return this._call('InitRemote', [appId]); }
    login()          { return this._call('LoginRemote', []); }
    logout()         { return this._call('LogoutRemote', []); }
    play()           { return this._call('PlayRemote', []); }
    pause()          { return this._call('PauseRemote', []); }
    stop()           { return this._call('StopRemote', []); }
    next()           { return this._call('NextRemote', []); }
    previous()       { return this._call('PreviousRemote', []); }
    playPlaylistTrack(id, index) { return this._call('PlayPlaylistTrackRemote', [String(id), Number(index) || 0]); }
    playFlow(configId)           { return this._call('PlayFlowRemote', [String(configId || 'default')]); }
    setVolume(v)                 { return this._call('SetVolumeRemote', [Number(v)]); }
    setShuffle(on)               { return this._call('SetShuffleRemote', [!!on]); }
    toggleFavorite()             { return this._call('ToggleFavoriteRemote', []); }

    getPlaylists() {
        if (!this._proxy) return Promise.resolve([]);
        return new Promise((resolve) => {
            this._proxy.GetPlaylistsRemote((result, err) => {
                if (err) { log(`[deezer-ext] getPlaylists failed: ${err}`); resolve([]); return; }
                const arr = result && result[0] ? result[0] : [];
                resolve(arr.map(unpackDict));
            });
        });
    }

    getFlows() {
        if (!this._proxy) return Promise.resolve([]);
        return new Promise((resolve) => {
            this._proxy.GetFlowsRemote((result, err) => {
                if (err) { log(`[deezer-ext] getFlows failed: ${err}`); resolve([]); return; }
                const arr = result && result[0] ? result[0] : [];
                resolve(arr.map(unpackDict));
            });
        });
    }

    getPlaylistTracks(id) {
        if (!this._proxy) return Promise.resolve([]);
        return new Promise((resolve) => {
            this._proxy.GetPlaylistTracksRemote(String(id), (result, err) => {
                if (err) { log(`[deezer-ext] getPlaylistTracks failed: ${err}`); resolve([]); return; }
                const arr = result && result[0] ? result[0] : [];
                resolve(arr.map(unpackDict));
            });
        });
    }

    getStatus() {
        if (!this._proxy) return Promise.resolve(null);
        return new Promise((resolve) => {
            this._proxy.GetStatusRemote((result, err) => {
                if (err) { log(`[deezer-ext] getStatus failed: ${err}`); resolve(null); return; }
                resolve(unpackDict(result && result[0]));
            });
        });
    }

    _call(remoteName, args) {
        if (!this._proxy) return Promise.resolve(undefined);
        const fn = this._proxy[remoteName];
        if (typeof fn !== 'function') {
            log(`[deezer-ext] no such proxy method ${remoteName}`);
            return Promise.resolve(undefined);
        }
        return new Promise((resolve) => {
            try {
                fn.call(this._proxy, ...args, (result, err) => {
                    if (err) log(`[deezer-ext] ${remoteName} returned error: ${err}`);
                    resolve(result);
                });
            } catch (e) {
                log(`[deezer-ext] ${remoteName} threw: ${e}`);
                resolve(undefined);
            }
        });
    }

    destroy() {
        this._detachSignals();
        if (this._watchId) {
            Gio.bus_unwatch_name(this._watchId);
            this._watchId = 0;
        }
        this._proxy = null;
        for (const k of Object.keys(this._listeners)) this._listeners[k] = [];
    }
};

// Recursively unwrap GVariants. deep_unpack() only peels one level, so nested
// a{sv} values (e.g. the `track` dict inside GetStatus) stay wrapped as
// GLib.Variant and would stringify to '[object variant of type "s"]'.
function fullUnpack(value) {
    if (value && typeof value.deep_unpack === 'function') {
        return fullUnpack(value.deep_unpack());
    }
    if (Array.isArray(value)) {
        return value.map(fullUnpack);
    }
    if (value && typeof value === 'object') {
        const out = {};
        for (const k in value) out[k] = fullUnpack(value[k]);
        return out;
    }
    return value;
}

function unpackDict(variantDict) {
    if (!variantDict) return {};
    const inner = (typeof variantDict.deep_unpack === 'function')
        ? variantDict.deep_unpack()
        : variantDict;
    const out = {};
    for (const k in inner) out[k] = fullUnpack(inner[k]);
    return out;
}
