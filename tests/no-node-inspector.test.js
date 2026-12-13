'use strict';
// Robot Node is v6.9.2, whose --inspect always binds 0.0.0.0 (CVE-2018-12120, fixed in 6.15.0): any service
// started with it is unauthenticated code execution as root from the LAN. int-developer mode used to add it.
var assert = require('assert'), path = require('path');
var config = require(path.join(__dirname, '../usr/local/etc/jibo-system-manager.json'));
var services = config.SystemManager.service.services;
services.forEach(function (service) {
    Object.keys(service.modes || {}).forEach(function (mode) {
        (service.modes[mode].arguments || []).forEach(function (arg) {
            assert(!/^--(inspect|debug)/.test(arg), service.name + ' (' + mode + ') starts with ' + arg);
        });
    });
});
['ssm', 'expression', 'security-controller-service', 'media-manager', 'secure-transfer'].forEach(function (name) {
    var service = services.filter(function (s) { return s.name === name; })[0];
    assert(service && service.modes.default.enabled, name + ' still runs by default (int-developer falls back to it)');
});
console.log('ok no-node-inspector');
