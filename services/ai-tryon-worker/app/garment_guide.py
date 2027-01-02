"""
Starting picture for fast renders: the flat product photo laid on the customer's pose skeleton.

CatVTON spends its first steps finding out where the garment goes. This module answers that from the pose
landmarks, so the sampler can start half way with the real fabric, print and cut already in place. Whenever
the photo or the pose is not clearly readable it returns None and the render runs exactly as before.
"""
from __future__ import annotations

from typing import Any, Callable

import cv2
import numpy as np

Point = tuple[float, float]
Pose = dict[int, tuple[float, float, float]]
Part = tuple[str, list[Point], list[Point]]  # name, points on the person, same points on the flat photo

# SegFormer ATR-18 labels
_TOP, _BOTTOM, _LEGS, _ARMS, _FACE, _HAIR = (4, 7, 17), (5, 6, 8), (12, 13), (14, 15), 11, 2
# (shoulder, elbow, wrist) and (hip, knee, ankle), picture-left limb first
_ARM_JOINTS = ((12, 14, 16), (11, 13, 15))
_LEG_JOINTS = ((24, 26, 28), (23, 25, 27))
# Garment size on the body, measured against where CatVTON itself places the same garments
_TOP_EASE, _TOP_LENGTH, _SHOULDER_DROP = 1.04, 1.04, 0.05


class _Limb:
    """Joint-to-joint line that a sleeve or trouser leg follows."""

    def __init__(self, *joints: Any) -> None:
        self.joints = [np.asarray(j, dtype=float) for j in joints]
        self.spans = [max(1.0, float(np.linalg.norm(b - a))) for a, b in zip(self.joints, self.joints[1:])]
        self.length = sum(self.spans)

    def at(self, dist: float) -> tuple[np.ndarray, np.ndarray]:
        for i, span in enumerate(self.spans):
            if dist <= span or i == len(self.spans) - 1:
                unit = (self.joints[i + 1] - self.joints[i]) / span
                return self.joints[i] + unit * dist, unit
            dist -= span
        raise AssertionError("unreachable")

    def place(self, dist: float, off: float) -> Point:
        """Point `dist` along the limb and `off` to its side; the direction turns gradually around the joint."""
        center, unit = self.at(dist)
        bend, reach = self.spans[0], 0.18 * self.length
        if abs(dist - bend) < reach:
            k = (dist - bend + reach) / (2 * reach)
            unit = self.at(bend - reach)[1] * (1 - k) + self.at(bend + reach)[1] * k
            unit = unit / max(1e-6, float(np.linalg.norm(unit)))
        return float(center[0] - unit[1] * off), float(center[1] + unit[0] * off)

    def first(self, parse: np.ndarray, labels: tuple[int, ...]) -> float:
        """Distance at which the limb, or the hand just past it, first runs into one of `labels`; 0 if never."""
        for dist in range(10, int(1.3 * self.length), 2):
            x, y = self.at(dist)[0]
            if 0 <= x < parse.shape[1] and 0 <= y < parse.shape[0] and parse[int(y), int(x)] in labels:
                return float(dist)
        return 0.0

    def room(self, dist: float, side: int, mask: np.ndarray) -> float:
        """Free width beside the limb inside the repaint area."""
        center, unit = self.at(dist)
        normal = np.array([-unit[1], unit[0]]) * side
        for r in range(4, 90, 2):
            x, y = center + normal * r
            if not (0 <= x < mask.shape[1] and 0 <= y < mask.shape[0]) or mask[int(y), int(x)] < 128:
                return float(r)
        return 90.0


