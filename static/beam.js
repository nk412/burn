// The way the light in the room travels, and a faint, narrow beam that comes the same way and
// picks out the print in the dark.
import * as THREE from 'three';

/** The studio lamp: a large softbox high on the left. Where its middle is, in cm. */
export const LAMP = new THREE.Vector3(-44, 36, 46);

export const TOWARD = new THREE.Vector3(0.24, -0.34, -1);

/** GLSL for how much of the beam falls on a place in the room. */
export const BEAM = /* glsl */`
const vec3 TO_BEAM = vec3(${TOWARD.clone().normalize().negate().toArray().map((n) => n.toFixed(4)).join(', ')});
const vec3 BEAM_COLOUR = vec3(1.0, 0.90, 0.76);
float beamAt(vec3 place) {
  float off = length(place - TO_BEAM * dot(place, TO_BEAM)); // cm from the middle of the beam
  return (1.0 - smoothstep(5.0, 15.0, off)) * (1.0 - 0.25 * smoothstep(0.0, 9.0, off));
}
`;
