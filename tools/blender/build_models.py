"""Procedural high-detail GLB assets for war sandbox. Blender Z-up, forward +Y
(exports to glTF Y-up, forward -Z). Origin at ground center."""
import bpy, math, os, random
from mathutils import Vector
random.seed(42)
OUT = os.path.expanduser("~/workspace/war-game/public/models")
os.makedirs(OUT, exist_ok=True)

def clear():
    bpy.ops.object.select_all(action='SELECT'); bpy.ops.object.delete()
    for d in (bpy.data.meshes, bpy.data.curves, bpy.data.cameras, bpy.data.lights):
        pass

# ---------- materials ----------
def camo_image(name, colors, scale=26):
    if name in bpy.data.images: return bpy.data.images[name]
    S=512; img=bpy.data.images.new(name,S,S)
    px=[0.0]*(S*S*4)
    blobs=[(random.random()*S,random.random()*S,random.uniform(30,90),random.choice(colors)) for _ in range(scale*6)]
    base=colors[0]
    for y in range(S):
        for x in range(S):
            c=base
            for bx,by,r,col in blobs:
                dx=min(abs(x-bx),S-abs(x-bx)); dy=min(abs(y-by),S-abs(y-by))
                if dx*dx+dy*dy<r*r*(0.7+0.3*math.sin(x*0.11+y*0.07)): c=col
            n=0.92+0.08*random.random(); i=(y*S+x)*4
            px[i],px[i+1],px[i+2],px[i+3]=c[0]*n,c[1]*n,c[2]*n,1
    img.pixels=px; img.pack(); return img

def mat(name,color,rough=0.6,metal=0.2,camo=None):
    m=bpy.data.materials.get(name)
    if m: return m
    m=bpy.data.materials.new(name); m.use_nodes=True
    bs=m.node_tree.nodes["Principled BSDF"]
    bs.inputs["Base Color"].default_value=(*color,1)
    bs.inputs["Roughness"].default_value=rough
    bs.inputs["Metallic"].default_value=metal
    if camo:
        tex=m.node_tree.nodes.new("ShaderNodeTexImage"); tex.image=camo
        tc=m.node_tree.nodes.new("ShaderNodeTexCoord")
        mp=m.node_tree.nodes.new("ShaderNodeMapping"); mp.inputs["Scale"].default_value=(2.2,2.2,2.2)
        m.node_tree.links.new(tc.outputs["Generated"],mp.inputs["Vector"])
        m.node_tree.links.new(mp.outputs["Vector"],tex.inputs["Vector"])
        m.node_tree.links.new(tex.outputs["Color"],bs.inputs["Base Color"])
    return m

CAMO=camo_image("camo_green",[(0.16,0.20,0.11),(0.10,0.13,0.07),(0.25,0.27,0.16),(0.13,0.11,0.08)])
CAMO2=camo_image("camo_desert",[(0.45,0.38,0.24),(0.36,0.30,0.18),(0.52,0.46,0.32),(0.28,0.24,0.16)])
M={}
def mats():
    M['armor']=mat("armor_camo",(0.16,0.2,0.11),0.52,0.35,CAMO)
    M['armor2']=mat("armor_desert",(0.45,0.38,0.24),0.55,0.3,CAMO2)
    M['dark']=mat("dark_metal",(0.07,0.07,0.07),0.45,0.8)
    M['steel']=mat("steel",(0.32,0.34,0.36),0.38,0.9)
    M['track']=mat("track",(0.10,0.09,0.08),0.62,0.7)
    M['rubber']=mat("rubber",(0.03,0.03,0.03),0.92,0.0)
    M['glass']=mat("glass",(0.05,0.16,0.22),0.08,0.4)
    M['era']=mat("era",(0.13,0.16,0.09),0.6,0.3)
    M['concrete']=mat("concrete",(0.42,0.41,0.38),0.9,0.0)
    M['concrete_d']=mat("concrete_dark",(0.26,0.25,0.23),0.95,0.0)
    M['brick']=mat("brick",(0.38,0.18,0.12),0.9,0.0)
    M['wood']=mat("wood",(0.30,0.20,0.11),0.85,0.0)
    M['bark']=mat("bark",(0.16,0.11,0.07),0.95,0.0)
    M['leaf']=mat("leaf",(0.08,0.20,0.06),0.9,0.0)
    M['leaf2']=mat("leaf_light",(0.16,0.30,0.08),0.9,0.0)
    M['sand']=mat("sandbag",(0.40,0.34,0.22),0.95,0.0)
    M['rust']=mat("rust",(0.30,0.16,0.08),0.8,0.4)
    M['red']=mat("red_light",(0.6,0.02,0.02),0.3,0.1)
    M['white']=mat("paint_white",(0.75,0.75,0.72),0.6,0.1)

# ---------- primitives ----------
def finish(o,m,parent=None,bevel=0.0,subdiv=0):
    if m: o.data.materials.append(m)
    if bevel>0:
        mod=o.modifiers.new("bev",'BEVEL'); mod.width=bevel; mod.segments=2
    if subdiv:
        mod=o.modifiers.new("sub",'SUBSURF'); mod.levels=subdiv; mod.render_levels=subdiv
    if parent: o.parent=parent
    return o

def box(name,loc,dims,m,rot=(0,0,0),bevel=0.02,parent=None):
    bpy.ops.mesh.primitive_cube_add(location=loc,rotation=rot)
    o=bpy.context.object; o.name=name; o.dimensions=dims
    bpy.ops.object.transform_apply(location=False,rotation=False,scale=True)
    return finish(o,m,parent,bevel)

def cyl(name,loc,r,depth,m,rot=(0,0,0),verts=24,parent=None,bevel=0.0):
    bpy.ops.mesh.primitive_cylinder_add(vertices=verts,radius=r,depth=depth,location=loc,rotation=rot)
    o=bpy.context.object; o.name=name
    bpy.ops.object.shade_smooth()
    return finish(o,m,parent,bevel)

def cone(name,loc,r1,r2,depth,m,rot=(0,0,0),verts=20,parent=None):
    bpy.ops.mesh.primitive_cone_add(vertices=verts,radius1=r1,radius2=r2,depth=depth,location=loc,rotation=rot)
    o=bpy.context.object; o.name=name; bpy.ops.object.shade_smooth()
    return finish(o,m,parent)

