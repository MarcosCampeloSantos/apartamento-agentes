import * as THREE from 'three';
import { OrbitControls } from 'three/addons/OrbitControls.js';

export const STATUS_HEX = {
  working: 0x4ade80,
  thinking: 0xfacc15,
  idle: 0x94a3b8,
  done: 0x60a5fa,
  error: 0xf87171,
};

const SLOTS = [
  [-3.1, -2.4], [0, -2.4], [3.1, -2.4],
  [-3.1, -0.1], [0, -0.1], [3.1, -0.1],
  [-3.1, 2.0], [0, 2.0], [3.1, 2.0],
];

function floorTexture() {
  const c = document.createElement('canvas');
  c.width = c.height = 256;
  const g = c.getContext('2d');
  g.fillStyle = '#b98a5e';
  g.fillRect(0, 0, 256, 256);
  for (let y = 0; y < 256; y += 64) {
    g.fillStyle = 'rgba(0,0,0,0.10)';
    g.fillRect(0, y, 256, 3);
    g.fillStyle = (y / 64) % 2 ? 'rgba(255,255,255,0.05)' : 'rgba(0,0,0,0.04)';
    g.fillRect(0, y + 3, 256, 61);
    const off = (y / 64) % 2 ? 128 : 0;
    g.fillStyle = 'rgba(0,0,0,0.12)';
    g.fillRect((off + 40) % 256, y, 3, 64);
    g.fillRect((off + 180) % 256, y, 3, 64);
  }
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.repeat.set(4, 3.2);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

function rugTexture() {
  const c = document.createElement('canvas');
  c.width = 512;
  c.height = 320;
  const g = c.getContext('2d');
  const rg = g.createRadialGradient(256, 160, 40, 256, 160, 250);
  rg.addColorStop(0, '#a34a45');
  rg.addColorStop(0.7, '#8c3c38');
  rg.addColorStop(1, '#75302d');
  g.fillStyle = rg;
  g.beginPath();
  g.roundRect(8, 8, 496, 304, 150);
  g.fill();
  g.strokeStyle = 'rgba(0,0,0,0.18)';
  g.lineWidth = 10;
  g.stroke();
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

function windowTexture() {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 160;
  const g = c.getContext('2d');
  const lg = g.createLinearGradient(0, 0, 0, 160);
  lg.addColorStop(0, '#2c3e6b');
  lg.addColorStop(0.55, '#4a5f9e');
  lg.addColorStop(1, '#7c8fc9');
  g.fillStyle = lg;
  g.fillRect(0, 0, 256, 160);
  const rg = g.createRadialGradient(180, 40, 6, 180, 40, 90);
  rg.addColorStop(0, 'rgba(255,240,200,0.75)');
  rg.addColorStop(1, 'rgba(255,240,200,0)');
  g.fillStyle = rg;
  g.fillRect(0, 0, 256, 160);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

function screenTexture() {
  const c = document.createElement('canvas');
  c.width = 128;
  c.height = 80;
  const g = c.getContext('2d');
  g.fillStyle = '#12203a';
  g.fillRect(0, 0, 128, 80);
  const colors = ['#4ade80', '#60a5fa', '#facc15', '#94a3b8'];
  for (let i = 0; i < 9; i++) {
    g.fillStyle = colors[i % colors.length];
    g.globalAlpha = 0.75;
    g.fillRect(10 + (i % 3) * 8, 10 + i * 7, 30 + ((i * 37) % 60), 3);
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

const box = (w, h, d, color, opts) =>
  new THREE.Mesh(
    new THREE.BoxGeometry(w, h, d),
    new THREE.MeshStandardMaterial(Object.assign({ color, roughness: 0.7 }, opts))
  );

function paintingTexture(i) {
  const c = document.createElement('canvas');
  c.width = 96;
  c.height = 128;
  const g = c.getContext('2d');
  const palettes = [
    ['#2b3a67', '#f4a261', '#e76f51', '#8ab17d'],
    ['#5f4b8b', '#f2e8cf', '#bc4749', '#6d5a8f'],
    ['#1d3557', '#457b9d', '#a8dadc', '#e63946'],
  ];
  const pal = palettes[i % palettes.length];
  g.fillStyle = pal[0];
  g.fillRect(0, 0, 96, 128);
  for (let k = 0; k < 6; k++) {
    g.fillStyle = pal[1 + (k % (pal.length - 1))];
    g.globalAlpha = 0.85;
    const w = 18 + ((k * 31) % 48);
    const h = 10 + ((k * 17) % 26);
    g.fillRect(8 + ((k * 29) % 60), 8 + ((k * 41) % 96), w, h);
  }
  g.globalAlpha = 1;
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

function addPainting(scene, x, y, z, w, h, rotY, i) {
  const g = new THREE.Group();
  const f = box(w, h, 0.06, 0x5d4e77, { roughness: 0.6 });
  const art = new THREE.Mesh(
    new THREE.PlaneGeometry(w - 0.12, h - 0.12),
    new THREE.MeshBasicMaterial({ map: paintingTexture(i) })
  );
  art.position.z = 0.035;
  g.add(f, art);
  g.position.set(x, y, z);
  g.rotation.y = rotY;
  scene.add(g);
}

function buildRoom(scene) {
  const floor = new THREE.Mesh(
    new THREE.PlaneGeometry(10, 8),
    new THREE.MeshStandardMaterial({ map: floorTexture(), roughness: 0.85 })
  );
  floor.rotation.x = -Math.PI / 2;
  floor.receiveShadow = true;
  scene.add(floor);

  const wallN = box(10, 3.2, 0.14, 0x8d7ba8, { roughness: 0.95 });
  wallN.position.set(0, 1.6, -4.07);
  wallN.receiveShadow = true;
  const wallW = box(0.14, 3.2, 8, 0x7a6899, { roughness: 0.95 });
  wallW.position.set(-5.07, 1.6, 0);
  wallW.receiveShadow = true;
  scene.add(wallN, wallW);

  const frame = box(2.4, 1.6, 0.08, 0x5d4e77);
  frame.position.set(0.8, 1.9, -4.0);
  scene.add(frame);
  const win = new THREE.Mesh(
    new THREE.PlaneGeometry(2.2, 1.4),
    new THREE.MeshBasicMaterial({ map: windowTexture() })
  );
  win.position.set(0.8, 1.9, -3.95);
  scene.add(win);

  const winWFrame = box(0.08, 1.6, 2.4, 0x5d4e77);
  winWFrame.position.set(-4.96, 1.9, 1.6);
  const winW = new THREE.Mesh(
    new THREE.PlaneGeometry(2.2, 1.4),
    new THREE.MeshBasicMaterial({ map: windowTexture() })
  );
  winW.rotation.y = Math.PI / 2;
  winW.position.set(-4.9, 1.9, 1.6);
  scene.add(winWFrame, winW);

  addPainting(scene, -3.4, 1.95, -3.96, 1.0, 1.3, 0, 0);
  addPainting(scene, -1.7, 1.8, -3.96, 0.8, 0.8, 0, 1);
  addPainting(scene, -4.96, 1.9, -1.4, 1.1, 1.4, Math.PI / 2, 2);
  addPainting(scene, -4.96, 1.85, 3.3, 0.9, 1.1, Math.PI / 2, 3);

  const rug = new THREE.Mesh(
    new THREE.PlaneGeometry(3.6, 2.2),
    new THREE.MeshBasicMaterial({ map: rugTexture(), transparent: true })
  );
  rug.rotation.x = -Math.PI / 2;
  rug.position.set(0.3, 0.012, 2.9);
  scene.add(rug);

  const plant = (x, z, s) => {
    const g = new THREE.Group();
    const p = new THREE.Mesh(
      new THREE.CylinderGeometry(0.2 * s, 0.15 * s, 0.28 * s, 12),
      new THREE.MeshStandardMaterial({ color: 0xc96f4a, roughness: 0.8 })
    );
    p.position.y = 0.14 * s;
    p.castShadow = true;
    g.add(p);
    for (let i = 0; i < 4; i++) {
      const leaf = new THREE.Mesh(
        new THREE.IcosahedronGeometry(0.16 * s, 1),
        new THREE.MeshStandardMaterial({
          color: i % 2 ? 0x3f9b4f : 0x57b45f,
          roughness: 0.9,
          flatShading: true,
        })
      );
      leaf.position.set(Math.cos(i * 1.9) * 0.12 * s, 0.38 * s + (i % 2) * 0.12 * s, Math.sin(i * 1.9) * 0.12 * s);
      leaf.castShadow = true;
      g.add(leaf);
    }
    g.position.set(x, 0, z);
    scene.add(g);
  };
  plant(-4.4, 3.3, 1.3);
  plant(4.5, -3.3, 1);
  plant(4.4, 3.2, 1.1);

  const sofa = new THREE.Group();
  const seat = box(1.7, 0.42, 0.75, 0x4f74d9);
  seat.position.y = 0.21;
  const back = box(1.7, 0.5, 0.18, 0x4468c4);
  back.position.set(0, 0.55, -0.3);
  const armL = box(0.18, 0.32, 0.75, 0x4468c4);
  armL.position.set(-0.76, 0.5, 0);
  const armR = armL.clone();
  armR.position.x = 0.76;
  seat.castShadow = back.castShadow = true;
  sofa.add(seat, back, armL, armR);
  sofa.position.set(0.3, 0, 3.35);
  sofa.rotation.y = Math.PI;
  scene.add(sofa);

  const lamp = new THREE.Group();
  const pole = new THREE.Mesh(
    new THREE.CylinderGeometry(0.025, 0.035, 1.5, 8),
    new THREE.MeshStandardMaterial({ color: 0x8f96ad, roughness: 0.5, metalness: 0.4 })
  );
  pole.position.y = 0.75;
  const shade = new THREE.Mesh(
    new THREE.ConeGeometry(0.22, 0.28, 16, 1, true),
    new THREE.MeshStandardMaterial({
      color: 0xffc478,
      emissive: 0xff9d3c,
      emissiveIntensity: 0.9,
      side: THREE.DoubleSide,
    })
  );
  shade.position.y = 1.55;
  const bulb = new THREE.PointLight(0xffc478, 6, 5, 2);
  bulb.position.y = 1.45;
  lamp.add(pole, shade, bulb);
  lamp.position.set(-1.7, 0, 3.3);
  scene.add(lamp);
}
function buildDesk(scene, status) {
  const g = new THREE.Group();
  const top = box(1.4, 0.06, 0.9, 0xd2a678, { roughness: 0.55 });
  top.position.y = 0.75;
  top.castShadow = top.receiveShadow = true;
  g.add(top);
  for (const [lx, lz] of [[-0.62, -0.38], [0.62, -0.38], [-0.62, 0.38], [0.62, 0.38]]) {
    const leg = box(0.07, 0.75, 0.07, 0x8a5a34);
    leg.position.set(lx, 0.375, lz);
    leg.castShadow = true;
    g.add(leg);
  }

  const mon = new THREE.Group();
  const shell = box(0.66, 0.42, 0.04, 0x171722, { roughness: 0.4 });
  shell.position.y = 1.12;
  shell.castShadow = true;
  const screen = new THREE.Mesh(
    new THREE.PlaneGeometry(0.58, 0.34),
    new THREE.MeshBasicMaterial({ map: screenTexture() })
  );
  screen.position.set(0, 1.12, 0.025);
  const stand = box(0.06, 0.16, 0.06, 0x101018);
  stand.position.y = 0.85;
  const base = box(0.24, 0.03, 0.16, 0x101018);
  base.position.y = 0.79;
  mon.add(shell, screen, stand, base);
  mon.position.set(-0.35, 0, -0.25);
  mon.rotation.y = Math.PI / 4;
  g.add(mon);

  const kbd = box(0.52, 0.035, 0.2, 0x3a3a4e, { roughness: 0.5 });
  kbd.position.set(0.4, 0.8, -0.2);
  kbd.rotation.y = 0.35;
  kbd.castShadow = true;
  g.add(kbd);

  const chair = new THREE.Group();
  const cseat = box(0.46, 0.07, 0.46, 0x6d5a8f);
  cseat.position.y = 0.46;
  cseat.castShadow = true;
  const cback = box(0.46, 0.5, 0.07, 0x57467a);
  cback.position.set(0, 0.75, -0.24);
  const cpost = box(0.07, 0.44, 0.07, 0x42345e);
  cpost.position.y = 0.22;
  const cfoot = box(0.4, 0.05, 0.4, 0x42345e);
  cfoot.position.y = 0.03;
  chair.add(cseat, cback, cpost, cfoot);
  chair.position.set(0.35, 0, -0.9);
  chair.rotation.y = 0.35;
  g.add(chair);

  const robot = new THREE.Group();
  const bodyMat = new THREE.MeshStandardMaterial({ color: 0xdfe2ec, roughness: 0.45, metalness: 0.15 });
  const body = new THREE.Mesh(new THREE.CapsuleGeometry(0.16, 0.2, 6, 14), bodyMat);
  body.position.y = 0.72;
  body.castShadow = true;
  const head = new THREE.Mesh(new THREE.BoxGeometry(0.36, 0.26, 0.3), bodyMat);
  head.position.y = 1.06;
  head.castShadow = true;
  const glowMat = new THREE.MeshBasicMaterial({ color: STATUS_HEX[status] || STATUS_HEX.idle });
  const eyeL = new THREE.Mesh(new THREE.SphereGeometry(0.04, 10, 10), glowMat);
  eyeL.position.set(-0.08, 1.08, 0.15);
  const eyeR = eyeL.clone();
  eyeR.position.x = 0.08;
  const ant = new THREE.Mesh(
    new THREE.CylinderGeometry(0.012, 0.012, 0.16, 6),
    new THREE.MeshStandardMaterial({ color: 0x9aa0b8 })
  );
  ant.position.y = 1.26;
  const tip = new THREE.Mesh(new THREE.SphereGeometry(0.035, 10, 10), glowMat);
  tip.position.y = 1.36;
  const chest = new THREE.Mesh(new THREE.SphereGeometry(0.03, 10, 10), glowMat);
  chest.position.set(0, 0.78, 0.16);
  robot.add(body, head, eyeL, eyeR, ant, tip, chest);
  robot.position.set(0.35, 0, -0.9);
  robot.rotation.y = 0.35;
  g.add(robot);

  scene.add(g);
  return { group: g, robot, glowMat, phase: Math.random() * Math.PI * 2 };
}

export function createScene(canvas) {
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.outputColorSpace = THREE.SRGBColorSpace;

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(30, 1, 0.1, 100);
  camera.position.set(8.6, 6.8, 8.6);

  const controls = new OrbitControls(camera, canvas);
  controls.target.set(0, 0.9, 0);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.enablePan = false;
  controls.minDistance = 7;
  controls.maxDistance = 22;
  controls.maxPolarAngle = 1.32;

  scene.add(new THREE.HemisphereLight(0xbfd4ff, 0x8a6a4a, 0.55));
  const key = new THREE.DirectionalLight(0xfff2dd, 1.7);
  key.position.set(6, 10, 4);
  key.castShadow = true;
  key.shadow.mapSize.set(2048, 2048);
  key.shadow.camera.left = -8;
  key.shadow.camera.right = 8;
  key.shadow.camera.top = 8;
  key.shadow.camera.bottom = -8;
  key.shadow.camera.far = 30;
  scene.add(key);

  buildRoom(scene);

  const agents = new Map();
  let slotIndex = 0;

  function addAgent(agent) {
    const [x, z] = SLOTS[slotIndex % SLOTS.length];
    slotIndex++;
    const parts = buildDesk(scene, agent.status);
    parts.group.position.set(x, 0, z);
    agents.set(agent.id, parts);
    return parts;
  }

  function updateAgent(agent) {
    const parts = agents.get(agent.id);
    if (!parts) return;
    parts.glowMat.color.setHex(STATUS_HEX[agent.status] || STATUS_HEX.idle);
  }

  function removeAgent(id) {
    const parts = agents.get(id);
    if (!parts) return;
    scene.remove(parts.group);
    agents.delete(id);
  }

  function resize(w, h) {
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  }

  const clock = new THREE.Clock();
  const _v = new THREE.Vector3();
  function toScreen(x, y, z, rect) {
    _v.set(x, y, z).project(camera);
    return {
      x: (_v.x * 0.5 + 0.5) * rect.width,
      y: (-_v.y * 0.5 + 0.5) * rect.height,
    };
  }
  function animate() {
    const t = clock.getElapsedTime();
    controls.update();
    for (const parts of agents.values()) {
      const speed = parts.speed || 1;
      parts.robot.position.y = Math.sin(t * 2 * speed + parts.phase) * 0.03;
      parts.robot.rotation.y = 0.35 + Math.sin(t * 0.7 + parts.phase) * 0.06;
    }
    renderer.render(scene, camera);
  }

  return { scene, camera, renderer, controls, addAgent, updateAgent, removeAgent, resize, animate, toScreen, agents };
}