'use strict';
// The Knowledge service runs as root with no login, so only Jibo himself may use it: nothing answers on his network
// address, and web pages open on him are refused. Runs SSM's real KBService on the real service framework, set up as
// on the robot, with every data path in a temporary folder.
const assert = require('assert'), fs = require('fs'), http = require('http'), net = require('net');
const os = require('os'), path = require('path');
const SSM = path.join(__dirname, '../usr/local/bin/jibo-ssm');
const from = name => require(path.join(SSM, 'node_modules', name));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-local-'));
process.env.HOME = tmp;

const framework = from('jibo-service-framework'), kb = from('jibo-kb');
Object.defineProperty(framework.HTTPService, '_onRobot', { get: () => true }); // RUNMODE would also silence stdout
const src = fs.readFileSync(path.join(SSM, 'lib/skills-service-manager.js'), 'utf8');
const start = src.indexOf('class KBService extends'), end = src.indexOf('exports.default = KBService;', start);
assert(start > 0 && end > start, 'found KBService');
const quiet = { debug() {}, info() {}, warn() {}, error() {}, iferr() {} };
const root = path.join(tmp, 'kb');
kb.KnowledgeDatabase.getRootDirectory = () => root;
kb.KnowledgeDatabase.getKbDirectory = name => path.join(root, name);
const client = new kb.KnowledgeBase();
const KBService = new Function('jibo_service_framework_1', 'jibo_kb_1', 'KBClient_1', 'log_1', 'fs', 'path', 'rimraf',
    'querystring', 'onFinished', 'tarFs', 'fsextra', src.slice(start, end) + 'return KBService;')(
    framework, kb, { default: client }, { default: quiet }, fs, path, from('rimraf'),
    require('querystring'), from('on-finished'), from('tar-fs'), from('fs-extra'));

const freePort = () => new Promise(ok => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => ok(p)); }); });
const call = (port, method, url, body, headers, host) => new Promise((ok, fail) => {
    const req = http.request({ host: host || '127.0.0.1', port: port, method: method, path: url, agent: false,
        headers: Object.assign({ 'Content-Type': 'application/json' }, headers) }, res => {
        let text = ''; res.on('data', d => { text += d; }); res.on('end', () => ok({ status: res.statusCode, text: text }));
    });
    req.on('error', fail); req.end(body ? JSON.stringify(body) : undefined);
});
const refused = (port, host) => new Promise(ok => {
    const s = net.connect(port, host, () => { s.destroy(); ok('connected'); }); s.on('error', e => ok(e.code));
});
const started = service => new Promise((ok, fail) => service.init(err => {
    if (err) { fail(err); return; }
    service.sockets = []; service.server.on('connection', s => service.sockets.push(s)); ok(service);
}));
const stopped = service => new Promise(ok => { service.destroy(ok); service.sockets.forEach(s => s.destroy()); });

// Every route the service has, so one added later is covered too.
const ROUTES = [];
src.slice(start, end).replace(/url\.(get|post|delete|put)\('([^']+)'/g, (all, method, url) => {
    ROUTES.push([method.toUpperCase(), url.replace(':kbname', 'jibo%2Fx').replace(/:\w+/, 'x')]);
});
['backup', 'restore', 'wipe'].forEach(op => ROUTES.push(['POST', '/_M_/system/' + op]));
assert(ROUTES.length > 20, 'found the routes');

