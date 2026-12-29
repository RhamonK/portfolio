// INFINITY CORE — scène Three.js (sans React Three Fiber : module léger,
// chargé à la demande, boucle d'animation contrôlée).
//
// Verre optique en deux passes :
//  1. hors écran (WebGLRenderTarget à résolution réduite), ce qui est dans et derrière
//     le bloc : le halo de fond, deux bandes de lumière de studio, la face arrière du verre
//     (réflexion interne aux bords), le filament et les éclats ;
//  2. à l'écran, la face avant échantillonne cette image avec un décalage de réfraction
//     calculé depuis la normale et la vue (un indice par canal : dispersion légère, surtout
//     sur les bords), un Fresnel, une teinte d'épaisseur (Beer-Lambert) et les reflets du
//     studio, calculés analytiquement (pas de carte d'environnement à échantillonner).
// Les bandes de studio n'existent que dans la passe hors écran : hors du verre, le cadre
// reste sombre. Filament : cœur lumineux et gaines additives, dans un shader qui gère le
// tracé de l'intro et l'impulsion de lumière qui parcourt le trait sans fin.

import * as THREE from "three";
import { palette } from "@/lib/palette";
import { BODY, CAMERA, POSE, RELIEF, SIGNATURE_Z, signatureCurves } from "./shape";
import { SIGNATURE_DOT } from "./signature-data";

export type CoreQuality = "high" | "medium";

export type CoreScene = {
  /** Démarre / arrête la boucle (hors écran, onglet caché…). */
  setRunning: (on: boolean) => void;
  /** Part du trait déjà tracée, de 0 à 1 (intro). */
  setDraw: (p: number) => void;
  /** Position normalisée du pointeur, de -1 à 1. */
  setPointer: (x: number, y: number) => void;
  /** Glisser : ajoute une vitesse de rotation (radians / s), qui s'amortit avec inertie. */
  spin: (velocity: number) => void;
  /** Onde de lumière qui parcourt toute la signature (toucher, clic). */
  wave: () => void;
  /** Pointeur actif (souris dans la page, doigt sur le noyau) : les éclats s'écartent. */
  setPointerActive: (on: boolean) => void;
  /** Rend une image à la demande (utile quand la boucle est arrêtée). */
  renderOnce: () => void;
  dispose: () => void;
};

type Options = {
  canvas: HTMLCanvasElement;
  quality: CoreQuality;
  /** Animations actives (impulsion, balancement). */
  motion: boolean;
  /** Appelée si l'appareil n'arrive pas à suivre (moyenne > 45 ms par image). */
  onSlow?: () => void;
  /** Appelée après la première image dessinée. */
  onReady?: () => void;
  /** Mode image fixe : pas de boucle, rendu unique (génération de l'affiche). */
  still?: boolean;
  /** Afficher le filament (faux : verre seul, image de fond du tracé de l'intro). */
  filament?: boolean;
};

// Ajouts au shader standard du filament : tracé de l'intro et impulsion de lumière.
// La signature compte plusieurs traits : chacun occupe une portion [uStart, uStart + uLen]
// de la longueur totale. Le tracé de l'intro les dessine dans l'ordre, et une seule
// impulsion parcourt toute la signature, trait après trait, sans fin.
const FILAMENT_UNIFORMS = /* glsl */ `
  uniform float uTime;
  uniform float uDraw;
  uniform float uPulse;
  uniform float uStart;
  uniform float uLen;
  uniform float uWave;
  uniform float uGain;
  varying float vU;
`;
const FILAMENT_COLOR = /* glsl */ `
  #include <color_fragment>
  float local = clamp((uDraw - uStart) / uLen, 0.0, 1.0);
  if (vU > local || local <= 0.0) discard;
  // tête du tracé plus vive pendant l'intro
  float head = local < 1.0 ? smoothstep(0.06, 0.0, local - vU) * 1.4 : 0.0;
  // impulsion qui parcourt toute la signature en boucle
  float g = uStart + vU * uLen;
  float d = fract(g - uTime * 0.11);
  float pulse = uPulse * (smoothstep(0.07, 0.0, d) + smoothstep(0.93, 1.0, d) * 0.35) * 1.6;
  // onde déclenchée au toucher : un front de lumière large qui parcourt toute la signature
  float wave = uWave > 0.0 ? smoothstep(0.12, 0.0, abs(g - uWave)) * 2.2 : 0.0;
  diffuseColor.rgb *= (1.0 + head + pulse + wave) * uGain;
`;

