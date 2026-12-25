"""Air + support + infantry GLB assets. Same conventions as build_models.py:
Blender Z-up, forward +Y (exports glTF Y-up, forward -Z), origin ground center,
Turret/Barrel/Rotor node names, team_stripe material for team tint."""
import bpy, math, os, random, sys
from mathutils import Vector
random.seed(7)
OUT = os.path.expanduser("~/workspace/war-game/public/models")
os.makedirs(OUT, exist_ok=True)

def clear():
    bpy.ops.object.select_all(action='SELECT'); bpy.ops.object.delete()

# ---------- materials (same palette as build_models.py + extras) ----------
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
CAMO3=camo_image("camo_grey",[(0.34,0.37,0.40),(0.26,0.29,0.33),(0.42,0.45,0.47),(0.20,0.23,0.27)])
M={}
def mats():
    M['armor']=mat("armor_camo",(0.16,0.2,0.11),0.52,0.35,CAMO)
    M['armor2']=mat("armor_desert",(0.45,0.38,0.24),0.55,0.3,CAMO2)
    M['airframe']=mat("airframe_grey",(0.34,0.37,0.40),0.42,0.55,CAMO3)
    M['airframe_d']=mat("airframe_dark",(0.20,0.22,0.25),0.48,0.55)
    M['dark']=mat("dark_metal",(0.07,0.07,0.07),0.45,0.8)
    M['steel']=mat("steel",(0.32,0.34,0.36),0.38,0.9)
    M['track']=mat("track",(0.10,0.09,0.08),0.62,0.7)
    M['rubber']=mat("rubber",(0.03,0.03,0.03),0.92,0.0)
    M['glass']=mat("glass",(0.03,0.07,0.09),0.12,0.4)
    M['window_dark']=mat("window_dark",(0.025,0.035,0.04),0.3,0.2)
    M['dish']=mat("dish_olive",(0.30,0.34,0.28),0.55,0.35)
    M['cross_red']=mat("cross_red",(0.55,0.03,0.03),0.55,0.05)
    M['concrete']=mat("concrete",(0.42,0.41,0.38),0.9,0.0)
    M['concrete_d']=mat("concrete_dark",(0.26,0.25,0.23),0.95,0.0)
    M['brick']=mat("brick",(0.38,0.18,0.12),0.9,0.0)
    M['wood']=mat("wood",(0.30,0.20,0.11),0.85,0.0)
    M['sand']=mat("sandbag",(0.40,0.34,0.22),0.95,0.0)
    M['rust']=mat("rust",(0.30,0.16,0.08),0.8,0.4)
    M['red']=mat("red_light",(0.6,0.02,0.02),0.3,0.1)
    M['white']=mat("paint_white",(0.75,0.75,0.72),0.6,0.1)
    M['team']=mat("team_stripe",(0.55,0.55,0.55),0.45,0.2)
    M['canvas']=mat("canvas",(0.24,0.27,0.17),0.95,0.0,CAMO)
    M['uniform']=mat("uniform_camo",(0.18,0.21,0.12),0.92,0.0,CAMO)
    M['skin']=mat("skin",(0.62,0.44,0.32),0.75,0.0)
    M['boot']=mat("boot_leather",(0.12,0.09,0.06),0.85,0.0)
    M['webbing']=mat("webbing",(0.20,0.22,0.14),0.95,0.0)

# ---------- primitives ----------
def finish(o,m,parent=None,bevel=0.0,subdiv=0):
    if m: o.data.materials.append(m)
    if bevel>0:
        mod=o.modifiers.new("bev",'BEVEL'); mod.width=bevel; mod.segments=1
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
    return finish(o,m,parent,0,min(subdiv,1))

def wedge(name,loc,w,l,h_front,h_back,m,parent=None,rot_z=0):
    x,y=w/2,l/2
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

def antenna(x,y,z,h,parent):
    cyl("antenna",(x,y,z+h/2),0.012,h,M['dark'],verts=6,parent=parent)
    cyl("antenna_base",(x,y,z+0.09),0.05,0.18,M['dark'],verts=10,parent=parent)

def lathe(name,profile,m,parent=None,seg=28,zscale=1.0):
    """profile: [(y, radius, z_center)] rings along +Y, elliptical z."""
    verts=[]; faces=[]
    for (y,r,zc) in profile:
        for i in range(seg):
            a=i/seg*2*math.pi
            verts.append((math.cos(a)*r, y, zc+math.sin(a)*r*zscale))
    for j in range(len(profile)-1):
        for i in range(seg):
            a=j*seg+i; b=j*seg+(i+1)%seg; c=(j+1)*seg+(i+1)%seg; d=(j+1)*seg+i
            faces.append((a,b,c,d))
    me=bpy.data.meshes.new(name); me.from_pydata(verts,[],faces); me.update()
    o=bpy.data.objects.new(name,me); bpy.context.collection.objects.link(o)
    bpy.context.view_layer.objects.active=o; o.select_set(True)
    bpy.ops.object.shade_smooth(); o.select_set(False)
    return finish(o,m,parent,0,1)

def wing(name,loc,span_half,root_chord,tip_chord,thick,sweep,m,parent=None,side=1,dihedral=0.0):
    """Tapered swept wing extending +X*side, leading edge sweeps back (-Y)."""
    x0,x1=0.0,span_half*side
    yl0,yt0=root_chord/2,-root_chord/2
    yl1=root_chord/2-sweep; yt1=yl1-tip_chord
    z1=math.tan(dihedral)*span_half
    t=thick/2
    verts=[(x0,yl0,t),(x0,yt0,t),(x1,yt1,z1+t*0.6),(x1,yl1,z1+t*0.6),
           (x0,yl0,-t),(x0,yt0,-t),(x1,yt1,z1-t*0.6),(x1,yl1,z1-t*0.6)]
    faces=[(0,1,2,3),(7,6,5,4),(0,3,7,4),(1,5,6,2),(3,2,6,7),(0,4,5,1)]
    if side<0: faces=[tuple(reversed(f)) for f in faces]
    me=bpy.data.meshes.new(name); me.from_pydata(verts,[],faces); me.update()
    o=bpy.data.objects.new(name,me); bpy.context.collection.objects.link(o)
    o.location=loc
    return finish(o,m,parent,0.015)

def fin(name,loc,chord,height,thick,sweep,m,parent=None,cant=0.0):
    """Vertical fin: chord along Y, height +Z, sweep back at top."""
    yl,yt=chord/2,-chord/2; t=thick/2; dx=math.tan(cant)*height
    verts=[(-t,yl,0),(-t,yt,0),(-t+dx,yt+sweep*0.3,height),(-t+dx,yl-sweep,height),
           (t,yl,0),(t,yt,0),(t+dx,yt+sweep*0.3,height),(t+dx,yl-sweep,height)]
    faces=[(0,1,2,3),(7,6,5,4),(0,3,7,4),(1,5,6,2),(3,2,6,7),(0,4,5,1)]
    me=bpy.data.meshes.new(name); me.from_pydata(verts,[],faces); me.update()
    o=bpy.data.objects.new(name,me); bpy.context.collection.objects.link(o)
    o.location=loc
    return finish(o,m,parent,0.015)

def panel_radial(name,ang_deg,r0,r1,y,chord,thick,m,parent=None):
    """Flat panel in XZ radial plane: spans r0..r1 from body axis, chord along Y.
    Vertices computed directly (no object rotation) so it can never detach."""
    a=math.radians(ang_deg); d=(math.cos(a),0,math.sin(a)); tg=(-math.sin(a),0,math.cos(a))
    verts=[]
    for r in (r0,r1):
        for yy in (y+chord/2,y-chord/2):
            for s in (-1,1):
                verts.append((d[0]*r+tg[0]*thick/2*s, yy, d[2]*r+tg[2]*thick/2*s))
    faces=[(0,1,3,2),(6,7,5,4),(0,2,6,4),(1,5,7,3),(2,3,7,6),(4,5,1,0)]
    me=bpy.data.meshes.new(name); me.from_pydata(verts,[],faces); me.update()
    o=bpy.data.objects.new(name,me); bpy.context.collection.objects.link(o)
    return finish(o,m,parent,0.008)

def cyl_between(name,p1,p2,r,m,parent=None,verts=10):
    a,b=Vector(p1),Vector(p2); mid=(a+b)/2; d=b-a
    o=cyl(name,tuple(mid),r,d.length,m,verts=verts,parent=parent)
    o.rotation_mode='QUATERNION'
    o.rotation_quaternion=Vector((0,0,1)).rotation_difference(d.normalized())
    return o

def dish_mesh(name,center,radius,depth,tilt_deg,m,parent=None,seg=36):
    """True paraboloid dish (shallow bowl), axis tilted tilt_deg from vertical toward +Y.
    Returns focal point (feed position). Double shell so back is solid too."""
    tilt=math.radians(tilt_deg)
    axis=Vector((0,math.sin(tilt),math.cos(tilt)))
    u=Vector((1,0,0)); v=axis.cross(u).normalized(); u=v.cross(axis).normalized()
    C=Vector(center); rings=7; verts=[]; faces=[]
    # front (concave) shell: vertex 0 = dish vertex, then rings
    verts.append(tuple(C))
    for j in range(1,rings+1):
        r=radius*j/rings; off=depth*(j/rings)**2
        for i in range(seg):
            a=i/seg*2*math.pi
            pt=C+axis*off+(u*math.cos(a)+v*math.sin(a))*r
            verts.append(tuple(pt))
    for i in range(seg):
        faces.append((0,1+(i+1)%seg,1+i))
    for j in range(rings-1):
        b0=1+j*seg; b1=1+(j+1)*seg
        for i in range(seg):
            faces.append((b0+i,b0+(i+1)%seg,b1+(i+1)%seg,b1+i))
    # back shell offset behind, reversed
    base=len(verts); back=axis*(-0.07)
    verts.append(tuple(C+back))
    for j in range(1,rings+1):
        r=radius*j/rings; off=depth*(j/rings)**2
        for i in range(seg):
            a=i/seg*2*math.pi
            pt=C+back+axis*off+(u*math.cos(a)+v*math.sin(a))*r
            verts.append(tuple(pt))
    for i in range(seg):
        faces.append((base,base+1+i,base+1+(i+1)%seg))
    for j in range(rings-1):
        b0=base+1+j*seg; b1=base+1+(j+1)*seg
        for i in range(seg):
            faces.append((b0+i,b1+i,b1+(i+1)%seg,b0+(i+1)%seg))
    # rim band
    f0=1+(rings-1)*seg; b0=base+1+(rings-1)*seg
    for i in range(seg):
        faces.append((f0+i,f0+(i+1)%seg,b0+(i+1)%seg,b0+i))
    me=bpy.data.meshes.new(name); me.from_pydata(verts,[],faces); me.update()
    o=bpy.data.objects.new(name,me); bpy.context.collection.objects.link(o)
    bpy.context.view_layer.objects.active=o; o.select_set(True)
    bpy.ops.object.shade_smooth(); o.select_set(False)
    finish(o,m,parent)
    focal=radius*radius/(4*depth)
    return tuple(C+axis*focal), axis, u, v

def arch_prism(name,y0,y1,half_w,z_base,z_peak,m,parent=None,seg=14):
    """Canvas tilt: smooth arched profile extruded along Y, capped ends."""
    prof=[]
    for i in range(seg+1):
        a=math.pi*i/seg
        prof.append((-half_w*math.cos(a), z_base+(z_peak-z_base)*math.sin(a)**0.8))
    verts=[(x,y0,z) for x,z in prof]+[(x,y1,z) for x,z in prof]
    n=len(prof); faces=[]
    for i in range(n-1):
        faces.append((i,i+1,n+i+1,n+i))
    faces.append(tuple(range(n-1,-1,-1)))
    faces.append(tuple(range(n,2*n)))
    me=bpy.data.meshes.new(name); me.from_pydata(verts,[],faces); me.update()
    o=bpy.data.objects.new(name,me); bpy.context.collection.objects.link(o)
    bpy.context.view_layer.objects.active=o; o.select_set(True)
    bpy.ops.object.shade_smooth(); o.select_set(False)
    return finish(o,m,parent)

