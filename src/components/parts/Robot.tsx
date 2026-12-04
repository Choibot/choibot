// src/components/parts/Robot.tsx — the small robot that stands on the sheet of a parts page. It hops one
// time when the value it watches changes, and it sleeps while there is no data. Its cells are the ones of
// the widget kit (server/widgets/kit/1/kit.js; Robot.test.ts compares them), not the console's mark: the
// robot of a page stays when the mark changes.
import { useState, type ReactElement } from "react";
import s from "./parts.module.css";

export const HEAD = "M5 1h2v1h-2zM5 2h2v1h-2zM2 3h8v1h-8zM1 6h10v1h-10zM1 7h2v1h-2zM4 7h4v1h-4zM9 7h2v1h-2zM1 8h3v1h-3zM8 8h3v1h-3zM2 9h8v1h-8zM2 10h2v1h-2zM8 10h2v1h-2z";
export const OPEN = "M1 4h2v1h-2zM5 4h2v1h-2zM9 4h2v1h-2zM1 5h2v1h-2zM5 5h2v1h-2zM9 5h2v1h-2z";
export const SHUT = "M1 4h10v1h-10zM1 5h2v1h-2zM5 5h2v1h-2zM9 5h2v1h-2z";
export const SNORE = "M0 0h4v1h-4zM2 1h1v1h-1zM1 2h1v1h-1zM0 3h4v1h-4z";

// watch: the value as a text. A new key per change starts the hop again; the first draw has none.
export function Robot({ watch, asleep }: { watch: string; asleep: boolean }): ReactElement {
  const [seen, setSeen] = useState({ watch, hops: 0 });
  if (seen.watch !== watch) setSeen({ watch, hops: seen.hops + 1 });
  return (
    <div key={seen.hops} className={seen.hops && !asleep ? `${s.robot} ${s.hop}` : s.robot} aria-hidden="true">
      <svg viewBox="0 0 12 12"><path d={HEAD + (asleep ? SHUT : OPEN)} /></svg>
      {asleep && [0, 1].map((i) => <svg key={i} className={s.snore} viewBox="0 0 4 4"><path d={SNORE} /></svg>)}
    </div>
  );
}
