'use strict';
// One-time DeepID -> ResNet face conversion (usr/local/lib/jibo/face-convert.js) against a fake identity service,
// plus jibo-service-start's identifier choice. Needs curl and tar. Also run with Node 6.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const child = require('child_process');
const fc = require('../usr/local/lib/jibo/face-convert.js');

const CONFIG = path.join(__dirname, '../usr/local/etc/jibo-identity-service.json');
assert.strictEqual(JSON.parse(fs.readFileSync(CONFIG, 'utf8')).IdentityService.engine.identifier.identifier_type, 'resnetfaceid',
    'ResNet is the shipped identifier');

// Fake jibo-identity-service: create/remove/train/list/recognize, state saved in the identifier's data file.
// A photo whose bytes say BROKEN is not learned; FAKE_DIE_AFTER=n exits after n trainings (a power cut).
const FAKE = `
const fs = require('fs'), http = require('http');
const cfg = JSON.parse(fs.readFileSync(process.argv[3], 'utf8')).IdentityService;
const file = cfg.engine.identifier.resnetfaceid.filename;
let db = {}; try { db = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {}
const save = () => fs.writeFileSync(file, JSON.stringify(db));
const log = (m) => fs.appendFileSync(process.env.FAKE_LOG, m + '\\n');
log('start ' + cfg.serverPort + ' ' + cfg.registryPort + ' ' + cfg.engine.identifier.identifier_type + ' ' + (process.env.LD_PRELOAD || '-'));
let trains = 0;
http.createServer((req, res) => {
    let body = ''; req.on('data', (d) => { body += d; }); req.on('end', () => {
        const op = req.url.split('/').pop();
        const done = (code, out) => { res.writeHead(code); res.end(out ? JSON.stringify(out) : ''); };
        if (op === 'list') return done(200, { face: Object.keys(db).map((n) => ({ name: n, examples: db[n] })) });
        const name = (body.match(/"name":"([^"]+)"/) || [])[1];
        const who = (body.match(/jpg (\\S+)/) || [])[1];
        log(op + ' ' + (op === 'recognize' ? who : name));
        if (op === 'create') { if (db[name] !== undefined) return done(400); db[name] = 0; save(); return done(204); }
        if (op === 'remove') { delete db[name]; save(); return done(204); }
        if (op === 'train') {
            if (process.env.FAKE_DIE_AFTER && ++trains > Number(process.env.FAKE_DIE_AFTER)) process.exit(1);
            if (/BROKEN/.test(body)) return done(400);
            db[name]++; save(); return done(204);
        }
        if (op === 'recognize') {
            return done(200, { hypotheses: Object.keys(db).map((n) => ({ name: n, kind: 'face', confidence: n === who ? 1 : 0.3 })) });
        }
        done(404);
    });
}).listen(cfg.serverPort, '127.0.0.1');
`;

function mkdirp (d) { if (!fs.existsSync(d)) { mkdirp(path.dirname(d)); fs.mkdirSync(d); } }
let port = 18000 + (process.pid % 1000) * 2;

// A robot with DeepID data and enrolled people: {name: ['ok', 'bad', ...]} (one photo each).
function robot (people) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'faceconv-'));
    const P = fc.paths(root);
    mkdirp(P.faces); mkdirp(P.resnet + '/old'); mkdirp(P.identity + '/deepid/x');
    fs.writeFileSync(P.identity + '/deepid.data', 'deepid bytes');
    fs.writeFileSync(P.resnet + '/old/stale.png', 'old resnet crop');
    fs.writeFileSync(P.data, 'old resnet data');
    const subjects = Object.keys(people).map((name, n) => ({ key: name, value: { ptr_wrapper: { id: 2147483649 + n, data: {
        name: name, examples: people[name].map((kind, i) => {
            fs.writeFileSync(path.join(P.faces, name + i + '.jpg'), kind === 'ok' ? 'jpg ' + name + ' ' + i : 'BROKEN');
            return { timestamp: [1, i], examples: name + i + '.jpg', detection: { kind: 'face', confidence: 1 } };
        })
    } } } }));
    fs.writeFileSync(P.index, JSON.stringify({ subjects: subjects }));
    fs.writeFileSync(root + '/fake.js', FAKE);
    fs.writeFileSync(root + '/bin', '#!/bin/sh\nexec node ' + root + '/fake.js "$@"\n', { mode: 493 });
    fs.writeFileSync(root + '/preload.so', '');
    return { root: root, P: P, log: root + '/fake.log' };
}

