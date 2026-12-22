'use strict';

/*
 * Numbers from the instance settings. The settings page checks them as well, but it can store an
 * emptied field as null, and scripts or older versions may have stored anything.
 */

const pr = require('./protocol');

/**
 * @param {unknown} value config value
 * @param {number} def default, also for an empty value
 * @param {number} min lowest allowed
 * @param {number} max highest allowed
 * @returns {number} whole number from min to max
 */
function bounded(value, def, min, max) {
    const n = String(value ?? '').trim() === '' ? NaN : Math.round(Number(value));
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
}

/**
 * @param {unknown} value config value
 * @returns {number} TCP port of the pump
 */
function pumpPort(value) {
    return bounded(value, pr.TCP_PORT, 1, 65535);
}

/**
 * @param {Partial<Record<'feedFlow' | 'feedMinutes' | 'rinseFlow' | 'rinseMinutes', unknown>>} config settings of the instance
 * @returns {Record<'feed' | 'rinse', import('./programs').ProgramSetting>} flow the pump can run and duration per program
 */
function programSettings(config) {
    return {
        feed: {
            flow: bounded(config.feedFlow, 30, pr.MINIMUM.flow, 100),
            minutes: bounded(config.feedMinutes, 10, 1, 240),
        },
        rinse: {
            flow: bounded(config.rinseFlow, 75, pr.MINIMUM.flow, 100),
            minutes: bounded(config.rinseMinutes, 15, 1, 240),
        },
    };
}

module.exports = { bounded, pumpPort, programSettings };