def missile(x,y,z,length,r,parent,m_body=None):
    m_body=m_body or M['white']
    cyl("missile",(x,y,z),r,length,m_body,rot=(math.pi/2,0,0),verts=18,parent=parent)
    cone("missile_nose",(x,y+length/2+0.22,z),r,0.01,0.45,M['dark'],rot=(math.pi/2,0,0),verts=18,parent=parent)
    cyl("missile_band",(x,y+length*0.28,z),r*1.04,0.12,M['team'],rot=(math.pi/2,0,0),verts=18,parent=parent)
    for f in range(4):
        a=f*math.pi/2+math.pi/4
        box("missile_fin",(x+math.cos(a)*(r+0.09),y-length/2+0.22,z+math.sin(a)*(r+0.09)),
            (0.03,0.42,0.30),M['dark'],rot=(a,0,0),bevel=0.01,parent=parent)
        box("missile_canard",(x+math.cos(a)*(r+0.06),y+length*0.30,z+math.sin(a)*(r+0.06)),
            (0.025,0.26,0.20),M['dark'],rot=(a,0,0),bevel=0.01,parent=parent)

def wheel(x,y,z,r,w,parent,hub_m=None):
    cyl("tire",(x,y,z),r,w,M['rubber'],rot=(0,math.pi/2,0),verts=28,parent=parent)
    cyl("rim",(x,y,z),r*0.58,w*1.06,hub_m or M['armor'],rot=(0,math.pi/2,0),verts=20,parent=parent)
    cyl("hub",(x,y,z),r*0.22,w*1.18,M['dark'],rot=(0,math.pi/2,0),verts=14,parent=parent)
    for k in range(8):
        a=k*math.pi/4
        cyl("lug",(x+(w*0.56 if x>=0 else -w*0.56),y+math.cos(a)*r*0.4,z+math.sin(a)*r*0.4),
            r*0.07,0.05,M['steel'],rot=(0,math.pi/2,0),verts=8,parent=parent)
    for k in range(16):  # tread blocks
        a=k*math.pi/8
        box("tread",(x,y+math.cos(a)*r*0.99,z+math.sin(a)*r*0.99),(w*0.92,r*0.22,r*0.16),
            M['rubber'],rot=(-a,0,0),bevel=0.01,parent=parent)

def truck_cab(root,y,z_floor=0.85,w=2.3,armored=False):
    m=M['armor'] if armored else M['armor']
    box("chassis",(0,y-1.2,z_floor-0.28),(1.7,7.6,0.32),M['dark'],bevel=0.03,parent=root)
    wedge("cab",(0,y,z_floor),w,1.9,1.55,1.75,m,root)
    box("cab_roof",(0,y-0.15,z_floor+1.78),(w-0.1,1.7,0.12),m,bevel=0.04,parent=root)
    box("windshield",(0,y+0.88,z_floor+1.28),(w-0.45,0.07,0.72),M['glass'],rot=(math.radians(-14),0,0),parent=root)
    box("windshield_bar",(0,y+0.93,z_floor+1.28),(0.07,0.07,0.74),M['dark'],rot=(math.radians(-14),0,0),parent=root)
    for s in (-1,1):
        box("side_window",(s*(w/2+0.01),y+0.35,z_floor+1.3),(0.05,0.85,0.6),M['glass'],parent=root)
        box("door",(s*(w/2+0.015),y+0.1,z_floor+0.72),(0.04,1.05,1.15),m,bevel=0.02,parent=root)
        box("door_handle",(s*(w/2+0.06),y-0.25,z_floor+0.95),(0.05,0.22,0.05),M['dark'],parent=root)
        cyl("mirror_arm",(s*(w/2+0.22),y+0.85,z_floor+1.45),0.025,0.45,M['dark'],rot=(0,math.pi/2,0),verts=8,parent=root)
        box("mirror",(s*(w/2+0.45),y+0.85,z_floor+1.38),(0.05,0.24,0.42),M['dark'],bevel=0.02,parent=root)
        box("step",(s*(w/2+0.12),y+0.15,z_floor-0.32),(0.42,0.8,0.08),M['steel'],parent=root)
        cyl("headlight",(s*(w/2-0.32),y+1.02,z_floor+0.42),0.13,0.1,M['glass'],rot=(math.pi/2,0,0),verts=14,parent=root)
        box("indicator",(s*(w/2-0.32),y+1.03,z_floor+0.68),(0.2,0.06,0.12),M['red'],parent=root)
        box("mudflap",(s*(w/2-0.25),y-1.15,0.42),(0.55,0.06,0.7),M['rubber'],parent=root)
    box("grille",(0,y+1.0,z_floor+0.45),(1.35,0.08,0.62),M['dark'],bevel=0.02,parent=root)
    for i in range(6):
        box("grille_slat",(-0.55+i*0.22,y+1.05,z_floor+0.45),(0.1,0.04,0.55),M['steel'],parent=root)
    box("bumper",(0,y+1.12,z_floor-0.05),(w+0.15,0.22,0.34),M['dark'],bevel=0.04,parent=root)
    box("team_stripe_cab",(0,y+0.55,z_floor+1.86),(w-0.3,0.5,0.05),M['team'],parent=root)
    cyl("exhaust_stack",(w/2-0.18,y-1.05,z_floor+1.15),0.07,2.1,M['dark'],verts=12,parent=root)
    cyl("fuel_tank",(-(w/2-0.1),y-1.5,0.62),0.34,1.5,M['steel'],rot=(math.pi/2,0,0),verts=18,parent=root)
    box("battery_box",(w/2-0.15,y-1.6,0.6),(0.55,0.9,0.55),M['dark'],bevel=0.03,parent=root)

def sandbags(root,x0,x1,y,z0,rows=3):
    n=max(2,int((x1-x0)/0.46))
    for row in range(rows):
        for i in range(n):
            x=x0+i*(x1-x0)/max(1,n-1)+(0.18 if row%2 else 0)
            sphere("sandbag",(x,y,z0+row*0.30),(0.30,0.20,0.17),M['sand'],root,seg=12,subdiv=0,jitter=0.02)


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

# ---------- aircraft ----------
def fighter():
    clear(); root=empty("fighter",(0,0,0))
    body=empty("Body",(0,0,1.62),root)
    # Su-35-class loft: wide flat lifting body aft, slender nose. (y,rx,rz,zc)
    loft("fuselage",[
        (-7.55,0.78,0.52,0.02),(-7.0,1.02,0.60,0.04),(-5.6,1.18,0.66,0.06),
        (-3.6,1.24,0.70,0.08),(-1.2,1.18,0.72,0.10),(0.8,1.02,0.70,0.14),
        (2.6,0.80,0.64,0.20),(4.2,0.60,0.56,0.26),(5.6,0.44,0.46,0.28),
        (6.7,0.30,0.36,0.26),(7.6,0.16,0.22,0.20),(8.25,0.015,0.03,0.15)],
        M['airframe'],body,seg=40)
    # bubble canopy teardrop blended into spine (embedded 40%)
    loft("canopy",[(2.55,0.06,0.05,0.72),(3.1,0.40,0.34,0.74),(3.95,0.50,0.46,0.76),
                   (4.85,0.46,0.42,0.74),(5.6,0.30,0.28,0.68),(6.15,0.05,0.05,0.60)],
         M['glass'],body,seg=28,bottom_flat=0.35)
    box("canopy_bow",(0,5.05,1.06),(0.07,0.1,0.42),M['airframe_d'],rot=(math.radians(24),0,0),parent=body)
    box("hud",(0,5.35,0.92),(0.3,0.05,0.26),M['glass'],rot=(math.radians(-18),0,0),parent=body)
    sphere("irst",(0,6.28,0.66),(0.17,0.22,0.17),M['dark'],body,seg=18,subdiv=1)
    sphere("irst_lens",(0,6.46,0.66),(0.09,0.06,0.09),M['glass'],body,seg=14,subdiv=1)
    cyl("pitot",(0,8.62,0.15),0.018,0.8,M['steel'],rot=(math.pi/2,0,0),verts=8,parent=body)
    cyl("aoa_vane",(0.34,6.9,0.3),0.014,0.34,M['steel'],rot=(0,math.pi/2,0),verts=8,parent=body)
    # spine fairing + drag chute housing between nozzles
    box("spine",(0,-0.4,0.80),(0.52,6.4,0.26),M['airframe'],bevel=0.11,parent=body)
    cone("chute_housing",(0,-7.35,0.42),0.05,0.24,1.15,M['airframe_d'],rot=(-math.pi/2,0,0),verts=16,parent=body)
    # gun port left root + vents
    box("gun_port",(-0.78,3.15,0.42),(0.34,0.85,0.26),M['dark'],bevel=0.05,parent=body)
    cyl("gun_muzzle",(-0.82,3.62,0.42),0.045,0.22,M['steel'],rot=(math.pi/2,0,0),verts=10,parent=body)
    for s in (-1,1):
        # LERX strake blending nose into wing root
        wing2("lerx",[(0.42,4.35,2.5,0.30,0.05),(0.95,2.7,3.1,0.24,0.045),(1.55,1.15,3.4,0.14,0.04)],
              M['airframe'],body,side=s)
        intake(1.08*s,0.55,-0.34,0.66,0.92,3.3,body,side=s)
        # main wing airfoil loft, swept, slight dihedral; flap/aileron as separate lofts aft
        wing2("wing",[(0.85,1.15,4.35,-0.10,0.055),(2.4,-0.05,3.55,-0.02,0.05),
                      (4.0,-1.25,2.6,0.07,0.045),(5.35,-2.35,1.55,0.15,0.04)],
              M['airframe'],body,side=s)
        wing2("flaperon",[(1.0,-2.95,1.05,-0.10,0.035),(2.9,-3.15,0.9,-0.01,0.032),(4.9,-3.55,0.7,0.12,0.03)],
              M['airframe_d'],body,side=s)
        # wingtip rail + missile exactly on rail axis
        box("wingtip_rail",(5.42*s,-2.95,0.10),(0.13,2.0,0.13),M['dark'],bevel=0.03,parent=body)
        missile(5.42*s,-2.85,-0.16,2.9,0.105,body)
        # underwing pylons aligned to wing underside (z from wing station interp)
        for px,py,pz,ml,mr in ((2.25,-1.15,-0.52,3.6,0.14),(3.85,-1.95,-0.38,3.1,0.12)):
            box("pylon",(px*s,py,pz+0.22),(0.15,1.65,0.46),M['airframe_d'],bevel=0.03,parent=body)
            missile(px*s,py+0.05,pz-0.18,ml,mr,body)
        # canard foreplanes (Su-35)
        wing2("canard",[(0.62,3.05,1.25,0.34,0.04),(1.55,2.55,0.95,0.38,0.035)],
              M['airframe'],body,side=s)
        # twin canted fins + rudders, stabilators
        fin2("vtail",[(0.45,-4.55,3.0,0.92*s,0.055),(1.7,-5.25,2.35,1.22*s,0.05),(2.85,-5.95,1.55,1.52*s,0.045)],
             M['airframe'],body)
        fin2("rudder",[(0.55,-7.15,0.95,0.98*s,0.04),(2.7,-7.25,0.8,1.5*s,0.035)],
             M['airframe_d'],body)
        box("vtail_tip",(1.55*s,-6.55,2.92),(0.16,1.25,0.15),M['team'],rot=(0,s*math.radians(15),0),bevel=0.03,parent=body)
        wing2("stabilator",[(0.75,-5.55,2.35,-0.12,0.045),(2.1,-6.35,1.7,-0.20,0.04),(3.15,-7.0,1.15,-0.26,0.035)],
              M['airframe'],body,side=s)
        nozzle(0.52*s,-7.75,0.02,0.46,body)
        # ventral fin
        fin2("ventral",[(-0.40,-5.75,1.45,0.72*s,0.04),(-0.92,-6.2,1.0,0.84*s,0.035)],
             M['airframe_d'],body)
        # main gear: strut from intake side, wheel bottom exactly z=-1.62 (ground)
        cyl_between("gear_strut",(1.02*s,-0.55,-0.62),(1.28*s,-0.55,-1.28),0.065,M['steel'],body,verts=12)
        cyl_between("gear_drag",(1.02*s,0.15,-0.62),(1.28*s,-0.55,-1.2),0.04,M['steel'],body,verts=10)
        wheel(1.28*s,-0.55,-1.62+0.44,0.44,0.27,body,M['airframe_d'])
        box("gear_door",(1.06*s,-0.55,-1.0),(0.05,1.05,0.8),M['airframe_d'],parent=body)
        box("nav_light",(5.4*s,-2.15,0.2),(0.1,0.32,0.1),M['red'] if s<0 else M['team'],parent=body)
        box("formation_light",(1.24*s,-0.4,0.38),(0.05,1.2,0.15),M['team'],parent=body)
        for i in range(4):
            box("vent",(1.2*s,-3.4-i*0.55,0.42),(0.05,0.34,0.12),M['dark'],parent=body)
    # nose gear twin wheel
    cyl_between("nose_strut",(0,4.75,-0.35),(0,4.9,-1.3),0.055,M['steel'],body,verts=12)
    wheel(-0.16,4.9,-1.62+0.33,0.33,0.17,body,M['airframe_d'])
    wheel(0.16,4.9,-1.62+0.33,0.33,0.17,body,M['airframe_d'])
    box("nose_door",(0.2,4.85,-0.82),(0.04,0.8,0.62),M['airframe_d'],parent=body)
    # centerline drop tank on pylon
    box("tank_pylon",(0,-0.7,-0.78),(0.16,1.9,0.4),M['airframe_d'],parent=body)
    loft("drop_tank",[(-3.1,0.05,0.05,-1.28),(-2.5,0.4,0.4,-1.28),(0.6,0.44,0.44,-1.28),
                      (1.7,0.34,0.34,-1.28),(2.35,0.03,0.03,-1.28)],M['airframe'],body,seg=24)
    antenna(0,-2.3,0.95,0.5,body)
    return root

