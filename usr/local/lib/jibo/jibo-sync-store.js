'use strict';
// JiboSync (BEacon › Etc): copy one person's face and voice enrollment between robots.
// These files are root-only, so BEacon (uid 2000) asks jibo-sync-helper, which uses this module.
const fs = require('fs');
const os = require('os');
const path = require('path');
const curl = require('./face-convert.js').curl;

const ID_RE = /^[A-Za-z0-9-]{1,64}$/;
const FILE_RE = /^[A-Za-z0-9._-]{1,200}$/;
const MAX_SUBJECTS = 16; // jibo-identity-service.json manager.max_subjects

function paths (root) {
    const r = root || '';
    return {
        identity: r + '/var/jibo/identity',
        deepid: r + '/var/jibo/identity/deepid',
        data: r + '/var/jibo/identity/deepid.data',
        faces: r + '/var/jibo/identity/faces',
        index: r + '/var/jibo/identity/faces/index.json',
        stamps: r + '/var/jibo/identity/.jibosync-stamps.json',
        converted: r + '/var/jibo/identity/.resnet-converted',
        audio: r + '/var/jibo/asr/sensory_data_td/audio',
        pending: r + '/var/jibo/asr/sensory_data_td/pending_audio'
    };
}

function checkId (id) {
    if (!ID_RE.test(String(id || ''))) throw new Error('bad person id');
    return String(id);
}
function checkFile (name) {
    if (!FILE_RE.test(String(name || '')) || name === '.' || name === '..') throw new Error('bad file name');
    return String(name);
}

// deepid.data (cereal binary): u32 example count, u64 subject count, one block per subject
// (u64-length strings key, name, u64 count + crop paths, then opaque embeddings), then u64 count + keys.
function u64 (buf, o) { return buf.readUInt32LE(o) + buf.readUInt32LE(o + 4) * 0x100000000; }
function str (buf, o) {
    const n = u64(buf, o);
    if (n > 4096 || o + 8 + n > buf.length) return null;
    return { value: buf.toString('utf8', o + 8, o + 8 + n), end: o + 8 + n };
}
function isKeyAt (buf, o, key) {
    const s = str(buf, o);
    return !!s && ID_RE.test(s.value) && (key == null || s.value === key) ? s : null;
}

function readDeepId (buf) {
    if (!buf || buf.length < 12) return [];
    const n = u64(buf, 4);
    const blocks = [];
    let o = 12;
    for (let i = 0; i < n; i++) {
        const key = isKeyAt(buf, o);
        const name = key && isKeyAt(buf, key.end, key.value);
        if (!name) throw new Error('deepid.data: subject ' + i + ' not found');
        let p = name.end;
        const count = u64(buf, p); p += 8;
        const crops = [];
        for (let c = 0; c < count; c++) {
            const s = str(buf, p);
            if (!s) throw new Error('deepid.data: bad crop path');
            crops.push(s.value); p = s.end;
        }
        // The embeddings are opaque: the block ends where the next subject (or the key trailer) starts.
        let end = -1;
        for (let q = p; q + 16 <= buf.length; q++) {
            const k = isKeyAt(buf, q);
            if (k && i + 1 < n && isKeyAt(buf, k.end, k.value)) { end = q; break; }
            if (i + 1 === n && u64(buf, q) === n && isKeyAt(buf, q + 8, blocks.length ? blocks[0].key : key.value)) { end = q; break; }
        }
        if (end < 0) throw new Error('deepid.data: end of subject ' + i + ' not found');
        blocks.push({ key: key.value, name: name.value, crops: crops, tail: buf.slice(p, end) });
        o = end;
    }
    return blocks;
}

function writeDeepId (blocks) {
    const parts = [];
    const u32b = (v) => { const b = Buffer.alloc(4); b.writeUInt32LE(v, 0); return b; };
    const u64b = (v) => { const b = Buffer.alloc(8); b.writeUInt32LE(v % 0x100000000, 0); b.writeUInt32LE(Math.floor(v / 0x100000000), 4); return b; };
    const strb = (s) => { const b = Buffer.from(s, 'utf8'); return Buffer.concat([u64b(b.length), b]); };
    parts.push(u32b(blocks.reduce((sum, b) => sum + b.crops.length, 0)), u64b(blocks.length));
    blocks.forEach((b) => {
        parts.push(strb(b.key), strb(b.name), u64b(b.crops.length));
        b.crops.forEach((c) => parts.push(strb(c)));
        parts.push(b.tail);
    });
    parts.push(u64b(blocks.length));
    blocks.forEach((b) => parts.push(strb(b.key)));
    return Buffer.concat(parts);
}

