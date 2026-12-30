import * as THREE from 'three';
import { GLTFLoader } from './vendor/GLTFLoader.js';
import { MeshoptDecoder } from './vendor/meshopt_decoder.module.js';

const $ = id => document.getElementById(id);
const K = 1.08;                       // model units -> metres
const EYE = 1.5, R = .2;              // eye height (m), body radius (model units)
const L = 5.53, W = 3.92, H = 2.59, YP = 2.63, XE = 7.35;
const P = (x, y, z = 0) => new THREE.Vector3(x * K, z * K, -y * K);   // plan coords -> three.js
const coarse = matchMedia('(pointer:coarse)').matches, calm = matchMedia('(prefers-reduced-motion:reduce)').matches;
$('help').textContent = coarse ? 'Left circle to walk, drag to look around, tap the floor to go there.' : 'Drag to look around, W A S D or arrow keys to walk, click the floor to go there.';

/* ---------- light
   Three separate light bakes (daylight, ceiling spots, bedside lamps) are mixed live by uMix, so each can be dimmed on its own.
   Reflections come from rendered panoramas mixed the same way, corrected for the shape of the room; the floor also mirrors the room softly. */
const C = THREE.ShaderChunk, v3 = (x, y, z) => `vec3(${x.toFixed(4)}, ${y.toFixed(4)}, ${z.toFixed(4)})`, pv = (x, y, z) => v3(x * K, z * K, -y * K);
const PROBES = [[1.55, 1.75, 1.25], [4.6, 1.45, 1.3], [6.3, 3.25, 1.35]], PFILE = [1, 2, 3];
const uMix = { value: new THREE.Vector3(1, 1, 1) }, envs = [0, 1, 2].map(() => ({ value: null })), uFloor = { value: null }, uFloorOn = { value: 0 }, uRes = { value: new THREE.Vector2(1, 1) };
C.tonemapping_pars_fragment = C.tonemapping_pars_fragment.replace('vec3 CustomToneMapping( vec3 color ) { return color; }',
  'vec3 CustomToneMapping( vec3 color ) { color *= toneMappingExposure; vec3 o = max( color - .45, 0. ); return min( color, vec3( .45 ) ) + .5 * ( 1. - exp( - o / .5 ) ); }');
C.envmap_physical_pars_fragment = C.envmap_physical_pars_fragment.replace(
  /vec4 envMapColor = textureCubeUV\( envMap, envMapRotation \* reflectVec, roughness \);/, 'vec4 envMapColor = vec4( roomEnv( reflectVec, roughness ), 1. );');
const ROOM = `
  varying vec3 vWp; uniform vec3 uMix; uniform sampler2D envA, envB, envC;
  vec3 boxed( vec3 r, vec3 lo, vec3 hi, vec3 pc ) { vec3 q = r + vec3( 1e-5 ), t = max( ( hi - vWp ) / q, ( lo - vWp ) / q ); return normalize( vWp + r * max( min( min( t.x, t.y ), t.z ), 0. ) - pc ); }
  vec3 roomEnv( vec3 r, float rough ) {
    if ( vWp.x > ${(L * K).toFixed(3)} ) return textureCubeUV( envC, boxed( r, ${v3(L * K, 0, -W * K)}, ${v3(XE * K, H * K, -YP * K)}, ${pv(...PROBES[2])} ), rough ).rgb;
    vec3 lo = ${v3(0, 0, -W * K)}, hi = ${v3(L * K, H * K, 0)}; float k = smoothstep( ${(2.2 * K).toFixed(3)}, ${(4 * K).toFixed(3)}, vWp.x );
    vec3 a = k < 1. ? textureCubeUV( envA, boxed( r, lo, hi, ${pv(...PROBES[0])} ), rough ).rgb : vec3( 0. ), b = k > 0. ? textureCubeUV( envB, boxed( r, lo, hi, ${pv(...PROBES[1])} ), rough ).rgb : vec3( 0. );
    return mix( a, b, k );
  }`;
const LAMPS = `
  { vec3 lit = roomLight(); irradiance += lit * PI;
    #if defined( USE_ENVMAP ) && defined( STANDARD )
      vec3 rad = getIBLRadiance( geometryViewDir, geometryNormal, material.roughness );
      #ifdef FLOOR
        if ( uFloorOn > 0. ) { vec2 q = vec2( gl_FragCoord.x, uRes.y - gl_FragCoord.y ) / uRes + geometryNormal.xy * 0. + ( normal.xy - nonPerturbedNormal.xy ) * .05;
          float d = length( vViewPosition ), l = clamp( 1.2 + 5. * material.roughness - .15 * d, 1.2, 4. ); vec2 e = exp2( l ) / uRes; vec3 m = textureLod( uFloor, q, l ).rgb * .28;
          m += .18 * ( textureLod( uFloor, q + e * vec2( .7, .3 ), l ).rgb + textureLod( uFloor, q + e * vec2( -.3, .7 ), l ).rgb + textureLod( uFloor, q + e * vec2( -.7, -.3 ), l ).rgb + textureLod( uFloor, q + e * vec2( .3, -.7 ), l ).rgb ); rad = mix( rad, m, uFloorOn ); }
      #endif
      float lum = dot( lit, vec3( .3, .6, .1 ) ), full = dot( uMix, vec3( .30, .08, .02 ) ) + .004;      // corners and undersides reflect less
      radiance += rad * mix( .25, 1., smoothstep( 0., .8, lum / full ) );
    #endif
  }`;
