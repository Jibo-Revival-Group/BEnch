'use strict';
// Signed OTA: jibo-apply-update refuses unsigned/mis-signed packages before ota.json, and the
// --continue path never extracts (tar) a package whose signature fails. Runs the real updater
// scripts with child_process.exec, syslog, X11 GUI and /var/jibo redirected, so nothing reboots.
// Works under host Node 6 and the robot's own node: TEST_NODE="qemu-arm -L <BEnch> <copy of usr/bin/node>".
var assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path'), child = require('child_process');
var SRC = path.join(__dirname, '../usr/lib/node_modules/@jibo/jibo-ota-updater/src');
var root = process.argv[2] === '--child' ? null : fs.mkdtempSync(path.join(os.tmpdir(), 'ota-sig-'));
function sh(cmd) { return child.execSync(cmd, { cwd: root, encoding: 'utf8' }); }

if (process.argv[2] === '--child') {
    // Child mode: stub the robot side effects, then run the updater script given in argv.
    var Module = require('module'), cp = require('child_process');
    var dir = process.env.OTA_TEST_ROOT, log = path.join(dir, 'exec.log');
    var stubs = { 'modern-syslog': { open: function () {}, init: function () {}, debug: function () {}, info: function () {},
        error: function () {}, LOG_PID: 0, LOG_ODELAY: 0, LOG_LOCAL0: 0 }, daemon: function () {} };
    stubs[path.join(SRC, 'gui')] = function () { this.setBackground = this.setPercent = this.incrementTo = function () {}; };
    var load = Module._load;
    Module._load = function (request, parent) {
        if (stubs[request]) return stubs[request];
        var full = parent && request[0] === '.' ? path.resolve(path.dirname(parent.filename), request) : null;
        return full && stubs[full] ? stubs[full] : load.apply(this, arguments);
    };
    cp.exec = function (cmd, opts, cb) {
        fs.appendFileSync(log, cmd + '\n');
        // What the real jibo-get-update does with BEaker's offer: the signature lands in ota-sigs.
        if (/jibo-get-update/.test(cmd) && fs.existsSync(path.join(dir, 'late.sig'))) fs.renameSync(path.join(dir, 'late.sig'), process.env.OTA_TEST_LATE);
        (typeof opts === 'function' ? opts : cb)(null, /jibo-get-update/.test(cmd) ? '{"toVersion":"2.0.1","url":"u","_id":"i","shaHash":"s"}' : '', '');
    };
    cp.spawn = function (cmd, args) { fs.appendFileSync(log, cmd + ' ' + args.join(' ') + '\n'); return { on: function () {} }; };
    var readFile = fs.readFile;
    fs.readFile = function (p, enc, cb) { return /operstate$/.test(p) ? cb(null, 'up\n') : readFile.apply(fs, arguments); };
    ['readFileSync', 'writeFileSync', 'writeFile', 'unlink', 'mkdirSync'].forEach(function (name) {
        var real = fs[name];
        fs[name] = function (p) {
            var args = Array.prototype.slice.call(arguments);
            if (typeof p === 'string' && p.indexOf('/var/jibo/') === 0) args[0] = path.join(dir, p.slice(1));
            return real.apply(fs, args);
        };
    });
    var realpath = fs.realpathSync;  // apply_os resolves the robot's rootfs partitions at load time
    fs.realpathSync = function (p) { return String(p).indexOf('/dev/disk/') === 0 ? p : realpath.apply(fs, arguments); };
    require(path.join(SRC, 'signature')).keyDir = path.join(dir, 'keys');
    var channel = require(path.join(SRC, 'channel')); // tests/ota-beta-channel.test.js
    channel.settingFile = path.join(dir, 'beta-updates.json'); channel.releaseFile = path.join(dir, 'tbd.json');
    process.argv = [process.argv[0], process.argv[3]].concat(process.argv.slice(4));
    require(process.argv[1]);
    return;
}

function run(script, args) {
    try { fs.unlinkSync(path.join(root, 'exec.log')); } catch (e) {}
    // TEST_NODE="qemu-arm -L <BEnch> <robot node>" runs the children on the robot's node too.
    var node = (process.env.TEST_NODE || process.execPath).split(' ');
    var r = child.spawnSync(node[0], node.slice(1).concat([__filename, '--child', path.join(SRC, script)]).concat(args),
        { encoding: 'utf8', env: Object.assign({}, process.env, { OTA_TEST_ROOT: root }) });
    var execs = fs.existsSync(path.join(root, 'exec.log')) ? fs.readFileSync(path.join(root, 'exec.log'), 'utf8') : '';
    return { status: r.status, out: r.stdout + r.stderr, execs: execs };
}
var otaJson = path.join(root, 'var/jibo/ota.json'), sigDir = path.join(root, 'var/jibo/ota-sigs');
function sign(key, subsystem, toVersion, file) {
    var sha = sh('sha256sum ' + file).split(' ')[0];
    fs.writeFileSync(path.join(root, 'stmt'), ['5x1-ota-v1', subsystem, toVersion, sha, ''].join('\n'));
    var sig = sh('openssl dgst -sha256 -sign ' + key + ' stmt | base64 | tr -d "\\n"');
    return { sha256: sha, sig: sig };
}
function queue(file, subsystem, to) {
    return run('apply-update.js', ['--source', file, '--subsystem', subsystem, '--from', '1.0.0', '--to', to,
        '--destination', '/opt/jibo/Jibo/Skills/x', '--filter', 'fcs']);
}

