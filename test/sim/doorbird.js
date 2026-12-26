/* A simulated Doorbird: the LAN API on port 80 and the RTSP video on port 8557, with the quirks we measured on a real one (docs/hksv-design.md):
 *
 *  - audio-receive.cgi serves one consumer: a new connection kicks the previous one out. It bursts three seconds of audio on connect.
 *  - The RTSP stream is H.264 only, a keyframe every 24 frames, with SPS and PPS before each one.
 *  - monitor.cgi is a multipart stream of "event:H" and "event:L" lines.
 *
 * The plugin hardcodes both ports, so every simulated Doorbird gets its own loopback address (Linux only), and port 80 must be available to us.
 */
import http from "node:http";
import net from "node:net";
import dgram from "node:dgram";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import pathToFfmpeg from "ffmpeg-for-homebridge";

export const ffmpegPath = pathToFfmpeg || "ffmpeg";
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Poll until check() returns something truthy, and return that. Throws after timeout ms.
export async function until(check, timeout, description) {
  const end = Date.now() + timeout;

  for(;;) {
    const result = await check();

    if(result) {
      return result;
    }

    if(Date.now() > end) {
      throw new Error("Timed out after " + timeout + " ms waiting for " + description + ".");
    }

    await sleep(50);
  }
}

// The PIDs of a process's children whose command line contains text.
export function childProcesses(parent, text) {
  return readdirSync("/proc").filter((pid) => /^\d+$/.test(pid)).map(Number).filter((pid) => {
    try {
      return (readFileSync("/proc/" + pid + "/stat", "utf8").replace(/^.*\) /s, "").split(" ")[1] === parent.toString()) &&
        readFileSync("/proc/" + pid + "/cmdline", "utf8").includes(text);
    } catch {
      return false;
    }
  });
}

// Test files run in parallel processes: derive the loopback addresses from the process ID.
export const loopbackAddress = (id) => [ 127, 1 + ((process.pid >> 8) & 127), process.pid & 255, id ].join(".");

// A reason to skip the simulator tests, or false if this machine can run them.
export async function simulatorUnavailable() {
  const address = loopbackAddress(250);
  const server = net.createServer();

  return new Promise((resolve) => {
    server.once("error", (error) => resolve("cannot listen on " + address + ":80 (" + error.code + "), see test/sim/doorbird.js"));
    server.listen(80, address, () => server.close(() => resolve(false)));
  });
}

// One encoder for all simulated Doorbirds of a test file. FFmpeg does the RTP packetization, we only forward its packets.
class VideoSource {
  static #shared = null;
  clients = new Set();
  sdp = "";

  static async get() {
    return this.#shared ??= new VideoSource().#start();
  }

  static async stop() {
    const source = await this.#shared?.catch(() => null);

    this.#shared = null;
    source?.process.kill("SIGKILL");
    source?.socket.close();
  }

  async #start() {
    const directory = mkdtempSync(join(tmpdir(), "doorbird-sim-"));
    const sdpFile = join(directory, "video.sdp");

    this.socket = dgram.createSocket({ recvBufferSize: 4 * 1024 * 1024, type: "udp4" });
    await new Promise((resolve) => this.socket.bind(0, "127.0.0.1", resolve));
    this.socket.on("message", (packet) => this.clients.forEach((client) => client(packet)));

    this.process = spawn(ffmpegPath, [ "-hide_banner", "-loglevel", "error", "-re", "-f", "lavfi", "-i", "testsrc=size=1280x720:rate=15",
      "-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency", "-profile:v", "main", "-level", "4.0", "-pix_fmt", "yuv420p", "-b:v", "1500k",
      "-x264-params", "keyint=24:min-keyint=24:scenecut=0:bframes=0:repeat-headers=1", "-flags", "+global_header", "-payload_type", "96",
      "-sdp_file", sdpFile, "-f", "rtp", "rtp://127.0.0.1:" + this.socket.address().port + "?pkt_size=1400" ], { stdio: [ "ignore", "ignore", "inherit" ] });

    const timer = setTimeout(() => this.process.kill("SIGKILL"), 10000);
    let media;

    try {
      await new Promise((resolve, reject) => {
        this.socket.once("message", resolve);
        this.process.once("error", reject);
        this.process.once("exit", (code, signal) => reject(new Error("The video encoder ended before it sent anything (" + (signal ?? code) + ").")));
      });

      media = readFileSync(sdpFile, "utf8").split(/\r?\n/).filter((line) => /^a=(rtpmap|fmtp)/.test(line));
    } catch(error) {
      this.process.kill("SIGKILL");
      this.socket.close();

      throw error;
    } finally {
      clearTimeout(timer);
      rmSync(directory, { force: true, recursive: true });
    }

