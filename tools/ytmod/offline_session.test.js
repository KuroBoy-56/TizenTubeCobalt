const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const script = fs.readFileSync(path.join(__dirname, '../../dist/userScript.js'), 'utf8');
function section(start, end) {
    const first = script.indexOf(start);
    const last = script.indexOf(end, first);
    assert.ok(first >= 0 && last > first);
    return script.slice(first, last);
}

const sessionScript = [
    script.slice(0, script.indexOf('    // --- ESTILOS ---'))
        .replace(/^\s*var APP_SECRET\s*=.*?;/m, "    var APP_SECRET = 'local-fixture-only';"),
    section('    function submit()', '    // Instalacion nueva o reinstalada'),
    section('    function deviceLogin()', '    function reportLoginError('),
    section('    function unlockScreen()', '    // --- MANDO DE LA TV'),
    section('    // --- VERIFICACION AL ENTRAR ---', '    // --- BLOQUEO CONTINUO ---'),
    'window.session = { startLogin, submit, authorized: () => isAuthGranted };',
    '})();',
].join('\n');

const start = 1_700_000_000_000;
const day = 24 * 60 * 60 * 1000;
const user = 'cuenta-local';
const password = 'contraseña-local';
const approved = { http: 200, json: { user_info: { auth: 1, status: 'Active' } } };
const lightApproval = { http: 200, json: { auth: 1, status: 'Active' } };

function storedAccount() {
    return new Map([
        ['ytmod_user', user],
        ['ytmod_pass', password],
        ['ytmod_logged_in', '1'],
        ['ytmod_sync_ts', String(start / 1000)],
    ]);
}

function client(storage = new Map(), time = start) {
    const timers = new Map();
    const intervals = [];
    let nextTimer = 0;
    let status = '';
    let respond = () => null;
    const calls = [];
    const screen = { style: {} };
    const fields = [{ value: '' }, { value: '' }];
    const window = {
        addEventListener() {},
        h5vcc: { tizentube: { GetAndroidId: () => '1234567890abcdef' } },
    };
    window.top = window;
    class XMLHttpRequest {
        open(method, url) { this.url = new URL(url); }
        setRequestHeader() {}
        send() {
            calls.push(this.url);
            const response = respond(this.url.pathname.split('/').pop(), this.url.hostname);
            if (response === null) {
                this.ontimeout();
                return;
            }
            this.status = response.http;
            this.responseText = JSON.stringify(response.json);
            this.onload();
        }
    }
    class SessionDate extends Date {
        static now() { return time; }
    }
    vm.runInNewContext(sessionScript, {
        window, Date: SessionDate, XMLHttpRequest, atob,
        location: new URL('https://www.youtube.com/tv'),
        navigator: { onLine: true, userAgent: 'Cobalt test' },
        localStorage: {
            getItem: key => storage.get(key),
            setItem: (key, value) => storage.set(key, value),
            removeItem: key => storage.delete(key),
        },
        document: {
            addEventListener() {},
            documentElement: { classList: { add() {}, remove() {} } },
        },
        inputs: () => fields,
        el: () => screen,
        kbOpen: false,
        createAuthScreen() {},
        showStatus: message => { status = message; },
        render() {},
        closeKeyboard() {},
        closeDialogs() {},
        pauseVideos() {},
        restoreVideos() {},
        afterLogin() {},
        reportLoginError() {},
        setInterval(callback) { intervals.push(callback); },
        setTimeout(callback, delay) {
            const id = ++nextTimer;
            timers.set(id, { callback, deadline: time + delay });
            return id;
        },
        clearTimeout(id) { timers.delete(id); },
    });
    return {
        ...window.session, calls, fields, storage,
        status: () => status,
        replies: handler => { respond = handler; },
        advance(duration) {
            time += duration;
            for (const tick of intervals) tick();
            for (const [id, timer] of timers) {
                if (timer.deadline <= time) {
                    timers.delete(id);
                    timer.callback();
                }
            }
        },
    };
}

function assertForgotten(app) {
    for (const key of ['ytmod_user', 'ytmod_pass', 'ytmod_sync_ts', 'ytmod_exp_date', 'ytmod_offline_since']) {
        assert.equal(app.storage.has(key), false, key);
    }
    assert.equal(app.storage.get('ytmod_logged_in'), '0');
    assert.deepEqual(app.fields.map(field => field.value), ['', '']);
}