const CORNER = `varying vec3 vDay, vSpot, vLamp; vec3 roomLight() { return 4. * ( vDay * uMix.x + vSpot * uMix.y + vLamp * uMix.z ); }`;
const MAPPED = `varying vec2 vLm; uniform sampler2D lmAll; vec3 roomLight() { return texture2D( lmAll, vLm ).rgb; }`;      // already mixed by mixLight()
const MATTE = new Set(['wall', 'ceil', 'linen', 'pillowcase', 'cotton', 'cushion', 'drape', 'liner', 'terry', 'petal', 'leaf', 'clay', 'kerb', 'skirt', 'pink', 'red', 'yellow']);      // too dull to reflect anything: skip that work
function patch(m, group, floor) {
  const corner = group === 'deco';
  if (floor) m.defines = { ...m.defines, FLOOR: 1 };
  m.onBeforeCompile = s => {
    Object.assign(s.uniforms, { uMix, envA: envs[0], envB: envs[1], envC: envs[2], uFloor, uFloorOn, uRes });
    if (!corner) s.uniforms.lmAll = lmAll[group];
    s.vertexShader = s.vertexShader.replace('#include <common>', '#include <common>\nvarying vec3 vWp; ' + (corner ? 'attribute vec3 _day, _spot, _lamp; varying vec3 vDay, vSpot, vLamp;' : 'attribute vec2 lmuv; varying vec2 vLm;'))
      .replace('#include <project_vertex>', '#include <project_vertex>\nvWp = ( modelMatrix * vec4( transformed, 1. ) ).xyz; ' + (corner ? 'vDay = _day; vSpot = _spot; vLamp = _lamp;' : 'vLm = lmuv;'));
    s.fragmentShader = s.fragmentShader.replace('#include <envmap_physical_pars_fragment>', '#ifdef USE_ENVMAP\n' + ROOM + '\n#else\nvarying vec3 vWp; uniform vec3 uMix;\n#endif\n' + (corner ? CORNER : MAPPED) + '\nuniform sampler2D uFloor; uniform float uFloorOn; uniform vec2 uRes;\n#include <envmap_physical_pars_fragment>')
      .replace('#include <lights_fragment_maps>', LAMPS);
  };
  m.customProgramCacheKey = () => 'v3' + (corner ? 'c' : 'm') + (floor ? 'f' : '');
  m.userData.matte = MATTE.has(m.userData.n);
}

const renderer = new THREE.WebGLRenderer({ canvas: $('view'), antialias: true, powerPreference: 'high-performance' });
renderer.toneMapping = THREE.CustomToneMapping; renderer.toneMappingExposure = 1; renderer.info.autoReset = false;
const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(70, 1, .05, 90);
camera.rotation.order = 'YXZ';

/* ---------- materials, as set up in the Blender scene (assets/scene.json) */
const DUSK = [.075, .115, .25], mats = {}, tex = {}, solid = [], floors = []; let info;
const TWO = new Set(['drape', 'liner', 'petal', 'pink', 'red', 'yellow', 'leaf', 'terry']);
function share(k, rep, data) {
  const id = k + '|' + (rep || '') + (data ? 'd' : ''); if (tex[id]) return tex[id];
  const t = tex['t_' + k].clone(); t.colorSpace = data ? THREE.NoColorSpace : THREE.SRGBColorSpace; if (rep) t.repeat.set(...rep); t.needsUpdate = true; return tex[id] = t;
}
function material(name, group) {
  const key = group + '/' + name; if (mats[key]) return mats[key]; const d = info.mats[name]; let m;
  if (name === 'tumbler') { m = new THREE.MeshPhysicalMaterial({ roughness: .02, metalness: 0, transparent: true, opacity: .16, depthWrite: false, side: THREE.DoubleSide, color: 0xffffff, specularIntensity: 1 }); m.onBeforeCompile = s => { Object.assign(s.uniforms, { uMix, envA: envs[0], envB: envs[1], envC: envs[2] }); s.vertexShader = s.vertexShader.replace('#include <common>', '#include <common>\nvarying vec3 vWp;').replace('#include <project_vertex>', '#include <project_vertex>\nvWp = ( modelMatrix * vec4( transformed, 1. ) ).xyz;');
      s.fragmentShader = s.fragmentShader.replace('#include <envmap_physical_pars_fragment>', ROOM + '\n#include <envmap_physical_pars_fragment>').replace('#include <opaque_fragment>', 'outgoingLight = totalSpecular * 2.2; diffuseColor.a = clamp( .05 + 1.6 * dot( totalSpecular, vec3( .33 ) ) + .5 * pow( 1. - abs( dot( normalize( normal ), normalize( vViewPosition ) ) ), 3. ), 0., .9 );\n#include <opaque_fragment>'); }; m.customProgramCacheKey = () => 'glass'; }
  else if (group === 'glow') { m = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }); if (d.e) m.userData.glow = [d.e.map(v => v * d.es), d.g === 'lamp' ? 'z' : 'y', d.g === 'lamp' ? [.42, .35, .25] : [.5, .5, .48]]; else m.color.setScalar(.8); }
  else {
    m = new THREE.MeshStandardMaterial({ metalness: d.m, side: TWO.has(name) || group === 'deco' ? THREE.DoubleSide : THREE.FrontSide });
    if (d.c.t) m.map = share(d.c.t, d.c.rep); else m.color.setRGB(...d.c);
    if (d.r.t) m.roughnessMap = share(d.r.t, d.r.rep, true), m.roughness = 1; else m.roughness = Math.max(.05, d.r);
    if (d.n) m.normalMap = share(d.n.t, d.n.rep, true), m.normalScale.set(d.n.s, -d.n.s);
    m.userData.n = name; if (coarse && (name === 'wall' || name === 'ceil')) m.normalMap = null; m.envMapIntensity = Math.min(1, d.sp * 2); patch(m, group, name === 'floor');
  }
  m.name = name; return mats[key] = m;
}

/* The view outside closes on every side: horizon pictures all round, shrubs below, sky above. */
function outdoors() {
  scene.traverse(o => { if (o.isMesh && ['forest', 'side', 'green'].includes(o.material.name || '')) o.visible = false; });
  scene.background = new THREE.Color().setRGB(145 / 255, 192 / 255, 236 / 255, THREE.SRGBColorSpace);
  const G = -4.43, T = 55, X0 = -8, X1 = 32, Y0 = -9, Y1 = W + 8;
  const add = (name, pts, uv) => {        // four corners: top left, top right, bottom right, bottom left
    const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(pts.flatMap(([x, y, z]) => [x * K, z * K, -y * K]), 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(pts.flatMap(uv), 2)); g.setIndex([0, 3, 2, 0, 2, 1]);
    const m = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ map: tex[name], toneMapped: false, side: THREE.DoubleSide })); m.name = 'outside'; m.material.userData.dim = [m.material.color.clone(), DUSK]; mats['out' + name + scene.children.length] = m.material; scene.add(m);
  };
  const wall = (a, b, t = T) => [[...a, t], [...b, t], [...b, G], [...a, G]], fv = z => (8.49 - z) / 12.92;
  add('forest', wall([X0, Y0], [X0, Y1]), ([, y, z]) => [(y + 10) / 27.27, fv(z)]);
  add('forest', wall([X1, Y0], [X0, Y0]), ([x, , z]) => [(6.5 - x) / 27.27, fv(z)]);
  add('forest', wall([X1, Y1], [X1, Y0]), ([, y, z]) => [(y + 3) / 27.27, fv(z)]);
  add('side', wall([X0, Y1], [X1, Y1]), ([x, , z]) => [(x + 6) / 27.27, (6 - z) / 12]);
  add('green', wall([XE + 1.6, 9], [XE + 1.6, -1.5], 9), ([, y, z]) => [(W + 1.6 - y) / 3.4, (4 - z) / 3.4]);
  add('ground', [[X0, Y1, G], [X1, Y1, G], [X1, Y0, G], [X0, Y0, G]], ([x, y]) => [x / 5, y / 5]);
}