function readJson (file, fallback) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (err) {
        if (err.code === 'ENOENT') return fallback;
        throw err;
    }
}
function listDir (dir) {
    try { return fs.readdirSync(dir); } catch (err) { return []; }
}
function writeAtomic (file, data, mode) {
    const tmp = file + '.jibosync-tmp';
    fs.writeFileSync(tmp, data, { mode: mode || 0o640 });
    fs.renameSync(tmp, file);
}
function ensureDir (dir) {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, 0o750);
}

function lastExample (data) {
    const ex = (data && data.examples) || [];
    return ex.length ? Math.max.apply(null, ex.map((e) => (e.timestamp && e.timestamp[0]) || 0)) * 1000 : 0;
}

// Recording names start with their ISO time: 2026-09-16T19.22.17.002Z.enroll.<id>....GOOD.pcm
function recordingTime (name) {
    const m = /^(\d{4}-\d\d-\d\dT\d\d)\.(\d\d)\.(\d\d(?:\.\d+)?)Z/.exec(name);
    return m ? Date.parse(m[1] + ':' + m[2] + ':' + m[3] + 'Z') || 0 : 0;
}

/** Who has a face or voice here, and when it was last enrolled (ms): { faces: {id: {examples, last}}, voices: {id: {stamp}} }. */
function summary (root) {
    const P = paths(root);
    const faces = {};
    const stamps = readJson(P.stamps, {});
    (readJson(P.index, { subjects: [] }).subjects || []).forEach((s) => {
        const last = lastExample(s.value.ptr_wrapper.data);
        // A face learned here from another robot's photos keeps that robot's enrolment time, else the two robots
        // would keep sending it back and forth; enrolling again here gives a new time.
        if (last) faces[s.key] = { examples: s.value.ptr_wrapper.data.examples.length, last: stamps[s.key] && stamps[s.key].local === last ? stamps[s.key].from : last };
    });
    const voices = {};
    listDir(P.audio).forEach((id) => {
        if (!ID_RE.test(id)) return;
        const times = listDir(path.join(P.audio, id)).filter((f) => /\.GOOD\.pcm$/.test(f)).map(recordingTime);
        if (times.length) voices[id] = { stamp: Math.max.apply(null, times) };
    });
    return { faces: faces, voices: voices };
}

/** One person's face and voice files, ready to send to another robot (base64). */
function exportPerson (root, id) {
    const P = paths(root);
    checkId(id);
    let face = null;
    const subject = (readJson(P.index, { subjects: [] }).subjects || []).find((s) => s.key === id);
    const data = subject && subject.value.ptr_wrapper.data;
    if (data && (data.examples || []).length) {
        // The enrolment photos only: the other robot learns them itself (its identifier may differ from ours).
        face = {
            subject: { examples: data.examples.map((e) => ({ timestamp: e.timestamp })) },
            frames: data.examples.map((e) => ({ name: e.examples, data: fs.readFileSync(path.join(P.faces, checkFile(e.examples))).toString('base64') }))
        };
    }
    const pcms = listDir(path.join(P.audio, id)).filter((f) => /\.GOOD\.pcm$/.test(f)).sort();
    const voice = pcms.length ? { pcms: pcms.map((f) => ({ name: f, data: fs.readFileSync(path.join(P.audio, id, f)).toString('base64') })) } : null;
    return { id: id, face: face, voice: voice };
}

/**
 * Install exported people under local ids: item = { id (local), from (exported id), face?, voice? }.
 * Face: this robot's identity service (port) learns the photos again under the local id, so it lands in whichever
 * identifier runs here (ResNet, or DeepID where the switch failed) and is found by this robot's own face finder.
 * Voice: stages the recordings in pending_audio/<id>; BEacon then calls createSpeakerModel(id) and commitVoice.
 * Returns the ids whose face was learned, the ids staged for voice, and one error per face that could not be.
 */
function importPeople (root, items, port) {
    const P = paths(root);
    const faceIds = [];
    const voiceIds = [];
    const errors = [];
    items.filter((it) => it.face).forEach((it) => {
        const id = checkId(it.id);
        try {
            const local = learnFace(P, id, it.face, port || 8489);
            const stamps = readJson(P.stamps, {});
            stamps[id] = { from: lastExample(it.face.subject), local: local };
            writeAtomic(P.stamps, JSON.stringify(stamps));
            faceIds.push(id);
        } catch (err) { errors.push(id + ': ' + err.message); }
    });
    items.filter((it) => it.voice).forEach((it) => {
        const id = checkId(it.id);
        const from = checkId(it.from || it.id);
        const dir = path.join(P.pending, id);
        ensureDir(P.pending); ensureDir(dir);
        listDir(dir).forEach((f) => fs.unlinkSync(path.join(dir, f)));
        it.voice.pcms.forEach((p) => {
            const name = checkFile(p.name).split(from).join(id);
            fs.writeFileSync(path.join(dir, name), Buffer.from(p.data, 'base64'), { mode: 0o640 });
        });
        voiceIds.push(id);
    });
    return { faceIds: faceIds, voiceIds: voiceIds, errors: errors };
}

