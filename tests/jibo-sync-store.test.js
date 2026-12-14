'use strict';
// JiboSync store: one robot's face + voice enrollment exported and installed on another robot.
// Faces are learned again by the receiving robot's identity service (a fake one here, which keeps faces/index.json
// like the real one). Needs curl. Run with Node 6: NODE=/root/node6/.../node tests/jibo-sync-store.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const childProcess = require('child_process');
const store = require('../usr/local/lib/jibo/jibo-sync-store.js');

function tmpRoot (name) {
    const r = fs.mkdtempSync(path.join(os.tmpdir(), 'jibosync-' + name + '-'));
    ['/var/jibo/identity/deepid', '/var/jibo/identity/faces', '/var/jibo/asr/sensory_data_td/audio',
        '/var/jibo/asr/sensory_data_td/pending_audio'].forEach((d) => mkdirp(r + d));
    return r;
}
function mkdirp (d) { if (!fs.existsSync(d)) { mkdirp(path.dirname(d)); fs.mkdirSync(d); } }
function tail (seed) {
    const b = Buffer.alloc(741);
    for (let i = 0; i < b.length; i++) b[i] = (i * 31 + seed * 7) & 0xff; // opaque embedding bytes
    return b;
}
const writeIndex = (P, subjects) => fs.writeFileSync(P.index, JSON.stringify({ subjects: subjects.map((s, i) => ({ key: s.name, value: { ptr_wrapper: { id: 0x80000001 + i, data: s } } })) }));
const readIndex = (P) => JSON.parse(fs.readFileSync(P.index, 'utf8')).subjects.map((s) => s.value.ptr_wrapper.data);

// A robot with face subjects (5 DeepID crops + 5 frames each) and optional voice recordings.
function robot (name, people) {
    const r = tmpRoot(name);
    const P = store.paths(r);
    const blocks = [];
    const subjects = [];
    people.forEach((p, n) => {
        const crops = [];
        mkdirp(path.join(P.deepid, p.id));
        for (let i = 0; i < 5; i++) {
            const crop = p.id + '-crop' + i + '.png';
            fs.writeFileSync(path.join(P.deepid, p.id, crop), 'png ' + p.id + ' ' + i);
            crops.push('/var/jibo/identity/deepid/' + p.id + '/' + crop);
            fs.writeFileSync(path.join(P.faces, p.id + '-frame' + i + '.jpg'), 'jpg ' + p.id + ' ' + i);
        }
        blocks.push({ key: p.id, name: p.id, crops: crops, tail: tail(n + p.id.length) });
        subjects.push({ name: p.id, examples: [0, 1, 2, 3, 4].map((i) => ({ timestamp: [p.last || 1000, i], examples: p.id + '-frame' + i + '.jpg', detection: { confidence: 1.5 } })) });
        if (p.voice) {
            mkdirp(path.join(P.audio, p.id));
            [1, 2].forEach((i) => fs.writeFileSync(path.join(P.audio, p.id, '2026-09-16T19.22.1' + i + '.000Z.enroll.' + p.id + '.gid-x.1.GOOD.pcm'), 'pcm ' + p.id + i));
        }
    });
    fs.writeFileSync(P.data, store.writeDeepId(blocks));
    writeIndex(P, subjects);
    return r;
}