def bomber():
    clear(); root=empty("bomber",(0,0,0))
    body=empty("Body",(0,0,2.75),root)
    # Tu-160/B-52 class: long slender loft, upswept tail cone
    loft("fuselage",[
        (-12.3,0.30,0.42,0.72),(-11.4,0.85,0.85,0.55),(-9.5,1.42,1.30,0.32),
        (-6.0,1.78,1.62,0.12),(-2.0,1.92,1.78,0.02),(2.5,1.90,1.80,0.0),
        (6.5,1.78,1.72,0.04),(9.5,1.52,1.52,0.14),(11.4,1.08,1.16,0.26),
        (12.6,0.58,0.72,0.30),(13.25,0.10,0.18,0.28)],
        M['airframe'],body,seg=40)
    # cockpit hump + glazed nose panes following loft curvature
    loft("cockpit",[(9.2,0.5,0.3,1.28),(10.2,0.88,0.55,1.34),(11.3,0.82,0.52,1.3),(12.1,0.4,0.3,1.14)],
         M['glass'],body,seg=24,bottom_flat=0.3)
    for i,ang in enumerate((-38,-19,0,19,38)):
        a=math.radians(ang)
        box("cockpit_pane",(math.sin(a)*0.95,11.62,1.02+math.cos(a)*0.34),(0.34,0.07,0.52),
            M['glass'],rot=(math.radians(-22),a,0),parent=body)
    box("radome",(0,12.35,-0.42),(1.05,1.65,0.8),M['airframe_d'],bevel=0.26,parent=body)
    cyl("pitot",(0.55,12.9,0.55),0.02,0.9,M['steel'],rot=(math.pi/2,0,0),verts=8,parent=body)
    box("nose_stripe",(0,10.55,0.42),(2.7,0.34,0.55),M['team'],bevel=0.1,parent=body)
    # bomb bay: closed doors with center seam + hinge lines (clean underside)
    for s in (-1,1):
        box("bay_door",(0.62*s,-0.8,-1.74),(1.2,6.6,0.12),M['airframe_d'],bevel=0.03,parent=body)
        for i in range(5):
            box("bay_hinge",(1.18*s,1.9-i*1.35,-1.8),(0.1,0.3,0.06),M['dark'],parent=body)
    box("bay_seam",(0,-0.8,-1.82),(0.07,6.6,0.05),M['dark'],parent=body)
    for s in (-1,1):
        # swept wing, anhedral droop outboard (B-52) via station z
        wing2("wing",[(1.2,2.9,6.6,0.62,0.075),(4.5,1.35,5.3,0.52,0.065),
                      (8.5,-0.75,3.9,0.30,0.055),(12.5,-2.9,2.6,0.02,0.05),(14.6,-4.05,1.8,-0.16,0.045)],
              M['airframe'],body,side=s)
        wing2("flap",[(1.6,-3.15,1.5,0.58,0.04),(6.5,-3.6,1.25,0.4,0.038),(10.5,-4.35,1.0,0.14,0.035)],
              M['airframe_d'],body,side=s)
        wing2("aileron",[(10.8,-4.5,0.95,0.1,0.032),(14.3,-5.35,0.75,-0.18,0.03)],
              M['airframe_d'],body,side=s)
        for i in range(5):  # spoiler panels on upper wing
            sx=3.2+i*1.9
            box("spoiler",(sx*s,-1.85-i*0.62,0.80-i*0.1),(1.45,0.8,0.025),M['airframe_d'],
                rot=(0,0,s*math.radians(-18)),parent=body)
        # twin pods per wing, pylons faired into leading edge, fan faces recessed
        for ex,ey,ez in ((4.7,2.5,-0.28),(8.8,0.55,-0.42)):
            cyl("engine_pod",(ex*s,ey,ez),0.82,4.3,M['airframe'],rot=(math.pi/2,0,0),verts=28,parent=body)
            cone("pod_tail",(ex*s,ey-2.55,ez),0.82,0.5,0.85,M['airframe'],rot=(-math.pi/2,0,0),verts=28,parent=body)
            cyl("intake_lip",(ex*s,ey+2.18,ez),0.8,0.22,M['airframe_d'],rot=(math.pi/2,0,0),verts=28,parent=body)
            cyl("fan_face",(ex*s,ey+2.05,ez),0.68,0.08,M['rubber'],rot=(math.pi/2,0,0),verts=28,parent=body)
            for k in range(16):
                a=k*math.pi/8
                box("fan_blade",(ex*s+math.cos(a)*0.38,ey+2.1,ez+math.sin(a)*0.38),(0.15,0.035,0.52),
                    M['steel'],rot=(a+0.55,0,0),bevel=0.008,parent=body)
            cone("spinner",(ex*s,ey+2.28,ez),0.19,0.02,0.42,M['steel'],rot=(math.pi/2,0,0),verts=16,parent=body)
            nozzle(ex*s,ey-3.05,ez,0.52,body)
            box("pylon",(ex*s,ey+0.55,ez+0.95),(0.2,2.6,0.85),M['airframe_d'],bevel=0.05,parent=body)
        # cruise missile rack between pods
        box("missile_rack",(6.7*s,1.35,-0.62),(0.3,3.6,0.4),M['dark'],parent=body)
        missile(6.7*s,1.4,-1.18,4.8,0.26,body,M['airframe'])
        # tandem bogie gear, wheels bottom at ground (body z 2.75)
        cyl_between("gear_strut",(2.05*s,0.7,-1.55),(2.05*s,0.7,-2.35),0.11,M['steel'],body,verts=12)
        box("bogie",(2.05*s,0.7,-2.42),(0.3,2.0,0.2),M['dark'],parent=body)
        for dy in (-0.68,0.68):
            wheel(2.05*s,0.7+dy,-2.75+0.55,0.55,0.36,body,M['airframe_d'])
        box("gear_door",(1.72*s,0.7,-1.85),(0.06,2.1,1.15),M['airframe_d'],parent=body)
        # outrigger gear near tip
        cyl_between("outrigger",(11.8*s,-3.3,-0.15),(11.8*s,-3.3,-2.45),0.075,M['steel'],body,verts=10)
        box("outrigger_fairing",(11.8*s,-3.3,-0.55),(0.22,0.7,0.9),M['airframe_d'],bevel=0.05,parent=body)
        wheel(11.8*s,-3.3,-2.75+0.3,0.3,0.18,body,M['airframe_d'])
        for i in range(6):
            box("window",(1.9*s,6.8-i*1.85,0.62),(0.05,0.44,0.36),M['glass'],parent=body)
        box("formation_light",(1.95*s,-3.2,0.25),(0.05,1.7,0.2),M['team'],parent=body)
    fin2("vtail",[(1.05,-8.6,4.6,0,0.06),(3.4,-9.9,3.5,0,0.055),(5.35,-11.0,2.3,0,0.05)],
         M['airframe'],body)
    fin2("rudder",[(1.2,-12.35,1.15,0,0.045),(5.1,-12.45,0.95,0,0.04)],M['airframe_d'],body)
    box("vtail_tip",(0,-11.95,5.42),(0.3,2.1,0.28),M['team'],bevel=0.05,parent=body)
    for s in (-1,1):
        wing2("stabilizer",[(0.6,-9.7,3.2,1.05,0.05),(2.8,-10.75,2.3,1.18,0.045),(4.9,-11.7,1.5,1.3,0.04)],
              M['airframe'],body,side=s)
        cyl("tail_gun",(0.32*s,-12.85,0.78),0.04,1.2,M['steel'],rot=(math.pi/2,0,0),verts=10,parent=body)
    box("tail_gun_mount",(0,-12.35,0.78),(0.85,0.55,0.55),M['dark'],bevel=0.08,parent=body)
    cyl_between("nose_strut",(0,8.7,-1.5),(0,8.7,-2.35),0.09,M['steel'],body,verts=12)
    wheel(-0.3,8.7,-2.75+0.47,0.47,0.3,body,M['airframe_d'])
    wheel(0.3,8.7,-2.75+0.47,0.47,0.3,body,M['airframe_d'])
    sphere("dorsal_dome",(0,-6.6,1.72),(0.52,0.85,0.34),M['airframe_d'],body,seg=20,subdiv=1)
    antenna(0,-4.2,1.85,0.85,body); antenna(0,5.2,1.88,0.7,body)
    return root

