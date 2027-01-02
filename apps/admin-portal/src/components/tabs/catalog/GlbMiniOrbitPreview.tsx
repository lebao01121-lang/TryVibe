'use client';

import { useEffect, useRef, useState } from 'react';
import { GARMENT_MODEL_3D_MAX_SIZE_BYTES, inspectGlbBinaryHeaderAndJson } from '@atelier/contracts';

export interface ExtractedGlbPreviewMesh {
  positions: Float32Array;
  normals: Float32Array;
  indices: Uint32Array;
  vertexCount: number;
  triangleCount: number;
}

const DRACO_EXTENSION = 'KHR_draco_mesh_compression';

/** The part of Google's Draco decoder (`public/draco/`) that the preview uses. */
export interface DracoDecoderModule {
  Decoder: new () => {
    DecodeArrayToMesh(data: Uint8Array, length: number, mesh: DracoMesh): { ok(): boolean };
    GetTrianglesUInt32Array(mesh: DracoMesh, byteLength: number, ptr: number): boolean;
    GetAttributeByUniqueId(mesh: DracoMesh, id: number): object;
    GetAttributeDataArrayForAllPoints(mesh: DracoMesh, attr: object, type: number, byteLength: number, ptr: number): boolean;
  };
  Mesh: new () => DracoMesh;
  DT_FLOAT32: number;
  HEAPF32: Float32Array;
  HEAPU32: Uint32Array;
  _malloc(byteLength: number): number;
  _free(ptr: number): void;
  destroy(obj: object): void;
}
interface DracoMesh { num_points(): number; num_faces(): number }

function decodeDracoPrimitive(draco: DracoDecoderModule, data: Uint8Array, attrIds: Record<string, unknown>) {
  if (typeof attrIds.POSITION !== 'number') return null;
  const decoder = new draco.Decoder();
  const mesh = new draco.Mesh();
  try {
    if (!decoder.DecodeArrayToMesh(data, data.byteLength, mesh).ok()) return null;
    const points = mesh.num_points(), indexCount = mesh.num_faces() * 3;
    if (points < 3 || points > 500_000 || indexCount < 3 || indexCount > 500_000) return null;
    const copyOut = <T,>(byteLength: number, read: (ptr: number) => T): T => {
      const ptr = draco._malloc(byteLength);
      try { return read(ptr); } finally { draco._free(ptr); }
    };
    // Read HEAP* only after the decoder call: growing the wasm memory replaces the views
    const readVec3 = (id: number) => copyOut(points * 12, (ptr) => {
      decoder.GetAttributeDataArrayForAllPoints(mesh, decoder.GetAttributeByUniqueId(mesh, id), draco.DT_FLOAT32, points * 12, ptr);
      return draco.HEAPF32.slice(ptr / 4, ptr / 4 + points * 3);
    });
    return {
      positions: readVec3(attrIds.POSITION),
      normals: typeof attrIds.NORMAL === 'number' ? readVec3(attrIds.NORMAL) : null,
      indices: copyOut(indexCount * 4, (ptr) => {
        decoder.GetTrianglesUInt32Array(mesh, indexCount * 4, ptr);
        return draco.HEAPU32.slice(ptr / 4, ptr / 4 + indexCount);
      }),
    };
  } finally {
    draco.destroy(mesh);
    draco.destroy(decoder);
  }
}

let dracoDecoderPromise: Promise<DracoDecoderModule> | null = null;

function loadDracoDecoder(): Promise<DracoDecoderModule> {
  dracoDecoderPromise ??= new Promise<DracoDecoderModule>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = '/draco/draco_wasm_wrapper.js';
    script.onload = () => {
      (window as unknown as { DracoDecoderModule: () => Promise<DracoDecoderModule> }).DracoDecoderModule().then(resolve, reject);
    };
    script.onerror = () => reject(new Error('không tải được bộ giải nén Draco'));
    document.head.appendChild(script);
  }).catch((err) => {
    dracoDecoderPromise = null;
    throw err;
  });
  return dracoDecoderPromise;
}