// Fake live identity service for one robot root: list/create/remove/train like the real one, keeping
// faces/index.json and the photos; a photo saying BROKEN has no face. Logs each call.
const FAKE = `
const fs = require('fs'), http = require('http'), path = require('path');
const faces = process.argv[2] + '/var/jibo/identity/faces', index = faces + '/index.json';
const read = () => JSON.parse(fs.readFileSync(index, 'utf8')).subjects.map((s) => s.value.ptr_wrapper.data);
const write = (subs) => fs.writeFileSync(index, JSON.stringify({ subjects: subs.map((s, i) => ({ key: s.name, value: { ptr_wrapper: { id: 0x80000001 + i, data: s } } })) }));
let n = 0, clock = 5000;
http.createServer((req, res) => {
    let body = ''; req.setEncoding('latin1'); req.on('data', (d) => { body += d; }); req.on('end', () => {
        const op = req.url.split('/').pop(), subs = read();
        const done = (code, out) => { res.writeHead(code); res.end(out ? JSON.stringify(out) : ''); };
        if (op === 'list') return done(200, { face: subs.map((s) => ({ name: s.name, examples: s.examples.length })) });
        const name = (body.match(/"name":"([^"]+)"/) || [])[1];
        fs.appendFileSync(process.argv[2] + '/fake.log', op + ' ' + name + '\\n');
        const at = subs.findIndex((s) => s.name === name);
        if (op === 'create') { if (at >= 0) return done(400); subs.push({ name: name, examples: [] }); write(subs); return done(204); }
        if (op === 'remove') { if (at < 0) return done(404); subs[at].examples.forEach((e) => fs.unlinkSync(path.join(faces, e.examples))); subs.splice(at, 1); write(subs); return done(204); }
        if (op === 'train') {
            const photo = (body.match(/(jpg|BROKEN) [^\\r]*/) || [''])[0];
            if (at < 0 || !photo || /BROKEN/.test(photo)) return done(400);
            const file = 'learned' + (++n) + '.jpg';
            fs.writeFileSync(path.join(faces, file), photo);
            subs[at].examples.push({ timestamp: [clock++, 0], examples: file, detection: { confidence: 1 } }); write(subs); return done(204);
        }
        done(404);
    });
}).listen(0, '127.0.0.1', function () { console.log('ready ' + this.address().port); });
`;
// Starts the fake service for root, runs fn(port), then stops it.
function withIdentity (root, fn) {
    const proc = childProcess.spawn(process.execPath, ['-e', FAKE, '-', root]);
    return new Promise((resolve) => proc.stdout.once('data', (line) => resolve(Number(String(line).split(' ')[1]))))
        .then(fn).then((v) => { proc.kill(); return v; }, (err) => { proc.kill(); throw err; });
}
const calls = (root) => fs.readFileSync(root + '/fake.log', 'utf8').trim().split('\n');
function request (port, p, body) {
    return new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: port, path: p, method: body === undefined ? 'GET' : 'POST' }, (res) => {
            let text = '';
            res.on('data', (d) => { text += d; });
            res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
        });
        req.on('error', reject);
        req.end(body === undefined ? undefined : JSON.stringify(body));
    });
}
const photoCopies = () => fs.readdirSync(os.tmpdir()).filter((f) => /^jibosync-\w{6}$/.test(f));

const a = robot('a', [{ id: 'alice-a', voice: true, last: 2000 }, { id: 'bob-a' }]);
const b = robot('b', [{ id: 'carol-b' }, { id: 'alice-b', last: 1000 }]);
const PB = store.paths(b);

// Summary: who has a face / voice and when it was enrolled.
const sumA = store.summary(a);
assert.deepStrictEqual(Object.keys(sumA.faces), ['alice-a', 'bob-a']);
assert.deepStrictEqual(sumA.faces['alice-a'], { examples: 5, last: 2000000 });
assert.deepStrictEqual(sumA.voices, { 'alice-a': { stamp: Date.parse('2026-09-16T19:22:12.000Z') } });

// Export Alice from robot A: her enrolment photos + times (no identifier files: robots may run different ones), voice.
const alice = JSON.parse(JSON.stringify(store.exportPerson(a, 'alice-a')));
assert.deepStrictEqual(Object.keys(alice.face).sort(), ['frames', 'subject']);
assert.strictEqual(alice.face.frames.length, 5);
assert.strictEqual(Buffer.from(alice.face.frames[0].data, 'base64').toString(), 'jpg alice-a 0');
assert.deepStrictEqual(alice.face.subject.examples[0], { timestamp: [2000, 0] });
assert.strictEqual(alice.voice.pcms.length, 2);
assert.strictEqual(store.exportPerson(a, 'bob-a').voice, null, 'no recordings = no voice');
assert.throws(() => store.exportPerson(a, '../etc'), /bad person id/);