// ----- verre optique -----
// Studio analytique : deux longues bandes verticales (lumière principale à gauche,
// contre-jour à droite) et une bande haute, aux mêmes places que l'environnement des éclats.
const STUDIO = /* glsl */ `
  float bandAt(float az, float center, float halfW) {
    float d = abs(az - center);
    d = min(d, 6.2831853 - d);
    return 1.0 - smoothstep(halfW * 0.45, halfW, d);
  }
  vec3 studio(vec3 d) {
    float az = atan(d.x, abs(d.z) < 1e-4 ? 1e-4 : d.z);
    float vert = smoothstep(-0.75, -0.35, d.y) * (1.0 - smoothstep(0.6, 0.9, d.y));
    float key = bandAt(az, -0.98, 0.16) * vert * 2.2;
    float fill = bandAt(az, 1.88, 0.09) * vert * 0.9;
    float top = smoothstep(0.72, 0.86, d.y) * (1.0 - smoothstep(0.06, 0.16, abs(d.z))) * 0.7;
    return vec3(0.9, 0.91, 0.86) * (key + fill + top);
  }
`;

const GLASS_VERTEX = /* glsl */ `
  uniform float uRz;
  varying vec3 vWorldPos;
  varying vec3 vWorldNormal;
  varying float vThick;
  void main() {
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vWorldPos = wp.xyz;
    vWorldNormal = normalize(mat3(modelMatrix) * normal);
    // demi-épaisseur locale du bloc, de 0 (bord) à 1 (centre) : le bloc est symétrique en z
    vThick = clamp(abs(position.z) / uRz, 0.0, 1.0);
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;

// Face avant : réfraction de la passe hors écran, dispersion, Fresnel, Beer-Lambert.
const GLASS_FRONT = /* glsl */ `
  uniform sampler2D uScene;
  uniform vec2 uResolution;
  uniform vec3 uIor;
  uniform float uRefract;
  uniform vec3 uAbsorb;
  uniform float uDepth;
  varying vec3 vWorldPos;
  varying vec3 vWorldNormal;
  varying float vThick;
  ${STUDIO}
  vec2 refractOffset(vec3 v, vec3 n, float ior, float k, float aspect) {
    vec3 dev = refract(v, n, 1.0 / ior) - v;
    vec2 o = (viewMatrix * vec4(dev, 0.0)).xy * k;
    return vec2(o.x / aspect, o.y);
  }
  void main() {
    vec3 n = normalize(vWorldNormal);
    vec3 v = normalize(vWorldPos - cameraPosition);
    float ndv = clamp(dot(n, -v), 0.0, 1.0);
    vec2 uv = gl_FragCoord.xy / uResolution;
    float aspect = uResolution.x / uResolution.y;
    // plus le verre est épais, plus il dévie
    float k = uRefract * (0.35 + vThick);
    vec3 trans;
    trans.r = texture2D(uScene, uv + refractOffset(v, n, uIor.r, k, aspect)).r;
    trans.g = texture2D(uScene, uv + refractOffset(v, n, uIor.g, k, aspect)).g;
    trans.b = texture2D(uScene, uv + refractOffset(v, n, uIor.b, k, aspect)).b;
    // teinte d'épaisseur très légère (olive), selon le trajet dans le verre
    trans *= exp(-uAbsorb * (vThick * uDepth));
    // Fresnel (Schlick, verre n = 1,5) : reflets nets du studio, sans voile blanc
    float f = 0.04 + 0.96 * pow(1.0 - ndv, 5.0);
    vec3 r = reflect(v, n);
    vec3 refl = studio(r) + vec3(0.05) * pow(1.0 - ndv, 2.0);
    vec3 l = normalize(vec3(-0.72, 0.5, 0.48));
    float spec = pow(max(dot(r, l), 0.0), 700.0) * 2.4;
    vec3 col = trans * (1.0 - f) + refl * f + vec3(spec) * (0.25 + f);
    // épaule douce au-dessus de 0,8 (pas d'écrêtage dur des reflets)
    vec3 over = max(col - 0.8, 0.0);
    col = min(col, vec3(0.8)) + 0.2 * (1.0 - exp(-over / 0.2));
    // bord de la silhouette fondu sur quelques pixels (adoucit le crénelage sans antialias)
    gl_FragColor = vec4(col, smoothstep(0.0, 0.06, ndv));
    #include <colorspace_fragment>
  }
