/* Runs a real Homebridge with this plugin and talks to it like a HomeKit controller.
 *
 * Homebridge runs with --insecure, its documented development mode: same HAP server and characteristics, but without pairing and encryption, which are
 * HAP-NodeJS's business and not ours. HomeKit Secure Video needs an encrypted data stream, so sim-recording.test.js drives the recording delegate directly.
 */
import crypto from "node:crypto";
import dgram from "node:dgram";
import net from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { SrtpDecryptContext, classifyRtpPacket, deriveSrtpSessionKeys, rtpHeaderLength } from "../../dist/doorbird-rtp.js";
import { childProcesses, ffmpegPath, until } from "./doorbird.js";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const PIN = "031-45-154";

// Short UUIDs from the HomeKit Accessory Protocol.
export const Service = { AccessoryInformation: "3E", Camera: "110", Doorbell: "121", Light: "43", Lock: "45", Motion: "85" };
export const Characteristic = { LockCurrentState: "1D", LockTargetState: "1E", MotionDetected: "22", On: "25", SelectedStream: "117", SerialNumber: "30",
  SetupEndpoints: "118", StreamingStatus: "120", SwitchEvent: "73" };

async function freePort() {
  const server = net.createServer();

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

  const { port } = server.address();

  await new Promise((resolve) => server.close(resolve));

  return port;
}

export class Homebridge {
  log = "";
  views = new Set();

  // environment: additional environment variables. storage: reuse the storage of a stopped instance (keep its accessories).
  // takenUdpPorts, timers: see preload.js.
  static async start({ doorbirds, environment = {}, storage, takenUdpPorts = 0, timers = {} }) {
    const homebridge = new Homebridge();

    homebridge.port = await freePort();
    homebridge.storage = storage ?? mkdtempSync(join(tmpdir(), "doorbird-homebridge-"));

    writeFileSync(join(homebridge.storage, "config.json"), JSON.stringify({
      bridge: { bind: [ "127.0.0.1" ], name: "Simulator", pin: PIN, port: homebridge.port, username: "0E:D0:0B:00:00:01" },
      platforms: [ { doorbirds, platform: "Doorbird", videoProcessor: fileURLToPath(new URL("ffmpeg.sh", import.meta.url)) } ]
    }));

    const child = homebridge.process = spawn(process.execPath, [ "--import", new URL("preload.js", import.meta.url).href, join(ROOT, "node_modules/homebridge/bin/homebridge.js"),
      "-U", homebridge.storage, "-P", ROOT, "--strict-plugin-resolution", "-I", "-Q", "-T" ], { env: { ...process.env, SIM_FFMPEG: ffmpegPath,
      SIM_TAKEN_UDP_PORTS: takenUdpPorts.toString(), SIM_TIMERS: JSON.stringify(timers), TZ: "Europe/Berlin", ...environment }, stdio: [ "ignore", "pipe", "pipe" ] });

    // eslint-disable-next-line no-control-regex
    const collect = (data) => { homebridge.log += data.toString().replace(/\x1b\[\d+m/g, ""); };

    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    homebridge.exited = new Promise((resolve) => child.once("exit", resolve));

    try {
      await until(() => homebridge.log.includes("is running on port") || (child.exitCode !== null), 30000, "Homebridge");
      homebridge.hap = await HapConnection.open(homebridge.port);
    } catch(error) {
      await homebridge.stop();
      throw new Error(error.message + "\n" + homebridge.log);
    }

    return homebridge;
  }

  // Stop Homebridge. Pass keepStorage to start another one with the same accessories.
  async stop({ keepStorage = false } = {}) {
    this.views.forEach((view) => view.closeSockets());
    this.hap?.close();
    this.process.kill("SIGTERM");

    const timer = setTimeout(() => this.process.kill("SIGKILL"), 10000);

    await this.exited;
    clearTimeout(timer);

    if(!keepStorage) {
      rmSync(this.storage, { force: true, recursive: true });
    }
  }

  waitForLog(text, timeout = 10000) {
    return until(() => this.log.includes(text), timeout, "the log to say \"" + text + "\"").catch((error) => { throw new Error(error.message + "\n" + this.log); });
  }

  // The accessory of a simulated Doorbird, once the plugin has set it up completely.
  async accessory(doorbird, timeout = 20000) {
    const find = async() => {
      const { accessories } = await this.hap.json("GET", "/accessories");

      return accessories.map((data) => new Accessory(this, data)).find((accessory) =>
        (accessory.find(Service.AccessoryInformation, Characteristic.SerialNumber)?.value === doorbird.mac) && accessory.find(Service.Camera, Characteristic.SetupEndpoints));
    };

    return until(find, timeout, "the accessory of Doorbird " + doorbird.mac).catch((error) => { throw new Error(error.message + "\n" + this.log); });
  }

  // The serial numbers of all accessories: the MAC addresses of the Doorbirds, and Homebridge's own.
  async serialNumbers() {
    const { accessories } = await this.hap.json("GET", "/accessories");

    return accessories.map((data) => new Accessory(this, data).find(Service.AccessoryInformation, Characteristic.SerialNumber)?.value);
  }

  // The PIDs of Homebridge's FFmpeg processes whose command line contains text.
  ffmpegs(text) {
    return childProcesses(this.process.pid, text);
  }
}

export class Accessory {
  constructor(homebridge, data) {
    this.homebridge = homebridge;
    this.aid = data.aid;
    this.services = data.services;
  }