def drone():
    clear(); root=empty("drone",(0,0,0))
    body=empty("Body",(0,0,1.12),root)
    # Wing Loong/Reaper: slender loft, satcom hump integrated in stations
    loft("fuselage",[
        (-4.15,0.30,0.34,0.16),(-3.4,0.46,0.48,0.10),(-1.4,0.56,0.56,0.04),
        (0.8,0.58,0.58,0.02),(2.4,0.56,0.60,0.08),(3.5,0.60,0.72,0.26),
        (4.35,0.52,0.66,0.34),(4.95,0.30,0.42,0.32),(5.3,0.04,0.08,0.26)],
        M['airframe'],body,seg=32)
    loft("satcom_hump",[(2.7,0.2,0.14,0.62),(3.5,0.52,0.42,0.66),(4.4,0.46,0.38,0.62),(5.0,0.14,0.1,0.5)],
         M['white'],body,seg=24,bottom_flat=0.3)
    box("nose_stripe",(0,2.95,0.12),(1.16,0.3,0.62),M['team'],bevel=0.1,parent=body)
    # EO/IR ball on chin mount, lenses forward-down
    cyl_between("eo_mount",(0,3.55,-0.42),(0,3.62,-0.78),0.16,M['dark'],body,verts=14)
    sphere("eo_ball",(0,3.66,-0.92),(0.33,0.33,0.33),M['white'],body,seg=24,subdiv=1)
    sphere("eo_lens",(0,3.94,-1.0),(0.15,0.1,0.15),M['glass'],body,seg=16,subdiv=1)
    sphere("eo_lens2",(0.19,3.86,-1.12),(0.085,0.07,0.085),M['glass'],body,seg=12,subdiv=1)
    box("chin_radar",(0,2.15,-0.6),(0.56,1.2,0.3),M['airframe_d'],bevel=0.1,parent=body)
    for s in (-1,1):
        # high aspect-ratio straight wing, airfoil loft, slight dihedral
        wing2("wing",[(0.3,1.25,1.6,0.44,0.09),(2.6,1.18,1.42,0.56,0.08),
                      (5.0,1.08,1.2,0.7,0.07),(7.15,0.98,0.95,0.84,0.06)],
              M['airframe'],body,side=s)
        wing2("aileron",[(4.6,0.02,0.52,0.68,0.05),(7.05,0.14,0.42,0.83,0.045)],
              M['airframe_d'],body,side=s)
        fin2("winglet",[(0.82,0.92,0.85,7.18*s,0.05),(1.32,0.74,0.6,7.28*s,0.04)],
             M['team'],body)
        for px,py,pz,ml in ((2.35,0.62,-0.02,2.6),(3.95,0.55,0.1,2.3)):
            box("pylon",(px*s,py,pz+0.2),(0.13,1.05,0.42),M['airframe_d'],bevel=0.02,parent=body)
            missile(px*s,py+0.03,pz-0.22,ml,0.125,body)
        # inverted-V tail surfaces (downward canted), ventral fin center
        fin2("vtail",[(0.32,-3.05,1.55,0.3*s,0.06),(-0.75,-3.55,1.15,1.05*s,0.05)],
             M['airframe'],body)
        cyl_between("gear_strut",(0.55*s,0.15,-0.45),(0.95*s,0.15,-0.85),0.045,M['steel'],body,verts=10)
        wheel(0.98*s,0.15,-1.12+0.3,0.3,0.18,body,M['airframe_d'])
        box("intake_scoop",(0.5*s,-2.55,0.48),(0.32,0.75,0.3),M['airframe_d'],bevel=0.07,parent=body)
        box("exhaust",(0.42*s,-3.7,0.32),(0.2,0.55,0.2),M['dark'],bevel=0.05,parent=body)
    fin2("ventral_fin",[(-0.2,-3.1,1.45,0,0.055),(-1.25,-3.6,1.05,0,0.045)],
         M['airframe'],body)
    # pusher prop: 3 tapered blades via radial panels + spinner
    rot=empty("Rotor",(0,-4.38,0.18),body)
    cyl("prop_hub",(0,0,0),0.15,0.24,M['dark'],rot=(math.pi/2,0,0),verts=16,parent=rot)
    cone("spinner",(0,-0.3,0),0.15,0.02,0.42,M['dark'],rot=(-math.pi/2,0,0),verts=16,parent=rot)
    for ang in (90,210,330):
        panel_radial("prop_blade",ang,0.12,1.62,0,0.3,0.045,M['dark'],rot)
        panel_radial("prop_tip",ang,1.38,1.64,0,0.3,0.05,M['white'],rot)
    cyl_between("nose_strut",(0,3.25,-0.5),(0,3.35,-0.9),0.04,M['steel'],body,verts=10)
    wheel(0,3.35,-1.12+0.24,0.24,0.15,body,M['airframe_d'])
    antenna(0,-0.9,0.62,0.5,body)
    box("gps_dome",(0,1.2,0.62),(0.4,0.66,0.2),M['white'],bevel=0.08,parent=body)
    cyl("pitot",(0.42,4.35,-0.1),0.016,0.7,M['steel'],rot=(math.pi/2,0,0),verts=8,parent=body)
    return root

def loitering():
    clear(); root=empty("loitering",(0,0,0))
    body=empty("Body",(0,0,0.55),root)
    loft("fuselage",[(-1.42,0.13,0.13,0),(-0.95,0.2,0.2,0),(0.15,0.235,0.235,0),
                     (0.9,0.22,0.22,0),(1.28,0.16,0.16,-0.02),(1.55,0.03,0.03,-0.03)],
         M['airframe'],body,seg=28)
    sphere("eo_head",(0,1.24,-0.1),(0.165,0.2,0.165),M['dark'],body,seg=20,subdiv=1)
    sphere("eo_lens",(0,1.42,-0.13),(0.082,0.06,0.082),M['glass'],body,seg=14,subdiv=1)
    cyl("warhead_band",(0,0.78,0),0.232,0.16,M['team'],rot=(math.pi/2,0,0),verts=28,parent=body)
    cyl("body_band",(0,-0.4,0),0.245,0.09,M['airframe_d'],rot=(math.pi/2,0,0),verts=28,parent=body)
    # X wings: tapered airfoil-ish panels, root embedded, elevons aft, team tips
    for ang in (45,135,225,315):
        panel_radial("x_wing",ang,0.04,1.48,0.1,0.6,0.05,M['airframe'],body)
        panel_radial("x_elevon",ang,0.78,1.45,-0.33,0.25,0.04,M['airframe_d'],body)
        panel_radial("x_tip",ang,1.3,1.5,0.1,0.6,0.066,M['team'],body)
    for ang in (0,90,180,270):
        panel_radial("rear_fin",ang,0.04,0.64,-1.04,0.52,0.04,M['airframe_d'],body)
    rot=empty("Rotor",(0,-1.56,0),body)
    cyl("prop_hub",(0,0,0),0.09,0.18,M['dark'],rot=(math.pi/2,0,0),verts=14,parent=rot)
    cone("spinner",(0,-0.17,0),0.09,0.015,0.25,M['dark'],rot=(-math.pi/2,0,0),verts=14,parent=rot)
    for ang in (20,200):
        panel_radial("prop_blade",ang,0.06,0.8,0,0.17,0.035,M['dark'],rot)
        panel_radial("prop_tip",ang,0.66,0.82,0,0.17,0.04,M['white'],rot)
    antenna(0,-0.72,0.2,0.3,body)
    return root

# ---------- ground support ----------
def supply_truck():
    clear(); root=empty("supply_truck",(0,0,0))
    truck_cab(root,2.55)
    # cargo bed + canvas tilt with hoops
    box("bed",(0,-1.55,1.02),(2.45,4.9,0.18),M['wood'],bevel=0.03,parent=root)
    for s in (-1,1):
        box("bed_side",(1.2*s,-1.55,1.32),(0.07,4.9,0.5),M['armor'],bevel=0.02,parent=root)
        for i in range(6):
            box("bed_stake",(1.22*s,0.65-i*0.88,1.55),(0.07,0.09,0.95),M['dark'],parent=root)
    box("tailgate",(0,-4.02,1.35),(2.45,0.08,0.62),M['armor'],bevel=0.02,parent=root)
    # canvas tilt: one smooth arched prism + hoop ribs following the arc
    arch_prism("canvas_tilt",0.78,-3.92,1.23,1.52,2.82,M['canvas'],root)
    for i in range(7):
        y=0.55-i*0.72
        for k in range(9):
            a=math.pi*k/8
            box("canvas_hoop",(-1.245*math.cos(a),y,1.52+1.32*math.sin(a)**0.8),(0.16,0.05,0.07),
                M['webbing'],rot=(0,math.radians(90)-a,0),bevel=0.015,parent=root)
    box("canvas_flap",(0,-3.96,2.2),(1.15,0.06,1.0),M['canvas'],rot=(math.radians(8),0,0),bevel=0.03,parent=root)
    for i in range(7):  # rope ties
        y=0.55-i*0.72
        for s in (-1,1):
            cyl("rope",(1.26*s,y,1.75),0.022,0.75,M['webbing'],rot=(0,s*math.radians(18),0),verts=6,parent=root)
    # visible cargo at rear: crates + drums + jerry cans
    for i,(x,y,z) in enumerate([(-0.65,-3.55,1.45),(0.15,-3.6,1.45),(0.8,-3.5,1.4),(-0.3,-3.55,2.05)]):
        box("crate",(x,y,z),(0.72,0.62,0.55),M['wood'],rot=(0,0,random.uniform(-0.08,0.08)),bevel=0.03,parent=root)
        box("crate_strap",(x,y,z),(0.76,0.1,0.59),M['dark'],parent=root)
    for x in (-0.85,0.85):
        cyl("drum",(x,-2.75,1.5),0.3,0.85,M['armor'],verts=20,parent=root)
        cyl("drum_rib",(x,-2.75,1.5),0.315,0.08,M['dark'],verts=20,parent=root)
        cyl("drum_rib2",(x,-2.75,1.78),0.315,0.08,M['dark'],verts=20,parent=root)
    for i in range(4):
        box("jerry_can",(-1.0+i*0.34,0.35,1.35),(0.3,0.16,0.46),M['armor'],bevel=0.03,parent=root)
        box("jerry_handle",(-1.0+i*0.34,0.35,1.62),(0.2,0.08,0.07),M['dark'],parent=root)
    # red-cross / supply marking panels (team_stripe frame + white cross)
    for s in (-1,1):
        box("marking_panel",(1.245*s,-1.55,2.02),(0.04,0.64,0.56),M['white'],bevel=0.015,parent=root)
        box("cross_v",(1.275*s,-1.55,2.02),(0.03,0.15,0.44),M['cross_red'],parent=root)
        box("cross_h",(1.275*s,-1.55,2.02),(0.03,0.44,0.15),M['cross_red'],parent=root)
    box("marking_rear",(0.62,-4.0,1.95),(0.58,0.04,0.5),M['white'],parent=root)
    box("cross_rear_v",(0.62,-4.03,1.95),(0.14,0.03,0.4),M['cross_red'],parent=root)
    box("cross_rear_h",(0.62,-4.03,1.95),(0.4,0.03,0.14),M['cross_red'],parent=root)
    for s in (-1,1):
        wheel(1.08*s,2.55,0.56,0.56,0.4,root)
        wheel(1.08*s,-1.7,0.56,0.56,0.42,root)
        wheel(1.08*s,-3.05,0.56,0.56,0.42,root)
        box("side_guard",(1.28*s,-0.1,0.72),(0.06,2.2,0.34),M['dark'],parent=root)
    cyl("spare_wheel",(0,-4.25,1.05),0.52,0.3,M['rubber'],rot=(math.pi/2,0,0),verts=24,parent=root)
    cyl("spare_rim",(0,-4.42,1.05),0.3,0.06,M['armor'],rot=(math.pi/2,0,0),verts=18,parent=root)
    antenna(1.0,1.75,2.6,1.6,root)
    return root

def command():
    clear(); root=empty("command",(0,0,0))
    truck_cab(root,2.45,armored=True)
    # armored shelter box
    box("shelter",(0,-1.5,1.95),(2.5,4.7,2.05),M['armor'],bevel=0.07,parent=root)
    box("shelter_roof",(0,-1.5,3.02),(2.6,4.8,0.14),M['armor'],bevel=0.04,parent=root)
    for s in (-1,1):
        for i in range(4):  # armor panel seams + rivets
            box("panel_seam",(1.26*s,0.55-i*1.35,1.95),(0.04,0.06,1.9),M['dark'],parent=root)
            for j in range(5):
                cyl("rivet",(1.28*s,0.55-i*1.35,1.25+j*0.36),0.028,0.04,M['steel'],rot=(0,math.pi/2,0),verts=8,parent=root)
        box("shelter_window",(1.27*s,0.35,2.45),(0.05,0.85,0.5),M['glass'],parent=root)
        box("window_frame",(1.26*s,0.35,2.45),(0.04,0.98,0.62),M['dark'],parent=root)
        box("vent_louver",(1.27*s,-2.9,2.35),(0.05,0.9,0.7),M['dark'],parent=root)
        for j in range(5):
            box("louver",(1.3*s,-2.9,2.1+j*0.13),(0.04,0.82,0.06),M['steel'],rot=(0,s*math.radians(20),0),parent=root)
        box("team_stripe_side",(1.27*s,-1.5,1.22),(0.05,4.3,0.3),M['team'],parent=root)
        box("storage_locker",(1.18*s,-0.6,0.78),(0.5,1.7,0.62),M['armor'],bevel=0.03,parent=root)
    box("rear_door",(0,-3.88,1.95),(1.15,0.09,1.85),M['armor'],bevel=0.03,parent=root)
    box("rear_window",(0,-3.94,2.5),(0.7,0.05,0.45),M['glass'],parent=root)
    for i in range(4):
        box("ladder_rung",(0.85,-3.95,0.75+i*0.45),(0.55,0.06,0.07),M['steel'],parent=root)
    for s in (-1,1):
        cyl("ladder_rail",(0.85+0.28*s,-3.95,1.45),0.03,1.9,M['steel'],verts=8,parent=root)
    # roof: satcom dish, AC, mast with antennas
    box("ac_unit",(-0.65,0.35,3.32),(1.05,1.25,0.48),M['white'],bevel=0.05,parent=root)
    for i in range(5):
        box("ac_fin",(-1.05+i*0.2,0.35,3.58),(0.1,1.1,0.05),M['dark'],parent=root)
    cyl("dish_pedestal",(0.68,-0.75,3.3),0.16,0.45,M['dark'],verts=14,parent=root)
    _fp,_ax,_u,_v=dish_mesh("sat_dish",(0.68,-0.95,3.62),0.66,0.2,48,M['dish'],root,seg=28)
    cyl_between("dish_feed",(0.68,-0.95,3.62),_fp,0.028,M['dark'],root,verts=8)
    sphere("dish_lnb",_fp,(0.085,0.085,0.085),M['dark'],root,seg=12,subdiv=1)
    cyl("mast",(0,-3.35,4.6),0.055,3.3,M['steel'],verts=10,parent=root)
    for i,h in enumerate((5.6,6.05)):
        box("mast_cross",(0,-3.35,h),(1.15-i*0.3,0.06,0.06),M['steel'],parent=root)
        for s in (-1,1):
            cyl("mast_element",((0.5-i*0.13)*s,-3.35,h+0.18),0.018,0.4,M['dark'],verts=6,parent=root)
    sphere("mast_light",(0,-3.35,6.32),(0.07,0.07,0.07),M['red'],root,seg=10,subdiv=1)
    antenna(1.05,0.75,3.05,2.6,root); antenna(-1.05,-2.2,3.05,3.1,root); antenna(1.05,-2.6,3.05,2.2,root)
    box("gps_puck",(0.55,0.9,3.16),(0.42,0.42,0.14),M['white'],bevel=0.05,parent=root)
    # generator trailer hint at rear
    box("generator",(0,-5.15,0.78),(1.7,1.5,1.05),M['armor2'],bevel=0.06,parent=root)
    for i in range(5):
        box("gen_vent",(-0.6+i*0.3,-5.92,0.85),(0.18,0.05,0.7),M['dark'],parent=root)
    cyl("gen_exhaust",(0.6,-5.5,1.55),0.06,0.55,M['dark'],verts=10,parent=root)
    box("tow_bar",(0,-4.35,0.55),(0.14,1.15,0.14),M['steel'],rot=(math.radians(8),0,0),parent=root)
    wheel(-0.95,-5.15,0.42,0.42,0.3,root); wheel(0.95,-5.15,0.42,0.42,0.3,root)
    cyl("cable_reel",(-1.05,-4.6,0.95),0.34,0.3,M['dark'],rot=(0,math.pi/2,0),verts=18,parent=root)
    for s in (-1,1):
        wheel(1.08*s,2.45,0.56,0.56,0.4,root)
        wheel(1.08*s,-1.85,0.56,0.56,0.42,root)
        wheel(1.08*s,-3.15,0.56,0.56,0.42,root)
    return root

