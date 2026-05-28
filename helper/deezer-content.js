// Injected into https://www.deezer.com/* at DOCUMENT_END by the helper.
//
// Drives the real Deezer web player the same way the page itself does:
//   - reads login/track/playback state from window.__DZR_APP_STATE__ + window.dzPlayer
//   - controls transport through dzPlayer.control (falls back to clicking DOM buttons)
//   - fetches playlists through the same-origin /ajax/gw-light.php endpoint, which
//     authenticates with the user's own session cookies (no app_id / OAuth needed)
//
// Outbound messages (to the GJS helper, via the deezerBridge handler):
//   {kind: 'ready'}
//   {kind: 'login_state', loggedIn: bool, user: {id, name, avatarUrl}|null}
//   {kind: 'track', track: {id, title, artist, album, artworkUrl, duration}}
//   {kind: 'state', state: 'playing'|'paused'|'stopped'}
//   {kind: 'rpc_result', id: int, ok: bool, value?: any, error?: string}
//
// Inbound: the helper calls window.dzBridge.<method>(...) via run_javascript().

(function () {
    'use strict';

    // All DOM coupling lives here. When Deezer redesigns, only this block moves.
    // data-testid attributes are far more stable than the content-hashed classes.
    var SELECTORS = {
        play: '[data-testid="play_button_player"], [data-testid="player_controls_play"]',
        pause: '[data-testid="pause_button_player"], [data-testid="player_controls_pause"]',
        next: '[data-testid="next_track_button"], [data-testid="player_controls_next"]',
        prev: '[data-testid="prev_track_button"], [data-testid="player_controls_previous"]',
        miniplayer: '[data-testid="miniplayer_container"]',
        love: '[aria-label*="Favorite" i]',          // within miniplayer
        loveFilled: '[data-testid="HeartFilledIcon"]',
    };

    var IMG_CDN = 'https://e-cdns-images.dzcdn.net/images';

    function post(msg) {
        try {
            window.webkit.messageHandlers.deezerBridge.postMessage(JSON.stringify(msg));
        } catch (e) {
            // Not running inside our WebKit (e.g. opened in a normal browser).
        }
    }

    function appState() {
        try { return window.__DZR_APP_STATE__ || null; } catch (e) { return null; }
    }
    function player() {
        try { return window.dzPlayer || null; } catch (e) { return null; }
    }

    function imageUrl(kind, hash, size) {
        if (!hash) return '';
        return IMG_CDN + '/' + kind + '/' + hash + '/' + size + 'x' + size + '-000000-80-0-0.jpg';
    }

    // gw-light CSRF token. __DZR_APP_STATE__.checkForm is only the page-load
    // snapshot; deezer.getUserData returns a fresh one we cache here, so calls
    // keep working after the user logs in without a full page reload.
    var liveToken = '';
    function bootstrapToken() {
        var s = appState();
        if (s && s.checkForm) return s.checkForm;
        var p = player();
        if (p && typeof p.getApiToken === 'function') {
            try { return p.getApiToken(); } catch (e) { /* ignore */ }
        }
        return '';
    }
    function currentToken() { return liveToken || bootstrapToken(); }

    // Last identity learned from getUserData; the playlists call reuses the id.
    var lastUser = {loggedIn: false, id: '', name: '', avatarUrl: ''};

    // The flow currently playing (its Deezer config id), or '' when a playlist
    // or nothing is playing. Set when we start a flow, cleared when a playlist
    // takes over. Lets the menu mark the active flow.
    var currentFlowId = '';

    function currentTrack() {
        var p = player();
        if (!p || typeof p.getCurrentSong !== 'function') return null;
        var s;
        try { s = p.getCurrentSong(); } catch (e) { return null; }
        if (!s || !s.SNG_ID) return null;
        return {
            id: String(s.SNG_ID),
            title: s.SNG_TITLE || '',
            artist: s.ART_NAME || '',
            album: s.ALB_TITLE || '',
            artworkUrl: imageUrl('cover', s.ALB_PICTURE || '', 250),
            duration: Number(s.DURATION || 0),
        };
    }

    function playbackState() {
        var p = player();
        if (!p) return 'stopped';
        try {
            if (typeof p.isPlaying === 'function') return p.isPlaying() ? 'playing' : 'paused';
        } catch (e) { /* ignore */ }
        return 'stopped';
    }

    // Elapsed/total of the current track as a 0..1 fraction (for the panel's
    // progress fill). dzPlayer.getPosition()/getDuration() are in seconds; falls
    // back to the current song's DURATION. null = nothing loaded.
    function playbackProgress() {
        var p = player();
        if (!p || typeof p.getPosition !== 'function') return null;
        var pos, dur;
        try { pos = Number(p.getPosition()); } catch (e) { return null; }
        try { dur = (typeof p.getDuration === 'function') ? Number(p.getDuration()) : NaN; } catch (e) { dur = NaN; }
        if (!isFinite(dur) || dur <= 0) {
            var s = (typeof p.getCurrentSong === 'function') ? p.getCurrentSong() : null;
            dur = s ? Number(s.DURATION || 0) : 0;
        }
        if (!isFinite(pos) || pos < 0 || !dur) return null;
        var pct = pos / dur;
        return pct < 0 ? 0 : (pct > 1 ? 1 : pct);
    }

    // The playlist + track index currently playing, if we're inside a playlist
    // context (so the helper can remember where each playlist was left off).
    function currentPlaylistPosition() {
        var p = player();
        if (!p || typeof p.getContext !== 'function' || typeof p.getIndexSong !== 'function') return null;
        var ctx, idx;
        try { ctx = p.getContext(); idx = p.getIndexSong(); } catch (e) { return null; }
        if (!ctx || !ctx.ID || !/playlist/i.test(ctx.TYPE || '')) return null;
        if (typeof idx !== 'number' || idx < 0) return null;
        return {playlistId: String(ctx.ID), index: idx};
    }

    function click(sel) {
        var el = document.querySelector(sel);
        if (el) { el.click(); return true; }
        return false;
    }

    // The footer love button reflects the current track's favorite state.
    function loveButton() {
        var mp = document.querySelector(SELECTORS.miniplayer);
        return mp ? mp.querySelector(SELECTORS.love) : null;
    }

    // true = favorited, false = not, null = unknown (no track / button absent).
    function currentFavorite() {
        var love = loveButton();
        if (!love) return null;
        if (love.querySelector(SELECTORS.loveFilled)) return true;
        return /remove/i.test(love.getAttribute('aria-label') || '');
    }

    // WebKitGTK's MediaSource can decode MP3/AAC but not Deezer's FLAC (lossless),
    // so a lossless account silently fails to play. Force an MP3 quality tier.
    // 'high' is MP3 320 kbps; we drop to 'standard' (128) only if 'high' is refused.
    var qualityForced = false;
    function ensureMp3Quality() {
        var p = player();
        if (!p || !p.control || typeof p.control.setAudioQuality !== 'function') return;
        var q = p.control.getAudioQuality ? p.control.getAudioQuality() : '';
        if (q === 'high' || q === 'standard') { qualityForced = true; return; }
        try { p.control.setAudioQuality('high'); } catch (e) {
            try { p.control.setAudioQuality('standard'); } catch (e2) { /* ignore */ }
        }
        qualityForced = true;
    }

    // Same-origin POST to the internal API; cookies ride along automatically.
    function gwLight(method, args) {
        var url = '/ajax/gw-light.php?method=' + encodeURIComponent(method) +
            '&input=3&api_version=1.0&api_token=' + encodeURIComponent(currentToken());
        return fetch(url, {
            method: 'POST',
            credentials: 'include',
            headers: {'Content-Type': 'text/plain;charset=UTF-8'},
            body: JSON.stringify(args || {}),
        }).then(function (r) { return r.json(); });
    }

    // Live login/identity check against the current session cookies. Tolerant of
    // a stale token: the response carries a fresh checkForm we cache for reuse.
    function refreshUser() {
        return gwLight('deezer.getUserData', {}).then(function (data) {
            var r = data && data.results ? data.results : null;
            if (r && r.checkForm) liveToken = r.checkForm;
            var u = r && r.USER ? r.USER : null;
            if (!u || !u.USER_ID || String(u.USER_ID) === '0') {
                return {loggedIn: false, id: '', name: '', avatarUrl: ''};
            }
            return {
                loggedIn: true,
                id: String(u.USER_ID),
                name: u.BLOG_NAME || u.FIRSTNAME || '',
                avatarUrl: imageUrl('user', u.USER_PICTURE || '', 250),
            };
        }).catch(function () {
            return {loggedIn: false, id: '', name: '', avatarUrl: ''};
        });
    }

    var Bridge = {
        play: function () {
            ensureMp3Quality();
            var p = player();
            if (p && p.control && typeof p.control.play === 'function') {
                try { p.control.play(); return; } catch (e) { /* fall through */ }
            }
            click(SELECTORS.play);
        },
        pause: function () {
            var p = player();
            if (p && p.control && typeof p.control.pause === 'function') {
                try { p.control.pause(); return; } catch (e) { /* fall through */ }
            }
            click(SELECTORS.pause);
        },
        stop: function () {
            var p = player();
            if (p && p.control) {
                try { p.control.pause(); } catch (e) { /* ignore */ }
                try { p.control.seek(0); } catch (e) { /* ignore */ }
            } else {
                click(SELECTORS.pause);
            }
            post({kind: 'state', state: 'stopped'});
        },
        next: function () {
            var p = player();
            if (p && p.control && typeof p.control.nextSong === 'function') {
                try { p.control.nextSong(); return; } catch (e) { /* fall through */ }
            }
            click(SELECTORS.next);
        },
        prev: function () {
            var p = player();
            if (p && p.control && typeof p.control.prevSong === 'function') {
                try { p.control.prevSong(); return; } catch (e) { /* fall through */ }
            }
            click(SELECTORS.prev);
        },
        setVolume: function (v) {
            var p = player();
            var vol = Math.max(0, Math.min(1, Number(v) || 0));
            if (p && p.control && typeof p.control.setVolume === 'function') {
                try { p.control.setVolume(vol); } catch (e) { /* ignore */ }
            }
        },
        setShuffle: function (on) {
            var p = player();
            if (p && p.control && typeof p.control.setShuffle === 'function') {
                try { p.control.setShuffle(!!on); } catch (e) { /* ignore */ }
            }
        },
        toggleFavorite: function () {
            var love = loveButton();
            if (love) love.click();
        },
        // Play track #index of a playlist, queuing the whole playlist so that
        // next/prev continue through it. index 0 plays from the start.
        // Fetches the playlist's songs (session-authenticated) and hands them to
        // dzPlayer.play({data, context, index}) — the same call the SPA uses.
        playPlaylistTrack: function (playlistId, index, shuffle) {
            ensureMp3Quality();
            var p = player();
            if (!p || typeof p.play !== 'function') return;
            currentFlowId = '';
            gwLight('playlist.getSongs', {playlist_id: String(playlistId), nb: 200, start: 0})
                .then(function (data) {
                    var songs = (data && data.results && data.results.data) ? data.results.data : [];
                    if (!songs.length) return;
                    p.play({
                        data: songs,
                        context: {ID: String(playlistId), TYPE: 'playlist_page'},
                        index: Number(index) || 0,
                    });
                    if (p.control && typeof p.control.setShuffle === 'function') {
                        try { p.control.setShuffle(!!shuffle); } catch (e) { /* ignore */ }
                    }
                })
                .catch(function () { /* ignore */ });
        },
        // Start a personalized Flow (the default Flow or one of its moods).
        // configId is a Deezer flow id, e.g. 'default', 'happy', 'chill'.
        // radio.getUserRadio returns gw-format songs (same shape as
        // playlist.getSongs), which we hand to dzPlayer.play just like a playlist.
        playFlow: function (configId) {
            ensureMp3Quality();
            var p = player();
            if (!p || typeof p.play !== 'function') return;
            var cfg = String(configId || 'default');
            var uid = lastUser.id || '';
            gwLight('radio.getUserRadio', {user_id: uid, config_id: cfg})
                .then(function (data) {
                    var songs = (data && data.results && data.results.data) ? data.results.data : [];
                    if (!songs.length) return;
                    p.play({
                        data: songs,
                        context: {ID: cfg, TYPE: 'radio'},
                        index: 0,
                    });
                    currentFlowId = cfg;
                })
                .catch(function () { /* ignore */ });
        },
        // Restore a playlist on startup without playing it: queue the songs and
        // position at `index`, then immediately pause so signing in doesn't blast
        // audio. The track is cued at its start (no mid-track seek). A second,
        // delayed pause catches dzPlayer.play()'s async start.
        cuePlaylistTrack: function (playlistId, index) {
            var p = player();
            if (!p || typeof p.play !== 'function') return;
            currentFlowId = '';
            gwLight('playlist.getSongs', {playlist_id: String(playlistId), nb: 200, start: 0})
                .then(function (data) {
                    var songs = (data && data.results && data.results.data) ? data.results.data : [];
                    if (!songs.length) return;
                    p.play({
                        data: songs,
                        context: {ID: String(playlistId), TYPE: 'playlist_page'},
                        index: Number(index) || 0,
                    });
                    function pause() {
                        if (p.control && typeof p.control.pause === 'function') {
                            try { p.control.pause(); } catch (e) { /* ignore */ }
                        }
                    }
                    pause();
                    setTimeout(pause, 400);
                })
                .catch(function () { /* ignore */ });
        },
        // Restore a flow on startup without auto-playing: start it, then pause.
        // Mirrors playFlow + the cue pause from cuePlaylistTrack.
        cueFlow: function (configId) {
            var p = player();
            if (!p || typeof p.play !== 'function') return;
            var cfg = String(configId || 'default');
            var uid = lastUser.id || '';
            gwLight('radio.getUserRadio', {user_id: uid, config_id: cfg})
                .then(function (data) {
                    var songs = (data && data.results && data.results.data) ? data.results.data : [];
                    if (!songs.length) return;
                    p.play({data: songs, context: {ID: cfg, TYPE: 'radio'}, index: 0});
                    currentFlowId = cfg;
                    function pause() {
                        if (p.control && typeof p.control.pause === 'function') {
                            try { p.control.pause(); } catch (e) { /* ignore */ }
                        }
                    }
                    pause();
                    setTimeout(pause, 400);
                })
                .catch(function () { /* ignore */ });
        },
        login: function () {
            // Sign-in happens in the visible window; nothing to do here. The poll
            // loop reports login_state once __DZR_APP_STATE__.USER is populated.
        },
        logout: function () {
            try { window.location.assign('https://www.deezer.com/logout'); } catch (e) { /* ignore */ }
        },

        // Async; resolves by posting rpc_result with the helper-supplied id.
        // Only ever called by the helper when signed in (the logged-out charts
        // come from the helper's public REST fetch), so this returns the user's
        // own playlists via the session-authenticated gw-light endpoint.
        getPlaylists: function (rpcId) {
            gwLight('deezer.pageProfile', {user_id: lastUser.id, tab: 'playlists', nb: 50})
                .then(function (data) {
                    var tab = data && data.results && data.results.TAB && data.results.TAB.playlists;
                    var items = (tab && tab.data) ? tab.data : [];
                    return items.map(function (p) {
                        return {
                            id: String(p.PLAYLIST_ID || ''),
                            title: p.TITLE || '',
                            nb_tracks: Number(p.NB_SONG || 0),
                            creator: lastUser.name || '',
                        };
                    });
                })
                .then(function (list) {
                    post({kind: 'rpc_result', id: rpcId, ok: true, value: list});
                })
                .catch(function (e) {
                    post({kind: 'rpc_result', id: rpcId, ok: false, error: String(e && e.message || e)});
                });
        },

        // Async; tracks of a single playlist via the session-authenticated API.
        getPlaylistTracks: function (rpcId, playlistId) {
            gwLight('playlist.getSongs', {playlist_id: String(playlistId), nb: 200, start: 0})
                .then(function (data) {
                    var items = (data && data.results && data.results.data) ? data.results.data : [];
                    return items.map(function (s) {
                        return {
                            id: String(s.SNG_ID || ''),
                            title: s.SNG_TITLE || '',
                            artist: s.ART_NAME || '',
                            duration: Number(s.DURATION || 0),
                        };
                    });
                })
                .then(function (list) {
                    post({kind: 'rpc_result', id: rpcId, ok: true, value: list});
                })
                .catch(function (e) {
                    post({kind: 'rpc_result', id: rpcId, ok: false, error: String(e && e.message || e)});
                });
        },
    };

    window.dzBridge = Bridge;

    var last = {ready: false, loginKey: null, trackKey: null, stateKey: null, posKey: null, favKey: null, progressKey: null, flowKey: null};

    // Fast, local poll: track + playback state straight from the live dzPlayer.
    function tick() {
        if (!last.ready) { last.ready = true; post({kind: 'ready'}); }

        if (!qualityForced) ensureMp3Quality();

        var t = currentTrack();
        var trackKey = t ? t.id : null;
        if (t && trackKey !== last.trackKey) {
            last.trackKey = trackKey;
            post({kind: 'track', track: t});
        }

        var st = playbackState();
        if (st !== last.stateKey) {
            last.stateKey = st;
            post({kind: 'state', state: st});
        }

        var pos = currentPlaylistPosition();
        if (pos) {
            currentFlowId = '';   // a playlist context is active, not a flow
            var posKey = pos.playlistId + ':' + pos.index;
            if (posKey !== last.posKey) {
                last.posKey = posKey;
                post({kind: 'position', playlistId: pos.playlistId, index: pos.index});
            }
        }

        var flowKey = currentFlowId || 'none';
        if (flowKey !== last.flowKey) {
            last.flowKey = flowKey;
            post({kind: 'flow', flowId: currentFlowId});
        }

        var fav = currentFavorite();
        var favKey = (fav === null) ? 'none' : (fav ? 'on' : 'off');
        if (favKey !== last.favKey) {
            last.favKey = favKey;
            post({kind: 'favorite', favorite: !!fav, known: fav !== null});
        }
    }

    // Slower, networked poll: login identity from the live session (getUserData).
    function loginTick() {
        refreshUser().then(function (info) {
            lastUser = info;
            var loginKey = info.loggedIn ? ('in:' + info.id) : 'out';
            if (loginKey !== last.loginKey) {
                last.loginKey = loginKey;
                post({
                    kind: 'login_state',
                    loggedIn: info.loggedIn,
                    user: info.loggedIn ? {id: info.id, name: info.name, avatarUrl: info.avatarUrl} : null,
                });
            }
        });
    }

    // Progress poll (~1s) so the panel's progress fill advances smoothly. Posts
    // only when the fraction actually moves (0.1% granularity), so a paused track
    // stops emitting.
    function progressTick() {
        var pct = playbackProgress();
        if (pct === null) return;
        var key = Math.round(pct * 1000);
        if (key !== last.progressKey) {
            last.progressKey = key;
            post({kind: 'progress', percent: pct});
        }
    }

    setInterval(tick, 1500);
    setInterval(loginTick, 5000);
    setInterval(progressTick, 1000);
    tick();
    loginTick();
    progressTick();
})();
