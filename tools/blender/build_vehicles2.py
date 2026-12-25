"""Second wave vehicles: apc/tank_light/tank_heavy/mlrs/tos/aa_vehicle/
missile_launcher/recon. Reuses helpers/materials from build_models.py.
Blender Z-up forward +Y -> glTF Y-up forward -Z. Origin ground center."""
import bpy, math, os, random, sys
random.seed(7)
_here = os.path.dirname(os.path.abspath(__file__))
_src = open(os.path.join(_here, "build_models.py")).read()
exec(_src.split("# ---------- models ----------")[0])  # helpers, mats(), primitives
exec(_src.split("def export(name):")[1].join(["def export(name):", ""]).split("mats()")[0])

mats()
M['team'] = mat("team_stripe", (0.85, 0.85, 0.85), 0.45, 0.1)
M['olive'] = mat("armor_olive", (0.20, 0.23, 0.13), 0.55, 0.3, CAMO)

def stripe(parent, x, y, z, w=0.9):
    box("team_stripe", (x, y, z), (w, 0.06, 0.22), M['team'], bevel=0.01, parent=parent)

def flat(o):
    """Kill smooth shading: cyl caps otherwise shade like convex hemispheres."""
    for poly in o.data.polygons: poly.use_smooth = False
    return o

def bore(parent, x, y_face, z, r_out, r_in):
    """Recessed muzzle: rim ring proud of face, dark bore disc set back inside."""
    flat(cyl("muzzle_ring", (x, y_face-0.05, z), r_out, 0.16, M['dark'], rot=(math.pi/2, 0, 0), verts=18, parent=parent))
    cyl("bore_sleeve", (x, y_face-0.16, z), r_in, 0.3, M['rubber'], rot=(math.pi/2, 0, 0), verts=14, parent=parent)
    flat(cyl("bore_disc", (x, y_face-0.30, z), r_in, 0.03, M['rubber'], rot=(math.pi/2, 0, 0), verts=14, parent=parent))

def strut(p1, p2, r, m, parent):
    """Cylinder exactly between two points (hydraulics, guy wires, brackets)."""
    from mathutils import Vector
    a, b = Vector(p1), Vector(p2); d = b - a
    o = cyl("strut", tuple((a+b)/2), r, d.length, m, verts=10, parent=parent)
    o.rotation_mode = 'QUATERNION'
    o.rotation_quaternion = Vector((0, 0, 1)).rotation_difference(d.normalized())
    return o

def wheel(x, y, r, w, parent):
    cz = r + 0.055  # tread block corners land at z~=0
    cyl("tire", (x, y, cz), r, w, M['rubber'], rot=(0, math.pi/2, 0), verts=28, parent=parent)
    flat(cyl("rim", (x, y, cz), r*0.55, w*1.04, M['armor'], rot=(0, math.pi/2, 0), verts=20, parent=parent))
    cyl("hub", (x, y, cz), r*0.2, w*1.18, M['dark'], rot=(0, math.pi/2, 0), verts=12, parent=parent)
    for k in range(8):
        a = k*math.pi/4
        cyl("bolt", (x + (w*0.55 if x > 0 else -w*0.55), y+math.cos(a)*r*0.38, cz+math.sin(a)*r*0.38),
            0.035, 0.05, M['steel'], rot=(0, math.pi/2, 0), verts=8, parent=parent)
    for k in range(18):
        a = k*math.pi/9
        box("tread", (x, y+math.cos(a)*r*0.96, cz+math.sin(a)*r*0.96), (w*0.92, 0.16, 0.08),
            M['rubber'], rot=(-a, 0, 0), bevel=0.015, parent=parent)

def rws(x, y, z, parent, gun_len=1.6):
    tur = empty("Turret", (x, y, z), parent)
    box("rws_base", (0, 0, 0.12), (0.85, 1.05, 0.28), M['armor'], bevel=0.05, parent=tur)
    box("rws_shield", (0, 0.42, 0.42), (0.95, 0.08, 0.62), M['armor'], bevel=0.03, parent=tur)
    box("rws_optic", (0.34, 0.3, 0.55), (0.28, 0.4, 0.3), M['dark'], bevel=0.04, parent=tur)
    sphere("rws_ball", (0.34, 0.52, 0.55), (0.11, 0.11, 0.11), M['glass'], tur, seg=14, subdiv=1)
    box("rws_ammo", (-0.42, -0.1, 0.42), (0.3, 0.55, 0.4), M['armor'], bevel=0.03, parent=tur)
    stripe(tur, 0, -0.55, 0.3, 0.7)
    bar = empty("Barrel", (0, 0.35, 0.48), tur)
    box("rws_receiver", (0, 0.15, 0), (0.16, 0.7, 0.22), M['dark'], bevel=0.03, parent=bar)
    cyl("rws_barrel", (0, 0.5+gun_len/2, 0.02), 0.035, gun_len, M['steel'], rot=(math.pi/2, 0, 0), verts=12, parent=bar)
    cyl("rws_muzzle", (0, 0.55+gun_len, 0.02), 0.055, 0.18, M['dark'], rot=(math.pi/2, 0, 0), verts=12, parent=bar)
    return tur

