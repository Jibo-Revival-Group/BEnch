'use strict';
// Photos are 100% local on 5x1: SSM's media list never uploads or reads the cloud list. On start it drops
// stale uploads and cloud-only items (another robot's media, deleted photos), deletes their leftover files,
// and lists full photos left on disk without a media node with their thumbnails. Runs SSM's real
// MediaListManager module against a fake KB and a temp photo dir.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const file = process.argv[2] ||
    path.join(__dirname, '../usr/local/bin/jibo-ssm/lib/skills-service-manager.js');
const src = fs.readFileSync(file, 'utf8');
const start = src.indexOf('],47:[function(require,module,exports){') + 39;
const end = src.indexOf('exports.default = MediaListManager;', start) + 35;
assert(start > 39 && end > start, 'found the MediaListManager module');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'photos-'));
fs.mkdirSync(path.join(dir, 'cache'));
fs.mkdirSync(path.join(dir, 'upload'));
assert(src.slice(start, end).indexOf("'/opt/jibo/Photos'") > 0, 'photo dir constant');
const body = src.slice(start, end).replace("'/opt/jibo/Photos'", JSON.stringify(dir));

const nodes = {};
const ids = (x) => [].concat(x).map((v) => typeof v === 'string' ? v : v._id);
function node(id, data) {
    const n = {
        _id: id, data: data, edges: {}, created: 1,
        getEdges(name) { return (this.edges[name] || []).slice(); },
        addEdges(x, name) { this.edges[name] = (this.edges[name] || []).concat(ids(x)); },
        removeEdges(x, name) { const r = ids(x); this.edges[name] = (this.edges[name] || []).filter((i) => r.indexOf(i) < 0); },
        save(cb) { setImmediate(cb); },
        remove() { delete nodes[id]; return Promise.resolve(); }
    };
    nodes[id] = n;
    return n;
}
const model = {
    fetch(x) { return Array.isArray(x) ? x.map((i) => nodes[i]) : nodes[x]; },
    load(x, cb) { cb(); },
    saveLayers(root, name, cb) { setImmediate(cb); }
};
class SyncManager extends require('events').EventEmitter {
    constructor(url, name, period, enableCloud) { super(); this.enableCloud = enableCloud; }
    _notDuringSyncing(cb) { setImmediate(() => cb(() => {})); }
    _createNodeWithId(id) { return node(id, {}); }
}
const log = { info() {}, warn() {}, error() {}, debug() {}, iferr(err) { if (err) { throw err; } } };
const fakes = {
    async: require(path.join(path.dirname(file), '../node_modules/async')),
    'jibo-service-clients': { mediaManager: { MediaType: { image: 'image' } } },
    './SyncManager': { default: SyncManager },
    './log': { default: { createChild: () => log } },
    fs: fs, path: path
};
const mod = { exports: {} };
new Function('require', 'module', 'exports', body)((name) => fakes[name] || {}, mod, mod.exports);
const MediaListManager = mod.exports.default;

// v1 UUIDs at a given millisecond, like the camera's ids.
const uuid = (ms) => {
    const t = (BigInt(ms) * 10000n).toString(16).padStart(15, '0');
    return `${t.slice(7)}-${t.slice(3, 7)}-1${t.slice(0, 3)}-8000-884aea60ab8d`;
};
const jpeg = (w, h) => Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0, 4, 0, 0, 0xFF, 0xC0, 0, 17, 8, h >> 8, h & 255,
    w >> 8, w & 255, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xFF, 0xD9]);
const put = (sub, id, w, h) => fs.writeFileSync(path.join(dir, sub, id + '.jpg'), jpeg(w, h));
const has = (sub, id) => fs.existsSync(path.join(dir, sub, id + '.jpg'));

