'use strict';

/*
 * The timers of Node.js for the client and the programs when they run outside of ioBroker: in the tools and
 * the tests. The adapter passes its own timers instead, see main.js.
 */

/** @type {import('../lib/client').Timers} */
const NODE_TIMERS = Object.freeze({
    setTimeout: (cb, ms) => setTimeout(cb, ms),
    clearTimeout: handle => clearTimeout(/** @type {NodeJS.Timeout} */ (handle)),
    setInterval: (cb, ms) => setInterval(cb, ms),
    clearInterval: handle => clearInterval(/** @type {NodeJS.Timeout} */ (handle)),
});

module.exports = { NODE_TIMERS };
