/* Copyright(C) 2026, Andreas Kurtz. All rights reserved.
 *
 * doorbird-audio-relay.ts: The one and only connection to the Doorbird's audio stream, served to FFmpeg over a local TCP socket.
 *
 * The Doorbird allows a single consumer of audio-receive.cgi: a new connection kicks the previous one out. It also closes the connection after
 * 9,999,999 bytes (every 20 minutes and 50 seconds) and bursts about three seconds of buffered audio on connect. The relay owns that connection,
 * reconnects immediately when it ends, and hands FFmpeg a steady byte stream at exactly the sample rate on a local TCP port, so FFmpeg never sees the
 * reconnects and the audio timeline stays aligned with wall-clock time (and thus with the video).
 *
 * The connection can also die silently: when the Doorbird drops off the network or reboots, the socket stays open without ever delivering another
 * byte. A stall timeout catches that and reconnects, otherwise FFmpeg would be fed silence forever.
 *
 * There can be several FFmpegs: the livestream buffer, and live views that stream the video directly while the buffer is not ready.
 */
import { AUDIO_RELAY_GAP_TOLERANCE, AUDIO_RELAY_MAX_QUEUE, AUDIO_RELAY_MIN_CONNECTION, AUDIO_RELAY_PRIME, AUDIO_RELAY_RECONNECT_MAX,
  AUDIO_RELAY_STALL_TIMEOUT, AUDIO_RELAY_TICK } from "./settings.js";
import { ClientRequest, IncomingMessage } from "http";
import { Server, Socket, createServer } from "net";
import { Logging } from "homebridge";
import { redactUrl } from "./doorbird-util.js";

// G.711 µ-law at 8 kHz: one byte per sample.
const BYTES_PER_SECOND = 8000;
const SILENCE = 0xFF;

export interface AudioRelayOptions {
  debug: (message: string, ...parameters: unknown[]) => void;
  log: Logging;
  name: string;
  openReceive: () => ClientRequest;
  stallTimeout?: number;
}

// Audio that waits to be sent.
interface AudioQueue {
  blocks: Buffer[];
  bytes: number;
}

// An FFmpeg that reads from us, with its own position on the clock.
interface RelayClient {
  emptySince: number;
  epoch: number;
  queue: AudioQueue;
  sent: number;
  socket: Socket;
}

export class DoorbirdAudioRelay {
  private readonly clients = new Set<RelayClient>();
  private connected = 0;
  private readonly debug: (message: string, ...parameters: unknown[]) => void;
  private failures = 0;
  private readonly log: Logging;
  private readonly name: string;
  private readonly openReceive: () => ClientRequest;
  private recent: AudioQueue = { blocks: [], bytes: 0 };
  private reconnectTimer: NodeJS.Timeout | null = null;
  private request: ClientRequest | null = null;
  private response: IncomingMessage | null = null;
  private stalled = false;
  private readonly stallTimeout: number;
  private server: Server | null = null;
  private stopped = true;
  private timer: NodeJS.Timeout | null = null;

  // Statistics for the debug log.
  private statistics = { dropped: 0, padded: 0, received: 0, reconnects: 0 };

  constructor(options: AudioRelayOptions) {
    this.debug = options.debug;
    this.log = options.log;
    this.name = options.name;
    this.openReceive = options.openReceive;
    this.stallTimeout = options.stallTimeout ?? AUDIO_RELAY_STALL_TIMEOUT;
  }