def apc():
    clear(); root = empty("apc", (0, 0, 0))
    wedge("hull", (0, 0, 0.55), 2.9, 7.6, 1.05, 1.35, M['armor'], root)
    wedge("nose", (0, 3.45, 0.8), 2.85, 1.3, 0.35, 1.0, M['armor'], root)
    box("deck", (0, -0.5, 1.98), (2.85, 5.6, 0.18), M['armor'], bevel=0.04, parent=root)
    box("trim_vane", (0, 4.02, 1.05), (2.5, 0.07, 0.75), M['armor'], rot=(math.radians(18), 0, 0), bevel=0.02, parent=root)
    for s in (-1, 1):
        for i, y in enumerate((2.75, 1.15, -1.15, -2.75)):
            wheel(1.38*s, y, 0.56, 0.42, root)
            box("mudguard", (1.42*s, y, 1.22), (0.55, 1.35, 0.07), M['armor'], bevel=0.02, parent=root)
        box("side_skirt", (1.52*s, 0, 1.55), (0.06, 6.6, 0.5), M['armor'], bevel=0.02, parent=root)
        for i in range(4):  # firing ports + vision blocks
            cyl("firing_port", (1.48*s, 0.5-i*0.85, 1.72), 0.085, 0.08, M['dark'], rot=(0, math.pi/2, 0), verts=12, parent=root)
            box("vision_block", (1.48*s, 0.5-i*0.85, 1.95), (0.06, 0.3, 0.14), M['glass'], parent=root)
        cyl("headlight", (1.05*s, 3.95, 1.35), 0.1, 0.1, M['glass'], rot=(math.pi/2.3, 0, 0), verts=12, parent=root)
        box("storage", (1.35*s, -3.2, 1.75), (0.5, 1.1, 0.45), M['armor'], bevel=0.03, parent=root)
        stripe(root, 1.56*s, 2.2, 1.6, 0.06)
    box("driver_hatch", (-0.85, 2.9, 2.12), (0.65, 0.7, 0.08), M['armor'], bevel=0.03, parent=root)
    box("windshield", (-0.85, 3.35, 1.95), (0.9, 0.06, 0.42), M['glass'], rot=(math.radians(-14), 0, 0), parent=root)
    box("windshield_r", (0.55, 3.35, 1.95), (1.1, 0.06, 0.42), M['glass'], rot=(math.radians(-14), 0, 0), parent=root)
    for i in range(6):
        box("grille", (0.45+i*0.24, 2.2, 2.09), (0.14, 1.1, 0.05), M['dark'], parent=root)
    for i in range(2):
        box("troop_hatch", ((-0.65 if i == 0 else 0.65), -1.9, 2.1), (1.1, 1.7, 0.08), M['armor'], bevel=0.03, parent=root)
    box("rear_door", (0, -3.83, 1.25), (1.7, 0.1, 1.6), M['armor'], bevel=0.03, parent=root)
    box("rear_door_inset", (-0.42, -3.9, 1.25), (0.72, 0.06, 1.3), M['armor'], bevel=0.02, parent=root)
    cyl("door_handle", (0.25, -3.95, 1.25), 0.04, 0.3, M['steel'], rot=(0, 0, math.pi/2), verts=8, parent=root)
    for i in range(5):  # roof ribs / tie downs
        box("roof_rib", (0, 1.4-i*1.15, 2.1), (2.5, 0.09, 0.06), M['dark'], parent=root)
    smoke_launchers(1.25, 1.9, 1.7, root)
    antenna(-1.2, -3.3, 2.05, 2.4, root)
    rws(0.25, 1.15, 2.07, root, 1.9)
    return root

def tank_light():
    clear(); root = empty("tank_light", (0, 0, 0))
    wedge("hull", (0, -0.1, 0.42), 2.75, 6.2, 0.62, 0.72, M['armor'], root)
    wedge("glacis", (0, 2.35, 0.82), 2.7, 1.7, 0.22, 0.7, M['armor'], root)
    box("deck", (0, -0.8, 1.16), (2.7, 4.0, 0.22), M['armor'], bevel=0.04, parent=root)
    for s in (-1, 1):
        track_assembly(1.28*s, 6.1, 0.5, 0.92, root)
        for i in range(5):
            box("skirt", (1.58*s, 2.3-i*1.15, 0.85), (0.06, 1.08, 0.5), M['armor'], bevel=0.02, parent=root)
        box("fender", (1.45*s, 0, 1.16), (0.45, 6.2, 0.06), M['armor'], bevel=0.02, parent=root)
        # APS radar panels on hull sides
        box("aps_panel", (1.62*s, 1.9, 1.05), (0.08, 0.85, 0.55), M['dark'], bevel=0.02, parent=root)
        box("aps_face", (1.67*s, 1.9, 1.05), (0.03, 0.7, 0.42), M['dark'], parent=root)
        box("aps_strip", (1.69*s, 1.9, 1.18), (0.02, 0.6, 0.1), M['glass'], parent=root)
        for i in range(3):
            cyl("aps_launcher", (1.55*s, 1.35-i*0.22, 1.38), 0.06, 0.4, M['dark'],
                rot=(math.radians(50), 0, s*math.radians(25)), verts=10, parent=root)
        cyl("headlight", (1.0*s, 3.05, 1.0), 0.09, 0.1, M['glass'], rot=(math.pi/2.4, 0, 0), verts=12, parent=root)
    era_grid(0, 2.95, 0.82, 6, 2, 0.4, 0.32, M['era'], root, rot=(math.radians(-30), 0, 0))
    box("driver_hatch", (-0.7, 1.85, 1.32), (0.58, 0.62, 0.08), M['armor'], bevel=0.03, parent=root)
    for i in range(6):
        box("grille", (-0.75+i*0.3, -2.5, 1.3), (0.16, 1.3, 0.05), M['dark'], parent=root)
    tur = empty("Turret", (0, 0.1, 1.28), root)
    wedge("turret_body", (0, 0, 0), 2.05, 2.7, 0.42, 0.62, M['armor'], tur)
    wedge("cheek_l", (-0.82, 1.05, 0.02), 0.62, 1.1, 0.5, 0.58, M['armor'], tur, rot_z=math.radians(18))
    wedge("cheek_r", (0.82, 1.05, 0.02), 0.62, 1.1, 0.5, 0.58, M['armor'], tur, rot_z=math.radians(-18))
    box("turret_roof", (0, -0.25, 0.66), (1.65, 1.9, 0.12), M['armor'], bevel=0.04, parent=tur)
    for s in (-1, 1):  # APS radar plates turret corners
        box("aps_turret", (1.02*s, 0.95, 0.4), (0.07, 0.7, 0.5), M['dark'], rot=(0, 0, s*math.radians(-14)), bevel=0.02, parent=tur)
        box("aps_turret_face", (1.07*s, 0.98, 0.4), (0.03, 0.56, 0.38), M['dark'], rot=(0, 0, s*math.radians(-14)), parent=tur)
        for i in range(4):
            box("era_side", (1.04*s, 0.55-i*0.4, 0.34), (0.08, 0.36, 0.3), M['era'], bevel=0.015, parent=tur)
    cyl("cupola", (-0.45, -0.3, 0.8), 0.3, 0.2, M['armor'], verts=18, parent=tur)
    cyl("hatch_r", (0.48, -0.28, 0.76), 0.27, 0.09, M['armor'], verts=18, parent=tur)
    box("sight", (0.55, 0.7, 0.74), (0.3, 0.48, 0.26), M['armor'], bevel=0.03, parent=tur)
    box("sight_glass", (0.55, 0.95, 0.76), (0.2, 0.04, 0.16), M['glass'], parent=tur)
    smoke_launchers(1.02, 0.8, 0.28, tur)
    stripe(tur, 0, -1.42, 0.42, 1.1)
    antenna(0.75, -1.1, 0.7, 2.3, tur)
    bar = empty("Barrel", (0, 1.35, 0.34), tur)
    box("mantlet", (0, 0.02, 0), (0.62, 0.45, 0.52), M['armor'], bevel=0.07, parent=bar)
    cyl("barrel_base", (0, 0.85, 0), 0.115, 1.3, M['armor'], rot=(math.pi/2, 0, 0), verts=18, parent=bar)
    cyl("thermal_sleeve", (0, 2.6, 0), 0.10, 2.4, M['armor'], rot=(math.pi/2, 0, 0), verts=18, parent=bar)
    for i in range(6):
        cyl("sleeve_ring", (0, 1.7+i*0.4, 0), 0.11, 0.06, M['dark'], rot=(math.pi/2, 0, 0), verts=16, parent=bar)
    cyl("fume_extractor", (0, 3.95, 0), 0.14, 0.55, M['armor'], rot=(math.pi/2, 0, 0), verts=18, parent=bar)
    cyl("barrel_tip", (0, 4.75, 0), 0.085, 1.1, M['steel'], rot=(math.pi/2, 0, 0), verts=16, parent=bar)
    cyl("muzzle_brake", (0, 5.35, 0), 0.125, 0.3, M['dark'], rot=(math.pi/2, 0, 0), verts=16, parent=bar)
    flat(cyl("bore", (0, 5.46, 0), 0.07, 0.03, M['rubber'], rot=(math.pi/2, 0, 0), verts=14, parent=bar))
    return root

