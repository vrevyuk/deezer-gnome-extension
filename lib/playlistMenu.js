// Builds the playlists popup section attached to the fifth panel button.
// Playlists and their track lists are cached in memory so the menu opens
// instantly after the first load instead of re-fetching on every open.
// The playlist list is held in a scroll view limited to config.playlistRows.
// Legacy (GNOME 42–44) module format.

const {St, GLib} = imports.gi;
const PopupMenu = imports.ui.popupMenu;

function fmtDuration(seconds) {
    const s = Math.max(0, Number(seconds) || 0);
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${m}:${r < 10 ? '0' : ''}${r}`;
}

var PlaylistMenuController = class PlaylistMenuController {
    constructor(menu, bridge, config) {
        this._menu = menu;
        this._bridge = bridge;
        this._config = config;
        this._loggedIn = false;

        // Caches, cleared when the login state changes (different library).
        this._playlistsCache = null;   // [{id, title, nb_tracks, creator, last_index}]
        this._tracksCache = {};        // playlistId -> [{id, title, artist, duration}]

        // Now-playing indicators.
        this._currentPlaylistId = '';
        this._currentTrackId = '';
        this._subByPlaylist = {};      // playlistId -> PopupSubMenuMenuItem

        // Playlists live in a scroll view so a long library stays compact.
        this._playlistsSection = new PopupMenu.PopupMenuSection();
        this._scroll = new St.ScrollView({
            style_class: 'deezer-playlist-scrollview',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
        });
        this._scroll.add_actor(this._playlistsSection.actor);
        this._menu.box.add_child(this._scroll);
        // The section's actor lives in our scroll view rather than being added
        // via addMenuItem, so wire its logical parent by hand — otherwise the
        // playlist submenus' _getTopMenu() can't reach the top menu (and
        // _setOpenedSubMenu throws / submenus don't auto-collapse).
        this._playlistsSection._setParent(this._menu);

        // Auth (sign in / out) sits at the very bottom of the menu.
        this._menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._authSection = new PopupMenu.PopupMenuSection();
        this._menu.addMenuItem(this._authSection);
    }

    setLoggedIn(loggedIn) {
        if (loggedIn !== this._loggedIn) {
            // Library differs between accounts / logged-out charts; drop caches.
            this._playlistsCache = null;
            this._tracksCache = {};
        }
        this._loggedIn = loggedIn;
        this._rebuildAuthSection();
    }

    _rebuildAuthSection() {
        this._authSection.removeAll();
        if (this._loggedIn) {
            const signOut = new PopupMenu.PopupMenuItem('Sign out of Deezer');
            signOut.connect('activate', () => this._bridge.logout());
            this._authSection.addMenuItem(signOut);
        } else {
            const signIn = new PopupMenu.PopupMenuItem('Sign in to Deezer');
            signIn.connect('activate', () => this._bridge.login());
            this._authSection.addMenuItem(signIn);

            const note = new PopupMenu.PopupMenuItem('Showing Deezer chart playlists', {reactive: false});
            this._authSection.addMenuItem(note);
        }
    }

    // Render from cache instantly when available; otherwise fetch once.
    refreshPlaylists(force) {
        if (this._playlistsCache && !force) {
            this._renderPlaylists(this._playlistsCache);
            return;
        }
        this._playlistsSection.removeAll();
        this._playlistsSection.addMenuItem(
            new PopupMenu.PopupMenuItem('Loading playlists…', {reactive: false}));

        this._bridge.getPlaylists().then((playlists) => {
            this._playlistsCache = playlists || [];
            this._renderPlaylists(this._playlistsCache);
        });
    }

    // Tells the menu which playlist/track is currently playing so it can mark
    // them in the tree. Re-applies markers immediately if the list is built.
    setNowPlaying(playlistId, trackId) {
        this._currentPlaylistId = playlistId ? String(playlistId) : '';
        this._currentTrackId = trackId ? String(trackId) : '';
        this._applyNowPlayingMarkers();
    }

    _applyNowPlayingMarkers() {
        for (const pid in this._subByPlaylist) {
            const sub = this._subByPlaylist[pid];
            if (!sub || !sub.setOrnament) continue;
            const isCurrent = pid === this._currentPlaylistId;
            sub.setOrnament(isCurrent ? PopupMenu.Ornament.DOT : PopupMenu.Ornament.NONE);
            if (sub._trackItems) {
                for (const ti of sub._trackItems) {
                    const mark = isCurrent && String(ti.id) === this._currentTrackId;
                    ti.item.setOrnament(mark ? PopupMenu.Ornament.DOT : PopupMenu.Ornament.NONE);
                }
            }
        }
    }

    _renderPlaylists(playlists) {
        this._playlistsSection.removeAll();
        this._subByPlaylist = {};

        if (!playlists || playlists.length === 0) {
            this._playlistsSection.addMenuItem(new PopupMenu.PopupMenuItem(
                this._loggedIn ? 'No playlists found' : 'Sign in to see your library',
                {reactive: false}));
            return;
        }

        for (const p of playlists) {
            const title = p.title || 'Untitled playlist';
            const subtitle = p.creator
                ? `${p.creator} · ${p.nb_tracks || 0} tracks`
                : `${p.nb_tracks || 0} tracks`;

            const sub = new PopupMenu.PopupSubMenuMenuItem(`${title}  —  ${subtitle}`);
            sub._playlistId = String(p.id);
            sub._trackItems = [];
            this._subByPlaylist[String(p.id)] = sub;

            // Header items (Resume?/Play all) stay put; only track rows below them
            // get replaced when the track list loads.
            let headerCount = 0;
            const lastIndex = Number(p.last_index) || 0;
            if (lastIndex > 0) {
                const resume = new PopupMenu.PopupMenuItem(`⏵  Resume (track ${lastIndex + 1})`);
                resume.connect('activate', () => {
                    this._bridge.playPlaylistTrack(p.id, lastIndex);
                    this._menu.close();
                });
                sub.menu.addMenuItem(resume);
                headerCount++;
            }

            const playAll = new PopupMenu.PopupMenuItem('▶  Play all');
            playAll.connect('activate', () => {
                this._bridge.playPlaylistTrack(p.id, 0);
                this._menu.close();
            });
            sub.menu.addMenuItem(playAll);
            headerCount++;
            sub._headerCount = headerCount;
            sub.menu.addMenuItem(new PopupMenu.PopupMenuItem('Loading tracks…', {reactive: false}));

            // Lazily fetch (and cache) tracks the first time the submenu opens.
            sub._populated = false;
            sub.menu.connect('open-state-changed', (_m, open) => {
                if (open && !sub._populated) {
                    sub._populated = true;
                    this._populateTracks(sub, p.id);
                }
            });

            this._playlistsSection.addMenuItem(sub);
        }

        this._playlistsSection.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        const refresh = new PopupMenu.PopupMenuItem('↻  Refresh playlists');
        refresh.connect('activate', () => {
            this._playlistsCache = null;
            this._tracksCache = {};
            this.refreshPlaylists(true);
        });
        this._playlistsSection.addMenuItem(refresh);

        this._applyScrollLimit();
        this._applyNowPlayingMarkers();
    }

    // Cap the scroll view to roughly config.playlistRows rows; the rest scrolls.
    _applyScrollLimit() {
        const rows = this._config ? this._config.playlistRows : 10;
        GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            const children = this._playlistsSection.actor.get_children();
            let rowH = children.length ? children[0].get_height() : 0;
            if (!rowH || rowH < 8) rowH = 34;   // not yet allocated → estimate
            this._scroll.style = `max-height: ${Math.round(rows * rowH)}px`;
            return GLib.SOURCE_REMOVE;
        });
    }

    _populateTracks(sub, playlistId) {
        const cached = this._tracksCache[playlistId];
        if (cached) {
            this._renderTracks(sub, playlistId, cached);
            return;
        }
        this._bridge.getPlaylistTracks(playlistId).then((tracks) => {
            this._tracksCache[playlistId] = tracks || [];
            this._renderTracks(sub, playlistId, this._tracksCache[playlistId]);
        });
    }

    _renderTracks(sub, playlistId, tracks) {
        // Keep the header items (Resume?/Play all), drop the placeholder + any
        // previous track rows, then add the track rows.
        const header = sub._headerCount || 1;
        const items = sub.menu._getMenuItems();
        for (let i = items.length - 1; i >= header; i--) items[i].destroy();

        sub._trackItems = [];
        if (!tracks || tracks.length === 0) {
            sub.menu.addMenuItem(new PopupMenu.PopupMenuItem('No tracks', {reactive: false}));
            return;
        }
        tracks.forEach((t, i) => {
            const label = `${i + 1}. ${t.title || 'Unknown'} — ${t.artist || ''}  (${fmtDuration(t.duration)})`;
            const item = new PopupMenu.PopupMenuItem(label);
            item.connect('activate', () => {
                this._bridge.playPlaylistTrack(playlistId, i);
                this._rememberPosition(playlistId, i);
                this._menu.close();
            });
            sub.menu.addMenuItem(item);
            sub._trackItems.push({id: String(t.id || ''), item});
        });
        this._applyNowPlayingMarkers();
    }

    // Optimistically update the cached playlist's last_index for this session.
    _rememberPosition(playlistId, index) {
        if (!this._playlistsCache) return;
        for (const p of this._playlistsCache) {
            if (String(p.id) === String(playlistId)) { p.last_index = index; break; }
        }
    }

    destroy() {
        if (this._scroll) { this._scroll.destroy(); this._scroll = null; }
        if (this._authSection) { this._authSection.destroy(); this._authSection = null; }
    }
};
