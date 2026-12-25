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
    M['glass']=mat("glass",(0.03,0.08,0.11),0.12,0.4)
    M['era']=mat("era",(0.13,0.16,0.09),0.6,0.3)
    M['concrete']=mat("concrete",(0.115,0.105,0.082),0.95,0.0)
    M['concrete_d']=mat("concrete_dark",(0.045,0.042,0.037),0.97,0.0)
    M['brick']=mat("brick",(0.085,0.030,0.018),0.95,0.0)
    M['wood']=mat("wood",(0.085,0.048,0.022),0.9,0.0)
    M['bark']=mat("bark",(0.032,0.021,0.013),0.98,0.0)
    M['leaf']=mat("leaf",(0.010,0.032,0.008),0.97,0.0)
    M['leaf2']=mat("leaf_light",(0.022,0.052,0.012),0.97,0.0)
    M['sand']=mat("sandbag",(0.095,0.068,0.036),0.97,0.0)
    M['rust']=mat("rust",(0.085,0.032,0.012),0.85,0.3)
    M['red']=mat("red_light",(0.6,0.02,0.02),0.3,0.1)
    M['white']=mat("paint_white",(0.20,0.19,0.17),0.85,0.1)
    M['soil']=mat("soil_dark",(0.026,0.018,0.011),1.0,0.0)
    M['soil2']=mat("soil_mid",(0.052,0.037,0.022),1.0,0.0)
    M['char']=mat("char",(0.035,0.033,0.03),1.0,0.0)
    M['leaf3']=mat("leaf_olive",(0.038,0.065,0.016),0.97,0.0)
    M['bark_d']=mat("bark_dark",(0.016,0.011,0.007),1.0,0.0)
    M['team']=mat("team_stripe",(0.55,0.55,0.55),0.45,0.2)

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

def branch_between(p1,p2,r,m,parent=None,name="branch"):
    a,b=Vector(p1),Vector(p2); d=b-a; L=d.length
    bpy.ops.mesh.primitive_cone_add(vertices=10,radius1=r,radius2=r*0.55,depth=L,location=(a+b)/2)
    o=bpy.context.object; o.name=name
    o.rotation_mode='QUATERNION'; o.rotation_quaternion=Vector((0,0,1)).rotation_difference(d.normalized())
    bpy.ops.object.shade_smooth()
    return finish(o,m,parent)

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



def cyl_between(name,p1,p2,r,m,parent=None,verts=10):
    a,b=Vector(p1),Vector(p2); mid=(a+b)/2; d=b-a
    o=cyl(name,tuple(mid),r,d.length,m,verts=verts,parent=parent)
    o.rotation_mode='QUATERNION'
    o.rotation_quaternion=Vector((0,0,1)).rotation_difference(d.normalized())
    return o

# ---------- hand-authored loft helpers (explicit station tables) ----------
def loft(name,stations,m,parent=None,seg=36,bottom_flat=0.82):
    """Fuselage loft. stations: [(y, rx, rz, zc)] nose +Y. Capped ends, flattened belly."""
    verts=[]; faces=[]
    for (y,rx,rz,zc) in stations:
        for i in range(seg):
            a=i/seg*2*math.pi; s=math.sin(a)
            verts.append((math.cos(a)*rx, y, zc+s*rz*(bottom_flat if s<0 else 1.0)))
    for j in range(len(stations)-1):
        for i in range(seg):
            a=j*seg+i; b=j*seg+(i+1)%seg; c=(j+1)*seg+(i+1)%seg; d=(j+1)*seg+i
            faces.append((a,d,c,b))
    # end caps (fans to station centers)
    y0,_,_,zc0=stations[0]; c0=len(verts); verts.append((0,y0,zc0))
    for i in range(seg): faces.append((c0,(i+1)%seg,i))
    y1,_,_,zc1=stations[-1]; c1=len(verts); verts.append((0,y1,zc1)); base=(len(stations)-1)*seg
    for i in range(seg): faces.append((c1,base+i,base+(i+1)%seg))
    me=bpy.data.meshes.new(name); me.from_pydata(verts,[],faces); me.update()
    o=bpy.data.objects.new(name,me); bpy.context.collection.objects.link(o)
    bpy.context.view_layer.objects.active=o; o.select_set(True)
    bpy.ops.object.shade_smooth(); o.select_set(False)
    return finish(o,m,parent)

def _airfoil_pts(chord,thick):
    """Closed cambered airfoil loop in (y,z): LE at y=0 going back -Y. 14 pts."""
    ts=[0,0.06,0.15,0.3,0.5,0.7,0.88,1.0]
    def yt(t): return 5*thick*(0.2969*math.sqrt(max(t,1e-6))-0.126*t-0.3516*t*t+0.2843*t**3-0.1036*t**4)
    def cam(t): return 0.018*chord*math.sin(math.pi*t)
    upper=[(-t*chord, cam(t)+yt(t)*chord) for t in ts]
    lower=[(-t*chord, cam(t)-yt(t)*chord) for t in reversed(ts[1:-1])]
    return upper+lower

def wing2(name,stations,m,parent=None,side=1):
    """Airfoil wing loft. stations: [(x_abs, y_le, chord, z, thick_ratio)] root->tip."""
    loops=[_airfoil_pts(c,t) for (_,_,c,_,t) in stations]
    n=len(loops[0]); verts=[]; faces=[]
    for (x,yle,c,z,t),loop in zip(stations,loops):
        for (dy,dz) in loop: verts.append((side*x, yle+dy, z+dz))
    for j in range(len(stations)-1):
        for i in range(n):
            a=j*n+i; b=j*n+(i+1)%n; cc=(j+1)*n+(i+1)%n; d=(j+1)*n+i
            faces.append((a,b,cc,d) if side>0 else (a,d,cc,b))
    for j,flip in ((0,side>0),(len(stations)-1,side<0)):
        faces.append(tuple(j*n+i for i in (range(n-1,-1,-1) if flip else range(n))))
    me=bpy.data.meshes.new(name); me.from_pydata(verts,[],faces); me.update()
    o=bpy.data.objects.new(name,me); bpy.context.collection.objects.link(o)
    bpy.context.view_layer.objects.active=o; o.select_set(True)
    bpy.ops.object.shade_smooth(); o.select_set(False)
    return finish(o,m,parent)