def sphere(name,loc,scale,m,parent=None,seg=20,subdiv=1,jitter=0.0):
    bpy.ops.mesh.primitive_uv_sphere_add(segments=seg,ring_count=max(8,seg//2),location=loc)
    o=bpy.context.object; o.name=name; o.scale=scale
    bpy.ops.object.transform_apply(location=False,rotation=False,scale=True)
    if jitter:
        for v in o.data.vertices:
            v.co+=Vector((random.uniform(-jitter,jitter) for _ in range(3)))
    bpy.ops.object.shade_smooth()
    return finish(o,m,parent,0,subdiv)

def wedge(name,loc,w,l,h_front,h_back,m,parent=None,rot_z=0):
    """Prism: length along Y, front (+Y) height h_front, back h_back."""
    x,y,z=w/2,l/2,0
    verts=[(-x,-y,0),(x,-y,0),(x,y,0),(-x,y,0),(-x,-y,h_back),(x,-y,h_back),(x,y,h_front),(-x,y,h_front)]
    faces=[(0,1,2,3),(4,7,6,5),(0,4,5,1),(1,5,6,2),(2,6,7,3),(3,7,4,0)]
    me=bpy.data.meshes.new(name); me.from_pydata(verts,[],faces); me.update()
    o=bpy.data.objects.new(name,me); bpy.context.collection.objects.link(o)
    o.location=loc; o.rotation_euler=(0,0,rot_z)
    return finish(o,m,parent,0.015)

def empty(name,loc,parent=None):
    o=bpy.data.objects.new(name,None); bpy.context.collection.objects.link(o)
    o.location=loc
    if parent: o.parent=parent
    return o

def track_assembly(side_x,length,width,height,parent,m_track=None):
    """Individual links around rounded-rect path + wheels. Forward +Y."""
    m_track=m_track or M['track']
    r=height/2; straight=length-2*r; cy=straight/2; cz=r+0.06
    n=64
    for i in range(n):
        t=i/n*2*math.pi
        # param rounded rect
        # use ellipse-ish path
        yy=math.cos(t)*(cy+r*0.92); zz=cz+math.sin(t)*r*0.94
        ang=math.atan2(math.cos(t)*r, -math.sin(t)*(cy+r))
        box("track_link",(side_x,yy,zz),(width,0.30,0.11),m_track,rot=(ang,0,0),bevel=0.02,parent=parent)
        box("track_pad",(side_x,yy,zz),(width*0.55,0.20,0.16),M['rubber'],rot=(ang,0,0),bevel=0.02,parent=parent)
    for i in range(6):
        yy=-cy+ i*(2*cy/5)
        cyl("road_wheel",(side_x,yy,cz),r*0.82,width*0.7,M['armor'],rot=(0,math.pi/2,0),verts=28,parent=parent)
        cyl("wheel_hub",(side_x,yy,cz),r*0.30,width*0.85,M['dark'],rot=(0,math.pi/2,0),verts=16,parent=parent)
        for k in range(6):
            a=k*math.pi/3
            cyl("wheel_bolt",(side_x+(width*0.45 if side_x>0 else -width*0.45),yy+math.cos(a)*r*0.5,cz+math.sin(a)*r*0.5),0.035,0.05,M['steel'],rot=(0,math.pi/2,0),verts=8,parent=parent)
    for yy in (-cy-r*0.55,cy+r*0.55):
        cyl("sprocket",(side_x,yy,cz),r*0.62,width*0.6,M['dark'],rot=(0,math.pi/2,0),verts=18,parent=parent)
    for i in range(3):
        cyl("return_roller",(side_x,-cy*0.6+i*cy*0.6,cz+r*0.72),0.11,width*0.5,M['dark'],rot=(0,math.pi/2,0),verts=14,parent=parent)

def era_grid(cx,cy,cz,cols,rows,dx,dz,m,parent,rot=(0,0,0)):
    for i in range(cols):
        for j in range(rows):
            box("era",(cx+(i-(cols-1)/2)*dx,cy,cz+(j-(rows-1)/2)*dz),(dx*0.92,0.09,dz*0.92),m,rot=rot,bevel=0.015,parent=parent)

def smoke_launchers(x,y,z,parent):
    for s in (-1,1):
        for i in range(4):
            cyl("smoke_tube",(x*s,y+i*0.02,z+i*0.13),0.055,0.42,M['dark'],
                rot=(math.radians(55),0,s*math.radians(18)),verts=12,parent=parent)

def antenna(x,y,z,h,parent):
    cyl("antenna",(x,y,z+h/2),0.012,h,M['dark'],verts=6,parent=parent)
    cyl("antenna_base",(x,y,z+0.09),0.05,0.18,M['dark'],verts=10,parent=parent)

# ---------- models ----------
def tank():
    clear(); root=empty("tank_mbt",(0,0,0))
    # hull: length 7.0 body, barrel to ~9.5 total
    wedge("hull_lower",(0,-0.2,0.45),3.0,6.9,0.75,0.85,M['armor'],root)
    wedge("glacis",(0,2.55,0.95),2.95,2.0,0.28,0.85,M['armor'],root)  # sloped front plate
    box("hull_deck",(0,-0.7,1.32),(2.95,4.6,0.28),M['armor'],bevel=0.04,parent=root)
    box("engine_deck",(0,-2.75,1.42),(2.7,1.7,0.22),M['armor'],bevel=0.03,parent=root)
    for i in range(7):  # grille slats
        box("grille",( -0.9+i*0.3,-2.75,1.55),(0.16,1.5,0.05),M['dark'],bevel=0.01,parent=root)
    for s in (-1,1):
        track_assembly(1.42*s,6.9,0.62,1.05,root)
        # skirt with segments
        for i in range(6):
            box("skirt",(1.78*s,2.75-i*1.12,0.98),(0.07,1.06,0.62),M['armor'],bevel=0.02,parent=root)
        box("fender",(1.62*s,0,1.34),(0.55,6.9,0.07),M['armor'],bevel=0.02,parent=root)
        box("storage_box",(1.62*s,-1.9,1.52),(0.48,1.6,0.3),M['armor'],bevel=0.03,parent=root)
        cyl("headlight",(1.15*s,3.42,1.18),0.11,0.12,M['glass'],rot=(math.pi/2.4,0,0),verts=14,parent=root)
        box("tow_hook",(0.95*s,3.5,0.62),(0.16,0.22,0.16),M['steel'],bevel=0.02,parent=root)
        # tow cable along side
        cyl("tow_cable",(1.86*s,0.4,1.22),0.035,4.6,M['steel'],rot=(math.pi/2,0,0),verts=8,parent=root)
    era_grid(0,3.28,0.98,7,2,0.4,0.34,M['era'],root,rot=(math.radians(-32),0,0))
    box("driver_hatch",(-0.75,2.15,1.5),(0.62,0.7,0.09),M['armor'],bevel=0.03,parent=root)
    for i in range(3):
        box("periscope",(-0.95+i*0.2,2.55,1.52),(0.14,0.1,0.09),M['glass'],bevel=0.01,parent=root)
    cyl("fuel_drum_l",(-0.75,-3.85,1.05),0.32,1.3,M['armor'],rot=(0,math.pi/2,0),verts=18,parent=root)
    cyl("fuel_drum_r",(0.75,-3.85,1.05),0.32,1.3,M['armor'],rot=(0,math.pi/2,0),verts=18,parent=root)
    cyl("log",(0,-3.7,0.55),0.16,3.1,M['wood'],rot=(0,math.pi/2,0),verts=12,parent=root)
    # turret
    tur=empty("Turret",(0,0.25,1.46),root)
    wedge("turret_body",(0,0.1,0),2.35,3.1,0.55,0.78,M['armor'],tur)
    wedge("turret_cheek_l",(-0.95,1.25,0.05),0.75,1.3,0.62,0.72,M['armor'],tur,rot_z=math.radians(16))
    wedge("turret_cheek_r",(0.95,1.25,0.05),0.75,1.3,0.62,0.72,M['armor'],tur,rot_z=math.radians(-16))
    box("turret_roof",(0,-0.25,0.82),(1.9,2.2,0.14),M['armor'],bevel=0.04,parent=tur)
    era_grid(-1.22,0.55,0.42,1,2,0.4,0.36,M['era'],tur)
    era_grid(1.22,0.55,0.42,1,2,0.4,0.36,M['era'],tur)
    for s in (-1,1):
        for i in range(4):
            box("era_side",(1.2*s,1.15-i*0.42,0.42),(0.09,0.38,0.34),M['era'],bevel=0.015,parent=tur)
    cyl("commander_cupola",(-0.52,-0.35,0.98),0.34,0.24,M['armor'],verts=20,parent=tur)
    cyl("cupola_hatch",(-0.52,-0.35,1.13),0.30,0.07,M['armor'],verts=20,parent=tur)
    for k in range(5):
        a=k*math.pi*2/5
        box("cupola_glass",(-0.52+math.cos(a)*0.33,-0.35+math.sin(a)*0.33,1.0),(0.12,0.05,0.1),M['glass'],rot=(0,0,-a),bevel=0.01,parent=tur)
    cyl("gunner_hatch",(0.55,-0.3,0.94),0.30,0.10,M['armor'],verts=20,parent=tur)
    box("sight",(0.62,0.85,0.92),(0.34,0.55,0.28),M['armor'],bevel=0.03,parent=tur)
    box("sight_glass",(0.62,1.14,0.95),(0.24,0.04,0.18),M['glass'],bevel=0.01,parent=tur)
    box("wind_sensor",(-0.15,-1.15,1.25),(0.06,0.06,0.7),M['dark'],parent=tur)
    smoke_launchers(1.18,0.95,0.35,tur)
    # storage basket rear
    for i in range(9):
        box("basket_bar",(-0.95+i*0.24,-1.95,0.45),(0.045,0.045,0.75),M['dark'],parent=tur)
    box("basket_floor",(0,-1.95,0.08),(2.0,0.55,0.06),M['dark'],parent=tur)
    box("basket_rail",(0,-1.95,0.84),(2.0,0.05,0.05),M['dark'],parent=tur)
    box("crate",(-0.5,-1.95,0.42),(0.8,0.45,0.6),M['wood'],bevel=0.02,parent=tur)
    cyl("barrel_can",(0.55,-1.95,0.4),0.2,0.6,M['armor'],verts=14,parent=tur)
    # roof MG
    box("mg_mount",(-0.52,0.25,1.12),(0.1,0.1,0.35),M['dark'],parent=tur)
    box("mg_body",(-0.52,0.55,1.32),(0.11,0.75,0.16),M['dark'],bevel=0.02,parent=tur)
    cyl("mg_barrel",(-0.52,1.25,1.34),0.028,0.75,M['steel'],rot=(math.pi/2,0,0),verts=10,parent=tur)
    box("mg_ammo",(-0.68,0.45,1.22),(0.2,0.3,0.22),M['armor'],bevel=0.02,parent=tur)
    antenna(0.85,-1.25,0.85,2.6,tur); antenna(-0.9,-1.1,0.85,1.9,tur)
    # barrel
    bar=empty("Barrel",(0,1.55,0.42),tur)
    box("mantlet",(0,0.05,0),(0.72,0.5,0.62),M['armor'],bevel=0.08,parent=bar)
    cyl("barrel_base",(0,0.75,0),0.145,1.1,M['armor'],rot=(math.pi/2,0,0),verts=20,parent=bar)
    cyl("thermal_sleeve",(0,2.15,0),0.125,1.9,M['armor'],rot=(math.pi/2,0,0),verts=20,parent=bar)
    for i in range(5):
        cyl("sleeve_ring",(0,1.45+i*0.38,0),0.135,0.07,M['dark'],rot=(math.pi/2,0,0),verts=20,parent=bar)
    cyl("fume_extractor",(0,3.35,0),0.17,0.62,M['armor'],rot=(math.pi/2,0,0),verts=20,parent=bar)
    cyl("barrel_tip",(0,4.05,0),0.105,0.85,M['steel'],rot=(math.pi/2,0,0),verts=20,parent=bar)
    cyl("muzzle_brake",(0,4.55,0),0.155,0.34,M['dark'],rot=(math.pi/2,0,0),verts=20,parent=bar)
    for s in (-1,1):
        box("brake_port",(0.16*s,4.55,0),(0.08,0.2,0.16),M['dark'],bevel=0.02,parent=bar)
    cyl("bore",(0,4.73,0),0.085,0.04,M['rubber'],rot=(math.pi/2,0,0),verts=16,parent=bar)
    return root

def ifv():
    clear(); root=empty("ifv",(0,0,0))
    wedge("hull",(0,0,0.5),2.85,6.6,0.95,1.15,M['armor'],root)
    wedge("nose",(0,3.05,0.72),2.8,1.1,0.35,0.95,M['armor'],root)
    box("deck",(0,-0.4,1.72),(2.8,5.2,0.2),M['armor'],bevel=0.04,parent=root)
    for s in (-1,1):
        track_assembly(1.32*s,6.3,0.5,0.95,root)
        for i in range(5):
            box("skirt",(1.62*s,2.4-i*1.2,0.92),(0.06,1.14,0.55),M['armor'],bevel=0.02,parent=root)
        box("fender",(1.5*s,0,1.28),(0.45,6.4,0.06),M['armor'],bevel=0.02,parent=root)
        for i in range(4):  # firing ports
            cyl("firing_port",(1.46*s,0.6-i*0.75,1.45),0.09,0.08,M['dark'],rot=(0,math.pi/2,0),verts=12,parent=root)
        cyl("headlight",(1.05*s,3.45,1.25),0.1,0.1,M['glass'],rot=(math.pi/2.3,0,0),verts=12,parent=root)
    box("driver_hatch",(-0.8,2.45,1.86),(0.6,0.65,0.08),M['armor'],bevel=0.03,parent=root)
    for i in range(3):
        box("periscope",(-1.0+i*0.2,2.82,1.88),(0.13,0.09,0.08),M['glass'],parent=root)
    for i in range(4):  # troop roof hatches
        box("troop_hatch",((-0.62 if i%2==0 else 0.62),-1.15-(i//2)*1.15,1.86),(1.05,1.0,0.08),M['armor'],bevel=0.03,parent=root)
    box("rear_ramp",(0,-3.32,1.05),(1.9,0.1,1.5),M['armor'],rot=(math.radians(8),0,0),bevel=0.03,parent=root)
    box("ramp_door",(-0.45,-3.4,1.05),(0.75,0.06,1.25),M['armor'],bevel=0.02,parent=root)
    for i in range(6):
        box("grille",(-1.05+i*0.42,1.55,1.84),(0.28,0.9,0.05),M['dark'],parent=root)
    tur=empty("Turret",(0,0.85,1.82),root)
    wedge("turret_body",(0,0,0),1.7,2.1,0.42,0.58,M['armor'],tur)
    box("turret_roof",(0,-0.2,0.62),(1.35,1.5,0.12),M['armor'],bevel=0.04,parent=tur)
    cyl("hatch_l",(-0.38,-0.25,0.72),0.26,0.08,M['armor'],verts=18,parent=tur)
    cyl("hatch_r",(0.38,-0.25,0.72),0.26,0.08,M['armor'],verts=18,parent=tur)
    box("sight",(0.45,0.55,0.68),(0.3,0.45,0.26),M['armor'],bevel=0.03,parent=tur)
    box("sight_glass",(0.45,0.79,0.7),(0.2,0.04,0.16),M['glass'],parent=tur)
    smoke_launchers(0.88,0.55,0.25,tur)
    # ATGM twin launcher right side
    box("atgm_mount",(1.0,-0.15,0.55),(0.14,0.5,0.4),M['dark'],parent=tur)
    for dz in (0,0.34):
        cyl("atgm_tube",(1.12,0.35,0.45+dz),0.11,1.25,M['armor'],rot=(math.pi/2,0,0),verts=16,parent=tur)
        cyl("atgm_cap",(1.12,0.99,0.45+dz),0.115,0.05,M['dark'],rot=(math.pi/2,0,0),verts=16,parent=tur)
    antenna(-0.65,-0.85,0.65,2.2,tur)
    bar=empty("Barrel",(0,1.0,0.34),tur)
    box("mantlet",(0,0,0),(0.5,0.42,0.44),M['armor'],bevel=0.06,parent=bar)
    cyl("autocannon",(0,1.35,0),0.055,2.5,M['steel'],rot=(math.pi/2,0,0),verts=16,parent=bar)
    for i in range(4):
        cyl("cannon_ring",(0,0.6+i*0.55,0),0.075,0.1,M['dark'],rot=(math.pi/2,0,0),verts=14,parent=bar)
    cyl("muzzle",(0,2.68,0),0.085,0.22,M['dark'],rot=(math.pi/2,0,0),verts=14,parent=bar)
    cyl("coax_mg",(0.22,0.85,-0.05),0.03,1.5,M['dark'],rot=(math.pi/2,0,0),verts=10,parent=bar)
    return root

def artillery():
    clear(); root=empty("artillery",(0,0,0))
    wedge("hull",(0,0,0.5),3.0,7.4,0.85,1.0,M['armor2'],root)
    box("deck",(0,-0.3,1.56),(2.95,6.2,0.2),M['armor2'],bevel=0.04,parent=root)
    for s in (-1,1):
        track_assembly(1.42*s,7.0,0.58,1.0,root)
        box("fender",(1.6*s,0,1.3),(0.5,7.2,0.06),M['armor2'],bevel=0.02,parent=root)
        for i in range(5):
            box("skirt",(1.76*s,2.7-i*1.35,0.95),(0.06,1.28,0.58),M['armor2'],bevel=0.02,parent=root)
        box("spade_arm",(1.05*s,-3.9,0.55),(0.16,1.3,0.16),M['dark'],rot=(math.radians(28),0,0),parent=root)
    box("spade",(0,-4.45,0.28),(2.5,0.14,0.85),M['dark'],rot=(math.radians(18),0,0),bevel=0.03,parent=root)
    box("driver_cab",(-0.85,2.7,1.85),(1.15,1.3,0.65),M['armor2'],bevel=0.05,parent=root)
    box("cab_glass",(-0.85,3.36,1.95),(0.95,0.05,0.38),M['glass'],parent=root)
    for i in range(6):
        box("grille",(0.35+i*0.28,2.8,1.68),(0.17,1.2,0.05),M['dark'],parent=root)
    tur=empty("Turret",(0,-0.85,1.66),root)
    wedge("turret_body",(0,0,0),2.55,3.9,0.95,1.25,M['armor2'],tur)
    box("turret_roof",(0,-0.3,1.3),(2.2,3.0,0.14),M['armor2'],bevel=0.04,parent=tur)
    cyl("hatch",(-0.6,0.55,1.42),0.3,0.09,M['armor2'],verts=18,parent=tur)
    box("sight",(0.7,1.15,1.35),(0.36,0.5,0.3),M['armor2'],bevel=0.03,parent=tur)
    box("sight_glass",(0.7,1.41,1.38),(0.24,0.04,0.18),M['glass'],parent=tur)
    smoke_launchers(1.3,1.35,0.7,tur)
    for s in (-1,1):
        box("ammo_box",(1.05*s,-1.75,0.75),(0.55,0.7,0.9),M['armor2'],bevel=0.03,parent=tur)
        for i in range(3):
            cyl("shell",(0.95*s,-2.35,0.35+i*0.02),0.085,0.85,M['steel'],rot=(0,0,0),verts=12,parent=tur)
    box("mg_mount",(-0.6,1.05,1.55),(0.09,0.09,0.3),M['dark'],parent=tur)
    box("mg_body",(-0.6,1.35,1.72),(0.1,0.65,0.14),M['dark'],bevel=0.02,parent=tur)
    cyl("mg_barrel",(-0.6,1.95,1.74),0.025,0.65,M['steel'],rot=(math.pi/2,0,0),verts=8,parent=tur)
    antenna(0.9,-1.7,1.35,2.4,tur)
    bar=empty("Barrel",(0,1.95,0.78),tur)
    bar.rotation_euler=(math.radians(-16),0,0)  # elevated
    box("mantlet",(0,0.1,0),(0.85,0.7,0.85),M['armor2'],bevel=0.09,parent=bar)
    cyl("barrel_base",(0,1.0,0),0.17,1.5,M['armor2'],rot=(math.pi/2,0,0),verts=20,parent=bar)
    cyl("thermal_sleeve",(0,2.9,0),0.145,2.6,M['armor2'],rot=(math.pi/2,0,0),verts=20,parent=bar)
    for i in range(6):
        cyl("sleeve_ring",(0,1.9+i*0.45,0),0.155,0.08,M['dark'],rot=(math.pi/2,0,0),verts=18,parent=bar)
    cyl("fume_extractor",(0,4.35,0),0.20,0.7,M['armor2'],rot=(math.pi/2,0,0),verts=20,parent=bar)
    cyl("barrel_tip",(0,5.15,0),0.125,1.0,M['steel'],rot=(math.pi/2,0,0),verts=18,parent=bar)
    cyl("muzzle_brake",(0,5.8,0),0.19,0.42,M['dark'],rot=(math.pi/2,0,0),verts=18,parent=bar)
    for s in (-1,1):
        for i in range(3):
            box("brake_slot",(0.2*s,5.62+i*0.17,0),(0.07,0.1,0.2),M['dark'],parent=bar)
    cyl("bore",(0,6.02,0),0.10,0.04,M['rubber'],rot=(math.pi/2,0,0),verts=14,parent=bar)
    return root

def heli():
    clear(); root=empty("heli",(0,0,0))
    body=empty("Body",(0,0,1.55),root)
    sphere("fuselage",(0,0.4,0),(1.05,2.6,0.95),M['armor'],body,seg=28,subdiv=2)
    sphere("cockpit",(0,2.35,-0.08),(0.88,1.05,0.8),M['glass'],body,seg=24,subdiv=2)
    box("cockpit_frame",(0,2.9,0.42),(0.09,0.9,0.09),M['armor'],rot=(math.radians(28),0,0),parent=body)
    box("nose_sensor",(0,3.25,-0.55),(0.42,0.5,0.42),M['dark'],bevel=0.1,parent=body)
    sphere("sensor_ball",(0,3.45,-0.72),(0.2,0.2,0.2),M['glass'],body,seg=16,subdiv=1)
    box("engine_deck",(0,0.15,0.92),(1.5,2.6,0.5),M['armor'],bevel=0.12,parent=body)
    for s in (-1,1):
        cyl("engine",(0.62*s,0.35,1.02),0.34,1.9,M['armor'],rot=(math.pi/2,0,0),verts=20,parent=body)
        cyl("intake",(0.62*s,1.32,1.02),0.27,0.1,M['dark'],rot=(math.pi/2,0,0),verts=18,parent=body)
        cyl("exhaust",(0.98*s,-0.75,1.05),0.24,0.7,M['dark'],rot=(math.pi/2,0,s*math.radians(20)),verts=16,parent=body)
        # stub wing + pylons + rocket pods + missiles
        box("stub_wing",(1.75*s,0.55,0.18),(2.1,0.95,0.14),M['armor'],rot=(0,s*math.radians(-4),0),bevel=0.04,parent=body)
        cyl("rocket_pod",(2.55*s,0.55,-0.28),0.30,1.7,M['armor'],rot=(math.pi/2,0,0),verts=20,parent=body)
        for k in range(7):
            a=k*math.pi*2/7
            cyl("pod_tube",(2.55*s+math.cos(a)*0.17,1.42,-0.28+math.sin(a)*0.17),0.065,0.06,M['dark'],rot=(math.pi/2,0,0),verts=10,parent=body)
        box("pylon",(1.55*s,0.55,-0.22),(0.16,0.8,0.42),M['dark'],parent=body)
        for dz in (0,0.3):
            cyl("atgm",(1.55*s,0.75,-0.62+dz*0),0.09,1.5,M['armor2'],rot=(math.pi/2,0,0),verts=14,parent=body)
            cone("atgm_nose",(1.55*s,1.62,-0.62),0.09,0.01,0.28,M['dark'],rot=(math.pi/2,0,0),verts=14,parent=body)
            for f in range(4):
                box("atgm_fin",(1.55*s+math.cos(f*math.pi/2)*0.13,0.12,-0.62+math.sin(f*math.pi/2)*0.13),(0.03,0.3,0.2),M['dark'],rot=(f*math.pi/2,0,0),parent=body)
        # gear
        cyl("gear_strut",(0.95*s,1.15,-0.95),0.07,0.85,M['steel'],rot=(0,s*math.radians(18),0),verts=10,parent=body)
        cyl("wheel",(1.12*s,1.15,-1.38),0.30,0.2,M['rubber'],rot=(0,math.pi/2,0),verts=18,parent=body)
        cyl("wheel_hub",(1.12*s,1.15,-1.38),0.14,0.22,M['steel'],rot=(0,math.pi/2,0),verts=12,parent=body)
        box("flare_dispenser",(0.92*s,-1.55,-0.35),(0.18,0.65,0.4),M['dark'],bevel=0.03,parent=body)
        box("nav_light",(2.82*s,0.55,0.22),(0.09,0.22,0.09),M['red'] if s<0 else M['leaf2'],parent=body)
    # chin gun turret
    tur=empty("Turret",(0,2.55,-0.85),body)
    sphere("gun_turret",(0,0,0),(0.34,0.42,0.3),M['dark'],tur,seg=18,subdiv=1)
    bar=empty("Barrel",(0,0.3,-0.05),tur)
    for dx in (-0.07,0,0.07):
        cyl("gun_barrel",(dx,0.75,0),0.032,1.5,M['steel'],rot=(math.pi/2,0,0),verts=10,parent=bar)
    cyl("gun_shroud",(0,0.35,0),0.13,0.55,M['dark'],rot=(math.pi/2,0,0),verts=14,parent=bar)
    # tail
    cone("tail_boom",(0,-4.3,0.28),0.16,0.52,4.6,M['armor'],rot=(-math.pi/2,0,0),verts=18,parent=body)
    box("tail_fin",(0,-6.45,0.75),(0.1,0.95,1.55),M['armor'],rot=(math.radians(-12),0,0),bevel=0.04,parent=body)
    box("stabilizer",(0,-5.5,0.42),(2.3,0.6,0.09),M['armor'],bevel=0.03,parent=body)
    cyl("tail_wheel",(0,-5.9,-0.55),0.2,0.14,M['rubber'],rot=(0,math.pi/2,0),verts=14,parent=body)
    cyl("tail_strut",(0,-5.9,-0.2),0.05,0.55,M['steel'],verts=8,parent=body)
    tr=empty("TailRotor",(0.14,-6.45,0.85),body)
    cyl("tr_hub",(0,0,0),0.11,0.16,M['dark'],rot=(0,math.pi/2,0),verts=12,parent=tr)
    for k in range(4):
        box("tr_blade",(0,math.cos(k*math.pi/2)*0.62,math.sin(k*math.pi/2)*0.62),(0.04,1.15,0.17),M['dark'],rot=(k*math.pi/2,0,0),bevel=0.02,parent=tr)
    # main rotor
    cyl("mast",(0,0.25,1.45),0.13,0.75,M['steel'],verts=14,parent=body)
    rot=empty("Rotor",(0,0.25,1.85),body)
    cyl("rotor_hub",(0,0,0),0.34,0.3,M['dark'],verts=16,parent=rot)
    sphere("hub_cap",(0,0,0.18),(0.3,0.3,0.18),M['armor'],rot,seg=16,subdiv=1)
    for k in range(5):
        a=k*math.pi*2/5
        blade=box("rotor_blade",(math.cos(a)*3.3,math.sin(a)*3.3,0.02),(6.2,0.42,0.06),M['dark'],rot=(0,0,a),bevel=0.02,parent=rot)
        box("blade_tip",(math.cos(a)*6.25,math.sin(a)*6.25,0.02),(0.5,0.44,0.065),M['white'],rot=(0,0,a),parent=rot)
        cyl("pitch_link",(math.cos(a)*0.5,math.sin(a)*0.5,-0.28),0.03,0.5,M['steel'],verts=8,parent=rot)
    antenna(0,-2.2,0.55,0.7,body)
    cyl("pitot",(0.55,3.15,0.15),0.025,0.85,M['steel'],rot=(math.pi/2,0,0),verts=8,parent=body)
    box("wire_cutter_top",(0,2.15,1.05),(0.05,0.4,0.55),M['dark'],rot=(math.radians(-30),0,0),parent=body)
    box("wire_cutter_low",(0,2.7,-1.15),(0.05,0.4,0.5),M['dark'],rot=(math.radians(30),0,0),parent=body)
    return root

def bunker():
    clear(); root=empty("bunker",(0,0,0))
    # earth mound
    sphere("mound",(0,-0.6,-0.4),(4.6,3.6,1.7),M['sand'],root,seg=28,subdiv=2,jitter=0.08)
    box("base",(0,0,0.35),(6.4,4.6,0.7),M['concrete_d'],bevel=0.06,parent=root)
    box("walls",(0,-0.2,1.45),(5.6,3.8,1.6),M['concrete'],bevel=0.08,parent=root)
    box("roof",(0,-0.2,2.42),(6.2,4.4,0.45),M['concrete'],bevel=0.08,parent=root)
    box("roof_lip",(0,1.95,2.2),(6.2,0.35,0.5),M['concrete_d'],bevel=0.05,parent=root)
    # firing slits front (+Y)
    for x in (-1.7,0,1.7):
        box("slit_frame",(x,1.72,1.62),(1.35,0.22,0.62),M['concrete_d'],bevel=0.04,parent=root)
        box("slit",(x,1.85,1.62),(1.15,0.1,0.34),M['rubber'],parent=root)
        cyl("mg_barrel",(x,2.25,1.6),0.035,0.85,M['dark'],rot=(math.pi/2,0,0),verts=10,parent=root)
    for s in (-1,1):
        box("side_slit",(2.82*s,0.5,1.62),(0.1,0.9,0.32),M['rubber'],parent=root)
        box("side_frame",(2.8*s,0.5,1.62),(0.16,1.1,0.55),M['concrete_d'],bevel=0.03,parent=root)
    box("door",(0,-2.12,1.25),(1.0,0.12,1.9),M['dark'],bevel=0.03,parent=root)
    for i in range(4):
        box("door_rib",(0,-2.2,0.6+i*0.45),(0.9,0.05,0.09),M['steel'],parent=root)
    cyl("vent",(2.1,-1.2,2.95),0.22,0.65,M['rust'],verts=14,parent=root)
    cone("vent_cap",(2.1,-1.2,3.38),0.34,0.05,0.28,M['rust'],verts=14,parent=root)
    cyl("periscope",(-2.0,0.9,2.95),0.09,0.7,M['dark'],verts=10,parent=root)
    box("periscope_head",(-2.0,1.05,3.32),(0.2,0.34,0.18),M['dark'],bevel=0.03,parent=root)
    # sandbag rows front and roof edge
    for row in range(3):
        for i in range(14):
            x=-3.0+i*0.46+(0.2 if row%2 else 0)
            sphere("sandbag",(x,2.55+row*0.05,0.28+row*0.30),(0.30,0.20,0.17),M['sand'],root,seg=12,subdiv=1,jitter=0.02)
    for i in range(12):
        sphere("sandbag_roof",(-2.75+i*0.5,1.85,2.82),(0.30,0.20,0.17),M['sand'],root,seg=12,subdiv=1,jitter=0.02)
    for i in range(26):  # rubble
        sphere("rubble",(random.uniform(-4.2,4.2),random.uniform(2.2,4.2),0.12),(random.uniform(0.1,0.35),)*3,M['concrete_d'],root,seg=8,subdiv=0,jitter=0.05)
    for i in range(8):  # rebar
        cyl("rebar",(random.uniform(-2.6,2.6),1.9,2.35),0.025,random.uniform(0.5,1.1),M['rust'],rot=(random.uniform(0.6,1.2),0,random.uniform(-0.4,0.4)),verts=6,parent=root)
    antenna(-2.6,-1.6,2.65,2.8,root)
    box("ammo_crate",(2.6,-2.5,0.35),(0.9,0.6,0.55),M['wood'],bevel=0.03,parent=root)
    box("ammo_crate2",(2.55,-2.45,0.92),(0.8,0.55,0.5),M['wood'],rot=(0,0,0.18),bevel=0.03,parent=root)
    return root

def building():
    clear(); root=empty("building_ruin",(0,0,0))
    W,D,FH=12,9,3.1
    box("slab0",(0,0,0.15),(W+0.6,D+0.6,0.3),M['concrete_d'],bevel=0.04,parent=root)
    # walls per floor with window holes simulated by segments; damage grows upward/right
    for f in range(3):
        z0=0.3+f*FH
        box("slab",(0,0,z0+FH-0.12),(W,D,0.24),M['concrete'],bevel=0.03,parent=root)
        # front/back walls: pillars + lintels leaving windows
        for side in (-1,1):
            y=side*(D/2-0.15)
            for i in range(5):
                x=-W/2+0.4+i*(W-0.8)/4
                if f==2 and side==1 and i>=3: continue  # blown corner
                if f==2 and side==-1 and i==4: continue
                box("pillar",(x,y,z0+FH/2),(0.55,0.3,FH),M['concrete'],bevel=0.03,parent=root)
            for i in range(4):
                x=-W/2+ (i+0.5)*W/4
                if f==2 and side==1 and i>=2: 
                    # jagged remnant
                    box("remnant",(x-0.8,y,z0+0.5),(1.2,0.3,1.0),M['brick'],rot=(0,0,0.06),bevel=0.04,parent=root)
                    continue
                box("sill",(x,y,z0+0.45),(W/4-0.55,0.3,0.9),M['brick'] if f==0 else M['concrete'],bevel=0.03,parent=root)
                box("lintel",(x,y,z0+FH-0.45),(W/4-0.55,0.3,0.9),M['concrete'],bevel=0.03,parent=root)
                if random.random()<0.55:  # remaining glass / boards
                    if random.random()<0.5:
                        box("glass",(x,y,z0+1.75),(W/4-0.7,0.05,1.15),M['glass'],parent=root)
                    else:
                        for b in range(3):
                            box("board",(x,y+side*0.18,z0+1.35+b*0.42),(W/4-0.6,0.05,0.3),M['wood'],rot=(0,0,random.uniform(-0.05,0.05)),parent=root)
                box("frame_v",(x,y,z0+1.75),(0.07,0.34,1.3),M['dark'],parent=root)
        for side in (-1,1):
            x=side*(W/2-0.15)
            for i in range(3):
                y=-D/2+(i+0.5)*D/3
                if f==2 and side==1 and i==2: continue
                box("side_sill",(x,y,z0+0.45),(0.3,D/3-0.5,0.9),M['concrete'],bevel=0.03,parent=root)
                box("side_lintel",(x,y,z0+FH-0.45),(0.3,D/3-0.5,0.9),M['concrete'],bevel=0.03,parent=root)
            for i in range(4):
                y=-D/2+0.4+i*(D-0.8)/3
                if f==2 and side==1 and i>=2: continue
                box("side_pillar",(x,y,z0+FH/2),(0.3,0.55,FH),M['concrete'],bevel=0.03,parent=root)
        # interior partitions + stairs hint
        box("partition",(-1.5,0,z0+FH/2),(0.18,D-1.2,FH-0.3),M['concrete_d'],bevel=0.02,parent=root)
        for s_i in range(6):
            box("stair",(3.6,-2.6+s_i*0.42,z0+0.25+s_i*0.24),(1.6,0.42,0.14),M['concrete_d'],parent=root)
        # balconies front
        for i in range(3):
            if f==2 and i==2: continue
            x=-3.8+i*3.8
            box("balcony",(x,D/2+0.55,z0+0.92),(2.4,1.1,0.14),M['concrete'],bevel=0.03,parent=root)
            for b in range(7):
                box("rail_bar",(x-1.1+b*0.37,D/2+1.05,z0+1.35),(0.045,0.045,0.75),M['rust'],parent=root)
            box("rail_top",(x,D/2+1.05,z0+1.74),(2.4,0.06,0.06),M['rust'],parent=root)
            if random.random()<0.7:
                box("ac_unit",(x+0.75,D/2+0.35,z0+1.25),(0.75,0.35,0.55),M['white'],bevel=0.03,parent=root)
    # roof remnants
    box("roof_slab",(-2.6,0,0.3+3*FH+0.1),(6.4,D-0.4,0.26),M['concrete_d'],rot=(0,math.radians(2.5),0),bevel=0.04,parent=root)
    box("roof_tilt",(3.4,1.2,0.3+3*FH-0.9),(4.6,5.5,0.24),M['concrete_d'],rot=(math.radians(14),math.radians(-9),0.1),bevel=0.04,parent=root)
    cyl("water_tank",(-4.2,-2.6,0.3+3*FH+0.95),0.85,1.5,M['rust'],verts=18,parent=root)
    antenna(-5.2,3.4,0.3+3*FH,3.2,root)
    # collapsed corner rubble pile
    for i in range(90):
        a=random.random()*math.pi*2; r=random.random()**0.6*3.4
        x=5.2+math.cos(a)*r; y=3.6+math.sin(a)*r*0.8
        z=max(0.15,(1-r/3.6)*2.4*random.random())
        s=random.uniform(0.18,0.75)
        box("rubble",(x,y,z),(s,s*random.uniform(0.4,0.8),s*0.6),random.choice([M['concrete'],M['concrete_d'],M['brick']]),
            rot=(random.random()*0.8,random.random()*0.8,random.random()*3),bevel=0.03,parent=root)
    for i in range(40):
        box("debris",(random.uniform(-7,7),random.uniform(-6.5,6.5),0.12),(random.uniform(0.2,0.7),0.3,0.16),
            random.choice([M['concrete_d'],M['brick']]),rot=(0,0,random.random()*3),bevel=0.02,parent=root)
    for i in range(16):  # rebar sticking from broken slab
        cyl("rebar",(random.uniform(1,5.6),random.uniform(2.5,4.4),random.uniform(6.2,9.2)),0.028,random.uniform(0.7,1.6),M['rust'],
            rot=(random.uniform(0.4,1.4),0,random.uniform(-0.6,0.6)),verts=6,parent=root)
    box("sign",(-2.5,D/2+0.22,2.75),(4.6,0.1,0.85),M['rust'],rot=(0,0,math.radians(-4)),bevel=0.03,parent=root)
    box("doorway",(0,D/2-0.1,1.35),(1.5,0.35,2.4),M['rubber'],parent=root)
    box("awning",(0,D/2+0.75,2.72),(2.6,1.5,0.08),M['dark'],rot=(math.radians(18),0,0),parent=root)
    return root

def pine():
    clear(); root=empty("tree_pine",(0,0,0))
    cyl("trunk",(0,0,2.2),0.30,4.4,M['bark'],verts=14,parent=root)
    cone("trunk_taper",(0,0,5.6),0.26,0.05,4.6,M['bark'],verts=12,parent=root)
    for i in range(7):  # root flares
        a=i*math.pi*2/7
        box("root",(math.cos(a)*0.55,math.sin(a)*0.55,0.22),(1.1,0.24,0.4),M['bark'],rot=(0,0,a),bevel=0.06,parent=root)
    layers=11
    for i in range(layers):
        t=i/(layers-1); z=2.6+t*6.4; r=2.35*(1-t*0.82)
        c=cone("canopy",(random.uniform(-0.08,0.08),random.uniform(-0.08,0.08),z),r,r*0.32,1.55,
               M['leaf'] if i%2==0 else M['leaf2'],verts=30,parent=root)
        for v in c.data.vertices:
            v.co.x+=random.uniform(-0.13,0.13); v.co.y+=random.uniform(-0.13,0.13); v.co.z+=random.uniform(-0.09,0.09)
        # drooping branch tips
        for k in range(12):
            a=k*math.pi/6+i*0.4
            cone("branch",(math.cos(a)*r*0.82,math.sin(a)*r*0.82,z-0.55),0.30,0.03,1.15,M['leaf'],
                 rot=(math.sin(a)*1.15,-math.cos(a)*1.15,0),verts=12,parent=root)
    cone("top",(0,0,9.65),0.42,0.02,1.5,M['leaf2'],verts=14,parent=root)
    for i in range(14):  # cones
        a=random.random()*6.28; z=random.uniform(3,7.5); r=2.1*(1-(z-2.6)/8)
        sphere("pinecone",(math.cos(a)*r,math.sin(a)*r,z),(0.09,0.09,0.16),M['wood'],root,seg=8,subdiv=0)
    return root

def broad():
    clear(); root=empty("tree_broad",(0,0,0))
    cyl("trunk",(0,0,1.7),0.42,3.4,M['bark'],verts=16,parent=root)
    cone("trunk_up",(0.15,0.1,4.1),0.36,0.14,2.2,M['bark'],rot=(0.08,0.06,0),verts=14,parent=root)
    for i in range(6):
        a=i*math.pi/3
        box("root",(math.cos(a)*0.7,math.sin(a)*0.7,0.25),(1.4,0.3,0.48),M['bark'],rot=(0,0,a),bevel=0.08,parent=root)
    branches=[(0.9,0.3,5.0,0.7),( -0.9,0.5,5.2,-0.75),(0.2,-1.0,5.0,0.2),(-0.4,-0.8,5.5,-0.4),(0.6,0.9,5.6,0.45),(0,0,6.1,0)]
    tips=[]
    for bx,by,bz,tilt in branches:
        cyl("branch",(bx*0.55,by*0.55,(3.6+bz)/2),0.15,2.4,M['bark'],rot=(by*0.55,-bx*0.55,0),verts=10,parent=root)
        tips.append((bx*1.7,by*1.7,bz+0.7))
    tips.append((0,0,7.6))
    for (x,y,z) in tips:
        for j in range(3):
            r=random.uniform(1.25,1.85)
            sphere("canopy",(x+random.uniform(-0.7,0.7),y+random.uniform(-0.7,0.7),z+random.uniform(-0.45,0.55)),
                   (r,r*0.92,r*0.78),M['leaf'] if j%2==0 else M['leaf2'],root,seg=20,subdiv=1,jitter=0.16)
    for i in range(24):  # hanging leaf clusters
        a=random.random()*6.28; r=random.uniform(1.8,3.1); z=random.uniform(4.6,7.4)
        sphere("leaf_cluster",(math.cos(a)*r,math.sin(a)*r,z),(0.5,0.5,0.42),M['leaf2'],root,seg=10,subdiv=1,jitter=0.08)
    return root

BUILDERS=[("tank_mbt",tank),("ifv",ifv),("artillery",artillery),("heli",heli),
          ("bunker",bunker),("building_ruin",building),("tree_pine",pine),("tree_broad",broad)]

def export(name):
    bpy.ops.object.select_all(action='SELECT')
    path=os.path.join(OUT,name+".glb")
    bpy.ops.export_scene.gltf(filepath=path,export_format='GLB',export_apply=True,
                              export_yup=True,export_materials='EXPORT')
    # tri count via evaluated depsgraph
    dg=bpy.context.evaluated_depsgraph_get(); tris=0
    for o in bpy.context.scene.objects:
        if o.type=='MESH':
            me=o.evaluated_get(dg).to_mesh()
            me.calc_loop_triangles(); tris+=len(me.loop_triangles)
    print(f"RESULT {name} tris={tris} size={os.path.getsize(path)}")
    return tris

mats()
import sys
_only=sys.argv[sys.argv.index('--')+1:] if '--' in sys.argv else []
for name,fn in BUILDERS:
    if _only and name not in _only: continue
    fn(); export(name)
print("ALL_DONE")
