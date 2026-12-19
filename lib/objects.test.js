'use strict';

const assert = require('node:assert/strict');
const io = require('../io-package.json');
const pr = require('./protocol');
const { INITIAL_STATUS } = require('../tools/simulator');
const { LANGUAGES, WORDS } = require('./i18n');
const { OBJECTS, CONTROL_KEYS, statesFromStatus, missingTranslations } = require('./objects');

describe('objects', () => {
    const all = [...io.instanceObjects, ...OBJECTS];
    const ids = all.map(o => o._id);

    it('has unique ids and every parent before its children', () => {
        assert.equal(new Set(ids).size, ids.length);
        for (const [i, id] of ids.entries()) {
            const parts = id.split('.');
            if (parts.length > 1) {
                const parent = parts.slice(0, -1).join('.');
                const idx = ids.indexOf(parent);
                assert.ok(idx >= 0 && idx < i, `parent of ${id}`);
                assert.notEqual(all[idx].type, 'state', `${id} below a state`);
            }
        }
    });

    it('gives every state name, type, role, read and write matching the role', () => {
        for (const o of all.filter(x => x.type === 'state')) {
            const c = /** @type {any} */ (o.common);
            for (const k of ['name', 'type', 'role', 'read', 'write']) {
                assert.notEqual(c[k], undefined, `${o._id}.${k}`);
            }
            assert.notEqual(c.role, 'state', o._id);
            if (/^(value|indicator|sensor|info|json|text)/.test(c.role) && o._id !== 'schedule.slots') {
                assert.equal(c.write, false, `${o._id} (${c.role}) read only`);
            }
            if (/^(level|switch)/.test(c.role)) {
                assert.equal(c.write, true, `${o._id} (${c.role}) writable`);
            }
        }
    });

    it('names and describes every object in all languages of ioBroker', () => {
        for (const o of all) {
            const texts = /** @type {{name: ioBroker.StringOrTranslated, desc?: ioBroker.StringOrTranslated}} */ (
                o.common
            );
            for (const key of /** @type {const} */ (['name', 'desc'])) {
                const text = texts[key];
                if (key === 'name' || text !== undefined) {
                    assert.equal(typeof text, 'object', `${o._id}.${key}`);
                    assert.deepEqual(Object.keys(Object(text)).sort(), [...LANGUAGES].sort(), `${o._id}.${key}`);
                }
            }
        }
    });

    it('uses every text of the language files', () => {
        const used = new Set();
        for (const o of OBJECTS) {
            const c = /** @type {{name: ioBroker.Translated, desc?: ioBroker.Translated}} */ (o.common);
            used.add(c.name.en);
            if (c.desc) {
                used.add(c.desc.en);
            }
        }
        assert.deepEqual([...used].sort(), Object.keys(WORDS.en).sort());
    });

    it('adds missing languages to names of an earlier version and keeps texts of the user', () => {
        const ours = { name: { en: 'Pump on', de: 'Pumpe an', fr: 'Pompe en marche' }, desc: { en: 'x', fr: 'y' } };
        assert.deepEqual(missingTranslations(ours, { name: { en: 'Pump on', de: 'Meine Pumpe' } }), {
            name: { en: 'Pump on', de: 'Meine Pumpe', fr: 'Pompe en marche' },
        });
        assert.deepEqual(missingTranslations(ours, { name: { en: 'Pump on' }, desc: { en: 'x' } }), {
            name: { en: 'Pump on', de: 'Pumpe an', fr: 'Pompe en marche' },
            desc: { en: 'x', fr: 'y' },
        });
        assert.equal(missingTranslations(ours, { name: 'My pump' }), null);
        assert.equal(missingTranslations(ours, { name: { en: 'My pump', de: 'Pumpe an' } }), null);
        assert.equal(missingTranslations(ours, { name: { ...ours.name }, desc: { ...ours.desc } }), null);
        assert.equal(missingTranslations({ name: 'Plain' }, { name: { en: 'Plain' } }), null);
    });

    it('has a writable control state for every writable protocol key', () => {
        for (const key of pr.WRITABLE_KEYS) {
            assert.ok(CONTROL_KEYS.includes(key));
            const o = OBJECTS.find(x => x._id === `control.${key}`);
            assert.ok(o, key);
            assert.equal(/** @type {any} */ (o.common).write, true, key);
        }
    });

    it('maps a status onto existing states with matching types', () => {
        const values = statesFromStatus(pr.decodeStatus(INITIAL_STATUS));
        for (const [id, val] of Object.entries(values)) {
            const o = OBJECTS.find(x => x._id === id);
            assert.ok(o, `object ${id}`);
            assert.equal(typeof val, /** @type {any} */ (o.common).type, id);
        }
        assert.equal(values['control.flow'], 61);
        assert.equal(values['control.mode'], 2);
        assert.equal(values['faults.any'], false);
        assert.equal(values['faults.list'], '');
        assert.equal(JSON.parse(String(values['schedule.slots'])).length, 1);
        // every state of control, schedule and faults gets a value
        const fed = OBJECTS.filter(o => o.type === 'state' && /^(control|schedule|faults)\./.test(o._id)).map(
            o => o._id,
        );
        assert.deepEqual(fed.sort(), Object.keys(values).sort());
    });

    it('shows the feed time of the schedule that the pump reports as flow', () => {
        const status = pr.decodeStatus(INITIAL_STATUS);
        const feed = pr.AUTO_MODES.indexOf('feed');
        // SmartDrift 7.1, entry with feedTime 1
        const pump = statesFromStatus({ ...status, autoMode: feed, autoFlow: 1, autoFeedTime: 0 });
        assert.equal(pump['schedule.flow'], 0);
        assert.equal(pump['schedule.feedTime'], 1);
        // a pump that fills in the feed time itself
        const other = statesFromStatus({ ...status, autoMode: feed, autoFlow: 60, autoFeedTime: 10 });
        assert.equal(other['schedule.flow'], 0);
        assert.equal(other['schedule.feedTime'], 10);
    });
});