const copiesBefore = photoCopies().length;
const deepidB = fs.readFileSync(PB.data);
withIdentity(b, (port) => {
    // Install her on robot B under B's own id for the same person: B's identity service learns her photos again
    // (replacing B's older face); B's identifier files are left to the service.
    const oldFrames = fs.readdirSync(PB.faces).filter((f) => f.indexOf('alice-b') === 0);
    const result = store.importPeople(b, [{ id: 'alice-b', from: 'alice-a', face: alice.face, voice: alice.voice }], port);
    assert.deepStrictEqual(result, { faceIds: ['alice-b'], voiceIds: ['alice-b'], errors: [] });
    assert.deepStrictEqual(calls(b), ['remove alice-b', 'create alice-b'].concat([0, 1, 2, 3, 4].map(() => 'train alice-b')));
    const subs = readIndex(PB);
    assert.deepStrictEqual(subs.map((s) => s.name), ['carol-b', 'alice-b'], 'Carol is kept');
    assert.deepStrictEqual(subs[1].examples.map((e) => fs.readFileSync(path.join(PB.faces, e.examples), 'utf8')),
        [0, 1, 2, 3, 4].map((i) => 'jpg alice-a ' + i), 'her photos, learned here');
    oldFrames.forEach((f) => assert.ok(!fs.existsSync(path.join(PB.faces, f)), 'replaced frames are deleted: ' + f));
    assert.ok(fs.existsSync(path.join(PB.faces, 'carol-b-frame0.jpg')), "other people's frames stay");
    assert.strictEqual(Buffer.compare(fs.readFileSync(PB.data), deepidB), 0, 'identifier files are not edited');
    assert.strictEqual(photoCopies().length, copiesBefore, 'temporary photo copies removed');
    // Her enrolment time stays robot A's, so A doesn't take her back as a newer face on the next sync...
    assert.strictEqual(store.summary(b).faces['alice-b'].last, 2000000);
    // ...until she enrols again here.
    const again = readIndex(PB);
    again[1].examples[0].timestamp = [9999, 0];
    writeIndex(PB, again);
    assert.strictEqual(store.summary(b).faces['alice-b'].last, 9999000);

    // Voice: staged under the local id. createSpeakerModel leaves the recordings in pending_audio (seen on a real
    // robot): commitVoice moves them to audio/<id>, where the summary looks, so the next sync doesn't resend them.
    assert.deepStrictEqual(fs.readdirSync(path.join(PB.pending, 'alice-b')).sort(),
        ['2026-09-16T19.22.11.000Z.enroll.alice-b.gid-x.1.GOOD.pcm', '2026-09-16T19.22.12.000Z.enroll.alice-b.gid-x.1.GOOD.pcm'], 'recordings staged under the local id');
    assert.strictEqual(store.summary(b).voices['alice-b'], undefined);
    assert.deepStrictEqual(store.commitVoice(b, 'alice-b'), { id: 'alice-b', recordings: 2 });
    assert.deepStrictEqual(fs.readdirSync(path.join(PB.pending, 'alice-b')), []);
    assert.strictEqual(store.summary(b).voices['alice-b'].stamp, Date.parse('2026-09-16T19:22:12.000Z'));
    assert.throws(() => store.commitVoice(b, 'alice-b'), /no staged recordings/);
    assert.deepStrictEqual(store.forgetVoice(b, 'alice-b'), { id: 'alice-b', removed: 2 });
    assert.ok(!fs.existsSync(path.join(PB.audio, 'alice-b')) && !fs.existsSync(path.join(PB.pending, 'alice-b')));
    assert.strictEqual(store.summary(b).voices['alice-b'], undefined);

    // A new person is created; photos without a face are skipped, none at all leaves no empty person behind,
    // and one bad person doesn't stop the others; file names are checked.
    const bob = store.exportPerson(a, 'bob-a');
    bob.face.frames[1].data = Buffer.from('BROKEN').toString('base64');
    const dud = JSON.parse(JSON.stringify(bob.face));
    dud.frames.forEach((f) => { f.data = Buffer.from('BROKEN').toString('base64'); });
    const evil = JSON.parse(JSON.stringify(bob.face));
    evil.frames[0].name = '../../../etc/passwd';
    const r2 = store.importPeople(b, [{ id: 'dud-b', face: dud }, { id: 'evil-b', face: evil }, { id: 'bob-a', face: bob.face }], port);
    assert.deepStrictEqual(r2.faceIds, ['bob-a']);
    assert.deepStrictEqual(r2.errors, ['dud-b: no face found in its photos', 'evil-b: bad file name']);
    assert.deepStrictEqual(readIndex(PB).map((s) => [s.name, s.examples.length]), [['carol-b', 5], ['alice-b', 5], ['bob-a', 4]]);
    assert.throws(() => store.importPeople(b, [{ id: 'x/y', voice: alice.voice }], port), /bad person id/);
}).then(() => {
    // The identity service's 16-face limit: a 17th person is refused, replacing one at the limit is fine.
    const full = robot('full', Array.apply(null, Array(16)).map((_, i) => ({ id: 'p' + i })));
    const bob = store.exportPerson(a, 'bob-a');
    return withIdentity(full, (port) => {
        assert.deepStrictEqual(store.importPeople(full, [{ id: 'bob-a', face: bob.face }], port).errors, ['bob-a: this Jibo already knows 16 faces']);
        assert.deepStrictEqual(store.importPeople(full, [{ id: 'p3', from: 'bob-a', face: bob.face }], port).faceIds, ['p3']);
    });
}).then(() => {
    // Forgetting a face: on a robot switched to ResNet the DeepID copy goes too; on DeepID the service already did it.
    const r = robot('forget', [{ id: 'x1' }, { id: 'x2' }, { id: 'x3' }]);
    const P = store.paths(r);
    fs.writeFileSync(P.stamps, JSON.stringify({ x2: { from: 1, local: 2 }, x3: { from: 1, local: 2 } }));
    const before = fs.readFileSync(P.data);
    assert.deepStrictEqual(store.forgetFace(r, 'x2'), { id: 'x2', deepid: false });
    assert.strictEqual(Buffer.compare(fs.readFileSync(P.data), before), 0, 'DeepID live: data untouched');
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(P.stamps, 'utf8')), { x3: { from: 1, local: 2 } });
    fs.writeFileSync(P.converted, '{}');
    assert.deepStrictEqual(store.forgetFace(r, 'x2'), { id: 'x2', deepid: true });
    const blocks = store.readDeepId(fs.readFileSync(P.data));
    assert.deepStrictEqual(blocks.map((x) => x.key), ['x1', 'x3']);
    assert.strictEqual(Buffer.compare(blocks[1].tail, store.readDeepId(before)[2].tail), 0, 'the others are kept verbatim');
    assert.ok(!fs.existsSync(path.join(P.deepid, 'x2')) && fs.existsSync(path.join(P.deepid, 'x1')));
    assert.deepStrictEqual(store.forgetFace(r, 'x2'), { id: 'x2', deepid: false }, 'twice is fine');
    assert.throws(() => store.forgetFace(r, '../x1'), /bad person id/);
}).then(() => {
    // The helper serves the same over HTTP on 127.0.0.1, learning faces through the (fake) identity service.
    const c = robot('c', [{ id: 'erin-c' }]);
    return withIdentity(c, (idPort) => {
        const helper = childProcess.spawn(process.execPath, ['-e', fs.readFileSync(path.join(__dirname, '../usr/local/bin/jibo-sync-helper'), 'utf8')
            .replace('#!/usr/bin/node', '').replace("require('/usr/local/lib/jibo/jibo-sync-store.js')", 'require(' + JSON.stringify(path.join(__dirname, '../usr/local/lib/jibo/jibo-sync-store.js')) + ')')],
        { env: Object.assign({}, process.env, { JIBO_SYNC_ROOT: c, JIBO_SYNC_HELPER_PORT: '0', JIBO_SYNC_HELPER_READY: '1', JIBO_SYNC_IDENTITY_PORT: String(idPort) }) });
        return new Promise((resolve) => helper.stdout.once('data', (line) => resolve(Number(String(line).split(' ')[1])))).then((port) => {
            return request(port, '/export?id=erin-c').then((r) => {
                assert.strictEqual(r.status, 200);
                assert.strictEqual(r.body.face.frames.length, 5);
                return request(port, '/import', { items: [{ id: 'dana-c', from: 'bob-a', face: store.exportPerson(a, 'bob-a').face }] });
            }).then((r) => {
                assert.strictEqual(r.status, 200, JSON.stringify(r.body));
                assert.deepStrictEqual(r.body.faceIds, ['dana-c']);
                assert.deepStrictEqual(readIndex(store.paths(c)).map((s) => s.name), ['erin-c', 'dana-c']);
                return request(port, '/face-gone?id=dana-c', {});
            }).then((r) => {
                assert.deepStrictEqual(r, { status: 200, body: { id: 'dana-c', deepid: false } });
                helper.kill();
            }, (err) => { helper.kill(); throw err; });
        });
    });
}).then(() => console.log('jibo-sync-store ok'), (err) => { console.error(err); process.exit(1); });