/* ---------- loading, with real progress */
const HI = !coarse && renderer.capabilities.maxTextureSize >= 8192;      // phones and tablets get smaller light pictures
let got = 0, TOTAL = 1;
async function bytes(url) {
  const r = await fetch(url); if (!r.ok) throw new Error(url + ' ' + r.status);
  const rd = r.body.getReader(), parts = [];
  for (;;) { const { done, value } = await rd.read(); if (done) break; parts.push(value); got += value.length; $('prog').value = Math.min(98, got / TOTAL * 100); }
  return new Blob(parts);
}
async function loadTex(n) {
  const light = n.startsWith('l_'), probe = n.startsWith('p_'), own = n.startsWith('t_'), blob = await bytes(`assets/${n}${light && !HI ? '_s' : ''}.webp`);
  let b = await createImageBitmap(blob, { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
  if (own && !HI && b.width > 600 && n !== 't_floor') { const s = b; b = await createImageBitmap(s, { resizeWidth: s.width >> 1, resizeHeight: s.height >> 1, resizeQuality: 'high' }); s.close(); }
  const t = new THREE.Texture(b); t.flipY = false; t.colorSpace = light || probe || own ? THREE.NoColorSpace : THREE.SRGBColorSpace; tex[n] = t;
  if (light || probe) { t.generateMipmaps = false; t.minFilter = THREE.LinearFilter; if (probe) t.wrapS = THREE.RepeatWrapping; }
  else { const far = n === 'side' || n === 'forest'; t.wrapS = THREE.RepeatWrapping; t.wrapT = far ? THREE.ClampToEdgeWrapping : t.wrapS; t.anisotropy = Math.min(coarse ? 4 : 8, renderer.capabilities.getMaxAnisotropy()); }
  if (!own) t.needsUpdate = true;
}
async function loadGlb(n, small) {
  const l = new GLTFLoader(); if (small) l.setMeshoptDecoder(MeshoptDecoder);
  const b64 = await (await bytes(`assets/${n}${small ? '' : '.plain'}.txt`)).text();   // base64 GLB: some hosts won't serve .glb to visitors
  const g = await l.parseAsync(Uint8Array.from(atob(b64), c => c.charCodeAt(0)).buffer, '');
  return () => { g.scene.traverse(o => { if (o.isMesh) { const a = o.geometry.attributes; if (a.uv1) o.geometry.setAttribute('lmuv', a.uv1); const nm = o.material.name; o.material = material(nm, n); if (nm === 'floor') floors.push(o); o.matrixAutoUpdate = false; o.updateMatrix(); if (n !== 'glow') solid.push(o); } }); scene.add(g.scene); };
}
async function load() {
  info = await (await fetch('assets/scene.json')).json(); TOTAL = HI ? info.bytes[0] : info.bytes[1];
  const small = await MeshoptDecoder.ready.then(() => true, () => false);     // plain files if WebAssembly is blocked
  const G = ['day', 'spot', 'lamp'], names = [...['shell', 'furn'].flatMap(g => G.map(l => `l_${g}_${l}`)), ...PFILE.flatMap(i => G.map(l => `p_${i}_${l}`)), ...info.tex.map(t => 't_' + t), 'forest', 'side', 'green', 'ground'];
  const [adds] = await Promise.all([Promise.all(['shell', 'furn', 'glow', 'deco'].map(n => loadGlb(n, small))), ...names.map(loadTex)]);
  mixLight(); capture(); adds.forEach(f => f()); for (const m of Object.values(mats)) if (m.isMeshStandardMaterial && !m.userData.matte) m.envMap = envs[0].value; outdoors(); applyLight();
}
/* the three light bakes are added together once, whenever a light changes */
const lmAll = { shell: { value: null }, furn: { value: null } }; let adder;
function mixLight() {
  adder ??= new THREE.ShaderMaterial({ depthTest: false, depthWrite: false, toneMapped: false, uniforms: { a: { value: null }, b: { value: null }, c: { value: null }, w: uMix, k: { value: new THREE.Vector3() } }, vertexShader: 'varying vec2 u; void main() { u = uv; gl_Position = vec4( position.xy, 0., 1. ); }',
    fragmentShader: 'varying vec2 u; uniform sampler2D a, b, c; uniform vec3 w, k; void main() { vec3 g = vec3( 2.5 ); gl_FragColor = vec4( pow( texture2D( a, u ).rgb, g ) * k.x * w.x + pow( texture2D( b, u ).rgb, g ) * k.y * w.y + pow( texture2D( c, u ).rgb, g ) * k.z * w.z, 1. ); }' });
  quad.material = adder; const size = HI ? 4096 : 2048;
  for (const g of ['shell', 'furn']) { const t = lmAll[g].rt ??= new THREE.WebGLRenderTarget(size, size, { type: THREE.UnsignedInt101111Type, format: THREE.RGBFormat, depthBuffer: false }); ['day', 'spot', 'lamp'].forEach((l, i) => { adder.uniforms['abc'[i]].value = tex[`l_${g}_${l}`]; adder.uniforms.k.value.setComponent(i, info.light[`${g}_${l}`]); });
    renderer.setRenderTarget(t); renderer.render(quad, flatCam); lmAll[g].value = t.texture; }
  renderer.setRenderTarget(null);
}
/* reflections: mix the three rendered panoramas for each spot, then blur them for rough surfaces */
let pmrem, blend, eq; const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2)), flatCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1); quad.frustumCulled = false; let rts = [null, null, null];
function capture() {
  blend ??= new THREE.ShaderMaterial({ depthTest: false, depthWrite: false, toneMapped: false, uniforms: { a: { value: null }, b: { value: null }, c: { value: null }, w: uMix }, vertexShader: 'varying vec2 u; void main() { u = uv; gl_Position = vec4( position.xy, 0., 1. ); }',
    fragmentShader: 'varying vec2 u; uniform sampler2D a, b, c; uniform vec3 w; void main() { vec2 q = vec2( u.x + .25, 1. - u.y ); vec3 g = vec3( 2.5 ); gl_FragColor = vec4( 8. * ( pow( texture2D( a, q ).rgb, g ) * w.x + pow( texture2D( b, q ).rgb, g ) * w.y + pow( texture2D( c, q ).rgb, g ) * w.z ), 1. ); }' });
  quad.material = blend; eq ??= new THREE.WebGLRenderTarget(1024, 512, { type: THREE.HalfFloatType, depthBuffer: false }); eq.texture.mapping = THREE.EquirectangularReflectionMapping; pmrem ??= new THREE.PMREMGenerator(renderer);
  PFILE.forEach((p, i) => { ['day', 'spot', 'lamp'].forEach((l, j) => { blend.uniforms['abc'[j]].value = tex[`p_${p}_${l}`]; }); renderer.setRenderTarget(eq); renderer.render(quad, flatCam); renderer.setRenderTarget(null); rts[i] = pmrem.fromEquirectangular(eq.texture, rts[i]); envs[i].value = rts[i].texture; });
}
/* soft floor mirror (computers only): the room drawn once more, upside down and smaller */
let mrt = null; const mcam = new THREE.PerspectiveCamera(), under = new THREE.Plane(new THREE.Vector3(0, 1, 0), -.004), Sy = new THREE.Matrix4().makeScale(1, -1, 1); let mirrorOK = !coarse;
function mirror() {
  uFloorOn.value = 0; if (!mirrorOK || !started && !comparing) return;
  const s = renderer.getDrawingBufferSize(new THREE.Vector2()), w = s.x / 3 | 0, h = s.y / 3 | 0; uRes.value.copy(s);
  mrt ??= new THREE.WebGLRenderTarget(w, h, { type: THREE.HalfFloatType, generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter }); if (mrt.width !== w || mrt.height !== h) mrt.setSize(w, h);
  camera.updateMatrixWorld(); mcam.matrixAutoUpdate = false; mcam.matrixWorldAutoUpdate = false; mcam.matrixWorld.copy(Sy).multiply(camera.matrixWorld).multiply(Sy); mcam.matrixWorldInverse.copy(mcam.matrixWorld).invert();
  mcam.projectionMatrix.copy(camera.projectionMatrix); mcam.projectionMatrix.elements[9] *= -1; mcam.projectionMatrixInverse.copy(mcam.projectionMatrix).invert();
  const tm = renderer.toneMapping, tv = tape.visible; tape.visible = false; floors.forEach(f => { f.visible = false; }); renderer.toneMapping = THREE.NoToneMapping; renderer.clippingPlanes = [under]; uFloor.value = null;
  renderer.setRenderTarget(mrt); renderer.clear(); renderer.render(scene, mcam); renderer.setRenderTarget(null);
  renderer.clippingPlanes = []; renderer.toneMapping = tm; tape.visible = tv; floors.forEach(f => { f.visible = true; }); uFloor.value = mrt.texture; uFloorOn.value = 1;
}

