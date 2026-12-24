'use strict';
// S69start-X11 keeps the touch config when the screen comes up, and restores the stock one, once, when it doesn't.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(file, 'utf8');
const script = read(path.join(root, 'etc/init.d/S69start-X11'));

function boot(dir, shell) {
    // Functions, not PATH stubs: busybox sh prefers its own applets, and a real remount must never run here.
    const stubs = `
mount() { echo "mount $*" >> ${dir}/log; }
sync() { :; }
sleep() { command sleep 0.01; }
pgrep() { [ -f ${dir}/up ]; }
killall() { echo "killall $*" >> ${dir}/log; [ -f ${dir}/pid ] && kill -9 $(cat ${dir}/pid) && rm ${dir}/pid; }
`;
    const relocated = script.replace(/\/(etc|tmp|usr\/bin)\//g, (match) => dir + match);
    fs.writeFileSync(dir + '/S69', stubs + relocated);
    ['log', 'up', 'pid'].forEach((name) => { try { fs.unlinkSync(dir + '/' + name); } catch (error) { /* not there */ } });
    const result = spawnSync(shell[0], shell.slice(1).concat(dir + '/S69', 'start'), { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'pipe'] });
    assert.strictEqual(result.status, 0, shell + ': ' + result.stdout + result.stderr);
    return read(dir + '/log').trim().split('\n');
}

function robot(failure) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'touch-undo-'));
    ['etc', 'etc/X11', 'etc/X11/xorg.conf.d', 'tmp', 'usr', 'usr/bin'].forEach((name) => fs.mkdirSync(dir + '/' + name));
    ['etc/ts.conf', 'etc/X11/xorg.conf.d/60-jibo-touch.conf'].forEach((name) => fs.writeFileSync(dir + '/' + name, read(path.join(root, name))));
    fs.writeFileSync(dir + '/usr/bin/jibo-getmode', '#!/bin/sh\necho normal\n', { mode: 0o755 });
    fs.writeFileSync(dir + '/usr/bin/startx', `#!/bin/sh
echo startx >> ${dir}/log
: > ${dir}/tmp/.Xauthority
[ -f ${dir}/etc/X11/xorg.conf.d/60-jibo-touch.conf ] && { ${failure}; }
: > ${dir}/up
`, { mode: 0o755 });
    return dir;
}

const shells = [['sh'], ['busybox', 'sh']].filter((shell) => !spawnSync(shell[0], shell.slice(1).concat('-c', ':')).error);
const undone = ['mount -o remount,rw /', 'mount -o remount,ro /', 'startx'];
shells.forEach((shell) => {
    const cases = { fine: ':', 'X exits': 'exit 1', 'X hangs': 'echo $$ > DIR/pid; exec sleep 60' };
    Object.keys(cases).forEach((name) => {
        const dir = robot(cases[name]);
        try {
            const startx = dir + '/usr/bin/startx';
            fs.writeFileSync(startx, read(startx).replace('DIR', dir));
            const conf = dir + '/etc/X11/xorg.conf.d/60-jibo-touch.conf';
            const log = boot(dir, shell);
            if (name === 'fine') {
                assert.deepStrictEqual(log, ['startx']);
                assert(fs.existsSync(conf));
                assert.strictEqual(read(dir + '/etc/ts.conf'), read(path.join(root, 'etc/ts.conf')));
                return;
            }
            assert.deepStrictEqual(log, ['startx', 'killall -9 X'].concat(undone), name);
            assert(!fs.existsSync(conf) && fs.existsSync(conf + '.bad'));
            assert(/^module variance delta=30$/m.test(read(dir + '/etc/ts.conf')), 'stock filter is back');
            assert.deepStrictEqual(boot(dir, shell), ['startx'], 'the next boot has nothing left to undo');
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});
console.log('touch undo ok');