// Learns one person's photos through the live identity service, replacing any face it had for them; returns the new
// enrolment time (ms) from faces/index.json. Photos it can't find a face in are skipped; none at all is an error.
function learnFace (P, id, face, port) {
    const base = 'http://127.0.0.1:' + port + '/identity/';
    const list = curl([base + 'list']);
    if (list.code !== 200) throw new Error('the identity service is not answering');
    const names = JSON.parse(list.body).face.map((s) => s.name);
    if (names.indexOf(id) < 0 && names.length >= MAX_SUBJECTS) throw new Error('this Jibo already knows ' + MAX_SUBJECTS + ' faces');
    const frames = (face.frames || []).map((f) => { checkFile(f.name); return Buffer.from(f.data, 'base64'); });
    if (!frames.length) throw new Error('no photos');
    const who = JSON.stringify({ name: id, kind: 'face' });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jibosync-'));
    try {
        fs.writeFileSync(path.join(dir, 'train.json'), who);
        frames.forEach((f, i) => fs.writeFileSync(path.join(dir, i + '.jpg'), f, { mode: 0o600 }));
        if (names.indexOf(id) >= 0) curl(['-X', 'POST', '-d', who, base + 'remove']);
        const made = curl(['-X', 'POST', '-d', who, base + 'create']);
        if (made.code !== 204) throw new Error('create: HTTP ' + made.code);
        const trained = frames.filter((f, i) => curl(['-F', 'json=@' + path.join(dir, 'train.json') + ';type=application/json',
            '-F', 'file=@' + path.join(dir, i + '.jpg') + ';type=image/jpeg', base + 'train']).code === 204).length;
        if (!trained) {
            curl(['-X', 'POST', '-d', who, base + 'remove']);
            throw new Error('no face found in its photos');
        }
    } finally {
        listDir(dir).forEach((f) => fs.unlinkSync(path.join(dir, f)));
        fs.rmdirSync(dir);
    }
    const subject = (readJson(P.index, { subjects: [] }).subjects || []).find((s) => s.key === id);
    return lastExample(subject && subject.value.ptr_wrapper.data);
}

/**
 * After the identity service forgot this person: on a robot switched to ResNet, also drop them from the DeepID data
 * kept for going back (else a forgotten person is recognised again after a rollback or an older update).
 */
function forgetFace (root, id) {
    const P = paths(root);
    checkId(id);
    const stamps = readJson(P.stamps, {});
    if (stamps[id]) { delete stamps[id]; writeAtomic(P.stamps, JSON.stringify(stamps)); }
    if (!fs.existsSync(P.converted)) return { id: id, deepid: false }; // DeepID is live: the service did it
    const blocks = fs.existsSync(P.data) ? readDeepId(fs.readFileSync(P.data)) : [];
    const keep = blocks.filter((b) => b.key !== id);
    if (keep.length !== blocks.length) writeAtomic(P.data, writeDeepId(keep), 0o600);
    const dir = path.join(P.deepid, id);
    listDir(dir).forEach((f) => fs.unlinkSync(path.join(dir, f)));
    try { fs.rmdirSync(dir); } catch (err) { /* already gone */ }
    return { id: id, deepid: keep.length !== blocks.length };
}

/**
 * After createSpeakerModel(id) built the voice model from the staged recordings, keep them where the
 * robot's own enrollment keeps them (audio/<id>), so this robot reports the voice and can pass it on.
 */
function commitVoice (root, id) {
    const P = paths(root);
    checkId(id);
    const from = path.join(P.pending, id);
    const to = path.join(P.audio, id);
    const files = listDir(from).filter((f) => FILE_RE.test(f));
    if (!files.length) throw new Error('no staged recordings for ' + id);
    ensureDir(P.audio); ensureDir(to);
    listDir(to).forEach((f) => fs.unlinkSync(path.join(to, f)));
    files.forEach((f) => fs.renameSync(path.join(from, f), path.join(to, f)));
    return { id: id, recordings: files.length };
}

/** After the voice model dropped this person: no recordings left behind (the summary reads them as a voice). */
function forgetVoice (root, id) {
    const P = paths(root);
    checkId(id);
    let removed = 0;
    [path.join(P.pending, id), path.join(P.audio, id)].forEach((dir) => {
        listDir(dir).forEach((f) => { fs.unlinkSync(path.join(dir, f)); removed++; });
        try { fs.rmdirSync(dir); } catch (err) { /* already gone */ }
    });
    return { id: id, removed: removed };
}

module.exports = { paths, readDeepId, writeDeepId, summary, exportPerson, importPeople, forgetFace, commitVoice, forgetVoice, MAX_SUBJECTS };
