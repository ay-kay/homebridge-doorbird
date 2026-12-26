/* Copyright(C) 2017-2020, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * doorbird-ffmpeg.ts: FFmpeg capability validation and process control.
 *
 * This module is heavily inspired by the homebridge and homebridge-camera-ffmpeg source code and
 * borrows heavily from both. Thank you for your contributions to the HomeKit world.
 */
import { ChildProcess, spawn } from "child_process";
import { Socket, createSocket } from "dgram";
import { isIPv6 } from "net";
import { Writable } from "stream";
import execa from "execa";
import { Logging, StreamRequestCallback } from "homebridge";
import { DoorbirdStreamingDelegate } from "./doorbird-stream.js";
import { FFMPEG_STDERR_TAIL } from "./settings.js";
import { redactUrl } from "./doorbird-util.js";

export class FfmpegProcess {
  private readonly debug: (message: string, ...parameters: any[]) => void;
  private readonly log: Logging;
  private readonly process: ChildProcess;
  private killing = false;
  private readonly socket: Socket;
  private stderrTail: string[] = [];
  private timeout?: NodeJS.Timeout;
  private delegate: DoorbirdStreamingDelegate;

  constructor(delegate: DoorbirdStreamingDelegate, sessionId: string, command: string, address: string, returnPort: number, callback?: StreamRequestCallback) {
    this.debug = delegate.platform.debug.bind(delegate.platform);
    this.delegate = delegate;
    this.log = delegate.platform.log;

    let started = false;
    let output = "";

    // Tell HomeKit how the start went. It gets one answer per session, also when we retry.
    const answer = (error?: Error): boolean => {
      const pending = callback;

      callback = undefined;
      pending?.(error);

      return pending !== undefined;
    };

    // End the session because of an error. If HomeKit believes that the stream is running, tell it to stop.
    const abandon = (error: Error): void => {
      delegate.stopStream(sessionId);

      if(!answer(error)) {
        delegate.controller.forceStopStreamingSession(sessionId);
      }
    };

    // Never log the Doorbird credentials embedded in the stream URLs.
    this.debug("%s: ffmpeg command: %s %s", delegate.name, delegate.videoProcessor, redactUrl(command));

    const socket = createSocket(isIPv6(address) ? "udp6" : "udp4");

    this.socket = socket;

    // Handle network errors.
    socket.on("error", (error: Error) => {
      this.log.error("%s: Socket error: %s", delegate.name, error.message);
      abandon(error);
    });

    // Kill zombie video streams.
    socket.on("message", () => {
      if(this.timeout) {
        clearTimeout(this.timeout);
      }

      this.timeout = setTimeout(() => {
        delegate.platform.log.info("%s: Device appears to be inactive for over 5 seconds. Stopping stream.", delegate.name);
        delegate.controller.forceStopStreamingSession(sessionId);
        delegate.stopStream(sessionId);
      }, 5000);
    });

    socket.bind(returnPort);

    // Execute the command line.
    this.process = spawn(delegate.videoProcessor, command.split(/\s+/), { env: process.env });

    if(this.process.stdin) {
      this.process.stdin.on("error", (error: Error) => {
        if(!error.message.includes("EPIPE")) {
          this.log.error("%s: FFmpeg error: %s", delegate.name, redactUrl(error.message));
        }
      });
    }

    if(this.process.stderr) {
      this.process.stderr.on("data", (data) => {
        // HomeKit waits only a few seconds for an answer, so we give it as soon as FFmpeg runs.
        answer();

        // FFmpeg prints its version long before it has connected to anything. The stream has started once it reports its output.
        if(!started) {
          output += (data as Buffer).toString();

          if(/^(Output #0|frame=)/m.test(output)) {
            started = true;
            output = "";
            this.debug("%s: The stream has started.", delegate.name);
          }
        }

        // Keep the last few lines so we can explain an unexpected exit even without debug logging.
        redactUrl((data as Buffer).toString()).split(/\n/).forEach((line: string) => {
          if(line.trim().length) {
            this.stderrTail = this.stderrTail.concat(line.trim()).slice(-FFMPEG_STDERR_TAIL);
          }

          // Debugging and additional logging, if requested.
          if(delegate.platform.debugMode) {
            this.log(line);
          }
        });
      });
    }

    // Error handling.
    this.process.on("error", (error: Error) => {
      this.log.error("%s: Unable to start stream: %s.", delegate.name, redactUrl(error.message));
      abandon(new Error("ffmpeg process creation failed!"));
    });

    // Handle the end of our process - graceful and otherwise.
    this.process.on("exit", (code: number, signal: NodeJS.Signals) => {
      const message = "ffmpeg exited with code: " + code + " and signal: " + signal;

      if(this.killing) {
        this.debug("%s: " + message + " (Expected)", delegate.name);
        return;
      }

      this.log.error("%s: " + message + " (Error)", delegate.name);
      this.stderrTail.forEach((line: string) => this.log.error("%s: ffmpeg: %s", delegate.name, line));

      // Release the watchdog so that a retry can bind the same return port, and is not stopped by the old timer.
      clearTimeout(this.timeout);
      this.closeSocket();

      // The Doorbird refuses new streams while it is busy with its own events (ring, motion). Give it another chance before we fail.
      if(!started && delegate.retryStream(sessionId, callback)) {
        return;
      }

      abandon(new Error(delegate.name + ": " + message));
    });
  }

  // FFmpeg's standard input, for sessions fed from the livestream buffer.
  public get stdin(): Writable | null {
    return this.process.stdin;
  }

  // Close the watchdog socket.
  private closeSocket(): void {
    try {
      this.socket.close();
    } catch {
      // Already closed.
    }
  }

  // Cleanup.
  public stop(): void {
    this.killing = true;
    if(this.timeout) {
      clearTimeout(this.timeout);
    }
    this.closeSocket();
    this.process.kill("SIGKILL");
  }

  // Validate whether or not we have a specific codec available to us in FFmpeg.
  static async codecEnabled(videoProcessor: string, codec: string): Promise<boolean> {
    const output = await execa(videoProcessor, ["-codecs"]);
    return output.stdout.includes(codec);
  }
}
