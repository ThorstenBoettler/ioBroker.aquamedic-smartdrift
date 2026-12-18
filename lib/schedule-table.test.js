'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { rowsFromSchedule, gapsIn, tableValues, scheduleFromRows, errorAnswer } = require('./schedule-table');
const pr = require('./protocol');

const admin = path.join(__dirname, '..', 'admin');
/** @param {string} file */
const readJson = file => JSON.parse(fs.readFileSync(path.join(admin, file), 'utf8'));
const config = readJson('jsonConfig.json');
const table = readJson('scheduleTable.jsonConfig.json');
const { items } = config.items._scheduleTab;
const { items: columns } = table.items._schedule;

/** @param {() => unknown} fn */
function thrown(fn) {
    try {
        fn();
    } catch (err) {
        return err;
    }
    throw new Error('nothing was thrown');
}

describe('schedule-table', () => {
    const SCHEDULE = pr.normalizeSchedule([
        { start: '00:00', end: '08:00', mode: 'constant', flow: 30 },
        { start: '08:00', end: '12:00', mode: 'sine', flow: 60, frequency: 40, waveForm: 'crossflow' },
        { start: '12:00', end: '12:10', mode: 'feed', feedTime: 5 },
        { start: '22:00', end: '23:59', mode: 'off' },
    ]);

    it('brings a schedule into rows and back', () => {
        const rows = rowsFromSchedule(SCHEDULE);
        const attrs = columns.map((/** @type {{attr: string}} */ c) => c.attr).sort();
        for (const row of rows) {
            assert.deepEqual(Object.keys(row).sort(), attrs);
        }
        assert.deepEqual(scheduleFromRows(rows), SCHEDULE);
    });

    it('shows the other one of the two tables after the rows were replaced', () => {
        /** @param {unknown} turn */
        const shown = turn =>
            ['_scheduleTable0', '_scheduleTable1'].filter(
                // as admin evaluates it
                key => !new Function('data', `return ${items[key].hidden}`)({ _scheduleTurn: turn }),
            );
        assert.deepEqual(shown(undefined), ['_scheduleTable0']);
        const first = tableValues(SCHEDULE, 0)._scheduleTurn;
        assert.deepEqual(shown(first), ['_scheduleTable1']);
        assert.deepEqual(shown(tableValues(SCHEDULE, first)._scheduleTurn), ['_scheduleTable0']);
    });

    it('finds the times without an entry', () => {
        assert.deepEqual(gapsIn(SCHEDULE), ['12:10-22:00']);
        /** @param {[string, string][]} times */
        const gaps = times => gapsIn(pr.normalizeSchedule(times.map(([start, end]) => ({ start, end, mode: 'off' }))));
        assert.deepEqual(gaps([['00:00', '24:00']]), []);
        assert.deepEqual(
            gaps([
                ['21:00', '23:59'],
                ['00:00', '21:00'],
            ]),
            [],
        );
        assert.deepEqual(
            gaps([
                ['01:00', '02:00'],
                ['03:00', '04:00'],
            ]),
            ['00:00-01:00', '02:00-03:00', '04:00-23:59'],
        );
        assert.deepEqual(gapsIn([]), ['00:00-23:59']);
    });

    it('warns about the gaps in every language', () => {
        const box = items._scheduleGapsBox;
        // as admin evaluates it
        const hidden = (/** @type {object} */ data) => new Function('data', `return ${box.hidden}`)(data);
        assert.equal(hidden({}), true);
        assert.equal(
            hidden(tableValues(pr.normalizeSchedule([{ start: '00:00', end: '24:00', mode: 'off' }]), 0)),
            true,
        );
        const values = tableValues(SCHEDULE, 0);
        assert.equal(values._scheduleGaps, '12:10-22:00');
        assert.equal(hidden(values), false);
        for (const file of fs.readdirSync(path.join(admin, 'i18n'))) {
            assert.ok(readJson(path.join('i18n', file))[box.text].includes('${data._scheduleGaps}'), file);
        }
    });

    it('takes only the columns of the mode, the others may be empty', () => {
        const rows = [
            { start: '9:00', end: '9:10', mode: 'feed', feedTime: 10, flow: null, frequency: '', waveForm: null },
            { start: '00:00', end: '9:00', mode: 'off', flow: 5 },
            {
                start: '9:10',
                end: '10:00',
                mode: 'constant',
                flow: 50,
                frequency: 100,
                waveForm: 'pulse',
                feedTime: '',
            },
        ];
        assert.deepEqual(
            scheduleFromRows(rows).map(({ start, mode, flow, feedTime }) => ({ start, mode, flow, feedTime })),
            [
                { start: '00:00', mode: 'off', flow: undefined, feedTime: undefined },
                { start: '09:00', mode: 'feed', flow: undefined, feedTime: 10 },
                { start: '09:10', mode: 'constant', flow: 50, feedTime: undefined },
            ],
        );
    });

    it('explains errors with the texts of the settings page', () => {
        const row = { start: '08:00', end: '09:00', mode: 'constant', flow: 50, frequency: 100, waveForm: 'pulse' };
        const overlap = errorAnswer(thrown(() => scheduleFromRows([row, { ...row, start: '08:30' }])));
        assert.deepEqual(overlap, { error: 'overlap', args: ['08:00-09:00', '08:30-09:00'] });
        const invalid = errorAnswer(thrown(() => scheduleFromRows([{ ...row, flow: null }])));
        assert.equal(invalid.error, 'invalid');
        assert.match(String(invalid.args), /flow/);
        assert.equal(errorAnswer(thrown(() => scheduleFromRows([null]))).error, 'invalid');
        assert.equal(errorAnswer(thrown(() => scheduleFromRows('x'))).error, 'invalid');
        const offline = Object.assign(new Error('pump not connected'), { code: 'NOT_CONNECTED' });
        assert.deepEqual(errorAnswer(offline), { error: 'notConnected' });
        assert.deepEqual(errorAnswer(new Error('no status')), { error: 'failed', args: ['no status'] });
        for (const { error } of [overlap, invalid, errorAnswer(offline), errorAnswer(new Error())]) {
            assert.ok(items._writeSchedule.error[error], error);
        }
    });

    it('offers the modes, wave forms and limits of the pump', () => {
        /** @param {string} attr */
        const column = attr => columns.find((/** @type {{attr: string}} */ c) => c.attr === attr);
        const values = (/** @type {string} */ attr) =>
            column(attr)
                .options.map((/** @type {{value: string}} */ o) => o.value)
                .sort();
        assert.deepEqual(values('mode'), [...pr.AUTO_MODES].sort());
        assert.deepEqual(values('waveForm'), [...pr.WAVE_FORMS].sort());
        assert.equal(column('flow').min, pr.MINIMUM.flow);
        assert.equal(column('frequency').min, pr.MINIMUM.frequency);
    });

    it('has every text of the settings page in every language', () => {
        /** @type {Set<string>} */
        const keys = new Set();
        const collect = (/** @type {any} */ node) => {
            for (const [key, value] of Object.entries(node)) {
                if (value && typeof value === 'object') {
                    collect(value);
                } else if (['label', 'title', 'text', 'help', 'ok', 'validatorErrorText'].includes(key)) {
                    keys.add(value);
                }
            }
        };
        collect([config.items, table.items]);
        for (const key of ['_loadSchedule', '_writeSchedule']) {
            for (const text of Object.values({ ...items[key].result, ...items[key].error })) {
                keys.add(String(text));
            }
        }
        for (const file of fs.readdirSync(path.join(admin, 'i18n'))) {
            const texts = readJson(path.join('i18n', file));
            assert.deepEqual(
                [...keys].filter(key => !texts[key]),
                [],
                file,
            );
        }
    });
});