def fin2(name,stations,m,parent=None):
    """Vertical fin loft. stations: [(z, y_le, chord, x_off, thick_ratio)] root->tip."""
    loops=[_airfoil_pts(c,t) for (_,_,c,_,t) in stations]
    n=len(loops[0]); verts=[]; faces=[]
    for (z,yle,c,xo,t),loop in zip(stations,loops):
        for (dy,dx) in loop: verts.append((xo+dx, yle+dy, z))
    for j in range(len(stations)-1):
        for i in range(n):
            a=j*n+i; b=j*n+(i+1)%n; cc=(j+1)*n+(i+1)%n; d=(j+1)*n+i
            faces.append((a,d,cc,b))
    faces.append(tuple(range(n)))
    base=(len(stations)-1)*n
    faces.append(tuple(base+i for i in range(n-1,-1,-1)))
    me=bpy.data.meshes.new(name); me.from_pydata(verts,[],faces); me.update()
    o=bpy.data.objects.new(name,me); bpy.context.collection.objects.link(o)
    bpy.context.view_layer.objects.active=o; o.select_set(True)
    bpy.ops.object.shade_smooth(); o.select_set(False)
    return finish(o,m,parent)

def nozzle(x,y,z,r,parent):
    """Twin-engine nozzle: outer shroud, recessed dark turbine face, center plug, petal ring."""
    cone("nozzle_shroud",(x,y,z),r*0.86,r,0.95,M['airframe_d'],rot=(-math.pi/2,0,0),verts=26,parent=parent)
    cyl("turbine_face",(x,y-0.30,z),r*0.74,0.08,M['rubber'],rot=(math.pi/2,0,0),verts=26,parent=parent)
    cone("center_plug",(x,y-0.52,z),0.02,r*0.34,0.5,M['steel'],rot=(-math.pi/2,0,0),verts=18,parent=parent)
    for k in range(16):
        a=k*math.pi/8
        box("nozzle_petal",(x+math.cos(a)*r*0.80,y-0.40,z+math.sin(a)*r*0.80),(r*0.30,0.48,0.03),
            M['steel'],rot=(a,0,0),bevel=0.008,parent=parent)

