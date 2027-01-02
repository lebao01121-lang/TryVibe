#!/usr/bin/env python3
"""
TryVibe Stage B2 — Procedural 3D Male Studio Avatar (178cm · 70kg) & Multi-Layer Zero-Clipping
Garment/Accessory glTF 2.0 (.glb) Generator for Blender 4.2 LTS (Apple Silicon arm64).

Coordinate Contract (exported with `export_yup=True` + baked identity transforms at (0,0,0)):
  - Blender Z [0.000 .. 1.780] -> glTF/Three.js +Y [0.000 .. 1.780] (soles at y = 0.000, crown at y = 1.780)
  - Blender -Y (front)         -> glTF/Three.js +Z (avatar faces +Z toward camera)
  - Blender +X (left arm)      -> glTF/Three.js +X (avatar's left hand is +X, right hand is -X)

 Strict Concentric Layer Offsets (0.0 mm inter-layer penetration at 0°, 45°, 180°, 360°):
  - Skin: 0.0 mm | SOCKS: +1.8 mm | TOP: +3.2 mm (tucked to +2.2 mm at waist)
  - BOTTOM: +5.6 mm | BELT: +7.4 mm | OUTERWEAR: +9.8 mm (open front V) | BAG STRAPS: +13.0 mm
"""
import json
import math
import os
import pathlib
import re
import sys

import bmesh
import bpy
from mathutils import Vector
from mathutils.kdtree import KDTree


def parse_plan_path() -> pathlib.Path:
    argv = sys.argv
    if "--" in argv:
        args = argv[argv.index("--") + 1 :]
        if args:
            return pathlib.Path(args[0]).resolve()
    raise RuntimeError("Expected `-- <path/to/bake_plan.json>`")


def lerp(a: float, b: float, t: float) -> float:
    return a + (b - a) * max(0.0, min(1.0, t))


def smoothstep(e0: float, e1: float, x: float) -> float:
    if abs(e1 - e0) < 1e-8:
        return 1.0 if x >= e1 else 0.0
    t = max(0.0, min(1.0, (x - e0) / (e1 - e0)))
    return t * t * (3.0 - 2.0 * t)


def eval_profile(keyframes: list[tuple[float, ...]], z: float) -> tuple[float, ...]:
    if z <= keyframes[0][0]:
        return keyframes[0][1:]
    if z >= keyframes[-1][0]:
        return keyframes[-1][1:]
    for i in range(len(keyframes) - 1):
        z0, z1 = keyframes[i][0], keyframes[i + 1][0]
        if z0 <= z <= z1:
            t = smoothstep(z0, z1, z)
            return tuple(lerp(keyframes[i][k], keyframes[i + 1][k], t) for k in range(1, len(keyframes[i])))
    return keyframes[-1][1:]


# ==============================================================================
# Canonical 178 cm · 70 kg Male Anatomical Parametric Skeleton (Blender Z-up, -Y front)
# ==============================================================================
# (z, rx_half_width, ry_front, ry_back, cy_center)
TORSO_PROFILE = [
    (0.848, 0.163, 0.104, 0.118, 0.005),  # lower pelvis / crotch bridge (matches outer thigh width -> 0 hip step!)
    (0.900, 0.167, 0.109, 0.126, 0.006),  # hip / glute peak
    (0.955, 0.166, 0.110, 0.122, 0.004),  # upper hip
    (1.035, 0.151, 0.102, 0.105, 0.000),  # natural waist / belt line (y ~ 1.035m)
    (1.130, 0.160, 0.110, 0.109, -0.002), # lower ribs
    (1.240, 0.178, 0.122, 0.116, -0.004), # mid chest
    (1.320, 0.192, 0.126, 0.118, -0.004), # pectoral / lat line
    (1.395, 0.210, 0.112, 0.110, 0.000),  # axillary / upper chest
    (1.445, 0.204, 0.098, 0.100, 0.002),  # deltoid shoulder crown
    (1.482, 0.132, 0.074, 0.078, 0.001),  # trapezius slope
    (1.508, 0.064, 0.060, 0.062, -0.003), # neck base
    (1.555, 0.055, 0.055, 0.056, -0.008), # mid-upper neck
    (1.585, 0.053, 0.053, 0.054, -0.010), # head anchor inside jaw
]

# Leg profile: (z, cx_abs, cy, rx, ry)
LEG_PROFILE = [
    (0.035, 0.096, 0.008, 0.041, 0.046),  # lower ankle / malleolus
    (0.085, 0.096, 0.010, 0.042, 0.045),  # ankle narrowest
    (0.180, 0.096, 0.012, 0.049, 0.052),  # lower calf
    (0.295, 0.095, 0.016, 0.057, 0.062),  # gastrocnemius calf peak
    (0.410, 0.094, 0.010, 0.053, 0.056),  # below knee
    (0.495, 0.093, 0.003, 0.055, 0.057),  # knee joint
    (0.600, 0.092, 0.002, 0.066, 0.070),  # lower thigh
    (0.725, 0.089, 0.003, 0.076, 0.085),  # mid-upper thigh
    (0.825, 0.084, 0.005, 0.083, 0.099),  # sub-gluteal / upper thigh
    (0.895, 0.080, 0.006, 0.086, 0.108),  # seamless hip/glute join (cx+rx=0.166 matches TORSO_PROFILE rx=0.167!)
    (0.950, 0.074, 0.005, 0.076, 0.094),  # smooth upper-hip inward tuck inside pelvis block
]

# Relaxed A-pose arm centerline (t in [0..1]: 0=shoulder root, 0.46=elbow, 0.88=wrist, 1.0=fingertip)
# Note wrist at |x| = 0.318 gives > 11 cm clearance from hip/waist (|x| = 0.166) for bags & cuffs!
ARM_KEYFRAMES = [
    (0.00, 0.146, 0.002, 1.392, 0.043, 0.045),  # shoulder root tucked cleanly inside torso shoulder dome (0 horn!)
    (0.11, 0.206, 0.004, 1.392, 0.050, 0.052),  # deltoid cap flush with shoulder crown
    (0.28, 0.246, 0.009, 1.275, 0.047, 0.049),  # mid bicep
    (0.46, 0.274, 0.014, 1.150, 0.042, 0.043),  # elbow
    (0.66, 0.298, 0.000, 1.025, 0.038, 0.040),  # mid forearm
    (0.88, 0.318, -0.016, 0.905, 0.029, 0.034), # wrist
    (0.94, 0.323, -0.020, 0.855, 0.022, 0.041), # palm
    (1.00, 0.322, -0.022, 0.792, 0.015, 0.032), # fingertips
]


def torso_point(z: float, theta: float, dr: float = 0.0, front_open_half_w: float = 0.0) -> tuple[float, float, float]:
    """
    theta in [0, 2*pi): theta=0 is +X (left), pi/2 is +Y (back), pi is -X (right), 3*pi/2 (-pi/2) is -Y (front).
    """
    rx, ry_f, ry_b, cy = eval_profile(TORSO_PROFILE, z)
    cs, sn = math.cos(theta), math.sin(theta)
    ry = ry_b if sn >= 0.0 else ry_f
    # Subtle anatomical chest/back sculpting (pectoral fullness & spine contour, softened on outer layers)
    sculpt_scale = max(0.25, 1.0 - dr * 45.0)
    pec = 0.0
    if 1.18 <= z <= 1.39 and sn < 0.0:
        pec_z = math.sin(math.pi * (z - 1.18) / 0.21)
        pec = 0.007 * sculpt_scale * pec_z * (abs(cs) ** 0.7) * (-sn)
    spine = 0.0
    if 1.02 <= z <= 1.44 and sn > 0.5:
        spine = -0.005 * sculpt_scale * ((sn - 0.5) / 0.5) ** 2
    glute = 0.0
    if 0.86 <= z <= 0.99 and sn > 0.15:
        glute = 0.008 * sculpt_scale * math.sin(math.pi * (z - 0.86) / 0.13) * (abs(cs) ** 0.6) * sn

    x = (rx + dr) * cs
    y = cy + (ry + dr + pec + spine + glute) * sn
    return (x, y, z)


def torso_surface_offset(z: float, theta: float, offset_m: float) -> tuple[float, float, float]:
    """Offsets (x, y, z) along the true 3D outward surface normal (including vertical lift over shoulder slope)."""
    p0 = Vector(torso_point(z, theta, dr=0.0))
    d_th = Vector(torso_point(z, (theta + 0.025) % (2.0 * math.pi), dr=0.0)) - Vector(
        torso_point(z, (theta - 0.025) % (2.0 * math.pi), dr=0.0)
    )
    z_lo, z_hi = max(0.855, z - 0.012), min(1.560, z + 0.012)
    d_z = Vector(torso_point(z_hi, theta, dr=0.0)) - Vector(torso_point(z_lo, theta, dr=0.0))
    nrm = d_th.cross(d_z)
    nrm = nrm.normalized() if nrm.length > 1e-8 else Vector((math.cos(theta), math.sin(theta), 0.0))
    p = p0 + nrm * offset_m
    return (p.x, p.y, p.z)


def side_theta(side: int, front_back_alpha: float) -> float:
    """alpha=-pi/2 is front (-Y), alpha=0 is outer shoulder/hip (side * +X), alpha=+pi/2 is back (+Y)."""
    return math.atan2(math.sin(front_back_alpha), side * math.cos(front_back_alpha)) % (2.0 * math.pi)


def pelvis_saddle_ring(z: float, n_u: int, dr: float) -> list[tuple[float, float, float]]:
    """Tapers lower pelvis (z=0.856..0.918) smoothly into a rounded crotch arch inside the merged upper thighs (0 shelf!)."""
    saddle_t = 1.0 - smoothstep(0.856, 0.918, z)
    ring = []
    for k in range(n_u):
        th = (2.0 * math.pi * k) / n_u
        x, y, zz = torso_point(z, th, dr=dr)
        x *= lerp(1.0, 0.36, saddle_t)
        y = lerp(y, 0.006 + (y - 0.006) * 0.54, saddle_t)
        ring.append((x, y, zz))
    return ring


