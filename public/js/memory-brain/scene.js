// The WebGL picture behind the topic names: a glass brain, one dot per memory
// gathered into its topic, and lit links between related topics. `three` comes
// from the importmap in app.html.

import * as THREE from 'three';
import { brainParts, cortex } from './brain-shape.js';
import { FOV } from './view.js';
import {
  SHELL_VERTEX, SHELL_FRAGMENT, DOT_VERTEX, DOT_FRAGMENT,
  CORE_VERTEX, CORE_FRAGMENT, LINK_VERTEX, LINK_FRAGMENT,
} from './shaders.js';

const FORM_SECONDS = 3;

// Throws where WebGL is not available; the map then shows names only.
export function createScene(canvas, { topics, items, edges, places, still }) {
  const renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true });
  renderer.setClearColor(0x000000, 0);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(FOV, 1, 0.05, 50);

  const colors = new Map(topics.map((t, i) => [t.id, topicColor(i)]));
  const shared = {
    uTime: { value: 0 },
    uForm: { value: still ? 1 : 0 },
    uPixels: { value: 1 },
    uLit: { value: topics.map(() => 1) },
  };
  const shell = shellMaterial(shared);
  for (const part of brainParts()) scene.add(shellMesh(part, shell));
  const links = edges.map(([a, b, weight], i) => linkMesh(a, b, weight, i, places, colors, shared));
  scene.add(...links.map((l) => l.mesh));
  scene.add(dots(topics, items, places, colors, shared), cores(topics, places, colors, shared));

  return {
    resize(width, height) {
      renderer.setSize(width, height, false);
      camera.aspect = width / height;
      camera.updateProjectionMatrix();
      shared.uPixels.value = (height * renderer.getPixelRatio()) / 2 / Math.tan((FOV * Math.PI) / 360);
    },
    // The shell takes the app's accent, lifted so a dark accent still glows.
    tint(accent) {
      const hsl = new THREE.Color(accent).getHSL({});
      const saturation = Math.min(hsl.s, 0.85);
      shell.uniforms.uColor.value.setHSL(hsl.h, saturation, 0.62);
      shell.uniforms.uColorBack.value.setHSL((hsl.h + 0.17) % 1, saturation, 0.62);
    },
    // active: the topic in the light, or null for all; linked: ids related to it.
    draw(seconds, view, active, linked) {
      if (!still) {
        shared.uTime.value += seconds;
        shared.uForm.value = Math.min(1, shared.uForm.value + seconds / FORM_SECONDS);
      }
      const ease = 1 - Math.exp(-seconds * 8);
      const toward = (from, to) => from + (to - from) * ease;
      topics.forEach((t, i) => {
        const level = active === null ? 1 : t.id === active ? 1.35 : linked.has(t.id) ? 0.85 : 0.14;
        shared.uLit.value[i] = toward(shared.uLit.value[i], level);
      });
      for (const link of links) {
        const level = active === null ? 0.55 : link.a === active || link.b === active ? 1.5 : 0.05;
        link.level.value = toward(link.level.value, level * shared.uForm.value);
      }
      shell.uniforms.uDim.value = toward(shell.uniforms.uDim.value, active === null ? 1 : 0.6);
      camera.position.set(...view.eye());
      camera.lookAt(...view.target());
      renderer.render(scene, camera);
    },
  };
}

// Hues a golden angle apart, so neighbors in size never look alike.
function topicColor(i) {
  return new THREE.Color().setHSL((0.52 + i * 0.381966) % 1, 0.82, 0.62);
}

function glow(options) {
  return new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, depthTest: false,
    blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor,
    ...options,
  });
}

function shellMaterial({ uTime }) {
  return glow({
    vertexShader: SHELL_VERTEX,
    fragmentShader: SHELL_FRAGMENT,
    uniforms: { uTime, uDim: { value: 1 }, uColor: { value: new THREE.Color() }, uColorBack: { value: new THREE.Color() } },
  });
}

function shellMesh({ positions, folds, index }, material) {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('aFold', new THREE.BufferAttribute(folds, 1));
  geometry.setIndex(index);
  geometry.computeVertexNormals();
  return new THREE.Mesh(geometry, material);
}

function dots(topics, items, places, colors, uniforms) {
  const order = new Map(topics.map((t, i) => [t.id, i]));
  const shown = items.filter((it) => order.has(it.cluster));
  const at = new Float32Array(shown.length * 3);
  const from = new Float32Array(shown.length * 3);
  const color = new Float32Array(shown.length * 3);
  const seed = new Float32Array(shown.length);
  const topic = new Float32Array(shown.length);
  shown.forEach((it, i) => {
    const { p, r } = places.get(it.cluster);
    const way = randomDirection();
    const out = r * Math.random() ** 0.55; // denser toward the middle
    at.set(p.map((v, k) => v + way[k] * out), i * 3);
    from.set(cortex(randomDirection()).p, i * 3);
    colors.get(it.cluster).toArray(color, i * 3);
    seed[i] = Math.random();
    topic[i] = order.get(it.cluster);
  });
  return points({ position: [at, 3], aFrom: [from, 3], aColor: [color, 3], aSeed: [seed, 1], aTopic: [topic, 1] },
    DOT_VERTEX, DOT_FRAGMENT, topics.length, uniforms);
}

function cores(topics, places, colors, uniforms) {
  const of = (read) => new Float32Array(topics.flatMap(read));
  return points({
    position: [of((t) => places.get(t.id).p), 3],
    aColor: [of((t) => colors.get(t.id).toArray()), 3],
    aRadius: [of((t) => places.get(t.id).r), 1],
    aTopic: [of((_t, i) => i), 1],
  }, CORE_VERTEX, CORE_FRAGMENT, topics.length, uniforms);
}

function points(attributes, vertexShader, fragmentShader, count, uniforms) {
  const geometry = new THREE.BufferGeometry();
  for (const [name, [array, size]] of Object.entries(attributes)) {
    geometry.setAttribute(name, new THREE.BufferAttribute(array, size));
  }
  const cloud = new THREE.Points(geometry, glow({ vertexShader, fragmentShader, uniforms, defines: { TOPICS: count } }));
  cloud.frustumCulled = false; // the dots start outside their final bounds
  return cloud;
}

function linkMesh(a, b, weight, i, places, colors, { uTime }) {
  const start = new THREE.Vector3(...places.get(a).p);
  const end = new THREE.Vector3(...places.get(b).p);
  const bend = start.clone().add(end).multiplyScalar(0.5);
  bend.add(bend.clone().normalize().multiplyScalar(start.distanceTo(end) * 0.28));
  const curve = new THREE.QuadraticBezierCurve3(start, bend, end);
  const level = { value: 0 };
  const mesh = new THREE.Mesh(new THREE.TubeGeometry(curve, 40, 0.0035 + 0.0045 * weight, 6), glow({
    vertexShader: LINK_VERTEX,
    fragmentShader: LINK_FRAGMENT,
    uniforms: {
      uTime, uLevel: level, uPhase: { value: (i * 0.618) % 1 },
      uFromColor: { value: colors.get(a) }, uToColor: { value: colors.get(b) },
    },
  }));
  return { a, b, mesh, level };
}

function randomDirection() {
  const y = Math.random() * 2 - 1;
  const round = Math.random() * Math.PI * 2;
  const flat = Math.sqrt(1 - y * y);
  return [flat * Math.cos(round), y, flat * Math.sin(round)];
}