  // The index-th characteristic of a type, across all services of a type.
  find(service, characteristic, index = 0) {
    return this.services.filter((s) => s.type === service).flatMap((s) => s.characteristics.filter((c) => c.type === characteristic))[index];
  }

  async get(service, characteristic, index) {
    const { characteristics } = await this.homebridge.hap.json("GET", "/characteristics?id=" + this.aid + "." + this.find(service, characteristic, index).iid);

    return characteristics[0].value;
  }

  set(service, characteristic, value, index) {
    return this.homebridge.hap.json("PUT", "/characteristics", { characteristics: [ { aid: this.aid, iid: this.find(service, characteristic, index).iid, value } ] });
  }

  // Subscribe to a characteristic. Returns the growing list of { time, value } notifications.
  async watch(service, characteristic, index) {
    const { iid } = this.find(service, characteristic, index);
    const notifications = [];

    this.homebridge.hap.listeners.push((event) => {
      if((event.aid === this.aid) && (event.iid === iid)) {
        notifications.push({ time: Date.now(), value: event.value });
      }
    });

    await this.homebridge.hap.json("PUT", "/characteristics", { characteristics: [ { aid: this.aid, ev: true, iid } ] });

    return notifications;
  }

  // Ask for a snapshot on a connection of its own, the way the Home app does, so a slow one does not block the others.
  async snapshot() {
    const hap = await HapConnection.open(this.homebridge.port);

    try {
      return await hap.request("POST", "/resource", { aid: this.aid, "image-height": 360, "image-width": 640, "resource-type": "image" });
    } finally {
      hap.close();
    }
  }
}

// A persistent connection to the HAP server: requests one at a time, and event notifications in between.
class HapConnection {
  #input = Buffer.alloc(0);
  #pending = [];
  #queue = Promise.resolve();
  listeners = [];

  static async open(port) {
    const connection = new HapConnection();

    connection.socket = net.connect(port, "127.0.0.1");
    await new Promise((resolve, reject) => connection.socket.once("connect", resolve).once("error", reject));
    connection.socket.on("data", (data) => connection.#receive(data));
    connection.socket.on("error", () => { /* The close handler rejects what is pending. */ });
    connection.socket.on("close", () => connection.#pending.splice(0).forEach(({ reject }) => reject(new Error("The HAP connection was closed."))));

    return connection;
  }

  close() {
    this.socket.destroy();
  }

  request(method, path, body) {
    const result = this.#queue.then(() => new Promise((resolve, reject) => {
      const data = body ? JSON.stringify(body) : "";

      this.#pending.push({ reject, resolve });
      this.socket.write(method + " " + path + " HTTP/1.1\r\nHost: simulator\r\nAuthorization: " + PIN + "\r\n" +
        (data ? "Content-Type: application/hap+json\r\nContent-Length: " + Buffer.byteLength(data) + "\r\n" : "") + "\r\n" + data);
    }));