def leg_point(z: float, theta: float, side: int, dr: float = 0.0, leg_scale: float = 1.0, front_crease: float = 0.0) -> tuple[float, float, float]:
    """side: +1 for left leg (+X), -1 for right leg (-X)."""
    cx_abs, cy, rx, ry = eval_profile(LEG_PROFILE, z)
    # Taper leg_scale smoothly to 1.0 near hip/waist so hip join always matches waist offset!
    w_hip = 1.0 - smoothstep(0.70, 0.895, z)
    eff_rx = rx * lerp(1.0, leg_scale, w_hip) + dr
    eff_ry = ry * lerp(1.0, leg_scale, w_hip) + dr
    cs, sn = math.cos(theta), math.sin(theta)
    # Anatomical glute fullness on upper-back thigh (z >= 0.75, sn > 0) so rear seat flows with zero step
    glute_leg = 0.016 * smoothstep(0.75, 0.895, z) * (1.0 - smoothstep(0.91, 0.955, z)) * max(0.0, sn)
    crease = 0.0
    if front_crease > 0.0 and sn < -0.7:
        crease = -front_crease * ((-sn - 0.7) / 0.3) ** 2
    x = side * cx_abs + eff_rx * cs
    y = cy + (eff_ry + glute_leg) * sn + crease
    return (x, y, z)


def arm_frame(t: float, side: int) -> tuple[Vector, Vector, Vector, float, float]:
    cx_abs, cy, cz, rx, ry = eval_profile(ARM_KEYFRAMES, t)
    dt = 0.02
    t0, t1 = max(0.0, t - dt), min(1.0, t + dt)
    x0, y0, z0, _, _ = eval_profile(ARM_KEYFRAMES, t0)
    x1, y1, z1, _, _ = eval_profile(ARM_KEYFRAMES, t1)
    center = Vector((side * cx_abs, cy, cz))
    tangent = (Vector((side * x1, y1, z1)) - Vector((side * x0, y0, z0))).normalized()
    # Local frame: u1 points roughly outward/forward-normal, u2 points forward (-Y)
    fwd = Vector((0.0, 1.0, 0.0))
    u1 = tangent.cross(fwd).normalized()
    u2 = u1.cross(tangent).normalized()
    return center, u1, u2, rx, ry


def arm_point(t: float, phi: float, side: int, dr: float = 0.0, sleeve_flare: float = 1.0) -> tuple[float, float, float]:
    center, u1, u2, rx, ry = arm_frame(t, side)
    sh_blend = smoothstep(0.10, 0.28, t)
    sc = lerp(1.0, sleeve_flare, sh_blend)
    p = center + u1 * ((rx * sc + dr) * math.cos(phi)) + u2 * ((ry * sc + dr) * math.sin(phi))
    return (p.x, p.y, p.z)


# ==============================================================================
# Clean BMesh Lofting & UV Helpers
# ==============================================================================
def build_loft_object(
    name: str,
    rings: list[list[tuple[float, float, float]]],
    closed_u: bool = True,
    cap_start: bool = False,
    cap_end: bool = False,
    uv_tile_u: float = 2.0,
    uv_tile_v: float = 2.0,
    subdiv_levels: int = 1,
    solidify_thickness: float = 0.0,
) -> bpy.types.Object:
    bm = bmesh.new()
    uv_layer = bm.loops.layers.uv.new("UVMap")
    n_v = len(rings)
    n_u = len(rings[0])
    vert_grid: list[list[bmesh.types.BMVert]] = []
    for r_idx, ring in enumerate(rings):
        row = [bm.verts.new(co) for co in ring]
        vert_grid.append(row)
    bm.verts.ensure_lookup_table()

    u_Limit = n_u if closed_u else (n_u - 1)
    for j in range(n_v - 1):
        v0 = (j / max(1, n_v - 1)) * uv_tile_v
        v1 = ((j + 1) / max(1, n_v - 1)) * uv_tile_v
        for i in range(u_Limit):
            i_next = (i + 1) % n_u
            u0 = (i / max(1, u_Limit)) * uv_tile_u
            u1 = ((i + 1) / max(1, u_Limit)) * uv_tile_u
            try:
                f = bm.faces.new((vert_grid[j][i], vert_grid[j][i_next], vert_grid[j + 1][i_next], vert_grid[j + 1][i]))
                f.loops[0][uv_layer].uv = (u0, v0)
                f.loops[1][uv_layer].uv = (u1, v0)
                f.loops[2][uv_layer].uv = (u1, v1)
                f.loops[3][uv_layer].uv = (u0, v1)
            except ValueError:
                pass

    if closed_u and cap_start and n_u >= 3:
        cx = sum(v.co.x for v in vert_grid[0]) / n_u
        cy = sum(v.co.y for v in vert_grid[0]) / n_u
        cz = sum(v.co.z for v in vert_grid[0]) / n_u
        vc = bm.verts.new((cx, cy, cz))
        for i in range(n_u):
            i_next = (i + 1) % n_u
            try:
                f = bm.faces.new((vert_grid[0][i_next], vert_grid[0][i], vc))
                for lp in f.loops:
                    lp[uv_layer].uv = (0.5, 0.0)
            except ValueError:
                pass

    if closed_u and cap_end and n_u >= 3:
        cx = sum(v.co.x for v in vert_grid[-1]) / n_u
        cy = sum(v.co.y for v in vert_grid[-1]) / n_u
        cz = sum(v.co.z for v in vert_grid[-1]) / n_u
        vc = bm.verts.new((cx, cy, cz))
        for i in range(n_u):
            i_next = (i + 1) % n_u
            try:
                f = bm.faces.new((vert_grid[-1][i], vert_grid[-1][i_next], vc))
                for lp in f.loops:
                    lp[uv_layer].uv = (0.5, 1.0)
            except ValueError:
                pass

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    mesh = bpy.data.meshes.new(name + "_Mesh")
    bm.to_mesh(mesh)
    bm.free()

    for poly in mesh.polygons:
        poly.use_smooth = True

    obj = bpy.data.objects.new(name, mesh)
    bpy.context.collection.objects.link(obj)

    if solidify_thickness > 0.0:
        sol = obj.modifiers.new(name="Solidify", type="SOLIDIFY")
        sol.thickness = solidify_thickness
        sol.offset = 1.0  # strictly outward (+normal) so inner face never penetrates underlying layer!
        sol.use_rim = True

    if subdiv_levels > 0:
        sub = obj.modifiers.new(name="Subsurf", type="SUBSURF")
        sub.levels = subdiv_levels
        sub.render_levels = subdiv_levels

    return obj


def make_pbr_material(
    name: str,
    rgba: tuple[float, float, float, float] = (0.8, 0.8, 0.8, 1.0),
    roughness: float = 0.65,
    metallic: float = 0.0,
    texture_path: str | None = None,
) -> bpy.types.Material:
    mat = bpy.data.materials.new(name=name)
    mat.use_nodes = True
    mat.use_backface_culling = False
    nodes = mat.node_tree.nodes
    links = mat.node_tree.links
    bsdf = nodes.get("Principled BSDF")
    bsdf.inputs["Base Color"].default_value = rgba
    bsdf.inputs["Roughness"].default_value = roughness
    bsdf.inputs["Metallic"].default_value = metallic
    if "Sheen Weight" in bsdf.inputs and metallic < 0.2 and roughness > 0.5:
        bsdf.inputs["Sheen Weight"].default_value = 0.18

    if texture_path and os.path.isfile(texture_path):
        tex_node = nodes.new("ShaderNodeTexImage")
        img = bpy.data.images.load(texture_path, check_existing=True)
        tex_node.image = img
        links.new(tex_node.outputs["Color"], bsdf.inputs["Base Color"])
    return mat


# ==============================================================================
# Arm Rig (Mixamo bone names, so the live mirror and the 3D preview can bend sleeves with the customer's arms)
# ==============================================================================
SHOULDER_T, ELBOW_T, WRIST_T = 0.08, 0.46, 0.88  # joints on the ARM_KEYFRAMES centerline
HIP_JOINT_Z = 0.925
ARM_PART_NAME = re.compile(r"(?:Sleeve|Cuff|Arm|Thumb)_(-?1)$")


def bind_to_arm_bones(obj: bpy.types.Object) -> None:
    """Sleeves and arms follow the arm centerline, every other part stays still on the hips bone."""
    hips = obj.vertex_groups.new(name="Hips")
    arm_part = ARM_PART_NAME.search(obj.name)
    if not arm_part:
        hips.add(range(len(obj.data.vertices)), 1.0, "REPLACE")
        return
    side = int(arm_part[1])
    prefix = "Left" if side > 0 else "Right"
    upper = obj.vertex_groups.new(name=f"{prefix}Arm")
    fore = obj.vertex_groups.new(name=f"{prefix}ForeArm")
    centerline = KDTree(201)
    for i in range(201):
        centerline.insert(arm_frame(i / 200.0, side)[0], i)
    centerline.balance()
    for v in obj.data.vertices:
        t = centerline.find(v.co)[1] / 200.0
        on_arm = smoothstep(0.02, 0.11, t)
        on_fore = smoothstep(ELBOW_T - 0.06, ELBOW_T + 0.06, t)
        for group, weight in ((hips, 1.0 - on_arm), (upper, on_arm * (1.0 - on_fore)), (fore, on_arm * on_fore)):
            if weight > 0.0:
                group.add([v.index], weight, "REPLACE")


def build_arm_rig() -> bpy.types.Object:
    rig = bpy.data.objects.new("ArmRig", bpy.data.armatures.new("ArmRig"))
    bpy.context.collection.objects.link(rig)
    bpy.context.view_layer.objects.active = rig
    bpy.ops.object.mode_set(mode="EDIT")
    bones = rig.data.edit_bones
    hips = bones.new("Hips")
    hips.head, hips.tail = (0.0, 0.0, HIP_JOINT_Z), (0.0, 0.0, ARM_KEYFRAMES[0][3])
    for side, prefix in ((1, "Left"), (-1, "Right")):
        shoulder, elbow, wrist = (arm_frame(t, side)[0] for t in (SHOULDER_T, ELBOW_T, WRIST_T))
        fingertip = arm_frame(1.0, side)[0]
        parent = hips
        for part, head, tail in (("Arm", shoulder, elbow), ("ForeArm", elbow, wrist), ("Hand", wrist, fingertip)):
            bone = bones.new(prefix + part)
            bone.head, bone.tail, bone.parent = head, tail, parent
            parent = bone
    bpy.ops.object.mode_set(mode="OBJECT")
    return rig


