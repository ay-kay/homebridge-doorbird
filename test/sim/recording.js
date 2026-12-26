/* The livestream buffer and the recording delegate on a simulated Doorbird, set up the way DoorbirdStation does it. HomeKit's part is played by the test. */
import { FfmpegCodecs, FfmpegOptions } from "homebridge-plugin-utils";
import { DoorbirdApi } from "../../dist/doorbird-api.js";
import { DoorbirdAudioRelay } from "../../dist/doorbird-audio-relay.js";
import { DoorbirdLivestream } from "../../dist/doorbird-livestream.js";
import { DoorbirdRecordingDelegate } from "../../dist/doorbird-recording.js";
import { ffmpegPath, until } from "./doorbird.js";
import { format } from "node:util";
import hap from "@homebridge/hap-nodejs";

export async function startRecorder(t, doorbird) {
  const lines = [];
  const write = (message, ...parameters) => lines.push(format(message, ...parameters));
  const log = Object.assign(write, { debug: write, error: write, info: write, warn: write });
  const debug = write;
  const name = "Test";
  const api = new DoorbirdApi({ config: {}, debug, log }, name, doorbird.address, doorbird.username, doorbird.password);
  const codecSupport = await FfmpegCodecs.probe({ ffmpegExec: ffmpegPath, log });
  const ffmpegOptions = new FfmpegOptions({ codecSupport, debug: false, hardwareDecoding: false, hardwareTranscoding: false, log, name: () => name });
  const audioRelay = new DoorbirdAudioRelay({ debug, log, name, openReceive: () => api.audioReceiveRequest() });
  const livestream = new DoorbirdLivestream({ audioRelay, debug, ffmpegOptions, log, name, rtspUrl: api.rtspUrl() });
  const delegate = new DoorbirdRecordingDelegate({ accessory: { getService: () => null }, audioSupport: true, debug, ffmpegOptions, fps: 15, hap, livestream,
    log, name, verbose: false });

  delegate.controller = { recordingManagement: { recordingManagementService: { getCharacteristic: () => ({ value: 1 }) } } };
  delegate.updateRecordingConfiguration({
    audioCodec: { audioChannels: 1, bitrate: 32, bitrateMode: hap.AudioBitrate.VARIABLE, samplerate: hap.AudioRecordingSamplerate.KHZ_16,
      type: hap.AudioRecordingCodecType.AAC_LC },
    eventTriggerTypes: [ hap.EventTriggerOption.MOTION ],
    mediaContainerConfiguration: { fragmentLength: 4000, type: hap.MediaContainerType.FRAGMENTED_MP4 },
    prebufferLength: 4000,
    videoCodec: { parameters: { bitRate: 2000, iFrameInterval: 4000, level: hap.H264Level.LEVEL4_0, profile: hap.H264Profile.MAIN }, resolution: [ 1280, 720, 15 ],
      type: hap.VideoCodecType.H264 }
  });
  delegate.updateRecordingActive(true);

  t.after(() => {
    delegate.updateRecordingActive(false);
    livestream.stop();
  });

  await until(() => livestream.isReady && (livestream.time >= livestream.configuredDuration), 30000, "the buffer to fill")
    .catch((error) => { throw new Error(error.message + "\n" + lines.join("\n")); });

  return { delegate, lines, livestream };
}
