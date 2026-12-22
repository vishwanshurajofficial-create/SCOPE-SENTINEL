/**
 * Sentinel Core — real interactive Three.js 3D visualization.
 *
 * Three source nodes (Confluence, Jira, Bitbucket) arranged around a central
 * layered polyhedral core. Animated signal particles travel along three incoming
 * paths and one outgoing decision path. Raycaster-based hover/selection with
 * pointer-responsive camera. Respects prefers-reduced-motion.
 *
 * Uses regular Three.js only — no React Three Fiber, no GSAP, no Framer Motion.
 */
import * as THREE from 'three';

export type NodeId = 'confluence' | 'jira' | 'bitbucket';

interface NodeData {
  id: NodeId;
  label: string;
  subtitle: string;
  detail: string;
  color: number;
  position: readonly [number, number, number];
}

const NODES: Record<NodeId, NodeData> = {
  confluence: {
    id: 'confluence',
    label: 'NODE A · CONFLUENCE',
    subtitle: 'Architecture Authority',
    detail: 'ADR-042 · Policy Prism · Confluence identity binding',
    color: 0x9b8cff,
    position: [-4, 2, -4],
  },
  jira: {
    id: 'jira',
    label: 'NODE B · JIRA',
    subtitle: 'Change Authorization',
    detail: 'CHG-1847 · Contract · Jira change authorization',
    color: 0x72e4f3,
    position: [4, 2, -2],
  },
  bitbucket: {
    id: 'bitbucket',
    label: 'NODE C · BITBUCKET',
    subtitle: 'PR Enforcement Context',
    detail: 'PR #418 · Diff Gate · Bitbucket repository context',
    color: 0xedf1f7,
    position: [-2, -2, 4],
  },
};

interface NodeGroup {
  mesh: THREE.Mesh;
  labelMesh: THREE.Sprite;
  group: THREE.Group;
}

export class SentinelCore {
  private scene: THREE.Scene;
  private camera: THREE.PerspectiveCamera;
  private renderer: THREE.WebGLRenderer | null = null;
  private raycaster: THREE.Raycaster;
  private pointer: THREE.Vector2;
  private nodes: Map<NodeId, NodeGroup> = new Map();
  private coreGroup: THREE.Group;
  private signalLines: THREE.Line[] = [];
  private signalParticles: THREE.Points[] = [];
  private animationId: number = 0;
  private isAnimating: boolean = false;
  private reducedMotion: boolean = false;
  private reducedMotionQuery: MediaQueryList;
  private onNodeSelect: ((id: NodeId) => void) | null = null;
  private container: HTMLElement;
  private width: number;
  private height: number;
  private clock: THREE.Clock;
  private webglAvailable: boolean = false;
  private resizeObserver: ResizeObserver;
  private visibilityChangeHandler: () => void;
  private isVisible: boolean = true;
  private selectedNodeId: NodeId | null = null;

  constructor(container: HTMLElement, onNodeSelect?: (id: NodeId) => void) {
    this.container = container;
    this.onNodeSelect = onNodeSelect ?? null;
    this.reducedMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
    this.reducedMotion = this.reducedMotionQuery.matches;
    this.width = container.clientWidth || 640;
    this.height = container.clientHeight || 400;

    this.clock = new THREE.Clock();

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x080a0f);
    this.scene.fog = new THREE.Fog(0x080a0f, 8, 30);

    this.camera = new THREE.PerspectiveCamera(45, this.width / this.height, 0.1, 100);
    this.camera.position.set(0, 3, 10);
    this.camera.lookAt(0, 0, 0);

    try {
      this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
      this.renderer.setSize(this.width, this.height);
      this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
      this.renderer.shadowMap.enabled = true;
      this.container.appendChild(this.renderer.domElement);
      this.webglAvailable = true;

      this.renderer.domElement.addEventListener('webglcontextlost', this.onContextLost);
      this.renderer.domElement.addEventListener('webglcontextrestored', this.onContextRestored);
    } catch {
      this.webglAvailable = false;
      throw new Error('WebGL 2 context could not be initialized');
    }

