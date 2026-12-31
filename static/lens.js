// How wide the lens is. What makes a tilted print look solid is how near the camera stands: its
// near edge is then clearly larger than its far one. A tall window has to be wide to fit a print
// from there, so the angle depends on the window's shape.
const NARROWEST = 28, WIDEST = 35; // degrees from top to bottom: a desktop window, and a phone held upright
const TALL = 0.171; // half the width of the view at 1 cm, in a tall window
const FIRST = 20;   // degrees: the lens that sizes and distances elsewhere were chosen with

/** Half the height of the view, for each cm from the camera. */
export const tanHalf = (degrees) => Math.tan(degrees * Math.PI / 360);

/** The angle for a window this many times as wide as it is high. */
export const angleFor = (aspect) =>
  Math.min(WIDEST, Math.max(NARROWEST, Math.atan(TALL / aspect) * 360 / Math.PI));

/** How many times nearer the camera stands than with the first lens, to see things as large. */
export const nearer = (degrees) => tanHalf(degrees) / tanHalf(FIRST);