def _outline(garment: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray] | None:
    """Garment on a plain backdrop: filled silhouette, its contour, and the pixels that are real fabric."""
    corners = garment[[4, 4, -5, -5], [4, -5, 4, -5]].astype(np.int16)
    cloth = np.abs(garment.astype(np.int16) - np.median(corners, axis=0)).max(axis=2) > 4
    fg = cv2.morphologyEx(cloth.astype(np.uint8), cv2.MORPH_CLOSE, np.ones((7, 7), np.uint8))
    fg = cv2.morphologyEx(fg, cv2.MORPH_OPEN, np.ones((5, 5), np.uint8))
    contours, _ = cv2.findContours(fg, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE)
    if not contours:
        return None
    contour = max(contours, key=cv2.contourArea)
    fg = np.zeros_like(fg)
    cv2.drawContours(fg, [contour], -1, 1, -1)
    ys, xs = np.where(fg)
    # A flat product photo is symmetric; cut-outs of worn clothes are not
    box = fg[ys.min() : ys.max() + 1, xs.min() : xs.max() + 1]
    if box.size < 0.08 * fg.size or (box & box[:, ::-1]).sum() < 0.88 * (box | box[:, ::-1]).sum():
        return None
    # Backdrop-coloured pixels deep inside are a print; near the edge they are a gap that was closed above
    fabric = fg & (cloth.astype(np.uint8) | cv2.erode(fg, np.ones((31, 31), np.uint8)))
    return fg.astype(bool), contour[:, 0, :].astype(float), fabric


def _run(row: np.ndarray, x: int) -> tuple[int, int] | None:
    """Edges of the filled run that contains column `x`."""
    if not row[x]:
        return None
    left, right = np.flatnonzero(~row[:x]), np.flatnonzero(~row[x:])
    return (int(left[-1]) + 1 if left.size else 0), (x + int(right[0]) - 1 if right.size else row.size - 1)


def _measure_top(fg: np.ndarray, contour: np.ndarray) -> dict[str, Any] | None:
    """Shoulder and armpit points, body width and hem of a flat top with sleeves."""
    (x0, y0), (x1, y1) = contour.min(axis=0), contour.max(axis=0)
    h, w = y1 - y0, x1 - x0
    top = np.argmax(fg, axis=0)
    bottom = np.where(fg.any(axis=0), fg.shape[0] - 1 - np.argmax(fg[::-1], axis=0), 0)
    rows = [r for y in range(int(y0 + 0.70 * h), int(y1 - 0.02 * h)) if (r := _run(fg[y], int((x0 + x1) / 2)))]
    narrow = [r for r in rows if r[1] - r[0] < 0.80 * w]
    if len(narrow) >= 0.10 * h:  # short sleeves, or long ones hanging clear of the body
        left, right = (float(v) for v in np.median(narrow, axis=0))
    else:  # sleeves lie on the body: the notch between cuff and hem marks its side

        def notch(column: Callable[[int], float]) -> float | None:
            dist = np.arange(int(0.06 * w), int(0.42 * w))
            depth = np.array([bottom[int(column(d))] for d in dist])
            i = int(np.flatnonzero(depth <= depth.min() + 0.012 * h)[0])
            cuff = max(bottom[int(column(d))] for d in range(int(0.02 * w), dist[i] + 1))
            return float(column(dist[i])) if i > 2 and cuff - depth[i] > 0.015 * h else None

        found = notch(lambda d: x0 + d), notch(lambda d: x1 - d)
        if found[0] is None or found[1] is None:
            return None
        left, right = found
    chest = right - left
    sides, sleeves = [], []
    for x, sign in ((left, -1), (right, 1)):
        shoulder = float(top[int(x - sign * 3)])
        below = np.flatnonzero(~fg[int(shoulder + 0.1 * h) :, int(np.clip(x + sign * 5, 0, fg.shape[1] - 1))])
        pit = shoulder + 0.1 * h + below[0] if below.size else np.inf
        sides.append((x, shoulder, float(pit if pit < shoulder + 0.62 * chest else shoulder + 0.46 * chest)))
        # The sleeve is the big piece beyond that line; a hem that flares past it is only a sliver
        size = max(5, int(0.1 * chest)) | 1
        beyond = (fg & ((np.arange(fg.shape[1]) - x) * sign > 3)).astype(np.uint8)
        beyond = cv2.morphologyEx(beyond, cv2.MORPH_OPEN, np.ones((size, size), np.uint8))
        count, labels, stats, _ = cv2.connectedComponentsWithStats(beyond)
        if count < 2:
            return None
        largest = 1 + int(np.argmax(stats[1:, cv2.CC_STAT_AREA]))
        sleeve = cv2.dilate((labels == largest).astype(np.uint8), np.ones((5, 5), np.uint8))
        on_sleeve = sleeve[contour[:, 1].astype(int), contour[:, 0].astype(int)] > 0
        rim = contour[on_sleeve & ((contour[:, 0] - x) * sign > 3)]
        if len(rim) < 0.3 * chest:
            return None
        sleeves.append(rim)
    tilted = abs(left + right - x0 - x1) > 0.12 * w or abs(sides[0][1] - sides[1][1]) > 0.10 * h
    if tilted or not 0.35 * w < chest < 0.92 * w:
        return None
    return {"center": (left + right) / 2, "chest": chest, "sides": sides, "sleeves": sleeves, "hem": y1, "height": h}