function convert (r, extra) {
    process.env.FAKE_LOG = r.log;
    port += 2;
    const restarts = [];
    const opts = Object.assign({
        root: r.root, bin: r.root + '/bin', config: CONFIG, port: port, preload: r.root + '/preload.so', lock: r.root + '/lock',
        now: new Date(2026, 11, 14),
        restartLive: () => restarts.push(1),
        liveNames: () => JSON.parse(fs.readFileSync(r.P.data, 'utf8'))
    }, extra);
    const result = fc.run(opts);
    return { result: result, restarts: restarts.length };
}
const calls = (r) => fs.existsSync(r.log) ? fs.readFileSync(r.log, 'utf8').trim().split('\n') : [];
const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));

// Converts everyone, keeps DeepID + a backup, restarts the live service once, and is idempotent.
{
    const r = robot({ zane: ['ok', 'ok', 'bad'], zoe: ['ok', 'ok'], gone: [] });
    const out = convert(r);
    assert.deepStrictEqual(out, { result: 'done', restarts: 1 });
    const done = read(r.P.done);
    assert.deepStrictEqual(done.people, { zane: 2, zoe: 2, gone: 0 }, 'everyone, even a person with no photos, stays enrolled');
    assert.strictEqual(done.backup, r.root + '/var/jibo/face-backup-20261214/identity.tar');
    assert.deepStrictEqual(read(r.P.data), { zane: 2, zoe: 2, gone: 0 }, 'ResNet data written at its live path');
    assert(!fs.existsSync(r.P.resnet + '/old'), 'stale ResNet crops are not mixed in');
    assert.strictEqual(fs.readFileSync(r.P.identity + '/deepid.data', 'utf8'), 'deepid bytes', 'DeepID data kept for fallback');
    const tar = child.spawnSync('tar', ['tf', done.backup], { encoding: 'utf8' }).stdout;
    ['identity/deepid.data', 'identity/faces/index.json', 'identity/resnetfaceid.data', 'identity/resnet/old/stale.png']
        .forEach((f) => assert(tar.indexOf(f) >= 0, 'backup has ' + f));
    assert(fs.existsSync(r.root + '/var/jibo/face-backup-20261214/jibo-identity-service.json'));
    assert(!fs.existsSync(r.P.stage) && !fs.existsSync(r.P.attempts) && !fs.existsSync(r.root + '/lock'), 'cleans up');
    const log = calls(r);
    assert.strictEqual(log.filter((l) => /^start /.test(l)).length, 2, 'service restarted once to prove the data reloads');
    assert.strictEqual(log[0], 'start ' + port + ' 1 resnetfaceid ' + r.root + '/preload.so', 'private port, no registry, ModernFace');
    assert.deepStrictEqual(log.filter((l) => /^recognize/.test(l)), ['recognize zane', 'recognize zoe'],
        'self-check on one photo per learned person');
    assert(/zane: 2\/3 photos/.test(fs.readFileSync(r.P.log, 'utf8')));
    assert.deepStrictEqual(convert(r), { result: 'done', restarts: 0 }, 'second run does nothing');
    assert.strictEqual(calls(r).length, log.length);
}

// A power cut mid-way: the next run resumes (people already learned are not redone) and backs up only once.
{
    const r = robot({ a: ['ok', 'ok'], b: ['ok', 'ok'], c: ['ok'] });
    process.env.FAKE_DIE_AFTER = '3';
    assert.strictEqual(convert(r).result, 'retry'); // the service dies under it
    delete process.env.FAKE_DIE_AFTER;
    assert(!fs.existsSync(r.P.done) && !fs.existsSync(r.P.failed));
    assert.strictEqual(read(r.P.attempts).attempts, 1);
    fs.writeFileSync(r.log, '');
    // A converter killed with the robot leaves its lock behind (dead pid): take it over.
    mkdirp(r.root + '/lock'); fs.writeFileSync(r.root + '/lock/pid', '999999');
    assert.strictEqual(convert(r).result, 'done');
    const log = calls(r);
    assert.strictEqual(log.filter((l) => l === 'create a').length, 0, 'a was finished before the cut');
    assert.deepStrictEqual(log.filter((l) => /^(create|remove) b/.test(l)), ['remove b', 'create b'], 'half-done b is redone');
    assert.deepStrictEqual(read(r.P.done).people, { a: 2, b: 2, c: 1 });
    assert.strictEqual(fs.readdirSync(r.root + '/var/jibo').filter((f) => /^face-backup-/.test(f)).length, 1);
}

// Someone nobody can learn: retried on the next 2 boots, then it falls back to DeepID for good.
{
    const r = robot({ a: ['ok'], b: ['bad', 'bad'] });
    assert.strictEqual(convert(r).result, 'retry');
    assert.strictEqual(convert(r).result, 'retry');
    assert.deepStrictEqual(convert(r), { result: 'failed', restarts: 0 });
    assert(/no photo of b/.test(read(r.P.failed).error));
    assert(!fs.existsSync(r.P.done));
    assert.strictEqual(convert(r).result, 'failed', 'and stays there');
    assert.strictEqual(fs.readFileSync(r.P.identity + '/deepid.data', 'utf8'), 'deepid bytes');
}

