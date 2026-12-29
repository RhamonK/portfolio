"use client";

import { Suspense, useEffect, useMemo, useRef } from "react";
import { Canvas, useFrame, useLoader, useThree, type ThreeEvent } from "@react-three/fiber";
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { DRACOLoader } from "three/examples/jsm/loaders/DRACOLoader.js";

// Salle d'écrans modélisée dans Blender et éclairée par un bake Cycles
// (scripts/bake-salle.py) : public/salle/salle-baked.glb + deux lightmaps.
// Le visiteur est au centre, à 1,60 m ; l'écran 0X reçoit la capture du
// projet X et le cercle tourne de 60° par projet. Chargé seulement sur
// desktop, à l'approche de la salle.
//
// Le glb baké contient déjà les 6 écrans (tous les 60°) et le miroir
// horizontal (le projet suivant arrive par la droite, comme la flèche →).
// Murs et sol lisent la lumière bakée dans deux lightmaps (anneau du plafond
// + LED, puis la lumière de chaque écran à part) ; les cadres ont la même
// lumière dans leurs sommets. Chaque écran éclaire la salle selon sa
// luminosité à l'écran (de face, voisin, écarté par le filtre) et la couleur
// moyenne de sa capture. Aucune lumière temps réel.

const BLENDER_STEP = 66;
const STEP_DEG = 60;
const STEP = THREE.MathUtils.degToRad(STEP_DEG);
const SETS = ["screen", "glass", "frame", "led_top", "led_bottom"];

// Ancien modèle (5 écrans à 66°) : on les répartit tous les 60° et on ajoute
// un 6e écran. Le glb baké les contient déjà : rien à faire s'il y a screen_06.
function sixScreens(scene: THREE.Object3D) {
  const byName = new Map<string, THREE.Object3D>();
  scene.traverse((o) => byName.set(o.name, o));
  if (byName.has("screen_06")) return;
  for (const set of SETS) {
    for (let n = 1; n <= 6; n++) {
      let obj = byName.get(`${set}_0${n}`);
      const src = n <= 5 ? n : 5;
      if (!obj) {
        const base = byName.get(`${set}_05`);
        if (!base) continue;
        obj = base.clone();
        obj.name = `${set}_0${n}`;
        base.parent?.add(obj);
      }
      obj.rotation.y = THREE.MathUtils.degToRad((n - 1) * STEP_DEG - (src - 1) * BLENDER_STEP);
    }
  }
}
const EYE = 1.6;

// Réglages du rendu : les mêmes que SITE / REFL_* dans scripts/bake-salle.py,
// dont les rendus de contrôle reproduisent ce shader.
const LOOK = {
  wallAlbedo: 0.1,
  frameAlbedo: 0.11,
  floorAlbedo: 0.08,
  baseGain: 1.8,
  screenGain: 3.0,
  floorOpacity: 0.86,
  reflStrength: 0.42,
  reflFade: [-1.7, -0.45] as const,
  reflBlur: 3.5,
  led: 0.55,
  floorRings: 0.14,
  ring: 0.62,
};
const LIME = new THREE.Color("#d4ff3a");
const WARM = new THREE.Color("#ffd9b0");

/**
 * Valeurs pilotées par la salle : projet de face (décimal), plongée du tunnel
 * (0 à 1) et bande verticale libre pour l'écran (fractions de la hauteur,
 * entre le titre et la légende).
 */
export type RoomDrive = {
  a: number;
  tunnel: number;
  band: { top: number; bottom: number };
  /** Projets retenus par le filtre (les autres écrans sont assombris) ; absent = tous. */
  include?: readonly number[];
};

// Écran : 2,50 m de haut, centré à 1,70 m, à 4 m du visiteur.
const SCREEN_ANGLE = 2 * Math.atan(1.25 / 4);
const SCREEN_ELEV = Math.atan(0.1 / 4);

