const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const script = fs.readFileSync(path.join(__dirname, '../../dist/userScript.js'), 'utf8');
const setup = script.slice(0, script.indexOf('    // --- ESTILOS ---'))
    .replace(/^\s*var APP_SECRET\s*=.*?;/m, "    var APP_SECRET = 'local-fixture-only';");

function client(responses, onLine = true) {
    const calls = [];
    const unexpected = [];
    class XMLHttpRequest {
        open(method, url) { this.url = url; }
        setRequestHeader(name, value) { this.contentType = value; }
        send(body) {
            calls.push({ url: this.url, contentType: this.contentType, body });
            const response = responses.shift();
            if (!response) {
                unexpected.push(this.url);
                throw new Error('Unexpected fixture request');
            }
            if (response.event) {
                this.cobaltPanelNetworkError = response.cause;
                this[response.event]();
                return;
            }
            this.status = response.http;
            this.responseText = JSON.stringify(response.data);
            this.onload();
        }
    }
    const storage = new Map();
    const window = { addEventListener() {} };
    window.top = window;
    vm.runInNewContext(setup + '\nwindow.probe = { panelLogin, reportError };\n})();', {
        window, XMLHttpRequest, atob, location: new URL('https://www.youtube.com/tv'),
        navigator: { onLine, userAgent: 'Cobalt test' },
        localStorage: {
            getItem: key => storage.get(key),
            setItem: (key, value) => storage.set(key, value),
        },
    });
    return {
        ...window.probe, calls, unexpected,
        login() {
            let result;
            window.probe.panelLogin('usuario-prueba', 'Clave@prueba', reply => { result = reply; });
            assert.ok(result, 'Expected the login result');
            assert.deepEqual(unexpected, []);
            return result;
        },
    };
}

test('loads the panel only in the top-level YouTube TV page', () => {
    const locations = [
        ['https://www.youtube.com/tv', false, true],
        ['https://www.youtube.com/tv/#/home', false, true],
        ['https://accounts.google.com/ServiceLogin', false, false],
        ['https://www.youtube.com/account', false, false],
        ['https://www.youtube.com/tv-other', false, false],
        ['http://www.youtube.com/tv', false, false],
        ['https://www.youtube.com:8443/tv', false, false],
        ['https://www.youtube.com/tv', true, false],
    ];
    for (const [url, inFrame, expected] of locations) {
        const window = { addEventListener() {} };
        window.top = inFrame ? {} : window;
        const storage = new Map();
        vm.runInNewContext(setup + '\nwindow.panelEnabled = true;\n})();', {
            window, atob, location: new URL(url),
            localStorage: {
                getItem: key => storage.get(key),
                setItem: (key, value) => storage.set(key, value),
            },
        });
        assert.equal(Boolean(window.panelEnabled), expected, url);
        assert.equal(storage.has('ytmod_sb_default_off'), expected, url);
    }
});

test('shows native DNS and certificate failures for the two servers without hostnames', () => {
    const c = client([{ event: 'onerror', cause: '-105' }, { event: 'onerror', cause: '-201' }]);
    const r = c.login();
    assert.equal(r.status, 'error');
    assert.match(r.message, /Principal: .*DNS.*-105/);
    assert.match(r.message, /Respaldo: Certificado fuera de vigencia o fecha incorrecta en la TV \(-201\)/);
    assert.doesNotMatch(r.detail, /latmpx|musicmod\.club|usuario-prueba|Clave@prueba/);
});

test('diagnoses CORS, CSP, redirect, TLS, timeout, and offline separately', () => {
    const cases = [
        [{ event: 'onerror', cause: 'cors' }, /CORS/],
        [{ event: 'onerror', cause: 'cors_missing_origin' }, /sin permiso de origen/],
        [{ event: 'onerror', cause: 'cors_origin_denied' }, /no permite el origen/],
        [{ event: 'onerror', cause: 'csp' }, /CSP/],
        [{ event: 'onerror', cause: 'redirect' }, /redirección/],
        [{ event: 'onerror', cause: '-113' }, /incompatibles \(TLS\)/],
        [{ event: 'ontimeout' }, /tardó demasiado/],
    ];
    for (const [failure, expected] of cases) {
        assert.match(client([failure, { http: 403, data: {} }]).login().message, expected);
    }
    const opaque = { event: 'onerror', cause: 'https://no-mostrar.example/' };
    assert.match(client([opaque, opaque], false).login().detail, /sin conexión a Internet/);
    const unknown = client([opaque, opaque]).login().detail;
    assert.match(unknown, /No hubo respuesta HTTP legible/);
    assert.doesNotMatch(unknown, /no-mostrar\.example/);
});

test('preserves panel responses and accepts login from the backup when appropriate', () => {
    const invalid = { http: 200, data: { message: 'https://no-mostrar.example/ Clave@prueba' } };
    const success = { http: 200, data: { user_info: { auth: 1, status: 'Active' } } };
    const c = client([invalid, success]);
    assert.equal(c.login().status, 'ok');
    assert.equal(new URLSearchParams(c.calls[0].body).get('password'), 'Clave@prueba');

    const denied = client([{ http: 200, data: { user_info: { auth: 0, message: 'Invalid login' } } }]);
    assert.equal(denied.login().message, 'Usuario o contraseña incorrectos');
    assert.equal(denied.calls.length, 1);

    const diagnostic = client([invalid, { http: 503, data: {} }]).login();
    assert.match(diagnostic.detail, /HTTP 200\)\nRespaldo: Error del servidor: 503/);
    assert.doesNotMatch(diagnostic.detail, /no-mostrar\.example|Clave@prueba/);
});

test('reports a sanitized Android TV diagnosis and tries the backup if saving fails', () => {
    const c = client([{ http: 200, data: { status: 'error' } }, { http: 200, data: { status: 'success' } }]);
    c.reportError('LOGIN_RED', 'No se pudo validar el acceso', 'Principal: DNS (-105)');
    assert.deepEqual(c.unexpected, []);
    assert.equal(c.calls.length, 2);
    assert.equal(c.calls[0].contentType, 'text/plain;charset=UTF-8');
    const report = JSON.parse(c.calls[1].body);
    assert.equal(report.platform, 'androidtv');
    assert.equal(report.stacktrace, 'Principal: DNS (-105)');
});