/* ---------- day / evening / lamps. The evening is simulated: the same room lit only by its own ceiling spots and bedside lamps */
let hold = 40, eveTo = 0, lampOn = true, eveNow = 0, beat = 0; const SKY = new THREE.Color().setRGB(145 / 255, 192 / 255, 236 / 255, THREE.SRGBColorSpace), goal = new THREE.Vector3(1, 1, 1);
function aim() { goal.set(eveTo ? .004 : 1, eveTo ? 1.6 : 1, !lampOn ? 0 : eveTo ? 2.4 : 1); }
function applyLight() {
  const v = eveNow; scene.background.copy(SKY).multiply(new THREE.Color(1 + (DUSK[0] - 1) * v, 1 + (DUSK[1] - 1) * v, 1 + (DUSK[2] - 1) * v));
  for (const m of Object.values(mats)) { if (m.userData.dim) { const [c, d] = m.userData.dim; m.color.setRGB(...['r', 'g', 'b'].map((k, i) => c[k] * (1 + (d[i] - 1) * v))); }
    if (m.userData.glow) { const [e, ch, off] = m.userData.glow, w = Math.min(1.3, uMix.value[ch]); m.color.setRGB(...e.map((x, i) => x * w + off[i] * uMix.value.x)); } }
  if (!coarse || beat % 3 === 0 || uMix.value.equals(goal)) mixLight(); hold = 40; dirty = 2;
}
function lightStep(dt, now) {
  const d = goal.clone().sub(uMix.value), left = d.length() + Math.abs(eveTo - eveNow); if (!left) return;
  if (now || left < .01) { uMix.value.copy(goal); eveNow = eveTo; applyLight(); capture(); beat = 0; return; }
  const k = 1 - Math.exp(-dt * 5); uMix.value.addScaledVector(d, k); eveNow += (eveTo - eveNow) * k; beat++; applyLight(); if (!coarse && beat % 8 === 0) capture();
}
function setEvening(v, now) { eveTo = v ? 1 : 0; aim(); $('eve').setAttribute('aria-pressed', !!v); document.body.classList.toggle('night', !!v); if (v) hint('Evening light is simulated, not photographed'); if (now || calm) lightStep(0, true); dirty = 2; }
function setLamps(v, now) { lampOn = v; aim(); $('lamp').setAttribute('aria-checked', !!v); if (now || calm) lightStep(0, true); dirty = 2; }

