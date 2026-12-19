'use strict';

/*
 * Objects of one adapter instance (one pump) and the state values derived from a pump status.
 */

const pr = require('./protocol');
const { translated: t } = require('./i18n');

/** @typedef {ioBroker.Translated} Name */

const MODE_STATES = { 0: 'Classic', 1: 'Sine', 2: 'Random', 3: 'Constant' };
const WAVE_FORM_STATES = { 0: 'Pulse', 1: 'Cross-flow' };
const LINKAGE_STATES = { 0: 'Independent', 1: 'Master', 2: 'Slave' };
const AUTO_MODE_STATES = { 0: 'Off', 1: 'Classic', 2: 'Sine', 3: 'Random', 4: 'Constant', 5: 'Feed pause' };

/**
 * Fault key -> name.
 *
 * @type {Record<string, Name>}
 */
const FAULT_NAMES = {
    overcurrent: t('Motor overcurrent'),
    overvoltage: t('Overvoltage'),
    overtemperature: t('Overtemperature'),
    undervoltage: t('Undervoltage'),
    lockedRotor: t('Rotor blocked'),
    dryRun: t('Dry run (no load)'),
    moduleLink: t('Connection to the Wi-Fi module'),
};

/**
 * @param {string} id
 * @param {Name} name
 * @returns {{_id: string, type: 'channel', common: {name: Name}, native: {}}}
 */
function channel(id, name) {
    return { _id: id, type: 'channel', common: { name }, native: {} };
}

/**
 * @param {string} id
 * @param {Partial<ioBroker.StateCommon> & {name: Name, type: ioBroker.CommonType, role: string}} common
 * @returns {{_id: string, type: 'state', common: ioBroker.StateCommon, native: {}}}
 */
function state(id, common) {
    return {
        _id: id,
        type: 'state',
        common: /** @type {ioBroker.StateCommon} */ ({ read: true, write: false, ...common }),
        native: {},
    };
}

/**
 * Every object the adapter creates at start, parents first. `info` and `info.connection` come from
 * instanceObjects in io-package.json.
 */
const OBJECTS = [
    state('info.module', { name: t('Wi-Fi module'), type: 'string', role: 'info.hardware' }),
    state('info.firmware', {
        name: t('Firmware of the Wi-Fi module'),
        type: 'string',
        role: 'info.firmware',
    }),
    state('info.productKey', { name: t('Product key'), type: 'string', role: 'text' }),
    state('info.lastStatus', {
        name: t('Last status from the pump'),
        type: 'number',
        role: 'value.time',
    }),

    channel('control', t('Control')),
    state('control.power', {
        name: t('Pump on'),
        type: 'boolean',
        role: 'switch.pump',
        write: true,
    }),
    state('control.mode', {
        name: t('Wave mode'),
        type: 'number',
        role: 'level',
        write: true,
        min: 0,
        max: 3,
        states: MODE_STATES,
    }),
    state('control.waveForm', {
        name: t('Wave form'),
        type: 'number',
        role: 'level',
        write: true,
        min: 0,
        max: 1,
        states: WAVE_FORM_STATES,
    }),
    state('control.flow', {
        name: t('Flow'),
        desc: t('How strong the pump runs, 30 % at least'),
        type: 'number',
        role: 'level.pump',
        write: true,
        min: pr.MINIMUM.flow,
        max: 100,
        unit: '%',
    }),
    state('control.frequency', {
        name: t('Frequency'),
        desc: t('How fast the pulses follow each other in the wave modes, 5 % at least'),
        type: 'number',
        role: 'level',
        write: true,
        min: pr.MINIMUM.frequency,
        max: 100,
        unit: '%',
    }),
    state('control.feed', {
        name: t('Feed pause of the pump (stops it)'),
        type: 'boolean',
        role: 'switch',
        write: true,
    }),
    state('control.feedTime', {
        name: t('Duration of the feed pause'),
        type: 'number',
        role: 'level.timer',
        write: true,
        min: 1,
        max: 60,
        unit: 'min',
    }),
    state('control.timer', {
        name: t('Run the schedule of the pump'),
        type: 'boolean',
        role: 'switch.mode.auto',
        write: true,
    }),
    state('control.linkage', {
        name: t('Linkage'),
        type: 'number',
        role: 'level',
        write: true,
        min: 0,
        max: 2,
        states: LINKAGE_STATES,
    }),

    channel('schedule', t('Schedule of the pump')),
    state('schedule.mode', {
        name: t('Current mode of the schedule'),
        type: 'number',
        role: 'value',
        states: AUTO_MODE_STATES,
    }),
    state('schedule.waveForm', {
        name: t('Wave form of the schedule'),
        type: 'number',
        role: 'value',
        states: WAVE_FORM_STATES,
    }),
    state('schedule.flow', {
        name: t('Flow of the schedule'),
        type: 'number',
        role: 'value',
        unit: '%',
    }),
    state('schedule.frequency', {
        name: t('Frequency of the schedule'),
        type: 'number',
        role: 'value',
        unit: '%',
    }),
    state('schedule.feedTime', {
        name: t('Feed pause of the schedule'),
        type: 'number',
        role: 'value',
        unit: 'min',
    }),
    state('schedule.slots', {
        name: t('Time slots'),
        desc: t('The whole schedule as a JSON list, see the README. Writing replaces the schedule in the pump'),
        type: 'string',
        role: 'json',
        write: true,
    }),

    channel('faults', t('Faults')),
    ...Object.entries(FAULT_NAMES).map(([key, name]) =>
        state(`faults.${key}`, { name, type: 'boolean', role: 'indicator.maintenance.alarm' }),
    ),
    state('faults.any', { name: t('Any fault'), type: 'boolean', role: 'indicator.error' }),
    state('faults.list', { name: t('Active faults'), type: 'string', role: 'text' }),

    channel('programs', t('Programs')),
    state('programs.feed', {
        name: t('Feed program (reduced flow, then back)'),
        type: 'boolean',
        role: 'switch',
        write: true,
        def: false,
    }),
    state('programs.rinse', {
        name: t('Rinse program (high flow, then back)'),
        type: 'boolean',
        role: 'switch',
        write: true,
        def: false,
    }),
    state('programs.active', {
        name: t('Running program'),
        type: 'string',
        role: 'text',
        states: { '': 'none', feed: 'feed', rinse: 'rinse' },
        def: '',
    }),
    state('programs.endsAt', {
        name: t('Program ends at'),
        type: 'number',
        role: 'value.time',
        def: 0,
    }),
    state('programs.saved', {
        name: t('Values restored after the program'),
        type: 'string',
        role: 'json',
        def: '',
    }),
];