def tank_heavy():
    clear(); root = empty("tank_heavy", (0, 0, 0))
    wedge("hull", (0, -0.2, 0.5), 3.3, 7.6, 0.85, 0.95, M['armor'], root)
    wedge("glacis", (0, 2.85, 1.05), 3.25, 2.2, 0.3, 0.95, M['armor'], root)
    box("deck", (0, -0.8, 1.48), (3.25, 5.0, 0.3), M['armor'], bevel=0.05, parent=root)
    box("engine_deck", (0, -3.0, 1.6), (3.0, 1.9, 0.26), M['armor'], bevel=0.04, parent=root)
    for i in range(8):
        box("grille", (-1.05+i*0.3, -3.0, 1.76), (0.16, 1.7, 0.05), M['dark'], parent=root)
    for s in (-1, 1):
        track_assembly(1.58*s, 7.5, 0.85, 1.18, root)  # extra-wide tracks
        for i in range(6):  # double-layer skirts
            box("skirt_outer", (2.08*s, 3.05-i*1.22, 1.08), (0.08, 1.16, 0.72), M['armor'], bevel=0.02, parent=root)
            box("skirt_inner", (2.0*s, 2.45-i*1.22, 0.62), (0.06, 1.1, 0.45), M['era'], bevel=0.02, parent=root)
        box("fender", (1.85*s, 0, 1.5), (0.65, 7.6, 0.08), M['armor'], bevel=0.02, parent=root)
        box("storage_box", (1.85*s, -2.1, 1.72), (0.55, 1.8, 0.38), M['armor'], bevel=0.03, parent=root)
        cyl("tow_cable", (2.16*s, 0.4, 1.38), 0.04, 5.2, M['steel'], rot=(math.pi/2, 0, 0), verts=8, parent=root)
        cyl("headlight", (1.3*s, 3.8, 1.3), 0.12, 0.12, M['glass'], rot=(math.pi/2.4, 0, 0), verts=14, parent=root)
    era_grid(0, 3.65, 1.08, 8, 3, 0.4, 0.34, M['era'], root, rot=(math.radians(-32), 0, 0))
    box("driver_hatch", (-0.85, 2.4, 1.68), (0.66, 0.72, 0.09), M['armor'], bevel=0.03, parent=root)
    for i in range(3):
        box("periscope", (-1.05+i*0.2, 2.82, 1.7), (0.14, 0.1, 0.09), M['glass'], parent=root)
    cyl("fuel_drum_l", (-0.85, -4.25, 1.15), 0.36, 1.5, M['armor'], rot=(0, math.pi/2, 0), verts=18, parent=root)
    cyl("fuel_drum_r", (0.85, -4.25, 1.15), 0.36, 1.5, M['armor'], rot=(0, math.pi/2, 0), verts=18, parent=root)
    tur = empty("Turret", (0, 0.2, 1.64), root)
    wedge("turret_body", (0, 0.05, 0), 2.7, 3.6, 0.65, 0.92, M['armor'], tur)
    wedge("cheek_l", (-1.1, 1.45, 0.05), 0.9, 1.5, 0.72, 0.85, M['armor'], tur, rot_z=math.radians(15))
    wedge("cheek_r", (1.1, 1.45, 0.05), 0.9, 1.5, 0.72, 0.85, M['armor'], tur, rot_z=math.radians(-15))
    box("turret_roof", (0, -0.3, 0.98), (2.2, 2.6, 0.16), M['armor'], bevel=0.05, parent=tur)
    for s in (-1, 1):
        for i in range(5):
            box("era_side", (1.38*s, 1.3-i*0.46, 0.5), (0.1, 0.42, 0.4), M['era'], bevel=0.015, parent=tur)
        # rear side slat cage panel: verticals spaced along Y, rails along Y
        for i in range(4):
            box("slat_v", (1.42*s, -1.62-i*0.24, 0.55), (0.05, 0.05, 1.0), M['dark'], parent=tur)
        for i in range(4):
            box("slat_h", (1.42*s, -1.98, 0.18+i*0.26), (0.05, 0.82, 0.05), M['dark'], parent=tur)
        strut((1.3*s, -1.6, 0.95), (1.42*s, -1.62, 1.02), 0.03, M['dark'], tur)
        strut((1.3*s, -1.6, 0.2), (1.42*s, -1.62, 0.14), 0.03, M['dark'], tur)
    for i in range(11):  # rear cage bars
        box("cage_bar", (-1.25+i*0.25, -2.32, 0.55), (0.05, 0.05, 1.0), M['dark'], parent=tur)
    box("cage_top", (0, -2.32, 1.06), (2.6, 0.05, 0.05), M['dark'], parent=tur)
    box("cage_bottom", (0, -2.32, 0.06), (2.6, 0.05, 0.05), M['dark'], parent=tur)
    cyl("cupola", (-0.6, -0.4, 1.16), 0.38, 0.28, M['armor'], verts=20, parent=tur)
    cyl("cupola_hatch", (-0.6, -0.4, 1.33), 0.33, 0.08, M['armor'], verts=20, parent=tur)
    for k in range(6):
        a = k*math.pi/3
        box("cupola_glass", (-0.6+math.cos(a)*0.37, -0.4+math.sin(a)*0.37, 1.18), (0.13, 0.05, 0.11), M['glass'], rot=(0, 0, -a), parent=tur)
    cyl("hatch_r", (0.62, -0.35, 1.1), 0.33, 0.1, M['armor'], verts=20, parent=tur)
    box("sight", (0.72, 0.95, 1.08), (0.38, 0.6, 0.32), M['armor'], bevel=0.03, parent=tur)
    box("sight_glass", (0.72, 1.26, 1.1), (0.26, 0.04, 0.2), M['glass'], parent=tur)
    box("rws_base", (-0.6, 0.55, 1.28), (0.5, 0.6, 0.3), M['dark'], bevel=0.04, parent=tur)
    box("rws_gun", (-0.6, 0.95, 1.45), (0.1, 0.65, 0.14), M['dark'], bevel=0.02, parent=tur)
    cyl("rws_barrel", (-0.6, 1.6, 1.47), 0.026, 0.7, M['steel'], rot=(math.pi/2, 0, 0), verts=10, parent=tur)
    smoke_launchers(1.35, 1.1, 0.4, tur)
    stripe(tur, 0, -1.88, 0.85, 1.3)
    antenna(0.95, -1.45, 1.0, 2.8, tur); antenna(-1.0, -1.3, 1.0, 2.0, tur)
    bar = empty("Barrel", (0, 1.8, 0.5), tur)
    box("mantlet", (0, 0.05, 0), (0.85, 0.58, 0.75), M['armor'], bevel=0.09, parent=bar)
    cyl("barrel_base", (0, 0.85, 0), 0.17, 1.25, M['armor'], rot=(math.pi/2, 0, 0), verts=20, parent=bar)
    cyl("thermal_sleeve", (0, 2.45, 0), 0.145, 2.1, M['armor'], rot=(math.pi/2, 0, 0), verts=20, parent=bar)
    for i in range(5):
        cyl("sleeve_ring", (0, 1.65+i*0.42, 0), 0.155, 0.08, M['dark'], rot=(math.pi/2, 0, 0), verts=18, parent=bar)
    cyl("fume_extractor", (0, 3.75, 0), 0.195, 0.68, M['armor'], rot=(math.pi/2, 0, 0), verts=20, parent=bar)
    cyl("barrel_tip", (0, 4.55, 0), 0.12, 0.95, M['steel'], rot=(math.pi/2, 0, 0), verts=18, parent=bar)
    cyl("muzzle_brake", (0, 5.1, 0), 0.175, 0.38, M['dark'], rot=(math.pi/2, 0, 0), verts=18, parent=bar)
    flat(cyl("bore", (0, 5.24, 0), 0.095, 0.03, M['rubber'], rot=(math.pi/2, 0, 0), verts=16, parent=bar))
    return root

