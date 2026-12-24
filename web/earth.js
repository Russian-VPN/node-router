import {
  AdditiveBlending, BackSide, BufferGeometry, Color, Float32BufferAttribute,
  Mesh, Points, PointsMaterial, RepeatWrapping, ShaderMaterial, SphereGeometry,
  TextureLoader, Vector3,
} from 'three';

// Approximate subsolar point, in the same frame as the static SphereGeometry.
// https://gml.noaa.gov/grad/solcalc/solareqns.PDF
function updateSun(direction, ms) {
  const year = new Date(ms).getUTCFullYear();
  const start = Date.UTC(year, 0, 1);
  const duration = Date.UTC(year + 1, 0, 1) - start;
  const phase = 2 * Math.PI * (ms - start - 43200000) / duration;
  const { cos, sin } = Math;
  const correction = 229.18 * (0.000075 + 0.001868 * cos(phase) - 0.032077 * sin(phase)
    - 0.014615 * cos(2 * phase) - 0.040849 * sin(2 * phase));
  const lat = 0.006918 - 0.399912 * cos(phase) + 0.070257 * sin(phase)
    - 0.006758 * cos(2 * phase) + 0.000907 * sin(2 * phase)
    - 0.002697 * cos(3 * phase) + 0.001480 * sin(3 * phase);
  const lon = Math.PI * (720 - ms % 86400000 / 60000 - correction) / 720;
  direction.set(cos(lat) * cos(lon), sin(lat), -cos(lat) * sin(lon));
}

const vertexShader = /* glsl */ `
  varying vec2 coords;
  varying vec3 world;
  void main() {
    coords = uv;
    world = (modelMatrix * vec4(position, 1.0)).xyz;
    gl_Position = projectionMatrix * viewMatrix * vec4(world, 1.0);
  }
`;

const surfaceShader = /* glsl */ `
  varying vec2 coords;
  varying vec3 world;
  uniform sampler2D terrain, lights, clouds;
  uniform vec3 sun;
  uniform bool daylight;

  void main() {
    vec3 normalDir = normalize(world);
    vec3 toEye = normalize(cameraPosition - world);
    float facing = clamp(dot(normalDir, toEye), 0., 1.);
    float solar = dot(normalDir, sun);
    float day = daylight ? smoothstep(-0.12, 0.22, solar) : 0.;
    vec3 base = texture2D(terrain, coords).rgb;
    float cloud = texture2D(clouds, coords).r;

    // Remap the contrast of the Blue Marble composite to a cool night palette.
    float land = smoothstep(0.025, 0.085, base.r);
    float relief = dot(base, vec3(0.34, 0.54, 0.12));
    vec3 ocean = vec3(0.014, 0.061, 0.12) + vec3(0.04, 0.09, 0.14) * base.b;
    vec3 rock = vec3(0.047, 0.106, 0.173) + vec3(0.17, 0.2, 0.227) * relief;
    vec3 color = mix(ocean, rock, land);
    color += vec3(0.035, 0.215, 0.33) * min(fwidth(land), 1.);
    color += vec3(0.09, 0.125, 0.164) * cloud;

    vec3 daylightColor = base * vec3(0.82, 0.93, 1.) + vec3(0.04, 0.12, 0.18);
    daylightColor = mix(daylightColor, vec3(0.91, 0.96, 1.), cloud * 0.72);
    float glint = pow(max(0., dot(reflect(-sun, normalDir), toEye)), 75.);
    daylightColor += (1. - land) * glint * 0.24;
    color = mix(color, daylightColor * (0.56 + 0.44 * max(0., solar)), day);

    // Bright city cores and their wider, soft glow from the same light map.
    float core = texture2D(lights, coords).r;
    float glow = texture2D(lights, coords, 2.6).r;
    vec3 cities = vec3(1.0, 0.73, 0.34) * max(0., core - 0.025) * 1.48;
    cities += vec3(1., 0.56, 0.22) * glow * 0.62;
    color += cities * (1. - day) * (1. - 0.38 * cloud);

    vec2 tile = coords * vec2(24., 12.);
    vec2 dist = abs(fract(tile + 0.5) - 0.5) / max(fwidth(tile), vec2(0.00001));
    float line = 1. - smoothstep(0., 0.95, min(dist.x, dist.y));
    color += vec3(0.015, 0.054, 0.074) * line * smoothstep(0.03, 0.3, facing);
    color += vec3(0.04, 0.36, 0.53) * pow(1. - facing, 3.);
    color += vec3(0.33, 0.80, 1.0) * pow(1. - facing, 11.);
    gl_FragColor = sRGBTransferEOTF(vec4(color, 1.));
    #include <colorspace_fragment>
  }
`;

