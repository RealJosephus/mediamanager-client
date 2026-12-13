// The three covers share a 1000-unit grid. Open up the gaps and reduce
// the radii at small sizes so the tips stay separate at 16–48 px.
const profiles = {
  display: { gap: 54 },
  small: { gap: 69, left: 253, front: 689, top: 250, base: 916, tip: 12, end: 769,
    lip: 675, shoulder: 202, topRadius: 77, rightRadius: 65, arch: 57, middle: 76, back: 24, notch: 13 },
  micro: { gap: 88, left: 262, front: 708, top: 260, base: 917, tip: 11, end: 746,
    lip: 692, shoulder: 198, topRadius: 73, rightRadius: 59, foot: 51, arch: 55, middle: 72, back: 21, notch: 12 },
};

const radians = degrees => Math.PI * degrees / 180;
const dot = (a, b) => a[0] * b[0] + a[1] * b[1];
const add = (a, b, scale = 1) => [a[0] + scale * b[0], a[1] + scale * b[1]];
const normal = ([x, y]) => [-y, x];
const rotate = ([x, y], angle) => [x * Math.cos(angle) - y * Math.sin(angle), y * Math.cos(angle) + x * Math.sin(angle)];
const pair = ([x, y]) => Number(x.toFixed(3)) + ' ' + Number(y.toFixed(3));
const cubic = (a, b, c) => 'C' + [a, b, c].map(pair).join(' ');

function direction(a, b) {
  const [x, y] = add(b, a, -1);
  const length = Math.hypot(x, y);
  return [x / length, y / length];
}

// Ease each straight edge into a circular arc with a cubic on either side.
// Vertices are [x, y, radius, optional easing distance in tangent units].
export function outline(vertices) {
  const count = vertices.length;
  const corners = vertices.map((vertex, i) => {
    const incoming = direction(vertices[(i + count - 1) % count], vertex);
    const outgoing = direction(vertex, vertices[(i + 1) % count]);
    const [, , radius, ease = 0.69] = vertex;
    const sign = Math.sign(dot(normal(incoming), outgoing));
    const angle = Math.acos(Math.min(1, dot(incoming, outgoing)));
    const blend = Math.min(angle * 0.37, radians(28));
    const step = radius * Math.tan(angle / 2);
    const reach = radius * Math.tan(blend / 2);
    const inner = 1.5 * reach * reach / radius / Math.sin(blend);
    const enter = add(vertex, incoming, -step);
    const exit = add(vertex, outgoing, step);
    const start = add(enter, incoming, -ease * reach);
    const end = add(exit, outgoing, ease * reach);
    const p = add(enter, incoming, reach);
    const q = add(exit, outgoing, -reach);
    let tangent = rotate(incoming, blend * sign);
    let point = add(p, tangent, reach);
    const last = add(q, rotate(outgoing, -blend * sign), -reach);
    let path = cubic(add(p, incoming, -inner), p, point);
    const sweep = angle - 2 * blend;
    const segments = Math.ceil(sweep / radians(58));
    const delta = sweep / segments;
    const center = add(enter, normal(incoming), sign * radius);
    const handle = radius * (4 / 3) * Math.tan(delta / 4);
    for (let j = 0; j < segments; j++) {
      const next = rotate(tangent, delta * sign);
      const target = j === segments - 1 ? last : add(center, normal(next), -sign * radius);
      path += cubic(add(point, tangent, handle), add(target, next, -handle), target);
      tangent = next;
      point = target;
    }
    path += cubic(q, add(q, outgoing, inner), end);
    return { start, path };
  });
  return corners.map(({ start, path }, i) => (i === 0 ? 'M' : 'L') + pair(start) + path).join('') + 'Z';
}

function covers({ gap, left = 255, front = 675, top = 248, base = 920, tip = 13, end = 789,
  lip = 664, shoulder = 205, topRadius = 82, rightRadius = 68, foot = 54, arch = 63,
  notch = 16, middle = 82, back = 29 }) {
  const angle = radians(22);
  const slope = Math.tan(angle);
  const backEdge = left - gap;
  const rise = front - gap / Math.cos(angle);
  const corner = 1000 + rightRadius * (Math.tan((Math.PI / 2 + angle) / 2) - 1);
  const x = -80 * (Math.cos(Math.PI / 4 - 1.5 * angle) / Math.cos(Math.PI / 4 - 0.5 * angle) - 1);
  const bottom = end + tip * (1 / Math.sin(0.5 * angle) - 1);
  const y = bottom - (backEdge - x) / slope;
  return [
    [[x, y, 80], [backEdge, y - (backEdge - x) * Math.tan(2 * angle), back, 0.58], [backEdge, bottom, tip, 0.48]],
    [[left, shoulder, middle], [lip, shoulder - (lip - left) * slope, arch], [lip, top - gap, notch, 0.52],
      [rise - slope * (top - gap), top - gap, topRadius + gap, 0.40], [left, (rise - left) / slope, tip, 0.48]],
    [[front - slope * top, top, topRadius], [corner, top, rightRadius],
      [corner - (base - top) * slope, base, topRadius], [front - slope * base, base, foot]],
  ].map(outline);
}

export const contours = Object.fromEntries(Object.entries(profiles).map(([name, profile]) => [name, covers(profile)]));