def truck_cab(root, y=3.1, m=None):
    m = m or M['armor']
    box("cab", (0, y, 1.55), (2.45, 1.9, 1.75), m, bevel=0.07, parent=root)
    box("cab_roof", (0, y-0.1, 2.48), (2.5, 1.8, 0.12), m, bevel=0.04, parent=root)
    box("windshield", (0, y+0.97, 1.95), (2.15, 0.06, 0.75), M['glass'], rot=(math.radians(-8), 0, 0), parent=root)
    box("grille_front", (0, y+0.98, 1.05), (1.9, 0.08, 0.65), M['dark'], bevel=0.03, parent=root)
    for i in range(6):
        box("grille_bar", (-0.8+i*0.32, y+1.03, 1.05), (0.14, 0.04, 0.58), M['steel'], parent=root)
    box("bumper", (0, y+1.08, 0.55), (2.55, 0.22, 0.42), M['dark'], bevel=0.04, parent=root)
    for s in (-1, 1):
        box("side_window", (1.24*s, y+0.45, 1.98), (0.05, 0.95, 0.62), M['glass'], parent=root)
        box("door", (1.24*s, y-0.35, 1.35), (0.05, 1.05, 1.5), m, bevel=0.02, parent=root)
        cyl("headlight", (0.92*s, y+1.02, 1.18), 0.13, 0.08, M['glass'], rot=(math.pi/2, 0, 0), verts=14, parent=root)
        box("mirror_arm", (1.42*s, y+0.85, 2.15), (0.36, 0.05, 0.05), M['dark'], parent=root)
        box("mirror", (1.58*s, y+0.85, 2.0), (0.06, 0.3, 0.45), M['dark'], bevel=0.02, parent=root)
        box("step", (1.35*s, y-0.3, 0.62), (0.4, 0.8, 0.07), M['dark'], parent=root)
        stripe(root, 1.28*s, y-0.35, 1.75, 0.05)
    cyl("exhaust_stack", (1.18, y-1.15, 1.9), 0.09, 1.9, M['dark'], verts=12, parent=root)
    cyl("fuel_tank", (-1.15, y-1.7, 0.75), 0.34, 1.5, M['steel'], rot=(math.pi/2, 0, 0), verts=18, parent=root)