const AUTO_FEED = pr.AUTO_MODES.indexOf('feed');

/** control.<key> -> protocol key. Every key of protocol.WRITE_MAP has a state. */
const CONTROL_KEYS = Object.freeze([
    'power',
    'mode',
    'waveForm',
    'flow',
    'frequency',
    'feed',
    'feedTime',
    'timer',
    'linkage',
]);

/**
 * State id (without namespace) -> value, for one pump status.
 *
 * @param {import('./protocol').PumpStatus} s
 * @returns {Record<string, string | number | boolean>}
 */
function statesFromStatus(s) {
    /** @type {Record<string, string | number | boolean>} */
    const out = {};
    for (const key of CONTROL_KEYS) {
        out[`control.${key}`] = /** @type {number | boolean} */ (
            /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (s))[key]
        );
    }
    // in a feed pause of the schedule a SmartDrift 7.1 reports the feed time as flow, like in the slot
    const feeding = s.autoMode === AUTO_FEED;
    out['schedule.mode'] = s.autoMode;
    out['schedule.waveForm'] = s.autoWaveForm;
    out['schedule.flow'] = feeding ? 0 : s.autoFlow;
    out['schedule.frequency'] = s.autoFrequency;
    out['schedule.feedTime'] = feeding ? s.autoFeedTime || s.autoFlow : s.autoFeedTime;
    out['schedule.slots'] = JSON.stringify(s.schedule);
    for (const key of Object.keys(FAULT_NAMES)) {
        out[`faults.${key}`] = Boolean(s.faults[key]);
    }
    out['faults.any'] = s.faultActive;
    out['faults.list'] = s.faultList.join(', ');
    return out;
}

/**
 * Name and description in the languages that an existing object lacks, for objects that an earlier
 * version created with fewer languages. Texts of the user stay: a name or description that is a plain
 * string or has another English text is left alone, and the languages it has are kept.
 *
 * @param {{name?: ioBroker.StringOrTranslated, desc?: ioBroker.StringOrTranslated}} ours common of the definition
 * @param {{name?: ioBroker.StringOrTranslated, desc?: ioBroker.StringOrTranslated}} existing common of the existing object
 * @returns {{name?: ioBroker.Translated, desc?: ioBroker.Translated} | null} update for extendObject, null if nothing is missing
 */
function missingTranslations(ours, existing) {
    /** @type {{name?: ioBroker.Translated, desc?: ioBroker.Translated}} */
    const update = {};
    for (const key of /** @type {const} */ (['name', 'desc'])) {
        const want = ours[key];
        const have = existing[key];
        if (!want || typeof want !== 'object' || !have || typeof have !== 'object' || have.en !== want.en) {
            continue;
        }
        if (Object.keys(want).some(lang => !(/** @type {Record<string, string>} */ (have)[lang]))) {
            update[key] = { ...want, ...have };
        }
    }
    return Object.keys(update).length ? update : null;
}

// every writable protocol key has a control state
for (const key of pr.WRITABLE_KEYS) {
    if (!CONTROL_KEYS.includes(key)) {
        throw new Error(`no control state for ${key}`);
    }
}

module.exports = { OBJECTS, CONTROL_KEYS, FAULT_NAMES, statesFromStatus, missingTranslations };