/* ---------- tape measure: tap two points on anything */
const tape = new THREE.Group(), ends = [0, 1].map(() => new THREE.Mesh(new THREE.SphereGeometry(1, 16, 12), new THREE.MeshBasicMaterial({ color: 0xffffff, depthTest: false, toneMapped: false })));
const rope = new THREE.Mesh(new THREE.CylinderGeometry(1, 1, 1, 8).translate(0, .5, 0), new THREE.MeshBasicMaterial({ color: 0xffffff, depthTest: false, toneMapped: false }));
for (const o of [rope, ...ends]) { o.renderOrder = 9; o.visible = false; tape.add(o); } scene.add(tape);
let measuring = false, pts = [];
function setMeasure(v) { measuring = v; $('meas').setAttribute('aria-pressed', v); if (v) { stopAuto(); hint('Tap two points to measure between them'); } else { pts = []; hint(''); } showTape(); }
const feet = m => { let n = Math.round(m / .0254); return `${n / 12 | 0} ft ${n % 12} in`; };
function showTape() { ends.forEach((e, i) => { e.visible = !!pts[i]; if (pts[i]) e.position.copy(pts[i]); }); rope.visible = pts.length === 2; $('len').hidden = pts.length !== 2; if (pts.length === 2) $('len').textContent = `about ${pts[0].distanceTo(pts[1]).toFixed(2)} m · ${feet(pts[0].distanceTo(pts[1]))}`; dirty = 2; }
function tapMeasure() { const h = ray.intersectObjects(solid, false)[0]; if (!h) return; if (pts.length === 2) pts = []; pts.push(h.point.clone()); showTape(); if (pts.length === 1) hint('Now tap the second point'); else hint('Estimated from photos. Tap again to measure something else'); }
function placeTape() {
  if (!pts.length) return;
  ends.forEach((e, i) => { if (pts[i]) e.scale.setScalar(.0075 * Math.max(.25, camera.position.distanceTo(pts[i])) * camera.fov / 66); });
  if (pts.length < 2) return; const d = pts[1].clone().sub(pts[0]), l = d.length() || 1e-4, mid = pts[0].clone().addScaledVector(d, .5), t = .0022 * Math.max(.3, camera.position.distanceTo(mid));
  rope.position.copy(pts[0]); rope.scale.set(t, l, t); rope.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), d.divideScalar(l));
  const q = mid.project(camera), el = $('len'), off = q.z > 1 || Math.abs(q.x) > 1.1 || Math.abs(q.y) > 1.1; el.style.visibility = off ? 'hidden' : ''; el.style.transform = `translate(${((q.x + 1) / 2 * innerWidth).toFixed(1)}px,${((1 - q.y) / 2 * innerHeight - 26).toFixed(1)}px) translate(-50%,-50%)`;
}
let hintT; function hint(t) { const h = $('hint'); h.textContent = t; h.classList.toggle('on', !!t); clearTimeout(hintT); if (t) hintT = setTimeout(() => h.classList.remove('on'), 4200); }

/* ---------- walking */
const RECTS = [[2.36, 4.23, 1.82, 4], [1.92, 2.34, 3.48, 4], [4.25, 4.67, 3.48, 4], [1.53, 3.8, -1, .47], [3.72, 6, -1, .56], [4.98, 6, .5, 1.47], [4.97, 6, 1.46, 2.41], [.22, .31, -1, .93], [L, 9, -1, YP], [6.5, 7.08, YP, YP + .24]];
const DISCS = [[4.59, .55, .30], [1.33, 2.20, .30], [.65, 1.52, .30], [.78, 2.10, .27], [.70, 2.98, .38]];
const me = { x: 1.0, y: .62, yaw: .82, pitch: -.06 };
function collide(p) {
  for (let k = 0; k < 3; k++) {
    for (const [a, b, c, d] of RECTS) {
      const qx = Math.min(b, Math.max(a, p.x)), qy = Math.min(d, Math.max(c, p.y)), dx = p.x - qx, dy = p.y - qy, l = Math.hypot(dx, dy);
      if (l === 0) { const o = [[p.x - a, -1, 0], [b - p.x, 1, 0], [p.y - c, 0, -1], [d - p.y, 0, 1]].sort((m, n) => m[0] - n[0])[0]; p.x += o[1] * (o[0] + R); p.y += o[2] * (o[0] + R); }
      else if (l < R) { p.x = qx + dx / l * R; p.y = qy + dy / l * R; }
    }
    for (const [x, y, r] of DISCS) { const dx = p.x - x, dy = p.y - y, l = Math.hypot(dx, dy) || 1e-4; if (l < r + R) { p.x = x + dx / l * (r + R); p.y = y + dy / l * (r + R); } }
    p.x = Math.min(XE - R, Math.max(R, p.x)); p.y = Math.min(W - R, Math.max(R, p.y));
  }
}
const free = (x, y) => { const p = { x, y }; collide(p); return Math.hypot(p.x - x, p.y - y) < .02; };
/* click-to-walk: A* on a coarse grid so you go round the bed, not into it */
const S = .12, NX = Math.ceil(XE / S), NY = Math.ceil(W / S), grid = new Uint8Array(NX * NY);
for (let j = 0; j < NY; j++) for (let i = 0; i < NX; i++) grid[j * NX + i] = free((i + .5) * S, (j + .5) * S) ? 1 : 0;
const clear = (a, b) => { const n = Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / .06); for (let i = 1; i < n; i++) if (!free(a.x + (b.x - a.x) * i / n, a.y + (b.y - a.y) * i / n)) return false; return true; };
function route(a, b) {
  const near = p => { let m = 1e9, r = 0; for (let k = 0; k < grid.length; k++) if (grid[k]) { const d = Math.hypot((k % NX + .5) * S - p.x, ((k / NX | 0) + .5) * S - p.y); if (d < m) m = d, r = k; } return r; };
  const s = near(a), e = near(b), g = new Float32Array(grid.length).fill(1e9), from = new Int32Array(grid.length).fill(-1), open = new Set([s]);
  const h = k => Math.hypot(k % NX - e % NX, (k / NX | 0) - (e / NX | 0)); g[s] = 0;
  while (open.size) {
    let c = -1, f = 1e9; for (const k of open) if (g[k] + h(k) < f) f = g[k] + h(k), c = k;
    if (c === e) break; open.delete(c); const ci = c % NX, cj = c / NX | 0;
    for (let dj = -1; dj < 2; dj++) for (let di = -1; di < 2; di++) {
      const i = ci + di, j = cj + dj, k = j * NX + i; if (i < 0 || j < 0 || i >= NX || j >= NY || !grid[k] || (di && dj && !(grid[cj * NX + i] && grid[j * NX + ci]))) continue;
      const n = g[c] + Math.hypot(di, dj); if (n < g[k]) g[k] = n, from[k] = c, open.add(k);
    }
  }
  if (from[e] < 0 && e !== s) return [];
  const pts = []; for (let k = e; k >= 0; k = from[k]) pts.unshift({ x: (k % NX + .5) * S, y: ((k / NX | 0) + .5) * S });
  const out = []; let c = a, i = 0; while (i < pts.length) { let j = pts.length - 1; while (j > i && !clear(c, pts[j])) j--; out.push(c = pts[j]); i = j + 1; } return out;
}