def intake(x,y,z,w,h,length,parent,side=1):
    """Box intake hugging fuselage: splitter plate gap, lip frame, dark duct recess."""
    box("intake_body",(x,y,z),(w,length,h),M['airframe'],bevel=0.09,parent=parent)
    box("splitter",(x-side*(w/2+0.05),y+length*0.18,z),(0.05,length*0.55,h*0.92),M['airframe_d'],parent=parent)
    box("duct_dark",(x,y+length/2+0.015,z),(w*0.82,0.05,h*0.8),M['rubber'],parent=parent)
    box("lip_top",(x,y+length/2+0.03,z+h*0.46),(w*0.98,0.09,0.1),M['airframe_d'],parent=parent)
    box("lip_bot",(x,y+length/2+0.03,z-h*0.46),(w*0.98,0.09,0.1),M['airframe_d'],parent=parent)
    for sd in (-1,1):
        box("lip_side",(x+sd*w*0.46,y+length/2+0.03,z),(0.1,0.09,h*0.98),M['airframe_d'],parent=parent)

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
    cyl("log",(0,-3.78,0.62),0.16,3.1,M['wood'],rot=(0,math.pi/2,0),verts=12,parent=root)
    for s in (-1,1): box("log_bracket",(1.25*s,-3.62,0.72),(0.09,0.4,0.5),M['dark'],parent=root)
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
        box("spade_arm",(1.05*s,-3.95,0.72),(0.16,1.35,0.16),M['dark'],rot=(math.radians(24),0,0),parent=root)
    box("spade",(0,-4.5,0.46),(2.5,0.14,0.85),M['dark'],rot=(math.radians(18),0,0),bevel=0.03,parent=root)
    box("spade_edge",(0,-4.62,0.11),(2.5,0.2,0.1),M['steel'],rot=(math.radians(18),0,0),parent=root)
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
        box("shell_rack",(1.05*s,-1.72,0.28),(0.5,0.62,0.1),M['dark'],parent=tur)
        for i in range(3):
            cyl("shell",(0.88*s+i*0.17*s,-1.72,0.42),0.075,0.55,M['steel'],rot=(math.pi/2,0,0),verts=12,parent=tur)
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
    body=empty("Body",(0,0,1.62),root)
    # Mi-28/Apache class: armored loft, flat cheeks, stepped tandem cockpit
    loft("fuselage",[
        (-2.9,0.52,0.62,0.28),(-2.2,0.82,0.82,0.22),(-1.0,1.02,0.95,0.12),
        (0.4,1.08,1.0,0.06),(1.6,1.0,0.96,0.02),(2.5,0.86,0.86,-0.04),
        (3.25,0.62,0.68,-0.16),(3.8,0.34,0.46,-0.3),(4.05,0.06,0.12,-0.38)],
        M['armor'],body,seg=36,bottom_flat=0.78)
    # tandem cockpits: rear raised, front lower, flat armored glass lofts
    loft("cockpit_rear",[(0.55,0.3,0.18,0.78),(1.15,0.62,0.44,0.82),(1.95,0.6,0.46,0.8),(2.45,0.34,0.3,0.7)],
         M['glass'],body,seg=24,bottom_flat=0.3)
    loft("cockpit_front",[(2.15,0.28,0.15,0.5),(2.75,0.56,0.4,0.52),(3.45,0.5,0.38,0.44),(3.85,0.22,0.2,0.3)],
         M['glass'],body,seg=24,bottom_flat=0.3)
    for yy,zz in ((1.95,1.18),(3.45,0.78)):
        box("canopy_bow",(0,yy,zz),(0.08,0.1,0.4),M['armor'],rot=(math.radians(20),0,0),parent=body)
    # cheek avionics fairings + nose sensor ball
    for s in (-1,1):
        box("cheek",(0.92*s,2.2,-0.28),(0.42,1.7,0.72),M['armor'],bevel=0.12,parent=body)
        box("cheek_vent",(1.14*s,1.75,-0.2),(0.05,0.6,0.34),M['dark'],parent=body)
    sphere("sensor_ball",(0,3.95,-0.62),(0.27,0.27,0.27),M['dark'],body,seg=20,subdiv=1)
    sphere("sensor_lens",(0,4.18,-0.68),(0.13,0.08,0.13),M['glass'],body,seg=14,subdiv=1)
    box("nose_radar",(0,3.7,0.28),(0.5,0.55,0.34),M['dark'],bevel=0.09,parent=body)
    # engine deck, twin engines, IR-suppressed upward exhausts
    box("engine_deck",(0,-0.1,1.02),(1.55,2.9,0.42),M['armor'],bevel=0.13,parent=body)
    box("gearbox_fairing",(0,0.25,1.28),(0.95,1.5,0.4),M['armor'],bevel=0.14,parent=body)
    for s in (-1,1):
        cyl("engine",(0.66*s,0.3,1.08),0.36,2.1,M['armor'],rot=(math.pi/2,0,0),verts=22,parent=body)
        cyl("intake",(0.66*s,1.38,1.08),0.29,0.12,M['dark'],rot=(math.pi/2,0,0),verts=20,parent=body)
        cyl("intake_lip",(0.66*s,1.44,1.08),0.33,0.1,M['armor'],rot=(math.pi/2,0,0),verts=20,parent=body)
        # exhaust ejector angled up-out with dark inner
        cyl_between("exhaust",(0.85*s,-0.75,1.12),(1.28*s,-1.25,1.42),0.27,M['dark'],body,verts=18)
        cyl_between("exhaust_inner",(1.2*s,-1.18,1.38),(1.34*s,-1.32,1.47),0.2,M['rubber'],body,verts=16)
        # stub wing airfoil loft + endplate pylon
        wing2("stub_wing",[(0.8,1.05,1.15,0.22,0.09),(1.9,0.98,1.0,0.14,0.08),(2.85,0.9,0.85,0.05,0.07)],
              M['armor'],body,side=s)
        box("wingtip_pylon",(2.88*s,0.5,-0.18),(0.16,0.95,0.55),M['dark'],bevel=0.03,parent=body)
        # rocket pod: body, front plate with 19 tube mouths, rear cone
        cyl("rocket_pod",(2.55*s,0.5,-0.42),0.32,1.85,M['armor'],rot=(math.pi/2,0,0),verts=24,parent=body)
        cyl("pod_face",(2.55*s,1.45,-0.42),0.32,0.07,M['dark'],rot=(math.pi/2,0,0),verts=24,parent=body)
        tube_pts=[(0,0)]+[(math.cos(k*math.pi/3)*0.13,math.sin(k*math.pi/3)*0.13) for k in range(6)] \
                 +[(math.cos(k*math.pi/6+0.26)*0.24,math.sin(k*math.pi/6+0.26)*0.24) for k in range(12)]
        for dx,dz in tube_pts:
            cyl("pod_tube",(2.55*s+dx,1.5,-0.42+dz),0.048,0.06,M['rubber'],rot=(math.pi/2,0,0),verts=10,parent=body)
        cone("pod_tail",(2.55*s,-0.62,-0.42),0.32,0.12,0.42,M['armor'],rot=(-math.pi/2,0,0),verts=20,parent=body)
        box("pod_hanger",(2.55*s,0.5,-0.02),(0.14,0.8,0.3),M['dark'],parent=body)
        # twin ATGM launch rails with missiles aligned
        for i,dx in enumerate((-0.17,0.17)):
            mx=1.6*s+dx
            box("atgm_rail",(mx,0.55,-0.34),(0.09,1.7,0.09),M['dark'],parent=body)
            cyl("atgm",(mx,0.62,-0.52),0.095,1.55,M['armor2'],rot=(math.pi/2,0,0),verts=16,parent=body)
            cone("atgm_nose",(mx,1.55,-0.52),0.095,0.012,0.32,M['dark'],rot=(math.pi/2,0,0),verts=16,parent=body)
            for f in range(4):
                a=f*math.pi/2+math.pi/4
                box("atgm_fin",(mx+math.cos(a)*0.14,-0.02,-0.52+math.sin(a)*0.14),(0.03,0.32,0.22),
                    M['dark'],rot=(a,0,0),parent=body)
        box("pylon",(1.6*s,0.55,-0.12),(0.5,0.85,0.34),M['dark'],bevel=0.03,parent=body)
        # main gear sponson + strut + wheel bottom at ground (body z1.62)
        box("sponson",(1.02*s,1.05,-0.72),(0.5,1.5,0.55),M['armor'],bevel=0.12,parent=body)
        cyl_between("gear_strut",(1.1*s,1.05,-0.9),(1.22*s,1.05,-1.32),0.07,M['steel'],body,verts=12)
        cyl("wheel",(1.24*s,1.05,-1.62+0.32),0.32,0.22,M['rubber'],rot=(0,math.pi/2,0),verts=22,parent=body)
        cyl("wheel_hub",(1.24*s,1.05,-1.62+0.32),0.15,0.24,M['steel'],rot=(0,math.pi/2,0),verts=14,parent=body)
        box("flare_dispenser",(0.95*s,-1.8,-0.3),(0.2,0.7,0.42),M['dark'],bevel=0.03,parent=body)
        for i in range(3):
            box("flare_tube",(1.06*s,-2.0+i*0.2,-0.3),(0.05,0.13,0.3),M['steel'],parent=body)
        box("nav_light",(2.9*s,0.55,0.1),(0.09,0.24,0.09),M['red'] if s<0 else M['leaf2'],parent=body)
        box("team_stripe_side",(1.1*s,-0.55,0.35),(0.05,1.5,0.22),M['team'],parent=body)
    # chin gun turret with twin barrels + ammo chute
    tur=empty("Turret",(0,3.15,-0.92),body)
    sphere("gun_turret",(0,0,0),(0.36,0.45,0.32),M['dark'],tur,seg=20,subdiv=1)
    box("ammo_chute",(0.3,-0.55,0.18),(0.2,0.9,0.24),M['dark'],rot=(math.radians(18),0,0),parent=tur)
    bar=empty("Barrel",(0,0.32,-0.04),tur)
    cyl("gun_shroud",(0,0.4,0),0.14,0.6,M['dark'],rot=(math.pi/2,0,0),verts=16,parent=bar)
    for dx in (-0.075,0.075):
        cyl("gun_barrel",(dx,1.05,0),0.034,1.45,M['steel'],rot=(math.pi/2,0,0),verts=10,parent=bar)
        cyl("muzzle_brake",(dx,1.72,0),0.055,0.24,M['dark'],rot=(math.pi/2,0,0),verts=12,parent=bar)
    # tail boom loft tapering, upswept
    loft("tail_boom",[(-2.6,0.5,0.6,0.3),(-4.0,0.38,0.46,0.42),(-5.4,0.28,0.36,0.54),
                      (-6.6,0.2,0.3,0.66),(-7.15,0.1,0.2,0.74)],M['armor'],body,seg=24)
    fin2("tail_fin",[(0.55,-6.35,1.25,0,0.07),(2.15,-6.85,0.85,0,0.06)],M['armor'],body)
    box("tail_tip",(0,-7.15,2.2),(0.14,0.75,0.16),M['team'],bevel=0.03,parent=body)
    for s in (-1,1):
        wing2("stabilizer",[(0.12,-5.15,0.85,0.62,0.07),(1.35,-5.4,0.62,0.7,0.06)],
              M['armor'],body,side=s)
    # tail wheel on strut from boom underside
    cyl_between("tail_strut",(0,-6.25,0.4),(0,-6.45,-1.35),0.075,M['steel'],body,verts=12)
    box("tail_strut_fairing",(0,-6.32,-0.15),(0.16,0.34,1.15),M['armor'],bevel=0.04,parent=body)
    cyl("tail_wheel",(0,-6.45,-1.62+0.22),0.22,0.15,M['rubber'],rot=(0,math.pi/2,0),verts=18,parent=body)
    cyl("tail_hub",(0,-6.45,-1.62+0.22),0.1,0.17,M['steel'],rot=(0,math.pi/2,0),verts=12,parent=body)
    # tail rotor on fin left side, 4 blades
    tr=empty("TailRotor",(-0.16,-6.95,1.55),body)
    cyl("tr_hub",(0,0,0),0.12,0.18,M['dark'],rot=(0,math.pi/2,0),verts=14,parent=tr)
    for k in range(4):
        a=k*math.pi/2+0.4
        box("tr_blade",(0,math.cos(a)*0.66,math.sin(a)*0.66),(0.045,1.2,0.19),M['dark'],
            rot=(a,0,0),bevel=0.02,parent=tr)
        box("tr_tip",(0,math.cos(a)*1.2,math.sin(a)*1.2),(0.05,0.24,0.2),M['white'],
            rot=(a,0,0),parent=tr)
    # main rotor: mast, swashplate, hub, 5 tapered blades with root cuffs + pitch links
    cyl("mast",(0,0.25,1.62),0.12,0.62,M['steel'],verts=14,parent=body)
    cyl("swashplate",(0,0.25,1.66),0.42,0.09,M['dark'],verts=22,parent=body)
    rot=empty("Rotor",(0,0.25,1.98),body)
    cyl("rotor_hub",(0,0,0),0.36,0.3,M['dark'],verts=18,parent=rot)
    sphere("hub_cap",(0,0,0.17),(0.31,0.31,0.17),M['armor'],rot,seg=16,subdiv=1)
    for k in range(5):
        a=k*math.pi*2/5+0.3
        ca,sa=math.cos(a),math.sin(a)
        box("blade_cuff",(ca*0.72,sa*0.72,0),(0.85,0.3,0.14),M['dark'],rot=(0,0,a),bevel=0.03,parent=rot)
        box("rotor_blade",(ca*3.85,sa*3.85,-0.06),(6.1,0.44,0.055),M['dark'],
            rot=(0,math.radians(1.2),a),bevel=0.02,parent=rot)
        box("blade_tip",(ca*6.72,sa*6.72,-0.13),(0.55,0.46,0.06),M['white'],
            rot=(0,math.radians(1.2),a),parent=rot)
        cyl_between("pitch_link",(ca*0.52,sa*0.52,-0.34),(ca*0.66,sa*0.66,-0.04),0.028,M['steel'],rot,verts=8)
    antenna(0,-2.4,0.75,0.65,body)
    cyl("pitot",(0.62,3.6,0.25),0.022,0.9,M['steel'],rot=(math.pi/2,0,0),verts=8,parent=body)
    box("wire_cutter_top",(0,2.5,1.32),(0.05,0.42,0.55),M['dark'],rot=(math.radians(-32),0,0),parent=body)
    box("wire_cutter_low",(0,3.35,-1.18),(0.05,0.42,0.5),M['dark'],rot=(math.radians(32),0,0),parent=body)
    return root