def minelayer():
    clear(); root=empty("minelayer",(0,0,0))
    wedge("hull",(0,0.3,0.55),2.9,6.4,0.95,1.1,M['armor'],root)
    wedge("nose",(0,3.25,0.8),2.85,1.0,0.4,0.95,M['armor'],root)
    box("deck",(0,-0.2,1.72),(2.85,5.4,0.2),M['armor'],bevel=0.04,parent=root)
    for s in (-1,1):
        # wheels 8x8
        for y in (2.45,1.05,-1.35,-2.65):
            wheel(1.32*s,y,0.58,0.58,0.42,root)
        box("fender",(1.45*s,-0.1,1.32),(0.55,6.6,0.08),M['armor'],bevel=0.02,parent=root)
        box("side_skirt",(1.58*s,-0.1,0.95),(0.06,6.2,0.5),M['armor'],bevel=0.02,parent=root)
        box("headlight",(1.05*s,3.62,1.3),0.12,0.1,M['glass'],rot=(math.pi/2.3,0,0),verts=12,parent=root) if False else \
            cyl("headlight",(1.05*s,3.62,1.3),0.12,0.1,M['glass'],rot=(math.pi/2.3,0,0),verts=12,parent=root)
        box("team_stripe_side",(1.5*s,0.9,1.52),(0.05,2.6,0.28),M['team'],parent=root)
    box("cab",(0,2.15,2.05),(2.35,1.7,0.85),M['armor'],bevel=0.06,parent=root)
    box("cab_glass",(0,2.95,2.2),(1.95,0.07,0.52),M['glass'],rot=(math.radians(-12),0,0),parent=root)
    for s in (-1,1):
        box("cab_side_glass",(1.19*s,2.35,2.22),(0.05,0.95,0.48),M['glass'],parent=root)
        box("mirror",(1.45*s,2.9,2.25),(0.05,0.22,0.4),M['dark'],bevel=0.02,parent=root)
    box("roof_mg_mount",(0.6,1.85,2.62),(0.1,0.1,0.3),M['dark'],parent=root)
    box("roof_mg",(0.6,2.2,2.8),(0.11,0.8,0.16),M['dark'],bevel=0.02,parent=root)
    cyl("roof_mg_barrel",(0.6,2.95,2.82),0.028,0.8,M['steel'],rot=(math.pi/2,0,0),verts=10,parent=root)
    # mine dispenser: hopper + chute at rear
    wedge("hopper",(0,-1.55,1.82),2.5,2.6,0.85,0.55,M['armor'],root)
    box("hopper_lid",(0,-1.55,2.72),(2.42,2.52,0.1),M['armor'],bevel=0.04,parent=root)
    for i in range(4):
        box("lid_rib",(-0.85+i*0.57,-1.55,2.87),(0.14,2.3,0.07),M['dark'],parent=root)
    chute=box("mine_chute",(0,-3.75,1.05),(1.7,1.9,0.14),M['steel'],rot=(math.radians(32),0,0),bevel=0.03,parent=root)
    for s in (-1,1):
        box("chute_rail",(0.88*s,-3.75,1.2),(0.09,1.9,0.42),M['dark'],rot=(math.radians(32),0,0),parent=root)
        cyl("hydraulic",(1.05*s,-3.15,1.45),0.07,1.15,M['steel'],rot=(math.radians(48),0,0),verts=10,parent=root)
    # mines on chute + deck array
    def mine(x,y,z,parent):
        cyl("mine",(x,y,z),0.34,0.16,M['armor2'],verts=22,parent=parent)
        cyl("mine_top",(x,y,z+0.11),0.2,0.08,M['dark'],verts=18,parent=parent)
        cyl("mine_fuze",(x,y,z+0.18),0.07,0.09,M['steel'],verts=10,parent=parent)
        for k in range(8):
            a=k*math.pi/4
            box("mine_grip",(x+math.cos(a)*0.3,y+math.sin(a)*0.3,z),(0.1,0.1,0.1),M['dark'],rot=(0,0,a),parent=parent)
    for i in range(3):
        mine(-0.42+(i%2)*0.84,-3.35-i*0.52,1.42-i*0.33,root)
    for i in range(4):
        for j in range(2):
            mine(-0.55+j*1.1,0.55-i*0.02,1.95,root) if i==0 else None
    for x in (-0.85,0,0.85):
        mine(x,0.75,1.92,root)
    box("warning_panel",(0,-4.62,0.85),(1.15,0.06,0.34),M['armor2'],parent=root)
    box("warning_stripe",(0,-4.66,0.85),(1.15,0.03,0.11),M['team'],parent=root)
    antenna(-1.05,1.15,1.85,2.0,root)
    box("toolbox",(1.25,-0.4,1.5),(0.45,1.3,0.5),M['armor'],bevel=0.03,parent=root)
    cyl("spare_wheel",(-1.35,0.9,1.35),0.55,0.32,M['rubber'],rot=(0,math.pi/2,0),verts=24,parent=root)
    return root

def ew_vehicle():
    clear(); root=empty("ew_vehicle",(0,0,0))
    truck_cab(root,2.7)
    box("shelter",(0,-1.35,1.9),(2.5,4.6,1.95),M['armor'],bevel=0.07,parent=root)
    box("shelter_roof",(0,-1.35,2.92),(2.6,4.7,0.13),M['armor'],bevel=0.04,parent=root)
    for s in (-1,1):
        box("team_stripe_side",(1.27*s,-1.35,1.18),(0.05,4.2,0.3),M['team'],parent=root)
        for i in range(3):
            box("vent_louver",(1.27*s,0.35-i*1.5,2.3),(0.05,1.0,0.75),M['dark'],parent=root)
            for j in range(5):
                box("louver",(1.3*s,0.35-i*1.5,2.05+j*0.13),(0.04,0.92,0.06),M['steel'],rot=(0,s*math.radians(20),0),parent=root)
        box("cable_door",(1.27*s,-3.2,1.75),(0.05,0.75,1.15),M['armor'],bevel=0.02,parent=root)
        cyl("cable_reel",(1.35*s,-3.2,1.75),0.3,0.18,M['dark'],rot=(0,math.pi/2,0),verts=18,parent=root)
    box("rear_door",(0,-3.68,1.9),(1.1,0.09,1.8),M['armor'],bevel=0.03,parent=root)
    box("rear_window",(0,-3.74,2.45),(0.65,0.05,0.42),M['glass'],parent=root)
    # phased-array panel on rotating Turret
    cyl("turret_base",(0,-0.55,3.12),0.55,0.3,M['dark'],verts=20,parent=root)
    tur=empty("Turret",(0,-0.55,3.28),root)
    box("array_yoke",(0,-0.28,0.32),(0.5,0.5,0.75),M['dark'],bevel=0.05,parent=tur)
    panel=box("array_panel",(0,0.12,0.95),(2.7,0.22,1.85),M['armor'],rot=(math.radians(-14),0,0),bevel=0.05,parent=tur)
    for i in range(8):
        for j in range(5):
            x=-1.17+i*0.335; z=0.32+j*0.335
            y=0.26+ (z-0.95)*math.tan(math.radians(14))
            cyl("array_element",(x,y,z),0.085,0.09,M['glass'],rot=(math.pi/2-math.radians(14),0,0),verts=12,parent=tur)
    box("array_frame_top",(0,-0.08,1.92),(2.78,0.26,0.14),M['team'],rot=(math.radians(-14),0,0),parent=tur)
    for s in (-1,1):
        cyl("actuator",(0.85*s,-0.45,0.55),0.06,0.95,M['steel'],rot=(math.radians(38),0,0),verts=10,parent=tur)
    # telescopic mast with dipole array
    cyl("mast_base",(0.95,-3.15,3.35),0.14,0.85,M['dark'],verts=12,parent=root)
    for i in range(4):
        cyl("mast_section",(0.95,-3.15,4.3+i*1.05),0.075-i*0.012,1.1,M['steel'],verts=10,parent=root)
    for i in range(5):
        z=6.1+i*0.42
        box("dipole",(0.95,-3.15,z),(1.25-i*0.16,0.05,0.05),M['dark'],parent=root)
        for s in (-1,1):
            cyl("dipole_tip",(0.95+(0.6-i*0.08)*s,-3.15,z),0.02,0.3,M['dark'],verts=6,parent=root)
    sphere("mast_light",(0.95,-3.15,8.05),(0.07,0.07,0.07),M['red'],root,seg=10,subdiv=1)
    # whip antennas + GPS + AC
    antenna(-1.05,0.55,2.95,3.4,root); antenna(1.05,0.55,2.95,2.7,root); antenna(-1.05,-2.5,2.95,2.3,root)
    box("ac_unit",(-0.7,0.75,3.22),(1.0,1.1,0.45),M['white'],bevel=0.05,parent=root)
    box("gps_puck",(0.6,0.85,3.06),(0.4,0.4,0.13),M['white'],bevel=0.05,parent=root)
    # outriggers
    for s in (-1,1):
        for y in (0.45,-3.1):
            box("outrigger",(1.65*s,y,0.75),(1.15,0.16,0.16),M['steel'],parent=root)
            cyl("jack",(2.15*s,y,0.42),0.06,0.85,M['steel'],verts=10,parent=root)
            cyl("jack_pad",(2.15*s,y,0.05),0.26,0.09,M['dark'],verts=14,parent=root)
        wheel(1.08*s,2.7,0.56,0.56,0.4,root)
        wheel(1.08*s,-1.75,0.56,0.56,0.42,root)
        wheel(1.08*s,-3.05,0.56,0.56,0.42,root)
    return root