`;

// Face arrière, vue de l'intérieur (passe hors écran) : réflexion interne totale vers les
// bords, qui assombrit le fond et y dessine de fines lignes de studio.
const GLASS_BACK = /* glsl */ `
  uniform vec3 uAbsorb;
  uniform float uDepth;
  varying vec3 vWorldPos;
  varying vec3 vWorldNormal;
  varying float vThick;
  ${STUDIO}
  void main() {
    vec3 n = normalize(vWorldNormal);
    vec3 v = normalize(vWorldPos - cameraPosition);
    float c = abs(dot(n, v));
    float tir = 1.0 - smoothstep(0.3, 0.78, c);
    vec3 col = studio(reflect(v, -n)) * 0.5 + vec3(0.01);
    col *= exp(-uAbsorb * (vThick * uDepth));
    gl_FragColor = vec4(col, (0.05 + 0.75 * tir) * 0.8);
    #include <colorspace_fragment>
  }
`;

// Bandes de lumière douces derrière le bloc (passe hors écran seulement).
const SOFTBOX_VERTEX = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;
const SOFTBOX_FRAGMENT = /* glsl */ `
  uniform vec3 uColor;
  varying vec2 vUv;
  void main() {
    float x = abs(vUv.x * 2.0 - 1.0);
    float sx = 1.0 - x * x * x;
    sx *= sx;
    float sy = smoothstep(0.0, 0.4, vUv.y) * (1.0 - smoothstep(0.6, 1.0, vUv.y));
    gl_FragColor = vec4(uColor * (sx * sy), 1.0);
    #include <colorspace_fragment>
  }