def bunker():
    clear(); root=empty("bunker",(0,0,0))
    # --- hand-placed: low earth berms (flat, dark soil), NO ellipsoid mound ---
    # front berm: high edge against wall (y=2.2, h=1.0) sloping to toe (y=3.9, h=0.18)
    wedge("berm_front",(0,3.05,0),7.4,1.7,0.18,1.0,M['soil'],root)
    wedge("berm_front_top",(0,2.62,0.82),6.6,0.85,0.30,0.42,M['soil2'],root)
    # side berms: sloped boxes leaning on side walls, toe outboard
    for s in (-1,1):
        box("berm_side",(3.55*s,-0.2,0.58),(1.5,5.4,0.7),M['soil'],rot=(0,s*math.radians(22),0),bevel=0.16,parent=root)
        box("berm_side_top",(3.15*s,-0.2,0.88),(0.9,4.8,0.45),M['soil2'],rot=(0,s*math.radians(16),0),bevel=0.12,parent=root)
    # rear low berm, door kept clear in middle
    for s in (-1,1):
        wedge("berm_rear",(2.15*s,-2.85,0),3.1,1.2,0.75,0.15,M['soil'],root)
    # scattered soil clods on berms (explicit positions)
    for (x,y,z,s) in [(-2.6,3.3,0.42,0.22),(-1.2,3.55,0.30,0.17),(0.4,3.25,0.48,0.20),(1.9,3.6,0.28,0.15),
                      (3.0,3.15,0.52,0.19),(-3.75,1.2,0.55,0.18),(3.8,-1.4,0.5,0.2),(-3.8,-2.0,0.45,0.16)]:
        sphere("soil_clod",(x,y,z),(s,s*0.85,s*0.6),M['soil2'],root,seg=9,subdiv=0)
    # --- concrete body ---
    box("base",(0,0,0.32),(6.4,4.6,0.64),M['concrete_d'],bevel=0.05,parent=root)
    box("walls",(0,-0.2,1.42),(5.6,3.8,1.56),M['concrete'],bevel=0.06,parent=root)
    box("roof",(0,-0.2,2.40),(6.2,4.4,0.42),M['concrete'],bevel=0.06,parent=root)
    box("roof_soil",(0,-0.55,2.66),(5.5,3.1,0.12),M['soil'],bevel=0.05,parent=root)
    box("roof_lip",(0,1.95,2.18),(6.2,0.35,0.48),M['concrete_d'],bevel=0.04,parent=root)
    # weather stains on front wall
    for (x,w) in [(-2.3,0.5),(-0.6,0.35),(1.1,0.6),(2.45,0.4)]:
        box("stain",(x,1.715,1.15),(w,0.025,1.5),M['concrete_d'],parent=root)
    # firing slits front (+Y): frame proud of wall face y=1.70, black slot, MG barrel out
    for x in (-1.7,0,1.7):
        box("slit_frame",(x,1.78,1.62),(1.35,0.24,0.62),M['concrete_d'],bevel=0.04,parent=root)
        box("slit",(x,1.92,1.62),(1.15,0.06,0.34),M['char'],parent=root)
        box("slit_sill",(x,1.86,1.26),(1.45,0.3,0.12),M['concrete_d'],bevel=0.02,parent=root)
        cyl("mg_barrel",(x,2.32,1.60),0.035,0.85,M['dark'],rot=(math.pi/2,0,0),verts=10,parent=root)
    for s in (-1,1):
        box("side_frame",(2.84*s,0.5,1.62),(0.16,1.1,0.55),M['concrete_d'],bevel=0.03,parent=root)
        box("side_slit",(2.94*s,0.5,1.62),(0.06,0.9,0.32),M['char'],parent=root)
    box("door",(0,-2.14,1.22),(1.0,0.12,1.9),M['dark'],bevel=0.03,parent=root)
    for i in range(4):
        box("door_rib",(0,-2.22,0.58+i*0.45),(0.9,0.05,0.09),M['steel'],parent=root)
    cyl("vent",(2.1,-1.2,2.92),0.22,0.6,M['rust'],verts=14,parent=root)
    cone("vent_cap",(2.1,-1.2,3.34),0.34,0.05,0.26,M['rust'],verts=14,parent=root)
    cyl("periscope",(-2.0,0.9,2.92),0.09,0.66,M['dark'],verts=10,parent=root)
    box("periscope_head",(-2.0,1.04,3.28),(0.2,0.34,0.18),M['dark'],bevel=0.03,parent=root)
    # --- sandbag wall in front of slits, top row z~1.02 below slit sill 1.26 ---
    for row in range(4):
        for i in range(15):
            x=-3.22+i*0.46+(0.23 if row%2 else 0)
            if x>3.35: continue
            sphere("sandbag",(x,2.42,0.17+row*0.27),(0.31,0.21,0.16),M['sand'],root,seg=12,subdiv=1)
    for s in (-1,1):  # sandbag cheeks returning to side walls
        for row in range(3):
            for i in range(4):
                sphere("sandbag_cheek",(3.05*s,2.25-i*0.44,0.17+row*0.27),(0.21,0.31,0.16),M['sand'],root,seg=12,subdiv=1)
    for i in range(12):  # roof-edge sandbags sit on roof slab top z=2.61
        sphere("sandbag_roof",(-2.75+i*0.5,1.82,2.76),(0.30,0.20,0.16),M['sand'],root,seg=12,subdiv=1)
    # rubble at berm toe, explicit, resting on ground
    for (x,y,s,a) in [(-3.4,4.15,0.34,0.4),(-2.2,4.35,0.24,1.2),(-0.7,4.2,0.3,2.1),(0.9,4.4,0.22,0.9),
                      (2.4,4.18,0.32,1.7),(3.6,4.3,0.25,2.8),(-4.35,1.8,0.28,0.6),(4.4,-0.6,0.3,1.4)]:
        box("rubble",(x,y,s*0.32),(s,s*0.8,s*0.62),M['concrete_d'],rot=(0,0,a),bevel=0.03,parent=root)
    # exposed rebar at roof front edge, explicit
    for (x,tilt) in [(-2.4,0.9),(-1.1,1.15),(0.3,0.8),(1.6,1.05),(2.7,0.95)]:
        cyl("rebar",(x,2.02,2.42),0.025,0.85,M['rust'],rot=(tilt,0,0.12),verts=6,parent=root)
    antenna(-2.6,-1.6,2.62,2.8,root)
    box("ammo_crate",(2.45,-2.95,0.28),(0.9,0.6,0.55),M['wood'],bevel=0.03,parent=root)
    box("ammo_crate2",(2.45,-2.95,0.81),(0.8,0.55,0.5),M['wood'],rot=(0,0,0.14),bevel=0.03,parent=root)
    return root