def _fit_top(
    g: dict[str, Any], contour: np.ndarray, pose: Pose, parse: np.ndarray, mask: np.ndarray
) -> tuple[list[Part], list[np.ndarray]] | None:
    """Body and both sleeves, plus the line of each arm that stays bare below a short sleeve."""
    joints = [np.array(pose[a[0]][:2]) for a in _ARM_JOINTS]
    neck, hip = (joints[0] + joints[1]) / 2, (np.array(pose[23][:2]) + np.array(pose[24][:2])) / 2
    span = float(np.linalg.norm(joints[0] - joints[1]))
    kx = _TOP_EASE * span / g["chest"]
    ky = _TOP_LENGTH * kx
    body = np.isin(parse, _TOP + _ARMS)
    heights = []
    for joint in joints:
        column = np.flatnonzero(body[:, int(np.clip(joint[0], 0, body.shape[1] - 1))])
        y = float(column[0]) if column.size else joint[1]
        heights.append(float(np.clip(y, joint[1] - 0.12 * span, joint[1] + 0.16 * span)) + _SHOULDER_DROP * span)

    def torso(p: Any) -> Point:
        x = neck[0] + kx * (p[0] - g["center"])
        a = float(np.clip((x - joints[0][0]) / (joints[1][0] - joints[0][0]), 0, 1))
        flat_y = g["sides"][0][1] * (1 - a) + g["sides"][1][1] * a
        y = heights[0] * (1 - a) + heights[1] * a + ky * (p[1] - flat_y)
        return float(x + (hip[0] - neck[0]) * np.clip((y - neck[1]) / (hip[1] - neck[1]), 0, 1.3)), float(y)

    (left, _, _), (right, _, _) = g["sides"]
    flat = [tuple(p) for p in contour[(contour[:, 0] >= left - 1) & (contour[:, 0] <= right + 1)][::14]]
    flat += [(x, y) for x, sh, pit in g["sides"] for y in np.linspace(sh, pit, 5)]
    grid = [(dx, dy) for dx in (-0.3, 0, 0.3) for dy in (0.2, 0.5, 0.8)]
    flat += [(g["center"] + dx * g["chest"], g["sides"][0][1] + dy * g["chest"]) for dx, dy in grid]
    flat += [(x, y) for x, _, pit in g["sides"] for y in np.linspace(pit, g["hem"] - 0.06 * g["height"], 4)]
    parts: list[Part] = [("torso", [torso(p) for p in flat], flat)]
    bare: list[np.ndarray] = []
    for name, (x, shoulder, pit), sleeve, (_, elbow, wrist), sign in (
        ("left", g["sides"][0], g["sleeves"][0], _ARM_JOINTS[0], -1),
        ("right", g["sides"][1], g["sleeves"][1], _ARM_JOINTS[1], 1),
    ):
        root = np.array([x, (shoulder + pit) / 2])
        reach = np.hypot(*(sleeve - root).T)
        tip = sleeve[reach > 0.93 * reach.max()].mean(axis=0)
        axis = (tip - root) / np.linalg.norm(tip - root)
        normal = np.array([-axis[1], axis[0]])
        along, across = (sleeve - root) @ axis, (sleeve - root) @ normal
        length = float(np.percentile(along, 99))
        start = (np.array(torso((x, shoulder))) + np.array(torso((x, pit)))) / 2
        limb = _Limb(start, pose[elbow][:2], pose[wrist][:2])
        long_sleeve = tip[1] > g["hem"] - 0.28 * g["height"]  # its cuff lies level with the hem
        worn_end = limb.first(parse, _ARMS)
        if 0.6 < worn_end / limb.length < 0.95:
            return None  # rolled-up sleeves: the model keeps rolling long ones and leaves a cuff below short ones
        short_worn = 0 < worn_end <= 0.6 * limb.length
        if long_sleeve:  # ends at the hand
            scale = max(1.09 * limb.length, worn_end + 0.05 * limb.length) / length
        else:  # hangs a little shorter than it lies flat, yet hides what a worn short sleeve hid
            scale = float(np.clip((worn_end * short_worn + 0.05 * span) / (ky * length), 0.75, 1.2)) * ky
        outer = int(np.sign(normal[0]) or 1) * sign
        side = int(np.sign(-limb.at(scale * length * 0.6)[1][1]) or 1) * sign
        if short_worn:  # "cloth" on the outside of a bare forearm is a backpack
            forearm = np.linspace(worn_end, limb.length, 10)[1:-1]
            beside = np.array([limb.place(d, side * 0.25 * span) for d in forearm], dtype=int)
            cols, rows = np.clip(beside, 0, [parse.shape[1] - 1, parse.shape[0] - 1]).T
            if np.isin(parse[rows, cols], _TOP).sum() > 2:
                return None
        fits = []
        for u in (0.45, 0.65, 0.85):
            near = np.abs(along - u * length) < 0.06 * length
            half = kx * max(4.0, float((across[near] * outer).max(initial=4.0)))
            free = limb.room(scale * length * u, side, mask)
            # Worn, a wide short sleeve is a tube narrower than it lies flat, about half way to the edge
            fits.append((free - 6 if long_sleeve else 0.5 * free) / half)
        width = float(np.clip(np.median(fits), 0.55 if long_sleeve else 0.6, 0.95)) * kx
        flat = [tuple(p) for p in sleeve[::12]] + [tuple(root + axis * length * u) for u in (0.25, 0.5, 0.75, 0.95)]
        person = []
        for p in flat:
            t, s = (np.array(p) - root) @ axis, (np.array(p) - root) @ normal
            k = np.clip(1 - t / (0.35 * length), 0, 1) ** 2  # ease into the shoulder
            on_limb = np.array(limb.place(max(0.0, scale * t), width * s))
            person.append(tuple(on_limb * (1 - k) + np.array(torso(p)) * k))
        armhole = [(x, y) for y in np.linspace(shoulder, pit, 5)]
        parts.append((name, person + [torso(p) for p in armhole], flat + armhole))
        end = scale * length
        if not long_sleeve:
            below = limb.joints[1:] if end < limb.spans[0] else limb.joints[2:]
            bare.append(np.array([limb.at(0.9 * end)[0], *below]))
    return parts, bare


