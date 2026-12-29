"""Salle d'écrans éclairée : lumière précalculée (bake Cycles) pour public/salle/.

    python3 scripts/bake-salle.py                 # bake complet (2048 + 6 x 1024), export, rendus
    python3 scripts/bake-salle.py --res 512 --screen-res 256 --samples 32   # essai rapide
    python3 scripts/bake-salle.py --renders-only  # rendus de contrôle depuis les fichiers déjà bakés

Entrée : public/salle/salle.glb (Blender, Draco), inchangé.
Sorties :
  public/salle/salle-baked.glb        6 écrans déjà placés (tous les 60°), déjà en miroir, Draco, sans normales.
                                      Murs et sol : UV de lightmap en TEXCOORD_0. Cadres : lumière dans les sommets
                                      (_LM_BASE, _LM_SA = écrans 1-3, _LM_SB = écrans 4-6). Échelles dans les extras
                                      (userData.lmBase / lmScreen) ; userData.lightmap = "texture" ou "vertex".
  public/salle/lightmap.webp          anneau du plafond + LED, écrans éteints (RGB, 2048, sRGB)
  public/salle/lightmap-screens.webp  lumière de chaque écran seul (gris, 3 x 2 cases de 1024, écran 1 en haut à gauche)
  /home/user/renders/salle-*.png      rendus de contrôle (émulation du shader de Room3D.tsx)

Ce que fait le script :
  1. décode le glb Draco (décodeur Draco de three, via Node : le module bpy n'a pas Draco) ;
  2. reproduit sixScreens() de Room3D.tsx (5 écrans à 66° -> 6 écrans tous les 60°, le 6e copie du 5e),
     puis le miroir horizontal que le site appliquait (scale x = -1) : la salle est bakée et exportée
     déjà en miroir, le site n'a plus à la retourner (l'UV des écrans est remise à l'endroit) ;
  3. bake Cycles CPU, lumière diffuse seule (directe + indirecte, sans la couleur des surfaces) :
     - lightmap.webp : anneau du plafond blanc chaud + LED lime, écrans éteints ;
     - lightmap-screens.webp : un bake par écran (écran blanc uniforme, qui n'éclaire que côté salle),
       pour que le site dose chaque écran (de face, voisins assombris, filtre) et le teinte avec la
       couleur moyenne de sa capture : changer une capture ne demande pas de nouveau bake ;
     - cadres : les mêmes 7 bakes dans les sommets (lissés), plus fins qu'une lightmap pour ces biseaux ;
  4. exporte le glb sans normales (tout est en MeshBasicMaterial sur le site) puis le compresse en Draco (Node) ;
  5. rend 3 images de contrôle qui reproduisent le shader du site (mêmes textures 8 bits, même brouillard,
     même reflet flou dans le sol), depuis la place du visiteur.

Réglages du rendu : SITE / REFL_* ci-dessous = LOOK dans src/components/Room3D.tsx (à garder identiques).
Durée sur 4 cœurs : environ 10 min (2048 / 1024, 96 échantillons).

Dépendances : bpy (pip, Blender 5.x), numpy, Pillow, Node + node_modules du repo (three, sharp).
"""

import argparse
import json
import math
import os
import subprocess
import sys
import tempfile
import time

import numpy as np
from PIL import Image

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
SALLE = os.path.join(ROOT, "public", "salle")
RENDERS = "/home/user/renders"
TMP = os.path.join(tempfile.gettempdir(), "bake-salle")

# Images des écrans, dans l'ordre de src/data/projects.ts (image ?? dessin.svg).
SCREEN_IMAGES = [
    "projets/kelthen/accueil.webp",
    "projets/nbw/accueil.webp",
    "projets/fraul/walk.webp",
    "projets/studio-nala/reservation.webp",
    "projets/mamashop/connexion.webp",
    "projets/abo/dessin.svg",
]

BLENDER_STEP = 66
STEP_DEG = 60
SETS = ["screen", "glass", "frame", "led_top", "led_bottom"]
TEX_STATIC = ["room_walls", "floor"]
FRAMES = [f"frame_0{n}" for n in range(1, 7)]
STATIC = TEX_STATIC + FRAMES

# Matières du bake (valeurs linéaires)
ALBEDO = 0.10            # graphite mat (rebonds)
RING_COLOR = "#ffd9b0"   # anneau du plafond, blanc chaud
RING_STRENGTH = 8.0
LED_COLOR = "#d4ff3a"    # LED lime
LED_STRENGTH = 1.5
FLOOR_RING_STRENGTH = 0.5
SCREEN_STRENGTH = 1.0    # écran blanc uniforme ; le site multiplie par la couleur moyenne de la capture

# Shader du site (à garder identique à Room3D.tsx) : utilisé par les rendus de contrôle.
SITE = {
    "wall_albedo": 0.10,
    "frame_albedo": 0.11,
    "floor_albedo": 0.08,
    "base_gain": 1.8,
    "screen_gain": 3.0,
    "floor_opacity": 0.86,
    "refl_strength": 0.42,
    "led": 0.55,
    "floor_rings": 0.14,
    "ring": 0.62,
    "fog": ("#0a0b0a", 5.0, 11.0),
}
REFL_FADE = (-1.7, -0.45)  # le reflet s'efface en s'éloignant du sol (y miroir, en m)
REFL_BLUR = 3.5            # biais de mipmap du reflet (sol légèrement rugueux)


# ----------------------------------------------------------------- Node (Draco, sharp)