    this.#queue = result.catch(() => { /* The caller handles it. */ });

    return result;
  }

  async json(method, path, body) {
    const response = await this.request(method, path, body);

    return response.body.length ? JSON.parse(response.body.toString()) : null;
  }

  #receive(data) {
    this.#input = Buffer.concat([ this.#input, data ]);

    for(;;) {
      const end = this.#input.indexOf("\r\n\r\n");

      if(end < 0) {
        return;
      }

      const head = this.#input.subarray(0, end).toString();
      let offset = end + 4;
      let body;

      if(/^transfer-encoding: chunked/im.test(head)) {
        const chunks = [];

        for(;;) {
          const line = this.#input.indexOf("\r\n", offset);

          if(line < 0) {
            return;
          }

          const size = parseInt(this.#input.subarray(offset, line).toString(), 16);

          if(this.#input.length < line + 2 + size + 2) {
            return;
          }

          chunks.push(this.#input.subarray(line + 2, line + 2 + size));
          offset = line + 2 + size + 2;

          if(!size) {
            break;
          }
        }

        body = Buffer.concat(chunks);
      } else {
        const length = Number(/^content-length: (\d+)/im.exec(head)?.[1] ?? 0);

        if(this.#input.length < offset + length) {
          return;
        }

        body = this.#input.subarray(offset, offset + length);
        offset += length;
      }

      this.#input = this.#input.subarray(offset);

      if(head.startsWith("EVENT/")) {
        JSON.parse(body.toString()).characteristics.forEach((event) => this.listeners.forEach((listener) => listener(event)));
      } else {
        this.#pending.shift()?.resolve({ body, status: Number(head.split(" ")[1]) });
      }
    }
  }
}

// HAP's type-length-value encoding: tlv([ type, value ], ...), where a value is a byte or a buffer.
const tlv = (...entries) => Buffer.concat(entries.map(([ type, value ]) => {
  const data = (typeof value === "number") ? Buffer.from([ value ]) : Buffer.from(value);

  return Buffer.concat([ Buffer.from([ type, data.length ]), data ]);
}));
const u16 = (value) => { const data = Buffer.alloc(2); data.writeUInt16LE(value); return data; };
const u32 = (value) => { const data = Buffer.alloc(4); data.writeUInt32LE(value); return data; };
const f32 = (value) => { const data = Buffer.alloc(4); data.writeFloatLE(value); return data; };

function untlv(data) {
  const result = {};

  for(let offset = 0; offset < data.length; offset += 2 + data[offset + 1]) {
    result[data[offset]] = Buffer.concat([ result[data[offset]] ?? Buffer.alloc(0), data.subarray(offset + 2, offset + 2 + data[offset + 1]) ]);
  }

  return result;
}

// A live view: negotiates the stream like an iPhone, receives and decrypts it, and keeps it alive with RTCP.
export class LiveView {
  audio = [];
  video = [];

