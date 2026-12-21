const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const script = fs.readFileSync(path.join(__dirname, '../../dist/userScript.js'), 'utf8');
const transport = script.slice(0, script.indexOf('    // --- ESTILOS ---'))
    .replace(/^\s*var APP_SECRET\s*=.*?;/m, "    var APP_SECRET = 'local-fixture-only';");

function client(replies, storage = new Map()) {
    const calls = [];
    const timers = new Map();
    let timerId = 0;
    class XMLHttpRequest {
        open(method, url) { this.url = url; }
        setRequestHeader(name, value) { this.contentType = value; }
        send(body) {
            calls.push({ url: this.url, contentType: this.contentType, body });
            assert.ok(replies.length, 'Unexpected request to ' + this.url);
            const reply = replies.shift();
            if (!reply) return this.onerror();
            this.status = reply[0];
            this.responseText = JSON.stringify(reply[1]);
            this.onload();
        }
    }
    const window = { addEventListener() {} };
    window.top = window;
    const context = {
        window, XMLHttpRequest, location: { protocol: 'http:' },
        navigator: { onLine: true, userAgent: 'Cobalt test' },
        localStorage: {
            getItem: key => storage.get(key),
            setItem: (key, value) => storage.set(key, value),
            removeItem: key => storage.delete(key),
        },
        setTimeout(fn) {
            timers.set(++timerId, fn);
            return timerId;
        },
        clearTimeout: id => timers.delete(id),
    };
    vm.runInNewContext(transport + '\nwindow.probe = { panelLogin, reportLoginError, flushLoginErrors };\n})();', context);
    return {
        ...window.probe, calls, storage,
        runTimer() {
            const next = timers.entries().next().value;
            assert.ok(next, 'No retry scheduled');
            timers.delete(next[0]);
            next[1]();
        },
    };
}

test('preserves a primary HTTP error when both attempts at login fail', () => {
    const c = client([[503, {}], null, [503, {}], null]);
    let result;
    c.panelLogin('cliente-ficticio', 'Clave@inventada', reply => { result = reply; });
    assert.equal(result, undefined);
    c.runTimer();
    assert.equal(result.status, 'error');
    assert.match(result.message, /Principal: HTTP 503.*Respaldo: Sin respuesta HTTP/);
    assert.match(result.detail, /Principal: HTTP 503\nRespaldo: Sin respuesta HTTP/);
    assert.equal(c.calls.length, 4);
});

test('accepts the backup response after malformed JSON but preserves a real credential denial', () => {
    const positive = client([[200, { status: 'maintenance' }], [200, { user_info: { auth: 1 } }]]);
    positive.panelLogin('cliente-ficticio', 'Clave@inventada', reply => assert.equal(reply.status, 'ok'));
    assert.equal(positive.calls.length, 2);
    assert.equal(new URLSearchParams(positive.calls[0].body).get('password'), 'Clave@inventada');

    const negative = client([[200, { user_info: { auth: 0, message: 'Invalid login' } }]]);
    negative.panelLogin('cliente-ficticio', 'Otra@clave', reply => {
        assert.equal(reply.status, 'denied');
        assert.equal(reply.message, 'Usuario o contraseña incorrectos');
    });
    assert.equal(negative.calls.length, 1);
});

test('retains an unacknowledged login report across a restart and removes it after delivery', () => {
    const old = client([[200, { status: 'error' }], null]);
    old.reportLoginError({ transportError: true, message: 'El panel no respondió', detail: 'Principal: HTTP 503' });
    assert.equal(old.calls.length, 2);
    assert.equal(old.calls[0].contentType, 'text/plain;charset=UTF-8');
    assert.match(old.storage.get('ytmod_pending_login_errors'), /HTTP 503/);

    const restarted = client([[200, { status: 'success' }]], old.storage);
    restarted.flushLoginErrors();
    restarted.flushLoginErrors();
    assert.equal(restarted.calls.length, 1);
    assert.equal(JSON.parse(restarted.calls[0].body).platform, 'androidtv');
    assert.equal(restarted.storage.has('ytmod_pending_login_errors'), false);
});