NODE_COMMON = r"""
const fs = require("fs");
const path = require("path");
const root = process.argv[2];
const loadEm = (file) => {
  const mod = { exports: {} };
  new Function("module", "exports", "require", "__filename", "__dirname", fs.readFileSync(file, "utf8"))(mod, mod.exports, require, file, path.dirname(file));
  return mod.exports;
};
const dracoDir = path.join(root, "node_modules/three/examples/jsm/libs/draco");
function readGlb(buf) {
  const jl = buf.readUInt32LE(12);
  const json = JSON.parse(buf.slice(20, 20 + jl).toString());
  const bo = 20 + jl;
  const bl = buf.readUInt32LE(bo);
  return { json, bin: buf.slice(bo + 8, bo + 8 + bl) };
}
function writeGlb(json, bin) {
  let js = Buffer.from(JSON.stringify(json));
  js = Buffer.concat([js, Buffer.alloc((4 - (js.length % 4)) % 4, 0x20)]);
  bin = Buffer.concat([bin, Buffer.alloc((4 - (bin.length % 4)) % 4)]);
  const h = Buffer.alloc(12); h.writeUInt32LE(0x46546c67, 0); h.writeUInt32LE(2, 4); h.writeUInt32LE(28 + js.length + bin.length, 8);
  const c1 = Buffer.alloc(8); c1.writeUInt32LE(js.length, 0); c1.writeUInt32LE(0x4e4f534a, 4);
  const c2 = Buffer.alloc(8); c2.writeUInt32LE(bin.length, 0); c2.writeUInt32LE(0x004e4942, 4);
  return Buffer.concat([h, c1, js, c2, bin]);
}
function packer() {
  const chunks = []; let off = 0; const views = [];
  return {
    views, chunks, get length() { return off; },
    push(u8, target) {
      const b = Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength);
      const v = { buffer: 0, byteOffset: off, byteLength: b.length }; if (target) v.target = target;
      views.push(v); chunks.push(b); off += b.length;
      const p = (4 - (off % 4)) % 4; if (p) { chunks.push(Buffer.alloc(p)); off += p; }
      return views.length - 1;
    },
  };
}
"""

NODE_DECODE = NODE_COMMON + r"""
const [src, dst] = process.argv.slice(3);
loadEm(path.join(dracoDir, "draco_decoder.js"))().then((d) => {
  const { json, bin } = readGlb(fs.readFileSync(src));
  const pk = packer(); const accs = [];
  for (const mesh of json.meshes) for (const prim of mesh.primitives) {
    const ext = prim.extensions && prim.extensions.KHR_draco_mesh_compression;
    if (!ext) throw new Error("primitive sans Draco");
    const bv = json.bufferViews[ext.bufferView];
    const data = new Int8Array(bin.buffer, bin.byteOffset + (bv.byteOffset || 0), bv.byteLength);
    const dec = new d.Decoder(); const buffer = new d.DecoderBuffer(); buffer.Init(data, data.length);
    const m = new d.Mesh(); const st = dec.DecodeBufferToMesh(buffer, m); if (!st.ok()) throw new Error(st.error_msg());
    const nf = m.num_faces(), np = m.num_points();
    const idx = new Uint32Array(nf * 3); const ia = new d.DracoInt32Array();
    for (let f = 0; f < nf; f++) { dec.GetFaceFromMesh(m, f, ia); for (let k = 0; k < 3; k++) idx[f * 3 + k] = ia.GetValue(k); }
    const attrs = {};
    for (const [name, id] of Object.entries(ext.attributes)) {
      const att = dec.GetAttributeByUniqueId(m, id); const nc = att.num_components();
      const fa = new d.DracoFloat32Array(); dec.GetAttributeFloatForAllPoints(m, att, fa);
      const arr = new Float32Array(np * nc); for (let i = 0; i < arr.length; i++) arr[i] = fa.GetValue(i);
      const acc = { bufferView: pk.push(arr, 34962), componentType: 5126, count: np, type: nc === 3 ? "VEC3" : "VEC2" };
      if (name === "POSITION") {
        const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
        for (let i = 0; i < np; i++) for (let k = 0; k < 3; k++) { const v = arr[i * 3 + k]; mn[k] = Math.min(mn[k], v); mx[k] = Math.max(mx[k], v); }
        acc.min = mn; acc.max = mx;
      }
      accs.push(acc); attrs[name] = accs.length - 1;
    }
    accs.push({ bufferView: pk.push(idx, 34963), componentType: 5125, count: idx.length, type: "SCALAR" });
    prim.attributes = attrs; prim.indices = accs.length - 1; delete prim.extensions;
  }
  json.accessors = accs; json.bufferViews = pk.views; json.buffers = [{ byteLength: pk.length }];
  json.extensionsUsed = (json.extensionsUsed || []).filter((e) => e !== "KHR_draco_mesh_compression");
  if (!json.extensionsUsed.length) delete json.extensionsUsed;
  delete json.extensionsRequired;
  fs.writeFileSync(dst, writeGlb(json, Buffer.concat(pk.chunks)));
});
"""