  // Start serving: listen on a local port and connect to the Doorbird.
  public async start(): Promise<void> {
    if(!this.stopped) {
      return;
    }

    this.stopped = false;
    this.statistics = { dropped: 0, padded: 0, received: 0, reconnects: 0 };

    await new Promise<void>((resolve, reject) => {
      const server = createServer((socket) => this.acceptClient(socket));

      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        server.on("error", (error: Error) => this.log.error("%s: Audio relay socket error: %s", this.name, error.message));
        this.server = server;
        resolve();
      });
    });

    this.connect();
  }

  // Stop serving and release the Doorbird's audio channel.
  public stop(): void {
    if(this.stopped) {
      return;
    }

    this.stopped = true;
    this.clearReconnect();
    this.stopTicking();
    this.closeReceive();
    this.clients.forEach((client) => client.socket.destroy());
    this.clients.clear();
    this.server?.close();
    this.server = null;
    this.recent = { blocks: [], bytes: 0 };

    this.debug("%s: Audio relay stopped (received %s KiB, padded %s ms, dropped %s ms, reconnects %s).", this.name,
      Math.round(this.statistics.received / 1024), Math.round(this.statistics.padded / 8), Math.round(this.statistics.dropped / 8), this.statistics.reconnects);
  }

  // The URL FFmpeg reads the audio from.
  public get url(): string {
    const address = this.server?.address();

    return "tcp://127.0.0.1:" + ((address && (typeof address !== "string")) ? address.port.toString() : "0");
  }

  public get isRunning(): boolean {
    return !this.stopped;
  }

  // Open the connection to the Doorbird.
  private connect(): void {
    if(this.stopped || this.request) {
      return;
    }

    const request = this.openReceive();

    this.connected = 0;
    this.request = request;

    // The Doorbird sends a block of audio every 128 ms. A connection that stays quiet, before or after the response headers, is dead.
    const onStall = (): void => {
      if(this.request !== request) {
        return;
      }

      if(!this.stalled) {
        this.stalled = true;
        this.log.warn("%s: No audio from the Doorbird for %s seconds, reconnecting the audio stream.", this.name, this.stallTimeout / 1000);
      }

      this.scheduleReconnect(true);
    };

    request.setTimeout(this.stallTimeout, onStall);

    request.on("response", (response: IncomingMessage) => {
      if(this.request !== request) {
        response.destroy();
        return;
      }

      if(response.statusCode !== 200) {
        this.log.error("%s: The Doorbird refused the audio stream (HTTP %s).", this.name, response.statusCode);
        response.destroy();
        this.scheduleReconnect(true);
        return;
      }

      this.response = response;
      this.connected = Date.now();

      response.on("data", (chunk: Buffer) => {
        if(this.stalled) {
          this.stalled = false;
          this.log.info("%s: Audio from the Doorbird is back.", this.name);
        }

        this.enqueue(chunk);
      });

      // The Doorbird ends the stream every 9,999,999 bytes by closing the connection short of its announced length, which Node reports as an
      // aborted response. Reconnect right away: the Doorbird's connect burst covers the gap.
      response.on("end", () => this.scheduleReconnect(false));
      response.on("close", () => this.scheduleReconnect(false));
      response.on("error", (error: Error) => {
        if(error.message === "aborted") {
          this.scheduleReconnect(false);
          return;
        }

        this.debug("%s: Audio stream error: %s", this.name, redactUrl(error.message));
        this.scheduleReconnect(true);
      });
    });

    request.on("error", (error: Error) => {
      if(this.request !== request) {
        return;
      }

      this.debug("%s: Unable to connect to the Doorbird audio stream: %s", this.name, redactUrl(error.message));
      this.scheduleReconnect(true);
    });

    request.end();
  }

  private closeReceive(): void {
    this.response?.removeAllListeners("end");
    this.response?.removeAllListeners("close");
    this.response?.removeAllListeners("error");
    this.response?.destroy();
    this.response = null;
    this.request?.removeAllListeners("timeout");
    this.request?.removeAllListeners("error");

    // Destroying a request that has no response yet emits an error, which must not go unhandled.
    this.request?.on("error", () => { /* We are done with this request. */ });
    this.request?.destroy();
    this.request = null;
  }

  private scheduleReconnect(failed: boolean): void {
    this.closeReceive();

    if(this.stopped || this.reconnectTimer) {
      return;
    }

    this.statistics.reconnects++;

    // This connection worked, so whatever failed before it is history.
    if(this.connected && ((Date.now() - this.connected) >= AUDIO_RELAY_MIN_CONNECTION)) {
      this.failures = 0;
    }

    // A clean end gets an immediate reconnect, unless it happens again right away. That and failures back off up to a limit.
    const attempt = failed ? this.failures : this.failures - 1;
    const delay = (attempt < 0) ? 0 : Math.min(1000 * Math.pow(2, attempt), AUDIO_RELAY_RECONNECT_MAX);

    if(++this.failures === 3) {
      this.log.warn("%s: The Doorbird audio stream keeps failing, retrying every %s seconds.", this.name, AUDIO_RELAY_RECONNECT_MAX / 1000);
    }

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private clearReconnect(): void {
    if(this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  // Queue audio from the Doorbird for every client. The queues are capped: after a reconnect the Doorbird replays a few seconds we have already padded
  // with silence. The most recent audio is also kept for the next client.
  private enqueue(chunk: Buffer): void {
    this.statistics.received += chunk.length;

    for(const { queue } of this.clients) {
      queue.blocks.push(chunk);
      queue.bytes += chunk.length;
      this.statistics.dropped += DoorbirdAudioRelay.trim(queue, AUDIO_RELAY_MAX_QUEUE);
    }

    this.recent.blocks.push(chunk);
    this.recent.bytes += chunk.length;
    DoorbirdAudioRelay.trim(this.recent, AUDIO_RELAY_PRIME);
  }

  // Drop the oldest audio until at most duration milliseconds are queued. Returns the number of bytes dropped.
  private static trim(queue: AudioQueue, duration: number): number {
    const dropped = Math.max(queue.bytes - ((duration / 1000) * BYTES_PER_SECOND), 0);

    DoorbirdAudioRelay.take(queue, dropped);

    return dropped;
  }

  // Take up to size bytes from the front of a queue.
  private static take(queue: AudioQueue, size: number): Buffer[] {
    const parts: Buffer[] = [];

    while((size > 0) && queue.blocks.length) {
      const head = queue.blocks[0];
      const part = head.subarray(0, size);

      if(part.length === head.length) {
        queue.blocks.shift();
      } else {
        queue.blocks[0] = head.subarray(size);
      }

      parts.push(part);
      queue.bytes -= part.length;
      size -= part.length;
    }

    return parts;
  }

  // A new FFmpeg client. It starts close to live, with the little audio we keep, and playback begins once that has been primed: from then on, the byte
  // count follows the wall clock.
  private acceptClient(socket: Socket): void {
    const client: RelayClient = { emptySince: 0, epoch: Date.now() + AUDIO_RELAY_PRIME, queue: { blocks: [ ...this.recent.blocks ], bytes: this.recent.bytes },
      sent: 0, socket };

    this.clients.add(client);

    socket.on("error", () => { /* The client went away, the close handler cleans up. */ });
    socket.on("close", () => {
      this.clients.delete(client);

      if(!this.clients.size) {
        this.stopTicking();
      }
    });

    this.startTicking();
  }

  private startTicking(): void {
    if(!this.timer) {
      this.timer = setInterval(() => this.clients.forEach((client) => this.tick(client)), AUDIO_RELAY_TICK);
    }
  }

  private stopTicking(): void {
    if(this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  // Send the bytes that are due by the wall clock: real audio when we have it, silence when the Doorbird has left us dry for too long.
  private tick(client: RelayClient): void {
    const now = Date.now();
    const due = Math.floor(((now - client.epoch) / 1000) * BYTES_PER_SECOND) - client.sent;

    if(due <= 0) {
      return;
    }

    const available = client.queue.bytes;
    const parts = DoorbirdAudioRelay.take(client.queue, due);

    if(client.queue.bytes) {
      client.emptySince = 0;
    } else if(due > available) {
      // Nothing left. Give the Doorbird a moment before we fill the gap with silence, its blocks arrive every 128 ms.
      if(!client.emptySince) {
        client.emptySince = now;
      }

      if((now - client.emptySince) >= AUDIO_RELAY_GAP_TOLERANCE) {
        parts.push(Buffer.alloc(due - available, SILENCE));
        this.statistics.padded += due - available;
      }
    }

    if(!parts.length) {
      return;
    }

    const data = parts.length === 1 ? parts[0] : Buffer.concat(parts);

    client.sent += data.length;
    client.socket.write(data);
  }
}