const haloShader = /* glsl */ `
  varying vec3 world;
  void main() {
    // Distance from the eye ray to the surface, independent of camera zoom.
    float h = max(0., length(cross(cameraPosition, normalize(world - cameraPosition))) - 1.);
    float glow = (0.85 * exp(-h * 192.) + 0.28 * exp(-h * 31.)) * (1. - smoothstep(0.06, 0.12, h));
    gl_FragColor = vec4(0.07, 0.61, 1., glow);
    #include <colorspace_fragment>
  }
`;

function starField() {
  const geometry = new BufferGeometry();
  const coords = [], colors = [];
  for (let i = 0; i < 10500; i++) {
    const y = Math.random() * 2 - 1;
    const angle = Math.random() * Math.PI * 2;
    const radius = Math.sqrt(1 - y * y);
    coords.push(65 * radius * Math.cos(angle), 65 * y, 65 * radius * Math.sin(angle));
    const power = 0.004 + 0.3 * Math.random() ** 5;
    colors.push(power * 0.6, power * 0.8, power);
  }
  geometry.setAttribute('position', new Float32BufferAttribute(coords, 3));
  geometry.setAttribute('color', new Float32BufferAttribute(colors, 3));
  return new Points(geometry, new PointsMaterial({ size: 1, sizeAttenuation: false, vertexColors: true }));
}

export function createEarth(scene, invalidate) {
  scene.background = new Color(0x070e19);
  const loader = new TextureLoader();
  let disposed = false;
  function load(name) {
    const texture = loader.load('/earth/' + name, () => { if (!disposed) invalidate?.(); });
    texture.wrapS = RepeatWrapping;
    return texture;
  }
  const terrain = load('day.webp'), clouds = load('clouds.webp'), lights = load('night.jpg');
  const uniforms = {
    terrain: { value: terrain }, clouds: { value: clouds }, lights: { value: lights },
    sun: { value: new Vector3() }, daylight: { value: false },
  };
  const surface = new Mesh(new SphereGeometry(1, 192, 128),
    new ShaderMaterial({ uniforms, vertexShader, fragmentShader: surfaceShader }));
  const halo = new Mesh(new SphereGeometry(1.12, 96, 64), new ShaderMaterial({
    vertexShader, fragmentShader: haloShader, side: BackSide,
    blending: AdditiveBlending, transparent: true, depthWrite: false,
  }));
  const stars = starField();
  scene.add(surface, halo, stars);
  let lastSunUpdate = -Infinity;
  return {
    update(nowMs, daylightEnabled) {
      uniforms.daylight.value = daylightEnabled;
      if (daylightEnabled && Math.abs(nowMs - lastSunUpdate) >= 10000) {
        updateSun(uniforms.sun.value, nowMs);
        lastSunUpdate = nowMs;
      }
    },
    dispose() {
      disposed = true;
      for (const mesh of [stars, surface, halo]) {
        scene.remove(mesh);
        mesh.geometry.dispose();
        mesh.material.dispose();
      }
      terrain.dispose();
      lights.dispose();
      clouds.dispose();
    },
  };
}
