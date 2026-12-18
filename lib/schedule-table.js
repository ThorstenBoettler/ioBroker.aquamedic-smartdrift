'use strict';

/*
 * The schedule as table rows of the settings page (admin/scheduleTable.jsonConfig.json).
 *
 * A row always has a value in every column, so that sensible ones appear when the user changes the mode.
 */

const pr = require('./protocol');

const DEFAULTS = Object.freeze({ flow: 50, frequency: 100, waveForm: 'pulse', feedTime: 10 });

/** Latest end of an entry that does not cover the whole day */
const LAST_END = '23:59';

/** Columns that count for a mode, besides start, end and mode. */
const WAVE_COLUMNS = ['flow', 'frequency', 'waveForm'];
/** @type {Record<string, string[]>} */
const COLUMNS = { off: [], feed: ['feedTime'] };

/**
 * @param {import('./protocol').ScheduleSlot[]} schedule as in the status of the pump
 * @returns {Record<string, unknown>[]}
 */
function rowsFromSchedule(schedule) {
    return schedule.map(entry => {
        /** @type {Record<string, unknown>} */
        const row = { ...DEFAULTS, ...entry };
        delete row.slot; // assigned again by start time when written
        return row;
    });
}

/**
 * Times without an entry. The pump stands still then while its schedule runs. The minute from 23:59 to midnight does
 * not count, no entry can cover it.
 *
 * @param {import('./protocol').ScheduleSlot[]} schedule as in the status of the pump
 * @returns {string[]} e.g. ['21:48-22:00']
 */
function gapsIn(schedule) {
    const gaps = [];
    let covered = '00:00';
    for (const { start, end } of [...schedule].sort((a, b) => a.start.localeCompare(b.start))) {
        if (start > covered) {
            gaps.push(`${covered}-${start}`);
        }
        covered = end > covered ? end : covered;
    }
    if (covered < LAST_END) {
        gaps.push(`${covered}-${LAST_END}`);
    }
    return gaps;
}

/**
 * Values for the settings page (`useNative`) that replace the rows of the table.
 *
 * Admin keeps showing the old choice in the select fields of a row when only the rows change. So the settings page has
 * the table twice (admin/scheduleTable.jsonConfig.json) and shows the one `_scheduleTurn` names: it is built anew every
 * time. `_scheduleGaps` shows the warning about gaps, empty without gaps.
 *
 * @param {import('./protocol').ScheduleSlot[]} schedule as in the status of the pump
 * @param {unknown} turn table shown now, 0 or 1
 */
function tableValues(schedule, turn) {
    return {
        _schedule: rowsFromSchedule(schedule),
        _scheduleGaps: gapsIn(schedule).join(', '),
        _scheduleTurn: turn === 1 ? 0 : 1,
    };
}

/**
 * @param {unknown} rows rows of the table
 * @returns {import('./protocol').ScheduleSlot[]} checked schedule
 */
function scheduleFromRows(rows) {
    if (!Array.isArray(rows)) {
        throw new pr.ProtocolError('the table is missing');
    }
    return pr.normalizeSchedule(
        rows.map(row => {
            const keys = ['start', 'end', 'mode', ...(COLUMNS[String(row?.mode)] || WAVE_COLUMNS)];
            return Object.fromEntries(keys.map(key => [key, row?.[key]]));
        }),
    );
}

/**
 * Answer for the settings page when loading or writing failed. `error` is a key of the texts in jsonConfig.json,
 * `args` replace the %s in them.
 *
 * @param {Error & {code?: string, args?: string[]}} err what went wrong
 * @returns {{error: string, args?: string[]}}
 */
function errorAnswer(err) {
    if (['NOT_CONNECTED', 'NO_STATUS', 'DISCARDED'].includes(String(err.code))) {
        return { error: 'notConnected' };
    }
    if (err.code === 'OVERLAP') {
        return { error: 'overlap', args: err.args };
    }
    return { error: err instanceof pr.ProtocolError ? 'invalid' : 'failed', args: [err.message] };
}

module.exports = { rowsFromSchedule, gapsIn, tableValues, scheduleFromRows, errorAnswer };