def mlrs():
    clear(); root = empty("mlrs", (0, 0, 0))
    box("chassis", (0, 0, 0.95), (2.3, 8.6, 0.35), M['dark'], bevel=0.03, parent=root)
    box("bed", (0, -1.5, 1.22), (2.55, 5.4, 0.18), M['armor'], bevel=0.03, parent=root)
    truck_cab(root, 3.15)
    for s in (-1, 1):
        for y in (3.3, -1.5, -3.1):
            wheel(1.22*s, y, 0.55, 0.4, root)
        box("mudguard", (1.25*s, -2.3, 1.18), (0.55, 2.9, 0.07), M['armor'], bevel=0.02, parent=root)
        box("storage", (1.15*s, 0.9, 1.05), (0.45, 1.6, 0.6), M['armor'], bevel=0.03, parent=root)
        # hydraulic stabilizer legs (deployed)
        strut((1.35*s, -3.85, 1.28), (1.62*s, -3.85, 0.62), 0.09, M['steel'], root)
        strut((1.62*s, -3.85, 0.62), (1.82*s, -3.85, 0.13), 0.065, M['dark'], root)
        cyl("leg_foot", (1.82*s, -3.85, 0.06), 0.3, 0.1, M['dark'], verts=16, parent=root)
    tur = empty("Turret", (0, -1.55, 1.45), root)
    cyl("turntable", (0, 0, 0.12), 1.05, 0.28, M['dark'], verts=24, parent=tur)
    box("pedestal", (0, 0, 0.45), (1.7, 2.2, 0.5), M['armor'], bevel=0.05, parent=tur)
    for s in (-1, 1):
        box("trunnion", (1.05*s, 0.55, 0.95), (0.22, 0.7, 1.1), M['armor'], bevel=0.04, parent=tur)
        strut((0.85*s, -0.35, 0.42), (0.85*s, 1.55, 1.28), 0.09, M['steel'], tur)
        strut((0.85*s, 1.55, 1.28), (0.85*s, 1.95, 1.62), 0.06, M['dark'], tur)
    stripe(tur, 0, -1.15, 0.5, 1.2)
    bar = empty("Barrel", (0, 0.55, 1.05), tur)
    bar.rotation_euler = (math.radians(38), 0, 0)  # +X rotation lifts +Y muzzle up
    # cradle rails under tube bundle (no solid plate slicing through tubes)
    for s in (-1, 1):
        box("cradle_rail", (1.18*s, 1.15, -0.62), (0.14, 4.3, 0.16), M['dark'], bevel=0.02, parent=bar)
    box("cradle_cross", (0, -0.85, -0.62), (2.5, 0.16, 0.16), M['dark'], bevel=0.02, parent=bar)
    for i in range(10):  # 40 long tubes: 10 cols x 4 rows, muzzle face y=3.25
        for j in range(4):
            x = -1.08 + i*0.24; z = -0.45 + j*0.30
            cyl("rocket_tube", (x, 1.15, z), 0.105, 4.2, M['armor'], rot=(math.pi/2, 0, 0), verts=14, parent=bar)
            bore(bar, x, 3.25, z, 0.115, 0.088)
            flat(cyl("tube_base", (x, -0.97, z), 0.11, 0.06, M['dark'], rot=(math.pi/2, 0, 0), verts=14, parent=bar))
    for yy in (-0.6, 1.15, 2.9):  # band frames: top/bottom/side rails around bundle
        box("band_top", (0, yy, 0.62), (2.52, 0.13, 0.1), M['dark'], bevel=0.02, parent=bar)
        box("band_bottom", (0, yy, -0.62), (2.52, 0.13, 0.1), M['dark'], bevel=0.02, parent=bar)
        for s in (-1, 1):
            box("band_side", (1.24*s, yy, 0), (0.1, 0.13, 1.34), M['dark'], bevel=0.02, parent=bar)
    box("sight_unit", (-1.35, 0.3, 0.55), (0.3, 0.7, 0.5), M['armor'], bevel=0.04, parent=tur)
    box("sight_glass", (-1.35, 0.67, 0.6), (0.2, 0.04, 0.3), M['glass'], parent=tur)
    antenna(1.05, 1.9, 2.5, 2.0, root)
    return root

def tos():
    clear(); root = empty("tos", (0, 0, 0))
    wedge("hull", (0, -0.1, 0.48), 3.05, 7.0, 0.8, 0.9, M['armor'], root)
    wedge("glacis", (0, 2.6, 0.98), 3.0, 1.9, 0.28, 0.82, M['armor'], root)
    box("deck", (0, -0.7, 1.4), (3.0, 4.8, 0.26), M['armor'], bevel=0.04, parent=root)
    for s in (-1, 1):
        track_assembly(1.45*s, 6.9, 0.62, 1.05, root)
        for i in range(6):
            box("skirt", (1.82*s, 2.8-i*1.14, 0.98), (0.07, 1.08, 0.62), M['armor'], bevel=0.02, parent=root)
        box("fender", (1.66*s, 0, 1.36), (0.55, 7.0, 0.07), M['armor'], bevel=0.02, parent=root)
        cyl("headlight", (1.15*s, 3.45, 1.2), 0.11, 0.12, M['glass'], rot=(math.pi/2.4, 0, 0), verts=14, parent=root)
    era_grid(0, 3.32, 1.0, 7, 2, 0.4, 0.34, M['era'], root, rot=(math.radians(-32), 0, 0))
    box("driver_hatch", (-0.78, 2.15, 1.58), (0.62, 0.68, 0.09), M['armor'], bevel=0.03, parent=root)
    for i in range(6):
        box("grille", (-0.8+i*0.32, -2.9, 1.56), (0.17, 1.4, 0.05), M['dark'], parent=root)
    box("dozer_blade", (0, 3.85, 0.42), (3.3, 0.12, 0.85), M['dark'], rot=(math.radians(14), 0, 0), bevel=0.03, parent=root)
    tur = empty("Turret", (0, -0.35, 1.55), root)
    cyl("turntable", (0, 0, 0.14), 1.15, 0.3, M['dark'], verts=24, parent=tur)
    box("pedestal", (0, -0.1, 0.5), (1.9, 2.6, 0.55), M['armor'], bevel=0.05, parent=tur)
    for s in (-1, 1):
        box("trunnion", (1.18*s, 0.6, 1.05), (0.24, 0.8, 1.25), M['armor'], bevel=0.04, parent=tur)
        strut((0.95*s, 0.55, 0.4), (0.95*s, 1.97, 1.02), 0.1, M['steel'], tur)  # to box underside
        strut((0.95*s, 1.55, 0.85), (0.95*s, 1.97, 1.02), 0.065, M['dark'], tur)
        box("ammo_rack", (1.25*s, -1.45, 0.55), (0.5, 0.9, 0.8), M['armor'], bevel=0.03, parent=tur)
    box("sight", (0.85, 1.15, 0.95), (0.34, 0.5, 0.3), M['armor'], bevel=0.03, parent=tur)
    box("sight_glass", (0.85, 1.41, 0.98), (0.22, 0.04, 0.18), M['glass'], parent=tur)
    smoke_launchers(1.3, 0.9, 0.55, tur)
    stripe(tur, 0, -1.45, 0.55, 1.25)
    antenna(-1.05, -1.5, 0.8, 2.3, tur)
    bar = empty("Barrel", (0, 0.6, 1.15), tur)
    bar.rotation_euler = (math.radians(24), 0, 0)  # muzzle up-forward
    box("launcher_box", (0, 0.45, 0), (2.45, 2.6, 1.35), M['armor'], bevel=0.05, parent=bar)  # front face y=1.75
    box("launcher_face", (0, 1.78, 0), (2.5, 0.1, 1.4), M['dark'], bevel=0.02, parent=bar)
    for i in range(6):  # 24 tubes protrude past face, muzzle y=2.55, bore recessed
        for j in range(4):
            x = -0.95 + i*0.38; z = -0.48 + j*0.32
            cyl("tos_tube", (x, 0.95, z), 0.155, 3.2, M['armor'], rot=(math.pi/2, 0, 0), verts=18, parent=bar)
            bore(bar, x, 2.55, z, 0.17, 0.135)
            flat(cyl("tos_cap", (x, -0.68, z), 0.16, 0.07, M['dark'], rot=(math.pi/2, 0, 0), verts=16, parent=bar))
    for yy in (-0.7, 0.45, 1.6):  # external band frames
        box("band_top", (0, yy, 0.72), (2.56, 0.14, 0.1), M['dark'], bevel=0.02, parent=bar)
        box("band_bottom", (0, yy, -0.72), (2.56, 0.14, 0.1), M['dark'], bevel=0.02, parent=bar)
        for s in (-1, 1):
            box("band_side", (1.27*s, yy, 0), (0.1, 0.14, 1.54), M['dark'], bevel=0.02, parent=bar)
    return root

