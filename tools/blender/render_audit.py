import bpy, math, os, sys
from mathutils import Vector
argv = sys.argv[sys.argv.index('--')+1:]
models_dir, out_dir = argv[0], argv[1]
names = argv[2].split(',') if len(argv) > 2 and argv[2] else None
os.makedirs(out_dir, exist_ok=True)
for f in sorted(os.listdir(models_dir)):
    if not f.endswith('.glb'): continue
    name = f[:-4]
    if names and name not in names: continue
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=os.path.join(models_dir, f))
    meshes = [o for o in bpy.context.scene.objects if o.type == 'MESH']
    if not meshes: continue
    mn = Vector((1e9,)*3); mx = Vector((-1e9,)*3)
    for o in meshes:
        for c in o.bound_box:
            w = o.matrix_world @ Vector(c)
            mn = Vector(map(min, mn, w)); mx = Vector(map(max, mx, w))
    center = (mn+mx)/2; size = mx-mn
    radius = max(size.x, size.y, size.z)
    scene = bpy.context.scene
    scene.render.engine = 'CYCLES'
    scene.render.resolution_x = 640; scene.render.resolution_y = 480
    scene.render.film_transparent=False; scene.cycles.samples=8; scene.cycles.device='CPU'; scene.cycles.use_denoising=False
    world = bpy.data.worlds.new('W'); scene.world = world
    world.use_nodes = True
    world.node_tree.nodes['Background'].inputs[0].default_value = (0.55,0.62,0.7,1)
    world.node_tree.nodes['Background'].inputs[1].default_value = 0.9
    sun_data = bpy.data.lights.new('sun','SUN'); sun_data.energy = 3.2
    sun = bpy.data.objects.new('sun', sun_data); scene.collection.objects.link(sun)
    sun.rotation_euler = (math.radians(50), 0, math.radians(35))
    cam_data = bpy.data.cameras.new('cam'); cam = bpy.data.objects.new('cam', cam_data)
    scene.collection.objects.link(cam); scene.camera = cam
    # ground plane
    bpy.ops.mesh.primitive_plane_add(size=radius*4, location=(center.x, center.y, mn.z-0.01))
    g = bpy.context.active_object
    gm = bpy.data.materials.new('g'); gm.diffuse_color = (0.35,0.38,0.3,1); g.data.materials.append(gm)
    views = [('front34', 35, 22), ('side', 90, 12), ('top', 35, 70)]
    for vname, az, el in views:
        d = radius*2.1
        a, e = math.radians(az), math.radians(el)
        cam.location = center + Vector((d*math.cos(e)*math.sin(a), -d*math.cos(e)*math.cos(a), d*math.sin(e)))
        direction = center - cam.location
        cam.rotation_euler = direction.to_track_quat('-Z','Y').to_euler()
        scene.render.filepath = os.path.join(out_dir, f'{name}_{vname}.png')
        bpy.ops.render.render(write_still=True)
    print(f'AUDIT {name} size={size.x:.2f}x{size.y:.2f}x{size.z:.2f} minz={mn.z:.2f} meshes={len(meshes)}')
print('DONE')
