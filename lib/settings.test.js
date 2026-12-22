'use strict';

const assert = require('node:assert/strict');
const { bounded, pumpPort, programSettings } = require('./settings');
const pr = require('./protocol');
const { native } = require('../io-package.json');
const jsonConfig = require('../admin/jsonConfig.json');

describe('settings', () => {
    it('keeps numbers within the limits', () => {
        assert.equal(bounded(50, 30, 10, 100), 50);
        assert.equal(bounded('50.4', 30, 10, 100), 50);
        assert.equal(bounded(5, 30, 10, 100), 10);
        assert.equal(bounded(500, 30, 10, 100), 100);
    });

    it('takes the default for an empty or unreadable value, not the lowest one', () => {
        for (const value of [null, undefined, '', ' ', 'much', NaN, {}]) {
            assert.equal(bounded(value, 30, 10, 100), 30);
        }
        assert.equal(pumpPort(null), pr.TCP_PORT);
        assert.equal(pumpPort('12417'), 12417);
    });

    it('has the same defaults as a new instance', () => {
        const { feedFlow, feedMinutes, rinseFlow, rinseMinutes } = native;
        assert.deepEqual(programSettings({}), {
            feed: { flow: feedFlow, minutes: feedMinutes },
            rinse: { flow: rinseFlow, minutes: rinseMinutes },
        });
    });

    it('never runs a program below the flow the pump can do', () => {
        const { feed, rinse } = programSettings({ feedFlow: 10, rinseFlow: 0 });
        assert.equal(feed.flow, pr.MINIMUM.flow);
        assert.equal(rinse.flow, pr.MINIMUM.flow);
        const { feedFlow, rinseFlow } = jsonConfig.items._programs.items;
        assert.equal(feedFlow.min, pr.MINIMUM.flow);
        assert.equal(rinseFlow.min, pr.MINIMUM.flow);
    });
});