const run = port => {
    let service = new KBService({ port: port, register: false });
    const page = 'http://example.com', outside = [];
    const nets = os.networkInterfaces();
    Object.keys(nets).forEach(name => nets[name].forEach(a => {
        if (a.internal) { return; }
        if (a.family === 'IPv4') { outside.push(a.address, '::ffff:' + a.address); }
        else { outside.push(a.scopeid ? a.address + '%' + name : a.address); }
    }));
    const fromNetwork = () => {
        assert.strictEqual(service.server.address().address, '127.0.0.1', 'listens for Jibo himself only');
        return Promise.all(outside.concat('::1').map(host => refused(port, host).then(code =>
            assert.notStrictEqual(code, 'connected', host + ' answers'))));
    };
    const untouched = () => assert(fs.readFileSync(path.join(root, 'jibo/x/nodes'), 'utf8').includes('"hello"'), 'data still there');
    const params = { directory: path.join(tmp, 'backup'), dataDirectory: root };
    const no = (what, promise) => promise.then(r => assert.strictEqual(r.status, 403, what + ' gave ' + r.status));

    return started(service).then(fromNetwork)
        // Jibo's own calls, as jibo-kb makes them from Node (no Origin) and from Be's page (file://)
        .then(() => call(port, 'POST', '/v1/kb/jibo%2Fx/create', null, { Origin: 'file://' }))
        .then(r => assert.strictEqual(r.status, 200, r.text))
        .then(() => call(port, 'GET', '/v1/kb/jibo%2Fx/node/loadRoot'))
        .then(r => { assert.strictEqual(r.status, 200, r.text); return JSON.parse(r.text); })
        .then(node => { node.data = { say: 'hello' }; return call(port, 'POST', '/v1/kb/jibo%2Fx/node/save', node, { Origin: 'file://' }); })
        .then(r => assert.strictEqual(r.status, 204, r.text)).then(untouched)
        .then(() => call(port, 'GET', '/v1/kb/jibo%2Fx/node/loadRoot', null, { Host: 'localhost:' + port }))
        .then(r => assert.strictEqual(JSON.parse(r.text).data.say, 'hello'))
        // an IPv4-mapped loopback address is still Jibo
        .then(() => call(port, 'GET', '/v1/kb/jibo%2Fx/exists', null, { Host: '127.0.0.1:' + port }, '::ffff:127.0.0.1'))
        .then(r => assert.strictEqual(r.text, '{"exists":true}'))
        // every call: another site's page, a sandboxed page, and a site name pointed at 127.0.0.1
        .then(() => Promise.all(ROUTES.map(r => Promise.all([
            r[0] === 'GET' ? null : no(r + ' from a web page', call(port, r[0], r[1], params, { Origin: page })),
            r[0] === 'GET' ? null : no(r + ' from a form', call(port, r[0], r[1], null, { Origin: 'null', 'Content-Type': 'text/plain' })),
            no(r + ' by rebinding', call(port, r[0], r[1], r[0] === 'GET' ? null : params, { Host: 'example.com:' + port })),
            no(r + ' by a lookalike name', call(port, r[0], r[1], null, { Host: '127.0.0.1.example.com', 'X-Forwarded-For': '127.0.0.1' }))
        ])))).then(() => { untouched(); assert(!fs.existsSync(params.directory), 'no backup was written'); })
        // a page can load a picture by GET but gets no permission to read what comes back
        .then(() => call(port, 'GET', '/v1/kb/jibo%2Fx/exists', null, { Origin: page })).then(r => assert.strictEqual(r.status, 200))
        // backup, wipe and restore as the system manager and BEacon call them; refusals above left no queue stuck
        .then(() => call(port, 'POST', '/_M_/system/backup', params)).then(r => assert.strictEqual(r.status, 204, r.text))
        .then(() => call(port, 'POST', '/_M_/system/wipe', params)).then(r => {
            assert.strictEqual(r.status, 204); assert(!fs.existsSync(path.join(root, 'jibo')), 'wiped');
        })
        .then(() => call(port, 'POST', '/_M_/system/restore', params)).then(r => { assert.strictEqual(r.status, 204, r.text); untouched(); })
        // after a restart
        .then(() => stopped(service)).then(() => { KBService._instance = null; service = new KBService({ port: port, register: false }); return started(service); })
        .then(fromNetwork).then(() => call(port, 'GET', '/v1/kb/jibo%2Fx/node/loadRoot'))
        .then(r => assert.strictEqual(JSON.parse(r.text).data.say, 'hello'))
        .then(() => stopped(service))
        // the other services keep listening as they did
        .then(() => started(new framework.HTTPService('other', { port: 0, register: false })))
        .then(other => { assert.strictEqual(other.server.address().address, '0.0.0.0'); return stopped(other); })
        .then(() => outside.length);
};

freePort().then(run).then(n => {
    from('rimraf').sync(tmp);
    console.log('PASS Knowledge service is Jibo-only (' + ROUTES.length + ' calls, ' + n + ' network addresses refused)');
    process.exit(0);
}).catch(err => { fs.writeSync(2, (err.stack || err) + '\n'); from('rimraf').sync(tmp); process.exit(1); });