def finalize_and_export_glb(
    objects: list[bpy.types.Object],
    out_path: pathlib.Path,
    root_name: str,
    exact_z_span: tuple[float, float] | None = None,
    clamp_floor_zero: bool = False,
    arm_rig: bool = False,
) -> None:
    bpy.ops.object.select_all(action="DESELECT")
    valid = [o for o in objects if o is not None and o.name in bpy.data.objects]
    for o in valid:
        o.select_set(True)
        bpy.context.view_layer.objects.active = o
        for mod in list(o.modifiers):
            bpy.ops.object.modifier_apply(modifier=mod.name)
        if arm_rig:
            bind_to_arm_bones(o)
        o.select_set(False)

    for o in valid:
        o.select_set(True)
    bpy.context.view_layer.objects.active = valid[0]
    if len(valid) > 1:
        bpy.ops.object.join()
    joined = bpy.context.active_object
    joined.name = root_name
    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)

    verts = joined.data.vertices
    if exact_z_span is not None and len(verts) > 0:
        z0_cur = min(v.co.z for v in verts)
        z1_cur = max(v.co.z for v in verts)
        if z1_cur - z0_cur > 1e-4:
            t0, t1 = exact_z_span
            scale_z = (t1 - t0) / (z1_cur - z0_cur)
            for v in verts:
                v.co.z = t0 + (v.co.z - z0_cur) * scale_z
    elif clamp_floor_zero and len(verts) > 0:
        z0_cur = min(v.co.z for v in verts)
        for v in verts:
            v.co.z -= z0_cur
            if v.co.z < 0.003:
                v.co.z = 0.0

    if arm_rig:
        rig = build_arm_rig()
        joined.parent = rig
        joined.modifiers.new(name="ArmRig", type="ARMATURE").object = rig
        joined.select_set(True)
        rig.select_set(True)

    out_path.parent.mkdir(parents=True, exist_ok=True)
    bpy.ops.export_scene.gltf(
        filepath=str(out_path),
        use_selection=True,
        export_format="GLB",
        export_yup=True,
        export_apply=True,
        export_texcoords=True,
        export_normals=True,
        export_materials="EXPORT",
        export_image_format="AUTO",
        # Garment shells sit 1.8-14 mm apart, so keep 14-bit positions (~0.1 mm on a 1.8 m avatar)
        export_draco_mesh_compression_enable=True,
        export_draco_position_quantization=14,
    )


# ==============================================================================
# 1. Canonical Male Studio Avatar (`atelier-male-avatar.glb`, 178 cm · 70 kg)
# ==============================================================================
def build_foot_rings(side: int, dr: float = 0.0, z_floor: float = 0.0, ankle_top: float = 0.082, is_shoe: bool = False) -> list[list[tuple[float, float, float]]]:
    """Builds a sculpted left (+1) or right (-1) foot/shoe from sole z_floor up to ankle_top."""
    cx = side * 0.096
    n_u = 32
    # Foot stretches from heel y=+0.056 to toe y=-0.172 (facing -Y_blender = +Z_gltf)
    profiles = [
        # (z, y_center, rx, ry_half_len, toe_round)
        (z_floor + 0.000, -0.056, 0.046 + dr, 0.114 + dr),
        (z_floor + 0.012, -0.056, 0.048 + dr, 0.117 + dr),
        (z_floor + 0.028, -0.052, 0.047 + dr, 0.114 + dr),
        (z_floor + 0.048, -0.030, 0.044 + dr, 0.088 + dr),
        (min(ankle_top, z_floor + 0.070), -0.002, 0.042 + dr, 0.054 + dr),
        (ankle_top, 0.009, 0.042 + dr, 0.046 + dr),
    ]
    rings = []
    for z, yc, rx, ry in profiles:
        ring = []
        for i in range(n_u):
            th = (2.0 * math.pi * i) / n_u
            cs, sn = math.cos(th), math.sin(th)
            # Anatomical asymmetry: big-toe medial side slightly fuller
            asym = 1.04 if (side * cs < 0 and sn < 0) else 0.97
            # Flatten heel back slightly
            ry_eff = ry * (0.92 if sn > 0 else 1.04)
            if not is_shoe and z > z_floor + 0.035 and sn < -0.2:
                ry_eff *= 0.88
            ring.append((cx + rx * asym * cs, yc + ry_eff * sn, z))
        rings.append(ring)
    return rings


def build_head_and_hair() -> tuple[bpy.types.Object, bpy.types.Object]:
    """Sleek luxury studio mannequin head (chin z=1.552 .. crown z=1.768) + sculpted hair topping at exact z=1.780."""
    n_u = 36
    # (z, rx, ry_front, ry_back, cy)
    head_prof = [
        (1.552, 0.036, 0.044, 0.038, -0.018),  # chin tip
        (1.575, 0.054, 0.068, 0.056, -0.014),  # jawline
        (1.608, 0.066, 0.076, 0.074, -0.010),  # mouth / lower cheek
        (1.642, 0.072, 0.080, 0.086, -0.008),  # cheekbones & nose tip
        (1.668, 0.074, 0.077, 0.092, -0.006),  # sculpted eye socket hollow
        (1.690, 0.075, 0.081, 0.095, -0.006),  # brow ridge
        (1.724, 0.074, 0.077, 0.094, -0.005),  # forehead
        (1.752, 0.062, 0.064, 0.078, -0.003),  # upper cranium
        (1.768, 0.032, 0.034, 0.040, -0.002),  # skull crown
    ]
    rings = []
    for z, rx, ry_f, ry_b, cy in head_prof:
        ring = []
        for i in range(n_u):
            th = (2.0 * math.pi * i) / n_u
            cs, sn = math.cos(th), math.sin(th)
            ry = ry_b if sn >= 0 else ry_f
            # Subtle nose bridge & chin prominence along front centerline (sn ~ -1, cs ~ 0)
            nose = 0.0
            if 1.618 <= z <= 1.682 and sn < -0.82:
                nz = math.sin(math.pi * (z - 1.618) / 0.064) ** 0.7
                nose = 0.012 * nz * ((-sn - 0.82) / 0.18) ** 1.6
            # Subtle sculpted orbital hollow under brow ridge (sleek uniform mannequin finish, 0 plastic eye beads!)
            socket = 0.0
            if 1.652 <= z <= 1.682 and sn < -0.72 and 0.22 <= abs(cs) <= 0.62:
                socket = -0.0035 * math.sin(math.pi * (z - 1.652) / 0.030)
            # Subtle ear protrusion at sides (|cs| > 0.92, z in 1.63..1.685)
            ear = 0.0
            if 1.630 <= z <= 1.685 and abs(cs) > 0.92 and abs(sn) < 0.38:
                ear = 0.008 * math.sin(math.pi * (z - 1.630) / 0.055)
            ring.append(((rx + ear) * cs, cy + (ry + nose + socket) * sn, z))
        rings.append(ring)
    head_obj = build_loft_object("AvatarHead", rings, closed_u=True, cap_start=True, cap_end=True, subdiv_levels=1)

    # Sculpted studio hair cap (back/sides/top, leaving face y < -0.025 below z=1.715 open; top exact z=1.780!)
    hair_prof = [
        (1.625, 0.070, 0.010, 0.084, -0.004),
        (1.665, 0.077, 0.020, 0.097, -0.005),
        (1.708, 0.079, 0.065, 0.100, -0.006),
        (1.732, 0.078, 0.083, 0.098, -0.006),
        (1.762, 0.064, 0.068, 0.080, -0.004),
        (1.780, 0.026, 0.028, 0.032, -0.002),  # exact 1.780 m total height!
    ]
    h_rings = []
    for z, rx, ry_f, ry_b, cy in hair_prof:
        ring = []
        for i in range(n_u):
            th = (2.0 * math.pi * i) / n_u
            cs, sn = math.cos(th), math.sin(th)
            if sn >= 0:
                y = cy + ry_b * sn
                x = rx * cs
            else:
                # Taper hair back behind temples below hairline z=1.716 so face & eyes are 100% clear!
                front_allow = smoothstep(1.695, 1.724, z)
                ry_eff = lerp(-0.015, ry_f, front_allow)
                y = cy + ry_eff * sn
                x = rx * lerp(0.84, 1.0, front_allow) * cs
            ring.append((x, y, z))
        h_rings.append(ring)
    hair_obj = build_loft_object("AvatarHair", h_rings, closed_u=True, cap_start=True, cap_end=True, subdiv_levels=1)
    return head_obj, hair_obj


