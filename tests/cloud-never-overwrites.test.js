'use strict';
// Local state is the truth (Zane): SSM's cloud syncs may add, never remove or rewrite, and loop writes never wait on the
// cloud. Runs SSM's real methods, cut out of the bundle like loop-no-cloud-sync.test.js.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const file = process.argv[2] ||
    path.join(__dirname, '../usr/local/bin/jibo-ssm/lib/skills-service-manager.js');
const src = fs.readFileSync(file, 'utf8');
function method(first, next) {
    const start = src.indexOf('    ' + first);
    const end = src.indexOf('    ' + next, start);
    assert(start > 0 && end > start, 'found ' + first);
    return src.slice(start, end);
}
const log = { info() {}, warn() {}, error() {}, debug() {}, iferr() {} };

// 1. Robot properties: no cloud sync (BEefy's GetRobot is one shared profile; it replaced the robot KB wholesale).
assert(/new RobotManager_1\.default\(url, false\)/.test(src), 'robot manager runs without cloud sync');

// 2. Holidays: a cloud list that lacks the robot's holidays (or disagrees) changes none of them; new ones are added.
class Node { constructor(type) { this.type = type; this.data = {}; } }
const Holidays = new Function('log', 'jibo_kb_1', 'return class {' +
    method('_applyHolidayChanges(cloudHolidays, callback) {', '_applyCloudHolidayToLocalHoliday(') +
    '    _applyCloudHolidayToLocalHoliday(c, n) { n.data = Object.assign({}, c); return true; }\n};')(log, { Node: Node });
const birthday = { _id: 'bday', data: { category: 'birthday', isEnabled: true, date: '2027-03-01' } };
const easter = { _id: 'easter', data: { name: 'Easter', isEnabled: true, date: '2027-03-28' } };
const edges = [birthday, easter];
const pool = {};
const h = new Holidays();
h.model = {
    load(ids, cb) { cb(); },
    fetch(id) { return edges.filter((n) => n._id === id)[0] || pool[id]; },
    pool: [{ adoptNodeAsOurOwn() {} }], cache: { add(n) { pool[n._id] = n; } },
    saveLayers(root, layer, cb) { cb(); }
};
h.rootNode = {
    addEdges(n) { if (edges.indexOf(n) < 0) edges.push(n); },
    removeEdges(n) { edges.splice(edges.indexOf(n), 1); }
};
h._fetchHolidays = () => edges.slice();
h._applyHolidayChanges([
    { eventId: 'easter', name: 'Easter', isEnabled: false, date: '2027-03-28' },
    { eventId: 'xmas28', name: 'Christmas', isEnabled: true, date: '2028-12-25' }
], () => {});
assert.deepStrictEqual(edges.map((n) => n._id), ['bday', 'easter', 'xmas28'], 'birthday kept, next year added');
assert.strictEqual(easter.data.isEnabled, true, 'a holiday turned on here stays on');

// 3. Phonetic name: saved on the robot at once, even when the cloud never answers.
const Loop = new Function('log', 'jibo_server_1', 'return class {' +
    method('loopUpdatePhoneticName(params, callback) {', 'loopSetEnrollment(params, callback) {') + '};')(
    log, { JSC: { Loop: class { updatePhoneticName() { /* cloud down: never calls back */ } } } });
const member = { data: { firstName: 'Zane' }, save(cb) { this.saved = true; cb(null); } };
const loop = new Loop();
loop._notDuringSyncing = (fn) => fn(() => {});
loop.model = { fetch: (id) => (id === 'm1' ? member : undefined) };
let answered = null;
loop.loopUpdatePhoneticName({ loopId: 'l', id: 'm1', phoneticName: 'zayn' }, (err) => { answered = err; });
assert.strictEqual(answered, null, 'answered without waiting for the cloud');
assert.strictEqual(member.data.phoneticName, 'zayn');
assert.strictEqual(member.saved, true);
console.log('PASS cloud syncs never remove or rewrite local holidays/robot data; phonetic names save without the cloud');