// Les dessins SVG ont un fond transparent : on les pose sur le fond sombre
// des écrans avant d'en faire une texture.
function onDark(tex: THREE.Texture) {
  const img = tex.image as HTMLImageElement;
  const canvas = document.createElement("canvas");
  canvas.width = 1280;
  canvas.height = 840;
  const ctx = canvas.getContext("2d")!;
  const g = ctx.createRadialGradient(640, 0, 0, 640, 0, 900);
  g.addColorStop(0, "#1c2410");
  g.addColorStop(1, "#10120e");
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, 64, 42, 1152, 756);
  return new THREE.CanvasTexture(canvas);
}

const toLinear = (v: number) => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));

// Couleur moyenne (linéaire) d'une capture : teinte de la lumière que l'écran jette dans la salle.
function averageColor(tex: THREE.Texture) {
  const out = new THREE.Vector3(0.2, 0.2, 0.2);
  try {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 16;
    const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
    ctx.drawImage(tex.image as CanvasImageSource, 0, 0, 16, 16);
    const d = ctx.getImageData(0, 0, 16, 16).data;
    let r = 0;
    let g = 0;
    let b = 0;
    for (let i = 0; i < d.length; i += 4) {
      r += toLinear(d[i] / 255);
      g += toLinear(d[i + 1] / 255);
      b += toLinear(d[i + 2] / 255);
    }
    const n = d.length / 4;
    out.set(r / n, g / n, b / n);
  } catch {
    /* image illisible : gris sombre */
  }
  return out;
}

type LightUniforms = {
  lmBase: { value: THREE.Texture };
  lmScreens: { value: THREE.Texture };
  lmK: { value: number };
  lmTint: { value: THREE.Vector3[] };
  lmWeight: { value: number[] };
};

// Murs et sol (lightmap sur l'UV 0) et cadres (lumière dans les sommets) :
// couleur = albedo × (anneau + LED + Σ écran_i × poids_i × teinte_i).
function bakedMaterial(u: LightUniforms, albedo: number, vertex: boolean, opacity = 1) {
  const mat = new THREE.MeshBasicMaterial({
    color: new THREE.Color(albedo, albedo, albedo),
    toneMapped: false,
    side: THREE.DoubleSide,
    transparent: opacity < 1,
    opacity,
  });
  const varyings = vertex ? "varying vec3 vLmBase;\nvarying vec3 vLmSA;\nvarying vec3 vLmSB;\n" : "varying vec2 vLmUv;\n";
  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, u);
    shader.vertexShader =
      (vertex ? "attribute vec3 lmVBase;\nattribute vec3 lmVSA;\nattribute vec3 lmVSB;\n" : "") +
      varyings +
      shader.vertexShader.replace(
        "#include <begin_vertex>",
        vertex
          ? "#include <begin_vertex>\nvLmBase = lmVBase; vLmSA = lmVSA; vLmSB = lmVSB;"
          : "#include <begin_vertex>\nvLmUv = uv;",
      );
    const sample = vertex
      ? `vec3 lmB = vLmBase;
         float lmS[6] = float[6](vLmSA.x, vLmSA.y, vLmSA.z, vLmSB.x, vLmSB.y, vLmSB.z);`
      : `vec3 lmB = texture2D(lmBase, vLmUv).rgb;
         float lmS[6];
         // lightmap-screens.webp : 3 x 2 cases, écran 1 en haut à gauche
         for (int i = 0; i < 6; i++) {
           vec2 cell = vec2(float(i - (i / 3) * 3), float(i / 3));
           lmS[i] = texture2D(lmScreens, (vLmUv + cell) * vec2(1.0 / 3.0, 0.5)).r;
         }`;
    shader.fragmentShader =
      varyings +
      "uniform sampler2D lmBase;\nuniform sampler2D lmScreens;\nuniform float lmK;\nuniform vec3 lmTint[6];\nuniform float lmWeight[6];\n" +
      shader.fragmentShader.replace(
        "#include <color_fragment>",
        `#include <color_fragment>
         ${sample}
         vec3 lmLight = lmB * lmK;
         for (int i = 0; i < 6; i++) lmLight += lmTint[i] * (lmS[i] * lmWeight[i]);
         diffuseColor.rgb *= lmLight;`,
      );
  };
  // deux variantes de shader (texture ou sommets) : clé de cache explicite
  mat.customProgramCacheKey = () => (vertex ? "salle-lm-sommets" : "salle-lm-texture");
  return mat;
}