/* yaw: 0 looks along +X, positive turns towards the bed wall */
const SPOTS = [
  { n: 'Entrance', x: 1.0, y: .62, yaw: .82, p: -.08 }, { n: 'Sitting area', x: 2.35, y: 1.3, yaw: 2.45, p: -.12 }, { n: 'Bed', x: 3.3, y: 1.42, yaw: 1.57, p: -.1 },
  { n: 'Desk', x: 3.35, y: 1.3, yaw: -.22, p: -.14 }, { n: 'Window view', x: 1.75, y: 2.55, yaw: 3.1, p: -.02 }, { n: 'Dressing passage', x: 4.75, y: 2.98, yaw: .02, p: -.05 }, { n: 'Whole room', x: 4.7, y: 2.75, yaw: 3.6, p: -.08 },
];
let path = [], face = null, touring = false, dwell = 0, tourAt = 0, comparing = false, dirty = 2, started = false;
const keys = new Set(), stick = { x: 0, y: 0 }, vel = { x: 0, y: 0 };
const wrap = a => Math.atan2(Math.sin(a), Math.cos(a));
function goTo(s) { path = route(me, s); face = s.yaw == null ? null : s; if (calm && face) { const e = { x: s.x, y: s.y }; collide(e); Object.assign(me, e, { yaw: s.yaw, pitch: s.p }); path = []; face = null; dirty = 2; } }
function stopAuto() { path = []; face = null; look.x = look.y = 0; if (touring) { touring = false; $('stop').hidden = true; } }

function step(dt) {
  if (look.x || look.y) { ease(1 - Math.exp(-dt * 30)); dirty = 2; }
  let f = (keys.has('w') || keys.has('arrowup')) - (keys.has('s') || keys.has('arrowdown')) - stick.y, s = keys.has('d') - keys.has('a') + stick.x;
  const turn = keys.has('arrowleft') - keys.has('arrowright'); if (turn) { me.yaw += turn * 1.7 * dt; dirty = 2; if (touring) stopAuto(); }
  let tx = 0, ty = 0; const l = Math.hypot(f, s), cs = Math.cos(me.yaw), sn = Math.sin(me.yaw);
  if (l > .05) { stopAuto(); const k = 1.35 * Math.min(1, l) / l; tx = (f * cs + s * sn) * k; ty = (f * sn - s * cs) * k; }
  else if (path.length) {
    const q = path[0], dx = q.x - me.x, dy = q.y - me.y, d = Math.hypot(dx, dy), last = path.length === 1;
    if (d < (last ? .04 : .14)) path.shift();
    else { const v = Math.min(touring ? .85 : 1.35, last ? .25 + d * 2.2 : 9); tx = dx / d * v; ty = dy / d * v; if (d > .5 && face) me.yaw += wrap(Math.atan2(dy, dx) - me.yaw) * (1 - Math.exp(-dt * 1.8)); }
    dirty = 2;
  }
  const a = 1 - Math.exp(-dt * 9); vel.x += (tx - vel.x) * a; vel.y += (ty - vel.y) * a;
  if (Math.hypot(vel.x, vel.y) > .004) { me.x += vel.x * dt; me.y += vel.y * dt; collide(me); dirty = 2; } else vel.x = vel.y = 0;
  if (face && path.length <= 1) {
    const d = path.length ? Math.hypot(path[0].x - me.x, path[0].y - me.y) : 0;
    if (d < .6) { const k = 1 - Math.exp(-dt * 2.6), e = wrap(face.yaw - me.yaw); me.yaw += e * k; me.pitch += (face.p - me.pitch) * k; dirty = 2; if (!path.length && Math.abs(e) < .01) { face = null; dwell = 1.6; } }
  }
  if (touring && !face && !path.length) { dwell -= dt; me.yaw += dt * .05; dirty = 2; if (dwell < 0) { tourAt++; if (tourAt >= SPOTS.length) stopAuto(); else goTo(SPOTS[tourAt]); } }
}

