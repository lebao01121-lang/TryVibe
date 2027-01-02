'use client';

import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { usePrefersReducedMotion } from '@atelier/motion-kit';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { getGltfLoader } from '@/lib/gltf-loader';

const FOV_DEG = 30;

function disposeModel(root: THREE.Object3D): void {
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    mesh.geometry.dispose();
    for (const mat of [mesh.material].flat()) {
      (mat as THREE.MeshStandardMaterial).map?.dispose();
      mat.dispose();
    }
  });
}

export function Product3DViewer({ url, name }: { url: string; name: string }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const rotateRef = useRef<((deltaRad: number) => void) | null>(null);
  const reducedMotion = usePrefersReducedMotion();
  const [status, setStatus] = useState<'LOADING' | 'READY' | 'ERROR'>('LOADING');

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return undefined;
    setStatus('LOADING');

    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
    } catch {
      setStatus('ERROR');
      return undefined;
    }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.toneMapping = THREE.NeutralToneMapping;

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(FOV_DEG, 1, 0.01, 50);
    const keyLight = new THREE.DirectionalLight(0xffffff, 2.2);
    keyLight.position.set(1.5, 2, 2.5);
    // Lights follow the camera so the back of the garment is lit as well as the front
    camera.add(keyLight);
    scene.add(camera, new THREE.HemisphereLight(0xffffff, 0x9a9a9a, 1.8));

    const controls = new OrbitControls(camera, canvas);
    controls.enablePan = false;
    controls.enableZoom = false;
    controls.enableDamping = true;
    controls.autoRotate = !reducedMotion;
    // OrbitControls sets `none`, which would trap page scrolling on phones
    canvas.style.touchAction = 'pan-y';
    controls.addEventListener('start', () => {
      controls.autoRotate = false;
    });

    let model: THREE.Group | null = null;
    let disposed = false;
    let needsRender = true;
    rotateRef.current = (deltaRad) => {
      controls.autoRotate = false;
      if (model) model.rotation.y += deltaRad;
      needsRender = true;
    };

    getGltfLoader().load(
      url,
      (gltf) => {
        if (disposed) {
          disposeModel(gltf.scene);
          return;
        }
        const sphere = new THREE.Box3()
          .setFromObject(gltf.scene)
          .getBoundingSphere(new THREE.Sphere());
        gltf.scene.traverse((obj) => {
          const mesh = obj as THREE.Mesh;
          if (!mesh.isMesh) return;
          for (const mat of [mesh.material].flat()) mat.side = THREE.DoubleSide;
        });
        gltf.scene.position.sub(sphere.center);
        model = new THREE.Group().add(gltf.scene);
        scene.add(model);
        const distance = sphere.radius / Math.sin(THREE.MathUtils.degToRad(FOV_DEG / 2));
        camera.position.set(0, distance * 0.12, distance);
        needsRender = true;
        setStatus('READY');
      },
      undefined,
      () => {
        if (!disposed) setStatus('ERROR');
      },
    );

    const resizeObserver = new ResizeObserver(() => {
      const w = Math.max(1, canvas.clientWidth);
      const h = Math.max(1, canvas.clientHeight);
      renderer.setSize(w, h, false);
      camera.aspect = w / h;
      // Keep the model inside a portrait frame, where width is the limiting side
      camera.zoom = Math.min(1, camera.aspect);
      camera.updateProjectionMatrix();
      needsRender = true;
    });
    resizeObserver.observe(canvas);

    renderer.setAnimationLoop(() => {
      if (controls.update() || needsRender) {
        needsRender = false;
        renderer.render(scene, camera);
      }
    });

    return () => {
      disposed = true;
      rotateRef.current = null;
      resizeObserver.disconnect();
      renderer.setAnimationLoop(null);
      controls.dispose();
      if (model) disposeModel(model);
      renderer.dispose();
    };
  }, [reducedMotion, url]);

  const handleKeyDown = (event: KeyboardEvent<HTMLCanvasElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    rotateRef.current?.(event.key === 'ArrowRight' ? 0.2 : -0.2);
  };

  return (
    <div data-testid="pdp-3d-viewer" data-status={status} className="relative h-full w-full">
      <canvas
        ref={canvasRef}
        tabIndex={0}
        role="img"
        aria-label={`Mô hình 3D ${name}. Kéo hoặc dùng phím mũi tên trái, phải để xoay.`}
        onKeyDown={handleKeyDown}
        className="block h-full w-full cursor-grab active:cursor-grabbing"
      />
      {status !== 'READY' ? (
        <p
          role="status"
          className="pointer-events-none absolute inset-0 flex items-center justify-center px-6 text-center text-[13px] text-[#666666]"
        >
          {status === 'LOADING'
            ? 'Đang tải mô hình 3D...'
            : 'Chưa mở được mô hình 3D. Bạn hãy xem ảnh sản phẩm.'}
        </p>
      ) : (
        <p className="pointer-events-none absolute top-3 left-3 bg-[#FFFFFF]/90 px-2 py-1 text-[11px] text-[#454A4C]">
          Mô hình 3D minh hoạ · Màu có thể khác ảnh chụp
        </p>
      )}
    </div>
  );
}