NODE_ENCODE = NODE_COMMON + r"""
const [src, dst] = process.argv.slice(3);
const QUANT = { POSITION: 14, TEXCOORD_0: 12, NORMAL: 10 };
const semantic = (e, name) => ({ POSITION: e.POSITION, NORMAL: e.NORMAL, TEXCOORD_0: e.TEX_COORD }[name] ?? (name.startsWith("_") ? e.GENERIC : undefined));
// l'ancien module Emscripten de l'encodeur a un faux .then : on l'attend par rappel, sans Promise
const encoderReady = new Promise((res) => loadEm(path.join(dracoDir, "draco_encoder.js"))().then((m) => { delete m.then; res(m); }));
Promise.all([encoderReady, loadEm(path.join(dracoDir, "draco_decoder.js"))()]).then(([e, d]) => {
  const { json, bin } = readGlb(fs.readFileSync(src));
  const read = (ai) => {
    const a = json.accessors[ai]; const bv = json.bufferViews[a.bufferView];
    const n = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 }[a.type];
    const C = { 5126: Float32Array, 5125: Uint32Array, 5123: Uint16Array, 5121: Uint8Array }[a.componentType];
    const start = bin.byteOffset + (bv.byteOffset || 0) + (a.byteOffset || 0);
    const copy = new Uint8Array(a.count * n * C.BYTES_PER_ELEMENT);
    copy.set(new Uint8Array(bin.buffer, start, copy.length));
    return { arr: new C(copy.buffer), n, count: a.count };
  };
  const pk = packer(); const accs = [];
  for (const mesh of json.meshes) for (const prim of mesh.primitives) {
    const builder = new e.MeshBuilder(); const dm = new e.Mesh();
    const ind = read(prim.indices); const idx = Uint32Array.from(ind.arr);
    builder.AddFacesToMesh(dm, idx.length / 3, idx);
    const ids = {}; const types = {};
    for (const [name, ai] of Object.entries(prim.attributes)) {
      const r = read(ai); const sem = semantic(e, name);
      if (sem === undefined) throw new Error("attribut non géré " + name);
      ids[name] = builder.AddFloatAttributeToMesh(dm, sem, r.count, r.n, Float32Array.from(r.arr)); types[name] = r.n;
    }
    const enc = new e.Encoder();
    enc.SetEncodingMethod(e.MESH_EDGEBREAKER_ENCODING);
    enc.SetSpeedOptions(3, 3);
    for (const name of Object.keys(ids)) enc.SetAttributeQuantization(semantic(e, name), QUANT[name] ?? 10);
    const out = new e.DracoInt8Array(); const len = enc.EncodeMeshToDracoBuffer(dm, out);
    if (!len) throw new Error("échec Draco " + mesh.name);
    const bytes = new Int8Array(len); for (let i = 0; i < len; i++) bytes[i] = out.GetValue(i);
    // relecture : nombre de points après Draco et bornes des positions
    const dec = new d.Decoder(); const db = new d.DecoderBuffer(); db.Init(bytes, len);
    const m = new d.Mesh(); const st = dec.DecodeBufferToMesh(db, m); if (!st.ok()) throw new Error(st.error_msg());
    const np = m.num_points();
    const attrs = {};
    for (const [name, id] of Object.entries(ids)) {
      const acc = { componentType: 5126, count: np, type: { 2: "VEC2", 3: "VEC3", 4: "VEC4" }[types[name]] };
      if (name === "POSITION") {
        const fa = new d.DracoFloat32Array(); dec.GetAttributeFloatForAllPoints(m, dec.GetAttributeByUniqueId(m, id), fa);
        const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
        for (let i = 0; i < np; i++) for (let k = 0; k < 3; k++) { const v = fa.GetValue(i * 3 + k); mn[k] = Math.min(mn[k], v); mx[k] = Math.max(mx[k], v); }
        acc.min = mn; acc.max = mx;
      }
      accs.push(acc); attrs[name] = accs.length - 1;
    }
    accs.push({ componentType: np > 65535 ? 5125 : 5123, count: m.num_faces() * 3, type: "SCALAR" });
    prim.indices = accs.length - 1; prim.attributes = attrs;
    prim.extensions = { KHR_draco_mesh_compression: { bufferView: pk.push(new Uint8Array(bytes.buffer)), attributes: ids } };
  }
  json.accessors = accs; json.bufferViews = pk.views; json.buffers = [{ byteLength: pk.length }];
  const used = new Set(json.extensionsUsed || []); used.add("KHR_draco_mesh_compression");
  json.extensionsUsed = [...used]; json.extensionsRequired = ["KHR_draco_mesh_compression"];
  fs.writeFileSync(dst, writeGlb(json, Buffer.concat(pk.chunks)));
});
"""

NODE_SHARP = r"""
const path = require("path");
const sharp = require(path.join(process.argv[2], "node_modules/sharp"));
const [mode, src, dst, q] = process.argv.slice(3);
(async () => {
  if (mode === "svg") {
    // comme onDark() dans Room3D.tsx : dessin posé sur le fond sombre des écrans
    const bg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="840"><defs><radialGradient id="g" cx="640" cy="0" r="900" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#1c2410"/><stop offset="1" stop-color="#10120e"/></radialGradient></defs><rect width="1280" height="840" fill="url(#g)"/></svg>`);
    const art = await sharp(src, { density: 220 }).resize(1152, 756, { fit: "fill" }).png().toBuffer();
    await sharp(bg).composite([{ input: art, left: 64, top: 42 }]).png().toFile(dst);
  } else if (mode === "webp") {
    await sharp(src).webp({ quality: Number(q), effort: 6, smartSubsample: true }).toFile(dst);
  } else if (mode === "webp-gray") {
    await sharp(src).greyscale().webp({ quality: Number(q), effort: 6 }).toFile(dst);
  } else if (mode === "png") {
    await sharp(src).png().toFile(dst);
  }
})().catch((e) => { console.error(e); process.exit(1); });
"""


def node(script, *args):
    os.makedirs(TMP, exist_ok=True)
    f = os.path.join(TMP, "tool.cjs")
    with open(f, "w") as fh:
        fh.write(script)
    subprocess.run(["node", f, ROOT, *map(str, args)], check=True, cwd=ROOT)


# ----------------------------------------------------------------- couleurs

def srgb_to_lin(c):
    c = np.asarray(c, dtype=np.float64)
    return np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4)


def lin_to_srgb(c):
    c = np.clip(np.asarray(c, dtype=np.float64), 0, 1)
    return np.where(c <= 0.0031308, c * 12.92, 1.055 * c ** (1 / 2.4) - 0.055)


def hex_lin(h):
    h = h.lstrip("#")
    return tuple(float(x) for x in srgb_to_lin([int(h[i:i + 2], 16) / 255 for i in (0, 2, 4)]))


# ----------------------------------------------------------------- flou masqué (débruitage)

def blur(img, mask, sigma):
    """Flou gaussien séparable limité aux texels couverts (mask), pour lisser le bruit du bake."""
    r = max(1, int(math.ceil(sigma * 2.5)))
    k = np.exp(-0.5 * (np.arange(-r, r + 1) / sigma) ** 2)
    k /= k.sum()

    def conv(a, axis):
        out = np.zeros_like(a)
        pad = [(0, 0)] * a.ndim
        pad[axis] = (r, r)
        p = np.pad(a, pad, mode="edge")
        n = a.shape[axis]
        for i, w in enumerate(k):
            sl = [slice(None)] * a.ndim
            sl[axis] = slice(i, i + n)
            out += w * p[tuple(sl)]
        return out

    m = mask[..., None] if img.ndim == 3 else mask
    num = conv(conv(img * m, 0), 1)
    den = conv(conv(m.astype(np.float64), 0), 1)
    res = np.where(den > 1e-4, num / np.maximum(den, 1e-4), img)
    return np.where(m > 0, res, img)


# ----------------------------------------------------------------- Blender

