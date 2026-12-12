/* Tests for the livestream buffer's video stall watchdog, without FFmpeg: the process double from homebridge-plugin-utils stands in for it. */
"use strict";

import assert from "node:assert/strict";
import { test } from "node:test";
import { format } from "node:util";
import { DoorbirdLivestream } from "../dist/doorbird-livestream.js";
import { isVideoKeyframe } from "../dist/doorbird-util.js";
import { isKeyframe } from "homebridge-plugin-utils";
import { TestLivestreamProcessFactory, makeBox, makeContainer, makeTrunBox, waitUntil } from "homebridge-plugin-utils/testing";

const initSegment = Buffer.concat([ makeBox("ftyp", Buffer.from("isom")), makeContainer("moov", [ makeBox("mvhd", Buffer.alloc(8)) ]) ]);
// A track fragment: tfhd (version and flags, track ID) and a trun whose first sample is a sync sample or not.
const traf = (trackId, sampleFlagsValue) => makeContainer("traf", [
  makeBox("tfhd", Buffer.from([ 0, 0, 0, 0, 0, 0, 0, trackId ])),
  makeTrunBox({ sampleFlagsValue, useFirstSampleFlags: true })
]);
const SYNC = 0;
const NON_SYNC = 0x00010000;
const fragment = (...trafs) => Buffer.concat([ makeContainer("moof", trafs), makeBox("mdat", Buffer.alloc(16)) ]);
// The buffer writes video as track 1 and audio as track 2. FFmpeg flags every audio sample as a sync sample.
const keyframeFragment = fragment(traf(1, SYNC), traf(2, SYNC));
const nonKeyframeFragment = fragment(traf(1, NON_SYNC), traf(2, SYNC));
// What the buffer produces while the Doorbird sends no video: the first and only track fragment is audio, with sync samples.
const audioOnlyFragment = fragment(traf(2, SYNC));

function capturingLog() {
  const lines = { debug: [], error: [], info: [], warn: [] };
  const log = (message, ...parameters) => lines.info.push(format(message, ...parameters));

  for(const level of Object.keys(lines)) {
    log[level] = (message, ...parameters) => lines[level].push(format(message, ...parameters));
  }

  return { lines, log };
}

test("A buffer whose video stops is restarted, and the live view is told", async () => {
  const factory = new TestLivestreamProcessFactory();
  const { lines, log } = capturingLog();
  const relay = { start: async () => {}, stop: () => {}, url: "tcp://127.0.0.1:1" };
  const livestream = new DoorbirdLivestream({ audioRelay: relay, debug: () => {}, ffmpegOptions: {}, log, name: "Test", processFactory: factory,
    rtspUrl: "rtsp://doorbird/stream", videoStallTimeout: 300 });

  let restarts = 0;
  let discontinuities = 0;

  livestream.on("restarting", () => restarts++);
  livestream.on("discontinuity", () => discontinuities++);

  livestream.acquire("test");
  await waitUntil(() => factory.createCalls.length === 1, { description: "FFmpeg launched", timeoutMs: 2000 });

  // The RTSP input must not block forever on a dead socket.
  const args = factory.createCalls[0].init.args;

  assert.equal(args[args.indexOf("-timeout") + 1], "10000000");
  assert.ok(args.indexOf("-timeout") < args.indexOf("-i"), "the socket timeout is an input option");
  assert.equal(args[args.indexOf("-use_wallclock_as_timestamps") + 1], "1");
  assert.ok(args.indexOf("-use_wallclock_as_timestamps") < args.indexOf("-i"), "wall-clock video timestamps are an input option of the RTSP input");
  assert.ok(Math.abs(Number(args[args.indexOf("-itsoffset") + 1]) + (Date.now() / 1000)) < 5, "the wall-clock timestamps start at launch time");
  assert.ok(args.indexOf("-itsoffset") < args.indexOf("-i"), "the offset belongs to the RTSP input");
  assert.ok(args.includes("-copyts"), "FFmpeg must not shift the timestamps again");

  const first = factory.createCalls[0].process;

  first.resolveInit(initSegment);
  first.feed(keyframeFragment);
  await waitUntil(() => livestream.isReady, { description: "buffer ready", timeoutMs: 2000 });
  assert.ok(livestream.videoAge < 300);

  // The Doorbird's video goes away: audio-only fragments keep coming, keyframes do not.
  const audioOnly = setInterval(() => {
    try {
      first.feed(audioOnlyFragment);
    } catch {
      clearInterval(audioOnly);
    }
  }, 50);

  try {
    await waitUntil(() => factory.createCalls.length === 2, { description: "FFmpeg restarted after the stall", timeoutMs: 3000 });
  } finally {
    clearInterval(audioOnly);
  }

  assert.equal(restarts, 1);
  assert.equal(lines.warn.filter((line) => /No video from the Doorbird for \d+ seconds, restarting the stream/.test(line)).length, 1);
  assert.equal(livestream.isReady, false, "the stalled timeline is gone");

  // Video returns with the new FFmpeg: the consumers get a discontinuity, the log an all-clear.
  const second = factory.createCalls[1].process;

  second.resolveInit(initSegment);
  second.feed(keyframeFragment);
  await waitUntil(() => livestream.isReady, { description: "buffer ready again", timeoutMs: 2000 });

  assert.equal(discontinuities, 1);
  assert.ok(lines.info.some((line) => line.includes("Video from the Doorbird is back")));

  livestream.stop();
});

test("Only a sync sample on the video track counts as a keyframe, not the audio-only fragments after the video ended", () => {
  assert.equal(isVideoKeyframe(keyframeFragment), true);
  assert.equal(isVideoKeyframe(nonKeyframeFragment), false);
  assert.equal(isVideoKeyframe(fragment(traf(2, SYNC), traf(1, SYNC))), true, "track order does not matter");
  assert.equal(isVideoKeyframe(audioOnlyFragment), false);
  assert.equal(isVideoKeyframe(Buffer.from("garbage")), false);

  // The trap: homebridge-plugin-utils reads only the first track fragment.
  assert.equal(isKeyframe(audioOnlyFragment), true);
});
