/* Regression tests: bugs that were fixed, each reproduced end to end against the simulated Doorbird (see test/sim).
 *
 * Run one with: npm run build && node --test --test-name-pattern="Doorbird offline" test/sim-regressions.test.js
 */
"use strict";

import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import { Characteristic, LiveView, Service } from "./sim/homebridge.js";
import { existsSync, rmSync } from "node:fs";
import { newDoorbird, simulate, startHomebridge } from "./sim/scenario.js";
import { simulatorUnavailable, sleep, stopVideo, until } from "./sim/doorbird.js";
import { join } from "node:path";
import { networkInterfaces, tmpdir } from "node:os";

const limit = { timeout: 90000 };

describe("Regressions", { concurrency: 4, skip: await simulatorUnavailable() }, () => {
  after(stopVideo);

  // Setup.

  test("A Doorbird offline when Homebridge starts appears once it is back", limit, async (t) => {
    const doorbird = newDoorbird(t);
    const homebridge = await startHomebridge(t, { doorbirds: [ doorbird.config() ] });

    await homebridge.waitForLog("Connection refused");
    await doorbird.start();
    await homebridge.accessory(doorbird, 20000);
  });

  test("Homebridge shuts down promptly while a login fails", limit, async (t) => {
    const doorbird = newDoorbird(t);
    let answer;

    await doorbird.start();
    doorbird.override("info.cgi", (request, response) => { answer = () => response.writeHead(500).end(); });

    const homebridge = await startHomebridge(t, { doorbirds: [ doorbird.config() ] });

    await until(() => answer, 5000, "the login");

    const start = Date.now();
    const stopped = homebridge.stop();

    await sleep(300);
    answer();
    await stopped;
    assert.ok(Date.now() - start < 3000, "Homebridge took " + (Date.now() - start).toString() + " ms to stop");
  });

  test("An incomplete entry does not stop the Doorbirds after it", limit, async (t) => {
    const doorbird = newDoorbird(t);

    await doorbird.start();

    const homebridge = await startHomebridge(t, { doorbirds: [ { name: "Incomplete" }, doorbird.config() ] });

    await homebridge.accessory(doorbird, 5000);
  });

  test("Hiding every relay keeps the doorbell and the camera", limit, async (t) => {
    const doorbird = newDoorbird(t);

    await doorbird.start();

    const homebridge = await startHomebridge(t, { doorbirds: [ doorbird.config({ options: [ "Relay.Hide.1" ] }) ] });
    const accessory = await homebridge.accessory(doorbird, 5000);

    assert.equal(accessory.find(Service.Lock, Characteristic.LockTargetState), undefined);
  });

  test("Special characters in the password work everywhere", limit, async (t) => {
    const doorbird = newDoorbird(t, { password: "p#a/s?s%w:o@rd" });

    await doorbird.start();

    const homebridge = await startHomebridge(t, { doorbirds: [ doorbird.config() ] });
    const accessory = await homebridge.accessory(doorbird, 5000);

    assert.equal((await accessory.snapshot()).status, 200);
    await (await LiveView.start(accessory)).waitForVideo();
  });

  test("A Doorbird removed from the configuration disappears from HomeKit", limit, async (t) => {
    const [ stays, removed ] = [ newDoorbird(t), newDoorbird(t) ];

    await stays.start();
    await removed.start();

    const before = await startHomebridge(t, { doorbirds: [ stays.config(), removed.config() ] });

    await before.accessory(stays);
    await before.accessory(removed);
    await before.stop({ keepStorage: true });

    const homebridge = await startHomebridge(t, { doorbirds: [ stays.config() ], storage: before.storage });

    await homebridge.accessory(stays);
    await until(async () => !(await homebridge.serialNumbers()).includes(removed.mac), 5000, "the removed Doorbird to disappear");
    assert.ok((await homebridge.serialNumbers()).includes(stays.mac));
  });

  test("Options for the night that cannot work say so in the log", limit, async (t) => {
    const { accessory, doorbird, homebridge } = await simulate(t, { config: { nightVisionDoorbellNight: true }, environment: { TZ: "UTC" } });
    const rings = await accessory.watch(Service.Doorbell, Characteristic.SwitchEvent);

    await until(() => doorbird.monitoring, 5000, "the events connection");
    await doorbird.event("doorbell");
    await until(() => rings.length, 5000, "the ring");
    assert.match(homebridge.log, /time ?zone/i);
  });

  // Light and relay.

  test("Switching the light off while it is off does not switch it on", limit, async (t) => {
    const { accessory, doorbird } = await simulate(t);

    await accessory.set(Service.Light, Characteristic.On, false);
    await sleep(500);
    assert.equal(doorbird.count("light-on.cgi"), 0);
  });

  test("HomeKit is told that the relay is unlocked", limit, async (t) => {
    const { accessory } = await simulate(t);
    const states = await accessory.watch(Service.Lock, Characteristic.LockCurrentState);

    await accessory.set(Service.Lock, Characteristic.LockTargetState, 0);
    assert.equal(await accessory.get(Service.Lock, Characteristic.LockTargetState), 0);
    await until(() => states.length, 2000, "the notification that the relay is unlocked");
    assert.equal(states[0].value, 0);
  });

  test("With two viewers, the light stays on when one of them leaves", limit, async (t) => {
    const { accessory, doorbird } = await simulate(t, { config: { nightVisionVideo: true }, timers: { 180000: 4000 } });
    const first = await LiveView.start(accessory);

    await first.waitForVideo();

    const second = await LiveView.start(accessory, { index: 1 });

    await second.waitForVideo();
    await first.stop();

    const before = doorbird.count("light-on.cgi");

    await until(() => doorbird.count("light-on.cgi") > before, 6000, "the light to be switched on again");
  });

  // Events.

  test("The events connection recovers from a Doorbird that accepts it and stays silent", limit, async (t) => {
    const doorbird = newDoorbird(t);

    await doorbird.start();
    doorbird.override("monitor.cgi", () => { /* No answer. */ }, 1);

    // The heartbeat timeout, shortened from 25 seconds.
    await startHomebridge(t, { doorbirds: [ doorbird.config() ], timers: { 25000: 2000 } });
    await until(() => doorbird.count("monitor.cgi"), 5000, "the first connection");
    await until(() => doorbird.monitoring, 15000, "a second connection");
  });

  test("An event split across two packets counts once if high, and not at all if low", limit, async (t) => {
    const { accessory, doorbird } = await simulate(t);
    const rings = await accessory.watch(Service.Doorbell, Characteristic.SwitchEvent);
    const counts = {};

    await until(() => doorbird.monitoring, 5000, "the events connection");

    for(const value of [ "L", "H" ]) {
      const before = rings.length;

      doorbird.writeMonitor("--ioboundary\r\nContent-Type: text/plain\r\n\r\ndoorbell:");
      await sleep(100);
      doorbird.writeMonitor(value + "\r\n\r\n");
      await sleep(500);
      counts[value] = rings.length - before;
    }

    assert.deepEqual(counts, { H: 1, L: 0 });
  });

  test("A ring does not wait for the light", limit, async (t) => {
    const { accessory, doorbird } = await simulate(t, { config: { nightVisionDoorbell: true } });
    const rings = await accessory.watch(Service.Doorbell, Characteristic.SwitchEvent);

    doorbird.override("light-on.cgi", (request, response) => { setTimeout(() => response.end("{}"), 2000); });
    await until(() => doorbird.monitoring, 5000, "the events connection");

    const start = Date.now();

    await doorbird.event("doorbell");
    await until(() => rings.length, 5000, "the ring");
    assert.ok((rings[0].time - start) < 1000, "the ring took " + (rings[0].time - start) + " ms");
  });

  test("The motion command also runs shortly after a ring", limit, async (t) => {
    const file = join(tmpdir(), "doorbird-motion-" + process.pid.toString());

    t.after(() => rmSync(file, { force: true }));

    const { accessory, doorbird } = await simulate(t, { config: { cmdMotion: "touch " + file } });
    const rings = await accessory.watch(Service.Doorbell, Characteristic.SwitchEvent);

    await until(() => doorbird.monitoring, 5000, "the events connection");
    await doorbird.event("doorbell");
    await until(() => rings.length, 5000, "the ring");
    await doorbird.event("motionsensor");
    await until(() => existsSync(file), 3000, "the motion command");
  });

  // Live view.

  test("The direct stream keeps its sound while the buffer is not ready", limit, async (t) => {
    const { accessory, doorbird, homebridge } = await simulate(t);

    // The Doorbird refuses video until the plugin gives up on the buffer.
    doorbird.rtspBusy = () => !homebridge.log.includes("streaming directly from the Doorbird");

    const view = await LiveView.start(accessory);

    await view.waitForVideo(20000);
    await sleep(3000);

    const start = Date.now();

    await sleep(3000);

    const packets = view.audible(start);

    assert.ok(packets > 100, "only " + packets.toString() + " audible packets in 3 s, about 150 are expected");
  });

  test("Audio that ends right after the connect does not cause a connection storm", limit, async (t) => {
    const { accessory, doorbird } = await simulate(t);

    doorbird.override("audio-receive.cgi", (request, response) => { response.writeHead(200, { "Content-Type": "audio/basic" }).end(); });
    await LiveView.start(accessory);
    await until(() => doorbird.count("audio-receive.cgi"), 5000, "the audio connection");
    await sleep(3000);
    assert.ok(doorbird.count("audio-receive.cgi") <= 10, doorbird.count("audio-receive.cgi").toString() + " connections in 3 s");
  });

  test("A direct stream that the busy Doorbird refuses is retried", limit, async (t) => {
    const { accessory, doorbird } = await simulate(t, { config: { options: [ "Video.Buffer.Disable" ] } });

    doorbird.rtspBusy = () => doorbird.rtspConnections === 1;

    const view = await LiveView.start(accessory);

    await view.waitForVideo();

    // Beyond the five seconds after which the plugin gives up on a silent device.
    await sleep(6000);
    assert.ok(view.video.at(-1).time > Date.now() - 1000, "the retried stream stopped");
  });

  test("The live view works over IPv6", { ...limit, skip: !networkInterfaces().lo?.some(({ address }) => address === "::1") && "no IPv6 on this machine" }, async (t) => {
    const { accessory } = await simulate(t);

    await (await LiveView.start(accessory, { address: "::1" })).waitForVideo();
  });

  test("The live view avoids UDP ports that another program uses", limit, async (t) => {
    const { accessory } = await simulate(t, { takenUdpPorts: 1 });

    await (await LiveView.start(accessory)).waitForVideo();
  });

  test("The live view ends when its FFmpeg is killed", limit, async (t) => {
    const { accessory, homebridge } = await simulate(t);
    const view = await LiveView.start(accessory);
    const status = async () => Buffer.from(await accessory.get(Service.Camera, Characteristic.StreamingStatus), "base64")[2];

    await view.waitForVideo();
    assert.equal(await status(), 1, "in use");

    const [ pid ] = homebridge.ffmpegs("srtp_out_params");

    process.kill(pid, "SIGKILL");
    await until(async () => (await status()) === 0, 5000, "the camera to be available again");
  });

  test("Talking notices that the Doorbird hung up", limit, async (t) => {
    const { accessory, doorbird, homebridge } = await simulate(t);

    doorbird.override("audio-transmit.cgi", (request, response) => {
      response.writeHead(200).flushHeaders();
      setTimeout(() => request.socket.destroy(), 1000);
    });

    const view = await LiveView.start(accessory);

    await view.waitForVideo();
    await view.talk(3);
    assert.match(homebridge.log, /Two-way audio error/);
  });

  // Snapshots.

  test("A snapshot that stalls halfway fails in time", limit, async (t) => {
    const { accessory, doorbird } = await simulate(t);
    let response;

    doorbird.override("image.cgi", (request, answer) => { answer.writeHead(200, { "Content-Length": "1000", "Content-Type": "image/jpeg" }).write("half"); });
    accessory.snapshot().then((result) => { response = result; }, () => { /* Homebridge was stopped. */ });
    await until(() => response, 10000, "an answer to the snapshot request");
    assert.notEqual(response.status, 200);
  });
});
