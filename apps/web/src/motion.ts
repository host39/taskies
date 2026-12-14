// The system's reduced-motion setting, for motion that CSS cannot turn off: JavaScript scrolling,
// inline transitions, and delays that wait for an animation. `main.css` stops every CSS animation
// and transition under the same setting.

/** True while the system asks for reduced motion. */
export function reducedMotion(): boolean {
  return globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
}

/** How a scroll moves: smoothly, or at once under reduced motion. */
export function scrollBehavior(): ScrollBehavior {
  return reducedMotion() ? "auto" : "smooth";
}
