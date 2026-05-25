// Preferences window. Sign-in happens inside the embedded Deezer window from
// the panel, so there are no credentials to enter here — just account status,
// a sign-out action, and the default volume.
// Legacy (GNOME 42–44) imports.gi format.

const {Adw, Gtk, Gio, GLib} = imports.gi;
const ExtensionUtils = imports.misc.extensionUtils;
const Me = ExtensionUtils.getCurrentExtension();
const Config = Me.imports.lib.config.Config;

const BUS_NAME = 'org.gnome.shell.extensions.Deezer.PlayerHelper';
const OBJECT_PATH = '/org/gnome/shell/extensions/Deezer/PlayerHelper';
const INTERFACE_NAME = 'org.gnome.shell.extensions.Deezer.PlayerHelper';

function init() {
    ExtensionUtils.initTranslations();
}

// Best-effort D-Bus proxy to the running helper. Returns null if unavailable.
function helperProxy() {
    try {
        return Gio.DBusProxy.new_for_bus_sync(
            Gio.BusType.SESSION,
            Gio.DBusProxyFlags.DO_NOT_AUTO_START,
            null,
            BUS_NAME, OBJECT_PATH, INTERFACE_NAME,
            null
        );
    } catch (e) {
        return null;
    }
}

function fillPreferencesWindow(window) {
    const settings = ExtensionUtils.getSettings();

    const page = new Adw.PreferencesPage({
        title: 'Deezer',
        icon_name: 'audio-x-generic-symbolic',
    });
    window.add(page);

    // --- Account ------------------------------------------------------------
    const accountGroup = new Adw.PreferencesGroup({
        title: 'Account',
        description: 'Sign in from the panel button (the rightmost icon). ' +
            'A Deezer window opens; log in once and your session is remembered.',
    });
    page.add(accountGroup);

    const statusRow = new Adw.ActionRow({
        title: 'Status',
        subtitle: 'Checking…',
    });
    accountGroup.add(statusRow);

    const signOutButton = new Gtk.Button({
        label: 'Sign out',
        valign: Gtk.Align.CENTER,
        sensitive: false,
    });
    statusRow.add_suffix(signOutButton);

    const proxy = helperProxy();

    const refreshStatus = () => {
        if (!proxy) {
            statusRow.set_subtitle('Helper not running (enable the extension first)');
            signOutButton.set_sensitive(false);
            return;
        }
        try {
            const result = proxy.call_sync(
                'GetStatus', null, Gio.DBusCallFlags.NONE, 2000, null);
            const dict = result.get_child_value(0);
            const get = (key) => {
                const v = dict.lookup_value
                    ? dict.lookup_value(key, null)
                    : null;
                return v ? v.unpack() : null;
            };
            const loggedIn = !!get('loggedIn');
            const name = get('userName') || '';
            statusRow.set_subtitle(
                loggedIn
                    ? (name ? `Signed in as ${name}` : 'Signed in')
                    : 'Not signed in');
            signOutButton.set_sensitive(loggedIn);
        } catch (e) {
            statusRow.set_subtitle('Helper not running (enable the extension first)');
            signOutButton.set_sensitive(false);
        }
    };

    signOutButton.connect('clicked', () => {
        if (!proxy) return;
        try {
            proxy.call_sync('Logout', null, Gio.DBusCallFlags.NONE, 2000, null);
        } catch (e) { /* ignore */ }
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, () => {
            refreshStatus();
            return GLib.SOURCE_REMOVE;
        });
    });

    refreshStatus();

    // --- Preferences (~/.config/.deezer-gnome-extension.conf) ----------------
    const cfg = new Config();
    const prefsGroup = new Adw.PreferencesGroup({title: 'Preferences'});
    page.add(prefsGroup);

    const shuffleRow = new Adw.ActionRow({
        title: 'Shuffle',
        subtitle: 'Shuffle playlists when playing',
    });
    const shuffleSwitch = new Gtk.Switch({active: cfg.shuffle, valign: Gtk.Align.CENTER});
    shuffleSwitch.connect('notify::active', () => { cfg.shuffle = shuffleSwitch.get_active(); });
    shuffleRow.add_suffix(shuffleSwitch);
    shuffleRow.set_activatable_widget(shuffleSwitch);
    prefsGroup.add(shuffleRow);

    const rowsRow = new Adw.ActionRow({
        title: 'Playlists before scrolling',
        subtitle: 'How many playlist rows to show before the list scrolls',
    });
    const rowsSpin = new Gtk.SpinButton({
        valign: Gtk.Align.CENTER,
        numeric: true,
        adjustment: new Gtk.Adjustment({
            lower: 1,
            upper: 50,
            step_increment: 1,
            page_increment: 5,
            value: cfg.playlistRows,
        }),
    });
    rowsSpin.connect('value-changed', () => { cfg.playlistRows = rowsSpin.get_value_as_int(); });
    rowsRow.add_suffix(rowsSpin);
    prefsGroup.add(rowsRow);

    // --- Playback -----------------------------------------------------------
    const playbackGroup = new Adw.PreferencesGroup({title: 'Playback'});
    page.add(playbackGroup);

    const volRow = new Adw.ActionRow({
        title: 'Default volume',
        subtitle: '0.0 – 1.0; applied on helper startup',
    });
    const volSpin = new Gtk.SpinButton({
        valign: Gtk.Align.CENTER,
        digits: 2,
        numeric: true,
        adjustment: new Gtk.Adjustment({
            lower: 0.0,
            upper: 1.0,
            step_increment: 0.05,
            page_increment: 0.1,
            value: settings.get_double('last-volume'),
        }),
    });
    volSpin.connect('value-changed', () => settings.set_double('last-volume', volSpin.get_value()));
    volRow.add_suffix(volSpin);
    playbackGroup.add(volRow);
}
