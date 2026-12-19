'use strict';
// Face/voice enrollment and phonetic names are saved on the robot's own loop node with no cloud call. SSM used to wait
// for the cloud and then edit its boot-time copy of the loop, so for anyone added after SSM started (BEacon,
// Introductions) the change was dropped while reporting success: BEacon kept showing "not enrolled".
// Runs SSM's real LoopManager methods against a fake KB.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const file = process.argv[2] ||
    path.join(__dirname, '../usr/local/bin/jibo-ssm/lib/skills-service-manager.js');
const src = fs.readFileSync(file, 'utf8');
const start = src.indexOf('    loopUpdatePhoneticName(params, callback) {\n        ');
const end = src.indexOf('    loopSuspend(params, callback) {', start);
assert(start > 0 && end > start, 'found the LoopManager member methods');

// The KB on disk: a person BEacon added after SSM booted, with a birthday saved since.
const disk = { 'new-person': { firstName: 'New', birthday: '2000-01-02' } };
const KBClient = { default: { createModel: () => ({ load: (id, cb) => setImmediate(() => cb(null, disk[id] ? {
    data: JSON.parse(JSON.stringify(disk[id])),
    save (cb2) { disk[id] = this.data; setImmediate(cb2); }
} : null)) }) } };
let cloudCalls = 0;
const jiboServer = { JSC: { Loop: class { setEnrollment (p, cb) { cloudCalls++; cb(null); }
    updatePhoneticName (p, cb) { cloudCalls++; cb(null); } } } };
const log = { iferr () {}, info () {}, warn () {}, error () {} };
const Loop = new Function('KBClient_1', 'jibo_server_1', 'log', 'KB_SLICE_NAME',
    'return class {' + src.slice(start, end) + '};')(KBClient, jiboServer, log, '/jibo/loop');

const m = new Loop();
m.model = { fetch: () => undefined }; // SSM's boot-time copy doesn't know the new person
m._notDuringSyncing = (fn) => fn(() => {});

m.loopSetEnrollment({ id: 'new-person', face: true }, (err) => {
    assert.ifError(err);
    m.loopSetEnrollment({ id: 'new-person', voice: true }, (err) => {
        assert.ifError(err);
        m.loopUpdatePhoneticName({ id: 'new-person', phoneticName: 'noo' }, (err) => {
            assert.ifError(err);
            assert.deepStrictEqual(disk['new-person'], { firstName: 'New', birthday: '2000-01-02',
                enrolled: { face: true, voice: true }, phoneticName: 'noo' }, 'saved on the node, other edits kept');
            assert.strictEqual(cloudCalls, 0, 'no cloud call');
            m.loopSetEnrollment({ id: 'nobody', face: true }, (err) => {
                assert(err, 'an unknown person is an error, not a silent success');
                console.log('PASS enrollment and phonetic names are saved locally for people added after boot');
            });
        });
    });
});