def radar():
    clear(); root=empty("radar",(0,0,0))
    # trailer chassis + shelter cabin + generator
    box("chassis",(0,-0.4,0.72),(2.1,7.4,0.3),M['dark'],bevel=0.03,parent=root)
    box("shelter",(0,-2.35,1.95),(2.5,3.1,2.05),M['armor'],bevel=0.07,parent=root)
    box("shelter_roof",(0,-2.35,3.02),(2.6,3.2,0.13),M['armor'],bevel=0.04,parent=root)
    for s in (-1,1):
        box("team_stripe_side",(1.27*s,-2.35,1.2),(0.05,2.8,0.3),M['team'],parent=root)
        box("shelter_window",(1.27*s,-1.65,2.45),(0.05,0.85,0.5),M['glass'],parent=root)
        box("vent_louver",(1.27*s,-3.15,2.3),(0.05,0.85,0.75),M['dark'],parent=root)
        for j in range(5):
            box("louver",(1.3*s,-3.15,2.05+j*0.13),(0.04,0.78,0.06),M['steel'],rot=(0,s*math.radians(20),0),parent=root)
        wheel(1.12*s,-1.55,0.56,0.56,0.42,root)
        wheel(1.12*s,-2.95,0.56,0.56,0.42,root)
        box("mudguard",(1.2*s,-2.25,1.22),(0.5,2.5,0.08),M['armor'],bevel=0.02,parent=root)
    box("rear_door",(0,-3.93,1.95),(1.1,0.09,1.85),M['armor'],bevel=0.03,parent=root)
    box("ac_unit",(0,-3.3,3.3),(1.15,1.0,0.45),M['white'],bevel=0.05,parent=root)
    antenna(-1.05,-3.6,3.05,2.8,root)
    # generator block front
    box("generator",(0,2.85,1.25),(2.15,1.9,1.25),M['armor2'],bevel=0.06,parent=root)
    for i in range(6):
        box("gen_vent",(-0.8+i*0.32,3.83,1.3),(0.19,0.05,0.85),M['dark'],parent=root)
    cyl("gen_exhaust",(0.75,2.4,2.1),0.065,0.6,M['dark'],verts=10,parent=root)
    box("fuel_tank",(0,1.55,0.95),(1.6,0.75,0.65),M['steel'],bevel=0.08,parent=root)
    box("tow_bar",(0,4.35,0.62),(0.16,1.5,0.16),M['steel'],rot=(math.radians(-6),0,0),parent=root)
    cyl("tow_eye",(0,5.12,0.55),0.14,0.09,M['dark'],rot=(math.pi/2,0,0),verts=14,parent=root)
    cyl("jockey_wheel",(0.45,4.55,0.32),0.3,0.16,M['rubber'],rot=(0,math.pi/2,0),verts=18,parent=root)
    # rotating radar dish on pedestal (Turret)
    cyl("pedestal",(0,0.55,1.35),0.62,1.15,M['dark'],verts=20,parent=root)
    cyl("pedestal_ring",(0,0.55,1.98),0.72,0.18,M['steel'],verts=20,parent=root)
    tur=empty("Turret",(0,0.55,2.05),root)
    box("yoke",(0,-0.25,0.55),(0.65,0.6,1.15),M['dark'],bevel=0.06,parent=tur)
    # true paraboloid dish, olive-grey, tilted up-forward; feed horn at focal point
    _fp,_ax,_u,_v=dish_mesh("radar_dish",(0,0.1,1.35),2.05,0.52,36,M['dish'],tur,seg=40)
    _C=Vector((0,0.1,1.35))
    # rim stiffener ring segments + back ribs to hub
    for k in range(16):
        a=k*math.pi/8
        rim=_C+_ax*0.52+(_u*math.cos(a)+_v*math.sin(a))*2.05
        cyl_between("dish_back_rib",tuple(_C-_ax*0.1),tuple(rim-_ax*0.09),0.035,M['steel'],tur,verts=8)
    box("dish_hub",(0,-0.05,1.18),(0.55,0.5,0.55),M['dark'],bevel=0.06,parent=tur)
    cyl_between("feed_arm",(0,0.1,1.35),_fp,0.045,M['steel'],tur,verts=10)
    _horn=cone("feed_horn",tuple(Vector(_fp)+_ax*0.12),0.3,0.1,0.55,M['dark'],verts=18,parent=tur)
    _horn.rotation_mode='QUATERNION'
    _horn.rotation_quaternion=Vector((0,0,1)).rotation_difference(-_ax)
    for k in range(3):
        a=math.radians(90+k*120)
        rim=_C+_ax*0.52+(_u*math.cos(a)+_v*math.sin(a))*1.95
        cyl_between("feed_strut",tuple(rim),_fp,0.028,M['steel'],tur,verts=8)
    for s in (-1,1):
        cyl("actuator",(0.7*s,-0.55,0.7),0.07,1.25,M['steel'],rot=(math.radians(42),0,0),verts=10,parent=tur)
    box("iff_array",(0,0.15,0.42),(1.7,0.18,0.42),M['armor'],bevel=0.04,parent=tur)
    for i in range(6):
        cyl("iff_element",(-0.7+i*0.28,0.27,0.42),0.06,0.08,M['glass'],rot=(math.pi/2,0,0),verts=10,parent=tur)
    # outriggers + cable drums
    for s in (-1,1):
        for y in (1.15,-3.55):
            box("outrigger",(1.7*s,y,0.72),(1.3,0.16,0.16),M['steel'],parent=root)
            cyl("jack",(2.28*s,y,0.4),0.06,0.82,M['steel'],verts=10,parent=root)
            cyl("jack_pad",(2.28*s,y,0.05),0.27,0.09,M['dark'],verts=14,parent=root)
    cyl("cable_drum",(-1.45,0.9,0.85),0.42,0.35,M['dark'],rot=(0,math.pi/2,0),verts=20,parent=root)
    cyl("cable_drum2",(1.45,0.9,0.85),0.42,0.35,M['dark'],rot=(0,math.pi/2,0),verts=20,parent=root)
    return root

def hq():
    clear(); root=empty("hq",(0,0,0))
    box("slab",(0,0,0.18),(17,13,0.36),M['concrete_d'],bevel=0.05,parent=root)
    # main HQ building 2 floors
    box("main_block",(-1.5,-1.2,2.9),(11,7.5,5.1),M['concrete'],bevel=0.09,parent=root)
    box("main_roof",(-1.5,-1.2,5.62),(11.7,8.2,0.42),M['concrete_d'],bevel=0.06,parent=root)
    box("roof_parapet_f",(-1.5,2.72,6.05),(11.7,0.3,0.55),M['concrete'],parent=root)
    box("roof_parapet_b",(-1.5,-5.12,6.05),(11.7,0.3,0.55),M['concrete'],parent=root)
    for s in (-1,1):
        box("roof_parapet_s",(-1.5+5.7*s,-1.2,6.05),(0.3,8.2,0.55),M['concrete'],parent=root)
    # windows front/back two floors, some lit glass, frames + AC
    for f,z in enumerate((1.95,4.15)):
        for i in range(6):
            x=-6.1+i*1.85
            box("window_frame",(x,2.58,z),(1.15,0.14,1.25),M['dark'],parent=root)
            box("window",(x,2.66,z),(1.0,0.07,1.1),M['window_dark'],parent=root)
            box("window_bar",(x,2.7,z),(0.07,0.06,1.1),M['dark'],parent=root)
            if (i+f)%2==0:
                box("ac_unit",(x+0.55,2.85,z-0.95),(0.8,0.42,0.55),M['white'],bevel=0.04,parent=root)
            box("window_back",(x,-5.02,z),(1.0,0.07,1.1),M['window_dark'],parent=root)
    for s in (-1,1):
        for i in range(3):
            box("side_window",(-1.5+5.53*s,-3.4+i*2.2,3.0),(0.07,1.0,1.1),M['window_dark'],parent=root)
    # entrance portico + steps + team stripe band
    box("stripe_band",(-1.5,2.6,3.18),(11.05,0.12,0.5),M['team'],parent=root)
    box("portico_roof",(-1.5,3.85,3.35),(4.4,2.3,0.22),M['concrete_d'],bevel=0.05,parent=root)
    for dx in (-1.95,1.95):
        cyl("portico_column",(-1.5+dx,4.75,1.85),0.19,3.0,M['concrete'],verts=16,parent=root)
    box("entrance",(-1.5,2.6,1.55),(2.0,0.16,2.5),M['dark'],parent=root)
    box("entrance_glass_l",(-2.05,2.7,1.7),(0.85,0.07,2.1),M['glass'],parent=root)
    box("entrance_glass_r",(-0.95,2.7,1.7),(0.85,0.07,2.1),M['glass'],parent=root)
    for i in range(3):
        box("step",(-1.5,3.35+i*0.55,0.48-i*0.16),(3.6,0.6,0.32),M['concrete_d'],bevel=0.03,parent=root)
    # annex block right
    box("annex",(5.9,-2.4,1.75),(4.6,5.6,2.8),M['brick'],bevel=0.07,parent=root)
    box("annex_roof",(5.9,-2.4,3.32),(5.1,6.1,0.34),M['concrete_d'],bevel=0.05,parent=root)
    for i in range(3):
        box("annex_window",(4.6+i*1.35,0.45,2.0),(0.9,0.08,1.0),M['window_dark'],parent=root)
    box("annex_door",(7.2,0.45,1.25),(1.0,0.1,1.95),M['dark'],parent=root)
    # comms tower (lattice) rear-left
    tx,ty=-6.9,-4.6
    for dx,dy in ((-0.65,-0.65),(0.65,-0.65),(-0.65,0.65),(0.65,0.65)):
        cyl("tower_leg",(tx+dx*0.72,ty+dy*0.72,5.2),0.07,10.4,M['steel'],
            rot=(dy*0.062,-dx*0.062,0),verts=8,parent=root)
    for lvl in range(8):
        z=0.9+lvl*1.28; wdt=1.3-(lvl*0.075)
        for s in (-1,1):
            box("tower_ring",(tx,ty+s*wdt/2,z),(wdt,0.07,0.07),M['steel'],parent=root)
            box("tower_ring2",(tx+s*wdt/2,ty,z),(0.07,wdt,0.07),M['steel'],parent=root)
            box("tower_diag",(tx,ty+s*wdt/2,z+0.62),(wdt*1.18,0.05,0.05),M['dark'],rot=(0,math.radians(38),0),parent=root)
    box("tower_platform",(tx,ty,10.55),(1.7,1.7,0.16),M['dark'],bevel=0.03,parent=root)
    cyl("tower_mast",(tx,ty,12.3),0.045,3.4,M['steel'],verts=8,parent=root)
    sphere("tower_light",(tx,ty,14.05),(0.1,0.1,0.1),M['red'],root,seg=10,subdiv=1)
    for i in range(3):
        box("tower_dipole",(tx,ty,11.2+i*0.75),(1.5-i*0.3,0.05,0.05),M['dark'],parent=root)
    _tfp,_tax,_tu,_tv=dish_mesh("tower_dish",(tx+0.8,ty+0.35,9.15),0.8,0.24,42,M['dish'],root,seg=28)
    cyl_between("tower_dish_feed",(tx+0.8,ty+0.35,9.15),_tfp,0.03,M['dark'],root,verts=8)
    sphere("tower_dish_lnb",_tfp,(0.08,0.08,0.08),M['dark'],root,seg=10,subdiv=1)
    # fortification: boarded windows, sandbags under ground-floor windows, camo drape on roof edge
    for i in (0,3,5):
        x=-6.1+i*1.85
        for j in range(3):
            box("window_board",(x,2.74,1.6+j*0.36),(1.12,0.05,0.3),M['wood'],rot=(0,0,math.radians(4 if j%2 else -3)),bevel=0.015,parent=root)
    sandbags(root,-6.9,3.9,3.05,0.42,rows=3)
    box("camo_drape",(-1.5,2.95,5.55),(10.6,1.15,0.07),M['canvas'],rot=(math.radians(38),0,0),bevel=0.02,parent=root)
    box("camo_drape_side",(4.35,-1.2,5.55),(0.07,7.4,1.0),M['canvas'],rot=(0,math.radians(-32),0),bevel=0.02,parent=root)
    antenna(-4.2,0.8,5.85,2.9,root); antenna(0.8,-4.3,5.85,3.6,root)
    # flagpole + team flag front
    cyl("flagpole",(3.6,4.6,4.4),0.055,8.8,M['steel'],verts=12,parent=root)
    sphere("flag_finial",(3.6,4.6,8.9),(0.11,0.11,0.11),M['steel'],root,seg=12,subdiv=1)
    box("flag_base",(3.6,4.6,0.45),(0.85,0.85,0.55),M['concrete_d'],bevel=0.05,parent=root)
    for i in range(6):  # waving flag segments
        box("flag",(3.68+0.31+i*0.62,4.6+math.sin(i*0.9)*0.14,8.25-math.sin(i*0.7)*0.1),
            (0.64,0.045,1.05),M['team'],rot=(0,math.sin(i*0.9)*0.28,0),bevel=0.01,parent=root)
    # sandbag ring + guard post + barriers
    sandbags(root,-7.6,7.6,6.15,0.32,rows=3)
    sandbags(root,-7.6,-7.6,6.15,0.32,rows=1)
    box("guard_post",(6.9,4.9,1.35),(1.7,1.7,2.35),M['concrete'],bevel=0.06,parent=root)
    box("guard_roof",(6.9,4.9,2.68),(2.05,2.05,0.2),M['concrete_d'],bevel=0.04,parent=root)
    for s in (-1,1):
        box("guard_window",(6.9+0.87*s,4.9,1.85),(0.06,0.95,0.7),M['window_dark'],parent=root)
    box("guard_window_f",(6.9,5.78,1.85),(0.95,0.06,0.7),M['window_dark'],parent=root)
    box("guard_stripe",(6.9,5.79,1.15),(1.72,0.05,0.34),M['team'],parent=root)
    for x in (-4.6,-1.5,1.6):
        box("barrier",(x,5.55,0.55),(2.2,0.55,0.85),M['concrete'],bevel=0.07,parent=root)
        box("barrier_stripe",(x,5.85,0.72),(2.2,0.05,0.3),M['team'],parent=root)
    # roof details: AC, vents, antennas, water tank
    for x,y in ((-4.6,-3.2),(-0.5,-3.6),(1.8,-0.5)):
        box("roof_ac",(x,y,6.25),(1.5,1.15,0.75),M['white'],bevel=0.05,parent=root)
        cyl("roof_fan",(x,y,6.66),0.42,0.08,M['dark'],verts=20,parent=root)
    cyl("water_tank",(3.4,-4.1,6.7),0.85,1.6,M['rust'],verts=20,parent=root)
    cone("tank_roof",(3.4,-4.1,7.75),0.95,0.08,0.55,M['rust'],verts=20,parent=root)
    antenna(-6.2,1.8,5.85,3.4,root); antenna(2.6,1.9,5.85,2.6,root)
    # generator + fuel drums + crates side yard
    box("generator",(6.3,-5.6,0.95),(2.6,1.6,1.25),M['armor2'],bevel=0.06,parent=root)
    for i in range(6):
        box("gen_vent",(5.25+i*0.42,-6.43,1.0),(0.26,0.05,0.85),M['dark'],parent=root)
    cyl("gen_exhaust",(7.2,-5.9,1.85),0.07,0.65,M['dark'],verts=10,parent=root)
    for i,(x,y) in enumerate([(4.3,-5.9),(4.95,-5.85),(4.6,-5.2),(-6.8,3.9),(-6.15,3.95)]):
        cyl("drum",(x,y,0.72),0.31,0.9,M['armor'],verts=18,parent=root)
        cyl("drum_rib",(x,y,0.72),0.325,0.08,M['dark'],verts=18,parent=root)
    for i,(x,y,z) in enumerate([(-7.3,2.6,0.62),(-7.25,2.55,1.22),(7.6,1.6,0.62)]):
        box("crate",(x,y,z),(0.95,0.8,0.6),M['wood'],rot=(0,0,random.uniform(-0.1,0.1)),bevel=0.03,parent=root)
    # camo net poles over yard corner
    for x,y in ((-8.0,5.9),(-4.9,5.9),(-8.0,3.2)):
        cyl("net_pole",(x,y,1.6),0.04,3.2,M['dark'],verts=8,parent=root)
    net=box("camo_net",(-6.45,4.55,3.05),(3.3,2.9,0.06),M['canvas'],rot=(math.radians(4),math.radians(-3),0),bevel=0.02,parent=root)
    return root