test('keeps an approved account offline across restarts and forgets it at seven days', () => {
    const first = client(storedAccount());
    first.startLogin();
    assert.equal(first.authorized(), true);
    assert.equal(first.storage.get('ytmod_offline_since'), String(start));

    const switchedOff = client(new Map(first.storage), start + 7 * day);
    switchedOff.startLogin();
    assert.equal(switchedOff.authorized(), false);
    assert.equal(switchedOff.calls.length, 0);
    assertForgotten(switchedOff);
    assert.match(switchedOff.status(), /7 días/);

    const resumed = client(first.storage, start + 6 * day);
    resumed.startLogin();
    assert.equal(resumed.authorized(), true);
    const requestCount = resumed.calls.length;
    assert.equal(resumed.storage.get('ytmod_offline_since'), String(start));
    resumed.advance(day - 1);
    assert.equal(resumed.authorized(), true);
    assert.equal(resumed.calls.length, requestCount);
    resumed.advance(1);
    assert.equal(resumed.authorized(), false);
    assert.equal(resumed.calls.length, requestCount);
    assertForgotten(resumed);
    assert.match(resumed.status(), /7 días/);

    const expired = client(resumed.storage, start + 7 * day);
    expired.startLogin();
    assert.equal(expired.authorized(), false);
    assert.equal(expired.calls.length, 0);
    expired.fields[0].value = user;
    expired.fields[1].value = password;
    expired.submit();
    assert.equal(expired.authorized(), false);
    assert.ok(expired.calls.every(url => url.pathname.endsWith('/player_api.php')));

    expired.replies(() => approved);
    expired.submit();
    expired.advance(700);
    assert.equal(expired.authorized(), true);
    assert.equal(expired.storage.has('ytmod_offline_since'), false);
});

test('a successful login resets the outage and runs no periodic panel requests', () => {
    const offline = client(storedAccount());
    offline.startLogin();
    offline.advance(5 * day);
    assert.equal(offline.storage.get('ytmod_offline_since'), String(start));

    const resumed = client(offline.storage, start + 5 * day);
    resumed.replies(() => approved);
    resumed.startLogin();
    assert.deepEqual(resumed.calls.map(url => url.pathname.split('/').pop()), ['player_api.php']);
    assert.equal(resumed.storage.has('ytmod_offline_since'), false);
    assert.equal(resumed.storage.get('ytmod_sync_ts'), String((start + 5 * day) / 1000));
    resumed.advance(700);
    resumed.advance(2 * day);
    assert.equal(resumed.authorized(), true);
    assert.equal(resumed.calls.length, 1);

    const secondOutage = client(resumed.storage, start + 7 * day);
    secondOutage.startLogin();
    assert.equal(secondOutage.storage.get('ytmod_offline_since'), String(start + 7 * day));
});

test('a new account or mismatched local credentials cannot sign in without the panel', () => {
    for (const data of [new Map(), storedAccount()]) {
        const app = client(data);
        app.fields[0].value = user;
        app.fields[1].value = 'diferente';
        app.submit();
        assert.equal(app.authorized(), false);
        assert.equal(app.storage.has('ytmod_offline_since'), false);
    }
});

test('a new installation can still recover a device already registered by the panel', () => {
    const app = client();
    app.replies(() => ({
        http: 200,
        json: { user_info: { auth: 1, status: 'Active', username: user, password } },
    }));
    app.startLogin();
    app.advance(700);
    assert.equal(app.authorized(), true);
    assert.equal(app.calls.length, 1);
    assert.ok(app.calls[0].pathname.endsWith('/player_api.php'));
});

test('a denial from the login closes the session without using the guard or allowance', () => {
    const app = client(storedAccount());
    app.replies(() => ({
        http: 200,
        json: { user_info: { auth: 0, status: 'Expired', message: 'Expired' } },
    }));
    app.startLogin();
    assert.equal(app.authorized(), false);
    assert.equal(app.calls.length, 1);
    assert.ok(app.calls[0].pathname.endsWith('/player_api.php'));
    assert.equal(app.storage.get('ytmod_logged_in'), '0');
    assert.match(app.status(), /Cuenta vencida/);
    assert.equal(app.storage.has('ytmod_offline_since'), false);
});

test('checks saved credentials only after the login connectivity failure', () => {
    const app = client(storedAccount());
    app.replies((endpoint, host) => endpoint === 'check_api.php'
        ? host === 'musicmod.club' ? lightApproval : { http: 200, json: {} }
        : null);
    app.startLogin();
    assert.deepEqual(app.calls.map(url => url.pathname.split('/').pop()),
        ['player_api.php', 'player_api.php', 'check_api.php', 'check_api.php']);
    assert.equal(app.calls[3].hostname, 'musicmod.club');
    assert.equal(app.authorized(), true);
    assert.equal(app.storage.get('ytmod_offline_since'), String(start));

    const offline = client(storedAccount());
    offline.replies(endpoint => endpoint === 'check_api.php'
        ? { http: 503, json: { auth: 1, status: 'Active' } }
        : null);
    offline.startLogin();
    assert.ok(offline.storage.has('ytmod_offline_since'));
    assert.deepEqual(offline.calls.map(url => url.pathname.split('/').pop()),
        ['player_api.php', 'player_api.php', 'check_api.php', 'check_api.php']);
});

test('an explicit rejection from check_api.php leaves the user locked out after a login failure', () => {
    const app = client(storedAccount());
    app.replies(endpoint => endpoint === 'check_api.php'
        ? { http: 200, json: { auth: 0, status: 'Disabled' } }
        : null);
    app.startLogin();
    assert.equal(app.authorized(), false);
    assert.equal(app.storage.get('ytmod_logged_in'), '0');
    assert.match(app.status(), /Cuenta deshabilitada/);
    assert.equal(app.storage.has('ytmod_offline_since'), false);
});