def building():
    clear(); root=empty("building_ruin",(0,0,0))
    W,D,FH=12,9,3.1
    box("slab0",(0,0,0.15),(W+0.6,D+0.6,0.3),M['concrete_d'],bevel=0.04,parent=root)
    # window fate table per (floor, bay): G=rare glass, B=boards, H=black hole (most)
    fate={(0,0):'B',(0,3):'G',(1,1):'G',(1,2):'B',(2,0):'B'}
    for f in range(3):
        z0=0.3+f*FH
        if f<2:
            box("slab",(0,0,z0+FH-0.12),(W,D,0.24),M['concrete'],bevel=0.03,parent=root)
        else:  # top slab broken: left part remains, right part collapsed into room
            box("slab_top_l",(-3.1,0,z0+FH-0.12),(5.8,D,0.24),M['concrete'],bevel=0.03,parent=root)
            box("slab_top_fallen",(3.35,0.3,z0+1.05),(4.1,5.2,0.24),M['concrete_d'],
                rot=(math.radians(17),math.radians(-11),0.08),bevel=0.03,parent=root)
            for i in range(6):  # rebar across broken slab edge x=0.2..0.9
                cyl("slab_rebar",(0.55,-3.4+i*1.35,z0+FH-0.16),0.028,1.15,M['rust'],
                    rot=(0,math.radians(96),0),verts=6,parent=root)
        for side in (-1,1):
            y=side*(D/2-0.15)
            for i in range(5):
                x=-W/2+0.4+i*(W-0.8)/4
                if f==2 and side==1 and i>=3: continue   # blown front-right corner
                if f==2 and side==-1 and i==4: continue
                if f==1 and side==1 and i==4:  # cracked pillar, shortened
                    box("pillar_broken",(x,y,z0+0.95),(0.55,0.3,1.9),M['brick'],rot=(0,0,0.05),bevel=0.04,parent=root)
                    continue
                box("pillar",(x,y,z0+FH/2),(0.55,0.3,FH),M['concrete'],bevel=0.03,parent=root)
            for i in range(4):
                x=-W/2+(i+0.5)*W/4
                if f==2 and side==1 and i>=2:
                    box("remnant",(x-0.85,y,z0+0.42),(1.25,0.3,0.85),M['brick'],rot=(0,0,0.07),bevel=0.04,parent=root)
                    continue
                box("sill",(x,y,z0+0.45),(W/4-0.55,0.3,0.9),M['brick'] if f==0 else M['concrete'],bevel=0.03,parent=root)
                box("lintel",(x,y,z0+FH-0.45),(W/4-0.55,0.3,0.9),M['concrete'],bevel=0.03,parent=root)
                kind=fate.get((f,i),'H') if side==1 else ('B' if (f,i)==(1,3) else 'H')
                if kind=='G':
                    box("glass",(x-0.35,y,z0+1.78),(1.05,0.05,1.1),M['glass'],parent=root)
                    box("hole_dark",(x+0.62,y-side*0.1,z0+1.75),(0.85,0.05,1.25),M['char'],parent=root)
                elif kind=='B':
                    box("hole_dark",(x,y-side*0.12,z0+1.75),(W/4-0.75,0.05,1.3),M['char'],parent=root)
                    for b in range(3):
                        box("board",(x,y+side*0.19,z0+1.32+b*0.44),(W/4-0.55,0.05,0.3),M['wood'],
                            rot=(0,0,(-0.05,0.03,-0.02)[b]),parent=root)
                else:
                    box("hole_dark",(x,y-side*0.14,z0+1.75),(W/4-0.72,0.05,1.32),M['char'],parent=root)
                    # jagged glass shards in two corners of the hole
                    box("shard",(x-0.95,y,z0+2.28),(0.34,0.04,0.3),M['glass'],rot=(0,0,0.5),parent=root)
                    box("shard",(x+0.98,y,z0+1.28),(0.28,0.04,0.36),M['glass'],rot=(0,0,-0.4),parent=root)
                box("frame_v",(x,y,z0+1.75),(0.07,0.34,1.3),M['dark'],parent=root)
                # scorch streak above + rain stain below selected windows
                if (f*4+i)%3==0:
                    box("scorch",(x,y+side*0.16,z0+2.58),(1.35,0.025,0.42),M['concrete_d'],parent=root)
                if (f+i)%2==0:
                    box("stain",(x+0.55,y+side*0.16,z0+0.70),(0.30,0.025,0.85),M['concrete_d'],parent=root)
        for side in (-1,1):
            x=side*(W/2-0.15)
            for i in range(3):
                y=-D/2+(i+0.5)*D/3
                if f==2 and side==1 and i>=1: continue  # right wall upper gone
                box("side_sill",(x,y,z0+0.45),(0.3,D/3-0.5,0.9),M['concrete'],bevel=0.03,parent=root)
                box("side_lintel",(x,y,z0+FH-0.45),(0.3,D/3-0.5,0.9),M['concrete'],bevel=0.03,parent=root)
                box("side_hole",(x-side*0.14,y,z0+1.75),(0.05,D/3-0.75,1.32),M['char'],parent=root)
            for i in range(4):
                y=-D/2+0.4+i*(D-0.8)/3
                if f==2 and side==1 and i>=1: continue
                box("side_pillar",(x,y,z0+FH/2),(0.3,0.55,FH),M['concrete'],bevel=0.03,parent=root)
            if f==2 and side==1:  # jagged remnant of right wall
                box("side_remnant",(x,-3.4,z0+0.55),(0.3,2.0,1.1),M['brick'],rot=(0.06,0,0),bevel=0.04,parent=root)
        box("partition",(-1.5,0,z0+FH/2),(0.18,D-1.2,FH-0.3),M['concrete_d'],bevel=0.02,parent=root)
        if f<2:
            for s_i in range(6):
                box("stair",(3.6,-2.6+s_i*0.42,z0+0.25+s_i*0.24),(1.6,0.42,0.14),M['concrete_d'],parent=root)
        for i in range(3):  # balconies front; top-right missing, mid one tilted/broken rail
            if f==2 and i>=1: continue
            x=-3.8+i*3.8
            tilt=math.radians(6) if (f,i)==(1,1) else 0
            box("balcony",(x,D/2+0.55,z0+0.92),(2.4,1.1,0.14),M['concrete'],rot=(tilt,0,0),bevel=0.03,parent=root)
            nb=4 if (f,i)==(1,1) else 7
            for b in range(nb):
                box("rail_bar",(x-1.1+b*0.37,D/2+1.05,z0+1.35),(0.045,0.045,0.75),M['rust'],parent=root)
            if (f,i)!=(1,1):
                box("rail_top",(x,D/2+1.05,z0+1.74),(2.4,0.06,0.06),M['rust'],parent=root)
            if (f,i) in ((0,0),(1,2)):
                box("ac_unit",(x+0.75,D/2+0.32,z0+1.28),(0.75,0.34,0.55),M['white'],bevel=0.03,parent=root)
    # roof: left slab only, big hole over right half with rebar + fallen slab visible
    box("roof_slab",(-3.2,-0.4,0.3+3*FH+0.08),(5.6,D-1.0,0.24),M['concrete_d'],rot=(0,math.radians(1.6),0),bevel=0.04,parent=root)
    box("roof_edge_broken",(-0.25,1.8,0.3+3*FH-0.28),(1.5,3.4,0.22),M['concrete_d'],
        rot=(math.radians(-13),math.radians(7),0.05),bevel=0.03,parent=root)
    for i in range(7):
        cyl("roof_rebar",(-0.1,-3.6+i*1.2,0.3+3*FH+0.02),0.028,1.5,M['rust'],
            rot=(0,math.radians(88+i*3),0),verts=6,parent=root)
    cyl("water_tank",(-4.2,-2.6,0.3+3*FH+0.92),0.85,1.45,M['rust'],rot=(0.05,0.04,0),verts=18,parent=root)
    cone("tank_lid",(-4.28,-2.66,0.3+3*FH+1.72),0.88,0.25,0.32,M['rust'],rot=(0.09,0.05,0),verts=18,parent=root)
    antenna(-5.2,3.4,0.3+3*FH,3.0,root)
    # rubble pile against collapsed front-right corner + wall-base scatter (explicit table)
    rubble=[(5.6,4.9,0.85,0.9),(6.5,4.2,0.7,0.4),(4.8,5.6,0.62,1.7),(6.9,5.3,0.55,2.4),(5.9,3.6,0.5,1.1),
            (7.4,3.4,0.45,0.2),(4.4,4.7,0.48,2.9),(6.2,6.1,0.42,1.4),(7.8,4.6,0.4,0.8),(5.2,6.4,0.36,2.0),
            (6.6,2.6,0.38,1.9),(8.2,5.6,0.34,0.5),(4.0,5.9,0.34,1.2),(7.1,6.6,0.3,2.7)]
    for (x,y,s,a) in rubble:
        box("rubble",(x,y,s*0.40),(s,s*0.75,s*0.6),M['concrete_d'] if a>1.2 else M['brick'],
            rot=(0.12,0.08,a),bevel=0.03,parent=root)
    box("rubble_slab",(6.3,5.0,0.72),(2.3,1.5,0.2),M['concrete'],rot=(0.18,-0.1,0.6),bevel=0.03,parent=root)
    for (x,y,s,a) in [(-4.5,5.3,0.5,0.7),(-1.8,5.5,0.42,1.9),(1.2,5.35,0.55,2.6),(3.1,5.6,0.4,0.3),
                      (-6.7,2.2,0.48,1.3),(-6.8,-1.6,0.4,2.2),(2.2,-5.4,0.5,0.9),(-3.4,-5.5,0.44,1.6)]:
        box("debris",(x,y,s*0.36),(s,s*0.7,s*0.55),M['brick'] if a>1.5 else M['concrete_d'],
            rot=(0,0,a),bevel=0.02,parent=root)
    box("sign",(-2.5,D/2+0.20,2.72),(4.6,0.09,0.85),M['rust'],rot=(0,0,math.radians(-5)),bevel=0.03,parent=root)
    box("doorway",(0,D/2-0.12,1.32),(1.5,0.3,2.35),M['char'],parent=root)
    box("awning",(0.15,D/2+0.72,2.62),(2.6,1.45,0.07),M['dark'],rot=(math.radians(24),0,math.radians(3)),parent=root)
    return root