# ---------- infantry ----------
def soldier_parts(root,ox=0.0,oy=0.0,scale=1.0,pose='stand',rifle=True):
    """Full-kit soldier ~1.8m at offset, facing +Y. Returns rifle Barrel empty or None."""
    g=empty("soldier",(ox,oy,0),root)
    def B(name,loc,dims,m,rot=(0,0,0),bev=0.03):
        return box(name,(loc[0]*scale,loc[1]*scale,loc[2]*scale),
                   (dims[0]*scale,dims[1]*scale,dims[2]*scale),m,rot=rot,bevel=bev*scale,parent=g)
    def S(name,loc,sc,m,seg=20,sub=2):
        if scale<0.99: seg,sub=min(seg,14),0
        return sphere(name,(loc[0]*scale,loc[1]*scale,loc[2]*scale),
                      (sc[0]*scale,sc[1]*scale,sc[2]*scale),m,g,seg=seg,subdiv=sub)
    def C(name,loc,r,d,m,rot=(0,0,0),verts=16):
        return cyl(name,(loc[0]*scale,loc[1]*scale,loc[2]*scale),r*scale,d*scale,m,rot=rot,verts=verts,parent=g)
    kneel = pose=='kneel'
    hip_z = 0.62 if kneel else 0.98
    # legs: boots, shins, knees, thighs (kneel: right knee down)
    for s in (-1,1):
        if kneel and s==1:
            B("boot",(0.17*s,-0.42,0.09),(0.13,0.34,0.16),M['boot'],bev=0.04)
            C("shin",(0.17*s,-0.18,0.16),0.085,0.52,M['uniform'],rot=(math.pi/2.25,0,0))
            S("knee_pad",(0.17*s,0.12,0.13),(0.11,0.11,0.11),M['webbing'],seg=16)
            C("thigh",(0.17*s,0.02,0.42),0.105,0.5,M['uniform'],rot=(math.radians(18),0,0))
        else:
            fwd = 0.16 if kneel else (0.05 if s<0 else -0.05)
            B("boot",(0.16*s,fwd+0.05,0.08),(0.14,0.36,0.15),M['boot'],bev=0.04)
            B("boot_toe",(0.16*s,fwd+0.2,0.06),(0.14,0.14,0.11),M['boot'],bev=0.04)
            for i in range(3):
                B("boot_lace",(0.16*s,fwd+0.02+i*0.07,0.17),(0.1,0.035,0.025),M['dark'],bev=0.008)
            C("shin",(0.16*s,fwd,0.36),0.088,0.5,M['uniform'])
            S("knee_pad",(0.16*s,fwd+0.07,0.58),(0.115,0.09,0.13),M['webbing'],seg=16)
            C("thigh",(0.16*s,fwd*0.4,(hip_z+0.6)/2),0.11,abs(hip_z-0.58)+0.12,M['uniform'],
              rot=(math.radians(-8 if kneel else 3*s),0,0))
        B("cargo_pocket",(0.27*s,0.02,0.78 if not kneel else 0.55),(0.09,0.2,0.24),M['uniform'],bev=0.03)
    B("pelvis",(0,0,hip_z+0.08),(0.4,0.27,0.26),M['uniform'],bev=0.07)
    B("belt",(0,0,hip_z+0.22),(0.43,0.3,0.09),M['webbing'],bev=0.03)
    for i in range(5):  # belt pouches
        a=-0.9+i*0.45
        B("belt_pouch",(math.sin(a)*0.24,math.cos(a)*0.17,hip_z+0.13),(0.13,0.09,0.17),M['webbing'],
          rot=(0,0,-a),bev=0.03)
    torso_z=hip_z+0.52
    S("torso",(0,0,torso_z),(0.27,0.19,0.34),M['uniform'],seg=24)
    # plate carrier front/back + MOLLE rows + mag pouches
    B("plate_front",(0,0.19,torso_z+0.02),(0.42,0.1,0.52),M['webbing'],bev=0.05)
    B("plate_back",(0,-0.2,torso_z+0.02),(0.38,0.09,0.5),M['uniform'],bev=0.05)
    for r in range(4):
        B("molle",(0,0.25,torso_z-0.18+r*0.13),(0.4,0.03,0.05),M['dark'],bev=0.01)
    for i in range(3):
        B("mag_pouch",(-0.14+i*0.14,0.28,torso_z-0.12),(0.12,0.09,0.24),M['webbing'],bev=0.03)
        B("mag_top",(-0.14+i*0.14,0.28,torso_z+0.03),(0.09,0.06,0.09),M['dark'],bev=0.015)
    B("team_patch",(0.13,0.26,torso_z+0.22),(0.16,0.03,0.1),M['team'],bev=0.01)
    B("radio",(-0.17,0.24,torso_z+0.2),(0.11,0.08,0.2),M['dark'],bev=0.025)
    C("radio_antenna",(-0.2,0.22,torso_z+0.55),0.012,0.55,M['dark'],verts=6)
    # backpack + bedroll + canteen + entrenching tool
    B("backpack",(0,-0.315,torso_z+0.0),(0.37,0.17,0.47),M['uniform'],bev=0.07)
    B("pack_flap",(0,-0.4,torso_z+0.16),(0.34,0.04,0.2),M['webbing'],bev=0.02)
    for i in range(2):
        B("pack_strap",(0,-0.41,torso_z-0.1+i*0.18),(0.38,0.025,0.045),M['webbing'],bev=0.01)
    C("bedroll",(0,-0.33,torso_z+0.32),0.085,0.4,M['canvas'],rot=(0,math.pi/2,0),verts=14)
    C("canteen",(0.3,-0.22,hip_z+0.18),0.075,0.2,M['armor'],verts=14)
    B("etool",(-0.3,-0.24,hip_z+0.2),(0.16,0.06,0.34),M['dark'],bev=0.02)
    # shoulders / arms holding rifle forward (or resting)
    sh_z=torso_z+0.3
    for s in (-1,1):
        S("shoulder",(0.3*s,0,sh_z),(0.13,0.13,0.14),M['uniform'],seg=18)
        B("arm_patch",(0.4*s,0.02,sh_z-0.05),(0.05,0.16,0.12),M['team'] if s>0 else M['webbing'],bev=0.015)
        if rifle:
            # upper arm down-forward, forearm forward to handguard/grip
            C("upper_arm",(0.33*s,0.1,sh_z-0.22),0.085,0.42,M['uniform'],rot=(math.radians(38),0,s*math.radians(10)))
            C("elbow_pad",(0.3*s,0.24,sh_z-0.42),0.09,0.14,M['webbing'],rot=(math.radians(38),0,0),verts=14)
            hand_y = 0.62 if s<0 else 0.34   # left hand on handguard, right on grip
            hand_z = sh_z-0.28
            C("forearm",((0.3*s+0.06*s)/1.6, (0.24+hand_y)/2, (sh_z-0.42+hand_z)/2),0.072,0.42,M['uniform'],
              rot=(math.radians(72),0,s*math.radians(16)))
            S("glove",(0.07*s,hand_y,hand_z),(0.075,0.1,0.075),M['boot'],seg=14)
        else:
            C("upper_arm",(0.34*s,0,sh_z-0.24),0.085,0.44,M['uniform'],rot=(0,0,s*math.radians(8)))
            C("forearm",(0.37*s,0.08,sh_z-0.62),0.072,0.4,M['uniform'],rot=(math.radians(24),0,s*math.radians(6)))
            S("glove",(0.38*s,0.18,sh_z-0.82),(0.075,0.1,0.075),M['boot'],seg=14)
    # neck + head + helmet + NVG + goggles + headset
    head_z=sh_z+0.34
    C("neck",(0,0,sh_z+0.14),0.07,0.16,M['skin'],verts=14)
    S("head",(0,0.01,head_z),(0.125,0.135,0.155),M['skin'],seg=24)
    S("jaw",(0,0.05,head_z-0.11),(0.1,0.1,0.09),M['skin'],seg=18)
    B("nose",(0,0.145,head_z-0.01),(0.045,0.05,0.07),M['skin'],bev=0.02)
    for s in (-1,1):
        S("ear",(0.125*s,0,head_z),(0.03,0.045,0.06),M['skin'],seg=12)
        B("headset_cup",(0.15*s,0,head_z+0.01),(0.06,0.13,0.15),M['dark'],bev=0.025)
    B("goggles",(0,0.125,head_z+0.045),(0.24,0.06,0.09),M['glass'],bev=0.03)
    C("goggle_strap",(0,-0.01,head_z+0.05),0.142,0.045,M['dark'],verts=20)
    helm=S("helmet",(0,-0.015,head_z+0.075),(0.165,0.18,0.155),M['uniform'],seg=26)
    C("helmet_rim",(0,-0.01,head_z+0.035),0.175,0.055,M['uniform'],verts=26)
    for i in range(6):  # helmet cover loops / rails
        a=i*math.pi/3
        B("helmet_loop",(math.cos(a)*0.16,math.sin(a)*0.17-0.01,head_z+0.1),(0.05,0.05,0.07),M['webbing'],bev=0.015)
    B("nvg_mount",(0,0.17,head_z+0.13),(0.09,0.07,0.09),M['dark'],bev=0.02)
    for s in (-1,1):
        C("nvg_tube",(0.055*s,0.24,head_z+0.1),0.032,0.16,M['dark'],rot=(math.pi/2.15,0,0),verts=12)
        C("nvg_lens",(0.055*s,0.315,head_z+0.075),0.026,0.03,M['glass'],rot=(math.pi/2.15,0,0),verts=12)
    B("helmet_light",(0.17,0.08,head_z+0.12),(0.06,0.1,0.07),M['dark'],bev=0.02)
    B("team_helmet_patch",(0.165,-0.01,head_z+0.1),(0.025,0.13,0.09),M['team'],bev=0.008)
    if not rifle:
        return None
    # rifle: Barrel empty at receiver, pointing +Y
    bar=empty("Barrel",(0,0.34*scale,(sh_z-0.24)*scale),g)
    def RB(name,loc,dims,m,rot=(0,0,0),bev=0.015):
        return box(name,(loc[0]*scale,loc[1]*scale,loc[2]*scale),
                   (dims[0]*scale,dims[1]*scale,dims[2]*scale),m,rot=rot,bevel=bev*scale,parent=bar)
    def RC(name,loc,r,d,m,rot=(0,0,0),verts=14):
        return cyl(name,(loc[0]*scale,loc[1]*scale,loc[2]*scale),r*scale,d*scale,m,rot=rot,verts=verts,parent=bar)
    RB("receiver",(0,0,0),(0.075,0.52,0.13),M['dark'],bev=0.025)
    RB("stock",(0,-0.42,-0.03),(0.065,0.36,0.15),M['dark'],rot=(math.radians(-6),0,0),bev=0.03)
    RB("butt_pad",(0,-0.61,-0.05),(0.07,0.05,0.19),M['rubber'],bev=0.02)
    RB("pistol_grip",(0,-0.14,-0.16),(0.06,0.09,0.2),M['dark'],rot=(math.radians(18),0,0),bev=0.025)
    RB("trigger_guard",(0,0.02,-0.11),(0.04,0.2,0.05),M['dark'],bev=0.015)
    RB("magazine",(0,0.14,-0.24),(0.06,0.13,0.3),M['steel'],rot=(math.radians(-10),0,0),bev=0.02)
    for i in range(3):
        RB("mag_rib",(0,0.11+i*0.035,-0.16-i*0.09),(0.07,0.14,0.03),M['dark'],rot=(math.radians(-10),0,0),bev=0.008)
    RB("handguard",(0,0.48,0.01),(0.085,0.46,0.11),M['dark'],bev=0.03)
    for i in range(5):
        RB("rail_slot",(0,0.32+i*0.09,0.075),(0.09,0.045,0.03),M['steel'],bev=0.008)
        RB("vent_hole",(0.045,0.32+i*0.09,0.01),(0.012,0.05,0.05),M['rubber'],bev=0.005)
    RC("barrel_tube",(0,0.88,0.02),0.024,0.42,M['steel'],rot=(math.pi/2,0,0))
    RC("muzzle_brake",(0,1.13,0.02),0.038,0.14,M['dark'],rot=(math.pi/2,0,0))
    RC("bore",(0,1.21,0.02),0.02,0.02,M['rubber'],rot=(math.pi/2,0,0),verts=10)
    RB("front_grip",(0,0.55,-0.13),(0.055,0.08,0.18),M['dark'],rot=(math.radians(10),0,0),bev=0.02)
    # optic + laser + light
    RB("optic_mount",(0,0.05,0.11),(0.07,0.22,0.06),M['dark'],bev=0.015)
    RC("optic",(0,0.05,0.19),0.045,0.3,M['dark'],rot=(math.pi/2,0,0),verts=16)
    RC("optic_lens",(0,0.21,0.19),0.038,0.02,M['glass'],rot=(math.pi/2,0,0),verts=14)
    RC("optic_turret",(0,0.05,0.26),0.032,0.06,M['dark'],verts=12)
    RB("laser_box",(0.075,0.42,0.06),(0.06,0.16,0.08),M['dark'],bev=0.02)
    RB("weapon_light",(-0.075,0.55,0.02),(0.06,0.18,0.07),M['dark'],bev=0.02)
    RC("light_lens",(-0.075,0.65,0.02),0.028,0.02,M['glass'],rot=(math.pi/2,0,0),verts=12)
    RB("charging_handle",(0,-0.3,0.05),(0.11,0.07,0.04),M['steel'],bev=0.01)
    RB("ejection_port",(0.042,-0.02,0.02),(0.012,0.16,0.07),M['steel'],bev=0.005)
    # sling
    C("sling",(0.16,0.25,sh_z-0.35),0.018,0.85,M['webbing'],rot=(math.radians(52),0,math.radians(24)),verts=8)
    return bar

