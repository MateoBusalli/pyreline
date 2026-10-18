import * as THREE from 'three';
import { Pass, FullScreenQuad } from 'three/addons/postprocessing/Pass.js';

// ===== Volumes de feu et de fumée : rendus APRÈS le décor, bornés par lui =====
//
// Le mur de feu et la fumée sont raymarchés (flamevol.js, smokevol.js). Un
// volume n'a qu'une profondeur par pixel ; il écrivait celle d'entrée dans sa
// cellule, et le raymarch intégrait ensuite toute la colonne — y compris ce qui
// se trouve DERRIÈRE un objet plongé dans le feu. Un camion au milieu du brasier
// se faisait donc peindre par les flammes de l'autre côté de lui-même : on le
// voyait en fantôme, ses arêtes en pointillés. Avec la caméra haute, on regarde
// le camion dans le feu en permanence.
//
// Le correctif : chaque rayon s'arrête sur le décor. Il faut pour ça la
// profondeur de la scène opaque, que les volumes ne peuvent pas lire pendant
// qu'elle s'écrit (boucle de rétroaction). D'où deux temps :
//   1. le RenderPass normal dessine tout SAUF le calque VOL_LAYER, dans une
//      cible munie d'une texture de profondeur ;
//   2. cette passe-ci recopie la profondeur en distance de vue linéaire (m),
//      puis dessine le calque VOL_LAYER par-dessus : flammes, fumée, braises,
//      eau, et les repères faits pour se lire À TRAVERS le feu. Leur ordre
//      relatif (renderOrder) est exactement celui d'avant — ils sont triés
//      entre eux, dans la même passe.

export const VOL_LAYER = 1;

// Range un objet (et toute sa descendance : les calques ne s'héritent pas)
// dans le calque des volumes
export function toVolumeLayer(obj) {
  obj.traverse((o) => o.layers.set(VOL_LAYER));
  return obj;
}

// Profondeur de vue du décor, partagée par les deux shaders de volume.
// uSceneOn = 0 tant que la passe n'a rien produit : on n'arrête alors rien.
export const sceneDepthU = {
  uSceneDepth: { value: null },
  uSceneOn: { value: 0 },
};

export const SCENE_DEPTH_GLSL = /* glsl */ `
uniform sampler2D uSceneDepth;
uniform float uSceneOn;
// Distance le long du rayon (rd normalisé, origine caméra) jusqu'au décor
// opaque sous ce pixel. Très grande si la passe n'est pas branchée.
float pyrSceneT(vec3 rd) {
  if (uSceneOn < 0.5) return 1e9;
  float d = texelFetch(uSceneDepth, ivec2(gl_FragCoord.xy), 0).r;
  vec3 fwd = -vec3(viewMatrix[0][2], viewMatrix[1][2], viewMatrix[2][2]);
  return d / max(dot(rd, fwd), 1e-3);
}`;

export class VolumePass extends Pass {
  constructor(scene, camera, hasVolumes) {
    super();
    this.scene = scene;
    this.camera = camera;
    // () => bool : un volume est-il à l'écran ? Sinon on s'épargne la copie de
    // profondeur (le calque, lui, se dessine toujours : eau, repères)
    this.hasVolumes = hasVolumes;
    this.needsSwap = false;      // on dessine PAR-DESSUS l'image du RenderPass
    this.depthRT = new THREE.WebGLRenderTarget(1, 1, {
      type: THREE.HalfFloatType,
      format: THREE.RedFormat,
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      depthBuffer: false,
    });
    this.copy = new FullScreenQuad(new THREE.ShaderMaterial({
      uniforms: { tDepth: { value: null }, cNear: { value: 0.1 }, cFar: { value: 1000 } },
      vertexShader: /* glsl */ `
        varying vec2 vUv;
        void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`,
      fragmentShader: /* glsl */ `
        uniform sampler2D tDepth;
        uniform float cNear, cFar;
        varying vec2 vUv;
        void main() {
          float d = texture2D(tDepth, vUv).x;
          // profondeur [0,1] → distance de vue (perspective)
          gl_FragColor = vec4(cNear * cFar / (cFar - d * (cFar - cNear)), 0.0, 0.0, 1.0);
        }`,
      depthTest: false,
      depthWrite: false,
    }));
  }

  setSize(w, h) {
    this.depthRT.setSize(w, h);
  }

  render(renderer, writeBuffer, readBuffer) {
    const cam = this.camera;
    // 1. Profondeur du décor → distances de vue
    if (readBuffer.depthTexture && this.hasVolumes()) {
      const u = this.copy.material.uniforms;
      u.tDepth.value = readBuffer.depthTexture;
      u.cNear.value = cam.near;
      u.cFar.value = cam.far;
      renderer.setRenderTarget(this.depthRT);
      this.copy.render(renderer);
      sceneDepthU.uSceneDepth.value = this.depthRT.texture;
      sceneDepthU.uSceneOn.value = 1;
    } else {
      sceneDepthU.uSceneOn.value = 0;
    }
    // 2. Volumes et repères, par-dessus l'image, contre le tampon de
    //    profondeur du décor (toujours attaché à la cible). Ni effacement, ni
    //    nouvelle carte d'ombres : ce n'est que la suite de la même image.
    const autoClear = renderer.autoClear;
    const shadowAuto = renderer.shadowMap.autoUpdate;
    const mask = cam.layers.mask;
    const bg = this.scene.background;
    renderer.autoClear = false;
    renderer.shadowMap.autoUpdate = false;
    cam.layers.set(VOL_LAYER);
    this.scene.background = null;
    renderer.setRenderTarget(readBuffer);
    renderer.render(this.scene, cam);
    this.scene.background = bg;
    cam.layers.mask = mask;
    renderer.shadowMap.autoUpdate = shadowAuto;
    renderer.autoClear = autoClear;
  }

  dispose() {
    this.depthRT.dispose();
    this.copy.dispose();
  }
}