def blender_scene(plain_glb, screen_pngs):
    import bpy

    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=plain_glb)
    objs = {o.name: o for o in bpy.data.objects}

    # --- sixScreens() de Room3D.tsx : rotation autour de l'axe vertical (Y glTF = Z Blender, même sens)
    for s in SETS:
        base = objs[f"{s}_05"]
        for n in range(1, 7):
            name = f"{s}_0{n}"
            src = n if n <= 5 else 5
            if name not in objs:
                o = base.copy()
                o.data = base.data.copy()
                o.name = name
                bpy.context.scene.collection.objects.link(o)
                objs[name] = o
            objs[name].rotation_mode = "XYZ"  # l'import glTF met les objets en quaternions
            objs[name].rotation_euler = (0, 0, math.radians((n - 1) * STEP_DEG - (src - 1) * BLENDER_STEP))

    bpy.ops.object.select_all(action="SELECT")
    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)

    # --- miroir horizontal du site (scale x = -1) appliqué à la géométrie, après la rotation
    for o in bpy.context.selected_objects:
        o.scale.x *= -1
    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)

    # écrans : l'image se retrouve inversée par le miroir, on remet l'UV à l'endroit
    for n in range(1, 7):
        me = objs[f"screen_0{n}"].data
        for d in me.uv_layers[0].data:
            d.uv.x = 1.0 - d.uv.x

    # --- UV de lightmap (murs et sol) : une seule couche, exportée en TEXCOORD_0.
    # Projection faite à la main : sol et plafond à plat, mur déroulé en 4 quarts de cylindre.
    import bmesh

    for name in TEX_STATIC:
        me = objs[name].data
        while me.uv_layers:
            me.uv_layers.remove(me.uv_layers[0])
        me.uv_layers.new(name="lightmap")
        bm = bmesh.new()
        bm.from_mesh(me)
        uv = bm.loops.layers.uv.active
        for f in bm.faces:
            c = f.calc_center_median()
            if name == "floor":
                for lp in f.loops:
                    lp[uv].uv = (lp.vert.co.x * 1.25, lp.vert.co.y * 1.25)
            elif c.z > 4.15:  # plafond : presque jamais vu, peu de texels
                for lp in f.loops:
                    lp[uv].uv = (40 + lp.vert.co.x * 0.4, lp.vert.co.y * 0.4)
            else:
                th0 = math.atan2(c.y, c.x)
                quarter = int(((th0 + math.pi) / (math.pi / 2))) % 4
                base = -math.pi + quarter * math.pi / 2
                for lp in f.loops:
                    th = math.atan2(lp.vert.co.y, lp.vert.co.x)
                    while th - th0 > math.pi:
                        th -= 2 * math.pi
                    while th0 - th > math.pi:
                        th += 2 * math.pi
                    lp[uv].uv = (100 + quarter * 20 + (th - base) * 6.0, lp.vert.co.z)
        bm.to_mesh(me)
        bm.free()

    bpy.ops.object.select_all(action="DESELECT")
    for name in TEX_STATIC:
        objs[name].select_set(True)
    bpy.context.view_layer.objects.active = objs["floor"]
    bpy.ops.object.mode_set(mode="EDIT")
    bpy.ops.mesh.select_all(action="SELECT")
    bpy.ops.uv.select_all(action="SELECT")
    bpy.ops.uv.pack_islands(rotate=True, margin_method="FRACTION", margin=0.008, shape_method="CONCAVE", scale=True)
    bpy.ops.object.mode_set(mode="OBJECT")

    # cadres : lumière bakée dans les sommets (10 000 sommets chacun, plus fin qu'une lightmap ici)
    for name in FRAMES:
        me = objs[name].data
        while me.uv_layers:
            me.uv_layers.remove(me.uv_layers[0])
        a = me.color_attributes.new("bake", "FLOAT_COLOR", "POINT")
        me.color_attributes.active_color = a

    # --- matières du bake
    def mat(name):
        m = bpy.data.materials.new(name)
        m.use_nodes = True
        m.node_tree.nodes.clear()
        return m

    def link(m, a, b):
        m.node_tree.links.new(a, b)

    graphite = mat("graphite")
    nt = graphite.node_tree
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    dif = nt.nodes.new("ShaderNodeBsdfDiffuse")
    dif.inputs["Color"].default_value = (ALBEDO, ALBEDO, ALBEDO, 1)
    link(graphite, dif.outputs[0], out.inputs[0])
    lm_node = nt.nodes.new("ShaderNodeTexImage")
    lm_node.name = "bake_target"
    nt.nodes.active = lm_node
    for name in STATIC:
        o = objs[name]
        o.data.materials.clear()
        o.data.materials.append(graphite)

    emitters = {}

    def emissive(name, color, strength, objects, front_only=False):
        m = mat(name)
        nt = m.node_tree
        out = nt.nodes.new("ShaderNodeOutputMaterial")
        em = nt.nodes.new("ShaderNodeEmission")
        em.inputs["Color"].default_value = (*color, 1)
        em.inputs["Strength"].default_value = strength
        dif = nt.nodes.new("ShaderNodeBsdfDiffuse")
        dif.inputs["Color"].default_value = (0.005, 0.005, 0.005, 1)
        add = nt.nodes.new("ShaderNodeAddShader")
        shader = em.outputs[0]
        if front_only:
            # un écran n'éclaire que la salle (pas le cadre ni le mur derrière lui)
            geo = nt.nodes.new("ShaderNodeNewGeometry")
            sep = nt.nodes.new("ShaderNodeSeparateXYZ")
            comb = nt.nodes.new("ShaderNodeCombineXYZ")
            link(m, geo.outputs["Position"], sep.inputs[0])
            link(m, sep.outputs[0], comb.inputs[0])
            link(m, sep.outputs[1], comb.inputs[1])
            dot = nt.nodes.new("ShaderNodeVectorMath")
            dot.operation = "DOT_PRODUCT"
            link(m, geo.outputs["Incoming"], dot.inputs[0])
            link(m, comb.outputs[0], dot.inputs[1])
            lt = nt.nodes.new("ShaderNodeMath")
            lt.operation = "LESS_THAN"
            lt.inputs[1].default_value = 0.0
            link(m, dot.outputs["Value"], lt.inputs[0])
            mix = nt.nodes.new("ShaderNodeMixShader")
            link(m, lt.outputs[0], mix.inputs[0])
            blk = nt.nodes.new("ShaderNodeEmission")
            blk.inputs["Strength"].default_value = 0
            link(m, blk.outputs[0], mix.inputs[1])
            link(m, em.outputs[0], mix.inputs[2])
            shader = mix.outputs[0]
        link(m, shader, add.inputs[0])
        link(m, dif.outputs[0], add.inputs[1])
        link(m, add.outputs[0], out.inputs[0])
        for o in objects:
            o.data.materials.clear()
            o.data.materials.append(m)
        emitters[name] = (em, strength)
        return m

    emissive("ceiling_warm", hex_lin(RING_COLOR), RING_STRENGTH, [objs["ceiling_ring"]])
    emissive("lime_emissive", hex_lin(LED_COLOR), LED_STRENGTH,
             [objs[f"led_{p}_0{n}"] for p in ("top", "bottom") for n in range(1, 7)])
    emissive("lime_floor", hex_lin(LED_COLOR), FLOOR_RING_STRENGTH, [objs["floor_rings"]])
    for n in range(1, 7):
        emissive(f"screen_slot_0{n}", (1, 1, 1), SCREEN_STRENGTH, [objs[f"screen_0{n}"]], front_only=True)
    for n in range(1, 7):
        objs[f"glass_0{n}"].hide_render = True  # vitre presque invisible : pas d'ombre

    sc = bpy.context.scene
    sc.render.engine = "CYCLES"
    sc.cycles.device = "CPU"
    sc.world = bpy.data.worlds.new("noir")
    sc.world.use_nodes = True
    sc.world.node_tree.nodes["Background"].inputs[0].default_value = (0, 0, 0, 1)
    return objs, emitters, lm_node