def soldier():
    clear(); root=empty("soldier",(0,0,0))
    soldier_parts(root)
    return root

def mortar_team():
    clear(); root=empty("mortar_team",(0,0,0))
    # baseplate + bipod + tube (Barrel high elevation)
    cyl("baseplate",(0,0.1,0.07),0.42,0.09,M['dark'],verts=26,parent=root)
    for k in range(10):
        a=k*math.pi/5
        box("baseplate_rib",(math.cos(a)*0.3,0.1+math.sin(a)*0.3,0.13),(0.3,0.07,0.05),M['steel'],rot=(0,0,a),parent=root)
    cyl("base_socket",(0,0.1,0.18),0.11,0.16,M['steel'],verts=14,parent=root)
    bar=empty("Barrel",(0,0.1,0.24),root)
    bar.rotation_euler=(math.radians(58),0,0)  # tube +Y rotated up: muzzle high, forward
    cyl("mortar_tube",(0,0.68,0),0.088,1.5,M['armor'],rot=(math.pi/2,0,0),verts=20,parent=bar)
    cyl("muzzle_ring",(0,1.45,0),0.105,0.11,M['dark'],rot=(math.pi/2,0,0),verts=18,parent=bar)
    cyl("bore",(0,1.51,0),0.072,0.03,M['rubber'],rot=(math.pi/2,0,0),verts=16,parent=bar)
    for i in range(4):
        cyl("tube_ring",(0,0.3+i*0.32,0),0.096,0.05,M['dark'],rot=(math.pi/2,0,0),verts=18,parent=bar)
    cyl("breech",(0,-0.08,0),0.1,0.22,M['dark'],rot=(math.pi/2,0,0),verts=16,parent=bar)
    # bipod legs + traversing mechanism + sight
    for s in (-1,1):
        cyl("bipod_leg",(0.42*s,0.62,0.42),0.035,1.05,M['steel'],rot=(math.radians(24),0,s*math.radians(38)),verts=10,parent=root)
        cyl("bipod_foot",(0.78*s,0.78,0.05),0.13,0.06,M['dark'],verts=14,parent=root)
        cyl("leg_lock",(0.55*s,0.68,0.62),0.055,0.12,M['dark'],rot=(0,math.pi/2,0),verts=10,parent=root)
    box("traverse",(0,0.52,0.78),(0.42,0.22,0.2),M['dark'],bevel=0.04,parent=root)
    cyl("handwheel",(0.34,0.52,0.78),0.13,0.05,M['steel'],rot=(0,math.pi/2,0),verts=16,parent=root)
    for k in range(4):
        a=k*math.pi/2
        box("handwheel_spoke",(0.37,0.52+math.cos(a)*0.09,0.78+math.sin(a)*0.09),(0.03,0.2,0.035),M['steel'],rot=(a,0,0),parent=root)
    box("sight_unit",(-0.3,0.45,0.95),(0.16,0.22,0.2),M['dark'],bevel=0.03,parent=root)
    cyl("sight_optic",(-0.3,0.58,1.02),0.04,0.16,M['glass'],rot=(math.pi/2,0,0),verts=12,parent=root)
    box("team_stripe_tube",(0,0.28,0.62),(0.2,0.06,0.3),M['team'],rot=(math.radians(58),0,0),parent=root)
    # ammo: crates + bombs ready
    for i,(x,y) in enumerate([(-1.75,-1.05),(1.8,-1.15),(-1.85,0.35)]):
        box("ammo_crate",(x,y,0.28),(0.78,0.62,0.5),M['wood'],rot=(0,0,random.uniform(-0.12,0.12)),bevel=0.03,parent=root)
        box("crate_lid",(x,y,0.56),(0.82,0.66,0.08),M['wood'],bevel=0.02,parent=root)
        box("crate_strap",(x,y,0.32),(0.82,0.12,0.54),M['dark'],parent=root)
    def bomb(x,y,z,tilt=0.0):
        cyl("mortar_bomb",(x,y,z),0.062,0.34,M['armor2'],rot=(tilt,0,0),verts=16,parent=root)
        cone("bomb_nose",(x,y+math.sin(tilt)*0.22,z+0.24),0.062,0.015,0.16,M['dark'],rot=(tilt,0,0),verts=16,parent=root)
        cyl("bomb_fuze",(x,y+math.sin(tilt)*0.3,z+0.34),0.025,0.07,M['steel'],rot=(tilt,0,0),verts=10,parent=root)
        for f in range(6):
            a=f*math.pi/3
            box("bomb_fin",(x+math.cos(a)*0.07,y+math.sin(a)*0.07,z-0.17),(0.02,0.09,0.13),M['dark'],rot=(0,0,a),parent=root)
        cyl("bomb_band",(x,y,z+0.08),0.066,0.05,M['team'],rot=(tilt,0,0),verts=16,parent=root)
    for i in range(5):
        bomb(-0.55+i*0.24,-1.3,0.3)
    bomb(0.72,0.15,0.32,tilt=0.35)
    bomb(0.95,-0.15,0.3)
    # two crew: gunner kneeling left, loader kneeling right holding bomb pose (rifle slung = no rifle)
    soldier_parts(root,ox=-1.18,oy=-0.42,scale=0.97,pose='kneel',rifle=False)
    soldier_parts(root,ox=1.18,oy=-0.48,scale=0.97,pose='kneel',rifle=False)
    # sandbag arc front
    for row in range(2):
        for i in range(9):
            a=math.radians(-55+i*13.75)
            sphere("sandbag",(math.sin(a)*2.0,0.3+math.cos(a)*1.8,0.17+row*0.27),(0.3,0.2,0.155),
                   M['sand'],root,seg=12,subdiv=0,jitter=0.02)
    return root

BUILDERS=[("fighter",fighter),("bomber",bomber),("drone",drone),("loitering",loitering),
          ("supply_truck",supply_truck),("command",command),("minelayer",minelayer),
          ("ew_vehicle",ew_vehicle),("radar",radar),("hq",hq),
          ("soldier",soldier),("mortar_team",mortar_team)]

def export(name):
    bpy.ops.object.select_all(action='SELECT')
    path=os.path.join(OUT,name+".glb")
    bpy.ops.export_scene.gltf(filepath=path,export_format='GLB',export_apply=True,
                              export_yup=True,export_materials='EXPORT')
    dg=bpy.context.evaluated_depsgraph_get(); tris=0
    for o in bpy.context.scene.objects:
        if o.type=='MESH':
            me=o.evaluated_get(dg).to_mesh()
            me.calc_loop_triangles(); tris+=len(me.loop_triangles)
    print(f"RESULT {name} tris={tris} size={os.path.getsize(path)}")
    return tris

mats()
_only=sys.argv[sys.argv.index('--')+1:] if '--' in sys.argv else []
for name,fn in BUILDERS:
    if _only and name not in _only: continue
    fn(); export(name)
print("ALL_DONE")