def aa_vehicle():
    clear(); root = empty("aa_vehicle", (0, 0, 0))
    wedge("hull", (0, -0.1, 0.48), 3.0, 6.9, 0.8, 0.9, M['armor'], root)
    wedge("glacis", (0, 2.55, 0.95), 2.95, 1.9, 0.28, 0.8, M['armor'], root)
    box("deck", (0, -0.7, 1.38), (2.95, 4.7, 0.24), M['armor'], bevel=0.04, parent=root)
    for s in (-1, 1):
        track_assembly(1.42*s, 6.8, 0.6, 1.02, root)
        for i in range(6):
            box("skirt", (1.78*s, 2.75-i*1.12, 0.95), (0.07, 1.06, 0.6), M['armor'], bevel=0.02, parent=root)
        box("fender", (1.62*s, 0, 1.32), (0.52, 6.9, 0.07), M['armor'], bevel=0.02, parent=root)
        cyl("headlight", (1.12*s, 3.4, 1.18), 0.11, 0.12, M['glass'], rot=(math.pi/2.4, 0, 0), verts=14, parent=root)
        box("storage", (1.6*s, -2.3, 1.55), (0.5, 1.5, 0.4), M['armor'], bevel=0.03, parent=root)
    box("driver_hatch", (-0.78, 2.1, 1.56), (0.62, 0.68, 0.09), M['armor'], bevel=0.03, parent=root)
    for i in range(6):
        box("grille", (-0.8+i*0.32, -2.85, 1.54), (0.17, 1.35, 0.05), M['dark'], parent=root)
    tur = empty("Turret", (0, -0.25, 1.5), root)
    wedge("turret_body", (0, -0.15, 0), 2.5, 3.4, 0.85, 1.05, M['armor'], tur)
    box("turret_roof", (0, -0.45, 1.12), (2.1, 2.4, 0.14), M['armor'], bevel=0.04, parent=tur)
    for s in (-1, 1):
        box("ammo_box", (1.15*s, 0.55, 0.62), (0.42, 1.5, 0.85), M['armor'], bevel=0.04, parent=tur)
        for i in range(4):
            box("ammo_rib", (1.38*s, 0.05+i*0.36, 0.62), (0.05, 0.16, 0.8), M['dark'], parent=tur)
        cyl("hatch", (0.55*s, -0.55, 1.24), 0.28, 0.09, M['armor'], verts=18, parent=tur)
    # search radar: phased-array panel tilted back on mast, braced both sides
    cyl("radar_mast", (0, -1.55, 1.35), 0.09, 0.85, M['dark'], verts=12, parent=tur)
    box("radar_hub", (0, -1.55, 1.82), (0.42, 0.42, 0.3), M['dark'], bevel=0.04, parent=tur)
    panel = empty("Radar", (0, -1.62, 2.15), tur); panel.rotation_euler = (math.radians(-18), 0, 0)
    box("radar_panel", (0, 0, 0), (1.85, 0.14, 1.25), M['armor'], bevel=0.04, parent=panel)
    box("radar_face", (0, -0.09, 0), (1.7, 0.04, 1.1), M['dark'], bevel=0.02, parent=panel)
    for i in range(7):
        box("radar_grid_v", (-0.72+i*0.24, -0.12, 0), (0.045, 0.03, 1.06), M['steel'], parent=panel)
    for i in range(4):
        box("radar_grid_h", (0, -0.12, -0.42+i*0.28), (1.66, 0.03, 0.045), M['steel'], parent=panel)
    for s in (-1, 1):
        strut((0.55*s, -1.35, 1.2), (0.72*s, -1.72, 1.78), 0.04, M['dark'], tur)
        strut((0.2*s, -1.55, 1.82), (0.78*s, -1.78, 2.62), 0.035, M['dark'], tur)
    # EO tracking ball front roof
    cyl("eo_pedestal", (0.72, 0.95, 1.22), 0.16, 0.35, M['dark'], verts=14, parent=tur)
    sphere("eo_ball", (0.72, 0.95, 1.52), (0.26, 0.26, 0.26), M['armor'], tur, seg=20, subdiv=1)
    sphere("eo_lens", (0.72, 1.16, 1.52), (0.13, 0.1, 0.13), M['glass'], tur, seg=14, subdiv=1)
    box("tracking_radar", (-0.72, 1.05, 1.05), (0.55, 0.3, 0.65), M['armor'], bevel=0.04, parent=tur)
    box("tracking_face", (-0.72, 1.22, 1.05), (0.45, 0.04, 0.52), M['glass'], parent=tur)
    smoke_launchers(1.28, 0.9, 0.5, tur)
    stripe(tur, 0, -1.92, 0.62, 1.2)
    antenna(-1.0, -1.2, 1.15, 2.2, tur)
    bar = empty("Barrel", (0, 1.45, 0.72), tur)
    bar.rotation_euler = (math.radians(12), 0, 0)  # slight elevation, muzzles up
    box("mantlet", (0, 0, 0), (1.15, 0.55, 0.7), M['armor'], bevel=0.07, parent=bar)
    for s in (-1, 1):  # twin 35mm
        cyl("aa_barrel", (0.34*s, 1.85, 0), 0.062, 3.3, M['steel'], rot=(math.pi/2, 0, 0), verts=16, parent=bar)
        cyl("aa_sleeve", (0.34*s, 0.85, 0), 0.095, 1.3, M['armor'], rot=(math.pi/2, 0, 0), verts=16, parent=bar)
        for i in range(5):
            cyl("aa_ring", (0.34*s, 1.55+i*0.42, 0), 0.078, 0.08, M['dark'], rot=(math.pi/2, 0, 0), verts=14, parent=bar)
        cyl("aa_muzzle", (0.34*s, 3.55, 0), 0.09, 0.24, M['dark'], rot=(math.pi/2, 0, 0), verts=14, parent=bar)
        flat(cyl("aa_bore", (0.34*s, 3.62, 0), 0.05, 0.03, M['rubber'], rot=(math.pi/2, 0, 0), verts=12, parent=bar))
        box("feed_chute", (0.62*s, 0.35, -0.28), (0.22, 0.9, 0.3), M['dark'], bevel=0.03, parent=bar)
    return root