def bake(objs, emitters, lm_node, res, screen_res, samples):
    import bpy

    sc = bpy.context.scene
    sc.cycles.samples = samples
    sc.cycles.use_denoising = False
    sc.cycles.max_bounces = 4
    sc.cycles.diffuse_bounces = 3
    sc.render.bake.use_pass_direct = True
    sc.render.bake.use_pass_indirect = True
    sc.render.bake.use_pass_color = False
    sc.render.bake.margin = 6
    sc.render.bake.margin_type = "EXTEND"

    def select(names):
        bpy.ops.object.select_all(action="DESELECT")
        for name in names:
            objs[name].select_set(True)
        bpy.context.view_layer.objects.active = objs[names[0]]

    def set_on(names):
        for k, (em, strength) in emitters.items():
            em.inputs["Strength"].default_value = strength if k in names else 0.0

    def run_tex(label, size, on):
        img = bpy.data.images.new(label, size, size, alpha=True, float_buffer=True)
        img.generated_color = (0, 0, 0, 0)
        lm_node.image = img
        set_on(on)
        select(TEX_STATIC)
        t = time.time()
        bpy.ops.object.bake(type="DIFFUSE", pass_filter={"DIRECT", "INDIRECT"}, margin=6, use_clear=True, target="IMAGE_TEXTURES")
        px = np.empty(size * size * 4, dtype=np.float32)
        img.pixels.foreach_get(px)
        px = px.reshape(size, size, 4)[::-1]  # rangée 0 = haut de l'image (convention glTF)
        print(f"  bake {label} {size}px {samples} éch. : {time.time() - t:.0f} s", flush=True)
        return px[..., :3].astype(np.float64), (px[..., 3] > 0.5).astype(np.float64)

    def run_vtx(label, on):
        set_on(on)
        select(FRAMES)
        t = time.time()
        bpy.ops.object.bake(type="DIFFUSE", pass_filter={"DIRECT", "INDIRECT"}, target="VERTEX_COLORS")
        out = {}
        for name in FRAMES:
            me = objs[name].data
            a = me.color_attributes["bake"]
            c = np.empty(len(a.data) * 4, dtype=np.float32)
            a.data.foreach_get("color", c)
            out[name] = smooth_vertices(me, c.reshape(-1, 4)[:, :3].astype(np.float64))
        print(f"  bake {label} (sommets des cadres) : {time.time() - t:.0f} s", flush=True)
        return out

    lights = {"ceiling_warm", "lime_emissive", "lime_floor"}
    base, mask = run_tex("base", res, lights)
    runs = [run_tex(f"screen{n}", screen_res, {f"screen_slot_0{n}"}) for n in range(1, 7)]
    vbase = run_vtx("base", lights)
    vscreens = [run_vtx(f"screen{n}", {f"screen_slot_0{n}"}) for n in range(1, 7)]
    return base, mask, [r[0] for r in runs], runs[0][1], vbase, vscreens


def smooth_vertices(me, col, iterations=2):
    """Moyenne avec les sommets voisins : enlève le bruit du bake par sommet."""
    ev = np.empty(len(me.edges) * 2, dtype=np.int64)
    me.edges.foreach_get("vertices", ev)
    ev = ev.reshape(-1, 2)
    n = len(me.vertices)
    for _ in range(iterations):
        acc = col.copy()
        cnt = np.ones(n)
        np.add.at(acc, ev[:, 0], col[ev[:, 1]])
        np.add.at(acc, ev[:, 1], col[ev[:, 0]])
        np.add.at(cnt, ev[:, 0], 1)
        np.add.at(cnt, ev[:, 1], 1)
        col = acc / cnt[:, None]
    return col


def encode_maps(objs, base, mask, screens, smask, vbase, vscreens, res, screen_res):
    """Débruitage, mise à l'échelle puis encodage 8 bits sRGB (le site lit les textures en sRGB -> linéaire)."""
    base = blur(base, mask, sigma=max(1.0, res / 1024 * 1.6))
    lum = [blur(s.mean(axis=2), smask, sigma=max(1.0, screen_res / 1024 * 2.0)) for s in screens]
    k_base = float(np.percentile(base.max(axis=2)[mask > 0], 99.7))
    k_screen = float(max(np.percentile(s[smask > 0], 99.7) for s in lum))
    rng = np.random.default_rng(7)

    def q(a):  # 8 bits sRGB avec un léger tramage contre les bandes dans le noir
        s = lin_to_srgb(a) * 255 + rng.uniform(-0.5, 0.5, a.shape)
        return np.clip(np.round(s), 0, 255).astype(np.uint8)

    base8 = q(base / k_base)
    atlas = np.zeros((screen_res * 2, screen_res * 3), dtype=np.uint8)
    for i, s in enumerate(lum):
        r, c = divmod(i, 3)
        atlas[r * screen_res:(r + 1) * screen_res, c * screen_res:(c + 1) * screen_res] = q(s / k_screen)
    os.makedirs(TMP, exist_ok=True)
    pb, ps = os.path.join(TMP, "lightmap.png"), os.path.join(TMP, "lightmap-screens.png")
    Image.fromarray(base8, "RGB").save(pb)
    Image.fromarray(atlas, "L").save(ps)
    node(NODE_SHARP, "webp", pb, os.path.join(SALLE, "lightmap.webp"), 90)
    node(NODE_SHARP, "webp-gray", ps, os.path.join(SALLE, "lightmap-screens.webp"), 86)

    # cadres : mêmes échelles, rangées dans des attributs de sommets (_LM_BASE, _LM_SA, _LM_SB)
    for name in FRAMES:
        me = objs[name].data
        lum_v = [vs[name].mean(axis=1) / k_screen for vs in vscreens]
        attrs = {
            "_LM_BASE": vbase[name] / k_base,
            "_LM_SA": np.stack(lum_v[:3], axis=1),
            "_LM_SB": np.stack(lum_v[3:], axis=1),
        }
        for key, val in attrs.items():
            a = me.attributes.new(key, "FLOAT_VECTOR", "POINT")
            a.data.foreach_set("vector", np.clip(val, 0, 4).astype(np.float32).ravel())
        me.color_attributes.remove(me.color_attributes["bake"])
    return k_base, k_screen