    this.sdp = [ "v=0", "o=- 0 0 IN IP4 127.0.0.1", "s=Doorbird", "t=0 0", "m=video 0 RTP/AVP 96", "c=IN IP4 0.0.0.0", ...media, "a=control:trackID=1", "" ].join("\r\n");

    return this;
  }
}

export const stopVideo = () => VideoSource.stop();

// One period of a 1 kHz tone in G.711 mu-law at 8 kHz, clearly distinguishable from silence (0xff).
const TONE = Buffer.from([ 0xff, 0x9f, 0x97, 0x9f, 0xff, 0x1f, 0x17, 0x1f ]);
const AUDIO_BLOCK = Buffer.alloc(1024, TONE);

// A tiny JPEG stand-in: HomeKit does not look inside, the tests compare it.
export const DOORBIRD_JPEG = Buffer.concat([ Buffer.from([ 0xff, 0xd8 ]), Buffer.from("snapshot from the simulated Doorbird"), Buffer.from([ 0xff, 0xd9 ]) ]);

export class DoorbirdSimulator {
  #audioClient = null;
  #monitors = new Set();
  #overrides = new Map();
  #servers = [];
  #sockets = new Set();

  // Every API request in order: { closed, body, path, query, time }.
  requests = [];

  // RTSP: whether to refuse a new connection with 503, as the Doorbird does while it handles a ring, the number of connections, and who is playing.
  rtspBusy = () => false;
  rtspConnections = 0;
  rtspPlaying = new Set();

  constructor({ address, mac = "1CCAE3700001", password = "secret", relays = [ "1" ], username = "ghabcd0001" }) {
    Object.assign(this, { address, mac, password, relays, username });
  }

  // The matching entry for the plugin's configuration.
  config(options = {}) {
    return { ip: this.address, name: "Door " + this.mac.slice(-2), password: this.password, username: this.username, ...options };
  }

  async start() {
    this.video = await VideoSource.get();

    const api = http.createServer((request, response) => this.#handleApi(request, response));
    const rtsp = net.createServer((socket) => this.#handleRtsp(socket));

    for(const [ server, port ] of [ [ api, 80 ], [ rtsp, 8557 ] ]) {
      server.on("connection", (socket) => {
        this.#sockets.add(socket);
        socket.on("close", () => this.#sockets.delete(socket));
        socket.on("error", () => { /* The peer went away. */ });
      });

      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, this.address, resolve);
      });

      // Right away, so that stop() closes the first one if the second one fails.
      this.#servers.push(server);
    }
  }

  // Drop off the network: all connections die and new ones are refused.
  async stop() {
    const closed = this.#servers.map((server) => new Promise((resolve) => server.close(resolve)));

    this.#servers = [];
    this.#sockets.forEach((socket) => socket.destroy());
    await Promise.all(closed);
  }

  // Misbehave: handle the next times requests to an API path with handler(request, response) instead of the normal behavior.
  override(path, handler, times = Infinity) {
    this.#overrides.set(path, { handler, times });
  }

  restore(path) {
    this.#overrides.delete(path);
  }

  count(path) {
    return this.requests.filter((request) => request.path === path).length;
  }

  get monitoring() {
    return this.#monitors.size > 0;
  }

  // Report an event the way the Doorbird does: high, then low.
  async event(name) {
    this.sendMonitor(name + ":H");
    await sleep(100);
    this.sendMonitor(name + ":L");
  }

  sendMonitor(line) {
    this.writeMonitor("--ioboundary\r\nContent-Type: text/plain\r\n\r\n" + line + "\r\n\r\n");
  }

  // Raw access to the events stream, to split an event across packets.
  writeMonitor(data) {
    this.#monitors.forEach((response) => response.write(data));
  }

  closeRtsp() {
    this.rtspPlaying.forEach((socket) => socket.end());
  }

  // End the audio stream short of its announced length, as the Doorbird does every 20 minutes and 50 seconds.
  closeAudio() {
    this.#audioClient?.destroy();
  }

  #handleApi(request, response) {
    const url = new URL(request.url, "http://doorbird");
    const path = url.pathname.replace("/bha-api/", "");
    const entry = { body: [], closed: false, path, query: Object.fromEntries(url.searchParams), time: Date.now() };

    this.requests.push(entry);
    request.on("data", (chunk) => entry.body.push(chunk));
    request.on("error", () => { /* The client went away. */ });
    response.on("error", () => { /* The client went away. */ });
    response.on("close", () => { entry.closed = true; });

    if(request.headers.authorization !== "Basic " + Buffer.from(this.username + ":" + this.password).toString("base64")) {
      // FFmpeg only sends its credentials once it has seen this header.
      response.writeHead(401, { "WWW-Authenticate": "Basic realm=\"Doorbird\"" }).end();

      return;
    }

    const override = this.#overrides.get(path);

    if(override && (override.times-- > 0)) {
      override.handler(request, response);

      return;
    }