/* ---------- look, tap, keys, stick */
const cv = $('view'); let drag = null, flip = false;
const look = { x: 0, y: 0 };
function ease(k) { const x = look.x * k, y = look.y * k; me.yaw += x; me.pitch = Math.max(-1.2, Math.min(1.1, me.pitch + y)); look.x -= x; look.y -= y; if (Math.abs(look.x) + Math.abs(look.y) < 1e-5) look.x = look.y = 0; }
try { flip = localStorage.getItem('flipLook') === '1'; } catch {}
const showFlip = () => $('flip').setAttribute('aria-checked', flip); showFlip();
$('flip').onclick = () => { flip = !flip; showFlip(); try { localStorage.setItem('flipLook', flip ? '1' : '0'); } catch {} };
cv.addEventListener('pointerdown', e => { if (comparing || drag) return; drag = { id: e.pointerId, x: e.clientX, y: e.clientY, m: 0 }; try { cv.setPointerCapture(e.pointerId); } catch {} });
cv.addEventListener('pointermove', e => {
  if (!drag || drag.id !== e.pointerId) return; const dx = e.clientX - drag.x, dy = e.clientY - drag.y; drag.x = e.clientX; drag.y = e.clientY; drag.m += Math.abs(dx) + Math.abs(dy);
  if (drag.m < 6) return; if (touring) stopAuto(); face = null; const k = camera.fov * Math.PI / 180 / innerHeight * (coarse ? 1.5 : 1.15) * ((e.pointerType === 'mouse') !== flip ? -1 : 1);   // mouse: view follows the drag; touch: drag the scene
  look.x += dx * k; look.y += dy * k; dirty = 2; if (calm) ease(1);
});
const ray = new THREE.Raycaster(), floorPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0), hit = new THREE.Vector3();
cv.addEventListener('pointerup', e => {
  if (!drag || drag.id !== e.pointerId) return; const tap = drag.m < 6; drag = null; if (!tap || !started) return;
  ray.setFromCamera(new THREE.Vector2(e.clientX / innerWidth * 2 - 1, 1 - e.clientY / innerHeight * 2), camera);
  if (measuring) return tapMeasure();
  if (ray.ray.intersectPlane(floorPlane, hit)) { const x = hit.x / K, y = -hit.z / K; if (x > 0 && x < XE && y > 0 && y < W && !(x > L && y < YP)) { stopAuto(); goTo({ x, y }); } }
});
cv.addEventListener('pointercancel', () => { drag = null; });
addEventListener('keydown', e => { if (!started || comparing || menuOpen || e.metaKey || e.ctrlKey || e.altKey) return; const k = e.key.toLowerCase(); if (/^([wasd]|arrow(up|down|left|right))$/.test(k)) { keys.add(k); e.preventDefault(); } });
addEventListener('keyup', e => keys.delete(e.key.toLowerCase())); addEventListener('blur', () => keys.clear());
{ const st = $('stick'), nub = st.firstElementChild; let id = null;
  const mv = e => { const b = st.getBoundingClientRect(); let x = (e.clientX - b.left) / b.width * 2 - 1, y = (e.clientY - b.top) / b.height * 2 - 1; const l = Math.hypot(x, y); if (l > 1) x /= l, y /= l; stick.x = x; stick.y = y; nub.style.transform = `translate(${x * 34}px,${y * 34}px)`; };
  const up = e => { if (e.pointerId !== id) return; id = null; stick.x = stick.y = 0; nub.style.transform = ''; };
  st.addEventListener('pointerdown', e => { id = e.pointerId; try { st.setPointerCapture(id); } catch {} mv(e); }); st.addEventListener('pointermove', e => { if (e.pointerId === id) mv(e); }); st.addEventListener('pointerup', up); st.addEventListener('pointercancel', up); }

/* ---------- UI */
$('spots').innerHTML = SPOTS.map((s, i) => `<button data-i="${i}"><svg class="ic" aria-hidden="true"><use href="#i-${['door', 'chair', 'bed', 'desk', 'window', 'hanger', 'room'][i]}"/></svg><span>${s.n}</span></button>`).join('');
$('spots').onclick = e => { const i = e.target.closest('button')?.dataset.i; if (i != null) { setMenu(false); stopAuto(); goTo(SPOTS[i]); } };
$('eve').onclick = () => setEvening(!eveTo); $('lamp').onclick = () => setLamps(!lampOn); $('meas').onclick = () => setMeasure(!measuring);
$('tour').onclick = () => { setMenu(false); stopAuto(); setMeasure(false); touring = true; tourAt = 0; $('stop').hidden = false; goTo(SPOTS[0]); };
$('stop').onclick = stopAuto;
/* one menu: a sheet from the bottom on phones, a card beside the buttons everywhere else */
let menuOpen = false; const narrow = matchMedia('(max-width:640px) and (orientation:portrait)');
function setMenu(v) { if (v === menuOpen) return; menuOpen = v; const had = $('menu').contains(document.activeElement); document.body.classList.toggle('menu', v); $('menu').inert = !v; $('more').setAttribute('aria-expanded', v); $('more').setAttribute('aria-label', v ? 'Close menu' : 'Menu'); if (v) { keys.clear(); $('menu').scrollTop = 0; } else if (had) $('more').focus({ preventScroll: true }); }
$('more').onclick = () => setMenu(!menuOpen); $('scrim').onpointerdown = e => { e.preventDefault(); setMenu(false); };
addEventListener('keydown', e => { if (e.key !== 'Escape') return; if (menuOpen) setMenu(false); else if (comparing) setCompare(false); else if (measuring) setMeasure(false); else stopAuto(); });
{ let y0 = null; const s = $('menu'); s.addEventListener('touchstart', e => { y0 = narrow.matches && s.scrollTop <= 0 ? e.touches[0].clientY : null; }, { passive: true }); s.addEventListener('touchmove', e => { if (y0 != null && e.touches[0].clientY - y0 > 70) { y0 = null; setMenu(false); } }, { passive: true }); }
if (!document.documentElement.requestFullscreen) $('full').hidden = true;
$('full').onclick = async () => { setMenu(false); try { document.fullscreenElement ? await document.exitFullscreen() : await document.documentElement.requestFullscreen(); } catch { hint('Full screen is not available here'); } };
addEventListener('fullscreenchange', () => { $('full').querySelector('span').textContent = document.fullscreenElement ? 'Leave full screen' : 'Full screen'; });
const f = v => +v.toFixed(2), rc = (a, b, c, d, col) => `<rect x="${a}" y="${f(W - d)}" width="${f(b - a)}" height="${f(d - c)}" fill="${col}"/>`;
$('map').innerHTML = `<path d="M0 0H${XE}V${f(W - YP)}H${L}V${W}H0Z" fill="#c98d5f" stroke="currentColor" stroke-width=".09"/>` +
  rc(2.36, 4.23, 1.82, 3.9, '#fbf4ea') + rc(1.55, 3.8, .03, .47, '#241a17') + rc(3.75, L - .04, .03, .56, '#241a17') + rc(4.98, L - .04, .5, 1.46, '#241a17') + rc(4.98, L - .04, 1.46, 2.4, '#5a3524') +
  DISCS.map(([x, y, r]) => `<circle cx="${x}" cy="${f(W - y)}" r="${r * .8}" fill="#5c564f"/>`).join('') +
  `<path d="M0 ${W - 3}V${W - .95}M.98 0H2.07M${XE} ${f(W - 3.69)}V${f(W - 2.89)}" stroke="#8fc7e6" stroke-width=".12"/><path d="M.4 ${W}H1.25" stroke="#2a1610" stroke-width=".13"/>` +
  `<g id="you"><path d="M0 0L1.05 -.6A1.2 1.2 0 0 1 1.05 .6Z" fill="#2d6384" opacity=".6"/><circle r=".16" fill="#2d6384" stroke="#fff" stroke-width=".06"/></g>`;