// Enrolment during the conversion: not swapped, redone from scratch next time.
{
    const r = robot({ a: ['ok'] });
    const index = fs.readFileSync(r.P.index, 'utf8');
    process.env.FAKE_LOG = r.log;
    let touched = false;
    const orig = child.spawnSync;
    child.spawnSync = function (cmd, args) {
        if (cmd === 'curl' && !touched && /train$/.test(args[args.length - 1])) { touched = true; fs.writeFileSync(r.P.index, index + ' '); }
        return orig.apply(child, arguments);
    };
    try { assert.strictEqual(convert(r).result, 'retry'); } finally { child.spawnSync = orig; }
    assert(!fs.existsSync(r.P.stage + '/progress.json'));
    assert.strictEqual(convert(r).result, 'done');
}

// Live service doesn't come back with everyone on ResNet: automatic fallback to DeepID.
{
    const r = robot({ a: ['ok'], b: ['ok'] });
    const out = convert(r, { liveNames: () => ({ a: 1 }) });
    assert.deepStrictEqual(out, { result: 'failed', restarts: 2 });
    assert(!fs.existsSync(r.P.done) && fs.existsSync(r.P.failed));
}

// Another converter running: leave it alone.
{
    const r = robot({ a: ['ok'] });
    mkdirp(r.root + '/lock'); fs.writeFileSync(r.root + '/lock/pid', String(process.pid));
    assert.strictEqual(convert(r).result, 'busy');
}

// jibo-service-start: DeepID + converter until converted (or never, once it failed), shipped ResNet config after.
{
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'faceconv-start-'));
    const id = root + '/identity';
    mkdirp(id);
    fs.writeFileSync(root + '/conv', '#!/bin/sh\necho ran >> ' + root + '/conv.log\n', { mode: 493 });
    const wrapper = root + '/start';
    fs.writeFileSync(wrapper, fs.readFileSync(path.join(__dirname, '../usr/local/bin/jibo-service-start'), 'utf8')
        .replace(/\/var\/jibo\/identity/g, id).replace(/\/run\/jibo-identity-deepid\.json/g, root + '/deepid.json')
        .replace(/\/usr\/local\/bin\/jibo-face-convert/g, root + '/conv').replace(/\/run\/jibo-runtime-ready/g, root)
        .replace(/\/usr\/bin\/node -e/g, 'true'));
    const start = () => child.spawnSync('sh', [wrapper, 'identity', '/bin/echo', '-c', CONFIG], { encoding: 'utf8' }).stdout.trim();
    const conv = () => { child.spawnSync('sleep', ['0.3']); return fs.existsSync(root + '/conv.log') ? fs.readFileSync(root + '/conv.log', 'utf8') : ''; };
    assert.strictEqual(start(), '-c ' + root + '/deepid.json');
    const cfg = JSON.parse(fs.readFileSync(root + '/deepid.json', 'utf8'));
    assert.strictEqual(cfg.IdentityService.engine.identifier.identifier_type, 'deepid');
    cfg.IdentityService.engine.identifier.identifier_type = 'resnetfaceid';
    assert.deepStrictEqual(cfg, JSON.parse(fs.readFileSync(CONFIG, 'utf8')), 'only the identifier differs');
    assert.strictEqual(conv(), 'ran\n');
    fs.writeFileSync(id + '/.resnet-convert-failed', '{}');
    assert.strictEqual(start(), '-c ' + root + '/deepid.json');
    assert.strictEqual(conv(), 'ran\n', 'not after it failed');
    fs.writeFileSync(id + '/.resnet-converted', '{}');
    assert.strictEqual(start(), '-c ' + CONFIG);
    assert.strictEqual(conv(), 'ran\n');
    // Enrolment photos go through ModernFace when it is installed (identity only; the converter preloads its own).
    fs.writeFileSync(root + '/show', '#!/bin/sh\necho \"[$LD_PRELOAD]\"\n', { mode: 493 });
    const preload = (service) => child.spawnSync('sh', [wrapper, service, root + '/show', '-c', CONFIG],
        { encoding: 'utf8', env: Object.assign({}, process.env, { LD_PRELOAD: '' }) }).stdout.trim();
    fs.writeFileSync(wrapper, fs.readFileSync(wrapper, 'utf8').replace(/\/usr\/local\/lib\/libJiboModernFace\.so/g, root + '/mf.so'));
    assert.strictEqual(preload('identity'), '[]', 'not installed: nothing preloaded');
    fs.writeFileSync(root + '/mf.so', '');
    assert.strictEqual(preload('identity'), '[' + root + '/mf.so]');
    assert.strictEqual(preload('tts'), '[]', 'other services are left alone');
}

console.log('face-convert ok');
