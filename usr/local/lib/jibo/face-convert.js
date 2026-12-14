'use strict';
// One-time switch of face ID from DeepID (stock) to ResNet: DeepID matches lighting more than faces, so 5x1's
// detector made it greet everyone as one person. Every enrolled person is learned again from the photos the robot
// already keeps (faces/*.jpg), by a second, private identity service (port 8499, not in the registry) built with the
// ResNet identifier, so the live service keeps working on DeepID until the swap. Nothing leaves the robot.
// jibo-service-start runs the live service on DeepID until .resnet-converted exists, and starts this when it doesn't.
const fs = require('fs');
const path = require('path');
const child = require('child_process');

const IDENTITY_BIN = '/usr/local/bin/jibo-identity-service';
const MAX_ATTEMPTS = 3;

function paths (root) {
    const id = root + '/var/jibo/identity';
    return {
        jibo: root + '/var/jibo',
        identity: id,
        faces: id + '/faces',
        index: id + '/faces/index.json',
        resnet: id + '/resnet',
        data: id + '/resnetfaceid.data',
        done: id + '/.resnet-converted',
        failed: id + '/.resnet-convert-failed',
        attempts: id + '/.resnet-convert-attempts',
        stage: root + '/var/jibo/face-convert',
        log: root + '/var/jibo/face-convert.log'
    };
}

// faces/index.json (cereal JSON): [{name, examples: [{examples: '<uuid>.jpg', detection}]}]
function readSubjects (P) {
    if (!fs.existsSync(P.index)) return [];
    return JSON.parse(fs.readFileSync(P.index, 'utf8')).subjects.map((s) => {
        const d = s.value.ptr_wrapper.data;
        return { name: d.name, examples: d.examples.map((e) => ({ file: e.examples, detection: e.detection })) };
    });
}

// The private service: same config, ResNet, own port, no registry (else LPS could pick it), its own scratch faces
// folder, but ResNet's files at their live paths so the paths inside resnetfaceid.data stay right after the swap.
function stageConfig (text, P, port) {
    const cfg = JSON.parse(text);
    const svc = cfg.IdentityService;
    cfg.WebCore.serverPort = svc.serverPort = port;
    svc.registryPort = 1;
    svc.engine.manager.directory = P.stage + '/faces';
    const id = svc.engine.identifier;
    id.identifier_type = 'resnetfaceid';
    id.resnetfaceid.jlf = P.resnet;
    id.resnetfaceid.filename = P.data;
    return JSON.stringify(cfg, null, 4);
}

function curl (args) {
    const r = child.spawnSync('curl', ['-s', '-m', '60', '-w', '\n%{http_code}'].concat(args), { encoding: 'utf8' });
    const out = String(r.stdout || '');
    const cut = out.lastIndexOf('\n');
    return { code: Number(out.slice(cut + 1)) || 0, body: out.slice(0, cut) };
}

function listNames (port) {
    const r = curl(['http://127.0.0.1:' + port + '/identity/list']);
    if (r.code !== 200) return null;
    const out = {};
    JSON.parse(r.body).face.forEach((s) => { out[s.name] = s.examples; });
    return out;
}

function sleep (s) { child.spawnSync('sleep', [String(s)]); }

function startService (opts, P, cfgPath) {
    const env = Object.assign({}, process.env, { GLOG_minloglevel: '2' });
    // ModernFace finds the face in every stored photo; Jibo's old finder missed about half of them on .168.
    if (opts.preload && fs.existsSync(opts.preload)) env.LD_PRELOAD = opts.preload;
    const out = fs.openSync(P.stage + '/service.log', 'a');
    const proc = child.spawn(opts.bin, ['-c', cfgPath], { env: env, stdio: ['ignore', out, out] });
    fs.closeSync(out);
    for (let i = 0; i < 120; i++) {
        if (listNames(opts.port)) return proc;
        sleep(0.5);
    }
    proc.kill('SIGKILL');
    throw new Error('the conversion identity service did not start');
}

function stopService (proc) {
    if (!proc) return;
    proc.kill('SIGKILL');
    sleep(1); // we block the event loop, so proc's exit event can't be awaited; SIGKILL frees the port at once
}

function json (file, fallback) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (err) { return fallback; }
}