def export(objs, k_base, k_screen, out_plain):
    import bpy

    # matières simples à l'export (le site les remplace toutes)
    def pbr(name, color, emissive=None):
        m = bpy.data.materials.new(name + "_x")
        m.use_nodes = True
        b = m.node_tree.nodes["Principled BSDF"]
        b.inputs["Base Color"].default_value = (*color, 1)
        if emissive:
            b.inputs["Emission Color"].default_value = (*emissive, 1)
            b.inputs["Emission Strength"].default_value = 1
        m.name = name
        return m

    for m in list(bpy.data.materials):
        m.name = m.name + "_bake"
    gr = pbr("graphite", (ALBEDO,) * 3)
    for name in STATIC:
        objs[name].data.materials.clear()
        objs[name].data.materials.append(gr)
    for n in range(1, 7):
        o = objs[f"screen_0{n}"]
        o.data.materials.clear()
        o.data.materials.append(pbr(f"screen_slot_0{n}", (0.005,) * 3))
    warm = pbr("ceiling_warm", hex_lin(RING_COLOR), hex_lin(RING_COLOR))
    lime = pbr("lime_emissive", hex_lin(LED_COLOR), hex_lin(LED_COLOR))
    limef = pbr("lime_floor", hex_lin(LED_COLOR), hex_lin(LED_COLOR))
    objs["ceiling_ring"].data.materials.clear(); objs["ceiling_ring"].data.materials.append(warm)
    objs["floor_rings"].data.materials.clear(); objs["floor_rings"].data.materials.append(limef)
    for p in ("top", "bottom"):
        for n in range(1, 7):
            o = objs[f"led_{p}_0{n}"]; o.data.materials.clear(); o.data.materials.append(lime)
    for n in range(1, 7):
        objs[f"glass_0{n}"].hide_render = False

    # échelles des lightmaps (lues par Room3D.tsx dans userData)
    for name in STATIC:
        objs[name]["lightmap"] = "vertex" if name in FRAMES else "texture"
        objs[name]["lmBase"] = round(k_base, 6)
        objs[name]["lmScreen"] = round(k_screen, 6)

    bpy.ops.object.select_all(action="SELECT")
    bpy.ops.export_scene.gltf(
        filepath=out_plain, export_format="GLB", use_selection=False,
        export_normals=False, export_texcoords=True, export_tangents=False,
        export_materials="EXPORT", export_image_format="NONE", export_extras=True,
        export_attributes=True, export_vertex_color="NONE",
        export_apply=True, export_yup=True, export_draco_mesh_compression_enable=False,
        export_skins=False, export_animations=False,
    )


# ----------------------------------------------------------------- rendus de contrôle