def export_avatar_glb(out_glb: pathlib.Path) -> None:
    bpy.ops.wm.read_factory_settings(use_empty=True)
    # Linear RGB for warm Vietnamese studio mannequin skin (~sRGB #C2987A) & rich espresso hair (~sRGB #241C17)
    skin_mat = make_pbr_material("AtelierSkinPBR", rgba=(0.53, 0.315, 0.20, 1.0), roughness=0.62, metallic=0.0)
    hair_mat = make_pbr_material("AtelierHairPBR", rgba=(0.018, 0.012, 0.009, 1.0), roughness=0.72, metallic=0.0)
    underwear_mat = make_pbr_material("AtelierBaseBriefPBR", rgba=(0.06, 0.06, 0.065, 1.0), roughness=0.75, metallic=0.0)

    n_u = 40
    # Torso (neck + chest + waist, split brief zone z=0.856..0.965 vs skin torso z=0.960..1.585)
    t_zs = [lerp(0.955, 1.585, i / 30.0) for i in range(31)]
    t_rings = [[torso_point(z, (2.0 * math.pi * k) / n_u, dr=0.0) for k in range(n_u)] for z in t_zs]
    torso_obj = build_loft_object("AvatarTorso", t_rings, cap_start=True, cap_end=True, subdiv_levels=1)
    torso_obj.data.materials.append(skin_mat)

    # Modest studio mannequin brief pelvis (z=0.856..0.968 with smooth saddle arch -> 0 shelf, inside all pants/shorts!)
    b_zs = [lerp(0.856, 0.968, i / 10.0) for i in range(11)]
    b_rings = [pelvis_saddle_ring(z, n_u, dr=0.0004) for z in b_zs]
    brief_obj = build_loft_object("AvatarPelvisBrief", b_rings, cap_start=True, cap_end=True, subdiv_levels=1)
    brief_obj.data.materials.append(underwear_mat)

    parts = [torso_obj, brief_obj]

    # Arms + sculpted hands with smoothly integrated thumb pad (0 crab-claw gap!)
    for side in (-1, 1):
        a_ts = [i / 26.0 for i in range(27)]
        a_rings = [[arm_point(t, (2.0 * math.pi * k) / 28, side, dr=0.0) for k in range(28)] for t in a_ts]
        arm_obj = build_loft_object(f"AvatarArm_{side}", a_rings, cap_start=True, cap_end=True, subdiv_levels=1)
        arm_obj.data.materials.append(skin_mat)
        parts.append(arm_obj)

        th_prof = [
            (0.892, side * 0.317, -0.025, 0.0135),  # root deep inside wrist/thenar pad
            (0.870, side * 0.315, -0.041, 0.0115),  # smooth anterior thenar curve
            (0.848, side * 0.314, -0.050, 0.0092),  # thumb knuckle hugging palm edge
            (0.830, side * 0.315, -0.053, 0.0070),  # rounded thumb tip
        ]
        th_rings = [[(tx + tr * math.cos(2 * math.pi * k / 14), ty + tr * math.sin(2 * math.pi * k / 14), tz) for k in range(14)] for tz, tx, ty, tr in th_prof]
        thumb = build_loft_object(f"AvatarThumb_{side}", th_rings, closed_u=True, cap_start=True, cap_end=True, subdiv_levels=1)
        thumb.data.materials.append(skin_mat)
        parts.append(thumb)

    # Legs + anatomical feet (soles flat on z = 0.000 exact!)
    for side in (-1, 1):
        l_zs = [lerp(0.055, 0.940, i / 28.0) for i in range(29)]
        l_rings = [[leg_point(z, (2.0 * math.pi * k) / 28, side, dr=0.0) for k in range(28)] for z in l_zs]
        leg_obj = build_loft_object(f"AvatarLeg_{side}", l_rings, cap_start=True, cap_end=True, subdiv_levels=1)
        leg_obj.data.materials.append(skin_mat)
        parts.append(leg_obj)

        f_rings = build_foot_rings(side, dr=0.0, z_floor=0.0, ankle_top=0.075, is_shoe=False)
        foot_obj = build_loft_object(f"AvatarFoot_{side}", f_rings, cap_start=True, cap_end=True, subdiv_levels=1)
        foot_obj.data.materials.append(skin_mat)
        parts.append(foot_obj)

    head_obj, hair_obj = build_head_and_hair()
    head_obj.data.materials.append(skin_mat)
    hair_obj.data.materials.append(hair_mat)
    parts.extend([head_obj, hair_obj])

    finalize_and_export_glb(parts, out_glb, "AtelierMaleAvatar", exact_z_span=(0.0, 1.780), arm_rig=True)


# ==============================================================================
# 2. Multi-Layer Garment & Accessory Template Builders (All in World Origin (0,0,0))
# ==============================================================================
def build_collar_ring(z_base: float, z_top: float, dr_base: float, flare: float, open_front_rad: float, mat: bpy.types.Material, name: str) -> bpy.types.Object:
    n_u = 32
    # Start angle & end angle around front (-pi/2 = 3*pi/2 is front -Y)
    # Sweep from (-pi/2 + open_front_rad) around back (+pi/2) to (3*pi/2 - open_front_rad)
    th0 = -0.5 * math.pi + open_front_rad
    th1 = 1.5 * math.pi - open_front_rad
    rings = []
    for k_z, (z, dr) in enumerate([(z_base, dr_base), (0.5 * (z_base + z_top), dr_base + 0.5 * flare), (z_top, dr_base + flare)]):
        ring = []
        for i in range(n_u):
            th = lerp(th0, th1, i / (n_u - 1))
            ring.append(torso_point(z, th % (2.0 * math.pi), dr=dr))
        rings.append(ring)
    obj = build_loft_object(name, rings, closed_u=False, subdiv_levels=1, solidify_thickness=0.0022)
    obj.data.materials.append(mat)
    return obj


def build_top_garment(item: dict, out_glb: pathlib.Path) -> None:
    bpy.ops.wm.read_factory_settings(use_empty=True)
    sub = item["subTemplate"]  # TANK_TOP | TEE_SHORT | POLO_SHORT | SHIRT_SHORT | SHIRT_LONG
    main_mat = make_pbr_material(
        f"Mat_{item['slug']}",
        rgba=tuple(item["primaryRgba"]),
        roughness=float(item["roughness"]),
        metallic=0.0,
        texture_path=item.get("texturePath"),
    )
    trim_mat = make_pbr_material(
        f"Trim_{item['slug']}",
        rgba=tuple(item["accentRgba"]),
        roughness=min(0.85, float(item["roughness"]) + 0.06),
        metallic=0.0,
    )

    n_u = 44
    z_bot = 0.968  # tucked waist zone (covered cleanly by BOTTOM waistband at z=1.040, +5.6mm!)
    z_top = 1.472 if sub == "TANK_TOP" else 1.498
    zs = [lerp(z_bot, z_top, i / 26.0) for i in range(27)]
    rings = []
    for z in zs:
        # Tuck waist offset to +2.2mm below z=1.045 so BOTTOM (+5.6mm) never clips shirt hem!
        tuck = smoothstep(0.968, 1.065, z)
        dr = lerp(0.0022, 0.0034, tuck)
        ring = []
        for i in range(n_u):
            th = (2.0 * math.pi * i) / n_u
            cs, sn = math.cos(th), math.sin(th)
            x, y, zz = torso_point(z, th, dr=dr)
            if sub == "TANK_TOP":
                # Scoop armholes inward above z=1.24 & scoop neckline at front/back above z=1.35
                arm_scoop = smoothstep(1.23, 1.46, z) * (abs(cs) ** 1.4)
                x *= lerp(1.0, 0.56, arm_scoop)
                neck_scoop = smoothstep(1.34, 1.47, z) * (abs(sn) ** 1.8)
                zz -= 0.065 * neck_scoop
            elif sub in ("POLO_SHORT", "SHIRT_SHORT", "SHIRT_LONG") and sn < -0.935 and z > 1.410:
                # Sharp tailored 1-button-undone center V-notch (6 cm wide at neck, full shirt coverage across clavicles!)
                v_dip = smoothstep(1.410, 1.498, z) * ((-sn - 0.935) / 0.065)
                zz -= (0.048 if sub == "POLO_SHORT" else 0.054) * v_dip
            ring.append((x, y, zz))
        rings.append(ring)

    torso_g = build_loft_object("TopTorso", rings, closed_u=True, subdiv_levels=1, solidify_thickness=0.0014)
    torso_g.data.materials.append(main_mat)
    parts = [torso_g]

    # Sleeves for non-tank tops (uncapped flush shoulder root -> 0 oval shoulder imprint!)
    if sub != "TANK_TOP":
        t_end = 0.875 if sub == "SHIRT_LONG" else (0.385 if sub == "SHIRT_SHORT" else 0.355)
        flare = 1.06 if sub == "SHIRT_LONG" else (1.16 if sub == "SHIRT_SHORT" else 1.11)
        n_steps = 22 if sub == "SHIRT_LONG" else 11
        for side in (-1, 1):
            ts = [lerp(0.00, t_end, i / n_steps) for i in range(n_steps + 1)]
            s_rings = []
            for t in ts:
                # Taper long sleeve wrist cuff slightly so outerwear sleeve (+9.8mm) clears it cleanly
                fl_t = lerp(flare, 1.03, smoothstep(0.70, 0.88, t)) if sub == "SHIRT_LONG" else flare
                dr_t = lerp(-0.0025, 0.0034, smoothstep(0.01, 0.14, t))
                s_rings.append([arm_point(t, (2.0 * math.pi * k) / 28, side, dr=dr_t, sleeve_flare=fl_t) for k in range(28)])
            slv = build_loft_object(f"TopSleeve_{side}", s_rings, closed_u=True, cap_start=False, subdiv_levels=1, solidify_thickness=0.0013)
            slv.data.materials.append(main_mat)
            parts.append(slv)

            if sub == "SHIRT_LONG":
                # Structured wrist cuff ring
                cuff_ts = [t_end - 0.045, t_end]
                c_rings = [[arm_point(t, (2.0 * math.pi * k) / 28, side, dr=0.0042, sleeve_flare=1.03) for k in range(28)] for t in cuff_ts]
                cuff = build_loft_object(f"ShirtCuff_{side}", c_rings, closed_u=True, subdiv_levels=1, solidify_thickness=0.0015)
                cuff.data.materials.append(trim_mat)
                parts.append(cuff)

    # Collar & front placket / tank-strap details
    if sub == "TANK_TOP":
        for side in (-1, 1):
            # Compute strap points directly on torso surface (+4.4mm) from buried chest root over trapezius to back
            st_pts = []
            for u_s in [i / 10.0 for i in range(11)]:
                if side == 1:
                    th_s = lerp(-0.33 * math.pi, 0.33 * math.pi, u_s) % (2.0 * math.pi)
                else:
                    th_s = lerp(1.33 * math.pi, 0.67 * math.pi, u_s) % (2.0 * math.pi)
                z_s = lerp(1.305, 1.474, math.sin(math.pi * u_s))
                dr_s = lerp(0.0028, 0.0046, math.sin(math.pi * u_s))
                st_pts.append(torso_point(z_s, th_s, dr=dr_s))
            parts.append(build_tube_along_path(f"TankStrap_{side}", st_pts, 0.018, 0.0038, main_mat, closed_loop=False))
    elif sub == "TEE_SHORT":
        col = build_collar_ring(1.488, 1.508, 0.0035, 0.0010, 0.02, trim_mat, "CrewRibCollar")
        parts.append(col)
    elif sub in ("POLO_SHORT", "SHIRT_SHORT", "SHIRT_LONG"):
        open_rad = 0.21
        col = build_collar_ring(1.486, 1.528, 0.0040, 0.0080, open_rad, trim_mat, "FoldedShirtCollar")
        parts.append(col)
        # Turndown spread-collar wings framing both sides of the open V-notch (dr=+5.8mm, strictly inside outerwear +9.8mm!)
        for side in (-1, 1):
            th_in = (-0.5 * math.pi + side * open_rad) % (2.0 * math.pi)
            th_mid = (-0.5 * math.pi + side * (open_rad + 0.16)) % (2.0 * math.pi)
            th_out = (-0.5 * math.pi + side * (open_rad + 0.34)) % (2.0 * math.pi)
            wing_rings = [
                [torso_point(1.524, th_in, dr=0.0095), torso_point(1.524, th_mid, dr=0.0102), torso_point(1.520, th_out, dr=0.0098)],
                [torso_point(1.486, th_in, dr=0.0058), torso_point(1.472, th_mid, dr=0.0064), torso_point(1.476, th_out, dr=0.0062)],
                [torso_point(1.448, th_in, dr=0.0052), torso_point(1.444, th_mid, dr=0.0058), torso_point(1.458, th_out, dr=0.0054)],
            ]
            wing = build_loft_object(f"CollarWing_{side}", wing_rings, closed_u=False, subdiv_levels=1, solidify_thickness=0.0016)
            wing.data.materials.append(trim_mat)
            parts.append(wing)
        # Raised front center placket strip meeting exact base of open V-notch!
        pl_z0 = 1.310 if sub == "POLO_SHORT" else 1.055
        pl_z1 = 1.450 if sub == "POLO_SHORT" else 1.444
        pl_zs = [lerp(pl_z0, pl_z1, i / 12.0) for i in range(13)]
        pl_rings = []
        for pz in pl_zs:
            row = []
            for th in (-0.5 * math.pi - 0.09, -0.5 * math.pi, -0.5 * math.pi + 0.09):
                row.append(torso_point(pz, th % (2.0 * math.pi), dr=0.0048))
            pl_rings.append(row)
        placket = build_loft_object("FrontPlacket", pl_rings, closed_u=False, subdiv_levels=0, solidify_thickness=0.0015)
        placket.data.materials.append(trim_mat)
        parts.append(placket)

    # Without sleeves there is nothing to bend, and the thin-strap shape misleads as a preview on a photo
    finalize_and_export_glb(parts, out_glb, f"Top_{item['slug']}", arm_rig=sub != "TANK_TOP")