try {
    fs.mkdirSync(path.join(root, 'keys'));
    fs.mkdirSync(path.join(root, 'var')); fs.mkdirSync(path.join(root, 'var/jibo'));
    ['primary', 'backup', 'rogue'].forEach(function (k) {
        sh('openssl ecparam -name prime256v1 -genkey -noout -out ' + k + '.key 2>/dev/null');
        if (k !== 'rogue') sh('openssl ec -in ' + k + '.key -pubout -out keys/' + k + '.pem 2>/dev/null');
    });
    fs.writeFileSync(path.join(root, 'pkg.tar'), 'package bytes');
    var pkg = path.join(root, 'pkg.tar');
    var signature = require(path.join(SRC, 'signature'));
    signature.keyDir = path.join(root, 'keys');
    signature.sigDir = sigDir;

    // Shipped trust store: two P-256 public keys (primary + offline backup), no private keys.
    var shipped = fs.readdirSync(path.join(SRC, '../keys'));
    assert.deepStrictEqual(shipped.sort(), ['ota-backup.pem', 'ota-primary.pem']);
    shipped.forEach(function (k) { assert(/^-----BEGIN PUBLIC KEY-----/.test(fs.readFileSync(path.join(SRC, '../keys', k), 'utf8'))); });

    // get-update side: only well-formed offers are stored, and never outside sigDir.
    var good = sign(path.join(root, 'primary.key'), '@be/be', '2.0.0', pkg);
    assert.strictEqual(signature.saveOfferSignature({ sha256: '../../etc/x', sig: good.sig }), false);
    assert.strictEqual(signature.saveOfferSignature({ sha256: good.sha256, sig: 'a"b\n' }), false);
    assert.strictEqual(signature.saveOfferSignature({ shaHash: 'abc' }), false);
    assert.strictEqual(fs.existsSync(sigDir), false);

    // 1. Unsigned package: refused at queue time, no ota.json, no reboot.
    var r = queue(pkg, '@be/be', '2.0.0');
    assert.strictEqual(r.status, 1, r.out);
    assert(/no 5x1 signature/.test(r.out), r.out);
    assert(!fs.existsSync(otaJson) && r.execs.indexOf('reboot') < 0, r.execs);

    // 2. Signed, but replayed as another subsystem or version, or signed by an unknown key: refused.
    assert(signature.saveOfferSignature(good));
    assert.strictEqual(queue(pkg, 'services', '2.0.0').status, 1);
    assert.strictEqual(queue(pkg, '@be/be', '2.0.1').status, 1);
    assert(signature.saveOfferSignature(sign(path.join(root, 'rogue.key'), '@be/be', '2.0.0', pkg)));
    r = queue(pkg, '@be/be', '2.0.0');
    assert(r.status === 1 && /bad 5x1 signature .*2 key\(s\)/.test(r.out), r.out);
    assert(!fs.existsSync(otaJson));

    // 3. Correctly signed with the primary or the backup key: queued and rebooted.
    signature.saveOfferSignature(good);
    r = queue(pkg, '@be/be', '2.0.0');
    assert.strictEqual(r.status, 0, r.out);
    assert(fs.existsSync(otaJson) && /\/sbin\/reboot/.test(r.execs), r.execs);
    fs.unlinkSync(otaJson);
    signature.saveOfferSignature(sign(path.join(root, 'backup.key'), '@be/be', '2.0.0', pkg));
    assert.strictEqual(queue(pkg, '@be/be', '2.0.0').status, 0);
    fs.unlinkSync(otaJson);

    // 4. Multi-item queue: one bad item refuses the whole queue.
    fs.writeFileSync(path.join(root, 'other.tar'), 'other bytes');
    r = run('apply-update.js', ['--source', pkg, '--subsystem', '@be/be', '--from', '1', '--to', '2.0.0', '--destination', '/d', '--filter', 'fcs',
        '--source', path.join(root, 'other.tar'), '--subsystem', 'jibo-tbd', '--from', '1', '--to', '3', '--destination', '/e', '--filter', 'fcs']);
    assert(r.status === 1 && !fs.existsSync(otaJson), r.out);

    // 5. --continue: a package swapped after queueing is never extracted; it goes to the retry step.
    function cont(file, step) {
        fs.writeFileSync(otaJson, JSON.stringify({ idx: 0, items: [{ source: file, subsystem: '@be/be', step: step || null,
            from: '1.0.0', to: '2.0.0', destination: '/opt/jibo/Jibo/Skills/@be/be', size: 1, filter: 'fcs' }] }));
        return run('apply-update.js', ['--continue']);
    }
    r = cont(path.join(root, 'other.tar'));
    assert(r.execs.indexOf('tar -C') < 0, r.execs);
    assert(/\/sbin\/reboot/.test(r.execs), r.execs);
    assert.strictEqual(JSON.parse(fs.readFileSync(otaJson, 'utf8')).items[0].step, 'retry');
    r = cont(pkg);
    assert(/tar -C \/opt\/ota\/skills\/@be\/be -xf .*pkg\.tar/.test(r.execs), r.execs);

    // Queued by an updater that saved no signature (3.2.2, or PM reinstalling a version Jibo already has): BEaker is
    // asked for it, as 0.0.0 so it always answers, and the download already there is installed.
    process.env.OTA_TEST_LATE = path.join(sigDir, good.sha256 + '.sig');
    fs.renameSync(process.env.OTA_TEST_LATE, path.join(root, 'late.sig'));
    r = cont(pkg);
    assert(/jibo-get-update .*--subsystem @be\/be --version 0\.0\.0 --filter fcs\n[^]*tar -C \S+ -xf .*pkg\.tar/.test(r.execs), r.execs);
    assert(!/jibo-download-update/.test(r.execs), r.execs);

    // A refused package is fetched again. "@be/be" puts that download in a folder nobody may have made (PM and hand-queued
    // packages), and without it the download failed on every boot, forever.
    r = cont(pkg, 'retry');
    assert(/mkdir -p \/opt\/ota\/2\.0\.1-@be\n\/usr\/bin\/jibo-download-update .*--destination \/opt\/ota\/2\.0\.1-@be\/be\.tar/.test(r.execs), r.execs);

    // 6. No trust store at all: fail closed.
    signature.keyDir = path.join(root, 'missing');
    signature.verify(pkg, '@be/be', '2.0.0', function (error) {
        assert(error && /0 key\(s\)/.test(error.message));
    });

    // 7. jibo-get-update stores BEaker's sha256/sig (through the server client's response shape) and
    //    prints the offer exactly as before for the system manager.
    var offer = { _id: 'beam-be-fcs-abc', created: 1, accountId: 'local', fromVersion: '1.0.0', toVersion: '2.0.1',
        changes: 'x', url: 'http://h/packages/aa/beam-be.tar', shaHash: 'aa', length: 13, subsystem: '@be/be', filter: 'fcs',
        dependencies: {}, sha256: good.sha256.replace(/^./, 'f'), sig: good.sig };
    var server = require('http').createServer(function (req, res) {
        req.resume();
        req.on('end', function () { res.setHeader('Content-Type', 'application/x-amz-json-1.1'); res.end(JSON.stringify(offer)); });
    }).listen(0, '127.0.0.1', function () {
        fs.writeFileSync(path.join(root, 'creds.json'), JSON.stringify({ accessKeyId: 'local-x', secretAccessKey: 'y',
            region: 'api', endpoint: 'http://127.0.0.1:' + server.address().port }));
        var node = (process.env.TEST_NODE || process.execPath).split(' ');
        child.execFile(node[0], node.slice(1).concat([__filename, '--child', path.join(SRC, 'get-update.js'), '--credentials',
            path.join(root, 'creds.json'), '--subsystem', '@be/be', '--version', '1.0.0', '--filter', 'fcs']),
            { env: Object.assign({}, process.env, { OTA_TEST_ROOT: root }) }, function (error, stdout, stderr) {
                server.close();
                assert(!error, stdout + stderr);
                var printed = JSON.parse(stdout);
                assert.strictEqual(printed.shaHash, 'aa');
                assert(!('sig' in printed) && !('sha256' in printed), stdout);
                assert.strictEqual(fs.readFileSync(path.join(sigDir, offer.sha256 + '.sig'), 'utf8'), good.sig + '\n');
                console.log('ota-signature: unsigned, replayed, rogue-key and swapped packages refused; ' +
                    'primary and backup keys accepted; get-update stores the offer signature');
            });
    });
} finally {
    process.on('exit', function () { child.spawnSync('rm', ['-rf', root]); });
}