    this.raycaster = new THREE.Raycaster();
    this.pointer = new THREE.Vector2();

    this.coreGroup = new THREE.Group();
    this.scene.add(this.coreGroup);

    this.buildCore();
    this.buildSourceNodes();
    this.buildSignalPaths();

    this.container.addEventListener('pointermove', this.onPointerMove);
    this.container.addEventListener('pointerdown', this.onPointerDown);
    this.reducedMotionQuery.addEventListener('change', this.onReducedMotionChange);
    // Only an interactive scene (one that has a consumer for node selection)
    // is a focus stop; a decorative scene must not be a dead keyboard control.
    if (this.onNodeSelect) {
      this.container.addEventListener('keydown', this.onKeyDown);
      this.container.setAttribute('tabindex', '0');
    }

    // ResizeObserver for container size changes
    this.resizeObserver = new ResizeObserver(this.onResizeObserver);
    this.resizeObserver.observe(this.container);

    // Visibility-aware animation: pause when tab is hidden
    this.visibilityChangeHandler = this.onVisibilityChange.bind(this);
    document.addEventListener('visibilitychange', this.visibilityChangeHandler);

    if (!this.reducedMotion) {
      this.animate();
    } else {
      this.render();
    }
  }

  private buildCore(): void {
    const core = new THREE.Group();

    const plinthGeo = new THREE.ConeGeometry(1.6, 1.4, 6, 1, true);
    plinthGeo.rotateX(Math.PI / 2);
    const plinthMat = new THREE.MeshStandardMaterial({
      color: 0x141b27,
      roughness: 0.4,
      metalness: 0.8,
    });
    const plinth = new THREE.Mesh(plinthGeo, plinthMat);
    plinth.position.y = -1.4;
    plinth.castShadow = true;
    plinth.receiveShadow = true;
    core.add(plinth);

    const latticeGeo = new THREE.OctahedronGeometry(1.2, 0);
    const latticeMat = new THREE.MeshStandardMaterial({
      color: 0x111722,
      roughness: 0.6,
      metalness: 0.9,
      emissive: 0x9b8cff,
      emissiveIntensity: 0.15,
    });
    const lattice = new THREE.Mesh(latticeGeo, latticeMat);
    lattice.position.y = 0;
    lattice.castShadow = true;
    lattice.receiveShadow = true;
    core.add(lattice);

    const prismGeo = new THREE.OctahedronGeometry(0.8, 0);
    const prismMat = new THREE.MeshStandardMaterial({
      color: 0x9b8cff,
      transparent: true,
      opacity: 0.35,
      roughness: 0.2,
      metalness: 0.1,
      side: THREE.DoubleSide,
    });
    const prism = new THREE.Mesh(prismGeo, prismMat);
    prism.position.y = 1.0;
    core.add(prism);

    const focalGeo = new THREE.SphereGeometry(0.18, 16, 16);
    const focalMat = new THREE.MeshStandardMaterial({
      color: 0x72e4f3,
      emissive: 0x72e4f3,
      emissiveIntensity: 2,
    });
    const focal = new THREE.Mesh(focalGeo, focalMat);
    focal.position.y = 1.6;
    core.add(focal);

    this.coreGroup = core;
    this.scene.add(core);
  }

  private buildSourceNodes(): void {
    const geometries: Record<NodeId, THREE.BufferGeometry> = {
      confluence: new THREE.IcosahedronGeometry(0.5, 1),
      jira: new THREE.BoxGeometry(0.9, 0.9, 0.9),
      bitbucket: new THREE.CylinderGeometry(0, 0.6, 1.0, 6),
    };

    for (const [id, data] of Object.entries(NODES)) {
      const nodeId = id as NodeId;
      const group = new THREE.Group();
      group.position.set(data.position[0], data.position[1], data.position[2]);

      const geo = geometries[nodeId];
      const mat = new THREE.MeshStandardMaterial({
        color: data.color,
        roughness: 0.35,
        metalness: 0.75,
        emissive: data.color,
        emissiveIntensity: 0.1,
      });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.userData = { nodeId, type: 'node' };
      group.add(mesh);

      const canvas = document.createElement('canvas');
      canvas.width = 256;
      canvas.height = 64;
      const ctx = canvas.getContext('2d')!;
      ctx.fillStyle = '#080a0f';
      ctx.fillRect(0, 0, 256, 64);
      ctx.fillStyle = '#ffffff';
      ctx.font = 'bold 14px "Source Code Pro", monospace';
      ctx.fillText(data.label, 8, 24);
      ctx.fillStyle = data.color === 0xedf1f7 ? '#9b8cff' : '#72e4f3';
      ctx.font = '11px "Ubuntu Sans", sans-serif';
      ctx.fillText(data.subtitle, 8, 44);

      const texture = new THREE.CanvasTexture(canvas);
      const spriteMat = new THREE.SpriteMaterial({ map: texture, transparent: true });
      const sprite = new THREE.Sprite(spriteMat);
      sprite.scale.set(2.2, 0.6, 1);
      sprite.position.set(0, 1.4, 0);
      sprite.userData = { nodeId, type: 'label' };
      group.add(sprite);

      this.nodes.set(nodeId, { mesh, labelMesh: sprite, group });
      this.scene.add(group);
    }

    const ambient = new THREE.AmbientLight(0xedf1f7, 0.4);
    this.scene.add(ambient);

    const violetLight = new THREE.PointLight(0x9b8cff, 2, 15);
    violetLight.position.set(-4, 2, -4);
    this.scene.add(violetLight);

    const cyanLight = new THREE.PointLight(0x72e4f3, 2, 15);
    cyanLight.position.set(4, 2, -2);
    this.scene.add(cyanLight);

    const whiteLight = new THREE.DirectionalLight(0xedf1f7, 1);
    whiteLight.position.set(5, 8, 5);
    whiteLight.castShadow = true;
    this.scene.add(whiteLight);
  }

  private buildSignalPaths(): void {
    const corePosition: readonly [number, number, number] = [0, 0, 0];
    const positions: Record<NodeId, readonly [number, number, number]> = {
      confluence: [-4, 2, -4],
      jira: [4, 2, -2],
      bitbucket: [-2, -2, 4],
    };

    for (const [id, position] of Object.entries(positions)) {
      const nodeId = id as NodeId;
      const start = new THREE.Vector3(position[0], position[1], position[2]);
      const end = new THREE.Vector3(...corePosition);

      const curve = new THREE.CatmullRomCurve3([
        start,
        new THREE.Vector3((start.x + end.x) / 2, start.y + 1, (start.z + end.z) / 2),
        end,
      ]);
      const points = curve.getPoints(64);
      const geometry = new THREE.BufferGeometry().setFromPoints(points);

      const material = new THREE.LineBasicMaterial({
        color: NODES[nodeId].color,
        transparent: true,
        opacity: 0.4,
      });
      const line = new THREE.Line(geometry, material);
      line.userData = { nodeId, type: 'signal-path' };
      this.coreGroup.add(line);
      this.signalLines.push(line);

      const particleCount = 8;
      const particlePositions = new Float32Array(particleCount * 3);
      for (let i = 0; i < particleCount; i++) {
        const t = i / particleCount;
        const pos = curve.getPoint(t);
        particlePositions[i * 3] = pos.x;
        particlePositions[i * 3 + 1] = pos.y;
        particlePositions[i * 3 + 2] = pos.z;
      }
      const particleGeo = new THREE.BufferGeometry();
      particleGeo.setAttribute('position', new THREE.BufferAttribute(particlePositions, 3));
      const particleMat = new THREE.PointsMaterial({
        color: NODES[nodeId].color,
        size: 0.06,
        transparent: true,
        opacity: 0.9,
      });
      const particles = new THREE.Points(particleGeo, particleMat);
      particles.userData = { nodeId, type: 'signal-particles', curve, tOffset: 0 };
      this.coreGroup.add(particles);
      this.signalParticles.push(particles);
    }

    const decisionStart = new THREE.Vector3(0, 0, 0);
    const decisionEnd = new THREE.Vector3(5, 0, 2);
    const decisionCurve = new THREE.CatmullRomCurve3([
      decisionStart,
      new THREE.Vector3(2, 0.3, 1),
      decisionEnd,
    ]);
    const decisionPoints = decisionCurve.getPoints(64);
    const decisionGeo = new THREE.BufferGeometry().setFromPoints(decisionPoints);
    const decisionMat = new THREE.LineBasicMaterial({
      color: 0x3ddc97,
      transparent: true,
      opacity: 0.5,
    });
    const decisionLine = new THREE.Line(decisionGeo, decisionMat);
    decisionLine.userData = { type: 'decision-path' };
    this.coreGroup.add(decisionLine);
    this.signalLines.push(decisionLine);

    const dpCount = 6;
    const dpPositions = new Float32Array(dpCount * 3);
    for (let i = 0; i < dpCount; i++) {
      const t = i / dpCount;
      const pos = decisionCurve.getPoint(t);
      dpPositions[i * 3] = pos.x;
      dpPositions[i * 3 + 1] = pos.y;
      dpPositions[i * 3 + 2] = pos.z;
    }
    const decisionParticleGeo = new THREE.BufferGeometry();
    decisionParticleGeo.setAttribute('position', new THREE.BufferAttribute(dpPositions, 3));
    const decisionParticleMat = new THREE.PointsMaterial({
      color: 0x3ddc97,
      size: 0.05,
      transparent: true,
      opacity: 0.9,
    });
    const decisionParticles = new THREE.Points(decisionParticleGeo, decisionParticleMat);
    decisionParticles.userData = { type: 'decision-particles', curve: decisionCurve, tOffset: 0 };
    this.coreGroup.add(decisionParticles);
    this.signalParticles.push(decisionParticles);
  }

  private onPointerMove = (event: PointerEvent): void => {
    if (!this.renderer) return;
    const rect = this.renderer.domElement.getBoundingClientRect();
    this.pointer.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
    this.pointer.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;

    this.raycaster.setFromCamera(this.pointer, this.camera);

    const intersects = this.raycaster.intersectObjects(
      Array.from(this.nodes.values()).map((n) => n.mesh)
    );

    if (intersects.length > 0) {
      const mesh = intersects[0]!.object as THREE.Mesh;
      const nodeId = mesh.userData.nodeId as NodeId;
      const node = this.nodes.get(nodeId);
      if (node) {
        node.mesh.scale.setScalar(1.15);
        const mat = node.mesh.material as THREE.MeshStandardMaterial;
        mat.emissiveIntensity = 0.35;
        this.renderer.domElement.style.cursor = this.onNodeSelect ? 'pointer' : 'default';
      }
    } else {
      for (const node of this.nodes.values()) {
        node.mesh.scale.setScalar(1);
        const mat = node.mesh.material as THREE.MeshStandardMaterial;
        mat.emissiveIntensity = 0.1;
      }
      this.renderer.domElement.style.cursor = 'default';
    }
  };

  private onPointerDown = (event: PointerEvent): void => {
    if (!this.renderer) return;
    const rect = this.renderer.domElement.getBoundingClientRect();
    this.pointer.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
    this.pointer.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;

    this.raycaster.setFromCamera(this.pointer, this.camera);
    const intersects = this.raycaster.intersectObjects(
      Array.from(this.nodes.values()).map((n) => n.mesh)
    );

    if (intersects.length > 0 && this.onNodeSelect) {
      const nodeId = (intersects[0]!.object as THREE.Mesh).userData.nodeId as NodeId;
      this.selectNode(nodeId);
    }
  };

  private onKeyDown = (event: KeyboardEvent): void => {
    const nodeIds: NodeId[] = ['confluence', 'jira', 'bitbucket'];
    const current = this.selectedNodeId;
    const currentIndex = current ? nodeIds.indexOf(current) : -1;
    let targetIndex = -1;

    switch (event.key) {
      case 'ArrowRight':
      case 'ArrowDown':
        targetIndex = (currentIndex + 1) % nodeIds.length;
        break;
      case 'ArrowLeft':
      case 'ArrowUp':
        targetIndex = (currentIndex - 1 + nodeIds.length) % nodeIds.length;
        break;
      case 'Enter':
      case ' ':
        if (current && this.onNodeSelect) {
          this.selectNode(current);
        }
        return;
      default:
        return;
    }

    if (targetIndex >= 0 && this.onNodeSelect) {
      event.preventDefault();
      const target = nodeIds[targetIndex];
      if (target) {
        this.selectNode(target);
      }
    }
  };

  private selectNode(nodeId: NodeId): void {
    for (const [id, node] of this.nodes) {
      const isSelected = id === nodeId;
      node.mesh.scale.setScalar(isSelected ? 1.3 : 1);
      const mat = node.mesh.material as THREE.MeshStandardMaterial;
      mat.emissiveIntensity = isSelected ? 0.6 : 0.1;
      mat.color.setHex(isSelected ? 0xffffff : NODES[id].color);
    }

    const target = NODES[nodeId].position;
    const startPos = { ...this.camera.position };
    const targetPos = new THREE.Vector3(target[0] * 1.8, target[1] * 1.8, target[2] * 1.8 + 4);
    let progress = 0;
    const duration = this.reducedMotion ? 0 : 800;

    const step = () => {
      if (progress >= 1) return;
      const elapsed = this.clock.getElapsedTime() * 1000;
      progress = Math.min(elapsed / duration, 1);
      const eased = progress < 0.5 ? 2 * progress * progress : -1 + (4 - 2 * progress) * progress;
      this.camera.position.lerpVectors(
        new THREE.Vector3(startPos.x, startPos.y, startPos.z),
        targetPos,
        eased
      );
      this.camera.lookAt(0, 0, 0);
      this.render();
      if (progress < 1) {
        requestAnimationFrame(step);
      }
    };
    step();

    this.onNodeSelect?.(nodeId);
    this.selectedNodeId = nodeId;
  }

  private onResize = (): void => {
    this.width = this.container.clientWidth || 640;
    this.height = this.container.clientHeight || 400;
    this.camera.aspect = this.width / this.height;
    this.camera.updateProjectionMatrix();
    if (this.renderer) {
      this.renderer.setSize(this.width, this.height);
    }
    this.render();
  };

  private onResizeObserver = (entries: ResizeObserverEntry[]): void => {
    for (const entry of entries) {
      const { width, height } = entry.contentRect;
      if (width > 0 && height > 0) {
        this.width = width;
        this.height = height;
        this.camera.aspect = width / height;
        this.camera.updateProjectionMatrix();
        if (this.renderer) {
          this.renderer.setSize(width, height);
        }
        this.render();
      }
    }
  };

  private onVisibilityChange = (): void => {
    this.isVisible = document.visibilityState === 'visible';
    if (!this.isVisible) {
      this.stop();
      return;
    }
    // stop() clears isAnimating while hidden, so returning to the tab has to
    // restart from the visibility signal; checking isAnimating would leave the
    // hero frozen for good after the first tab switch.
    if (!this.webglAvailable) return;
    if (this.reducedMotion) {
      this.render();
    } else if (!this.isAnimating) {
      this.start();
    }
  };

  private animate = (): void => {
    if (!this.isAnimating || !this.isVisible) return;
    this.animationId = requestAnimationFrame(this.animate);

    const time = this.clock.getElapsedTime();

    this.coreGroup.position.y = Math.sin(time * 0.5) * 0.1;
    this.coreGroup.rotation.y = time * 0.15;

    for (const [id, node] of this.nodes) {
      const baseY = NODES[id].position[1];
      node.group.position.y = baseY + Math.sin(time * 0.7 + id.charCodeAt(0)) * 0.08;
      node.group.rotation.y = time * 0.2;
    }

    for (const particles of this.signalParticles) {
      const userData = particles.userData as { curve: THREE.CatmullRomCurve3; tOffset: number };
      userData.tOffset += this.reducedMotion ? 0 : 0.015;
      if (userData.tOffset > 1) userData.tOffset = 0;

      const positions = particles.geometry.attributes.position as THREE.BufferAttribute;
      for (let i = 0; i < positions.count; i++) {
        const t = ((i / positions.count) + userData.tOffset) % 1;
        const pos = userData.curve.getPoint(t);
        positions.setXYZ(i, pos.x, pos.y, pos.z);
      }
      positions.needsUpdate = true;
    }

    this.render();
  };

  private render(): void {
    if (this.renderer) {
      this.renderer.render(this.scene, this.camera);
    }
  }

  public start(): void {
    this.isAnimating = true;
    if (!this.reducedMotion) {
      // A restart must not leave the previous rAF chain running alongside the
      // new one (visibility/context recovery call start() after stop()).
      if (this.animationId) cancelAnimationFrame(this.animationId);
      this.animate();
    } else {
      this.render();
    }
  }

  private onReducedMotionChange = (event: MediaQueryListEvent): void => {
    this.reducedMotion = event.matches;
    if (this.isAnimating) {
      this.stop();
      this.start();
    } else if (this.reducedMotion) {
      this.render();
    } else if (this.isVisible && this.webglAvailable) {
      // Returning from reduced motion after a tab switch/context restore must
      // restart the loop; the reduced branch left isAnimating false.
      this.start();
    }
  };

  public stop(): void {
    this.isAnimating = false;
    if (this.animationId) {
      cancelAnimationFrame(this.animationId);
    }
  }

  public isWebGLAvailable(): boolean {
    return this.webglAvailable;
  }

  private onContextLost = (event: Event): void => {
    event.preventDefault();
    this.webglAvailable = false;
    this.stop();
  };

  private onContextRestored = (): void => {
    this.webglAvailable = true;
    if (!this.isVisible) return;
    if (this.reducedMotion) {
      this.render();
    } else if (!this.isAnimating) {
      this.start();
    }
  };

  public dispose(): void {
    this.stop();
    this.container.removeEventListener('pointermove', this.onPointerMove);
    this.container.removeEventListener('pointerdown', this.onPointerDown);
    this.container.removeEventListener('keydown', this.onKeyDown);
    this.reducedMotionQuery.removeEventListener('change', this.onReducedMotionChange);
    this.resizeObserver.disconnect();
    document.removeEventListener('visibilitychange', this.visibilityChangeHandler);
    window.removeEventListener('resize', this.onResize);

    for (const node of this.nodes.values()) {
      node.mesh.geometry.dispose();
      (node.mesh.material as THREE.Material).dispose();
      (node.labelMesh.material as THREE.Material).dispose();
    }
    for (const line of this.signalLines) {
      line.geometry.dispose();
      (line.material as THREE.Material).dispose();
    }
    for (const particles of this.signalParticles) {
      particles.geometry.dispose();
      (particles.material as THREE.Material).dispose();
    }
    this.coreGroup.traverse((obj) => {
      if (obj instanceof THREE.Mesh) {
        obj.geometry.dispose();
        (obj.material as THREE.Material).dispose();
      }
    });
    if (this.renderer) {
      this.renderer.dispose();
      this.container.removeChild(this.renderer.domElement);
    }
  }

  public getElement(): HTMLElement | null {
    return this.renderer ? this.renderer.domElement : null;
  }
}