def build_bottom_garment(item: dict, out_glb: pathlib.Path) -> None:
    bpy.ops.wm.read_factory_settings(use_empty=True)
    sub = item["subTemplate"]  # SHORTS | TROUSER_TAILORED | CARGO_PANTS | JOGGER_PANTS | JEANS_KAKI_LONG
    leg_scale = float(item.get("legScale", 1.05))
    main_mat = make_pbr_material(
        f"Mat_{item['slug']}",
        rgba=tuple(item["primaryRgba"]),
        roughness=float(item["roughness"]),
        metallic=0.0,
        texture_path=item.get("texturePath"),
    )
    trim_mat = make_pbr_material(
        f"Trim_{item['slug']}",
        rgba=tuple(item["accentRgba"]),
        roughness=min(0.88, float(item["roughness"]) + 0.05),
        metallic=0.0,
    )

    n_u = 42
    # Watertight pelvis + both legs unified via OpenVDB Voxel Remesh + hip-band Smooth -> 100% seamless bifurcated trousers/shorts (0 hip joint crease!)
    p_zs = [lerp(0.854, 1.040, i / 14.0) for i in range(15)]
    p_rings = [pelvis_saddle_ring(z, n_u, dr=0.0068) for z in p_zs]
    pelvis_g = build_loft_object("BottomPelvis", p_rings, closed_u=True, cap_start=True, cap_end=True, subdiv_levels=1)

    z_hem = 0.505 if sub == "SHORTS" else 0.082
    n_l = 16 if sub == "SHORTS" else 28
    crease = 0.0045 if sub == "TROUSER_TAILORED" else 0.0

    leg_objs = []
    cargo_pockets = []
    for side in (-1, 1):
        l_zs = [lerp(z_hem, 0.958, i / n_l) for i in range(n_l + 1)]
        l_rings = []
        for z in l_zs:
            sc = leg_scale
            dr = 0.0068
            if sub == "JOGGER_PANTS" and z < 0.145:
                sc = lerp(1.01, leg_scale, smoothstep(0.082, 0.145, z))
                dr = lerp(0.0046, 0.0068, smoothstep(0.082, 0.145, z))
            elif sub == "SHORTS":
                sc = max(1.10, leg_scale)
                dr = 0.0070
            if z > 0.905:
                t_in = smoothstep(0.905, 0.958, z)
                sc = lerp(sc, 0.90, t_in)
                dr = lerp(dr, 0.0035, t_in)
            l_rings.append([leg_point(z, (2.0 * math.pi * k) / 32, side, dr=dr, leg_scale=sc, front_crease=crease) for k in range(32)])
        leg_g = build_loft_object(f"BottomLeg_{side}", l_rings, closed_u=True, cap_start=True, cap_end=True, subdiv_levels=1)
        leg_objs.append(leg_g)

        if sub == "CARGO_PANTS":
            pk_zs = [0.575, 0.640, 0.705]
            pk_ths = [-0.36, 0.0, 0.36] if side == 1 else [math.pi - 0.36, math.pi, math.pi + 0.36]
            pk_rings = [[leg_point(pz, th, side, dr=0.0115, leg_scale=leg_scale) for th in pk_ths] for pz in pk_zs]
            pkt = build_loft_object(f"CargoPocket_{side}", pk_rings, closed_u=False, subdiv_levels=0, solidify_thickness=0.0045)
            pkt.data.materials.append(trim_mat)
            cargo_pockets.append(pkt)

    # Apply Subsurf on closed volumes, join into 1 mesh, OpenVDB Voxel Remesh (7.5mm) + localized hip Smooth + Decimate + vertical-warp Box UVs
    bpy.ops.object.select_all(action="DESELECT")
    for o in [pelvis_g, *leg_objs]:
        o.select_set(True)
        bpy.context.view_layer.objects.active = o
        for mod in list(o.modifiers):
            bpy.ops.object.modifier_apply(modifier=mod.name)
    bpy.context.view_layer.objects.active = pelvis_g
    bpy.ops.object.join()
    unified = bpy.context.active_object
    unified.name = "BottomBody"

    rem = unified.modifiers.new(name="VoxelUnion", type="REMESH")
    rem.mode = "VOXEL"
    rem.voxel_size = 0.0075
    rem.use_smooth_shade = True
    bpy.ops.object.modifier_apply(modifier=rem.name)

    vg = unified.vertex_groups.new(name="HipBlendZone")
    for v in unified.data.vertices:
        w = smoothstep(0.75, 0.83, v.co.z) * (1.0 - smoothstep(0.97, 1.025, v.co.z))
        if w > 0.01:
            vg.add([v.index], w, "REPLACE")
    sm = unified.modifiers.new(name="HipSmooth", type="SMOOTH")
    sm.factor = 0.65
    sm.iterations = 14
    sm.vertex_group = vg.name
    bpy.ops.object.modifier_apply(modifier=sm.name)

    dec = unified.modifiers.new(name="CleanDecimate", type="DECIMATE")
    dec.ratio = 0.42
    bpy.ops.object.modifier_apply(modifier=dec.name)

    # Seamless vertical-grain textile box UV projection (zero crotch/hip UV seam!)
    umesh = unified.data
    uv_layer = umesh.uv_layers.active or umesh.uv_layers.new(name="UVMap")
    uv_scale = 4.5
    for poly in umesh.polygons:
        use_xz = abs(poly.normal.y) >= abs(poly.normal.x)
        for li in poly.loop_indices:
            co = umesh.vertices[umesh.loops[li].vertex_index].co
            uv_layer.data[li].uv = ((co.x if use_xz else co.y) * uv_scale, co.z * uv_scale)
        poly.use_smooth = True
    unified.data.materials.append(main_mat)

    # Structured waistband band (z = 1.012 .. 1.045 at +6.6 mm, inside BELT +7.4 mm & OUTERWEAR +9.8 mm!)
    wb_zs = [1.012, 1.028, 1.045]
    wb_rings = [[torso_point(z, (2.0 * math.pi * k) / n_u, dr=0.0066) for k in range(n_u)] for z in wb_zs]
    wb_obj = build_loft_object("BottomWaistband", wb_rings, closed_u=True, subdiv_levels=1, solidify_thickness=0.0014)
    wb_obj.data.materials.append(trim_mat)
    parts = [unified, wb_obj, *cargo_pockets]

    finalize_and_export_glb(parts, out_glb, f"Bottom_{item['slug']}")