async function parsePreviewMesh(bytes: Uint8Array): Promise<ExtractedGlbPreviewMesh | null> {
  const used = inspectGlbBinaryHeaderAndJson(bytes, GARMENT_MODEL_3D_MAX_SIZE_BYTES).json?.extensionsUsed;
  const isDraco = Array.isArray(used) && used.includes(DRACO_EXTENSION);
  return extractGlbPreviewMesh(bytes, isDraco ? await loadDracoDecoder() : undefined);
}

// shortcut: extracts first mesh primitive (TRIANGLES) for admin QC preview; upgrade if multi-node skinning preview is needed
export function extractGlbPreviewMesh(bytes: Uint8Array, draco?: DracoDecoderModule): ExtractedGlbPreviewMesh | null {
  const info = inspectGlbBinaryHeaderAndJson(bytes, GARMENT_MODEL_3D_MAX_SIZE_BYTES);
  if (!info.valid || !info.json || typeof info.binChunkOffset !== 'number' || typeof info.binChunkLength !== 'number') return null;
  const meshes = Array.isArray(info.json.meshes) ? info.json.meshes : [];
  const accessors = Array.isArray(info.json.accessors) ? info.json.accessors : [];
  const views = Array.isArray(info.json.bufferViews) ? info.json.bufferViews : [];
  const prim = (meshes[0] as { primitives?: Array<Record<string, unknown>> } | undefined)?.primitives?.[0];
  const attrs = (prim?.attributes ?? null) as Record<string, unknown> | null;
  if (!attrs || typeof attrs.POSITION !== 'number' || (prim?.mode !== undefined && prim.mode !== 4)) return null;

  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const binStart = info.binChunkOffset, binLen = info.binChunkLength;
  const resolveSlice = (accIdx: unknown, minElem: number) => {
    if (typeof accIdx !== 'number' || !Number.isSafeInteger(accIdx) || accIdx < 0 || accIdx >= accessors.length) return null;
    const acc = accessors[accIdx];
    if (!acc || typeof acc !== 'object') return null;
    const accRec = acc as Record<string, unknown>;
    const bvIdx = accRec.bufferView;
    if (typeof bvIdx !== 'number' || !Number.isSafeInteger(bvIdx) || bvIdx < 0 || bvIdx >= views.length) return null;
    const bv = views[bvIdx];
    if (!bv || typeof bv !== 'object') return null;
    const bvRec = bv as Record<string, unknown>;
    const count = accRec.count;
    const bvOff = bvRec.byteOffset ?? 0;
    const bvLen = bvRec.byteLength;
    const accOff = accRec.byteOffset ?? 0;
    const stride = bvRec.byteStride ?? minElem;
    if (
      typeof count !== 'number' || !Number.isSafeInteger(count) || count < 3 || count > 500_000 ||
      typeof bvOff !== 'number' || !Number.isSafeInteger(bvOff) || bvOff < 0 ||
      typeof bvLen !== 'number' || !Number.isSafeInteger(bvLen) || bvLen <= 0 ||
      typeof accOff !== 'number' || !Number.isSafeInteger(accOff) || accOff < 0 ||
      typeof stride !== 'number' || !Number.isSafeInteger(stride) || stride < minElem || stride > 256 ||
      bvOff + bvLen > binLen || accOff + (count - 1) * stride + minElem > bvLen
    ) {
      return null;
    }
    return { accRec, count, bvOff, accOff, stride };
  };
  const readVec3 = (accIdx: unknown): Float32Array | null => {
    const slice = resolveSlice(accIdx, 12);
    if (!slice || slice.accRec.componentType !== 5126 || slice.accRec.type !== 'VEC3') return null;
    const out = new Float32Array(slice.count * 3);
    for (let i = 0; i < slice.count; i += 1) {
      const base = binStart + slice.bvOff + slice.accOff + i * slice.stride;
      out[i * 3] = dv.getFloat32(base, true);
      out[i * 3 + 1] = dv.getFloat32(base + 4, true);
      out[i * 3 + 2] = dv.getFloat32(base + 8, true);
    }
    return out;
  };

  const dracoExt = (prim?.extensions as Record<string, { bufferView?: unknown; attributes?: Record<string, unknown> }> | undefined)?.[DRACO_EXTENSION];
  let decoded: ReturnType<typeof decodeDracoPrimitive> = null;
  if (dracoExt) {
    const bv = typeof dracoExt.bufferView === 'number' ? (views[dracoExt.bufferView] as Record<string, unknown> | undefined) : undefined;
    const off = bv?.byteOffset ?? 0, len = bv?.byteLength;
    if (
      !draco || !dracoExt.attributes ||
      typeof off !== 'number' || !Number.isSafeInteger(off) || off < 0 ||
      typeof len !== 'number' || !Number.isSafeInteger(len) || len <= 0 || off + len > binLen
    ) {
      return null;
    }
    decoded = decodeDracoPrimitive(draco, bytes.subarray(binStart + off, binStart + off + len), dracoExt.attributes);
    if (!decoded) return null;
  }

  const positions = decoded?.positions ?? readVec3(attrs.POSITION);
  if (!positions) return null;
  const posCount = positions.length / 3;
  let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < posCount; i += 1) {
    const x = positions[i * 3]!, y = positions[i * 3 + 1]!, z = positions[i * 3 + 2]!;
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
  }
  const cx = (minX + maxX) * 0.5, cy = (minY + maxY) * 0.5, cz = (minZ + maxZ) * 0.5;
  const halfSpan = Math.max(maxX - minX, maxY - minY, maxZ - minZ, 1e-5) * 0.5;
  for (let i = 0; i < posCount; i += 1) {
    positions[i * 3] = (positions[i * 3]! - cx) / halfSpan;
    positions[i * 3 + 1] = (positions[i * 3 + 1]! - cy) / halfSpan;
    positions[i * 3 + 2] = (positions[i * 3 + 2]! - cz) / halfSpan;
  }

  let rawIndices: Uint32Array;
  if (decoded) {
    rawIndices = decoded.indices;
  } else if (prim?.indices !== undefined && prim.indices !== null) {
    const accCandidate = typeof prim.indices === 'number' && Number.isSafeInteger(prim.indices)
      ? (accessors[prim.indices] as Record<string, unknown> | undefined)
      : undefined;
    const ct = accCandidate?.componentType;
    const elem = ct === 5121 ? 1 : ct === 5123 ? 2 : ct === 5125 ? 4 : 0;
    const slice = elem ? resolveSlice(prim.indices, elem) : null;
    if (!slice || slice.accRec.type !== 'SCALAR') return null;
    rawIndices = new Uint32Array(slice.count);
    for (let i = 0; i < slice.count; i += 1) {
      const off = binStart + slice.bvOff + slice.accOff + i * slice.stride;
      const idx = elem === 1 ? dv.getUint8(off) : elem === 2 ? dv.getUint16(off, true) : dv.getUint32(off, true);
      if (idx >= posCount) return null;
      rawIndices[i] = idx;
    }
  } else {
    rawIndices = Uint32Array.from({ length: posCount }, (_, i) => i);
  }
  const triangleCount = Math.floor(rawIndices.length / 3);
  if (triangleCount < 1) return null;
  const indices = rawIndices.subarray(0, triangleCount * 3);

  let normals = decoded ? decoded.normals : typeof attrs.NORMAL === 'number' ? readVec3(attrs.NORMAL) : null;
  if (!normals || normals.length !== positions.length) {
    normals = new Float32Array(positions.length);
    for (let t = 0; t < indices.length; t += 3) {
      const a = indices[t]! * 3, b = indices[t + 1]! * 3, c = indices[t + 2]! * 3;
      const ux = positions[b]! - positions[a]!, uy = positions[b + 1]! - positions[a + 1]!, uz = positions[b + 2]! - positions[a + 2]!;
      const vx = positions[c]! - positions[a]!, vy = positions[c + 1]! - positions[a + 1]!, vz = positions[c + 2]! - positions[a + 2]!;
      const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      for (const k of [a, b, c]) { normals[k]! += nx; normals[k + 1]! += ny; normals[k + 2]! += nz; }
    }
    for (let i = 0; i < posCount; i += 1) {
      const k = i * 3, len = Math.hypot(normals[k]!, normals[k + 1]!, normals[k + 2]!);
      if (len > 1e-6) { normals[k]! /= len; normals[k + 1]! /= len; normals[k + 2]! /= len; } else { normals[k + 2] = 1; }
    }
  }
  return { positions, normals, indices, vertexCount: posCount, triangleCount };
}

