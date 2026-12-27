'use strict';
// BEacon's "Beta updates" setting: the real jibo-get-update asks BEaker with it whoever calls, prints an offer the
// system manager can't tell from a normal one, and a queued update keeps the kind it was made from until it is done.
var assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path'), child = require('child_process');
var SRC = path.join(__dirname, '../usr/lib/node_modules/@jibo/jibo-ota-updater/src');
var channel = require(path.join(SRC, 'channel'));
var root = fs.mkdtempSync(path.join(os.tmpdir(), 'ota-beta-')), setting = path.join(root, 'beta-updates.json'), tbd = path.join(root, 'tbd.json');
process.on('exit', function () { child.spawnSync('rm', ['-rf', root]); });

assert.strictEqual(channel.settingFile, '/opt/jibo/Knowledge/beacon/beta-updates.json', 'where BEacon (BEam beacon/lib/beta-updates.js) saves it');
channel.settingFile = setting; channel.releaseFile = tbd;
function put(file, text) { if (text === null) { try { fs.unlinkSync(file); } catch (e) {} } else { fs.writeFileSync(file, text); } }
function check(on, release, want) {
    put(setting, on); put(tbd, release);
    assert.strictEqual(channel.filter('fcs'), want, on + ' ' + release);
    ['eau', 'oobe', '', undefined, 'beta'].forEach(function (f) { assert.strictEqual(channel.filter(f), f, 'only normal checks change'); });
}
var ON = '{"enabled":true}', NORMAL = '{"version":"3.3.0"}', BETA = '{"version":"3.4.0-beta.2"}';
check(null, NORMAL, 'fcs');
check('{"enabled":false}', NORMAL, 'fcs');
check(ON, NORMAL, 'beta');
check(ON, BETA, 'beta:3.4.0-beta.2');
check('{"enabled":false}', BETA, 'beta-left:3.4.0-beta.2');
check(null, BETA, 'beta-left:3.4.0-beta.2');
['', '{', 'null', '[]', '7', '{"enabled":"true"}', '{"enabled":1}', '\0\0\0\0'].forEach(function (damaged) {
    check(damaged, NORMAL, 'fcs'); check(damaged, BETA, 'beta-left:3.4.0-beta.2');
});
// The filter is used in a shell command and sent to BEaker: a strange version is no beta.
[null, '', 'null', '{"version":"3.4.0-beta.1;reboot"}', '{"version":["3.4.0-beta.1 x"]}'].forEach(function (odd) { check(ON, odd, 'beta'); check(null, odd, 'fcs'); });

// The real scripts, with ota-signature.test.js's stand-ins for the robot.
fs.mkdirSync(path.join(root, 'var')); fs.mkdirSync(path.join(root, 'var/jibo')); fs.mkdirSync(path.join(root, 'var/jibo/ota-sigs')); fs.mkdirSync(path.join(root, 'keys'));
function sh(cmd) { return child.execSync(cmd, { cwd: root, encoding: 'utf8' }); }
fs.writeFileSync(path.join(root, 'pkg.tar'), 'package bytes');
sh('openssl ecparam -name prime256v1 -genkey -noout -out k 2>/dev/null && openssl ec -in k -pubout -out keys/k.pem 2>/dev/null');
var sha = sh('sha256sum pkg.tar').split(' ')[0];
fs.writeFileSync(path.join(root, 'stmt'), ['5x1-ota-v1', '@be/be', '2.0.0', sha, ''].join('\n'));
sh('openssl dgst -sha256 -sign k stmt | base64 | tr -d "\\n" > var/jibo/ota-sigs/' + sha + '.sig');
var node = (process.env.TEST_NODE || process.execPath).split(' '), log = path.join(root, 'exec.log'), ota = path.join(root, 'var/jibo/ota.json');
function run(script, args, done) {
    put(log, null);
    child.execFile(node[0], node.slice(1).concat([path.join(__dirname, 'ota-signature.test.js'), '--child', path.join(SRC, script)]).concat(args),
        { env: Object.assign({}, process.env, { OTA_TEST_ROOT: root }) }, function (error, stdout, stderr) {
            done(stdout, fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '', stderr);
        });
}
var asked = [], sent = 'beta';
var server = require('http').createServer(function (req, res) {
    var body = ''; req.on('data', function (c) { body += c; });
    req.on('end', function () {
        asked.push(JSON.parse(body).filter);
        res.setHeader('Content-Type', 'application/x-amz-json-1.1');
        res.end(JSON.stringify({ _id: 'x', fromVersion: '1.0.0', toVersion: '2.0.0', url: 'http://h/x', shaHash: 'aa', length: 13, subsystem: '@be/be', filter: sent, dependencies: {}, changes: '' }));
    });
}).listen(0, '127.0.0.1', function () {
    fs.writeFileSync(path.join(root, 'creds.json'), JSON.stringify({ accessKeyId: 'x', secretAccessKey: 'y', region: 'api', endpoint: 'http://127.0.0.1:' + server.address().port }));
    var get = ['--credentials', path.join(root, 'creds.json'), '--subsystem', '@be/be', '--version', '1.0.0', '--filter', 'fcs'];
    var apply = ['--source', path.join(root, 'pkg.tar'), '--subsystem', '@be/be', '--from', '1.0.0', '--to', '2.0.0', '--destination', '/d', '--filter', 'fcs'];
    put(tbd, NORMAL); put(setting, ON);
    run('get-update.js', get, function (out, execs, err) {
        assert.deepStrictEqual(asked, ['beta'], out + err);
        assert.strictEqual(JSON.parse(out).filter, 'fcs', 'the system manager sees the filter it asked for');
        run('get-update.js', ['--queued'].concat(get), function (out) {
            assert.deepStrictEqual(asked, ['beta', 'fcs'], 'a normal update that was queued stays normal');
            run('apply-update.js', apply, function (out) {
                var state = JSON.parse(fs.readFileSync(ota, 'utf8'));
                assert.strictEqual(state.items[0].filter, 'beta', out);
                state.items[0].step = 'retry';
                fs.writeFileSync(ota, JSON.stringify(state));
                put(setting, null); // turned off meanwhile
                run('apply-update.js', ['--continue'], function (out, execs) {
                    assert(/jibo-get-update --queued .*--subsystem @be\/be --version 0\.0\.0 --filter beta\n/.test(execs), execs);
                    fs.unlinkSync(ota); asked = []; sent = 'fcs';
                    run('get-update.js', get, function (out) {
                        assert.deepStrictEqual(asked, ['fcs'], 'off: exactly as before');
                        run('apply-update.js', apply, function () {
                            assert.strictEqual(JSON.parse(fs.readFileSync(ota, 'utf8')).items[0].filter, 'fcs');
                            server.close();
                            console.log('ota-beta-channel: off, missing or damaged = normal updates; every caller asks through one setting; a retry keeps its kind');
                        });
                    });
                });
            });
        });
    });
});