function rmrf (p) {
    if (!fs.existsSync(p)) return;
    if (fs.lstatSync(p).isDirectory()) {
        fs.readdirSync(p).forEach((n) => rmrf(path.join(p, n)));
        fs.rmdirSync(p);
    } else fs.unlinkSync(p);
}

function today (now) {
    const d = now || new Date();
    return '' + d.getFullYear() + ('0' + (d.getMonth() + 1)).slice(-2) + ('0' + d.getDate()).slice(-2);
}

// Whole identity folder + identity config, once, before anything changes. Never overwrites an earlier backup.
function backup (P, opts) {
    const dir = P.jibo + '/face-backup-' + today(opts.now);
    const tar = dir + '/identity.tar';
    if (fs.existsSync(tar)) return tar;
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, 0o700);
    const r = child.spawnSync('tar', ['cf', tar + '.part', '-C', P.jibo, 'identity'], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error('backup failed: ' + (r.stderr || r.error));
    fs.renameSync(tar + '.part', tar);
    if (fs.existsSync(opts.config)) fs.writeFileSync(dir + '/jibo-identity-service.json', fs.readFileSync(opts.config));
    return tar;
}

function restartLive () {
    fs.readdirSync('/proc').filter((p) => /^\d+$/.test(p)).forEach((pid) => {
        let cmd;
        try { cmd = fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8'); } catch (err) { return; }
        if (cmd.split('\0')[0] === IDENTITY_BIN) { try { process.kill(Number(pid), 'SIGKILL'); } catch (err) { /* gone */ } }
    });
}

function liveNames (port) {
    for (let i = 0; i < 90; i++) {
        const names = listNames(port);
        if (names) return names;
        sleep(1);
    }
    return null;
}

function md5 (file) {
    return fs.existsSync(file) ? require('crypto').createHash('md5').update(fs.readFileSync(file)).digest('hex') : '';
}

function convert (opts, P, state, log) {
    const indexSum = md5(P.index);
    const subjects = readSubjects(P);
    if (!fs.existsSync(P.stage)) fs.mkdirSync(P.stage, 0o700);
    const progressFile = P.stage + '/progress.json';
    let progress = json(progressFile, null);
    if (!progress) {
        // Fresh start: old ResNet data (in the backup) goes, so nothing stale mixes in.
        rmrf(P.resnet);
        rmrf(P.data);
        rmrf(P.stage + '/faces');
        progress = {};
        fs.writeFileSync(progressFile, '{}');
    }
    if (!fs.existsSync(P.stage + '/faces')) fs.mkdirSync(P.stage + '/faces', 0o700);
    const cfgPath = P.stage + '/identity.json';
    fs.writeFileSync(cfgPath, stageConfig(fs.readFileSync(opts.config, 'utf8'), P, opts.port));
    const base = 'http://127.0.0.1:' + opts.port + '/identity/';
    let proc = startService(opts, P, cfgPath);
    try {
        const have = listNames(opts.port);
        subjects.forEach((s) => {
            if (progress[s.name] !== undefined) return; // done in an earlier, interrupted run
            if (have[s.name] !== undefined) curl(['-X', 'POST', '-d', JSON.stringify({ name: s.name, kind: 'face' }), base + 'remove']);
            const made = curl(['-X', 'POST', '-d', JSON.stringify({ name: s.name, kind: 'face' }), base + 'create']);
            if (made.code !== 204) throw new Error('create ' + s.name + ': HTTP ' + made.code);
            fs.writeFileSync(P.stage + '/train.json', JSON.stringify({ name: s.name, kind: 'face' }));
            let trained = 0;
            s.examples.forEach((e) => {
                const photo = path.join(P.faces, e.file);
                if (!fs.existsSync(photo)) return log('missing photo ' + e.file + ' (' + s.name + ')');
                const r = curl(['-F', 'json=@' + P.stage + '/train.json;type=application/json',
                    '-F', 'file=@' + photo + ';type=image/jpeg', base + 'train']);
                if (r.code === 204) trained++;
                else if (!r.code) throw new Error('the conversion identity service stopped answering');
                else log('photo ' + e.file + ' (' + s.name + ') not learned: HTTP ' + r.code);
            });
            if (s.examples.length && !trained) throw new Error('no photo of ' + s.name + ' could be learned');
            progress[s.name] = trained;
            fs.writeFileSync(progressFile, JSON.stringify(progress));
            log(s.name + ': ' + trained + '/' + s.examples.length + ' photos');
        });
        // Reload from disk (proves resnetfaceid.data loads), then every person must be there and win on their own photo.
        stopService(proc);
        proc = startService(opts, P, cfgPath);
        const loaded = listNames(opts.port);
        subjects.forEach((s) => {
            if (loaded[s.name] !== progress[s.name]) throw new Error('reload: ' + s.name + ' has ' + loaded[s.name] + ' photos, expected ' + progress[s.name]);
            const e = s.examples.filter((x) => fs.existsSync(path.join(P.faces, x.file)))[0];
            if (!e || !progress[s.name]) return;
            fs.writeFileSync(P.stage + '/recognize.json', JSON.stringify({ kind: 'face', detection: e.detection }));
            const r = curl(['-F', 'json=@' + P.stage + '/recognize.json;type=application/json',
                '-F', 'file=@' + path.join(P.faces, e.file) + ';type=image/jpeg', base + 'recognize']);
            const top = r.code === 200 && JSON.parse(r.body).hypotheses.sort((a, b) => b.confidence - a.confidence)[0];
            if (!top || top.name !== s.name) throw new Error('self-check: ' + s.name + "'s photo matched " + (top ? top.name : 'nobody (HTTP ' + r.code + ')'));
        });
    } finally {
        stopService(proc);
    }
    // Someone enrolled while we worked: start over next time (the attempt counter still bounds it).
    if (md5(P.index) !== indexSum) {
        rmrf(progressFile);
        throw new Error('faces changed during the conversion');
    }
    return progress;
}

// Returns 'done', 'failed', 'busy' or 'retry'.
function run (options) {
    const opts = Object.assign({
        root: '', bin: IDENTITY_BIN, config: '/usr/local/etc/jibo-identity-service.json', port: 8499, livePort: 8489,
        preload: '/usr/local/lib/libJiboModernFace.so', lock: '/run/jibo-face-convert.lock', delay: 0,
        restartLive: restartLive, liveNames: liveNames
    }, options);
    const P = paths(opts.root);
    const log = (msg) => fs.appendFileSync(P.log, new Date().toISOString() + ' ' + msg + '\n');
    if (fs.existsSync(P.done)) return 'done';
    if (fs.existsSync(P.failed)) return 'failed';
    try { fs.mkdirSync(opts.lock); } catch (err) {
        const pid = Number(json(opts.lock + '/pid', 0));
        if (pid && fs.existsSync('/proc/' + pid)) return 'busy';
    }
    fs.writeFileSync(opts.lock + '/pid', String(process.pid));
    try {
        if (opts.delay) sleep(opts.delay); // don't compete with boot
        const state = json(P.attempts, { attempts: 0 });
        state.attempts++;
        fs.writeFileSync(P.attempts, JSON.stringify(state));
        log('attempt ' + state.attempts);
        let progress;
        try {
            if (!state.backup) {
                state.backup = backup(P, opts);
                fs.writeFileSync(P.attempts, JSON.stringify(state));
                log('backup ' + state.backup);
            }
            progress = convert(opts, P, state, log);
        } catch (err) {
            log('failed: ' + err.message);
            if (state.attempts < MAX_ATTEMPTS) return 'retry';
            // Fallback: the live service stays on DeepID with its untouched data.
            fs.writeFileSync(P.failed, JSON.stringify({ date: new Date().toISOString(), error: err.message, backup: state.backup }));
            return 'failed';
        }
        fs.writeFileSync(P.done, JSON.stringify({ date: new Date().toISOString(), people: progress, backup: state.backup }));
        rmrf(P.attempts);
        rmrf(P.stage);
        log('converted ' + Object.keys(progress).length + ' people; restarting the identity service on ResNet');
        opts.restartLive();
        const live = opts.liveNames(opts.livePort);
        const missing = live ? Object.keys(progress).filter((n) => live[n] === undefined) : ['(service down)'];
        if (missing.length) {
            fs.renameSync(P.done, P.failed);
            log('live check failed (' + missing.join(', ') + '); back to DeepID');
            opts.restartLive();
            return 'failed';
        }
        log('live service on ResNet with ' + Object.keys(live).length + ' people');
        return 'done';
    } finally {
        rmrf(opts.lock);
    }
}

module.exports = { run: run, paths: paths, stageConfig: stageConfig, readSubjects: readSubjects, curl: curl };