def preview(screen_pngs, k_base, k_screen, plain_baked):
    """Rendus Cycles qui reproduisent le shader de Room3D.tsx (émission pure, textures 8 bits du site)."""
    import bpy

    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=plain_baked)
    objs = {o.name: o for o in bpy.data.objects}
    sc = bpy.context.scene
    sc.render.engine = "CYCLES"
    sc.cycles.device = "CPU"
    sc.cycles.samples = 24
    sc.cycles.use_denoising = False
    sc.cycles.max_bounces = 0
    sc.cycles.transparent_max_bounces = 8
    sc.view_settings.view_transform = "Standard"
    sc.view_settings.look = "None"
    fogc, fog_near, fog_far = SITE["fog"]
    bg = hex_lin(fogc)
    sc.world = bpy.data.worlds.new("bg")
    sc.world.use_nodes = True
    sc.world.node_tree.nodes["Background"].inputs[0].default_value = (*bg, 1)

    lm = bpy.data.images.load(os.path.join(SALLE, "lightmap.webp"))
    lms = bpy.data.images.load(os.path.join(SALLE, "lightmap-screens.webp"))
    imgs = [bpy.data.images.load(p) for p in screen_pngs]
    # reflet : le site lit la capture dans un niveau de mipmap flou (biais REFL_BLUR) ; ici, flou équivalent
    blurred = []
    for p in screen_pngs:
        from PIL import ImageFilter
        im = Image.open(p).convert("RGB")
        bp = p.replace(".png", "-flou.png")
        im.filter(ImageFilter.GaussianBlur(radius=im.width / 1280 * 2 ** REFL_BLUR * 0.6)).save(bp)
        blurred.append(bpy.data.images.load(bp))
    tints = [screen_tint(p) for p in screen_pngs]

    def new_mat(name):
        m = bpy.data.materials.new(name)
        m.use_nodes = True
        m.node_tree.nodes.clear()
        return m, m.node_tree

    def fogged(m, nt, color_socket, alpha=None):
        # brouillard linéaire de three : smoothstep(near, far, profondeur caméra)
        cam = nt.nodes.new("ShaderNodeCameraData")
        mr = nt.nodes.new("ShaderNodeMapRange")
        mr.interpolation_type = "SMOOTHSTEP"
        mr.inputs[1].default_value, mr.inputs[2].default_value = fog_near, fog_far
        nt.links.new(cam.outputs["View Z Depth"], mr.inputs[0])
        mix = nt.nodes.new("ShaderNodeMix")
        mix.data_type = "RGBA"
        nt.links.new(mr.outputs[0], mix.inputs["Factor"])
        nt.links.new(color_socket, mix.inputs[6])
        mix.inputs[7].default_value = (*bg, 1)
        em = nt.nodes.new("ShaderNodeEmission")
        nt.links.new(mix.outputs[2], em.inputs[0])
        out = nt.nodes.new("ShaderNodeOutputMaterial")
        if alpha is None:
            nt.links.new(em.outputs[0], out.inputs[0])
        else:
            tr = nt.nodes.new("ShaderNodeBsdfTransparent")
            ms = nt.nodes.new("ShaderNodeMixShader")
            if isinstance(alpha, float):
                ms.inputs[0].default_value = alpha
            else:
                nt.links.new(alpha, ms.inputs[0])
            nt.links.new(tr.outputs[0], ms.inputs[1])
            nt.links.new(em.outputs[0], ms.inputs[2])
            nt.links.new(ms.outputs[0], out.inputs[0])

    state = {}

    def static_mat(name, albedo, alpha=None, vertex=False):
        m, nt = new_mat(name)
        if vertex:
            ab = nt.nodes.new("ShaderNodeAttribute"); ab.attribute_name = "_LM_BASE"
            b_out = ab.outputs["Vector"]
            per_screen = []
            for key in ("_LM_SA", "_LM_SB"):
                at = nt.nodes.new("ShaderNodeAttribute"); at.attribute_name = key
                sp = nt.nodes.new("ShaderNodeSeparateXYZ"); nt.links.new(at.outputs["Vector"], sp.inputs[0])
                per_screen += [sp.outputs[0], sp.outputs[1], sp.outputs[2]]
        else:
            uv = nt.nodes.new("ShaderNodeUVMap")
            tb = nt.nodes.new("ShaderNodeTexImage"); tb.image = lm; tb.interpolation = "Linear"
            nt.links.new(uv.outputs[0], tb.inputs[0])
            b_out = tb.outputs[0]
            sep = nt.nodes.new("ShaderNodeSeparateXYZ"); nt.links.new(uv.outputs[0], sep.inputs[0])
            per_screen = []
            for i in range(6):
                r, c = divmod(i, 3)
                mu = nt.nodes.new("ShaderNodeMath"); mu.operation = "MULTIPLY_ADD"
                nt.links.new(sep.outputs[0], mu.inputs[0]); mu.inputs[1].default_value = 1 / 3; mu.inputs[2].default_value = c / 3
                mv = nt.nodes.new("ShaderNodeMath"); mv.operation = "MULTIPLY_ADD"
                nt.links.new(sep.outputs[1], mv.inputs[0]); mv.inputs[1].default_value = 0.5; mv.inputs[2].default_value = 0.5 - r / 2
                cb = nt.nodes.new("ShaderNodeCombineXYZ")
                nt.links.new(mu.outputs[0], cb.inputs[0]); nt.links.new(mv.outputs[0], cb.inputs[1])
                ts = nt.nodes.new("ShaderNodeTexImage"); ts.image = lms; ts.interpolation = "Linear"
                nt.links.new(cb.outputs[0], ts.inputs[0])
                per_screen.append(ts.outputs[0])
        acc = nt.nodes.new("ShaderNodeVectorMath"); acc.operation = "SCALE"
        nt.links.new(b_out, acc.inputs[0]); acc.inputs["Scale"].default_value = k_base * SITE["base_gain"]
        cur = acc.outputs[0]
        weights = []
        for i in range(6):
            sc_ = nt.nodes.new("ShaderNodeVectorMath"); sc_.operation = "MULTIPLY"
            nt.links.new(per_screen[i], sc_.inputs[0])
            sc_.inputs[1].default_value = tuple(t * k_screen * SITE["screen_gain"] for t in tints[i])
            w = nt.nodes.new("ShaderNodeVectorMath"); w.operation = "SCALE"
            nt.links.new(sc_.outputs[0], w.inputs[0])
            weights.append(w.inputs["Scale"])
            ad = nt.nodes.new("ShaderNodeVectorMath"); ad.operation = "ADD"
            nt.links.new(cur, ad.inputs[0]); nt.links.new(w.outputs[0], ad.inputs[1])
            cur = ad.outputs[0]
        al = nt.nodes.new("ShaderNodeVectorMath"); al.operation = "SCALE"
        al.inputs["Scale"].default_value = albedo
        nt.links.new(cur, al.inputs[0])
        fogged(m, nt, al.outputs[0], alpha)
        state.setdefault("static_w", []).append(weights)
        return m

    walls = static_mat("walls", SITE["wall_albedo"])
    floor = static_mat("floor", SITE["floor_albedo"], alpha=SITE["floor_opacity"])
    frames = static_mat("frames", SITE["frame_albedo"], vertex=True)
    for name in STATIC:
        o = objs[name]; o.data.materials.clear()
        o.data.materials.append(floor if name == "floor" else frames if name in FRAMES else walls)

    def screen_mat(i, refl=False):
        m, nt = new_mat(("refl" if refl else "scr") + str(i))
        t = nt.nodes.new("ShaderNodeTexImage"); t.image = blurred[i] if refl else imgs[i]
        sc_ = nt.nodes.new("ShaderNodeVectorMath"); sc_.operation = "SCALE"
        nt.links.new(t.outputs[0], sc_.inputs[0])
        alpha = None
        if refl:
            # reflet : de plus en plus transparent en s'éloignant du sol
            geo = nt.nodes.new("ShaderNodeNewGeometry"); sep = nt.nodes.new("ShaderNodeSeparateXYZ")
            nt.links.new(geo.outputs["Position"], sep.inputs[0])
            mr = nt.nodes.new("ShaderNodeMapRange"); mr.interpolation_type = "SMOOTHSTEP"
            mr.inputs[1].default_value, mr.inputs[2].default_value = REFL_FADE
            nt.links.new(sep.outputs[2], mr.inputs[0])
            mul = nt.nodes.new("ShaderNodeMath"); mul.operation = "MULTIPLY"; mul.inputs[1].default_value = SITE["refl_strength"]
            nt.links.new(mr.outputs[0], mul.inputs[0])
            alpha = mul.outputs[0]
        fogged(m, nt, sc_.outputs[0], alpha)
        return m, sc_.inputs["Scale"]

    def flat_mat(name, color, k, refl=False):
        m, nt = new_mat(name)
        rgb = nt.nodes.new("ShaderNodeRGB"); rgb.outputs[0].default_value = (*(c * k for c in color), 1)
        alpha = None
        if refl:
            geo = nt.nodes.new("ShaderNodeNewGeometry"); sep = nt.nodes.new("ShaderNodeSeparateXYZ")
            nt.links.new(geo.outputs["Position"], sep.inputs[0])
            mr = nt.nodes.new("ShaderNodeMapRange"); mr.interpolation_type = "SMOOTHSTEP"
            mr.inputs[1].default_value, mr.inputs[2].default_value = REFL_FADE
            nt.links.new(sep.outputs[2], mr.inputs[0])
            mul = nt.nodes.new("ShaderNodeMath"); mul.operation = "MULTIPLY"; mul.inputs[1].default_value = SITE["refl_strength"]
            nt.links.new(mr.outputs[0], mul.inputs[0])
            alpha = mul.outputs[0]
        fogged(m, nt, rgb.outputs[0], alpha)
        return m

    lime = hex_lin(LED_COLOR)
    led_m = flat_mat("led", lime, SITE["led"])
    led_r = flat_mat("led_r", lime, SITE["led"], refl=True)
    objs["floor_rings"].data.materials.clear(); objs["floor_rings"].data.materials.append(flat_mat("fr", lime, SITE["floor_rings"]))
    objs["ceiling_ring"].data.materials.clear(); objs["ceiling_ring"].data.materials.append(flat_mat("ring", hex_lin(RING_COLOR), SITE["ring"]))
    scr_w, refl_w = [], []
    for i in range(6):
        o = objs[f"screen_0{i + 1}"]
        m, w = screen_mat(i); o.data.materials.clear(); o.data.materials.append(m); scr_w.append(w)
        r = o.copy(); r.data = o.data.copy(); r.scale.z = -1; sc.collection.objects.link(r)
        m2, w2 = screen_mat(i, refl=True); r.data.materials.clear(); r.data.materials.append(m2); refl_w.append(w2)
        for p in ("top", "bottom"):
            lo = objs[f"led_{p}_0{i + 1}"]; lo.data.materials.clear(); lo.data.materials.append(led_m)
            lr = lo.copy(); lr.data = lo.data.copy(); lr.scale.z = -1; sc.collection.objects.link(lr)
            lr.data.materials.clear(); lr.data.materials.append(led_r)
        objs[f"glass_0{i + 1}"].hide_render = True

    cam_data = bpy.data.cameras.new("cam")
    cam = bpy.data.objects.new("cam", cam_data)
    sc.collection.objects.link(cam)
    sc.camera = cam
    cam.location = (0, 0, 1.6)
    cam_data.sensor_fit = "VERTICAL"
    os.makedirs(RENDERS, exist_ok=True)

    screen_angle = 2 * math.atan(1.25 / 4)
    shots = [
        # (nom, a, vfov, pitch, largeur, hauteur)
        ("salle-face", 0.0, screen_angle / (0.93 * 0.93), math.atan(0.1 / 4), 1600, 520),
        ("salle-entre-deux", 0.5, screen_angle / (0.93 * 0.93), math.atan(0.1 / 4), 1600, 520),
        ("salle-vue-large", 0.0, math.radians(62), math.radians(-14), 1600, 900),
    ]
    for name, a, vfov, pitch, w, h in shots:
        for i in range(6):
            base = 1 - min(abs(i - a), 1.5) * 0.5
            scr_w[i].default_value = base
            refl_w[i].default_value = base
            for ws in state["static_w"]:
                ws[i].default_value = base
        cam_data.angle = vfov
        # la salle tourne de a x 60° (groupe), soit la caméra de -a x 60°
        cam.rotation_euler = (math.pi / 2 + pitch, 0, -math.radians(a * STEP_DEG))
        sc.render.resolution_x, sc.render.resolution_y = w, h
        sc.render.filepath = os.path.join(RENDERS, name + ".png")
        t = time.time()
        bpy.ops.render.render(write_still=True)
        print(f"  rendu {name} : {time.time() - t:.0f} s", flush=True)