def pine():
    clear(); root=empty("tree_pine",(0,0,0))
    # trunk: tapered, slight lean, root flare cone (no cross roots)
    cone("trunk_flare",(0,0,0.32),0.46,0.30,0.64,M['bark_d'],verts=14,parent=root)
    branch_between((0,0,0.3),(0.10,0.05,3.4),0.27,M['bark'],root,"trunk_low")
    branch_between((0.10,0.05,3.2),(0.22,0.10,6.6),0.17,M['bark'],root,"trunk_mid")
    branch_between((0.22,0.10,6.4),(0.34,0.14,9.3),0.09,M['bark'],root,"trunk_top")
    # dead lower branch stubs
    for (a,z) in [(0.6,1.9),(2.4,2.3),(4.1,1.6),(5.3,2.7)]:
        branch_between((0.05,0.02,z),(math.cos(a)*0.85,math.sin(a)*0.85,z-0.28),0.045,M['bark_d'],root,"stub")
    # branch layers: explicit table (z, radius, center offset, droop) irregular, not a cone stack
    layers=[(2.85,2.45,0.00,0.00,1.00),(3.55,2.30,0.14,-0.10,0.95),(4.25,2.12,-0.10,0.12,0.92),
            (4.95,1.92,0.10,0.06,0.88),(5.65,1.70,-0.06,-0.10,0.84),(6.35,1.48,0.12,0.08,0.80),
            (7.0,1.26,-0.04,0.02,0.76),(7.65,1.04,0.08,-0.06,0.72),(8.25,0.82,0.02,0.05,0.68),
            (8.8,0.60,0.06,0.00,0.64)]
    for li,(z,r,ox,oy,droop) in enumerate(layers):
        cx,cy=0.10+ox,0.05+oy
        # dark core, narrower than branch tips so silhouette is branches, not solid cone
        core=cone("canopy_core",(cx,cy,z+0.28),r*0.78,r*0.34,1.25,
                  M['leaf'] if li%2==0 else M['leaf2'],verts=22,parent=root)
        for v in core.data.vertices:  # deterministic irregularity
            v.co.x+=0.09*math.sin(v.co.y*3.1+li*1.7); v.co.y+=0.09*math.cos(v.co.x*2.7+li)
        nb=11 if li<6 else 9
        for k in range(nb):
            a=k*2*math.pi/nb+li*0.55+0.18*math.sin(k*2.3+li)
            rr=r*(0.88+0.16*math.sin(k*1.9+li*2.1))   # uneven branch lengths
            tip=(cx+math.cos(a)*rr,cy+math.sin(a)*rr,z-0.42*droop)
            mid=(cx+math.cos(a)*rr*0.55,cy+math.sin(a)*rr*0.55,z+0.10)
            branch_between((cx,cy,z+0.22),mid,0.05,M['bark_d'],root,"branch_wood")
            # drooping needle cluster: elongated cone from mid to beyond tip, pointing down-out
            end=(cx+math.cos(a)*rr*1.06,cy+math.sin(a)*rr*1.06,z-0.62*droop)
            cl=branch_between(mid,end,0.21*(1-li*0.04),M['leaf'] if (k+li)%3 else M['leaf2'],root,"needle_cluster")
            cl.scale=(1.45,0.62,1.0)
    cone("top",(0.36,0.15,9.55),0.34,0.02,1.35,M['leaf2'],verts=14,parent=root)
    for (a,z) in [(0.4,3.6),(1.8,4.6),(3.2,5.4),(4.6,4.1),(5.7,6.2),(2.7,7.0)]:
        r=2.2*(1-(z-2.8)/9.5)
        sphere("pinecone",(0.12+math.cos(a)*r,0.05+math.sin(a)*r,z),(0.085,0.085,0.15),M['wood'],root,seg=8,subdiv=0)
    return root

