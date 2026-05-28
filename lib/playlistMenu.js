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
        this._currentFlowId = '';
        this._subByPlaylist = {};      // playlistId -> PopupSubMenuMenuItem
        this._flowItemsById = {};      // flow config id -> PopupMenuItem

        // Flows (Deezer's personalized Flow + moods) live in a submenu above the
        // playlists. Only shown when signed in — radio.getUserRadio needs the
        // session. The catalog is static, so it's fetched once and cached.
        this._flowsCache = null;
        this._flowsItem = new PopupMenu.PopupSubMenuMenuItem('Flows');
        this._flowsItem.menu.actor.enable_mouse_scrolling = false;
        this._menu.addMenuItem(this._flowsItem);
        this._flowsSeparator = new PopupMenu.PopupSeparatorMenuItem();
        this._menu.addMenuItem(this._flowsSeparator);
        this._flowsItem.actor.visible = false;
        this._flowsSeparator.actor.visible = false;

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
        this._updateFlowsVisibility();
        this._rebuildAuthSection();
    }

    _updateFlowsVisibility() {
        const show = !!this._loggedIn;
        this._flowsItem.actor.visible = show;
        this._flowsSeparator.actor.visible = show;
        if (show) this.refreshFlows();
        else this._flowsItem.menu.close();
    }

    // The flow catalog is static; fetch it once, then render from cache. An
    // empty result (helper not ready yet) is not cached, so the next open retries.
    refreshFlows() {
        if (!this._loggedIn) return;
        if (this._flowsCache && this._flowsCache.length) {
            this._renderFlows(this._flowsCache);
            return;
        }
        this._bridge.getFlows().then((flows) => {
            if (flows && flows.length) this._flowsCache = flows;
            this._renderFlows(flows || []);
        });
    }

    _renderFlows(flows) {
        this._flowsItem.menu.removeAll();
        this._flowItemsById = {};
        if (!flows || flows.length === 0) {
            this._flowsItem.menu.addMenuItem(
                new PopupMenu.PopupMenuItem('No flows available', {reactive: false}));
            return;
        }
        for (const f of flows) {
            const item = new PopupMenu.PopupMenuItem(f.title || f.id || 'Flow');
            item.connect('activate', () => {
                this._bridge.playFlow(f.id);
                this._menu.close();
            });
            this._flowsItem.menu.addMenuItem(item);
            this._flowItemsById[String(f.id)] = item;
        }
        this._applyFlowMarkers();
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
    setNowPlaying(playlistId, trackId, flowId) {
        this._currentPlaylistId = playlistId ? String(playlistId) : '';
        this._currentTrackId = trackId ? String(trackId) : '';
        this._currentFlowId = flowId ? String(flowId) : '';
        this._applyNowPlayingMarkers();
        this._applyFlowMarkers();
    }

    // Mark the Flows group header (visible even when collapsed) and the specific
    // flow item that is currently playing, mirroring the playlist now-playing dot.
    _applyFlowMarkers() {
        if (!this._flowsItem) return;
        const playing = this._currentFlowId || '';
        if (this._flowsItem.setOrnament) {
            this._flowsItem.setOrnament(playing ? PopupMenu.Ornament.DOT : PopupMenu.Ornament.NONE);
        }
        this._markLabel(this._flowsItem.label, !!playing);
        for (const id in this._flowItemsById) {
            const item = this._flowItemsById[id];
            if (!item || !item.setOrnament) continue;
            const on = !!playing && id === playing;
            item.setOrnament(on ? PopupMenu.Ornament.DOT : PopupMenu.Ornament.NONE);
            this._markLabel(item.label, on);
        }
    }

    _applyNowPlayingMarkers() {
        for (const pid in this._subByPlaylist) {
            const sub = this._subByPlaylist[pid];
            if (!sub || !sub.setOrnament) continue;
            const isCurrent = pid === this._currentPlaylistId;
            sub.setOrnament(isCurrent ? PopupMenu.Ornament.DOT : PopupMenu.Ornament.NONE);
            this._markLabel(sub.label, isCurrent);
            if (sub._trackItems) {
                for (const ti of sub._trackItems) {
                    const mark = isCurrent && String(ti.id) === this._currentTrackId;
                    ti.item.setOrnament(mark ? PopupMenu.Ornament.DOT : PopupMenu.Ornament.NONE);
                    this._markLabel(ti.item.label, mark);
                }
            }
        }
    }

    // Highlight the now-playing playlist/track label with a bold accent style.
    // The accent colour is pulled from the shell theme at runtime (the colour a
    // menu item uses when selected) so it follows whatever theme is active.
    _markLabel(label, on) {
        if (!label) return;
        if (on) {
            label.add_style_class_name('deezer-now-playing');
            const accent = this._accentColor();
            label.style = accent ? `color: ${accent};` : null;
        } else {
            label.remove_style_class_name('deezer-now-playing');
            label.style = null;
        }
    }

    // Read the theme's selection colour from a real menu item's :selected
    // theme node. Cached after the first successful read; falls back to the
    // stylesheet (bold only) if no item is realised yet.
    _accentColor() {
        if (this._accent) return this._accent;
        const items = this._playlistsSection._getMenuItems
            ? this._playlistsSection._getMenuItems() : [];
        const probe = items.length ? items[0].actor || items[0] : null;
        if (!probe || !probe.get_theme_node) return null;
        try {
            probe.add_style_pseudo_class('selected');
            const c = probe.get_theme_node().get_background_color();
            probe.remove_style_pseudo_class('selected');
            if (!c || c.alpha === 0) return null;
            this._accent = `rgb(${c.red}, ${c.green}, ${c.blue})`;
            return this._accent;
        } catch (_e) {
            return null;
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

            // A PopupSubMenu is itself an St.ScrollView. With no max-height on the
            // top menu its own scrollbar stays disabled, yet it still swallows
            // mouse-wheel events — so the wheel never reaches our outer scroll
            // view. Disable its mouse scrolling so the wheel bubbles up and the
            // combined playlist/track list scrolls.
            sub.menu.actor.enable_mouse_scrolling = false;

            // The Resume header item (if any) stays put; only track rows below
            // it get replaced when the track list loads.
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

            // Clicking any track row starts the playlist from there, so no
            // separate "Play all" item is needed.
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
        // Keep the Resume header item (if any), drop the placeholder + any
        // previous track rows, then add the track rows.
        const header = Number.isInteger(sub._headerCount) ? sub._headerCount : 1;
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