export function GlbMiniOrbitPreview({ url, bytes }: { url?: string | null; bytes?: Uint8Array | null }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const orbitRef = useRef({ yaw: 0.42, pitch: 0.18, dragging: false, lastX: 0, lastY: 0 });
  const [mesh, setMesh] = useState<ExtractedGlbPreviewMesh | null>(null);
  const [fallbackLabel, setFallbackLabel] = useState<string | null>(null);

  useEffect(() => {
    const ctrl = new AbortController();
    if (bytes) {
      parsePreviewMesh(bytes)
        .catch(() => null)
        .then((parsed) => {
          if (ctrl.signal.aborted) return;
          setMesh(parsed);
          setFallbackLabel(parsed ? null : 'Tệp .glb không hợp lệ hoặc không có lưới 3D.');
        });
      return () => ctrl.abort();
    }
    if (!url) return undefined;
    setFallbackLabel('Đang tải mô hình 3D .glb...');
    fetch(url, { signal: ctrl.signal })
      .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((buf) => parsePreviewMesh(new Uint8Array(buf)))
      .then((parsed) => {
        if (ctrl.signal.aborted) return;
        setMesh(parsed);
        setFallbackLabel(parsed ? null : 'Không đọc được primitive 3D từ tệp .glb.');
      })
      .catch((err) => { if (!ctrl.signal.aborted) setFallbackLabel(`Chưa tải được bản xem trước 3D (${err instanceof Error ? err.message : 'Lỗi mạng'}).`); });
    return () => ctrl.abort();
  }, [url, bytes]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!mesh || !canvas) return undefined;
    const gl = canvas.getContext('webgl2', { antialias: true, alpha: true });
    if (!gl) { setFallbackLabel('WebGL2 không khả dụng — đã xác thực lưới .glb thành công.'); return undefined; }
    const compile = (type: number, src: string) => { const s = gl.createShader(type)!; gl.shaderSource(s, src); gl.compileShader(s); return s; };
    const vs = compile(gl.VERTEX_SHADER, `#version 300 es\nlayout(location=0) in vec3 aPos; layout(location=1) in vec3 aNorm; uniform mat3 uRot; uniform float uAspect; out vec3 vN;\nvoid main(){ vec3 p = uRot * aPos; float w = 2.8 - p.z; vN = uRot * aNorm; gl_Position = vec4((p.x * 1.6) / uAspect, p.y * 1.6, (w * 6.0 - 8.32) / 4.4, w); }`);
    const fs = compile(gl.FRAGMENT_SHADER, `#version 300 es\nprecision mediump float; in vec3 vN; out vec4 c;\nvoid main(){ vec3 n = normalize(gl_FrontFacing ? vN : -vN); float d = max(dot(n, normalize(vec3(0.45,0.72,0.65))), 0.0); float r = pow(1.0 - max(n.z,0.0), 2.2)*0.3 + pow(max(dot(n, normalize(vec3(0.25,0.55,0.85))),0.0), 20.0)*0.25; c = vec4(vec3(0.16,0.11,0.08) + vec3(0.75,0.59,0.36)*(0.24+d*0.76) + vec3(0.95,0.84,0.62)*r, 1.0); }`);
    const prog = gl.createProgram()!;
    gl.attachShader(prog, vs); gl.attachShader(prog, fs); gl.linkProgram(prog); gl.deleteShader(vs); gl.deleteShader(fs);
    const vao = gl.createVertexArray(); gl.bindVertexArray(vao);
    const mkBuf = (target: number, data: Float32Array | Uint32Array, loc?: number) => {
      const b = gl.createBuffer()!; gl.bindBuffer(target, b); gl.bufferData(target, data as unknown as BufferSource, gl.STATIC_DRAW);
      if (loc !== undefined) { gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 3, gl.FLOAT, false, 0, 0); }
      return b;
    };
    const posB = mkBuf(gl.ARRAY_BUFFER, mesh.positions, 0), nrmB = mkBuf(gl.ARRAY_BUFFER, mesh.normals, 1), idxB = mkBuf(gl.ELEMENT_ARRAY_BUFFER, mesh.indices);
    const uRot = gl.getUniformLocation(prog, 'uRot'), uAspect = gl.getUniformLocation(prog, 'uAspect');
    gl.enable(gl.DEPTH_TEST);
    let raf = 0;
    const draw = () => {
      if (!orbitRef.current.dragging) orbitRef.current.yaw += 0.008;
      const cy = Math.cos(orbitRef.current.yaw), sy = Math.sin(orbitRef.current.yaw), cp = Math.cos(orbitRef.current.pitch), sp = Math.sin(orbitRef.current.pitch);
      gl.viewport(0, 0, canvas.width, canvas.height); gl.clearColor(0.11, 0.08, 0.06, 1); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      gl.useProgram(prog); gl.uniform1f(uAspect, canvas.width / canvas.height);
      gl.uniformMatrix3fv(uRot, false, [cy, sp * sy, -cp * sy, 0, cp, sp, sy, -sp * cy, cp * cy]);
      gl.bindVertexArray(vao); gl.drawElements(gl.TRIANGLES, mesh.indices.length, gl.UNSIGNED_INT, 0);
      raf = window.requestAnimationFrame(draw);
    };
    raf = window.requestAnimationFrame(draw);
    return () => { window.cancelAnimationFrame(raf); gl.deleteBuffer(posB); gl.deleteBuffer(nrmB); gl.deleteBuffer(idxB); gl.deleteVertexArray(vao); gl.deleteProgram(prog); };
  }, [mesh]);

  return (
    <div data-testid="glb-mini-orbit-preview" className="relative overflow-hidden rounded-2xl border border-[var(--adm-border-strong)] bg-[#111214] p-2 text-[#F4F4F5]">
      <canvas
        ref={canvasRef} width={280} height={196} aria-label="Xem trước xoay 360 độ mô hình 3D GLB"
        onPointerDown={(e) => { e.currentTarget.setPointerCapture(e.pointerId); orbitRef.current.dragging = true; orbitRef.current.lastX = e.clientX; orbitRef.current.lastY = e.clientY; }}
        onPointerMove={(e) => { if (!orbitRef.current.dragging) return; orbitRef.current.yaw += (e.clientX - orbitRef.current.lastX) * 0.012; orbitRef.current.pitch = Math.max(-1.3, Math.min(1.3, orbitRef.current.pitch + (e.clientY - orbitRef.current.lastY) * 0.012)); orbitRef.current.lastX = e.clientX; orbitRef.current.lastY = e.clientY; }}
        onPointerUp={() => { orbitRef.current.dragging = false; }}
        className={`h-44 w-full cursor-grab rounded-xl active:cursor-grabbing ${fallbackLabel ? 'hidden' : 'block'}`}
      />
      {fallbackLabel ? <p data-testid="glb-mini-orbit-fallback" className="flex h-28 items-center justify-center px-3 text-center text-[11px] text-[#A1A1AA]">{fallbackLabel}</p> : null}
      <div className="mt-1.5 flex items-center justify-between gap-2 px-1 font-mono text-[10px] text-[#D4D4D8]">
        <span>⟲ Kéo chuột xoay 360° · Pure WebGL2</span>
        {mesh ? <span data-testid="glb-mini-orbit-stats" className="whitespace-nowrap tabular-nums">{mesh.vertexCount.toLocaleString('vi-VN')} đỉnh · {mesh.triangleCount.toLocaleString('vi-VN')} tam giác</span> : null}
      </div>
    </div>
  );
}
