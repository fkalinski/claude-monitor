import { useState, useEffect } from "react";
import { Text } from "ink";

// Module-level shared state — single timer for all spinners
const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const INTERVAL = 80;
let frame = 0;
const listeners: Set<() => void> = new Set();
let timer: ReturnType<typeof setInterval> | null = null;

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  if (!timer) {
    timer = setInterval(() => {
      frame++;
      listeners.forEach((l) => l());
    }, INTERVAL);
  }
  return () => {
    listeners.delete(cb);
    if (listeners.size === 0 && timer) {
      clearInterval(timer);
      timer = null;
    }
  };
}

export function TextSpinner({ color }: { color?: string }) {
  const [, setTick] = useState(0);
  useEffect(() => subscribe(() => setTick((t) => t + 1)), []);
  return <Text color={color}>{FRAMES[frame % FRAMES.length]}</Text>;
}