    switch(path) {
      case "info.cgi":
        response.setHeader("Content-Type", "application/json");
        response.end(JSON.stringify({ BHA: { RETURNCODE: "1", VERSION: [ { BUILD_NUMBER: "15870439", "DEVICE-TYPE": "DoorBird D2101FV", FIRMWARE: "000140",
          PRIMARY_MAC_ADDR: this.mac, RELAYS: this.relays, WIFI_MAC_ADDR: this.mac } ] } }));
        break;

      case "monitor.cgi": {
        response.writeHead(200, { "Content-Type": "multipart/x-mixed-replace; boundary=--ioboundary" });
        response.flushHeaders();
        response.socket.setNoDelay(true);
        this.#monitors.add(response);

        const heartbeat = setInterval(() => this.sendMonitor("doorbell:L"), 1000);

        response.on("close", () => {
          clearInterval(heartbeat);
          this.#monitors.delete(response);
        });
        break;
      }

      case "image.cgi":
        response.writeHead(200, { "Content-Type": "image/jpeg" }).end(DOORBIRD_JPEG);
        break;

      case "audio-receive.cgi":
        this.#sendAudio(response);
        break;

      case "audio-transmit.cgi":
        // The real one plays the audio for as long as the request stays open.
        break;

      case "light-on.cgi":
      case "open-door.cgi":
        response.setHeader("Content-Type", "application/json");
        response.end(JSON.stringify({ BHA: { RETURNCODE: "1" } }));
        break;

      default:
        response.writeHead(404).end();
    }
  }

  #sendAudio(response) {
    this.#audioClient?.destroy();
    this.#audioClient = response;
    response.writeHead(200, { "Content-Length": "9999999", "Content-Type": "audio/basic" });
    response.write(Buffer.alloc(3 * 8000, TONE));

    const timer = setInterval(() => response.write(AUDIO_BLOCK), 128);

    response.on("close", () => clearInterval(timer));
  }

  // RTSP over TCP with interleaved RTP, just enough for FFmpeg.
  #handleRtsp(socket) {
    let input = Buffer.alloc(0);

    this.rtspConnections++;

    const refuse = this.rtspBusy();

    const forward = (packet) => {
      const header = Buffer.from([ 0x24, 0, 0, 0 ]);

      header.writeUInt16BE(packet.length, 2);
      socket.write(Buffer.concat([ header, packet ]));
    };

    const stop = () => {
      this.video.clients.delete(forward);
      this.rtspPlaying.delete(socket);
    };

    socket.on("close", stop);
    socket.on("end", stop);

    socket.on("data", (data) => {
      input = Buffer.concat([ input, data ]);

      for(;;) {
        // Interleaved RTCP from the client.
        if((input[0] === 0x24) && (input.length >= 4) && (input.length >= 4 + input.readUInt16BE(2))) {
          input = input.subarray(4 + input.readUInt16BE(2));
          continue;
        }

        const end = input.indexOf("\r\n\r\n");

        if((input[0] === 0x24) || (end < 0)) {
          return;
        }

        const [ start, ...headers ] = input.subarray(0, end).toString().split("\r\n");
        const header = (name) => headers.find((line) => line.toLowerCase().startsWith(name.toLowerCase() + ":"))?.slice(name.length + 1).trim();
        const [ method ] = start.split(" ");
        const reply = (status, extra = [], body = "") => socket.write([ "RTSP/1.0 " + status, "CSeq: " + header("CSeq"), ...extra,
          ...(body ? [ "Content-Length: " + body.length ] : []), "", body ].join("\r\n"));

        input = input.subarray(end + 4);

        if(refuse) {
          reply("503 Service Unavailable");
          socket.end();

          return;
        }

        switch(method) {
          case "OPTIONS":
            reply("200 OK", [ "Public: OPTIONS, DESCRIBE, SETUP, PLAY, TEARDOWN, GET_PARAMETER" ]);
            break;

          case "DESCRIBE":
            if(header("Authorization") !== "Basic " + Buffer.from(this.username + ":" + this.password).toString("base64")) {
              reply("401 Unauthorized", [ "WWW-Authenticate: Basic realm=\"Doorbird\"" ]);
            } else {
              reply("200 OK", [ "Content-Type: application/sdp" ], this.video.sdp);
            }
            break;

          case "SETUP":
            reply("200 OK", [ "Transport: RTP/AVP/TCP;unicast;interleaved=0-1", "Session: 1" ]);
            break;

          case "PLAY":
            reply("200 OK", [ "Session: 1" ]);
            this.rtspPlaying.add(socket);
            this.video.clients.add(forward);
            break;

          case "TEARDOWN":
            reply("200 OK");
            socket.end();
            break;

          default:
            reply("200 OK", [ "Session: 1" ]);
        }
      }
    });
  }
}