def screen_tint(path):
    """Couleur moyenne (linéaire) d'une capture, comme Room3D.tsx la calcule."""
    im = Image.open(path).convert("RGB").resize((16, 16), Image.BILINEAR)
    a = np.asarray(im, dtype=np.float64) / 255
    return tuple(float(x) for x in srgb_to_lin(a).reshape(-1, 3).mean(axis=0))


# ----------------------------------------------------------------- main

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--res", type=int, default=2048)
    ap.add_argument("--screen-res", type=int, default=1024)
    ap.add_argument("--samples", type=int, default=96)
    ap.add_argument("--renders-only", action="store_true")
    args = ap.parse_args()
    os.makedirs(TMP, exist_ok=True)
    t0 = time.time()

    screen_pngs = []
    for rel in SCREEN_IMAGES:
        p = os.path.join(ROOT, "public", rel)
        if p.endswith(".svg"):
            png = os.path.join(TMP, os.path.basename(os.path.dirname(p)) + "-dessin.png")
            node(NODE_SHARP, "svg", p, png)
        else:
            png = os.path.join(TMP, os.path.basename(os.path.dirname(p)) + ".png")
            node(NODE_SHARP, "png", p, png)
        screen_pngs.append(png)

    plain_baked = os.path.join(TMP, "salle-baked-plain.glb")
    meta = os.path.join(TMP, "scales.json")
    if not args.renders_only:
        plain = os.path.join(TMP, "salle-plain.glb")
        node(NODE_DECODE, os.path.join(SALLE, "salle.glb"), plain)
        objs, emitters, lm_node = blender_scene(plain, screen_pngs)
        base, mask, screens, smask, vbase, vscreens = bake(objs, emitters, lm_node, args.res, args.screen_res, args.samples)
        k_base, k_screen = encode_maps(objs, base, mask, screens, smask, vbase, vscreens, args.res, args.screen_res)
        export(objs, k_base, k_screen, plain_baked)
        node(NODE_ENCODE, plain_baked, os.path.join(SALLE, "salle-baked.glb"))
        with open(meta, "w") as fh:
            json.dump({"lmBase": k_base, "lmScreen": k_screen}, fh)
        print(f"échelles : base {k_base:.4f}, écrans {k_screen:.4f}")
    with open(meta) as fh:
        k = json.load(fh)
    preview(screen_pngs, k["lmBase"], k["lmScreen"], plain_baked)
    for f in ("salle-baked.glb", "lightmap.webp", "lightmap-screens.webp"):
        print(f"  {f} : {os.path.getsize(os.path.join(SALLE, f)) / 1024:.0f} Ko")
    print(f"terminé en {time.time() - t0:.0f} s")


if __name__ == "__main__":
    sys.exit(main())