`;

/** Couche des objets vus dans la passe hors écran (en plus de la couche 0). */
const LAYER_RT = 1;

function glassGeometry(widthSegments: number, heightSegments: number) {
  const geo = new THREE.SphereGeometry(1, widthSegments, heightSegments);
  const pos = geo.attributes.position;
  const v = new THREE.Vector3();
  const s = (x: number) => Math.sign(x) * Math.pow(Math.abs(x), BODY.exponent);
  for (let i = 0; i < pos.count; i++) {
    v.fromBufferAttribute(pos, i);
    pos.setXYZ(i, s(v.x) * BODY.rx, s(v.y) * BODY.ry, s(v.z) * BODY.rz);
  }
  geo.computeVertexNormals();
  return geo;
}

/** Éclairage de studio : longues bandes douces, sans petits reflets carrés. */
function studioEnvironment(renderer: THREE.WebGLRenderer) {
  const studio = new THREE.Scene();
  studio.background = new THREE.Color("#050605");
  const strip = (w: number, h: number, x: number, y: number, z: number, k: number) => {
    const m = new THREE.Mesh(
      new THREE.PlaneGeometry(w, h),
      new THREE.MeshBasicMaterial({ color: new THREE.Color("#ffffff").multiplyScalar(k), side: THREE.DoubleSide }),
    );
    m.position.set(x, y, z);
    m.lookAt(0, 0, 0);
    studio.add(m);
  };
  strip(1.2, 9, -4.5, 1.5, 3, 3.0);
  strip(0.8, 9, 4.8, 0.5, -1.5, 1.4);
  strip(9, 0.6, 0, 5, 0, 0.8);
  const pmrem = new THREE.PMREMGenerator(renderer);
  const env = pmrem.fromScene(studio, 0.04).texture;
  pmrem.dispose();
  studio.traverse((o) => {
    if (o instanceof THREE.Mesh) {
      o.geometry.dispose();
      (o.material as THREE.Material).dispose();
    }
  });
  return env;
}

export function createCoreScene({ canvas, quality, motion, onSlow, onReady, still = false, filament = true }: Options): CoreScene {
  const high = quality === "high";
  // Fond opaque à la couleur exacte de la page : la jonction est invisible, et la
  // lumière additive du filament n'est pas écrêtée comme sur un fond transparent.
  const renderer = new THREE.WebGLRenderer({
    canvas,
    alpha: false,
    antialias: high,
    powerPreference: high ? "high-performance" : "low-power",
    preserveDrawingBuffer: still,
  });
  renderer.setClearColor(new THREE.Color(palette.bg), 1);
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  const maxDpr = still ? 1 : high ? 2 : 1.25;
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, maxDpr));

  const scene = new THREE.Scene();
  scene.environment = studioEnvironment(renderer);
  scene.environmentIntensity = 0.9;

  const camera = new THREE.PerspectiveCamera(CAMERA.fov, 1, 0.1, 50);
  camera.position.set(0, CAMERA.y, CAMERA.z);
  camera.lookAt(0, 0, 0);

  // Halo olive derrière l'objet (même dégradé que la salle 3D), fondu vers le fond de page.
  const haloCanvas = document.createElement("canvas");
  haloCanvas.width = haloCanvas.height = 256;
  const hctx = haloCanvas.getContext("2d")!;
  const grad = hctx.createRadialGradient(128, 128, 0, 128, 128, 128);
  grad.addColorStop(0, palette.olive900);
  grad.addColorStop(0.55, palette.olive750);
  grad.addColorStop(1, palette.bg);
  hctx.fillStyle = grad;
  hctx.fillRect(0, 0, 256, 256);
  const haloTex = new THREE.CanvasTexture(haloCanvas);
  haloTex.colorSpace = THREE.SRGBColorSpace;
  const halo = new THREE.Mesh(new THREE.PlaneGeometry(5.5, 5.5), new THREE.MeshBasicMaterial({ map: haloTex, toneMapped: false }));
  halo.position.z = -3;
  scene.add(halo);

  halo.layers.enable(LAYER_RT);

  // ----- passe hors écran : ce que le verre réfracte -----
  // Image linéaire en demi-flottants quand l'appareil sait les rendre (les reflets du filament
  // dépassent 1), sinon 8 bits en sRGB (décodé par le GPU à la lecture, sans bandes dans les noirs).
  const halfFloat = renderer.extensions.has("EXT_color_buffer_half_float") || renderer.extensions.has("EXT_color_buffer_float");
  const rt = new THREE.WebGLRenderTarget(1, 1, {
    type: halfFloat ? THREE.HalfFloatType : THREE.UnsignedByteType,
    depthBuffer: false,
    generateMipmaps: false,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
  });
  rt.texture.colorSpace = halfFloat ? THREE.LinearSRGBColorSpace : THREE.SRGBColorSpace;
  const rtScale = still ? 0.6 : high ? 0.55 : 0.4;

  // deux bandes de lumière douces derrière le bloc, dans la palette du site
  const softboxes = (
    [
      // [largeur, x, couleur, intensité]
      [0.9, -0.62, palette.text, 0.14],
      [0.32, 1.18, palette.lime, 0.07],
    ] as [number, number, string, number][]
  ).map(([w, x, hex, k]) => {
    const m = new THREE.Mesh(
      new THREE.PlaneGeometry(w, 4.4),
      new THREE.ShaderMaterial({
        uniforms: { uColor: { value: new THREE.Color(hex).multiplyScalar(k) } },
        vertexShader: SOFTBOX_VERTEX,
        fragmentShader: SOFTBOX_FRAGMENT,
        transparent: true,
        depthWrite: false,
        depthTest: false,
        blending: THREE.AdditiveBlending,
        toneMapped: false,
      }),
    );
    m.position.set(x, 0.1, -1.4);
    m.rotation.z = -0.16;
    m.layers.set(LAYER_RT);
    scene.add(m);
    return m;
  });

  const group = new THREE.Group();
  group.rotation.set(POSE.x, POSE.y, POSE.z);
  scene.add(group);

  // ----- verre -----
  // indice par canal (rouge < vert < bleu) : la dispersion reste légère, visible surtout sur les bords
  const glassUniforms = {
    uScene: { value: rt.texture },
    uResolution: { value: new THREE.Vector2(1, 1) },
    uIor: { value: new THREE.Vector3(1.44, 1.47, 1.505) },
    uRefract: { value: 0.11 },
    uAbsorb: { value: new THREE.Vector3(0.32, 0.16, 0.4) },
    uDepth: { value: BODY.rz * 2 },
    uRz: { value: BODY.rz },
  };
  const glassFront = new THREE.ShaderMaterial({
    uniforms: glassUniforms,
    vertexShader: GLASS_VERTEX,
    fragmentShader: GLASS_FRONT,
    side: THREE.FrontSide,
    transparent: true,
    depthWrite: false,
    toneMapped: false,
  });
  const glassBack = new THREE.ShaderMaterial({
    uniforms: glassUniforms,
    vertexShader: GLASS_VERTEX,
    fragmentShader: GLASS_BACK,
    side: THREE.BackSide,
    transparent: true,
    depthWrite: false,
    toneMapped: false,
  });
  const glassGeo = high ? glassGeometry(180, 120) : glassGeometry(96, 64);
  const back = new THREE.Mesh(glassGeo, glassBack);
  const front = new THREE.Mesh(glassGeo, glassFront);
  back.layers.set(LAYER_RT); // vue seulement à travers la face avant
  back.renderOrder = 1;
  front.renderOrder = 2;
  group.add(back, front);

  // ----- filament : la signature (traits extraits de docs/logo/rn-logo-v2.pdf) -----
  const curves = signatureCurves();
  const lengths = curves.map((c) => c.getLength());
  const dotLen = 0.06; // part de l'intro réservée au point final
  const total = lengths.reduce((a, l) => a + l, 0) * (1 + dotLen);
  let acc = 0;
  const spans = lengths.map((l) => {
    const span = { start: acc / total, len: l / total };
    acc += l;
    return span;
  });
  const dotStart = acc / total;

  const uniforms = {
    uTime: { value: 0 },
    uDraw: { value: 1 },
    uPulse: { value: motion ? 1 : 0 },
    uWave: { value: 0 },
    uGain: { value: 1 }, // atténué dans la passe hors écran : le reflet ne double pas le trait
  };
  const lime = new THREE.Color(palette.lime);
  const hot = new THREE.Color("#ffffff").lerp(lime, 0.4);
  const r = 0.02;
  // [rayon, couleur, opacité] — la gaine la plus large est retirée en qualité moyenne
  const layers: [number, THREE.Color, number][] = [
    ...(high ? ([[r * 5.5, lime, 0.06]] as [number, THREE.Color, number][]) : []),
    [r * 2.6, lime, high ? 0.16 : 0.2],
    [r, lime, 0.82],
    [r * 0.45, hot, 0.7],
  ];
  const filaments: THREE.Mesh[] = [];
  curves.forEach((curve, si) => {
    const segments = Math.max(24, Math.round(lengths[si] * (high ? 260 : 140)));
    const stroke = { uStart: { value: spans[si].start }, uLen: { value: spans[si].len } };
    for (const [radius, color, opacity] of layers) {
      const geo = new THREE.TubeGeometry(curve, segments, radius, high ? 10 : 6, false);
      // Matériau standard (même rendu que les maquettes validées) + tracé et impulsion injectés.
      const mat = new THREE.MeshBasicMaterial({
        vertexColors: true,
        transparent: true,
        opacity,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        toneMapped: false,
      });
      mat.onBeforeCompile = (shader) => {
        shader.uniforms.uTime = uniforms.uTime;
        shader.uniforms.uDraw = uniforms.uDraw;
        shader.uniforms.uPulse = uniforms.uPulse;
        shader.uniforms.uWave = uniforms.uWave;
        shader.uniforms.uGain = uniforms.uGain;
        shader.uniforms.uStart = stroke.uStart;
        shader.uniforms.uLen = stroke.uLen;
        shader.vertexShader = "varying float vU;\n" + shader.vertexShader.replace("#include <begin_vertex>", "#include <begin_vertex>\n  vU = uv.x;");
        shader.fragmentShader = FILAMENT_UNIFORMS + shader.fragmentShader.replace("#include <color_fragment>", FILAMENT_COLOR);
      };
      mat.customProgramCacheKey = () => "infinity-filament";
      const mesh = new THREE.Mesh(geo, mat);
      mesh.visible = filament;
      mesh.layers.enable(LAYER_RT);
      mesh.userData.color = color;
      // dessiné après le verre (comme sur les maquettes validées) : le verre ne l'éteint pas
      mesh.renderOrder = 3;
      group.add(mesh);
      filaments.push(mesh);
    }
  });

  // point final : petite perle de lumière, apparaît à la fin du tracé
  const [dx, dy, dr] = SIGNATURE_DOT;
  const dotMeshes = (
    [
      [dr * 2.4, lime, 0.14],
      [dr, lime, 0.85],
      [dr * 0.5, hot, 0.7],
    ] as [number, THREE.Color, number][]
  ).map(([radius, color, opacity]) => {
    const geo = new THREE.SphereGeometry(radius, 20, 14);
    const col = new Float32Array(geo.attributes.position.count * 3);
    for (let i = 0; i < col.length; i += 3) col.set([color.r, color.g, color.b], i);
    geo.setAttribute("color", new THREE.BufferAttribute(col, 3));
    const m = new THREE.Mesh(
      geo,
      new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, opacity, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false }),
    );
    m.position.set(dx, dy, SIGNATURE_Z);
    m.renderOrder = 3;
    m.visible = filament;
    m.layers.enable(LAYER_RT);
    group.add(m);
    return m;
  });
  // ----- éclats de verre en orbite (et quelques étincelles lime) -----
  // Dans la scène, pas dans le groupe : ils gravitent autour de l'objet sans tourner avec lui.
  const shardCount = still ? 0 : high ? 26 : 14;
  const moteCount = still ? 0 : high ? 16 : 9;
  const shardMat = new THREE.MeshStandardMaterial({
    color: new THREE.Color(palette.olive750),
    metalness: 0.35,
    roughness: 0.12,
    envMapIntensity: 2.2,
    transparent: true,
    opacity: 0.85,
    flatShading: true,
  });
  const shardGeo = new THREE.OctahedronGeometry(1, 0);
  const shards = new THREE.InstancedMesh(shardGeo, shardMat, Math.max(1, shardCount));
  shards.count = shardCount;
  const moteGeo = new THREE.IcosahedronGeometry(1, 0);
  const moteMat = new THREE.MeshBasicMaterial({ color: lime, transparent: true, opacity: 0.9, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false });
  const motes = new THREE.InstancedMesh(moteGeo, moteMat, Math.max(1, moteCount));
  motes.count = moteCount;
  shards.renderOrder = 0;
  motes.renderOrder = 4;
  // vus aussi à travers le verre quand ils passent derrière
  shards.layers.enable(LAYER_RT);
  motes.layers.enable(LAYER_RT);
  scene.add(shards, motes);
  type Orbiter = { a: number; speed: number; rx: number; ry: number; z: number; size: number; spin: THREE.Vector3; pos: THREE.Vector3; rot: THREE.Euler };
  const rand = (a: number, b: number) => a + Math.random() * (b - a);
  const makeOrbiters = (n: number, small: boolean): Orbiter[] =>
    Array.from({ length: n }, (_, i) => ({
      a: (i / n) * Math.PI * 2 + rand(-0.3, 0.3),
      speed: rand(0.05, 0.11) * (Math.random() < 0.5 ? 1 : -1) * (small ? 1.4 : 1),
      rx: rand(1.95, 2.3),
      ry: rand(1.25, 1.6),
      z: rand(-0.9, 0.9),
      size: small ? rand(0.012, 0.024) : rand(0.045, 0.11),
      spin: new THREE.Vector3(rand(-0.6, 0.6), rand(-0.6, 0.6), rand(-0.6, 0.6)),
      pos: new THREE.Vector3(),
      rot: new THREE.Euler(rand(0, 6), rand(0, 6), rand(0, 6)),
    }));
  const shardOrbit = makeOrbiters(shardCount, false);
  const moteOrbit = makeOrbiters(moteCount, true);
  const dummy = new THREE.Object3D();
  const pointerWorld = new THREE.Vector2(99, 99);
  const viewHalf = { w: 2.37, h: 1.78 };
  const updateOrbiters = (list: Orbiter[], mesh: THREE.InstancedMesh, t: number, dt: number) => {
    list.forEach((o, i) => {
      const ang = o.a + t * o.speed;
      const tx = Math.cos(ang) * o.rx;
      const ty = Math.sin(ang) * o.ry + Math.sin(t * 0.7 + i) * 0.04;
      // le pointeur écarte doucement les éclats, qui reviennent ensuite sur leur orbite
      const dx = tx - pointerWorld.x;
      const dy = ty - pointerWorld.y;
      const d = Math.hypot(dx, dy) || 1;
      const push = Math.max(0, 1 - d / 1.1) * 0.55;
      const k = 1 - Math.pow(0.0025, dt); // lissage indépendant de la fréquence d'images
      o.pos.x += (tx + (dx / d) * push - o.pos.x) * k;
      o.pos.y += (ty + (dy / d) * push - o.pos.y) * k;
      o.pos.z += (o.z - o.pos.z) * k;
      o.rot.x += o.spin.x * dt;
      o.rot.y += o.spin.y * dt;
      o.rot.z += o.spin.z * dt;
      dummy.position.copy(o.pos);
      dummy.rotation.copy(o.rot);
      dummy.scale.setScalar(o.size * reveal);
      dummy.updateMatrix();
      mesh.setMatrixAt(i, dummy.matrix);
    });
    mesh.instanceMatrix.needsUpdate = true;
  };
  // apparition des éclats quand la 3D prend le relais (ils sortent du verre)
  let reveal = 0;
  [shardOrbit, moteOrbit].forEach((list) => list.forEach((o) => o.pos.set(o.rx * 0.3 * Math.cos(o.a), o.ry * 0.3 * Math.sin(o.a), 0)));

  const showDot = (p: number) => dotMeshes.forEach((m) => (m.visible = filament && p >= dotStart));

  // Luminosité selon la profondeur dans le verre (z local) : les parties en retrait s'atténuent.
  for (const m of filaments) {
    const p = m.geometry.attributes.position;
    const c = m.userData.color as THREE.Color;
    const col = new Float32Array(p.count * 3);
    for (let i = 0; i < p.count; i++) {
      const k = THREE.MathUtils.clamp((p.getZ(i) - (SIGNATURE_Z - RELIEF)) / (2 * RELIEF), 0, 1);
      const f = 0.55 + 0.45 * k;
      col[i * 3] = c.r * f;
      col[i * 3 + 1] = c.g * f;
      col[i * 3 + 2] = c.b * f;
    }
    m.geometry.setAttribute("color", new THREE.BufferAttribute(col, 3));
  }

  // ----- taille -----
  const resize = () => {
    const w = canvas.clientWidth || 1;
    const h = canvas.clientHeight || 1;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    const buf = renderer.getDrawingBufferSize(glassUniforms.uResolution.value);
    rt.setSize(Math.max(1, Math.round(buf.x * rtScale)), Math.max(1, Math.round(buf.y * rtScale)));
  };

  // Les deux passes : hors écran (couche LAYER_RT) puis l'écran (couche 0).
  const draw = () => {
    camera.layers.set(LAYER_RT);
    uniforms.uGain.value = 0.4;
    renderer.setRenderTarget(rt);
    renderer.render(scene, camera);
    renderer.setRenderTarget(null);
    camera.layers.set(0);
    uniforms.uGain.value = 1;
    renderer.render(scene, camera);
  };
  resize();
  const ro = still ? null : new ResizeObserver(() => {
    resize();
    if (!running) draw();
  });
  ro?.observe(canvas);

  // ----- boucle -----
  const pointer = { x: 0, y: 0 };
  let pointerOn = false;
  const target: { x: number; y: number } = { x: POSE.x, y: POSE.y };
  let spinVel = 0; // vitesse de rotation donnée au glisser
  let spinOff = 0; // décalage de rotation accumulé (revient doucement à la pose lisible)
  let waveStart = -1;
  let running = false;
  let raf = 0;
  let last = 0;
  let t = 0;
  let readySent = false;
  const minFrame = high ? 0 : 1000 / 30; // qualité moyenne : 30 images / s
  const probe = { n: 0, sum: 0, done: !onSlow };

  const frame = (now: number) => {
    raf = requestAnimationFrame(frame);
    const dt = last ? now - last : 16;
    if (dt < minFrame - 1) return;
    last = now;

    if (!probe.done) {
      probe.n++;
      if (probe.n > 10) probe.sum += dt; // on ignore les premières images (compilation)
      if (probe.n === 70) {
        probe.done = true;
        if (probe.sum / 60 > 45) onSlow?.();
      }
    }

    const s = Math.min(dt, 50) / 1000;
    t += s;
    uniforms.uTime.value = t;
    // inertie du glisser, puis retour lent vers la pose où la signature se lit
    spinOff += spinVel * s;
    spinVel *= Math.pow(0.06, s);
    spinOff += (0 - spinOff) * (1 - Math.pow(0.35, s));
    if (motion) {
      // rotation lente et posée (aller-retour ample sur ~25 s), légère lévitation
      target.y = POSE.y + Math.sin(t * 0.25) * 0.42 + pointer.x * 0.35 + spinOff;
      target.x = POSE.x + Math.sin(t * 0.17) * 0.07 - pointer.y * 0.2;
      group.position.y = Math.sin(t * 0.55) * 0.045;
    } else target.y = POSE.y + spinOff;
    const ease = 1 - Math.pow(0.02, s);
    group.rotation.y += (target.y - group.rotation.y) * ease;
    group.rotation.x += (target.x - group.rotation.x) * ease;
    // onde de lumière : parcourt la signature en 1,1 s
    if (waveStart >= 0) {
      const w = (t - waveStart) / 1.1;
      uniforms.uWave.value = w <= 1.15 ? w * 1.15 : 0;
      if (w > 1.15) waveStart = -1;
    }
    if (shardCount) {
      reveal = Math.min(1, reveal + s / 1.6);
      const pw = pointerOn ? { x: pointer.x * viewHalf.w, y: -pointer.y * viewHalf.h } : { x: 99, y: 99 };
      pointerWorld.set(pw.x, pw.y);
      updateOrbiters(shardOrbit, shards, t, s);
      updateOrbiters(moteOrbit, motes, t, s);
    }
    draw();
    if (!readySent) {
      readySent = true;
      onReady?.();
    }
  };

  const setRunning = (on: boolean) => {
    if (still || on === running) return;
    running = on;
    if (on) {
      last = 0;
      raf = requestAnimationFrame(frame);
    } else cancelAnimationFrame(raf);
  };

  const renderOnce = () => {
    draw();
    if (!readySent) {
      readySent = true;
      onReady?.();
    }
  };

  const onLost = (e: Event) => {
    e.preventDefault();
    setRunning(false);
    onSlow?.();
  };
  canvas.addEventListener("webglcontextlost", onLost);

  if (still) renderOnce();

  return {
    setRunning,
    setDraw: (p) => {
      uniforms.uDraw.value = Math.max(0, Math.min(1, p));
      showDot(uniforms.uDraw.value);
      if (!running) draw();
    },
    setPointer: (x, y) => {
      pointer.x = x;
      pointer.y = y;
    },
    spin: (v) => {
      spinVel = Math.max(-6, Math.min(6, spinVel + v));
    },
    wave: () => {
      waveStart = t;
    },
    setPointerActive: (on) => {
      pointerOn = on;
    },
    renderOnce,
    dispose: () => {
      setRunning(false);
      ro?.disconnect();
      canvas.removeEventListener("webglcontextlost", onLost);
      glassGeo.dispose();
      glassBack.dispose();
      glassFront.dispose();
      rt.dispose();
      softboxes.forEach((m) => {
        m.geometry.dispose();
        (m.material as THREE.Material).dispose();
      });
      [...filaments, ...dotMeshes].forEach((m) => {
        m.geometry.dispose();
        (m.material as THREE.Material).dispose();
      });
      shardGeo.dispose();
      shardMat.dispose();
      moteGeo.dispose();
      moteMat.dispose();
      shards.dispose();
      motes.dispose();
      scene.environment?.dispose();
      halo.geometry.dispose();
      (halo.material as THREE.Material).dispose();
      haloTex.dispose();
      renderer.dispose();
    },
  };
}

/** Projette la signature (pose de repos) sur l'écran : sert aux SVG de l'image fixe. */
export function projectSignature(width: number, height: number) {
  const camera = new THREE.PerspectiveCamera(CAMERA.fov, width / height, 0.1, 50);
  camera.position.set(0, CAMERA.y, CAMERA.z);
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld(true);
  const group = new THREE.Object3D();
  group.rotation.set(POSE.x, POSE.y, POSE.z);
  group.updateMatrixWorld(true);
  const toScreen = (v: THREE.Vector3) => {
    const p = v.applyMatrix4(group.matrixWorld).project(camera);
    return [((p.x + 1) / 2) * width, ((1 - p.y) / 2) * height] as [number, number];
  };
  const curves = signatureCurves();
  const lengths = curves.map((c) => c.getLength());
  const strokes = curves.map((c, i) => {
    const n = Math.max(12, Math.round(lengths[i] * 90));
    return Array.from({ length: n + 1 }, (_, k) => toScreen(c.getPointAt(k / n)));
  });
  const [dx, dy, dr] = SIGNATURE_DOT;
  const c = toScreen(new THREE.Vector3(dx, dy, SIGNATURE_Z));
  const edge = toScreen(new THREE.Vector3(dx + dr, dy, SIGNATURE_Z));
  return { strokes, lengths, dot: [c[0], c[1], Math.abs(edge[0] - c[0])] as [number, number, number] };
}