def _measure_trousers(fg: np.ndarray, contour: np.ndarray) -> dict[str, Any] | None:
    """Waist, crotch and hem of flat full-length trousers."""
    (x0, y0), (x1, y1) = contour.min(axis=0), contour.max(axis=0)
    h, w, center = y1 - y0, x1 - x0, (x0 + x1) / 2
    waist_y = int(y0 + 0.02 * h)
    waist = np.flatnonzero(fg[waist_y])
    crotch, gaps = (center, y0 + 0.33 * h), 0
    for y in range(int(y1 - 0.07 * h), int(y0 + 0.15 * h), -1):  # upwards, while there is a gap between the legs
        filled = np.flatnonzero(fg[y])
        gap = np.flatnonzero(~fg[y, filled[0] : filled[-1] + 1]) + filled[0]
        gap = gap[np.abs(gap - center) < 0.2 * w]
        if gap.size < 2:
            break
        crotch, gaps = (float(gap.mean()), float(y)), gaps + 1
    if gaps < 0.05 * h or crotch[1] > y0 + 0.42 * h:  # thighs touch in the photo: usual rise of a trouser
        crotch = (crotch[0], y0 + 0.33 * h)
    if waist.size == 0 or h < 2.1 * (waist[-1] - waist[0]) or crotch[1] < y0 + 0.2 * h:
        return None
    return {"waist": (float(waist[0]), float(waist[-1]), float(waist_y)), "crotch": crotch, "hem": y1, "height": h}


