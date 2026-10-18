import * as THREE from 'three';

// DIRECTION ARTISTIQUE « folio 2025 » (Bruno Simon, code MIT) — réinterprétée
// pour three.js WebGL. Ce module DOIT être importé avant tout autre : il réécrit
// des chunks de shader de three.js, et chaque matériau compilé avant lui
// garderait l'ancien éclairage.
//
// 1. ÉCLAIRAGE. On abandonne le PBR pour un modèle peint à deux termes :
//      éclairé = couleur × lumière du soleil
//      ombre   = couleur × couleur d'ombre (violet en journée)
//    et on passe de l'un à l'autre selon max(ombre propre, ombre portée).
//    L'ombre propre est un smoothstep LARGE sur N·L : le terminateur est doux,
//    les volumes se lisent sans jamais virer au noir. Aucune lumière ambiante :
//    c'est la couleur d'ombre qui fait tout le caractère de l'image.
//    Les deux couleurs passent par les lumières EXISTANTES — la couleur et
//    l'intensité du soleil, et le ciel de l'HemisphereLight comme couleur
//    d'ombre (son sol comme rebond) — si bien que le système d'ambiances les
//    pilote sans un uniform de plus. Les lumières ponctuelles (gyros, phares,
//    lueur du feu) s'ajoutent par-dessus, en PBR, comme avant.
//
// 2. BROUILLARD. Plus de couleur unique : un DÉGRADÉ EN ESPACE ÉCRAN (coin
//    haut-gauche → coin bas-droit) entre fog.color et FOG_B. Le ciel utilise le
//    même dégradé, donc le décor se fond dans le fond sans horizon visible.

// Uniforms partagés PAR RÉFÉRENCE : UniformsUtils.clone recopie les Color et
// Vector, mais laisse passer un Float32Array tel quel. Chaque matériau
// standard pointe donc sur ces deux tableaux, qu'on modifie en place.
export const FOG_B = new Float32Array([0.6, 0.55, 1.0]);
export const FOG_RES = new Float32Array([0, 0]);

export function setFogB(color) {
  FOG_B[0] = color.r; FOG_B[1] = color.g; FOG_B[2] = color.b;
}
export function setFogRes(w, h) {
  FOG_RES[0] = w; FOG_RES[1] = h;
}

const C = THREE.ShaderChunk;

// --- Éclairage ---------------------------------------------------------------
// Ombre SUPPLÉMENTAIRE fixée par un matériau (0..1), cumulée aux deux autres :
// les brins d'herbe y mettent leur pied, qui plonge dans la couleur d'ombre
// comme dans le folio - c'est ce qui donne sa texture à une prairie vue d'en
// haut. Variable globale du fragment shader, écrite avant l'éclairage.
C.lights_pars_begin = 'float pyrExtraShade = 0.0;\n' + C.lights_pars_begin;

// Le soleil ne passe plus par RE_Direct : on cumule sa couleur (ombre portée
// déjà appliquée par three) pour en déduire le facteur d'ombre.
{
  const DIR = '#if ( NUM_DIR_LIGHTS > 0 ) && defined( RE_Direct )';
  const RE = 'RE_Direct( directLight, geometryPosition, geometryNormal, geometryViewDir, geometryClearcoatNormal, material, reflectedLight );';
  const src = C.lights_fragment_begin;
  const at = src.indexOf(DIR);
  const reAt = src.indexOf(RE, at);
  if (at < 0 || reAt < 0) throw new Error('stylize : chunk lights_fragment_begin inattendu');
  C.lights_fragment_begin =
    src.slice(0, at) + 'vec3 pyrSun = vec3( 0.0 );\n' + src.slice(at, reAt) +
    `#if ( NUM_HEMI_LIGHTS > 0 )
		pyrSun += directLight.color;
		#else
		${RE}
		#endif` + src.slice(reAt + RE.length);
}

C.lights_fragment_end += /* glsl */ `
#if ( NUM_HEMI_LIGHTS > 0 ) && ( NUM_DIR_LIGHTS > 0 )
{
	vec3 pyrBase = diffuseColor.rgb;
	vec3 pyrLight = directionalLights[ 0 ].color;
	// Ombre portée : part du soleil arrivée jusqu'ici (1 = plein soleil)
	float pyrLit = clamp( dot( pyrSun, vec3( 1.0 ) ) / max( dot( pyrLight, vec3( 1.0 ) ), 1e-4 ), 0.0, 1.0 );
	// Ombre propre : terminateur très large (bords -0,25 → 1 sur N·L)
	float pyrCore = smoothstep( 1.0, -0.25, dot( geometryNormal, directionalLights[ 0 ].direction ) );
	float pyrShade = clamp( max( max( pyrCore, 1.0 - pyrLit ), pyrExtraShade ), 0.0, 1.0 );
	// Rebond du sol sur les faces tournées vers le bas
	vec3 pyrNw = inverseTransformDirection( geometryNormal, viewMatrix );
	vec3 pyrLitCol = mix( pyrBase, pyrBase * 0.4 + hemisphereLights[ 0 ].groundColor * 0.6,
		smoothstep( 0.0, 1.0, - pyrNw.y ) * 0.5 ) * pyrLight;
	vec3 pyrShadowCol = pyrBase * hemisphereLights[ 0 ].skyColor;
	reflectedLight.directDiffuse += mix( pyrLitCol, pyrShadowCol, pyrShade );
	reflectedLight.indirectDiffuse = vec3( 0.0 );
	reflectedLight.indirectSpecular = vec3( 0.0 );
}
#endif
`;

// --- Brouillard en dégradé ---------------------------------------------------
C.fog_pars_fragment = C.fog_pars_fragment.replace('uniform vec3 fogColor;', /* glsl */ `uniform vec3 fogColor;
	uniform vec3 fogColorB;
	uniform vec2 fogRes;
	// Couleur du fond à ce pixel. Un ShaderMaterial qui n'a pas reçu nos
	// uniforms a fogRes = 0 : il garde alors la couleur unique.
	vec3 pyrFogColor() {
		if ( fogRes.x < 0.5 ) return fogColor;
		vec2 uvTL = vec2( gl_FragCoord.x / fogRes.x, 1.0 - gl_FragCoord.y / fogRes.y );
		return mix( fogColor, fogColorB, smoothstep( 0.0, 1.0, length( uvTL ) ) );
	}`);
C.fog_fragment = C.fog_fragment.replace(
  'gl_FragColor.rgb = mix( gl_FragColor.rgb, fogColor, fogFactor );',
  'gl_FragColor.rgb = mix( gl_FragColor.rgb, pyrFogColor(), fogFactor );');

const fogExtra = () => ({ fogColorB: { value: FOG_B }, fogRes: { value: FOG_RES } });
Object.assign(THREE.UniformsLib.fog, fogExtra());
for (const lib of Object.values(THREE.ShaderLib)) {
  if (lib.uniforms && lib.uniforms.fogColor) Object.assign(lib.uniforms, fogExtra());
}

// Pour un ShaderMaterial maison (ciel) : même dégradé, mêmes uniforms
export const FOG_GRADIENT_GLSL = /* glsl */ `
	uniform vec3 fogColor;
	uniform vec3 fogColorB;
	uniform vec2 fogRes;
	vec3 pyrFogColor() {
		vec2 uvTL = vec2( gl_FragCoord.x / max( fogRes.x, 1.0 ), 1.0 - gl_FragCoord.y / max( fogRes.y, 1.0 ) );
		return mix( fogColor, fogColorB, smoothstep( 0.0, 1.0, length( uvTL ) ) );
	}`;
