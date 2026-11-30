// src/components/WorkerRobot.tsx — a worker's robot: the sprite of `workerRobot(id)` on the same
// neutral tile as a lead's avatar. Same sizes (12, 24, 36), same status dot, no motion. It does not
// read the lead looks: a worker has no picked variant.
"use client";
import { useMemo } from "react";
import type { Dot } from "../lib/agentGroups";
import { avatarPaths, AVATAR_GRID, workerRobot } from "../lib/leadAvatar";
import type { AvatarSize } from "./LeadAvatar";
import s from "./LeadAvatar.module.css";

export function WorkerRobot({ id, size = 24, label, status }: {
  id: string; size?: AvatarSize; label?: string; status?: { dot: Dot; word: string };
}) {
  const paths = useMemo(() => avatarPaths(workerRobot(id)), [id]);
  return (
    <span className={s.av} data-size={size} data-worker-robot={id}>
      <svg
        className={s.tile} width={size} height={size} viewBox={`0 0 ${AVATAR_GRID} ${AVATAR_GRID}`} shapeRendering="crispEdges" focusable="false"
        {...(label ? { role: "img", "aria-label": label } : { "aria-hidden": true })}
      >
        {paths.map((p) => <path key={p.fill} fill={p.fill} d={p.d} />)}
      </svg>
      {status && <i className={`${s.st} ${s[`d_${status.dot}`]}`} role="img" title={status.word} aria-label={status.word} />}
    </span>
  );
}
