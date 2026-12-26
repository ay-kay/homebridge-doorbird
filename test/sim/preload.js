/* Preloaded into Homebridge by the simulator tests.
 *
 * SIM_TIMERS shortens timers of exactly the given lengths, so that nobody waits for minutes: {"180000":5000} maps the original delay to the new one, in ms.
 * SIM_TAKEN_UDP_PORTS is how many of the next ports that a TCP server gives up again (a search for a free port) are in use by another program for UDP.
 */
import dgram from "node:dgram";
import net from "node:net";

const timers = JSON.parse(process.env.SIM_TIMERS || "{}");
const { setTimeout: originalTimeout } = globalThis;

globalThis.setTimeout = (callback, delay, ...parameters) => originalTimeout(callback, timers[delay] ?? delay, ...parameters);

let takenPorts = Number(process.env.SIM_TAKEN_UDP_PORTS || 0);
const { close } = net.Server.prototype;

net.Server.prototype.close = function(callback) {
  if(takenPorts > 0) {
    takenPorts--;
    dgram.createSocket("udp4").bind(this.address().port).unref();
  }

  return close.call(this, callback);
};