// Reflet dans le sol : copie inversée en y, lue dans un niveau de mipmap flou
// (sol un peu rugueux), qui s'efface en s'éloignant du sol.
function reflectionMaterial(base: { map: THREE.Texture | null; color: THREE.Color }) {
  const mat = new THREE.MeshBasicMaterial({
    map: base.map,
    color: base.color.clone(),
    toneMapped: false,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  mat.onBeforeCompile = (shader) => {
    shader.vertexShader =
      "varying float vReflY;\n" +
      shader.vertexShader.replace("#include <begin_vertex>", "#include <begin_vertex>\nvReflY = (modelMatrix * vec4(transformed, 1.0)).y;");
    shader.fragmentShader =
      "varying float vReflY;\n" +
      shader.fragmentShader
        .replace(
          "#include <map_fragment>",
          `#ifdef USE_MAP
             diffuseColor *= texture2D(map, vMapUv, ${LOOK.reflBlur.toFixed(2)});
           #endif`,
        )
        .replace(
          "#include <color_fragment>",
          `#include <color_fragment>
           diffuseColor.a *= smoothstep(${LOOK.reflFade[0].toFixed(2)}, ${LOOK.reflFade[1].toFixed(2)}, vReflY) * ${LOOK.reflStrength.toFixed(2)};`,
        );
  };
  mat.customProgramCacheKey = () => "salle-reflet";
  return mat;
}

function Scene({
  images,
  drive,
  onPick,
}: {
  images: string[];
  drive: React.MutableRefObject<RoomDrive>;
  onPick: (i: number) => void;
}) {
  const gltf = useLoader(GLTFLoader, "/salle/salle-baked.glb", (loader) => {
    const draco = new DRACOLoader();
    draco.setDecoderPath("/draco/");
    loader.setDRACOLoader(draco);
  });
  const textures = useLoader(THREE.TextureLoader, images);
  const [lmBase, lmScreens] = useLoader(THREE.TextureLoader, ["/salle/lightmap.webp", "/salle/lightmap-screens.webp"]);
  const group = useRef<THREE.Group>(null!);
  const current = useRef(drive.current.a);
  const { camera, size } = useThree();

  // Les écrans affichent la capture telle quelle ; murs, sol et cadres lisent
  // la lumière bakée ; l'anneau du plafond et les LED sont les sources visibles.
  const { screens, reflections, light } = useMemo(() => {
    const mats: THREE.MeshBasicMaterial[] = [];
    const refl: THREE.MeshBasicMaterial[] = [];
    sixScreens(gltf.scene);
    for (const t of [lmBase, lmScreens]) {
      t.flipY = false;
      t.colorSpace = THREE.SRGBColorSpace;
      t.needsUpdate = true;
    }
    // atlas d'écrans : sans mipmaps, pour que la lumière d'une case ne déborde pas sur la voisine
    lmScreens.generateMipmaps = false;
    lmScreens.minFilter = THREE.LinearFilter;
    const light: LightUniforms = {
      lmBase: { value: lmBase },
      lmScreens: { value: lmScreens },
      lmK: { value: 1 },
      lmTint: { value: Array.from({ length: 6 }, () => new THREE.Vector3()) },
      lmWeight: { value: [1, 1, 1, 1, 1, 1] },
    };
    let kScreen = 0;
    const wallMat = bakedMaterial(light, LOOK.wallAlbedo, false);
    const frameMat = bakedMaterial(light, LOOK.frameAlbedo, true);
    const floorMat = bakedMaterial(light, LOOK.floorAlbedo, false, LOOK.floorOpacity);
    const ledMat = new THREE.MeshBasicMaterial({ color: LIME.clone().multiplyScalar(LOOK.led), toneMapped: false, side: THREE.DoubleSide });
    const ledRefl = reflectionMaterial(ledMat);

    // reflets d'un rendu précédent (double appel en mode strict) : on les retire
    const old: THREE.Object3D[] = [];
    gltf.scene.traverse((o) => o.userData.reflet && old.push(o));
    old.forEach((o) => o.removeFromParent());

    const mirrored: THREE.Mesh[] = [];
    gltf.scene.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh) return;
      const ud = mesh.userData as { lightmap?: string; lmBase?: number; lmScreen?: number };
      if (ud.lightmap) {
        light.lmK.value = (ud.lmBase ?? 1) * LOOK.baseGain;
        kScreen = (ud.lmScreen ?? 0) * LOOK.screenGain;
      }
      const m = /^screen_0(\d)$/.exec(mesh.name);
      if (m) {
        const i = Number(m[1]) - 1;
        if (!images[i]) return;
        const tex = images[i].endsWith(".svg") ? onDark(textures[i]) : textures[i];
        tex.flipY = false;
        tex.colorSpace = THREE.SRGBColorSpace;
        tex.anisotropy = 8;
        tex.needsUpdate = true;
        const mat = new THREE.MeshBasicMaterial({ map: tex, toneMapped: false, side: THREE.DoubleSide });
        mesh.material = mat;
        mats[i] = mat;
        refl[i] = reflectionMaterial(mat);
        light.lmTint.value[i].copy(averageColor(tex));
        mirrored.push(mesh);
      } else if (/^glass_0\d$/.test(mesh.name)) {
        // vitre presque invisible : sans reflet qui barre l'écran
        mesh.material = new THREE.MeshBasicMaterial({ color: "#000000", transparent: true, opacity: 0.04, depthWrite: false, side: THREE.DoubleSide });
      } else if (/^led_(top|bottom)_0\d$/.test(mesh.name)) {
        mesh.material = ledMat;
        mirrored.push(mesh);
      } else if (mesh.name === "ceiling_ring") {
        mesh.material = new THREE.MeshBasicMaterial({ color: WARM.clone().multiplyScalar(LOOK.ring), toneMapped: false, side: THREE.DoubleSide });
      } else if (mesh.name === "floor_rings") {
        mesh.material = new THREE.MeshBasicMaterial({ color: LIME.clone().multiplyScalar(LOOK.floorRings), toneMapped: false, side: THREE.DoubleSide });
      } else if (mesh.name === "floor") {
        mesh.material = floorMat;
        mesh.renderOrder = 2; // après les reflets, qu'il recouvre en partie
      } else if (ud.lightmap === "vertex") {
        const g = mesh.geometry;
        if (!g.getAttribute("lmVBase")) {
          g.setAttribute("lmVBase", g.getAttribute("_lm_base"));
          g.setAttribute("lmVSA", g.getAttribute("_lm_sa"));
          g.setAttribute("lmVSB", g.getAttribute("_lm_sb"));
        }
        mesh.material = frameMat;
      } else if (ud.lightmap) {
        mesh.material = wallMat;
      }
    });
    for (const t of light.lmTint.value) t.multiplyScalar(kScreen);

    // reflets : copies inversées sous le sol, non cliquables
    const flip = new THREE.Matrix4().makeScale(1, -1, 1);
    for (const mesh of mirrored) {
      const m = /^screen_0(\d)$/.exec(mesh.name);
      const r = new THREE.Mesh(mesh.geometry, m ? refl[Number(m[1]) - 1] : ledRefl);
      r.name = `reflet ${mesh.name}`;
      r.userData.reflet = true;
      mesh.updateMatrix();
      r.matrix.copy(mesh.matrix).premultiply(flip);
      r.matrixAutoUpdate = false;
      r.matrixWorldNeedsUpdate = true;
      r.renderOrder = 1;
      r.raycast = () => {};
      mesh.parent?.add(r);
    }
    return { screens: mats, reflections: refl, light };
  }, [gltf, textures, images, lmBase, lmScreens]);

  // Cadrage : l'écran de face remplit la bande libre, sans toucher le texte.
  const pitch = useRef(0);
  useEffect(() => {
    const cam = camera as THREE.PerspectiveCamera;
    const { top, bottom } = drive.current.band;
    // l'écran (cadre compris) occupe presque toute la bande ; le sol et le plafond se voient autour
    const frac = Math.max(bottom - top, 0.2) * 0.9;
    const vfov = SCREEN_ANGLE / frac;
    cam.fov = THREE.MathUtils.radToDeg(THREE.MathUtils.clamp(vfov, 0.3, 1.6));
    cam.updateProjectionMatrix();
    // bande au-dessus du milieu : on baisse le regard pour remonter l'écran
    pitch.current = SCREEN_ELEV - (0.5 - (top + bottom) / 2) * vfov;
  }, [camera, size, drive]);

  const invalidate = useThree((s) => s.invalidate);
  useFrame(() => {
    const target = drive.current.a;
    current.current += (target - current.current) * 0.14;
    if (Math.abs(target - current.current) > 0.0005) invalidate();
    else current.current = target;
    const a = current.current;
    group.current.rotation.y = a * STEP;
    const inc = drive.current.include;
    screens.forEach((mat, i) => {
      if (!mat) return;
      const base = 1 - Math.min(Math.abs(i - a), 1.5) * 0.5;
      // écran écarté par le filtre : presque éteint, et sa lumière dans la salle aussi
      const w = inc && !inc.includes(i) ? Math.min(base, 0.12) : base;
      mat.color.setScalar(w);
      reflections[i]?.color.setScalar(w);
      light.lmWeight.value[i] = w;
    });
    // Tunnel : la caméra plonge dans l'écran de face.
    const t = drive.current.tunnel;
    camera.position.set(0, EYE, -t * 3.7);
    camera.lookAt(0, EYE + Math.tan(pitch.current) * 4, -4);
  });

  const pick = (e: ThreeEvent<MouseEvent>) => {
    const m = /_0(\d)$/.exec(e.object.name);
    if (m) {
      e.stopPropagation();
      onPick(Number(m[1]) - 1);
    }
  };

  return (
    // Le glb baké est déjà en miroir : le projet suivant arrive par la droite (comme la flèche →).
    <group ref={group} onClick={pick}>
      <primitive object={gltf.scene} />
    </group>
  );
}

