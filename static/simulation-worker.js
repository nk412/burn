// Runs the simulation on a core of its own. simulation.js starts it.
import { Simulation } from './simulation.js';

let simulation = null;
onmessage = ({ data: { print, setup, step, room } }) => {
  if (setup) {
    simulation = new Simulation(setup);
    postMessage({ print, ready: true });
    return;
  }
  const result = simulation.step(step, room);
  postMessage({ print, result }, [result.bytes.buffer, result.numbers.buffer]);
};
