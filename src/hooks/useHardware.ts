// This machine's hardware profile, asked once per page and shared.
//
// Several surfaces now ask "will this render fit HERE" (the composer, the
// timeline's extend/chain modal, the wizard, the out-of-memory remedies), and
// `detect_hardware` shells out to the GPU tooling on every call — so it is
// asked once and the answer is shared. Null on the web build and until the
// first answer lands; a preflight given null claims nothing.
import { useEffect, useState } from "react";
import { detectHardware, type HardwareProfile } from "../lib/desktop";

let pending: Promise<HardwareProfile | null> | null = null;
let known: HardwareProfile | null = null;

export function hardwareOnce(): Promise<HardwareProfile | null> {
  if (!pending) {
    pending = detectHardware().then((h) => (known = h ?? null)).catch(() => null);
  }
  return pending;
}

export function useHardware(): HardwareProfile | null {
  const [hw, setHw] = useState<HardwareProfile | null>(known);
  useEffect(() => {
    let live = true;
    void hardwareOnce().then((h) => { if (live) setHw(h); });
    return () => { live = false; };
  }, []);
  return hw;
}