// Rendu à la demande : on ne redessine que quand la salle bouge
// (défilement, tunnel, rotation encore en cours), jamais à vide.
function Wake({ drive }: { drive: React.MutableRefObject<RoomDrive> }) {
  const invalidate = useThree((s) => s.invalidate);
  useEffect(() => {
    let raf = 0;
    let a = NaN;
    let t = NaN;
    let inc: readonly number[] | undefined;
    const tick = () => {
      const d = drive.current;
      if (d.a !== a || d.tunnel !== t || d.include !== inc) {
        a = d.a;
        t = d.tunnel;
        inc = d.include;
        invalidate();
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [drive, invalidate]);
  return null;
}

export default function Room3D({
  images,
  drive,
  onPick,
  paused = false,
}: {
  images: string[];
  drive: React.MutableRefObject<RoomDrive>;
  onPick: (i: number) => void;
  /** Présentation ouverte ou salle hors écran : plus aucun rendu. */
  paused?: boolean;
}) {
  return (
    <Canvas
      // taille mesurée sans les transformations CSS : pendant l'entrée, la section est
      // affichée en réduction (scale) — sinon la scène serait calculée trop petite et déformée
      resize={{ offsetSize: true }}
      frameloop={paused ? "never" : "demand"}
      dpr={[1, 1.25]}
      camera={{ position: [0, EYE, 0], fov: 40, near: 0.05, far: 30 }}
      gl={{ antialias: true, powerPreference: "high-performance" }}
      onCreated={({ gl }) => {
        // tout est en MeshBasicMaterial non tone-mappé : la lumière vient du bake
        gl.toneMapping = THREE.NoToneMapping;
      }}
    >
      <color attach="background" args={["#0a0b0a"]} />
      <fog attach="fog" args={["#0a0b0a", 5, 11]} />
      <Wake drive={drive} />
      <Suspense fallback={null}>
        <Scene images={images} drive={drive} onPick={onPick} />
      </Suspense>
    </Canvas>
  );
}