  static async start(accessory, { address = "127.0.0.1", index = 0 } = {}) {
    const view = new LiveView();

    view.accessory = accessory;
    view.address = address;
    view.index = index;
    view.session = crypto.randomBytes(16);
    view.srtp = { audio: crypto.randomBytes(30), video: crypto.randomBytes(30) };
    view.sockets = {};
    accessory.homebridge.views.add(view);

    for(const kind of [ "audio", "video" ]) {
      const context = new SrtpDecryptContext(deriveSrtpSessionKeys(view.srtp[kind]));
      const socket = view.sockets[kind] = dgram.createSocket({ recvBufferSize: 4 * 1024 * 1024, type: net.isIPv6(address) ? "udp6" : "udp4" });

      await new Promise((resolve, reject) => socket.once("error", reject).bind(0, address, resolve));

      socket.on("message", (packet) => {
        const rtp = (classifyRtpPacket(packet) === "rtp") && context.decrypt(packet);

        if(rtp) {
          view[kind].push({ payload: rtp.subarray(rtpHeaderLength(rtp)), time: Date.now() });
        }
      });
    }

    const keys = (srtp) => tlv([ 1, 0 ], [ 2, srtp.subarray(0, 16) ], [ 3, srtp.subarray(16) ]);

    await accessory.set(Service.Camera, Characteristic.SetupEndpoints, tlv([ 1, view.session ],
      [ 3, tlv([ 1, net.isIPv6(address) ? 1 : 0 ], [ 2, address ], [ 3, u16(view.sockets.video.address().port) ], [ 4, u16(view.sockets.audio.address().port) ]) ],
      [ 4, keys(view.srtp.video) ], [ 5, keys(view.srtp.audio) ]).toString("base64"), index);

    const response = untlv(Buffer.from(await accessory.get(Service.Camera, Characteristic.SetupEndpoints, index), "base64"));

    if(response[2]?.[0] !== 0) {
      throw new Error("The camera refused the stream setup with status " + response[2]?.[0] + ".");
    }

    const remote = untlv(response[3]);

    view.ports = { audio: remote[4].readUInt16LE(), video: remote[3].readUInt16LE() };

    // The controller's RTCP receiver reports tell the plugin that somebody is still watching.
    const report = Buffer.from([ 0x80, 201, 0, 1, 0, 0, 0, 1 ]);

    view.keepalive = setInterval(() => view.sockets.video.send(report, view.ports.video, address), 500);

    view.started = view.#select(1, [ 2, tlv([ 1, 0 ], [ 2, tlv([ 1, 1 ], [ 2, 2 ], [ 3, 0 ]) ], [ 3, tlv([ 1, u16(1280) ], [ 2, u16(720) ], [ 3, 30 ]) ],
      [ 4, tlv([ 1, 99 ], [ 2, u32(1) ], [ 3, u16(299) ], [ 4, f32(0.5) ], [ 5, u16(1378) ]) ]) ],
    [ 3, tlv([ 1, 3 ], [ 2, tlv([ 1, 1 ], [ 2, 0 ], [ 3, 1 ], [ 4, 20 ]) ], [ 3, tlv([ 1, 110 ], [ 2, u32(2) ], [ 3, u16(24) ], [ 4, f32(5) ], [ 6, 13 ]) ], [ 4, 0 ]) ])
      .catch(() => { /* Homebridge was stopped before the stream started. */ });

    return view;
  }

  #select(command, ...entries) {
    return this.accessory.set(Service.Camera, Characteristic.SelectedStream,
      tlv([ 1, tlv([ 1, this.session ], [ 2, command ]) ], ...entries).toString("base64"), this.index);
  }

  // Whether video arrives, starting with something a decoder can start from: an SPS, alone or first in an aggregation packet.
  waitForVideo(timeout = 15000) {
    return until(() => this.video.some(({ payload }) => ((payload[0] & 0x1f) === 7) || (((payload[0] & 0x1f) === 24) && ((payload[3] & 0x1f) === 7))), timeout,
      "video from the live view").catch((error) => { throw new Error(error.message + "\n" + this.accessory.homebridge.log); });
  }

  // The audible Opus packets since a point in time: silence compresses to next to nothing.
  audible(since = 0) {
    return this.audio.filter(({ payload, time }) => (time >= since) && (payload.length > 20)).length;
  }

  // Press the Talk button for a while: a tone as Opus over SRTP to the camera's audio port.
  async talk(seconds) {
    const sender = spawn(ffmpegPath, ("-hide_banner -loglevel error -re -f lavfi -i sine=frequency=1000:sample_rate=16000 -t " + seconds +
      " -c:a libopus -application lowdelay -ac 1 -b:a 24k -frame_duration 20 -payload_type 110 -ssrc 4242 -f rtp -srtp_out_suite AES_CM_128_HMAC_SHA1_80" +
      " -srtp_out_params " + this.srtp.audio.toString("base64") + " srtp://127.0.0.1:" + this.ports.audio + "?rtcpport=" + this.ports.audio + "&pkt_size=188")
      .split(" "), { stdio: [ "ignore", "ignore", "inherit" ] });

    await new Promise((resolve) => sender.once("exit", resolve));
  }

  closeSockets() {
    clearInterval(this.keepalive);
    this.accessory.homebridge.views.delete(this);
    Object.values(this.sockets).forEach((socket) => socket.close());
  }

  async stop() {
    await this.#select(0).catch(() => { /* Homebridge is gone. */ });
    this.closeSockets();
  }
}