def broad():
    clear(); root=empty("tree_broad",(0,0,0))
    # trunk with flare + forked main limbs to explicit canopy anchor points
    cone("trunk_flare",(0,0,0.35),0.58,0.40,0.7,M['bark_d'],verts=16,parent=root)
    branch_between((0,0,0.4),(0.08,0.04,2.6),0.40,M['bark'],root,"trunk")
    limbs=[((0.08,0.04,2.5),(1.55,0.55,4.6)),((0.08,0.04,2.6),(-1.45,0.75,4.8)),
           ((0.05,0.0,2.7),(0.35,-1.65,4.7)),((0.05,0.02,2.8),(-0.75,-1.15,5.3)),
           ((0.08,0.04,2.9),(0.95,1.35,5.4)),((0.08,0.04,3.0),(0.05,0.1,5.9))]
    for p1,p2 in limbs:
        branch_between(p1,p2,0.20,M['bark'],root,"limb")
        # secondary fork from limb tip
        tip=Vector(p2); out=(tip-Vector((0,0,2.6))); out.z=0
        if out.length>0.1:
            out.normalize()
            branch_between(p2,tuple(tip+out*0.9+Vector((0,0,0.75))),0.10,M['bark'],root,"fork")
            side=Vector((-out.y,out.x,0))
            branch_between(p2,tuple(tip+side*0.8+Vector((0,0,0.9))),0.09,M['bark'],root,"fork")
    # canopy: explicit cluster table (x,y,z, rx,ry,rz, mat) deep olive, overlapping, no surface balls
    clusters=[
        (0.0,0.1,6.55,1.85,1.70,1.35,'leaf'),(1.65,0.65,5.85,1.45,1.30,1.10,'leaf2'),
        (-1.60,0.85,6.05,1.50,1.35,1.12,'leaf'),(0.45,-1.75,5.95,1.42,1.28,1.05,'leaf2'),
        (-0.85,-1.25,6.45,1.38,1.25,1.08,'leaf3'),(1.05,1.50,6.45,1.40,1.26,1.06,'leaf'),
        (-0.25,0.95,7.15,1.35,1.22,1.02,'leaf2'),(0.85,-0.55,7.05,1.30,1.18,1.0,'leaf3'),
        (-1.15,-0.35,7.0,1.28,1.15,0.98,'leaf'),(2.35,-0.35,5.45,1.12,1.0,0.9,'leaf3'),
        (-2.4,0.1,5.55,1.15,1.02,0.92,'leaf2'),(0.1,2.35,5.9,1.18,1.05,0.9,'leaf'),
        (-0.15,-2.5,5.6,1.12,1.0,0.88,'leaf'),(1.55,-1.45,6.6,1.15,1.04,0.92,'leaf2'),
        (-1.7,1.7,6.7,1.12,1.0,0.9,'leaf3'),(0.25,0.15,7.85,1.25,1.12,0.95,'leaf2'),
        (2.0,1.25,5.3,0.95,0.86,0.78,'leaf'),(-2.05,-1.15,5.9,0.98,0.88,0.8,'leaf3')]
    for idx,(x,y,z,rx,ry,rz,mk) in enumerate(clusters):
        o=sphere("canopy",(x,y,z),(rx,ry,rz),M[mk],root,seg=18,subdiv=1)
        for v in o.data.vertices:  # deterministic lumpiness, breaks perfect ellipsoid
            v.co.x+=0.17*math.sin(v.co.y*2.4+idx*1.9)+0.09*math.sin(v.co.z*3.7+idx)
            v.co.y+=0.17*math.cos(v.co.x*2.1+idx*1.3)
            v.co.z+=0.13*math.sin(v.co.x*2.9+v.co.y*1.7+idx*2.2)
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