def _fit_trousers(
    g: dict[str, Any], contour: np.ndarray, pose: Pose, parse: np.ndarray, mask: np.ndarray
) -> tuple[list[Part], list[np.ndarray]]:
    """Both legs, each with its half of the seat."""
    legs = [[np.array(pose[i][:2]) for i in joints] for joints in _LEG_JOINTS]
    hip, hips = (legs[0][0] + legs[1][0]) / 2, float(np.linalg.norm(legs[0][0] - legs[1][0]))
    torso = float(np.linalg.norm(hip - (np.array(pose[11][:2]) + np.array(pose[12][:2])) / 2))
    worn = np.isin(parse, _BOTTOM)
    waist_y = hip[1] - 0.165 * torso
    rows = np.flatnonzero(worn.sum(axis=1) > 0.9 * hips)
    if rows.size and rows[0] < waist_y + 0.07 * torso:  # worn waistband is in sight, else it is under the shirt
        waist_y = max(float(rows[0]), waist_y - 0.2 * torso)
    # Hip joints sit well inside the body: the belt line is about 1.8 times as wide
    left, right = hip[0] - 0.9 * hips, hip[0] + 0.9 * hips
    belt = np.flatnonzero(worn[int(waist_y + 0.03 * torso)])
    if belt.size and 1.4 * hips < belt[-1] - belt[0] < 2.3 * hips:
        left, right = belt[0], belt[-1]
    a, b, flat_y = g["waist"]
    cx, cy = g["crotch"]
    kx = (right - left) / (b - a)
    crotch_y = float(np.clip(waist_y + 1.22 * kx * (cy - flat_y), hip[1] + 0.30 * hips, hip[1] + 0.75 * hips))

    def pelvis(p: Any) -> Point:
        k = (p[1] - flat_y) / (cy - flat_y)
        mid = (left + right) / 2
        x = mid + (hip[0] - mid) * np.clip(k, 0, 1) + kx * (p[0] - (a + b) / 2)
        return float(x), float(waist_y + (crotch_y - waist_y) * k)

    parts: list[Part] = []
    for name, (_, knee, ankle), edge, sign in (("left", legs[0], a, -1), ("right", legs[1], b, 1)):
        half = contour[(contour[:, 0] - cx) * sign >= 0]
        level = half[np.abs(half[:, 1] - cy) < 6][:, 0]
        outer = float((level * sign).max() * sign) if level.size else edge
        leg = half[half[:, 1] > cy + 4]
        cuff = leg[leg[:, 1] > g["hem"] - 0.05 * g["height"]]
        if len(cuff) < 4:
            cuff = leg[leg[:, 1] > leg[:, 1].max() - 8]
        root = np.array([(outer + cx) / 2, cy])
        tip = np.array([(cuff[:, 0].min() + cuff[:, 0].max()) / 2, cuff[:, 1].max()])
        length = float(np.linalg.norm(tip - root))
        axis = (tip - root) / length
        normal = np.array([-axis[1], axis[0]])
        start = ((pelvis((outer, cy))[0] + pelvis((cx, cy))[0]) / 2, crotch_y)
        limb = _Limb(start, knee, ankle + (ankle - knee) * 0.16)  # the hem rests on the shoe
        scale = limb.length / length
        along, across = (leg - root) @ axis, (leg - root) @ normal
        fit = 1.0
        for u in (0.35, 0.6, 0.85):
            near = across[np.abs(along - u * length) < 0.05 * length]
            if near.size:
                for s, need in ((1, near.max()), (-1, -near.min())):
                    fit = min(fit, (limb.room(scale * u * length, s, mask) - 6) / (kx * max(4.0, float(need))))
        fit = float(np.clip(fit, 0.62, 1.0))
        flat = [tuple(p) for p in half[::14]] + [(edge, flat_y), ((a + b) / 2, flat_y), (cx, cy), (outer, cy)]
        flat += [tuple(root + axis * length * u) for u in (0.2, 0.4, 0.6, 0.8, 0.97)]
        flat += [(cx, y) for y in (*np.linspace(flat_y, cy, 5), *np.linspace(cy + 10, cy + 0.3 * length, 3))]
        person = []
        for p in flat:
            if p[1] <= cy:
                person.append(pelvis(p))
                continue
            t, s = scale * ((np.array(p) - root) @ axis), (np.array(p) - root) @ normal
            k = float(np.clip(t / (0.22 * limb.length), 0, 1))
            person.append(limb.place(t, kx * (1 - k + k * fit) * s))
        parts.append((name, person, flat))
    return parts, []


