// The alarm sound of the desktop app and the browser (`docs/reminders.md`): while a reminder
// that rings five times or until dismissed is unhandled, the app beeps on its own, between the
// notifications. The beeps are made with Web Audio, so no sound file is fetched or bundled.

import { log } from "@web/logging";

/** A sound that plays while any of its keys (task ids) is ringing. */
export interface Sound {
  start(key: string): void;
  stop(key: string): void;
}

/** Two short beeps this often. */
const PERIOD = 1_500;
const PITCH = 880;
const VOLUME = 0.25;

export class Siren implements Sound {
  private keys = new Set<string>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private context: AudioContext | undefined;
  private failed = false;

  start(key: string): void {
    this.keys.add(key);
    if (this.timer) return;
    this.beep();
    this.timer = setInterval(() => this.beep(), PERIOD);
  }

  stop(key: string): void {
    this.keys.delete(key);
    if (this.keys.size > 0 || !this.timer) return;
    clearInterval(this.timer);
    this.timer = undefined;
    this.context?.suspend().catch(() => undefined);
  }

  /** True while the sound plays. */
  playing(): boolean {
    return this.timer !== undefined;
  }

  private beep(): void {
    try {
      if (!this.context) this.context = new AudioContext();
      const context = this.context;
      if (context.state === "suspended") context.resume().catch(() => undefined);
      const start = context.currentTime;
      for (const offset of [0, 0.25]) {
        const at = start + offset;
        const tone = context.createOscillator();
        const gain = context.createGain();
        tone.type = "sine";
        tone.frequency.value = PITCH;
        gain.gain.setValueAtTime(0.0001, at);
        gain.gain.exponentialRampToValueAtTime(VOLUME, at + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.18);
        tone.connect(gain).connect(context.destination);
        tone.start(at);
        tone.stop(at + 0.2);
      }
    } catch (error) {
      // No audio here (an old web view, a test): the notifications still ring.
      if (!this.failed) log("warn", "web.reminders.siren.failed", { error: String(error) });
      this.failed = true;
    }
  }
}
