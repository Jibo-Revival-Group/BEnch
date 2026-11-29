'use strict';
// BEacon › More › Advanced › 5x1 Hub: S64beacon-advanced runs jibo-apply-hub as root on Be's hub.json, so it
// must set jetstream's HubClient.override, keep the file's mode, and refuse anything but a host name/IP and port.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const execFileSync = require('child_process').execFileSync;

const tool = path.join(__dirname, '../usr/local/bin/jibo-apply-hub');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-hub-'));
const config = path.join(dir, 'jetstream.json'), hub = path.join(dir, 'hub.json');
fs.copyFileSync(path.join(__dirname, '../usr/local/etc/jibo-jetstream-service.json'), config);
fs.chmodSync(config, 0o660);
const run = (h) => { fs.writeFileSync(hub, JSON.stringify(h)); return execFileSync(process.execPath, [tool, hub, config], { stdio: 'pipe' }).toString(); };

assert.ok(/192\.168\.7\.164:8443/.test(run({ hostname: '192.168.7.164', port: 8443 })));
const data = JSON.parse(fs.readFileSync(config, 'utf8'));
assert.deepStrictEqual(data.HubClient.override, { hub_port: 8443, hub_hostname: '192.168.7.164', entrypoint_hostname: '192.168.7.164' });
assert.strictEqual(fs.statSync(config).mode & 0o777, 0o660, 'keeps the mode');
assert.strictEqual(run({ hostname: '192.168.7.164', port: 8443 }), '', 'unchanged hub: no rewrite');
for (const bad of [{ hostname: 'x;y', port: 443 }, { hostname: 'api.5x1.com', port: 0 }, { hostname: '', port: 443 }]) {
    assert.throws(() => run(bad));
    assert.strictEqual(JSON.parse(fs.readFileSync(config, 'utf8')).HubClient.override.hub_hostname, '192.168.7.164');
}
fs.rmSync(dir, { recursive: true });
console.log('PASS jibo-apply-hub sets the jetstream hub, keeps the mode and refuses bad input');
