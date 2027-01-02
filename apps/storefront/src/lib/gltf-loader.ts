import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';

/** Must match the two files copied from `three/examples/jsm/libs/draco/gltf` into `public/`. */
export const DRACO_DECODER_PATH = '/models/draco/';

let sharedGltfLoader: GLTFLoader | null = null;

/** One loader for every storefront viewer: catalog `.glb` files are Draco-compressed. */
export function getGltfLoader(): GLTFLoader {
  if (!sharedGltfLoader) {
    sharedGltfLoader = new GLTFLoader().setDRACOLoader(
      new DRACOLoader().setDecoderPath(DRACO_DECODER_PATH),
    );
  }
  return sharedGltfLoader;
}