def build_outerwear_garment(item: dict, out_glb: pathlib.Path) -> None:
    """
    Open-front (+9.8 mm offset) Blazer / Bomber / Hoodie so inner TOP + Waistband are visible from 0° & 45°
    with ZERO clipping at 0°, 45°, or 180°!
    """
    bpy.ops.wm.read_factory_settings(use_empty=True)
    sub = item["subTemplate"]  # BLAZER | BOMBER_COLLAR | HOODIE_WIND
    main_mat = make_pbr_material(
        f"Mat_{item['slug']}",
        rgba=tuple(item["primaryRgba"]),
        roughness=float(item["roughness"]),
        metallic=0.0,
        texture_path=item.get("texturePath"),
    )
    trim_mat = make_pbr_material(
        f"Trim_{item['slug']}",
        rgba=tuple(item["accentRgba"]),
        roughness=min(0.88, float(item["roughness"]) + 0.05),
        metallic=0.0,
    )

    n_u = 42
    z_bot = 0.905 if sub == "BLAZER" else 0.948
    z_top = 1.498
    zs = [lerp(z_bot, z_top, i / 24.0) for i in range(25)]
    rings = []
    for z in zs:
        # Open front channel around -pi/2 (front -Y): blazer widens into V-lapel above z=1.12!
        if sub == "BLAZER":
            open_ang = lerp(0.24, 0.56, smoothstep(1.06, 1.48, z))
        else:
            open_ang = lerp(0.26, 0.36, smoothstep(1.22, 1.49, z))
        th0 = -0.5 * math.pi + open_ang
        th1 = 1.5 * math.pi - open_ang
        dr = 0.0098
        ring = []
        for i in range(n_u):
            th = lerp(th0, th1, i / (n_u - 1)) % (2.0 * math.pi)
            ring.append(torso_point(z, th, dr=dr))
        rings.append(ring)

    body_obj = build_loft_object("OuterBody", rings, closed_u=False, subdiv_levels=1, solidify_thickness=0.0024)
    body_obj.data.materials.append(main_mat)
    parts = [body_obj]

    # Full outerwear sleeves (+9.8 mm, uncapped flush shoulder root -> 0 oval shoulder imprint!)
    for side in (-1, 1):
        ts = [lerp(0.00, 0.895, i / 22.0) for i in range(23)]
        s_rings = []
        for t in ts:
            fl = lerp(1.12, 1.07, smoothstep(0.65, 0.895, t))
            dr_t = lerp(0.0040, 0.0098, smoothstep(0.01, 0.14, t))
            s_rings.append([arm_point(t, (2.0 * math.pi * k) / 28, side, dr=dr_t, sleeve_flare=fl) for k in range(28)])
        slv = build_loft_object(f"OuterSleeve_{side}", s_rings, closed_u=True, cap_start=False, subdiv_levels=1, solidify_thickness=0.0020)
        slv.data.materials.append(main_mat)
        parts.append(slv)

    if sub == "BLAZER":
        # Sculpted notched blazer lapels along both open V edges
        for side in (-1, 1):
            lp_zs = [lerp(1.10, 1.49, i / 12.0) for i in range(13)]
            lp_rings = []
            for lz in lp_zs:
                oa = lerp(0.24, 0.56, smoothstep(1.06, 1.48, lz))
                edge_th = (-0.5 * math.pi + oa) if side == 1 else (1.5 * math.pi - oa)
                w_lap = 0.20 * math.sin(math.pi * (lz - 1.10) / 0.42)
                ths = [edge_th, edge_th + side * w_lap * 0.5, edge_th + side * w_lap]
                lp_rings.append([torso_point(lz, th % (2.0 * math.pi), dr=0.0128) for th in ths])
            lapel = build_loft_object(f"BlazerLapel_{side}", lp_rings, closed_u=False, subdiv_levels=1, solidify_thickness=0.0018)
            lapel.data.materials.append(trim_mat)
            parts.append(lapel)
        col = build_collar_ring(1.485, 1.528, 0.0102, 0.006, 0.54, trim_mat, "BlazerBackCollar")
        parts.append(col)
    elif sub == "HOODIE_WIND":
        # Sculpted 3D draped hood resting behind neck/upper back (z = 1.40 .. 1.585, strictly below HEADWEAR z=1.70!)
        hd_zs = [1.395, 1.445, 1.500, 1.555, 1.585]
        hd_rings = []
        for idx_h, hz in enumerate(hd_zs):
            th0 = 0.08 * math.pi
            th1 = 0.92 * math.pi
            row = []
            for i in range(22):
                th = lerp(th0, th1, i / 21.0)
                x, y, zz = torso_point(min(1.505, hz), th, dr=0.014 + 0.024 * math.sin(math.pi * idx_h / 4.0))
                y += 0.032 * math.sin(math.pi * (i / 21.0)) * (0.4 + 0.6 * (idx_h / 4.0))
                row.append((x * lerp(1.0, 0.72, idx_h / 4.0), y, hz))
            hd_rings.append(row)
        hood = build_loft_object("DrapedHood", hd_rings, closed_u=False, subdiv_levels=1, solidify_thickness=0.0032)
        hood.data.materials.append(trim_mat)
        parts.append(hood)
    else:
        col = build_collar_ring(1.488, 1.535, 0.0102, 0.0085, 0.36, trim_mat, "JacketCollar")
        parts.append(col)

    finalize_and_export_glb(parts, out_glb, f"Outerwear_{item['slug']}", arm_rig=True)


def build_headwear_item(item: dict, out_glb: pathlib.Path) -> None:
    """Snug crown over hair cap (z=1.712..1.804) with visor/brim strictly above eyebrows (z >= 1.706 > 1.688) -> 0% eye occlusion!"""
    bpy.ops.wm.read_factory_settings(use_empty=True)
    sub = item["subTemplate"]  # BASEBALL_CAP | BUCKET_HAT
    main_mat = make_pbr_material(
        f"Mat_{item['slug']}",
        rgba=tuple(item["primaryRgba"]),
        roughness=float(item["roughness"]),
        metallic=0.0,
        texture_path=item.get("texturePath"),
    )
    trim_mat = make_pbr_material(f"Trim_{item['slug']}", rgba=tuple(item["accentRgba"]), roughness=0.72, metallic=0.0)

    n_u = 36
    parts = []
    if sub == "BUCKET_HAT":
        # Flat-top tapered bucket crown (z=1.716..1.804) + 360-deg angled sun brim (z=1.704..1.720, well above eyes z=1.668!)
        prof = [
            (1.705, 0.118, 0.126, 0.132, -0.006),  # outer brim edge (strictly above eyebrows 1.688!)
            (1.720, 0.083, 0.089, 0.104, -0.006),  # brim-crown seam
            (1.762, 0.078, 0.083, 0.096, -0.005),  # mid bucket wall
            (1.798, 0.071, 0.075, 0.086, -0.004),  # flat top rim
            (1.803, 0.022, 0.024, 0.026, -0.003),  # flat crown center
        ]
        rings = []
        for z, rx, ry_f, ry_b, cy in prof:
            ring = []
            for i in range(n_u):
                th = (2.0 * math.pi * i) / n_u
                cs, sn = math.cos(th), math.sin(th)
                ry = ry_b if sn >= 0 else ry_f
                ring.append((rx * cs, cy + ry * sn, z))
            rings.append(ring)
        hat = build_loft_object("BucketHat", rings, closed_u=True, cap_end=True, subdiv_levels=1, solidify_thickness=0.0022)
        hat.data.materials.append(main_mat)
        parts.append(hat)
    else:
        # 6-panel baseball cap dome (z=1.714..1.800) + curved front visor projecting forward at z=1.710..1.728
        dome_prof = [
            (1.714, 0.082, 0.087, 0.103, -0.006),
            (1.742, 0.081, 0.086, 0.101, -0.005),
            (1.774, 0.066, 0.070, 0.082, -0.004),
            (1.798, 0.020, 0.022, 0.025, -0.003),
        ]
        d_rings = []
        for z, rx, ry_f, ry_b, cy in dome_prof:
            ring = []
            for i in range(n_u):
                th = (2.0 * math.pi * i) / n_u
                cs, sn = math.cos(th), math.sin(th)
                ry = ry_b if sn >= 0 else ry_f
                ring.append((rx * cs, cy + ry * sn, z))
            d_rings.append(ring)
        dome = build_loft_object("CapDome", d_rings, closed_u=True, cap_end=True, subdiv_levels=1, solidify_thickness=0.0020)
        dome.data.materials.append(main_mat)
        parts.append(dome)

        # Curved baseball visor (front arc -pi/2 +- 0.68 rad, z_arch = 1.724 at center, 1.709 at sides -> 0% eye occlusion!)
        v_rings = []
        for r_step, y_ext in [(0.0, 0.0), (0.5, 0.036), (1.0, 0.068)]:
            row = []
            w_scale = lerp(1.0, 0.78, r_step)
            for i in range(19):
                u = (i / 18.0) * 2.0 - 1.0  # -1..1
                th = -0.5 * math.pi + u * 0.68 * w_scale
                arch_z = 0.014 * (1.0 - u * u) - 0.003 * r_step
                bx = 0.082 * math.cos(th)
                by = -0.006 + (0.087 + y_ext * (1.0 - 0.22 * u * u)) * math.sin(th)
                row.append((bx, by, 1.713 + arch_z))
            v_rings.append(row)
        visor = build_loft_object("CapVisor", v_rings, closed_u=False, subdiv_levels=1, solidify_thickness=0.0028)
        visor.data.materials.append(trim_mat)
        parts.append(visor)

    finalize_and_export_glb(parts, out_glb, f"Headwear_{item['slug']}")


def build_socks_item(item: dict, out_glb: pathlib.Path) -> None:
    """Socks (+1.8 mm offset): wraps foot forefoot/heel (z >= 0.0025 inside shoe sole) + ankle/lower calf (z = 0.13..0.215)."""
    bpy.ops.wm.read_factory_settings(use_empty=True)
    sub = item["subTemplate"]  # ANKLE_SOCK | CREW_SOCK
    z_top = 0.132 if sub == "ANKLE_SOCK" else 0.215
    main_mat = make_pbr_material(
        f"Mat_{item['slug']}",
        rgba=tuple(item["primaryRgba"]),
        roughness=0.80,
        metallic=0.0,
        texture_path=item.get("texturePath"),
    )
    parts = []
    for side in (-1, 1):
        l_zs = [lerp(0.055, z_top, i / 12.0) for i in range(13)]
        l_rings = [[leg_point(z, (2.0 * math.pi * k) / 26, side, dr=0.0018) for k in range(26)] for z in l_zs]
        tube = build_loft_object(f"SockTube_{side}", l_rings, closed_u=True, subdiv_levels=1, solidify_thickness=0.0010)
        tube.data.materials.append(main_mat)
        f_rings = build_foot_rings(side, dr=0.0018, z_floor=0.0025, ankle_top=0.072, is_shoe=False)
        foot_s = build_loft_object(f"SockFoot_{side}", f_rings, closed_u=True, cap_start=True, cap_end=True, subdiv_levels=1)
        foot_s.data.materials.append(main_mat)
        parts.extend([tube, foot_s])

    finalize_and_export_glb(parts, out_glb, f"Socks_{item['slug']}")