$('map').onclick = e => { const m = $('map'), p = new DOMPoint(e.clientX, e.clientY).matrixTransform(m.getScreenCTM().inverse()); setMenu(false); stopAuto(); goTo({ x: p.x, y: W - p.y }); };

/* ---------- compare with the original photographs (camera positions solved from the photos) */
const CAM = { 4257: [.9215, .2026, 1.3477, 48.7509, -.3003, -.1464, 851.22, 12.03], 4263: [2.3944, 1.1485, 1.2852, 132.6887, .1003, .1198, 851.37, -15.16], 4266: [3.2658, .7957, 1.2537, 89.9822, -.0709, -.1627, 828.22, -5.09], 4269: [1.168, 3.3976, 1.2512, -30.6035, -.969, .2693, 810.38, 26.46], 4272: [4.6442, 2.0688, 1.2434, 179.5214, -.8944, .2819, 819.88, 10.23], 4276: [4.8504, 3.4712, 1.2465, 221.168, -.0313, .6897, 807.41, -1.1] };
const SHOTS = [[4272, 'Towards the window'], [4257, 'From the door'], [4266, 'Facing the bed'], [4263, 'Sitting corner'], [4269, 'Towards the wardrobe'], [4276, 'Across the bed']]; let shot = 0;
function wipe() { const v = +$('slide').value; $('photo').style.clipPath = `inset(0 ${100 - v}% 0 0)`; $('edge').style.left = v + '%'; }
function showShot(d) { shot = (shot + d + SHOTS.length) % SHOTS.length; $('photo').src = `assets/p${SHOTS[shot][0]}.webp`; $('cmpname').textContent = `${SHOTS[shot][1]} (${shot + 1} of ${SHOTS.length})`; resize(); }
function setCompare(v) { comparing = v; if (v) { setMeasure(false); if (eveTo) setEvening(false, true); if (!lampOn) setLamps(true, true); } stopAuto(); keys.clear(); vel.x = vel.y = 0; $('wipe').hidden = $('cmpbar').hidden = !v; $('bar').hidden = v; $('stick').style.display = v ? 'none' : ''; setMenu(false); document.body.classList.toggle('comparing', v); if (v) { wipe(); showShot(0); } resize(); }
$('cmp').onclick = () => setCompare(true); $('done').onclick = () => setCompare(false); $('prev').onclick = () => showShot(-1); $('next').onclick = () => showShot(1); $('slide').oninput = wipe;

/* ---------- frame loop: draws only when something moved, and lowers resolution if frames get slow */
const cap = Math.min(devicePixelRatio || 1, 1.5); let dpr = cap, avg = 16, still = 0, sharp = 0, fresh = false, prev = 0, drew = false;
function resize() {
  const w = innerWidth, h = innerHeight; renderer.setPixelRatio(dpr); renderer.setSize(w, h, false); camera.aspect = w / h;
  if (comparing) { const s = Math.min(w / 2353, h / 1568), b = $('wipe').style; b.width = 2353 * s + 'px'; b.height = 1568 * s + 'px'; b.left = (w - 2353 * s) / 2 + 'px'; b.top = (h - 1568 * s) / 2 + 'px'; }
  else { camera.fov = w > h ? 66 : 80; } camera.updateProjectionMatrix(); dirty = 2;
}
addEventListener('resize', resize);
function place() {
  if (comparing) {
    const c = CAM[SHOTS[shot][0]], s = Math.min(innerWidth / 2353, innerHeight / 1568), r = Math.PI / 180;
    camera.position.copy(P(c[0], c[1], c[2])); camera.rotation.set(c[4] * r, (c[3] - 90) * r, c[5] * r); camera.fov = 2 * Math.atan(innerHeight / 2 / (c[6] * s)) / r; camera.updateProjectionMatrix();
    camera.projectionMatrix.elements[9] += 2 * c[7] * s / innerHeight; camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
  } else { camera.position.set(me.x * K, EYE, -me.y * K); camera.rotation.set(me.pitch, me.yaw - Math.PI / 2, 0); $('you').setAttribute('transform', `translate(${f(me.x)} ${f(W - me.y)}) rotate(${f(-me.yaw * 57.2958)})`); }
}
function frame(t) {
  requestAnimationFrame(frame); const ms = t - prev; prev = t; if (document.hidden) return;
  if (started && !comparing) step(Math.min(.05, ms / 1000));
  if (drew && ms < 250 && started) {                  // keep it fluid: first drop the floor mirror, then sharpness; sharpness comes back once you stand still
    avg += (ms - avg) * .12; if (hold > 0) hold--; else if (avg > 21) { if (mirrorOK) mirrorOK = false; else if (dpr > .7) { dpr = Math.max(.7, dpr * Math.max(.7, 17 / avg)); resize(); } hold = 20; }
  }
  still = dirty > 0 ? 0 : still + 1; if (still === 45 && dpr < cap) { sharp = dpr; dpr = cap; resize(); dirty = 1; fresh = true; } else if (still === 0 && sharp && !fresh) { dpr = sharp; sharp = 0; resize(); } fresh = false;
  lightStep(Math.min(.05, ms / 1000));
  drew = dirty > 0; if (dirty > 0) { dirty--; place(); placeTape(); renderer.info.reset(); mirror(); renderer.render(scene, camera); }
}
window.tour = { me, SPOTS, scene, stats: () => ({ ...renderer.info.render, textures: renderer.info.memory.textures, dpr }), free, route, setCompare, showShot, setEvening, setMeasure, setLamps, mix: uMix.value, cam: camera, tape: () => pts.map(p => p.toArray()), mats, redraw: () => { dirty = 2; } };

load().then(async () => {
  resize(); place(); if (renderer.extensions.has('KHR_parallel_shader_compile')) await renderer.compileAsync(scene, camera); else renderer.compile(scene, camera); requestAnimationFrame(frame); $('prog').value = 100; $('prog').style.visibility = 'hidden';
  const go = $('go'); go.disabled = false; go.textContent = 'Walk in'; go.onclick = () => { $('intro').classList.add('out'); $('intro').inert = true; started = true; cv.focus(); };
}).catch(e => { console.error(e); $('go').textContent = 'Could not load'; $('intro').querySelector('p').textContent = 'The 3D room did not load. Check your connection and reload. If it still fails, this browser may not support WebGL 2.'; });
