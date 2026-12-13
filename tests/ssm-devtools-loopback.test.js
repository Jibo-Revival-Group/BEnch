'use strict';
// SSM's TcpProxy republishes Be's DevTools (127.0.0.1:9222) on 9191. It must stay on loopback: from the network it
// is unauthenticated code execution and file access as jibo-skill. Runs SSM's real TcpProxy class.
const assert = require('assert');
const fs = require('fs');
const net = require('net');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '../usr/local/bin/jibo-ssm/lib/skills-service-manager.js'), 'utf8');
const start = src.indexOf('class TcpProxy {');
const end = src.indexOf('TcpProxy.clientList = {};', start);
assert(start > 0 && end > start, 'found TcpProxy');
const log = { debug() {}, info() {}, warn() {}, error() {} };
const TcpProxy = new Function('net', 'log', 'ProxyClient', src.slice(start, end) + 'TcpProxy.clientList = {}; return TcpProxy;')(net, log, null);

const probe = net.createServer().listen(0, '127.0.0.1', () => {
    const port = probe.address().port;
    probe.close(() => {
        const proxy = new TcpProxy(9222, port);
        proxy.start(() => {
            assert.strictEqual(proxy.server.address().address, '127.0.0.1', 'DevTools proxy listens on loopback only');
            proxy.server.close();
            console.log('PASS ssm devtools proxy is loopback-only');
        });
    });
});