def build_footwear_item(item: dict, out_glb: pathlib.Path) -> None:
    """Footwear (+4.5 mm outside foot -> +2.7 mm outside SOCKS, sole bottom flat at z = 0.000 exact!)."""
    bpy.ops.wm.read_factory_settings(use_empty=True)
    sub = item["subTemplate"]  # SNEAKER_SLIPON | LOAFER_DRESS | SINGLE_STRAP_SLIDE | TWO_STRAP_SLIDE
    upper_mat = make_pbr_material(
        f"Mat_{item['slug']}",
        rgba=tuple(item["primaryRgba"]),
        roughness=float(item["roughness"]),
        metallic=0.0,
        texture_path=item.get("texturePath"),
    )
    sole_rgba = (0.93, 0.92, 0.90, 1.0) if sub == "SNEAKER_SLIPON" else tuple(item["accentRgba"])
    sole_mat = make_pbr_material(f"Sole_{item['slug']}", rgba=sole_rgba, roughness=0.72, metallic=0.0)
    buckle_mat = make_pbr_material(f"Buckle_{item['slug']}", rgba=(0.76, 0.75, 0.72, 1.0), roughness=0.28, metallic=0.85)

    parts = []
    for side in (-1, 1):
        cx = side * 0.096
        if sub in ("SINGLE_STRAP_SLIDE", "TWO_STRAP_SLIDE"):
            # Molded slide footbed sole (z = 0.000 .. 0.023, open toes & open heel so toes/socks show naturally!)
            n_u = 32
            sole_prof = [
                (0.000, -0.056, 0.051, 0.121),
                (0.011, -0.056, 0.053, 0.123),
                (0.023, -0.056, 0.051, 0.120),
            ]
            s_rings = []
            for z, yc, rx, ry in sole_prof:
                s_rings.append([(cx + rx * math.cos(2 * math.pi * i / n_u), yc + ry * math.sin(2 * math.pi * i / n_u), z) for i in range(n_u)])
            sole = build_loft_object(f"SlideSole_{side}", s_rings, closed_u=True, cap_start=True, cap_end=True, subdiv_levels=1)
            sole.data.materials.append(sole_mat if sub == "TWO_STRAP_SLIDE" else upper_mat)
            parts.append(sole)

            # Arched instep strap(s) (+4.8 mm over foot/sock instep, anchored into sole sides!)
            strap_bands = [(-0.088, -0.036)] if sub == "SINGLE_STRAP_SLIDE" else [(-0.102, -0.068), (-0.054, -0.020)]
            for idx_s, (y0_s, y1_s) in enumerate(strap_bands):
                st_rings = []
                for ys in [y0_s, 0.5 * (y0_s + y1_s), y1_s]:
                    row = []
                    h_arch = lerp(0.058, 0.046, (-ys - 0.02) / 0.10)
                    for k in range(15):
                        ang = lerp(0.0, math.pi, k / 14.0)
                        sx_pt = cx - 0.052 * math.cos(ang)
                        sz_pt = 0.018 + h_arch * math.sin(ang)
                        row.append((sx_pt, ys, sz_pt))
                    st_rings.append(row)
                strap = build_loft_object(f"SlideStrap_{side}_{idx_s}", st_rings, closed_u=False, subdiv_levels=1, solidify_thickness=0.0038)
                strap.data.materials.append(upper_mat)
                parts.append(strap)
                if sub == "TWO_STRAP_SLIDE":
                    bpy.ops.mesh.primitive_cube_add(size=1.0, location=(cx + side * 0.038, 0.5 * (y0_s + y1_s), 0.052))
                    bk = bpy.context.active_object
                    bk.scale = (0.008, 0.014, 0.010)
                    bk.rotation_euler = (0.0, side * 0.65, 0.0)
                    bk.data.materials.append(buckle_mat)
                    parts.append(bk)
        else:
            # Closed Sneaker / Slip-On / Penny Loafer: cup-sole (z=0.000..0.025) + sculpted upper (z=0.022..0.080)
            n_u = 32
            sole_prof = [
                (0.000, -0.056, 0.051, 0.122),
                (0.013, -0.056, 0.052, 0.124),
                (0.025, -0.055, 0.050, 0.121),
            ]
            s_rings = [[(cx + rx * math.cos(2 * math.pi * i / n_u), yc + ry * math.sin(2 * math.pi * i / n_u), z) for i in range(n_u)] for z, yc, rx, ry in sole_prof]
            sole = build_loft_object(f"ShoeSole_{side}", s_rings, closed_u=True, cap_start=True, cap_end=True, subdiv_levels=1)
            sole.data.materials.append(sole_mat)
            parts.append(sole)

            up_rings = build_foot_rings(side, dr=0.0048, z_floor=0.016, ankle_top=0.079 if sub == "LOAFER_DRESS" else 0.084, is_shoe=True)
            upper = build_loft_object(f"ShoeUpper_{side}", up_rings, closed_u=True, cap_start=True, cap_end=True, subdiv_levels=1)
            upper.data.materials.append(upper_mat)
            parts.append(upper)

    finalize_and_export_glb(parts, out_glb, f"Footwear_{item['slug']}", clamp_floor_zero=True)


def build_tube_along_path(name: str, pts: list[tuple[float, float, float]], radius_x: float, radius_y: float, mat: bpy.types.Material, closed_loop: bool = False) -> bpy.types.Object:
    n_p = len(pts)
    vecs = [Vector(p) for p in pts]
    rings = []
    n_seg = 12
    for i in range(n_p):
        if closed_loop:
            t_vec = (vecs[(i + 1) % n_p] - vecs[(i - 1) % n_p]).normalized()
        elif i == 0:
            t_vec = (vecs[1] - vecs[0]).normalized()
        elif i == n_p - 1:
            t_vec = (vecs[-1] - vecs[-2]).normalized()
        else:
            t_vec = (vecs[i + 1] - vecs[i - 1]).normalized()
        ref = Vector((0.0, 0.0, 1.0)) if abs(t_vec.z) < 0.9 else Vector((1.0, 0.0, 0.0))
        u1 = t_vec.cross(ref).normalized()
        u2 = u1.cross(t_vec).normalized()
        ring = []
        for k in range(n_seg):
            ang = (2.0 * math.pi * k) / n_seg
            p = vecs[i] + u1 * (radius_x * math.cos(ang)) + u2 * (radius_y * math.sin(ang))
            ring.append((p.x, p.y, p.z))
        rings.append(ring)
    if closed_loop:
        rings.append(rings[0])
    obj = build_loft_object(name, rings, closed_u=True, cap_start=not closed_loop, cap_end=not closed_loop, subdiv_levels=1)
    obj.data.materials.append(mat)
    return obj


def build_rounded_bag_box(name: str, cx: float, cy: float, cz: float, sx: float, sy: float, sz: float, mat: bpy.types.Material) -> bpy.types.Object:
    bpy.ops.mesh.primitive_cube_add(size=1.0, location=(cx, cy, cz))
    box = bpy.context.active_object
    box.name = name
    box.scale = (sx, sy, sz)
    bpy.ops.object.transform_apply(location=False, rotation=False, scale=True)
    bev = box.modifiers.new(name="Bevel", type="BEVEL")
    bev.width = min(sx, sy, sz) * 0.22
    bev.segments = 3
    sub = box.modifiers.new(name="Subsurf", type="SUBSURF")
    sub.levels = 1
    for poly in box.data.polygons:
        poly.use_smooth = True
    box.data.materials.append(mat)
    return box


