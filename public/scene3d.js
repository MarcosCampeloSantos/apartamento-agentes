import * as THREE from 'three';
import { OrbitControls } from 'three/addons/OrbitControls.js';

export const STATUS_HEX = {
  working: 0x4ade80,
  thinking: 0xfacc15,
  esperando: 0xa78bfa,
  idle: 0x94a3b8,
  done: 0x60a5fa,
  error: 0xf87171,
  truncated: 0xf59e0b,
};

// Fileiras da equipe: colunas deslocadas para oeste para abrir a faixa leste (zona executiva).
const SLOTS = [
  [-3.65, -2.4], [-1.5, -2.4], [0.65, -2.4],
  [-3.65, -0.1], [-1.5, -0.1], [0.65, -0.1],
  [-3.65, 2.0], [-1.5, 2.0], [0.65, 2.0],
];

// Zona executiva do Tech Lead: faixa leste da sala, fora das fileiras e do lounge.
// EXEC_ROT_Y = 45° faz o robô (frente local +z) olhar para o sudeste, em direção à câmera/sala.
const EXEC_NAME = 'Tech Lead';
const EXEC_POS = [3.6, 0.35];
const EXEC_ROT_Y = Math.PI / 4;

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

function screenWideTexture() {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 80;
  const g = c.getContext('2d');
  g.fillStyle = '#12203a';
  g.fillRect(0, 0, 256, 80);
  const colors = ['#4ade80', '#60a5fa', '#facc15', '#94a3b8'];
  for (let i = 0; i < 9; i++) {
    g.fillStyle = colors[i % colors.length];
    g.globalAlpha = 0.75;
    g.fillRect(12 + (i % 3) * 10, 10 + i * 7, 60 + ((i * 53) % 120), 3);
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

function nameplateTexture() {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 72;
  const g = c.getContext('2d');
  const lg = g.createLinearGradient(0, 0, 0, 72);
  lg.addColorStop(0, '#e3c06a');
  lg.addColorStop(0.5, '#c9a24e');
  lg.addColorStop(1, '#a87f2f');
  g.fillStyle = lg;
  g.fillRect(0, 0, 256, 72);
  g.strokeStyle = 'rgba(58,42,16,0.55)';
  g.lineWidth = 4;
  g.strokeRect(4, 4, 248, 64);
  g.fillStyle = '#3a2a10';
  g.font = '700 30px "Segoe UI", system-ui, sans-serif';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillText('Tech Lead', 128, 38);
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
const ROBOT_POS = [0.35, -0.9]; // mesma âncora local para mesa normal e executiva (cards do app.js)

function buildRobot(status) {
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
  robot.position.set(ROBOT_POS[0], 0, ROBOT_POS[1]);
  return { robot, glowMat };
}

function buildExecutiveFurniture(g) {
  // Tampo maior (1.8 x 1.0), madeira escura com frisa metálica dourada.
  const top = box(1.8, 0.07, 1.0, 0x3a2a1b, { roughness: 0.32, metalness: 0.08 });
  top.position.y = 0.76;
  top.castShadow = top.receiveShadow = true;
  const rim = box(1.86, 0.035, 1.06, 0xc9a24e, { roughness: 0.3, metalness: 0.85 });
  rim.position.y = 0.716;
  rim.castShadow = true;
  g.add(top, rim);

  // Pés metálicos escovados.
  const legMat = new THREE.MeshStandardMaterial({ color: 0x26262e, roughness: 0.35, metalness: 0.7 });
  for (const [lx, lz] of [[-0.8, -0.42], [0.8, -0.42], [-0.8, 0.42], [0.8, 0.42]]) {
    const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.035, 0.035, 0.7, 10), legMat);
    leg.position.set(lx, 0.35, lz);
    leg.castShadow = true;
    g.add(leg);
  }

  // Monitor ultrawide (item de distinction) com a tela voltada para o robô
  // (θ local ≈ 2.29 rad; após os 45° do grupo, a traseira fica para a câmera/sala).
  const mon = new THREE.Group();
  const shell = box(1.05, 0.36, 0.05, 0x14141c, { roughness: 0.35 });
  shell.position.y = 1.1;
  shell.castShadow = true;
  const screen = new THREE.Mesh(
    new THREE.PlaneGeometry(0.95, 0.28),
    new THREE.MeshBasicMaterial({ map: screenWideTexture() })
  );
  screen.position.set(0, 1.1, 0.03);
  const stand = box(0.07, 0.2, 0.07, 0x101018);
  stand.position.y = 0.88;
  const base = box(0.3, 0.03, 0.2, 0x101018, { roughness: 0.4, metalness: 0.5 });
  base.position.y = 0.81;
  mon.add(shell, screen, stand, base);
  mon.position.set(-0.35, 0, -0.28);
  // Tela voltada para o robô: vetor tela→robô ≈ (0.7, -0.62) ⇒ θ ≈ 2.29 rad (espaço local).
  mon.rotation.y = 2.29;
  g.add(mon);

  const kbd = box(0.56, 0.035, 0.21, 0x2f2f3e, { roughness: 0.5 });
  kbd.position.set(0.45, 0.815, -0.4);
  // Eixo longo do teclado ⟂ ao eixo teclado→robô (-2.94 rad), mantendo o teclado
  // sobre o tampo (paralelo a 2.29 rad o transbordaria 18 cm da borda norte).
  kbd.rotation.y = -2.94;
  kbd.castShadow = true;
  g.add(kbd);

  // Placa de identificação dourada na borda frontal do tampo.
  const plate = new THREE.Group();
  const pb = box(0.36, 0.1, 0.03, 0xc9a24e, { roughness: 0.3, metalness: 0.85 });
  const pt = new THREE.Mesh(
    new THREE.PlaneGeometry(0.33, 0.085),
    new THREE.MeshBasicMaterial({ map: nameplateTexture() })
  );
  pt.position.z = 0.017;
  plate.add(pb, pt);
  plate.position.set(-0.55, 0.845, 0.38);
  g.add(plate);

  // Cadeira high-back acolchoada (encosto bem mais alto que as da equipe).
  const chair = new THREE.Group();
  const cseat = box(0.5, 0.09, 0.5, 0x2a2135, { roughness: 0.6 });
  cseat.position.y = 0.52;
  cseat.castShadow = true;
  const cback = box(0.48, 0.92, 0.09, 0x241b2e, { roughness: 0.55 });
  cback.position.set(0, 1.02, -0.26);
  cback.castShadow = true;
  const headrest = box(0.3, 0.16, 0.07, 0x3a2d4a, { roughness: 0.65 });
  headrest.position.set(0, 1.4, -0.2);
  const armPostL = box(0.05, 0.14, 0.05, 0x1d1d26, { roughness: 0.4, metalness: 0.4 });
  armPostL.position.set(-0.29, 0.6, -0.02);
  const armPostR = armPostL.clone();
  armPostR.position.x = 0.29;
  const armL = box(0.07, 0.05, 0.32, 0x1d1d26, { roughness: 0.4, metalness: 0.4 });
  armL.position.set(-0.29, 0.68, -0.02);
  const armR = armL.clone();
  armR.position.x = 0.29;
  const cpost = box(0.08, 0.46, 0.08, 0x1d1d26, { roughness: 0.35, metalness: 0.6 });
  cpost.position.y = 0.25;
  const cfoot = box(0.46, 0.05, 0.46, 0x1d1d26, { roughness: 0.35, metalness: 0.6 });
  cfoot.position.y = 0.03;
  chair.add(cseat, cback, headrest, armPostL, armPostR, armL, armR, cpost, cfoot);
  chair.position.set(ROBOT_POS[0], 0, ROBOT_POS[1]);
  chair.rotation.y = 0; // encosto para trás na orientação local; no mundo, robô olha para sudeste
  g.add(chair);
}

function buildStandardFurniture(g) {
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
  // Tela voltada ao robô (dot(normal, dir→robô) ≈ 0.87) e oculta da câmera default
  // (8.6, 8.6): θ = 2.84 rad ⇒ dot(normal, dir→câmera) < 0 em todos os SLOTS (pior ≈ −0.20).
  mon.rotation.y = 2.84;
  g.add(mon);

  const kbd = box(0.52, 0.035, 0.2, 0x3a3a4e, { roughness: 0.5 });
  kbd.position.set(0.4, 0.8, -0.2);
  // Teclado paralelo à tela (mesma orientação θ = 2.84, voltada ao robô) — AABB
  // z ∈ [−0.37, −0.03] cabe inteira no tampo (sem transbordo da borda norte).
  kbd.rotation.y = 2.84;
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
  chair.position.set(ROBOT_POS[0], 0, ROBOT_POS[1]);
  chair.rotation.y = 0.35;
  g.add(chair);
}

function buildDesk(scene, status, executive) {
  const g = new THREE.Group();
  let baseYaw = 0.35;
  if (executive) {
    // Robô com yaw local 0 + rotação do grupo (45°) = olhar para o sudeste no mundo.
    baseYaw = 0;
    buildExecutiveFurniture(g);
  } else {
    buildStandardFurniture(g);
  }

  const { robot, glowMat } = buildRobot(status);
  robot.rotation.y = baseYaw;
  g.add(robot);

  scene.add(g);
  return { group: g, robot, glowMat, phase: Math.random() * Math.PI * 2, baseYaw };
}

// Divisor baixo (estante) entre a zona executiva e as fileiras da equipe.
// Eixo norte-sul na faixa leste; a face aberta (livros) fica voltada para leste/sudeste (câmera).
function buildExecutiveDivider(scene) {
  const g = new THREE.Group();
  const H = 0.72; // divisor baixo
  const wood = 0x6b4f3a;
  const sideA = box(0.38, H, 0.045, wood, { roughness: 0.6 });
  sideA.position.set(0, H / 2, -1.075);
  const sideB = sideA.clone();
  sideB.position.z = 1.075;
  const topBoard = box(0.42, 0.04, 2.2, 0x7a5a40, { roughness: 0.55 });
  topBoard.position.y = H - 0.02;
  const midBoard = box(0.38, 0.035, 2.1, wood, { roughness: 0.6 });
  midBoard.position.y = H / 2;
  const bottomBoard = box(0.38, 0.04, 2.2, wood, { roughness: 0.6 });
  bottomBoard.position.y = 0.02;
  const backPanel = box(0.03, H, 2.1, 0x513b2b, { roughness: 0.7 });
  backPanel.position.set(-0.16, H / 2, 0);
  sideA.castShadow = sideB.castShadow = topBoard.castShadow = true;
  g.add(sideA, sideB, topBoard, midBoard, bottomBoard, backPanel);

  // Livros nas prateleiras, visíveis pela face aberta (leste).
  const bookColors = [0x8c3c38, 0x4f74d9, 0x57b45f, 0xf2e8cf, 0xbc4749, 0x5f4b8b];
  const shelfY = [0.04, H / 2 + 0.02];
  for (let i = 0; i < 8; i++) {
    const h = 0.2 + (i % 3) * 0.04;
    const book = box(0.15, h, 0.05, bookColors[i % bookColors.length], { roughness: 0.75 });
    book.position.set(0.06, shelfY[i % 2] + h / 2, -0.85 + i * 0.12);
    book.rotation.y = i % 2 ? 0.07 : -0.05;
    g.add(book);
  }

  // Plantinha sobre o topo, visível da sala.
  const pot = new THREE.Mesh(
    new THREE.CylinderGeometry(0.09, 0.07, 0.12, 10),
    new THREE.MeshStandardMaterial({ color: 0xc96f4a, roughness: 0.8 })
  );
  pot.position.set(0, H + 0.06, 0.78);
  pot.castShadow = true;
  const leaves = new THREE.Mesh(
    new THREE.IcosahedronGeometry(0.11, 1),
    new THREE.MeshStandardMaterial({ color: 0x4faf57, roughness: 0.9, flatShading: true })
  );
  leaves.position.set(0, H + 0.2, 0.78);
  leaves.castShadow = true;
  g.add(pot, leaves);

  g.position.set(1.85, 0, 0.15); // gap entre coluna leste da equipe (x≤1.35) e mesa executiva (x≥2.4)
  scene.add(g);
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
  buildExecutiveDivider(scene);

  const agents = new Map();
  let slotIndex = 0;
  let execTaken = false;

  function addAgent(agent) {
    // Tech Lead ganha mesa executiva na zona leste; sem TL (ou TL duplicado) cai no fallback normal.
    const executive = agent.name === EXEC_NAME && !execTaken;
    if (executive) execTaken = true;
    const [x, z] = executive ? EXEC_POS : SLOTS[slotIndex % SLOTS.length];
    if (!executive) slotIndex++;
    const parts = buildDesk(scene, agent.status, executive);
    parts.executive = executive;
    parts.group.position.set(x, 0, z);
    if (executive) parts.group.rotation.y = EXEC_ROT_Y;
    // Âncora do card (app.js): deslocamento local do robô rotacionado pelo yaw do
    // grupo — necessário pois a mesa executiva gira 45° e o offset em mundo muda.
    const yaw = parts.group.rotation.y;
    parts.anchor = {
      x: ROBOT_POS[0] * Math.cos(yaw) + ROBOT_POS[1] * Math.sin(yaw),
      y: 1.62,
      z: -ROBOT_POS[0] * Math.sin(yaw) + ROBOT_POS[1] * Math.cos(yaw)
    };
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
    if (parts.executive) execTaken = false;
    agents.delete(id);
    // Reconstrução determinística: o app.js reconstrói a cena inteira duas vezes
    // (evento SSE 'init' + fetch inicial). Zerar o contador quando a cena esvazia
    // garante que a equipe ocupe sempre os mesmos slots.
    if (agents.size === 0) slotIndex = 0;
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
      parts.robot.rotation.y = parts.baseYaw + Math.sin(t * 0.7 + parts.phase) * 0.06;
    }
    renderer.render(scene, camera);
  }

  return { scene, camera, renderer, controls, addAgent, updateAgent, removeAgent, resize, animate, toScreen, agents };
}