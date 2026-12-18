'use strict';

/*
 * Objects of one adapter instance (one pump) and the state values derived from a pump status.
 */

const pr = require('./protocol');

/** @typedef {{en: string, de: string}} Name */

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
    overcurrent: { en: 'Motor overcurrent', de: 'Überstrom Motor' },
    overvoltage: { en: 'Overvoltage', de: 'Überspannung' },
    overtemperature: { en: 'Overtemperature', de: 'Übertemperatur' },
    undervoltage: { en: 'Undervoltage', de: 'Unterspannung' },
    lockedRotor: { en: 'Rotor blocked', de: 'Rotor blockiert' },
    dryRun: { en: 'Dry run (no load)', de: 'Trockenlauf' },
    moduleLink: { en: 'Connection to the Wi-Fi module', de: 'Verbindung zum WLAN-Modul' },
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
    state('info.module', { name: { en: 'Wi-Fi module', de: 'WLAN-Modul' }, type: 'string', role: 'info.hardware' }),
    state('info.firmware', {
        name: { en: 'Firmware of the Wi-Fi module', de: 'Firmware des WLAN-Moduls' },
        type: 'string',
        role: 'info.firmware',
    }),
    state('info.productKey', { name: { en: 'Product key', de: 'Produktkennung' }, type: 'string', role: 'text' }),
    state('info.lastStatus', {
        name: { en: 'Last status from the pump', de: 'Letzte Statusmeldung der Pumpe' },
        type: 'number',
        role: 'value.time',
    }),

    channel('control', { en: 'Control', de: 'Steuerung' }),
    state('control.power', {
        name: { en: 'Pump on', de: 'Pumpe an' },
        type: 'boolean',
        role: 'switch.pump',
        write: true,
    }),
    state('control.mode', {
        name: { en: 'Wave mode', de: 'Strömungsmodus' },
        type: 'number',
        role: 'level',
        write: true,
        min: 0,
        max: 3,
        states: MODE_STATES,
    }),
    state('control.waveForm', {
        name: { en: 'Wave form', de: 'Wellenform' },
        type: 'number',
        role: 'level',
        write: true,
        min: 0,
        max: 1,
        states: WAVE_FORM_STATES,
    }),
    state('control.flow', {
        name: { en: 'Flow', de: 'Leistung' },
        desc: {
            en: 'How strong the pump runs, 30 % at least',
            de: 'Wie stark die Pumpe läuft, mindestens 30 %',
        },
        type: 'number',
        role: 'level.pump',
        write: true,
        min: pr.MINIMUM.flow,
        max: 100,
        unit: '%',
    }),
    state('control.frequency', {
        name: { en: 'Frequency', de: 'Frequenz' },
        desc: {
            en: 'How fast the pulses follow each other in the wave modes, 5 % at least',
            de: 'Wie schnell die Pulse in den Wellenmodi aufeinander folgen, mindestens 5 %',
        },
        type: 'number',
        role: 'level',
        write: true,
        min: pr.MINIMUM.frequency,
        max: 100,
        unit: '%',
    }),
    state('control.feed', {
        name: { en: 'Feed pause of the pump (stops it)', de: 'Futterpause der Pumpe (stoppt sie)' },
        type: 'boolean',
        role: 'switch',
        write: true,
    }),
    state('control.feedTime', {
        name: { en: 'Duration of the feed pause', de: 'Dauer der Futterpause' },
        type: 'number',
        role: 'level.timer',
        write: true,
        min: 1,
        max: 60,
        unit: 'min',
    }),
    state('control.timer', {
        name: { en: 'Run the schedule of the pump', de: 'Zeitplan der Pumpe aktiv' },
        type: 'boolean',
        role: 'switch.mode.auto',
        write: true,
    }),
    state('control.linkage', {
        name: { en: 'Linkage', de: 'Kopplung' },
        type: 'number',
        role: 'level',
        write: true,
        min: 0,
        max: 2,
        states: LINKAGE_STATES,
    }),

    channel('schedule', { en: 'Schedule of the pump', de: 'Zeitplan der Pumpe' }),
    state('schedule.mode', {
        name: { en: 'Current mode of the schedule', de: 'Aktueller Modus des Zeitplans' },
        type: 'number',
        role: 'value',
        states: AUTO_MODE_STATES,
    }),
    state('schedule.waveForm', {
        name: { en: 'Wave form of the schedule', de: 'Wellenform des Zeitplans' },
        type: 'number',
        role: 'value',
        states: WAVE_FORM_STATES,
    }),
    state('schedule.flow', {
        name: { en: 'Flow of the schedule', de: 'Leistung des Zeitplans' },
        type: 'number',
        role: 'value',
        unit: '%',
    }),
    state('schedule.frequency', {
        name: { en: 'Frequency of the schedule', de: 'Frequenz des Zeitplans' },
        type: 'number',
        role: 'value',
        unit: '%',
    }),
    state('schedule.feedTime', {
        name: { en: 'Feed pause of the schedule', de: 'Futterpause des Zeitplans' },
        type: 'number',
        role: 'value',
        unit: 'min',
    }),
    state('schedule.slots', {
        name: { en: 'Time slots', de: 'Zeitfenster' },
        desc: {
            en: 'The whole schedule as a JSON list, see the README. Writing replaces the schedule in the pump',
            de: 'Der ganze Zeitplan als JSON-Liste, siehe README. Schreiben ersetzt den Zeitplan in der Pumpe',
        },
        type: 'string',
        role: 'json',
        write: true,
    }),

    channel('faults', { en: 'Faults', de: 'Fehler' }),
    ...Object.entries(FAULT_NAMES).map(([key, name]) =>
        state(`faults.${key}`, { name, type: 'boolean', role: 'indicator.maintenance.alarm' }),
    ),
    state('faults.any', { name: { en: 'Any fault', de: 'Sammelfehler' }, type: 'boolean', role: 'indicator.error' }),
    state('faults.list', { name: { en: 'Active faults', de: 'Aktive Fehler' }, type: 'string', role: 'text' }),

    channel('programs', { en: 'Programs', de: 'Programme' }),
    state('programs.feed', {
        name: { en: 'Feed program (reduced flow, then back)', de: 'Futterprogramm (reduziert, danach zurück)' },
        type: 'boolean',
        role: 'switch',
        write: true,
        def: false,
    }),
    state('programs.rinse', {
        name: { en: 'Rinse program (high flow, then back)', de: 'Spülprogramm (hohe Leistung, danach zurück)' },
        type: 'boolean',
        role: 'switch',
        write: true,
        def: false,
    }),
    state('programs.active', {
        name: { en: 'Running program', de: 'Laufendes Programm' },
        type: 'string',
        role: 'text',
        states: { '': 'none', feed: 'feed', rinse: 'rinse' },
        def: '',
    }),
    state('programs.endsAt', {
        name: { en: 'Program ends at', de: 'Programm endet um' },
        type: 'number',
        role: 'value.time',
        def: 0,
    }),
    state('programs.saved', {
        name: { en: 'Values restored after the program', de: 'Werte, die nach dem Programm zurückkommen' },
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

// every writable protocol key has a control state
for (const key of pr.WRITABLE_KEYS) {
    if (!CONTROL_KEYS.includes(key)) {
        throw new Error(`no control state for ${key}`);
    }
}

module.exports = { OBJECTS, CONTROL_KEYS, FAULT_NAMES, statesFromStatus };
