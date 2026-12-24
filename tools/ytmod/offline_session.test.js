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
    section('    function unlockScreen()', '    // --- MANDO DE LA TV'),
    section('    // --- VERIFICACION CADA 30 MINUTOS ---', '    // --- BLOQUEO CONTINUO ---'),
    'window.session = { startLogin, submit, checkPanelSession, authorized: () => isAuthGranted };',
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
    let nextTimer = 0;
    let status = '';
    let respond = () => null;
    const calls = [];
    const screen = { style: {} };
    const fields = [{ value: '' }, { value: '' }];
    const window = { addEventListener() {} };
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
        window, Date: SessionDate, XMLHttpRequest,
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
        setInterval() {},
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
            for (const [id, timer] of timers) {
                if (timer.deadline <= time) {
                    timers.delete(id);
                    timer.callback();
                }
            }
        },
    };
}

test('keeps an approved account offline across restarts and locks it at seven days', () => {
    const first = client(storedAccount());
    first.startLogin();
    assert.equal(first.authorized(), true);
    assert.equal(first.storage.get('ytmod_offline_since'), String(start));

    const switchedOff = client(new Map(first.storage), start + 7 * day);
    switchedOff.startLogin();
    assert.equal(switchedOff.authorized(), false);
    assert.equal(switchedOff.calls.length, 0);
    assert.match(switchedOff.status(), /7 días/);

    const resumed = client(first.storage, start + 6 * day);
    resumed.startLogin();
    assert.equal(resumed.authorized(), true);
    resumed.checkPanelSession();
    assert.equal(resumed.storage.get('ytmod_offline_since'), String(start));
    resumed.advance(day - 1);
    assert.equal(resumed.authorized(), true);
    resumed.advance(1);
    assert.equal(resumed.authorized(), false);
    assert.equal(resumed.storage.get('ytmod_logged_in'), '0');
    assert.equal(resumed.fields[0].value, user);
    assert.equal(resumed.fields[1].value, '');
    assert.match(resumed.status(), /7 días/);

    const expired = client(resumed.storage, start + 7 * day);
    expired.startLogin();
    assert.equal(expired.authorized(), false);
    assert.equal(expired.calls.length, 0);
    expired.fields[1].value = password;
    expired.submit();
    assert.equal(expired.authorized(), false);

    expired.replies(() => approved);
    expired.submit();
    expired.advance(700);
    assert.equal(expired.authorized(), true);
    assert.equal(expired.storage.has('ytmod_offline_since'), false);
});

test('renewing through check_api.php cancels the timer and allows a new outage period', () => {
    const app = client(storedAccount());
    app.startLogin();
    app.advance(5 * day);
    app.replies(endpoint => endpoint === 'check_api.php' ? lightApproval : null);
    app.checkPanelSession();
    assert.equal(app.storage.has('ytmod_offline_since'), false);
    assert.equal(app.storage.get('ytmod_sync_ts'), String((start + 5 * day) / 1000));
    app.advance(2 * day);
    assert.equal(app.authorized(), true);
    app.replies(() => null);
    app.checkPanelSession();
    assert.equal(app.storage.get('ytmod_offline_since'), String(start + 7 * day));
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

test('a definite account denial closes the session without using the allowance', () => {
    const app = client(storedAccount());
    app.replies(() => approved);
    app.startLogin();
    app.advance(700);
    app.replies(endpoint => endpoint === 'check_api.php'
        ? { http: 200, json: { auth: 0, status: 'Expired' } }
        : null);
    app.checkPanelSession();
    assert.equal(app.authorized(), false);
    assert.equal(app.storage.get('ytmod_logged_in'), '0');
    assert.match(app.status(), /Cuenta vencida/);
    assert.equal(app.storage.has('ytmod_offline_since'), false);
});

test('tries the backup on an invalid check response and never counts an HTTP error as approval', () => {
    const app = client(storedAccount());
    app.replies(() => approved);
    app.startLogin();
    app.advance(700);
    app.replies((endpoint, host) => endpoint === 'check_api.php'
        ? host === 'musicmod.club' ? lightApproval : { http: 200, json: {} }
        : null);
    app.checkPanelSession();
    assert.equal(app.calls.at(-1).hostname, 'musicmod.club');
    assert.equal(app.storage.has('ytmod_offline_since'), false);

    app.replies(endpoint => endpoint === 'check_api.php'
        ? { http: 503, json: { auth: 1, status: 'Active' } }
        : null);
    app.checkPanelSession();
    assert.ok(app.storage.has('ytmod_offline_since'));
});
