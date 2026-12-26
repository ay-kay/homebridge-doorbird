/* HomeKit Secure Video against the simulated Doorbird: buffer, recording FFmpeg and delegate are real, only the encrypted data stream is left out. */
"use strict";

import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import { childProcesses, ffmpegPath, simulatorUnavailable, stopVideo } from "./sim/doorbird.js";
import { newDoorbird } from "./sim/scenario.js";
import { spawnSync } from "node:child_process";
import { startRecorder } from "./sim/recording.js";

describe("HomeKit Secure Video", { concurrency: 1, skip: await simulatorUnavailable() }, () => {
  after(stopVideo);

  test("A recording holds video and sound from before the event", { timeout: 90000 }, async (t) => {
    const doorbird = newDoorbird(t);

    await doorbird.start();

    const { delegate } = await startRecorder(t, doorbird);
    const abort = new AbortController();
    const packets = [];
    const start = Date.now();

    for await (const packet of delegate.handleRecordingStreamRequest(1, abort.signal)) {
      packets.push(packet);

      if(packets.length === 3) {
        abort.abort();
        break;
      }
    }

    delegate.closeRecordingStream(1, 0);
    assert.ok((Date.now() - start) < 12000, "init segment and two fragments of four seconds took " + (Date.now() - start) + " ms");

    // Let FFmpeg judge what the home hub would get.
    const { stderr, status } = spawnSync(ffmpegPath, [ "-hide_banner", "-i", "pipe:0", "-f", "null", "-" ], { input: Buffer.concat(packets.map(({ data }) => data)) });
    const report = stderr.toString();

    assert.equal(status, 0, report);
    assert.match(report, /Video: h264 .*1280x720/);
    assert.match(report, /Audio: aac .*16000 Hz, mono/);

    const [ , seconds ] = /time=00:00:(\d+\.\d+)[^\n]*$/m.exec(report.split("\r").at(-1)) ?? [];

    assert.ok((seconds > 7) && (seconds < 9), "two fragments of four seconds, not " + seconds + " s");
  });

  test("When the recording FFmpeg dies, HomeKit is told that the recording is over",
    { timeout: 90000 }, async (t) => {
      const doorbird = newDoorbird(t);

      await doorbird.start();

      const { delegate } = await startRecorder(t, doorbird);
      let last;

      for await (const packet of delegate.handleRecordingStreamRequest(1, new AbortController().signal)) {
        if(!last) {
          // The out-of-memory killer, for example.
          childProcesses(process.pid, "HKSV Event").forEach((pid) => process.kill(pid, "SIGKILL"));
        }

        last = packet;
      }

      assert.equal(last.isLast, true, "without isLast, the home hub waits for 12 seconds and rejects new recordings");
    });
});