def missile_launcher():
    clear(); root = empty("missile_launcher", (0, 0, 0))
    box("chassis", (0, 0, 0.95), (2.4, 10.6, 0.38), M['dark'], bevel=0.03, parent=root)
    box("bed", (0, -1.9, 1.24), (2.7, 6.6, 0.18), M['armor'], bevel=0.03, parent=root)
    truck_cab(root, 4.15)
    # armored louvers over cab windshield
    for i in range(5):
        box("cab_louver", (0, 5.18, 1.62+i*0.17), (2.2, 0.05, 0.13), M['armor'], rot=(math.radians(32), 0, 0), bevel=0.015, parent=root)
    for s in (-1, 1):
        for y in (4.15, 2.35, -2.1, -3.9):
            wheel(1.3*s, y, 0.58, 0.44, root)
        box("mudguard", (1.32*s, -3.0, 1.24), (0.6, 3.2, 0.07), M['armor'], bevel=0.02, parent=root)
        box("storage", (1.22*s, 0.55, 1.05), (0.5, 1.9, 0.65), M['armor'], bevel=0.03, parent=root)
        strut((1.38*s, -4.75, 1.3), (1.66*s, -4.75, 0.64), 0.1, M['steel'], root)
        strut((1.66*s, -4.75, 0.64), (1.86*s, -4.75, 0.13), 0.07, M['dark'], root)
        cyl("leg_foot", (1.86*s, -4.75, 0.06), 0.34, 0.1, M['dark'], verts=16, parent=root)
        strut((1.42*s, 1.15, 1.12), (1.72*s, 1.15, 0.13), 0.08, M['steel'], root)
        cyl("leg_front_foot", (1.72*s, 1.15, 0.06), 0.28, 0.1, M['dark'], verts=14, parent=root)
    tur = empty("Turret", (0, -2.3, 1.42), root)
    cyl("turntable", (0, 0, 0.14), 1.2, 0.3, M['dark'], verts=24, parent=tur)
    box("pedestal", (0, 0.1, 0.55), (2.0, 3.0, 0.6), M['armor'], bevel=0.05, parent=tur)
    for s in (-1, 1):
        box("trunnion", (1.05*s, -1.15, 1.15), (0.26, 0.85, 1.5), M['armor'], bevel=0.04, parent=tur)
        strut((0.88*s, 0.9, 0.55), (0.88*s, 0.72, 2.1), 0.11, M['steel'], tur)
        strut((0.88*s, 0.72, 2.1), (0.88*s, 0.64, 2.92), 0.07, M['dark'], tur)  # meets frame underside
    box("control_cab", (-0.95, 1.75, 0.75), (0.85, 1.1, 1.15), M['armor'], bevel=0.05, parent=tur)
    box("control_glass", (-0.95, 2.32, 0.95), (0.65, 0.05, 0.5), M['glass'], parent=tur)
    stripe(tur, 0, 1.68, 0.6, 1.3)
    antenna(1.05, 1.9, 0.9, 2.2, tur)
    bar = empty("Barrel", (0, -1.15, 1.55), tur)
    bar.rotation_euler = (math.radians(52), 0, 0)  # erected: canister mouths front-up
    box("erector_frame", (0, 2.6, -0.62), (2.3, 6.2, 0.2), M['dark'], bevel=0.03, parent=bar)
    for s in (-1, 1):  # twin rectangular launch canisters, mouth at local y=5.85
        box("canister", (0.62*s, 2.7, 0), (1.06, 6.3, 1.06), M['armor'], bevel=0.05, parent=bar)
        box("canister_mouth", (0.62*s, 5.88, 0), (1.14, 0.14, 1.14), M['dark'], bevel=0.02, parent=bar)
        box("canister_lid", (0.62*s, 5.97, 0), (0.92, 0.06, 0.92), M['armor'], bevel=0.02, parent=bar)
        box("canister_lid_inset", (0.62*s, 6.01, 0), (0.62, 0.04, 0.62), M['dark'], bevel=0.01, parent=bar)
        box("canister_base", (0.62*s, -0.5, 0), (1.14, 0.18, 1.14), M['dark'], bevel=0.02, parent=bar)
        for i in range(5):  # stiffener bands as frames, not solid slabs
            yy = 0.2 + i*1.25
            box("band_top", (0.62*s, yy, 0.56), (1.16, 0.13, 0.08), M['dark'], parent=bar)
            box("band_bottom", (0.62*s, yy, -0.56), (1.16, 0.13, 0.08), M['dark'], parent=bar)
            box("band_outer", (0.62*s + 0.56*s, yy, 0), (0.08, 0.13, 1.16), M['dark'], parent=bar)
            box("band_inner", (0.62*s - 0.56*s, yy, 0), (0.08, 0.13, 1.16), M['dark'], parent=bar)
        box("canister_rail", (0.62*s, 2.7, 0.58), (0.2, 5.4, 0.08), M['dark'], parent=bar)
    for i in range(5):
        box("frame_cross", (0, 0.1+i*1.35, -0.48), (2.35, 0.16, 0.24), M['dark'], bevel=0.02, parent=bar)
    return root

