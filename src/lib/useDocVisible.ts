"use client";
import { useEffect, useState } from "react";

// True while the browser tab is visible (true on the server and the first render). A widget
// frame refreshes by itself only while this is true.
export function useDocVisible(): boolean {
  const [visible, setVisible] = useState(true);
  useEffect(() => {
    const on = () => setVisible(document.visibilityState === "visible");
    on();
    document.addEventListener("visibilitychange", on);
    return () => document.removeEventListener("visibilitychange", on);
  }, []);
  return visible;
}
