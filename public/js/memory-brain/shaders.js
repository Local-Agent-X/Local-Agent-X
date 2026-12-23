// GLSL for the brain. Everything adds light to the dark panel behind the canvas
// (so alpha is always 0), and each layer is kept dim enough that overlaps stay
// colored instead of burning white.

// The glass shell: bright where it turns away from the eye, a faint glow along
// the grooves, and a slow band of light passing from front to back.
export const SHELL_VERTEX = `
  attribute float aFold;
  varying float vFold;
  varying vec3 vNormalView;
  varying vec3 vToEye;
  varying float vAlong;
  void main() {
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    vFold = aFold;
    vNormalView = normalize(normalMatrix * normal);
    vToEye = normalize(-mv.xyz);
    vAlong = position.x;
    gl_Position = projectionMatrix * mv;
  }
`;
export const SHELL_FRAGMENT = `
  uniform vec3 uColor;
  uniform vec3 uColorBack;
  uniform float uTime;
  uniform float uDim;
  varying float vFold;
  varying vec3 vNormalView;
  varying vec3 vToEye;
  varying float vAlong;
  void main() {
    float facing = abs(dot(normalize(vNormalView), normalize(vToEye)));
    float rim = pow(1.0 - facing, 2.6);
    float groove = pow(1.0 - vFold, 1.6);
    float band = exp(-pow((mod(vAlong + uTime * 0.35, 5.0) - 2.5) * 3.0, 2.0));
    vec3 color = mix(uColorBack, uColor, smoothstep(-1.3, 1.3, vAlong));
    float glow = 0.018 + rim * 0.7 + groove * (0.26 + 0.45 * band) + band * 0.03;
    gl_FragColor = vec4(color * glow * uDim, 0.0);
  }
`;

// One dot per memory. They fly in from the shell to their topic when it opens.
export const DOT_VERTEX = `
  attribute vec3 aFrom;
  attribute vec3 aColor;
  attribute float aSeed;
  attribute float aTopic;
  uniform float uForm;
  uniform float uTime;
  uniform float uPixels;
  uniform float uLit[TOPICS];
  varying vec3 vColor;
  void main() {
    float form = smoothstep(aSeed * 0.5, 0.5 + aSeed * 0.5, uForm);
    vec3 p = mix(aFrom, position, form);
    p += 0.006 * sin(uTime * 0.9 + aSeed * 40.0 + position.yzx * 9.0);
    vec4 mv = modelViewMatrix * vec4(p, 1.0);
    float twinkle = 0.75 + 0.25 * sin(uTime * 1.7 + aSeed * 60.0);
    vColor = aColor * twinkle * uLit[int(aTopic + 0.5)];
    gl_PointSize = clamp((0.010 + 0.012 * aSeed * aSeed) * uPixels / -mv.z, 1.0, 9.0);
    gl_Position = projectionMatrix * mv;
  }
`;
export const DOT_FRAGMENT = `
  varying vec3 vColor;
  void main() {
    float d = length(gl_PointCoord - 0.5);
    gl_FragColor = vec4(vColor * smoothstep(0.5, 0.1, d) * 0.5, 0.0);
  }
`;

// The soft light at the middle of each topic.
export const CORE_VERTEX = `
  attribute vec3 aColor;
  attribute float aRadius;
  attribute float aTopic;
  uniform float uTime;
  uniform float uForm;
  uniform float uPixels;
  uniform float uLit[TOPICS];
  varying vec3 vColor;
  void main() {
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    float beat = 1.0 + 0.06 * sin(uTime * 1.3 + aTopic * 2.4);
    vColor = aColor * uLit[int(aTopic + 0.5)] * uForm;
    gl_PointSize = aRadius * 3.0 * beat * uPixels / -mv.z;
    gl_Position = projectionMatrix * mv;
  }
`;
export const CORE_FRAGMENT = `
  varying vec3 vColor;
  void main() {
    float d = length(gl_PointCoord - 0.5) * 2.0;
    float halo = pow(max(0.0, 1.0 - d), 2.2) * 0.24;
    float heart = smoothstep(0.10, 0.0, d) * 0.4;
    gl_FragColor = vec4(vColor * halo + mix(vColor, vec3(1.0), 0.25) * heart, 0.0);
  }
`;

// A link between related topics, with a spark running along it.
export const LINK_VERTEX = `
  varying float vT;
  void main() {
    vT = uv.x;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;
export const LINK_FRAGMENT = `
  uniform vec3 uFromColor;
  uniform vec3 uToColor;
  uniform float uTime;
  uniform float uPhase;
  uniform float uLevel;
  varying float vT;
  void main() {
    float at = fract(uTime * 0.22 + uPhase) * 1.4 - 0.2;
    float behind = at - vT;
    float spark = behind > 0.0 ? exp(-behind * 16.0) : exp(behind * 90.0);
    vec3 color = mix(uFromColor, uToColor, vT);
    gl_FragColor = vec4((color * 0.28 + mix(color, vec3(1.0), 0.45) * spark) * uLevel, 0.0);
  }
`;