def _bend(
    person: list[Point], flat: list[Point], shape: tuple[int, int], step: int = 8
) -> tuple[np.ndarray, np.ndarray]:
    """Moving least squares warp: for every person pixel, where to read the flat photo."""
    h, w = shape
    p, q = np.array(person) @ [1, 1j], np.array(flat) @ [1, 1j]
    ys, xs = np.mgrid[0 : h + step : step, 0 : w + step : step]
    v = (xs + 1j * ys)[..., None]
    weight = 1 / (np.abs(v - p) ** 3 + 1e-3)
    weight /= weight.sum(axis=-1, keepdims=True)
    p_mid, q_mid = (weight * p).sum(axis=-1), (weight * q).sum(axis=-1)
    dp, dq = p - p_mid[..., None], q - q_mid[..., None]
    turn = (weight * np.conj(dp) * dq).sum(axis=-1) / ((weight * np.abs(dp) ** 2).sum(axis=-1) + 1e-9)
    out = q_mid + (v[..., 0] - p_mid) * turn
    grow = np.float32([[step, 0, 0], [0, step, 0]])
    x_map, y_map = (
        cv2.warpAffine(m.astype(np.float32), grow, (w, h), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
        for m in (out.real, out.imag)
    )
    return x_map, y_map


def _pose_is_readable(pose: Pose, lower: bool, parse: np.ndarray) -> bool:
    """Facing the camera, arms down and clear of the body, joints visible and really on this person."""
    needed = [11, 12, 23, 24] + ([25, 26, 27, 28] if lower else [13, 14, 15, 16])
    if any(i not in pose or pose[i][2] < 0.5 for i in needed):
        return False
    pt = {i: np.array(pose[i][:2]) for i in needed}
    if pt[11][0] <= pt[12][0]:  # seen from behind
        return False
    neck, hip = (pt[11] + pt[12]) / 2, (pt[23] + pt[24]) / 2
    span, torso = float(np.linalg.norm(pt[11] - pt[12])), float(hip[1] - neck[1])
    # From far away a collar is only a few latent cells wide and comes out in the wrong shape
    if span < (0.12 if lower else 0.19) * parse.shape[1]:
        return False
    if not 0.9 < torso / span < 2.1 or abs(hip[0] - neck[0]) > 0.35 * span:
        return False
    # The joints must match this picture: a guessed pose, or one from another crop, does not
    h, w = parse.shape
    for x, y in (neck + (0, 0.25 * torso), hip):
        if parse[int(np.clip(y, 0, h - 1)), int(np.clip(x, 0, w - 1))] == 0:
            return False
    body = np.isin(parse, _TOP + _ARMS)
    for x, y in (pt[11], pt[12]):
        column = np.flatnonzero(body[:, int(np.clip(x, 0, w - 1))])
        if not column.size or abs(column[0] - y) > 0.35 * span:
            return False
    if lower:
        return all(pt[k][1] > pt[h][1] and pt[a][1] > pt[k][1] for h, k, a in _LEG_JOINTS)
    for i in (15, 16):  # a hand in front of the body
        if pt[12][0] + 0.3 * span < pt[i][0] < pt[11][0] - 0.3 * span and pt[i][1] < hip[1]:
            return False
    return all(pt[s][1] + 0.2 * torso < pt[e][1] < pt[r][1] for s, e, r in _ARM_JOINTS)


def build_garment_guide(
    *,
    person: np.ndarray,
    garment: np.ndarray,
    mask: np.ndarray,
    parse: np.ndarray,
    pose: Pose,
    cloth_type: str,
) -> tuple[np.ndarray, np.ndarray] | None:
    """
    RGB picture of `person` already wearing `garment` (both uint8, same size) and `mask` without the arms that
    stay bare, which are the customer's own, or None when unsure.
    `mask` is the repaint area, `parse` the SegFormer ATR-18 map and `pose` pixel landmarks of the person.
    """
    lower = cloth_type == "lower"
    if cloth_type not in ("upper", "outerwear", "lower") or not _pose_is_readable(pose, lower, parse):
        return None
    shape = _outline(garment)
    if shape is None:
        return None
    fg, contour, fabric = shape
    g = _measure_trousers(fg, contour) if lower else _measure_top(fg, contour)
    if g is None:
        return None
    h, w = mask.shape
    xs = np.arange(w)[None, :]
    ys = np.arange(h)[:, None]
    fitted = (_fit_trousers if lower else _fit_top)(g, contour, pose, parse, mask)
    if fitted is None:
        return None
    parts, bare_arms = fitted

    # Garment layer, body first and sleeves over it
    solid = fg.astype(np.uint8)
    # Every pixel outside takes the nearest fabric colour, so no white backdrop bleeds in at the edges
    inner = cv2.erode(solid, np.ones((7, 7), np.uint8)) & fabric
    _, nearest = cv2.distanceTransformWithLabels(1 - inner, cv2.DIST_L2, 5, labelType=cv2.DIST_LABEL_PIXEL)
    colors = np.zeros((int(nearest.max()) + 1, 3), np.uint8)
    colors[nearest[inner > 0]] = garment[inner > 0]
    texture = colors[nearest]
    solid = cv2.erode(solid, np.ones((3, 3), np.uint8)).astype(np.float32)
    cloth, alpha = None, np.zeros((h, w), np.float32)
    for name, on_person, on_flat in parts:
        if lower:
            region = xs < g["crotch"][0] + 2 if name == "left" else xs >= g["crotch"][0] - 2
        elif name == "torso":  # reaches under the sleeves so no crack opens at the armhole
            (left, _, left_pit), (right, _, right_pit) = g["sides"]
            under = 0.10 * g["chest"]
            region = xs >= left - np.where(ys < left_pit, under, 3)
            region = region & (xs <= right + np.where(ys < right_pit, under, 3))
        else:
            region = xs < g["sides"][0][0] + 1 if name == "left" else xs > g["sides"][1][0] - 1
        maps = _bend(on_person, on_flat, (h, w))
        a = cv2.remap(solid * region, *maps, cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT)
        part = cv2.remap(texture, *maps, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE).astype(np.float32)
        cloth = part if cloth is None else cloth * (1 - a[..., None]) + part * a[..., None]
        alpha = 1 - (1 - alpha) * (1 - a)

    if not lower:  # a narrow slit between sleeve and body is cloth, not backdrop
        covered = (alpha > 0.5).astype(np.float32)
        closed = cv2.morphologyEx(covered, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (25, 25)))
        slit = (closed > 0) & (covered == 0) & (ys < min((line[0][1] for line in bare_arms), default=h))
        weight = np.maximum(cv2.blur(covered, (31, 31)), 1e-3)[..., None]
        nearby = cv2.blur(cloth * covered[..., None], (31, 31)) / weight
        cloth[slit], alpha[slit] = nearby[slit], 1

    # In front of the garment: the head, and whatever it tucks into or under
    keep = parse == _HAIR
    if lower:
        keep |= np.isin(parse, _TOP + _ARMS)
    else:
        near_old = cv2.dilate(np.isin(parse, _TOP).astype(np.uint8), np.ones((9, 9), np.uint8)) > 0
        keep |= np.isin(parse, _BOTTOM) | ((parse == _FACE) & ~near_old)

    # Below it: the person without the old clothes. Bare arms get skin, everything else the backdrop
    old = np.isin(parse, _BOTTOM + _LEGS if lower else _TOP).astype(np.uint8)
    old = cv2.dilate(old, np.ones((9, 9), np.uint8)) > 0
    old &= (mask > 127) & ~np.isin(parse, (_HAIR, _FACE) + (_TOP if lower else _BOTTOM))
    small = cv2.resize(person, (w // 4, h // 4), interpolation=cv2.INTER_AREA)
    body = cv2.dilate((parse != 0).astype(np.uint8), np.ones((9, 9), np.uint8))
    body = cv2.resize(body, (w // 4, h // 4), interpolation=cv2.INTER_NEAREST)
    backdrop = cv2.resize(cv2.inpaint(small, body, 3, cv2.INPAINT_TELEA), (w, h), interpolation=cv2.INTER_LINEAR)
    below = np.where(old[..., None], backdrop, person).astype(np.float32)
    own_arms = np.isin(parse, _ARMS)
    skin = own_arms if own_arms.sum() > 200 else parse == _FACE
    if bare_arms and skin.any():
        arms, thickness = np.zeros((h, w), np.uint8), max(2, int(0.2 * abs(pose[11][0] - pose[12][0])))
        for line in bare_arms:
            cv2.polylines(arms, [np.rint(line).astype(np.int32)], False, 1, thickness)
        below[(arms > 0) & old] = np.median(person[skin], axis=0)

    alpha = cv2.GaussianBlur(alpha, (0, 0), 0.8) * (mask > 127) * ~keep
    worn = np.isin(parse, _BOTTOM if lower else _TOP)
    # Nothing worn there to replace (a dress, a bare chest), or it is much larger than the new garment
    if not worn.any() or (alpha > 0.5)[worn].mean() < (0.55 if lower else 0.60):
        return None
    picture = np.clip(below * (1 - alpha[..., None]) + cloth * alpha[..., None], 0, 255).astype(np.uint8)
    if not bare_arms:
        return picture, mask
    # Only the arms: an outline drawn tight around the old clothes would show through the new ones
    touched = cv2.dilate(((alpha > 0.1) | old).astype(np.uint8), np.ones((17, 17), np.uint8)) > 0
    bare = (own_arms & ~touched).astype(np.uint8)
    around = cv2.dilate(bare, np.ones((41, 41), np.uint8)) > 0
    return picture, np.where(around & ~touched, 0, mask).astype(np.uint8)