def recon():
    clear(); root = empty("recon", (0, 0, 0))
    wedge("hull", (0, 0, 0.5), 2.45, 5.6, 0.85, 1.05, M['armor'], root)
    wedge("nose", (0, 2.55, 0.72), 2.4, 1.1, 0.3, 0.85, M['armor'], root)
    box("deck", (0, -0.35, 1.62), (2.4, 4.3, 0.16), M['armor'], bevel=0.04, parent=root)
    for s in (-1, 1):
        for y in (1.85, -1.85):
            wheel(1.18*s, y, 0.52, 0.4, root)
            box("mudguard", (1.2*s, y, 1.12), (0.55, 1.45, 0.07), M['armor'], bevel=0.02, parent=root)
        box("side_door", (1.24*s, 0.55, 1.15), (0.05, 1.15, 0.95), M['armor'], bevel=0.02, parent=root)
        box("side_window", (1.25*s, 0.85, 1.42), (0.04, 0.8, 0.42), M['glass'], parent=root)
        box("storage", (1.18*s, -1.15, 1.35), (0.45, 1.3, 0.55), M['armor'], bevel=0.03, parent=root)
        cyl("headlight", (0.9*s, 3.02, 1.18), 0.1, 0.1, M['glass'], rot=(math.pi/2.3, 0, 0), verts=12, parent=root)
        stripe(root, 1.28*s, -0.35, 1.45, 0.05)
    box("windshield", (0, 2.62, 1.48), (1.95, 0.06, 0.62), M['glass'], rot=(math.radians(-16), 0, 0), parent=root)
    box("windshield_bar", (0, 2.66, 1.48), (0.08, 0.07, 0.66), M['armor'], rot=(math.radians(-16), 0, 0), parent=root)
    for i in range(5):
        box("grille", (-0.55+i*0.28, 1.95, 1.72), (0.16, 0.9, 0.05), M['dark'], parent=root)
    box("rear_door", (0, -2.83, 1.05), (1.5, 0.09, 1.35), M['armor'], bevel=0.03, parent=root)
    box("rear_window", (0, -2.89, 1.42), (0.9, 0.05, 0.45), M['glass'], parent=root)
    # tall sensor mast (rear), telescopic sections + sensor head
    cyl("mast_base", (-0.75, -2.05, 1.95), 0.17, 0.55, M['dark'], verts=14, parent=root)
    cyl("mast_1", (-0.75, -2.05, 2.85), 0.085, 1.6, M['steel'], verts=12, parent=root)
    cyl("mast_2", (-0.75, -2.05, 4.15), 0.062, 1.5, M['steel'], verts=12, parent=root)
    cyl("mast_3", (-0.75, -2.05, 5.3), 0.045, 1.3, M['steel'], verts=10, parent=root)
    for z in (3.62, 4.88):
        cyl("mast_collar", (-0.75, -2.05, z), 0.11, 0.16, M['dark'], verts=12, parent=root)
    box("sensor_mount", (-0.75, -2.05, 5.98), (0.3, 0.3, 0.22), M['dark'], bevel=0.03, parent=root)
    for s in (-1, 1):  # bracket arms mast-top -> head underside, head cannot float
        strut((-0.75, -2.05, 5.72), (-0.75+0.26*s, -2.05, 6.02), 0.035, M['dark'], root)
    box("sensor_head", (-0.75, -2.05, 6.18), (0.62, 0.5, 0.42), M['armor'], bevel=0.06, parent=root)
    sphere("sensor_ball", (-0.75, -1.78, 6.15), (0.17, 0.13, 0.17), M['glass'], root, seg=16, subdiv=1)
    cyl("sensor_post", (-0.75, -2.05, 6.46), 0.05, 0.2, M['dark'], verts=10, parent=root)
    box("sensor_radar", (-0.75, -2.05, 6.68), (0.85, 0.1, 0.34), M['dark'], bevel=0.03, parent=root)
    box("sensor_radar_face", (-0.75, -1.99, 6.68), (0.74, 0.04, 0.26), M['glass'], parent=root)
    for s in (-1, 1):
        strut((-0.75+0.14*s, -2.05, 6.52), (-0.75+0.36*s, -2.05, 6.62), 0.025, M['dark'], root)
    # guy wires anchored: deck hardpoints -> mast collar at z=3.62
    for hx, hy in ((-1.12, -1.35), (-0.38, -1.35), (-0.75, -2.72)):
        cyl("guy_anchor", (hx, hy, 1.74), 0.06, 0.1, M['dark'], verts=8, parent=root)
        strut((hx, hy, 1.78), (-0.75, -2.05, 3.62), 0.012, M['dark'], root)
    antenna(0.95, -2.3, 1.68, 2.6, root); antenna(1.05, -1.7, 1.68, 1.8, root)
    smoke_launchers(1.08, 1.55, 1.35, root)
    rws(0.15, 0.55, 1.7, root, 1.5)
    return root

BUILDERS = [("apc", apc), ("tank_light", tank_light), ("tank_heavy", tank_heavy),
            ("mlrs", mlrs), ("tos", tos), ("aa_vehicle", aa_vehicle),
            ("missile_launcher", missile_launcher), ("recon", recon)]

_only = sys.argv[sys.argv.index('--')+1:] if '--' in sys.argv else []
for name, fn in BUILDERS:
    if _only and name not in _only:
        continue
    fn(); export(name)
print("ALL_DONE")