def build_accessory_item(item: dict, out_glb: pathlib.Path) -> None:
    """
    9 Accessories classified strictly by product semantics:
      - BELT (3): +7.4 mm around waist z=1.018..1.050 (+1.4 mm outside BOTTOM waistband, -2.4 mm inside OUTERWEAR) + 3D front buckle.
      - BACKPACK (3): structured pack on upper/mid back + 2 continuous shoulder straps (+13.5 mm over shoulders, 0 floating/clipping!).
      - CROSSBODY_BAG (2): structured bag at left hip (x=+0.215, clear of left wrist x=+0.318!) + continuous diagonal strap over right shoulder.
      - TOTE_BAG (1): large canvas tote at right hip (x=-0.218, clear of right wrist x=-0.318!) + dual shoulder straps over right shoulder.
    """
    bpy.ops.wm.read_factory_settings(use_empty=True)
    sub = item["subTemplate"]  # BELT | BACKPACK | CROSSBODY_BAG | TOTE_BAG
    main_mat = make_pbr_material(
        f"Mat_{item['slug']}",
        rgba=tuple(item["primaryRgba"]),
        roughness=float(item["roughness"]),
        metallic=0.0,
        texture_path=item.get("texturePath"),
    )
    metal_rgba = (0.76, 0.62, 0.34, 1.0) if "dong" in item["slug"] else ((0.18, 0.18, 0.19, 1.0) if "tactical" in item["slug"] else (0.80, 0.81, 0.83, 1.0))
    hw_mat = make_pbr_material(f"Hardware_{item['slug']}", rgba=metal_rgba, roughness=0.26, metallic=0.88 if "tactical" not in item["slug"] else 0.35)
    strap_mat = make_pbr_material(f"Strap_{item['slug']}", rgba=tuple(item["accentRgba"]), roughness=0.72, metallic=0.0)

    parts = []
    if sub == "BELT":
        n_u = 44
        b_zs = [1.020, 1.035, 1.050]
        b_rings = [[torso_point(z, (2.0 * math.pi * k) / n_u, dr=0.0074) for k in range(n_u)] for z in b_zs]
        strap = build_loft_object("BeltStrap", b_rings, closed_u=True, subdiv_levels=1, solidify_thickness=0.0020)
        strap.data.materials.append(main_mat)
        parts.append(strap)

        # 3D front center belt buckle
        _, y_front, _ = torso_point(1.035, 1.5 * math.pi, dr=0.0094)
        buckle = build_rounded_bag_box("BeltBuckle", 0.0, y_front - 0.004, 1.035, 0.048, 0.012, 0.036, hw_mat)
        parts.append(buckle)

    elif sub == "BACKPACK":
        # Structured backpack resting against back (torso back at z=1.24 is y ~ +0.116 + 0.012 outerwear = +0.128)
        pack = build_rounded_bag_box("BackpackBody", 0.0, 0.202, 1.235, 0.285, 0.135, 0.395, main_mat)
        pocket = build_rounded_bag_box("BackpackFrontPocket", 0.0, 0.264, 1.155, 0.235, 0.038, 0.205, strap_mat)
        parts.extend([pack, pocket])

        # Top grab handle loop
        h_pts = [(-0.045, 0.168, 1.428), (-0.030, 0.168, 1.462), (0.0, 0.171, 1.472), (0.030, 0.168, 1.462), (0.045, 0.168, 1.428)]
        parts.append(build_tube_along_path("BackpackHandle", h_pts, 0.007, 0.005, strap_mat, closed_loop=False))

        # Two continuous 3D surface-tracked shoulder straps (+20.5 mm 3D surface normal -> hugs cleanly outside TOP AND OUTERWEAR + lapels!)
        strap_profile = [
            # (z, alpha_rad) from upper back -> over shoulder ridge -> front clavicle -> pectoral -> lower rib -> under-armpit
            (1.430, 0.34 * math.pi),
            (1.458, 0.18 * math.pi),
            (1.468, 0.00 * math.pi),
            (1.452, -0.18 * math.pi),
            (1.410, -0.29 * math.pi),
            (1.345, -0.28 * math.pi),
            (1.270, -0.25 * math.pi),
            (1.195, -0.18 * math.pi),
            (1.125, -0.04 * math.pi),
            (1.085, 0.18 * math.pi),
        ]
        for side in (-1, 1):
            s_pts = [(side * 0.090, 0.146, 1.402)]
            for sz, s_alpha in strap_profile:
                s_pts.append(torso_surface_offset(sz, side_theta(side, s_alpha), 0.0205))
            s_pts.append((side * 0.122, 0.146, 1.068))
            parts.append(build_tube_along_path(f"BackpackStrap_{side}", s_pts, 0.0135, 0.0050, strap_mat, closed_loop=False))

    elif sub == "CROSSBODY_BAG":
        # Structured messenger / crossbody bag at left outer hip (x = +0.218, inside left wrist x = +0.318!)
        w_len = 0.275 if "messenger" in item["slug"] else 0.215
        h_bag = 0.205 if "messenger" in item["slug"] else 0.165
        bag = build_rounded_bag_box("CrossbodyBag", 0.218, 0.010, 0.995, 0.074, w_len, h_bag, main_mat)
        flap = build_rounded_bag_box("CrossbodyFlap", 0.221, 0.010, 1.045, 0.079, w_len * 0.96, h_bag * 0.48, strap_mat)
        parts.extend([bag, flap])

        # Continuous diagonal crossbody strap (+20.0 mm surface normal -> clears TOP & OUTERWEAR lapels cleanly!)
        n_s = 32
        c_pts = []
        for i in range(n_s):
            u = i / float(n_s)
            ang = 2.0 * math.pi * u
            z_p = lerp(1.065, 1.468, 0.5 * (1.0 - math.cos(ang)))
            th_t = (-ang) % (2.0 * math.pi)
            bx, by, bz = torso_surface_offset(z_p, th_t, 0.0200)
            bag_w = math.exp(-((min(u, 1.0 - u) / 0.11) ** 2))
            bx = lerp(bx, 0.216, bag_w)
            c_pts.append((bx, by, bz))
        parts.append(build_tube_along_path("CrossbodyStrap", c_pts, 0.011, 0.0048, strap_mat, closed_loop=True))

    else:  # TOTE_BAG
        # Minimalist vertical canvas tote at right hip/side (x = -0.220, y = +0.020, clear of right forearm/wrist x=-0.318!)
        tote = build_rounded_bag_box("CanvasToteBody", -0.220, 0.020, 0.965, 0.078, 0.305, 0.325, main_mat)
        parts.append(tote)
        # Dual surface-tracked canvas shoulder handles over right shoulder (+20.0 mm surface normal)
        tote_sh = [
            torso_surface_offset(1.380, side_theta(-1, -0.22 * math.pi), 0.0200),
            torso_surface_offset(1.452, side_theta(-1, -0.14 * math.pi), 0.0200),
            torso_surface_offset(1.468, side_theta(-1, 0.01 * math.pi), 0.0200),
            torso_surface_offset(1.452, side_theta(-1, 0.16 * math.pi), 0.0200),
            torso_surface_offset(1.380, side_theta(-1, 0.24 * math.pi), 0.0200),
        ]
        loop_pts = [(-0.216, -0.062, 1.120), (-0.204, -0.105, 1.245), *tote_sh, (-0.206, 0.115, 1.245), (-0.216, 0.105, 1.120)]
        parts.append(build_tube_along_path("ToteHandleOuter", loop_pts, 0.009, 0.0048, strap_mat, closed_loop=False))
        loop_pts_in = [(x + 0.009, y * 0.88, z) for (x, y, z) in loop_pts]
        parts.append(build_tube_along_path("ToteHandleInner", loop_pts_in, 0.009, 0.0048, strap_mat, closed_loop=False))

    finalize_and_export_glb(parts, out_glb, f"Accessory_{item['slug']}")


# ==============================================================================
# 3. Multi-Angle Cycles Studio Verification Renderer (Rule 6: 0° · 45° · 180°)
# ==============================================================================
def render_verification_set(set_name: str, glb_paths: list[pathlib.Path], out_dir: pathlib.Path) -> list[str]:
    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    scene.render.engine = "CYCLES"
    scene.cycles.samples = 28
    scene.cycles.use_denoising = False
    cycles_prefs = bpy.context.preferences.addons.get("cycles")
    if cycles_prefs is not None:
        try:
            cycles_prefs.preferences.compute_device_type = "METAL"
            cycles_prefs.preferences.get_devices()
            for d in cycles_prefs.preferences.devices:
                d.use = True
            scene.cycles.device = "GPU"
        except Exception:
            scene.cycles.device = "CPU"

    scene.render.resolution_x = 768
    scene.render.resolution_y = 1024
    scene.render.image_settings.file_format = "PNG"

    # Warm dark atelier background (#181512) so silhouettes, fabrics & layering pop clearly
    world = bpy.data.worlds.new("StudioWorld")
    world.use_nodes = True
    bg_node = world.node_tree.nodes.get("Background")
    if bg_node:
        bg_node.inputs[0].default_value = (0.025, 0.021, 0.018, 1.0)
        bg_node.inputs[1].default_value = 0.25
    scene.world = world

    # Studio circular pedestal right under y = 0.000 (Blender z = -0.02 .. 0.000)
    bpy.ops.mesh.primitive_cylinder_add(vertices=64, radius=0.58, depth=0.04, location=(0.0, 0.0, -0.02))
    ped = bpy.context.active_object
    ped.data.materials.append(make_pbr_material("Pedestal", rgba=(0.09, 0.075, 0.062, 1.0), roughness=0.45, metallic=0.15))

    # Re-import ACTUAL exported .glb files at exact world origin (0, 0, 0) with zero offset!
    for gp in glb_paths:
        bpy.ops.import_scene.gltf(filepath=str(gp))

    # Calibrated 3-Point Studio Lighting (true-to-swatch exposure, 0 color blowout!)
    for lname, loc, energy, color in [
        ("KeyLight", (1.6, -2.3, 2.2), 55.0, (1.0, 0.97, 0.93)),
        ("FillLight", (-1.9, -1.9, 1.6), 26.0, (0.92, 0.95, 1.0)),
        ("BackKeyLight", (-1.4, 2.3, 2.1), 46.0, (1.0, 0.96, 0.90)),
        ("RimLight", (1.5, 2.0, 2.2), 34.0, (1.0, 0.92, 0.82)),
    ]:
        ldata = bpy.data.lights.new(name=lname, type="AREA")
        ldata.energy = energy
        ldata.size = 1.6
        ldata.color = color
        lobj = bpy.data.objects.new(name=lname, object_data=ldata)
        bpy.context.collection.objects.link(lobj)
        lobj.location = loc
        direction = Vector((0.0, 0.0, 1.0)) - Vector(loc)
        lobj.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()

    cam_data = bpy.data.cameras.new("VerifyCam")
    cam_data.lens = 52.0
    cam_obj = bpy.data.objects.new("VerifyCam", cam_data)
    bpy.context.collection.objects.link(cam_obj)
    scene.camera = cam_obj

    out_dir.mkdir(parents=True, exist_ok=True)
    rendered = []
    # Note: in Blender after glTF import, avatar faces -Y_blender (+Z_gltf)!
    # 0 deg = front (0, -3.15, 1.02), 45 deg = three-quarter (+2.23, -2.23, 1.02), 180 deg = back (0, +3.15, 1.02)
    dist = 3.10
    target = Vector((0.0, 0.0, 0.93))
    for yaw_deg in (0, 45, 180):
        rad = math.radians(yaw_deg)
        cx = dist * math.sin(rad)
        cy = -dist * math.cos(rad)
        cam_obj.location = (cx, cy, 1.04)
        direction = target - cam_obj.location
        cam_obj.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()
        out_png = out_dir / f"{set_name}_yaw_{yaw_deg:03d}.png"
        scene.render.filepath = str(out_png)
        bpy.ops.render.render(write_still=True)
        rendered.append(str(out_png))
    return rendered


def main() -> None:
    plan_path = parse_plan_path()
    plan = json.loads(plan_path.read_text(encoding="utf-8"))
    avatar_glb = pathlib.Path(plan["avatarGlbPath"])
    export_avatar_glb(avatar_glb)

    builders = {
        "TOP": build_top_garment,
        "BOTTOM": build_bottom_garment,
        "OUTERWEAR": build_outerwear_garment,
        "HEADWEAR": build_headwear_item,
        "SOCKS": build_socks_item,
        "FOOTWEAR": build_footwear_item,
        "ACCESSORY": build_accessory_item,
    }

    exported_count = 0
    for item in plan["items"]:
        slot = item["slot"]
        out_glb = pathlib.Path(item["glbPath"])
        builders[slot](item, out_glb)
        exported_count += 1

    previews = {}
    for vset in plan.get("verificationSets", []):
        glbs = [pathlib.Path(p) for p in vset["glbPaths"]]
        previews[vset["name"]] = render_verification_set(vset["name"], glbs, pathlib.Path(plan["previewDir"]))

    summary = {
        "ok": True,
        "avatarGlb": str(avatar_glb),
        "avatarBytes": avatar_glb.stat().st_size,
        "exportedProducts": exported_count,
        "previews": previews,
    }
    pathlib.Path(plan["resultJsonPath"]).write_text(json.dumps(summary, indent=2), encoding="utf-8")
    print("[BLENDER B2 COMPLETE]", json.dumps(summary))


if __name__ == "__main__":
    main()
