/* End-to-end tests: a real Homebridge with the plugin between a simulated Doorbird and a simulated HomeKit controller. See test/sim.
 *
 * Run with: npm run build && node --test test/sim-homekit.test.js
 */
"use strict";

import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import { DOORBIRD_JPEG, simulatorUnavailable, sleep, stopVideo, until } from "./sim/doorbird.js";
import { Characteristic, LiveView, Service } from "./sim/homebridge.js";
import { simulate } from "./sim/scenario.js";

describe("Doorbird in HomeKit", { concurrency: 3, skip: await simulatorUnavailable() }, () => {
  after(stopVideo);

  test("A ring arrives as doorbell event and as motion, a motion event only as motion", { timeout: 60000 }, async (t) => {
    const { accessory, doorbird } = await simulate(t, { timers: { 30000: 1000 } });
    const motion = await accessory.watch(Service.Motion, Characteristic.MotionDetected);
    const rings = await accessory.watch(Service.Doorbell, Characteristic.SwitchEvent);

    await until(() => doorbird.monitoring, 5000, "the events connection");
    await doorbird.event("doorbell");
    await until(() => motion.length === 2, 5000, "motion to start and end");
    assert.deepEqual(rings.map(({ value }) => value), [ 0 ]);
    assert.deepEqual(motion.map(({ value }) => Boolean(value)), [ true, false ]);

    await doorbird.event("motionsensor");
    await until(() => motion.length === 4, 5000, "motion to start and end again");
    assert.equal(rings.length, 1);
  });

  test("Switching the light on reaches the Doorbird, and HomeKit shows it off once it has gone out", { timeout: 60000 }, async (t) => {
    const { accessory, doorbird } = await simulate(t, { timers: { 180000: 1500 } });

    await accessory.set(Service.Light, Characteristic.On, true);
    assert.equal(doorbird.count("light-on.cgi"), 1);
    assert.ok(await accessory.get(Service.Light, Characteristic.On));
    await until(async () => !(await accessory.get(Service.Light, Characteristic.On)), 5000, "the light to go out");
  });

  test("Unlocking triggers the right relay, which locks again by itself", { timeout: 60000 }, async (t) => {
    const { accessory, doorbird } = await simulate(t, { doorbird: { relays: [ "1", "ghkgqg@1" ] } });

    await accessory.set(Service.Lock, Characteristic.LockTargetState, 0, 1);
    assert.deepEqual(doorbird.requests.filter(({ path }) => path === "open-door.cgi").map(({ query }) => query.r), [ "ghkgqg@1" ]);
    assert.equal(await accessory.get(Service.Lock, Characteristic.LockCurrentState, 1), 0);
    assert.equal(await accessory.get(Service.Lock, Characteristic.LockCurrentState, 0), 1);
    await until(async () => (await accessory.get(Service.Lock, Characteristic.LockCurrentState, 1)) === 1, 8000, "the relay to lock again");
  });

  test("Live view with sound, talking back, and snapshots before and during it", { timeout: 60000 }, async (t) => {
    const { accessory, doorbird, homebridge } = await simulate(t);

    // Without the buffer, the image comes from the Doorbird.
    assert.deepEqual((await accessory.snapshot()).body, DOORBIRD_JPEG);

    const view = await LiveView.start(accessory);

    await view.waitForVideo();
    await until(() => view.audible() > 50, 10000, "sound from the live view");

    // Now there is a buffer with a fresh keyframe, and the Doorbird is left alone.
    const { body, status } = await accessory.snapshot();

    assert.equal(status, 200);
    assert.ok(body.length > 5000, "a decoded image, not " + body.length + " bytes");
    assert.equal(doorbird.count("image.cgi"), 1);

    await view.talk(2);

    const [ transmit ] = doorbird.requests.filter(({ path }) => path === "audio-transmit.cgi");
    const received = Buffer.concat(transmit.body).length;

    assert.ok((received > 10000) && (received < 20000), "two seconds of mu-law at 8 kHz, not " + received + " bytes");
    await until(() => transmit.closed, 8000, "the plugin to release the speech channel");

    await view.stop();
    await until(() => !homebridge.ffmpegs("srtp_out_params").length, 5000, "FFmpeg to end");
    assert.ok(!homebridge.log.includes(doorbird.password), "the password must not be logged");
  });

  test("After a restart of the Doorbird, a ring still arrives and the live view works", { timeout: 60000 }, async (t) => {
    const { accessory, doorbird } = await simulate(t);
    const rings = await accessory.watch(Service.Doorbell, Characteristic.SwitchEvent);

    await until(() => doorbird.monitoring, 5000, "the events connection");
    await doorbird.stop();
    await sleep(1000);
    await doorbird.start();
    await until(() => doorbird.monitoring, 20000, "the events connection to come back");
    await doorbird.event("doorbell");
    await until(() => rings.length === 1, 3000, "the ring");
    await (await LiveView.start(accessory)).waitForVideo();
  });
});