const T = 1790000000000;
// Lost photo: full image and both thumbnails in cache/ without nodes (an old cloud sync dropped them).
const lost = [uuid(T), uuid(T + 20000), uuid(T + 20100)]; // thumbnails made when the user kept it
put('cache', lost[0], 1280, 720); put('cache', lost[1], 720, 405); put('cache', lost[2], 330, 330);
// Thumbnails of a photo whose full image is gone: not listed, files kept.
const leftover = [uuid(T + 60000), uuid(T + 60100)];
put('cache', leftover[0], 720, 405); put('cache', leftover[1], 330, 330);
// A live photo in upload/ still queued for upload.
const live = uuid(T + 120000);
put('upload', live, 1280, 720);
node(live, { type: 'image', isDeleted: false, created: 5 });
// A photo deleted on the robot, stuck in the upload queue; its thumbnail file is still on disk.
const gone = uuid(T + 180000);
const goneThumb = uuid(T + 180100);
put('cache', goneThumb, 330, 330);
node(gone, { type: 'image', isDeleted: true });
node(goneThumb, { type: 'thumb_robot', reference: gone, isDeleted: true });
// Another robot's media from the cloud list: no file here.
const foreign = uuid(T + 240000);
const foreignThumb = uuid(T + 240100);
node(foreign, { type: 'image', url: 'https://api.5x1.com/media/x', isDeleted: false });
node(foreignThumb, { type: 'thumb_robot', reference: foreign, isDeleted: false });

const root = node('root', {});
root.addEdges([live, gone, goneThumb, foreign, foreignThumb], 'media');
root.addEdges([live, gone, goneThumb], 'pending-upload');
root.addEdges([gone, goneThumb], 'pending-delete');

const m = new MediaListManager('http://kb', false);
Object.assign(m, { model: model, rootNode: root, loopId: 'loop', ownerId: 'owner' });
m._processPendingCloudActions = () => { throw new Error('cloud upload queue used'); };
m._syncWithCloud = () => { throw new Error('cloud media list fetched'); };
m.mediaManagerClient = { adopt(list, type, cb) { cb(); } };
let changed = 0;
m.on('MediaListChanged', () => { changed++; });

m._keepPhotosLocal(() => {
    const listed = root.getEdges('media').sort();
    assert.deepStrictEqual(listed, [live].concat(lost).sort(), 'lists the local photos only');
    assert.deepStrictEqual(root.getEdges('pending-upload'), [], 'upload queue cleared');
    assert.deepStrictEqual(root.getEdges('pending-delete'), [], 'delete queue cleared');
    assert(!nodes[foreign] && !nodes[foreignThumb] && !nodes[gone] && !nodes[goneThumb], 'cloud and deleted nodes removed');
    assert(!has('cache', goneThumb), 'deleted photo leftover file removed');
    assert(has('cache', leftover[0]) && has('cache', leftover[1]), 'thumbnails without a photo are left alone');
    assert.strictEqual(nodes[lost[0]].data.type, 'image');
    assert.deepStrictEqual(nodes[lost[0]].getEdges('thumb'), [lost[1]], 'recovered photo has its thumbnail');
    assert.deepStrictEqual(nodes[lost[0]].getEdges('thumb_robot'), [lost[2]], 'and its robot thumbnail');
    assert.strictEqual(nodes[lost[2]].data.reference, lost[0]);
    assert.strictEqual(changed, 1, 'Gallery told the list changed');

    // A new photo is stored locally only.
    const photo = uuid(T + 300000);
    m.storePhoto({ id: photo, thumbnails: { thumb: uuid(T + 300100), thumb_robot: uuid(T + 300200) } }, (err) => {
        assert.ifError(err);
        assert(root.getEdges('media').indexOf(photo) >= 0, 'new photo listed');
        assert.deepStrictEqual(root.getEdges('pending-upload'), [], 'new photo not queued for upload');
        put('upload', photo, 1280, 720);
        put('upload', uuid(T + 300200), 330, 330);
        // Deleting it removes its node and files here, nothing else.
        m.deletePhoto(photo, (err) => {
            assert.ifError(err);
            setTimeout(() => {
                assert(!nodes[photo] && root.getEdges('media').indexOf(photo) < 0, 'deleted photo unlisted');
                assert(!has('upload', photo) && !has('upload', uuid(T + 300200)), 'deleted photo files removed');
                assert.deepStrictEqual(root.getEdges('pending-delete'), [], 'nothing queued for the cloud');
                fs.rmSync(dir, { recursive: true });
                console.log('PASS photos stay local: stale uploads and cloud items dropped, lost photos listed, store/delete local');
            }, 50);
        });
    });
});
