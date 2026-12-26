/* Sets up a simulated Doorbird and a Homebridge for one test, and tears them down when the test ends. */
import { DoorbirdSimulator, loopbackAddress } from "./doorbird.js";
import { Homebridge } from "./homebridge.js";

let count = 0;

export function newDoorbird(t, options = {}) {
  const id = ++count;
  const doorbird = new DoorbirdSimulator({ address: loopbackAddress(id),
    mac: "1CCAE37000" + id.toString(16).padStart(2, "0").toUpperCase(), ...options });

  t.after(() => doorbird.stop());

  return doorbird;
}

export async function startHomebridge(t, options) {
  const homebridge = await Homebridge.start(options);

  t.after(() => homebridge.stop());

  return homebridge;
}

// config: additions to the Doorbird's configuration entry. doorbird: options for the simulator. The rest goes to Homebridge.start().
export async function simulate(t, { config, doorbird: doorbirdOptions, ...options } = {}) {
  const doorbird = newDoorbird(t, doorbirdOptions);

  await doorbird.start();

  const homebridge = await startHomebridge(t, { doorbirds: [ doorbird.config(config) ], ...options });

  return { accessory: await homebridge.accessory(doorbird), doorbird, homebridge };
}
