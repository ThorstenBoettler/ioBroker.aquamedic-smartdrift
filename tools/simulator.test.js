'use strict';

const assert = require('node:assert/strict');
const net = require('node:net');
const pr = require('../lib/protocol');
const { PumpSimulator, INITIAL_STATUS } = require('./simulator');
const { PumpClient } = require('../lib/client');
const { NODE_TIMERS } = require('./node-timers');

/** A bare TCP connection to the simulator that collects every packet. */
async function rawConnection(/** @type {number} */ port) {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    await new Promise(resolve => socket.once('connect', resolve));
    const buf = new pr.PacketBuffer();
    /** @type {{cmd: number, payload: Buffer}[]} */
    const packets = [];
    socket.on('data', d => packets.push(...buf.feed(d)));
    return {
        socket,
        packets,
        /** @param {Buffer} frame */
        send: frame => socket.write(frame),
        /** @param {number} cmd */
        async next(cmd, ms = 1000) {
            const t0 = Date.now();
            while (Date.now() - t0 < ms) {
                const idx = packets.findIndex(p => p.cmd === cmd);
                if (idx >= 0) {
                    return packets.splice(idx, 1)[0];
                }
                await new Promise(r => setTimeout(r, 5));
            }
            throw new Error(`no packet 0x${cmd.toString(16)}`);
        },
    };
}

const sleep = (/** @type {number} */ ms) => new Promise(r => setTimeout(r, ms));

describe('simulator', function () {
    this.timeout(5000);

    /** @type {PumpSimulator} */
    let sim;
    let port = 0;

    beforeEach(async () => {
        sim = new PumpSimulator({ host: '127.0.0.1', tcpPort: 0, udpPort: null, minuteMs: 10 });
        port = (await sim.start()).tcpPort;
    });

    afterEach(async () => {
        await sim.stop();
    });

    it('starts with the captured EcoDrift status', () => {
        assert.deepEqual(sim.statusBlock(), INITIAL_STATUS);
    });

    it('hands out the passcode only in binding mode and checks the login', async () => {
        const c = await rawConnection(port);
        c.send(pr.framePasscodeRequest());
        assert.equal(pr.parsePasscode((await c.next(pr.CMD.PASSCODE_RESP)).payload), 'SIMULATOR1');
        sim.setBindingMode(false);
        c.send(pr.framePasscodeRequest());
        assert.equal(pr.parsePasscode((await c.next(pr.CMD.PASSCODE_RESP)).payload), '');
        c.send(pr.frameLogin('nope'));
        assert.equal(pr.loginOk((await c.next(pr.CMD.LOGIN_RESP)).payload), false);
        c.send(pr.frameRead(1));
        await sleep(50);
        assert.equal(
            c.packets.some(p => p.cmd === pr.CMD.P0_REPLY),
            false,
            'no status before login',
        );
        c.send(pr.frameLogin('SIMULATOR1'));
        assert.equal(pr.loginOk((await c.next(pr.CMD.LOGIN_RESP)).payload), true);
        c.send(pr.frameRead(2));
        const reply = await c.next(pr.CMD.P0_REPLY);
        assert.deepEqual(pr.statusFromP0(reply.cmd, reply.payload), INITIAL_STATUS);
        c.send(pr.framePing());
        await c.next(pr.CMD.PONG);
        c.socket.destroy();
    });

    it('ignores a write with Flow alone, like the real pump', async () => {
        const c = await rawConnection(port);
        c.send(pr.frameLogin('SIMULATOR1'));
        await c.next(pr.CMD.LOGIN_RESP);
        const { flags, data } = pr.SCHEMA.encodeWrite({ Flow: 40 }, INITIAL_STATUS);
        c.send(pr.frameWrite(5, flags, data));
        const ack = await c.next(pr.CMD.P0_REPLY);
        assert.deepEqual(ack.payload, Buffer.from([0, 0, 0, 5]));
        await sleep(50);
        assert.equal(sim.raw.Flow, 61);
        assert.equal(sim.writes[0].applied, false);
        c.socket.destroy();
    });

    it('pushes changes as 0x0093 with sequence 0 and the device id', async () => {
        const c = await rawConnection(port);
        c.send(pr.frameLogin('SIMULATOR1'));
        await c.next(pr.CMD.LOGIN_RESP);
        sim.set({ Flow: 45 });
        const push = await c.next(pr.CMD.P0_SEND);
        assert.deepEqual(push.payload.subarray(0, 4), Buffer.alloc(4));
        assert.equal(push.payload.readUInt16BE(4), 22);
        assert.equal(push.payload.subarray(6, 28).toString(), 'SimDid00000000000000SD');
        assert.equal(push.payload[28], pr.ACTION.REPORT);
        assert.equal(pr.decodeStatus(/** @type {Buffer} */ (pr.statusFromP0(push.cmd, push.payload))).flow, 45);
        c.socket.destroy();
    });

    describe('with a client', () => {
        /** @type {PumpClient} */
        let client;

        beforeEach(async () => {
            client = new PumpClient({
                host: '127.0.0.1',
                port,
                writeSettle: 100,
                reconnectMin: 50,
                timers: NODE_TIMERS,
            });
            const first = new Promise(resolve => client.once('status', resolve));
            client.start();
            await first;
        });

        afterEach(() => client.stop());

        it('ends the feed pause by itself after the feed time', async () => {
            await client.write({ feedTime: 3 });
            const res = await client.write({ feed: true });
            assert.equal(res.confirmed, true);
            assert.equal(res.status.feed, true);
            const over = new Promise(resolve => client.on('status', s => !s.feed && resolve(s)));
            const t0 = Date.now();
            await over;
            assert.ok(Date.now() - t0 >= 20, 'feed pause lasted about 3 simulated minutes');
        });

        it('keeps the schedule values when the timer is switched off', async () => {
            sim.set({ TimerON: true, AutoFlow: 80, AutoFreq: 70 });
            await new Promise(resolve => client.on('status', s => s.timer && resolve(s)));
            const res = await client.write({ timer: false });
            assert.equal(res.confirmed, true);
            assert.equal(res.status.flow, 80);
            assert.equal(res.status.frequency, 70);
        });

        it('raises a flow below the minimum', async () => {
            sim.opts.minFlow = 40; // the client itself sends nothing below 30
            const res = await client.write({ flow: 35 });
            assert.equal(res.confirmed, false);
            assert.equal(sim.raw.Flow, 40);
        });
    });
});
