// A phone slows its graphics chip to under half once it gets warm, and running flat out warms it
// within minutes. So a phone draws the fire at a steady rate it can keep up.
export const PHONE = Math.min(screen.width, screen.height) < 600;
export const PHONE_FRAME = 1000 / 30; // ms
export const PHONE_SHARP = 0.74;       // share of full resolution to draw the fire at
export const PHONE_PATIENCE = 6;       // s to keep up at a lower resolution before trying a higher one
