const test = require('node:test');
const assert = require('node:assert');
const G = require('../lib/gear-geometry.cjs');
const GC = require('../lib/gear-gcode.cjs');

const base = { job: 'A', module: 3.5, pressureDeg: 20, backlash: 0.3, clearance: 0.875, bitDiameter: 3.175, feedRate: 1372,
  plungeFeedRate: 412, spindleRpm: 18000, spindleDelay: 2, depth: 12.5, depthOfCut: 3, tabs: { count: 3, width: 4, height: 1.5 },
  gears: { A: { teeth: 36, bore: 8, holes: 5 }, B: { teeth: 18, bore: 8, holes: 0 } }, origin: 'center' };

// Runs a program: every move with where it starts and ends, its feed, and
// the comment section it's in.
function run(gcode) {
  let x = 0, y = 0, z = 50, f = 0, section = '';
  const moves = [];
  for (const raw of gcode.split('\n')) {
    // A warning isn't a section: the moves after it stay in the one before; '(  ' continues a long comment.
    if (/^\(/.test(raw)) { if (!/^\(WARNING|^\( /.test(raw)) section = raw; continue; }
    const l = raw.replace(/;.*$/, '').trim();
    const v = (a) => { const m = l.match(new RegExp('\\b' + a + '(-?[\\d.]+)')); return m ? +m[1] : null; };
    if (v('F') != null) f = v('F');
    const g = /^G([0123])\b/.exec(l);
    if (!g || /G53/.test(l)) continue;
    const nx = v('X') ?? x, ny = v('Y') ?? y, nz = v('Z') ?? z;
    let len = Math.hypot(nx - x, ny - y);
    if (g[1] === '2' || g[1] === '3') {
      const cx = x + v('I'), cy = y + v('J');
      let sw = Math.atan2(ny - cy, nx - cx) - Math.atan2(y - cy, x - cx);
      if (g[1] === '2') sw = -sw;
      while (sw <= 1e-9) sw += 2 * Math.PI;
      len = Math.hypot(v('I'), v('J')) * sw;
    }
    moves.push({ g: +g[1], x0: x, y0: y, z0: z, x: nx, y: ny, z: nz, f, len, section, line: l, raw });
    x = nx; y = ny; z = nz;
  }
  return moves;
}

test('nothing below Total Depth, no rapids at depth, Z never faster than the Plunge Rate', () => {
  for (const o of [base, { ...base, job: 'both' }, { ...base, job: 'frame' }, { ...base, gears: { A: { teeth: 12, bore: 3.175, holes: 0 }, B: base.gears.B }, module: 4 }, { ...base, gears: { A: { teeth: 36, bore: 12.7, boreShape: 'hex', holes: 5 }, B: base.gears.B } },
    { ...base, direction: 'climb', gears: { A: { teeth: 36, bore: 14, boreShape: 'dflat', flat: 12, holes: 5 }, B: { teeth: 18, bore: 10, boreShape: 'keyway', keyWidth: 3.3, keyDepth: 1.5 } }, job: 'both' },
    // A fast feed (a big bit on a fast machine) with a slow plunge: the 5 degree ramps slow down too.
    { ...base, feedRate: 6000, plungeFeedRate: 300, job: 'both' }]) {
    const r = GC.generate(o);
    assert.deepEqual(r.problems, []);
    for (const m of run(r.gcode)) {
      assert.ok(m.z >= -o.depth - 1e-6, m.line);
      if (m.g === 0) assert.ok(m.z >= 0 || (m.x === m.x0 && m.y === m.y0), 'rapid at depth: ' + m.line);
      if (m.g > 0 && m.z < m.z0 - 1e-6 && m.z < 0) {
        // Less the 0.001 mm Z is written to: a ramp's 0.05 mm pieces round by up to 10 %.
        const zSpeed = m.f * Math.max(0, m.z0 - m.z - 0.001) / Math.hypot(m.len, m.z0 - m.z);
        assert.ok(zSpeed <= o.plungeFeedRate * 1.02, `Z at ${zSpeed.toFixed(0)} on ${m.line}`);
      }
    }
  }
});

test('the teeth are cut a bit radius out from the gear, never into it', () => {
  for (const o of [base, { ...base, gears: { A: { teeth: 12, bore: 8, holes: 0 }, B: base.gears.B }, module: 4 }]) {
    const r = GC.generate(o), g = G.gear({ module: o.module, teeth: o.gears.A.teeth, pressureDeg: o.pressureDeg, backlash: o.backlash, clearance: o.clearance, bitRadius: 1.5875 });
    const out = G.simplifyClosed(g.outline, 0.001), oc = out.concat([out[0]]);
    const teeth = run(r.gcode).filter((m) => /teeth/.test(m.section) && m.g === 1 && m.z < 0);
    assert.ok(teeth.length > 1000);
    for (let i = 0; i < teeth.length; i += 7) {
      let d = Infinity;
      for (let j = 0; j + 1 < oc.length; j++) d = Math.min(d, G.distToSegment(teeth[i], oc[j], oc[j + 1]));
      assert.ok(d > 1.5875 - 0.0002 && d < 1.5875 + 0.01, `cut ${d.toFixed(4)} from the gear at ${teeth[i].line}`);
    }
  }
});

test('tabs are on tooth tips, only on the passes below their top', () => {
  const r = GC.generate(base), moves = run(r.gcode), tabTop = base.depth - base.tabs.height;
  const lifts = moves.filter((m) => /Tab/.test(m.line) || (m.z === -tabTop && m.z0 < -tabTop && m.x === m.x0));
  const tabLines = r.gcode.split('\n').filter((l) => /; Tab/.test(l));
  assert.equal(tabLines.length, 3 * 2);
  // Each lift is at a tooth tip: as far out as the path goes, on a tooth's center line.
  for (const m of moves.filter((m) => /teeth/.test(m.section) && m.g === 1 && Math.abs(m.z + tabTop) < 1e-6 && m.z0 < m.z - 1e-6)) {
    const a = Math.atan2(m.y, m.x), pitch = 2 * Math.PI / 36, off = Math.abs(((a / pitch) % 1 + 1.5) % 1 - 0.5) * pitch * Math.hypot(m.x, m.y);
    assert.ok(off < (base.tabs.width + base.bitDiameter) / 2 + 0.5, `tab lift ${off.toFixed(2)} mm off a tip`);
  }
  assert.equal(lifts.length >= 6, true);
});

test('holes: a bore, lightening holes that fit, frame holes at the center distance', () => {
  const r = GC.generate(base);
  assert.equal(r.gcode.split('\n').filter((l) => /lightening hole/.test(l)).length, 5);
  assert.match(GC.generate({ ...base, gears: { ...base.gears, A: { teeth: 36, bore: 8, holes: 40 } } }).problems.join(), /lightening holes don.t fit/);
  assert.match(GC.generate({ ...base, gears: { ...base.gears, A: { teeth: 36, bore: 2, holes: 0 } } }).problems.join(), /Bore is smaller than the bit/);
  const fr = GC.generate({ ...base, job: 'frame' }), holes = fr.gcode.split('\n').filter((l) => /^G0 X/.test(l));
  assert.deepEqual(fr.holes.map((h) => h.x), [0, 94.5]);
  // A bit-sized hole is pecked straight down.
  const peck = GC.generate({ ...base, gears: { ...base.gears, A: { teeth: 36, bore: 3.175, holes: 0 } } }).gcode;
  assert.match(peck, /bore: 3.17 mm[^]*?G1 Z-3.000 F412/);
});

test('mm programs; an inch machine gets G20 back at the end; the origin can be the front-left corner', () => {
  assert.match(GC.generate(base).gcode, /^G21/m);
  assert.doesNotMatch(GC.generate(base).gcode, /^G20/m);
  assert.match(GC.generate({ ...base, imperial: true }).gcode, /G20 ; Back to inches\nM30/);
  const fl = GC.generate({ ...base, origin: 'front-left' });
  const xs = run(fl.gcode).filter((m) => m.z < 0).map((m) => m.x);
  assert.ok(Math.min(...xs) > 0 && Math.min(...xs) < 3.2, String(Math.min(...xs)));
});

test('bad settings are refused with what to change', () => {
  assert.match(GC.generate({ ...base, module: 2 }).problems.join(), /bit is too big/);
  assert.match(GC.generate({ ...base, tabs: { count: 3, width: 4, height: 20 } }).problems.join(), /Tab Height/);
  assert.match(GC.generate({ ...base, gears: { ...base.gears, A: { teeth: 3.5, bore: 8 } } }).problems.join(), /whole number/);
});

test('a hex bore: cleared to the flats, a dog-bone reaching each corner, the frame hole across the corners', () => {
  const F = 12.7, r = base.bitDiameter / 2, o = { ...base, gears: { A: { teeth: 36, bore: F, boreShape: 'hex', holes: 5 }, B: base.gears.B } };
  const res = GC.generate(o);
  assert.deepEqual(res.problems, []);
  const moves = run(res.gcode).filter((m) => /hex bore/.test(m.section) && m.g === 1 && m.z < 0);
  const normals = [0, 1, 2, 3, 4, 5].map((k) => [Math.cos((k + 0.5) * Math.PI / 3), Math.sin((k + 0.5) * Math.PI / 3)]);
  const reach = (p) => Math.max(...normals.map((n) => p.x * n[0] + p.y * n[1]));
  const tips = moves.filter((m) => /Corner relief/.test(m.raw));
  assert.equal(tips.length, 6 * GC.depthLevels(o.depth, o.depthOfCut).length);
  for (const t of tips) assert.ok(Math.abs(Math.hypot(t.x, t.y) - (F / 2 / Math.cos(Math.PI / 6) - r)) < 1e-3, 'corner relief misses the corner: ' + t.line);
  for (const m of moves) if (!/Corner relief/.test(m.raw)) assert.ok(reach(m) <= F / 2 - r + 1e-3, 'past a flat: ' + m.line);
  // Every point of the hex is within the bit's radius of a cut at full depth.
  const floor = moves.filter((m) => Math.abs(m.z + o.depth) < 1e-6 && Math.abs(m.z0 + o.depth) < 1e-6);
  for (let x = -F; x <= F; x += 0.25) for (let y = -F; y <= F; y += 0.25) {
    if (reach({ x, y }) > F / 2 - 0.01) continue;
    const d = Math.min(...floor.map((m) => G.distToSegment({ x, y }, { x: m.x0, y: m.y0 }, m)));
    assert.ok(d <= r + 1e-6, `(${x}, ${y}) left uncut`);
  }
  // The lightening holes clear the hex's corners.
  const lh = GC.gearHoles(o.gears.A, G.gear({ ...o, teeth: 36, bitRadius: r }), o, 'Gear A').holes.filter((h) => /lightening/.test(h.label));
  for (const h of lh) assert.ok(Math.hypot(h.dx, h.dy) - h.diameter / 2 > F / 2 / Math.cos(Math.PI / 6) + r);
  const frame = GC.generate({ ...o, job: 'frame', depth: 19, depthOfCut: 3 });
  assert.match(frame.gcode, /Axle hole A: 14\.66 mm/);
  assert.deepEqual(GC.generate({ ...o, gears: { A: { teeth: 36, bore: 3.2, boreShape: 'hex', holes: 0 }, B: base.gears.B } }).problems, ['Gear A’s Hex Bore must be wider across the flats than the bit']);
});

test('review fixes: no gouge with Gear B, front-left, or wide tabs; tabs on tips; climb and conventional', () => {
  const outlineOf = (o, k) => {
    const g = G.gear({ module: o.module, teeth: o.gears[k].teeth, pressureDeg: o.pressureDeg, backlash: o.backlash, clearance: o.clearance, bitRadius: o.bitDiameter / 2 });
    const out = G.simplifyClosed(g.outline, 0.001);
    return { g, oc: out.concat([out[0]]) };
  };
  for (const o of [{ ...base, job: 'both' }, { ...base, origin: 'front-left' }, { ...base, tabs: { count: 6, width: 40, height: 1.5 } }, { ...base, tabs: { count: 12, width: 20, height: 1.5 } }]) {
    const r = GC.generate(o);
    assert.deepEqual(r.problems, []);
    for (const part of r.parts) {
      const { g, oc } = outlineOf(o, part.key);
      const moves = run(r.gcode).filter((m) => new RegExp('Gear ' + part.key + ' teeth').test(m.section) && m.g === 1 && m.z < 0);
      for (let i = 0; i < moves.length; i += 5) {
        const tc = Math.cos(-part.turn), ts = Math.sin(-part.turn), lx = moves[i].x - part.x, ly = moves[i].y - part.y;
        const q = { x: lx * tc - ly * ts, y: lx * ts + ly * tc };
        let d = Infinity;
        for (let j = 0; j + 1 < oc.length; j++) d = Math.min(d, G.distToSegment(q, oc[j], oc[j + 1]));
        assert.ok(d > o.bitDiameter / 2 - 0.0002, `${JSON.stringify({ job: o.job, origin: o.origin, tabs: o.tabs })} Gear ${part.key} gouged ${(o.bitDiameter / 2 - d).toFixed(3)} at ${moves[i].line}`);
      }
      // Each tab lift is near a tooth tip of its own gear.
      const tabTop = o.depth - o.tabs.height, pitch = 2 * Math.PI / g.basics.z;
      for (const m of moves.filter((m) => Math.abs(m.z + tabTop) < 1e-6 && m.z0 < m.z - 1e-6)) {
        const x = m.x - part.x, y = m.y - part.y, a = Math.atan2(y, x) - part.turn, off = Math.abs(((a / pitch) % 1 + 1.5) % 1 - 0.5) * pitch * Math.hypot(x, y);
        assert.ok(off < (o.tabs.width + o.bitDiameter) / 2 + 0.5, `Gear ${part.key} tab ${off.toFixed(2)} mm off a tip`);
      }
    }
  }
  // Conventional runs counter-clockwise round the outside and clockwise (G2) in holes; climb the other way.
  const area = (o) => {
    const mv = run(GC.generate(o).gcode).filter((m) => /Gear A teeth/.test(m.section) && m.g === 1 && Math.abs(m.z + o.depth) < 1e-6);
    return mv.reduce((s, m) => s + m.x0 * m.y - m.x * m.y0, 0);
  };
  assert.ok(area(base) > 0 && area({ ...base, direction: 'climb' }) < 0);
  assert.match(GC.generate(base).gcode, /\nG2 X/);
  assert.doesNotMatch(GC.generate(base).gcode, /\nG3 X/);
  assert.doesNotMatch(GC.generate({ ...base, direction: 'climb' }).gcode, /\nG2 X/);
  // A bore too big for the gear, and tabs covering too much, are refused.
  assert.match(GC.generate({ ...base, module: 4, gears: { A: { teeth: 12, bore: 60, holes: 0 }, B: base.gears.B } }).problems.join(), /Bore is too big/);
  assert.match(GC.generate({ ...base, tabs: { count: 12, width: 50, height: 1.5 } }).problems.join(), /tabs would cover/);
  // A 6 mm D shaft in a coarse 6-tooth pinion (module 8.47) fits: a module of material under its teeth.
  const pinion = { ...base, job: 'both', module: 8.466666666666665, pressureDeg: 25, clearance: null, centerDistance: null,
    gears: { A: { teeth: 12, bore: 0, holes: 0 }, B: { teeth: 6, bore: 6, boreShape: 'dflat', flat: 5.461, holes: 0 } } };
  assert.deepEqual(GC.generate(pinion).problems, []);
  assert.match(GC.generate({ ...pinion, gears: { ...pinion.gears, B: { teeth: 6, bore: 20, holes: 0 } } }).problems.join(), /needs 8\.47 mm of material/);
  // A Tip Clearance under what the bit's rounding needs is refused; blank picks it.
  assert.match(G.gear({ module: 4, teeth: 30, pressureDeg: 20, backlash: 0.3, clearance: 0.1, bitRadius: 1.5875 }).problem, /Tip Clearance must be at least/);
  const auto = G.gear({ module: 3.4, teeth: 30, pressureDeg: 20, backlash: 0.3, bitRadius: 1.5875 });
  assert.ok(auto.basics.c >= auto.basics.cMin && !auto.problem);
  // The smallest module for a typed clearance cuts, and a bit smaller doesn't.
  const mm = G.minModule({ pressureDeg: 20, bitRadius: 1.5875, backlash: 0.3, clearance: 1.2 });
  assert.equal(G.gear({ module: mm * 1.001, teeth: 30, pressureDeg: 20, backlash: 0.3, clearance: 1.2, bitRadius: 1.5875 }).problem, null);
  assert.ok(G.gear({ module: mm * 0.99, teeth: 30, pressureDeg: 20, backlash: 0.3, clearance: 1.2, bitRadius: 1.5875 }).problem);
});

test('a D bore and a keyed bore: cleared to their edges, never past, notches reaching the sharp corners', () => {
  const r = base.bitDiameter / 2, R = 7, depthMoves = (res, re) => run(res.gcode).filter((m) => re.test(m.section) && m.g === 1 && m.z < 0);
  for (const direction of ['conventional', 'climb']) {
    // D: 14 mm round, 12 across the flat (the flat across +X at x = 5).
    const F = 12, fx = F - R, d = { ...base, direction, gears: { A: { teeth: 36, bore: 14, boreShape: 'dflat', flat: F, holes: 0 }, B: base.gears.B } };
    let res = GC.generate(d);
    assert.deepEqual(res.problems, []);
    let mv = depthMoves(res, /d bore/);
    const inD = (q, grow) => q.x <= fx - r + grow && Math.hypot(q.x, q.y) <= R - r + grow;
    for (const m of mv) if (!/Corner relief/.test(m.raw)) assert.ok(inD(m, 1e-3), `${direction} D: past the edge at ${m.line}`);
    const tips = mv.filter((m) => /Corner relief/.test(m.raw));
    assert.equal(tips.length, 2 * GC.depthLevels(d.depth, d.depthOfCut).length);
    const corner = { x: fx, y: Math.sqrt(R * R - fx * fx) };
    for (const t of tips) assert.ok(Math.abs(Math.hypot(t.x - corner.x, Math.abs(t.y) - corner.y) - r) < 2e-3, `${direction} D notch misses its corner: ${t.line}`);
    let floor = mv.filter((m) => Math.abs(m.z + d.depth) < 1e-6 && Math.abs(m.z0 + d.depth) < 1e-6);
    for (let x = -R; x <= R; x += 0.25) for (let y = -R; y <= R; y += 0.25) {
      if (!(x <= fx - 0.02 && Math.hypot(x, y) <= R - 0.02)) continue;
      const near = Math.min(...floor.map((m) => G.distToSegment({ x, y }, { x: m.x0, y: m.y0 }, m)));
      assert.ok(near <= r + 1e-6, `${direction} D: (${x}, ${y}) left uncut`);
    }
    // Keyed: 14 mm round, a 4 mm keyway 2 mm past the bore, up +Y.
    const w = 4, k = 2, kd = { ...base, direction, gears: { A: { teeth: 36, bore: 14, boreShape: 'keyway', keyWidth: w, keyDepth: k, holes: 0 }, B: base.gears.B } };
    res = GC.generate(kd);
    assert.deepEqual(res.problems, []);
    mv = depthMoves(res, /keyed bore/);
    const inK = (q, grow) => Math.hypot(q.x, q.y) <= R - r + grow || (Math.abs(q.x) <= w / 2 - r + grow && q.y >= -grow && q.y <= R + k - r + grow);
    for (const m of mv) if (!/Corner relief/.test(m.raw)) assert.ok(inK(m, 1e-3), `${direction} keyway: past the edge at ${m.line}`);
    const kt = mv.filter((m) => /Corner relief/.test(m.raw));
    assert.ok(kt.length >= 2);
    for (const t of kt) assert.ok(Math.abs(Math.hypot(Math.abs(t.x) - w / 2, t.y - (R + k)) - r) < 2e-3, `${direction} keyway notch misses its corner: ${t.line}`);
    floor = mv.filter((m) => Math.abs(m.z + kd.depth) < 1e-6 && Math.abs(m.z0 + kd.depth) < 1e-6);
    // The arcs of the round part are G2/G3: check the keyway's own area here.
    for (let x = -w / 2 + 0.02; x <= w / 2 - 0.02; x += 0.2) for (let y = R - 0.5; y <= R + k - 0.02; y += 0.2) {
      const near = Math.min(...floor.map((m) => G.distToSegment({ x, y }, { x: m.x0, y: m.y0 }, m)));
      assert.ok(near <= r + 1e-6, `${direction} keyway: (${x.toFixed(2)}, ${y.toFixed(2)}) left uncut`);
    }
  }
  // Problems name the field.
  const bad = (g) => GC.generate({ ...base, gears: { A: { teeth: 36, bore: 14, holes: 0, ...g }, B: base.gears.B } }).problems.join(' | ');
  assert.match(bad({ boreShape: 'dflat', flat: 14 }), /Across the Flat must be less than the bore/);
  assert.match(bad({ boreShape: 'dflat', flat: 3 }), /Across the Flat must be more than the bit/);
  assert.match(bad({ boreShape: 'keyway', keyWidth: 3.2, keyDepth: 2 }), /Key Width must be a little more than the bit/);
  assert.match(bad({ boreShape: 'keyway', keyWidth: 4, keyDepth: 0 }), /Key Depth must be more than 0/);
});

test('a typed center distance: frame holes at it, the range that works, refused outside it', () => {
  const nat = G.pair(base, 36, 18).centerDistance;
  const res = GC.generate({ ...base, job: 'frame', depth: 19, depthOfCut: 3, centerDistance: nat + 0.5 });
  assert.deepEqual(res.problems, []);
  assert.ok(res.holes.some((h) => Math.abs(h.x - (nat + 0.5)) < 1e-9));
  const pr = G.pair({ ...base, centerDistance: nat + 0.5 }, 36, 18);
  assert.ok(pr.backlash > 0.3 + 2 * 0.5 * Math.tan(20 * Math.PI / 180) && pr.contactRatio < G.pair(base, 36, 18).contactRatio);
  const frame = { ...base, job: 'frame', depth: 19, depthOfCut: 3 };
  assert.match(GC.generate({ ...frame, centerDistance: nat - 1 }).problems.join(), /too close/);
  assert.match(GC.generate({ ...frame, centerDistance: nat + 10 }).problems.join(), /too far/);
  // A single gear, or both side by side, don't mesh: a typed distance doesn't stop them.
  assert.deepEqual(GC.generate({ ...base, centerDistance: nat + 10 }).problems, []);
});

test('spoke windows: cleared to their rounded edges, the spokes and hub left whole', () => {
  const r = base.bitDiameter / 2;
  for (const direction of ['conventional', 'climb']) for (const n of [3, 5]) {
    const o = { ...base, direction, gears: { A: { teeth: 36, bore: 8, holes: n, holeStyle: 'spokes' }, B: base.gears.B } };
    const res = GC.generate(o);
    assert.deepEqual(res.problems, []);
    const hs = GC.gearHoles(o.gears.A, G.gear({ ...o, teeth: 36, bitRadius: r }), o, 'Gear A').holes.filter((h) => h.shape === 'window');
    assert.equal(hs.length, n);
    const win = hs[0], outline = GC.windowLap(win.win, 0), oc = outline.concat([outline[0]]);
    const inside = (q) => { let c = false; for (let i = 0, j = outline.length - 1; i < outline.length; j = i++) { const a = outline[i], b = outline[j]; if ((a.y > q.y) !== (b.y > q.y) && q.x < (b.x - a.x) * (q.y - a.y) / (b.y - a.y) + a.x) c = !c; } return c; };
    const edge = (q) => Math.min(...oc.slice(1).map((b, i) => G.distToSegment(q, oc[i], b)));
    const mv = run(res.gcode).filter((m) => /window 1:/.test(m.section) && m.g >= 1 && m.z < 0);
    // Never past the edge: every bit center inside the window, a bit radius or more from its edge.
    for (const m of mv) assert.ok(inside(m) && edge(m) >= r - 2e-3, `${direction} ${n}: past the window's edge at ${m.line} (${edge(m).toFixed(3)})`);
    // Cleared: every point of the window within a bit radius of a cut at full depth.
    const floor = mv.filter((m) => m.g === 1 && Math.abs(m.z + o.depth) < 1e-6 && Math.abs(m.z0 + o.depth) < 1e-6);
    const xs = outline.map((q) => q.x), ys = outline.map((q) => q.y);
    for (let x = Math.min(...xs); x <= Math.max(...xs); x += 0.5) for (let y = Math.min(...ys); y <= Math.max(...ys); y += 0.5) {
      const q = { x, y };
      if (!inside(q) || edge(q) < 0.02) continue;
      const near = Math.min(...floor.map((m) => G.distToSegment(q, { x: m.x0, y: m.y0 }, m)));
      assert.ok(near <= r + 1e-6, `${direction} ${n}: (${x.toFixed(2)}, ${y.toFixed(2)}) left uncut`);
    }
  }
  assert.match(GC.generate({ ...base, gears: { A: { teeth: 36, bore: 8, holes: 12, holeStyle: 'spokes', spokeWidth: 26 }, B: base.gears.B } }).problems.join(), /spoke windows are too narrow/);
});

test('a rack: cut a bit radius out from it, tabs on its bottom edge, screw holes in its bar, safe', () => {
  const r = base.bitDiameter / 2;
  for (const job of ['B', 'both']) for (const direction of ['conventional', 'climb']) {
    const o = { ...base, job, direction, gears: { A: { teeth: 18, bore: 8, holes: 0 }, B: { kind: 'rack', teeth: 12, rackHeight: 12, bore: 4, holes: 3 } } };
    const res = GC.generate(o);
    assert.deepEqual(res.problems, []);
    const part = res.parts.find((q) => q.key === 'B'), R = G.makeRack({ module: o.module, pressureDeg: o.pressureDeg, backlash: o.backlash, clearance: o.clearance, bitRadius: r, teeth: 12, height: 12 });
    const out = G.simplifyClosed(R.outline, 0.001), oc = out.concat([out[0]]);
    const moves = run(res.gcode);
    const teeth = moves.filter((m) => /Rack teeth/.test(m.section) && m.g === 1 && m.z < 0);
    assert.ok(teeth.length > 100);
    for (let i = 0; i < teeth.length; i += 3) {
      const q = { x: teeth[i].x - part.x, y: teeth[i].y - part.y };
      let d = Infinity;
      for (let j = 0; j + 1 < oc.length; j++) d = Math.min(d, G.distToSegment(q, oc[j], oc[j + 1]));
      assert.ok(d > r - 0.0002 && d < r + 0.01, `${job} ${direction}: cut ${d.toFixed(4)} from the rack at ${teeth[i].line}`);
    }
    // Tabs: lifts on the bottom edge only.
    const tabTop = o.depth - o.tabs.height, lifts = teeth.filter((m) => Math.abs(m.z + tabTop) < 1e-6 && m.z0 < m.z - 1e-6);
    assert.ok(lifts.length >= 3);
    for (const m of lifts) assert.ok(Math.abs(m.y - part.y - (R.basics.bottom - r)) < 0.01, `${job}: a tab off the bottom edge at ${m.line}`);
    // Screw holes in the bar, under the roots.
    const holes = res.gcode.split('\n').filter((l) => /^\(Rack screw hole/.test(l));
    assert.equal(holes.length, 3);
    // Nothing below Total Depth, no rapids at depth, Z no faster than the Plunge Rate.
    for (const m of moves) {
      assert.ok(m.z >= -o.depth - 1e-6, m.line);
      if (m.g === 0) assert.ok(m.z >= 0 || (m.x === m.x0 && m.y === m.y0), 'rapid at depth: ' + m.line);
      if (m.g > 0 && m.z < m.z0 - 1e-6 && m.z < 0) assert.ok(m.f * (m.z0 - m.z) / Math.hypot(m.len, m.z0 - m.z) <= o.plungeFeedRate * 1.02, m.line);
    }
  }
  const bad = (B) => GC.generate({ ...base, job: 'B', gears: { A: base.gears.A, B: { kind: 'rack', teeth: 12, rackHeight: 12, bore: 4, holes: 3, ...B } } }).problems.join(' | ');
  assert.match(bad({ bore: 11 }), /screw holes don’t fit in its bar/);
  assert.match(bad({ rackHeight: 0 }), /Rack Height must be more than 0/);
  assert.match(GC.generate({ ...base, job: 'frame', gears: { A: base.gears.A, B: { kind: 'rack', teeth: 12, rackHeight: 12 } } }).problems.join(), /Frame Holes is for two gears/);
});

test('rack pin slots: 10-40 % and 60-90 % along the bar, cleared inside their edge, safe; refused when they don’t fit', () => {
  const r = base.bitDiameter / 2, L = 12 * Math.PI * base.module;
  for (const width of [8, base.bitDiameter]) for (const job of ['B', 'both']) for (const direction of ['conventional', 'climb']) {
    const o = { ...base, job, direction, gears: { A: { teeth: 18, bore: 8, holes: 0 }, B: { kind: 'rack', teeth: 12, rackHeight: 12, bore: 4, holes: 1, slots: { width, length: null } } } };
    const res = GC.generate(o);
    assert.deepEqual(res.problems, []);
    const part = res.parts.find((q) => q.key === 'B'), at = (h) => ({ ...h, x: part.x + h.dx, y: part.y + h.dy });
    const all = GC.rackHoles(o.gears.B, res.info.B, o).holes.map(at), screw = all.find((h) => /Rack screw hole/.test(h.label)), slots = all.filter((h) => h.shape === 'slot');
    assert.equal(slots.length, 2);
    // Blank length: 30 % of the rack each, centered a quarter of the rack either side of its middle (the one screw hole).
    slots.forEach((h, i) => {
      assert.ok(Math.abs(h.length - 0.3 * L) < 1e-9 && h.diameter === width);
      assert.ok(Math.abs(h.x - (screw.x + (i ? 1 : -1) * L / 4)) < 1e-9 && Math.abs(h.y - screw.y) < 1e-9, h.label + ' at ' + h.x);
    });
    const moves = run(res.gcode);
    for (const [i, h] of slots.entries()) {
      const c = h.length / 2 - h.diameter / 2, R = h.diameter / 2 - r, a = { x: h.x - c, y: h.y }, b = { x: h.x + c, y: h.y };
      const cut = moves.filter((m) => new RegExp('^\\(Rack slot ' + (i + 1) + ':').test(m.section) && m.g > 0 && m.z < 0);
      assert.ok(cut.length > 10, h.label);
      let far = 0, deepest = 0;
      for (const m of cut) {
        const d = G.distToSegment({ x: m.x, y: m.y }, a, b);
        assert.ok(d <= R + 1e-3, `${width} ${job} ${direction}: ${(d - R).toFixed(4)} past the slot's edge at ${m.line}`);
        if (Math.abs(m.z + o.depth) < 1e-6) far = Math.max(far, d);
        deepest = Math.min(deepest, m.z);
      }
      assert.ok(far >= R - 1e-3, `${width}: reaches the edge (${far.toFixed(3)} of ${R.toFixed(3)})`);
      assert.ok(Math.abs(deepest + o.depth) < 1e-6, 'through');
      // End to end at full depth.
      const ends = cut.filter((m) => Math.abs(m.z + o.depth) < 1e-6).map((m) => m.x - h.x);
      assert.ok(Math.min(...ends) <= -c - R + 1e-3 && Math.max(...ends) >= c + R - 1e-3);
    }
    for (const m of moves) {
      assert.ok(m.z >= -o.depth - 1e-6, m.line);
      if (m.g === 0) assert.ok(m.z >= 0 || (m.x === m.x0 && m.y === m.y0), 'rapid at depth: ' + m.line);
      if (m.g > 0 && m.z < m.z0 - 1e-6 && m.z < 0) assert.ok(m.f * Math.max(0, m.z0 - m.z - 0.001) / Math.hypot(m.len, m.z0 - m.z) <= o.plungeFeedRate * 1.02, m.line);
    }
  }
  // A typed length: both slots that long.
  const ot = { ...base, job: 'B', gears: { A: base.gears.A, B: { kind: 'rack', teeth: 12, rackHeight: 12, bore: 4, holes: 0, slots: { width: 6, length: 25 } } } }, typed = GC.generate(ot);
  assert.deepEqual(typed.problems, []);
  assert.deepEqual(GC.rackHoles(ot.gears.B, typed.info.B, ot).holes.map((h) => h.length), [25, 25]);
  assert.equal(typed.gcode.split('\n').filter((l) => /^\(Rack slot \d: 6\.00 x 25\.00 mm/.test(l)).length, 2);
  const bad = (sl, B) => GC.generate({ ...base, job: 'B', gears: { A: base.gears.A, B: { kind: 'rack', teeth: 12, rackHeight: 12, bore: 4, holes: 0, slots: sl, ...B } } }).problems.join(' | ');
  assert.match(bad({ width: 2, length: null }), /Slot Width must be at least the bit/);
  assert.match(bad({ width: 10, length: null }), /slots don’t fit in its bar/);
  assert.match(bad({ width: 8, length: 7 }), /Slot Length must be more than its Slot Width/);
  assert.match(bad({ width: 8, length: 70 }), /Slot Length is more than half the rack/);
  assert.match(bad({ width: 8, length: null }, { holes: 2 }), /screw holes land on its slots: no Rack Screw Holes, or 1 \(in the middle\)/);
  // Long slots leave no room for one in the middle: shorter slots instead.
  assert.match(bad({ width: 8, length: 60 }, { holes: 1 }), /screw holes land on its slots: no Rack Screw Holes, or shorter slots/);
  // A blank length on a rack too short for slots: said of the rack, not the empty field.
  // (Module 1 with a 0.8 mm bit: 3 teeth make a 9.4 mm rack; a third of it is under twice the 1 mm wall.)
  const tiny = (len, teeth) => GC.generate({ ...base, module: 1, backlash: 0.1, clearance: null, bitDiameter: 0.8, depth: 6, depthOfCut: 2, tabs: { count: 3, width: 2, height: 1 }, job: 'B',
    gears: { A: { teeth: 36, bore: 3, holes: 0 }, B: { kind: 'rack', teeth, rackHeight: 6, bore: 2, holes: 0, slots: { width: 1, length: len } } } }).problems.join(' | ');
  assert.equal(tiny(null, 3), 'The rack is too short for pin slots: more Rack Teeth, or no Pin Slots');
  assert.match(tiny(4, 3), /Slot Length is more than half the rack/);
  assert.equal(tiny(null, 4), '');
  assert.equal(bad(null), '');
});

test('a ring gear: its teeth cut from inside a bit radius from them, its outside, tabs, screw holes, safe', () => {
  const r = base.bitDiameter / 2;
  for (const job of ['B', 'both']) for (const direction of ['conventional', 'climb']) {
    const o = { ...base, job, direction, gears: { A: { teeth: 18, bore: 8, holes: 0 }, B: { kind: 'ring', teeth: 36, rim: 12, bore: 4, holes: 4 } } };
    const res = GC.generate(o);
    assert.deepEqual(res.problems, []);
    const R = G.makeRing({ module: o.module, pressureDeg: o.pressureDeg, backlash: o.backlash, clearance: o.clearance, bitRadius: r, teeth: 36, rim: 12 });
    const part = res.parts.find((q) => q.key === 'B'), op = R.opening, oc = op.concat([op[0]]);
    const moves = run(res.gcode);
    const inner = moves.filter((m) => /Ring teeth/.test(m.section) && m.g === 1 && m.z < 0);
    assert.ok(inner.length > 100);
    // Every bit center inside the opening and a bit radius or more from it (the teeth aren't cut into).
    for (let i = 0; i < inner.length; i += 3) {
      const q = { x: inner[i].x - part.x, y: inner[i].y - part.y };
      let d = Infinity;
      for (let j = 0; j + 1 < oc.length; j++) d = Math.min(d, G.distToSegment(q, oc[j], oc[j + 1]));
      assert.ok(d > r - 0.002, `${job} ${direction}: the bit ${(r - d).toFixed(4)} into a ring tooth at ${inner[i].line}`);
      assert.ok(Math.hypot(q.x, q.y) < R.basics.rRoot, `${job}: outside the opening at ${inner[i].line}`);
    }
    // Conventional: CW inside (negative area), climb CCW.
    const ring = inner.filter((m) => Math.abs(m.z + o.depth) < 1e-6 && Math.abs(m.z0 + o.depth) < 1e-6);
    const area = ring.reduce((s, m) => s + m.x0 * m.y - m.x * m.y0, 0);
    assert.ok(direction === 'conventional' ? area < 0 : area > 0, `${job} ${direction}: inside cut the wrong way round`);
    // The outside: a bit radius out from the rim.
    const outer = moves.filter((m) => /Ring outside/.test(m.section) && m.g === 1 && m.z < 0);
    for (const m of outer) assert.ok(Math.abs(Math.hypot(m.x - part.x, m.y - part.y) - (R.basics.rOut + r)) < 0.01, `${job}: outside cut off the rim at ${m.line}`);
    // Tabs: on the ring's tooth tips inside, and round the outside.
    const tabTop = o.depth - o.tabs.height;
    const innerLifts = inner.filter((m) => Math.abs(m.z + tabTop) < 1e-6 && m.z0 < m.z - 1e-6);
    assert.ok(innerLifts.length >= 3);
    for (const m of innerLifts) assert.ok(Math.abs(Math.hypot(m.x - part.x, m.y - part.y) - (R.basics.ri - r)) < 1.5 * o.module, `${job}: an inside tab off the tooth tips at ${m.line}`);
    assert.ok(outer.filter((m) => Math.abs(m.z + tabTop) < 1e-6 && m.z0 < m.z - 1e-6).length >= 3);
    assert.equal(res.gcode.split('\n').filter((l) => /^\(Ring screw hole/.test(l)).length, 4);
    for (const m of moves) {
      assert.ok(m.z >= -o.depth - 1e-6, m.line);
      if (m.g === 0) assert.ok(m.z >= 0 || (m.x === m.x0 && m.y === m.y0), 'rapid at depth: ' + m.line);
      if (m.g > 0 && m.z < m.z0 - 1e-6 && m.z < 0) assert.ok(m.f * (m.z0 - m.z) / Math.hypot(m.len, m.z0 - m.z) <= o.plungeFeedRate * 1.02, m.line);
    }
  }
  const bad = (B) => GC.generate({ ...base, job: 'both', gears: { A: { teeth: 18, bore: 8, holes: 0 }, B: { kind: 'ring', teeth: 36, rim: 12, bore: 4, holes: 4, ...B } } }).problems.join(' | ');
  assert.match(bad({ bore: 11 }), /screw holes don’t fit in its rim/);
  assert.match(bad({ teeth: 24 }), /at least 12 more teeth/);
  assert.match(GC.generate({ ...base, job: 'frame', gears: { A: base.gears.A, B: { kind: 'ring', teeth: 36, rim: 12 } } }).problems.join(), /Frame Holes is for two gears/);
});


test('both gears nested: B turned to face A, one kerf between them, neither cut gouging the other gear', () => {
  for (const [teethA, teethB] of [[36, 18], [30, 15], [40, 19]]) {
    const o = { ...base, job: 'both', gears: { A: { ...base.gears.A, teeth: teethA }, B: { ...base.gears.B, teeth: teethB } } };
    const r = GC.generate(o);
    assert.deepEqual(r.problems, []);
    const A = r.parts.find((p) => p.key === 'A'), B = r.parts.find((p) => p.key === 'B');
    assert.ok(Math.abs(B.turn - (teethB % 2 === 0 ? Math.PI / teethB : 0)) < 1e-12);
    const gA = G.gear({ module: o.module, teeth: teethA, pressureDeg: o.pressureDeg, backlash: o.backlash, clearance: o.clearance, bitRadius: o.bitDiameter / 2 });
    const gB = G.gear({ module: o.module, teeth: teethB, pressureDeg: o.pressureDeg, backlash: o.backlash, clearance: o.clearance, bitRadius: o.bitDiameter / 2 });
    // Closer than the old layout (both tip radii, two bit widths and 6 mm).
    assert.ok(B.x - A.x < gA.basics.ra + gB.basics.ra + 2 * o.bitDiameter + 6 - 5, `${teethA}:${teethB} at ${(B.x - A.x).toFixed(2)}`);
    // Each gear's cuts stay a bit radius (and the 0.5 mm margin, less sampling) off the other gear's outline.
    const outline = (g, part) => { const c = Math.cos(part.turn), s = Math.sin(part.turn); return g.outline.map((q) => ({ x: part.x + q.x * c - q.y * s, y: part.y + q.x * s + q.y * c })); };
    const oA = outline(gA, A), oB = outline(gB, B);
    const moves = run(r.gcode).filter((m) => m.g === 1 && m.z < 0);
    for (const [label, other] of [['Gear A teeth', oB], ['Gear B teeth', oA]]) {
      let worst = Infinity;
      for (const m of moves.filter((m) => m.section.includes(label))) for (const q of other) worst = Math.min(worst, Math.hypot(m.x - q.x, m.y - q.y));
      assert.ok(worst >= o.bitDiameter / 2 + 0.2, `${teethA}:${teethB} ${label} comes ${worst.toFixed(3)} mm from the other gear`);
    }
  }
});

test('Gap Between: the whole gap, at least the bit and a tenth; blank is that least', () => {
  const both = { ...base, job: 'both', tabs: null, gears: { A: { teeth: 24, bore: 8, holes: 0 }, B: { teeth: 12, bore: 8, holes: 0 } } };
  assert.equal(GC.gapMinimum(3.175), 3.175 * 1.1);
  assert.equal(GC.gapMinimum(1), 1.2);
  assert.match(GC.generate({ ...both, gap: 3 }).problems.join(), /Gap Between must be at least 3\.50 mm/);
  assert.deepEqual(GC.generate({ ...both, gap: 3.49 }).problems, []);
  assert.deepEqual(GC.generate({ ...both, gap: 0.1374 * 25.4 }).problems, []);
  const xB = (gap) => GC.generate({ ...both, gap }).parts.find((q) => q.key === 'B').x;
  assert.ok(Math.abs(xB(null) - xB(3.175 * 1.1)) < 1e-9);
  assert.ok(xB(10) > xB(null) + 6);
});

test('Cut Out: windows and lightening holes cut round their edge a bit radius in, two tabs, the bore still cleared', () => {
  const r = base.bitDiameter / 2;
  for (const direction of ['conventional', 'climb']) for (const style of ['spokes', 'round']) {
    const o = { ...base, direction, holeCut: 'out', gears: { A: { teeth: 48, bore: 8, holes: 5, holeStyle: style }, B: base.gears.B } };
    const res = GC.generate(o);
    assert.deepEqual(res.problems, []);
    const g = G.gear({ ...o, teeth: 48, bitRadius: r });
    const h = GC.gearHoles(o.gears.A, g, o, 'Gear A').holes.find((q) => q.slug);
    const outline = h.shape === 'window' ? GC.windowLap(h.win, 0) : Array.from({ length: 360 }, (_, i) => ({ x: h.dx + h.diameter / 2 * Math.cos(i * Math.PI / 180), y: h.dy + h.diameter / 2 * Math.sin(i * Math.PI / 180) }));
    const oc = outline.concat([outline[0]]);
    const edge = (q) => Math.min(...oc.slice(1).map((b, i) => G.distToSegment(q, oc[i], b)));
    const inside = (q) => { let c = false; for (let i = 0, j = outline.length - 1; i < outline.length; j = i++) { const a = outline[i], b = outline[j]; if ((a.y > q.y) !== (b.y > q.y) && q.x < (b.x - a.x) * (q.y - a.y) / (b.y - a.y) + a.x) c = !c; } return c; };
    const label = h.shape === 'window' ? /window 1:/ : /lightening hole 1:/;
    const lines = res.gcode.split('\n'), i0 = lines.findIndex((l) => label.test(l));
    assert.match(lines[i0 + 1], /Cut out round its edge, 2 tabs/);
    // That hole's own lines: from its comment to the next one after the Cut Out note, from where it starts.
    const end = lines.findIndex((l, i) => i > i0 + 1 && /^\(/.test(l));
    const pre = lines.slice(0, i0).filter((l) => /^G[0-3]\b/.test(l) && !/G53/.test(l)).pop() || '';
    const mv = run([pre].concat(lines.slice(i0 + 2, end)).join('\n')).slice(1).filter((m) => m.g >= 1 && m.z < 0);
    assert.ok(mv.length > 50, `${direction} ${style}: ${mv.length} moves`);
    // Exactly a bit radius in from the edge: never into the spokes or rim, nothing inside cleared.
    for (const m of mv) assert.ok(inside(m) && Math.abs(edge(m) - r) < 0.02, `${direction} ${style}: ${m.line} is ${edge(m).toFixed(3)} from the edge`);
    // Two tabs: on the last passes the cut rises to the tab top twice a lap.
    const levels = GC.depthLevels(o.depth, o.depthOfCut, o.depth - o.tabs.height).filter((d) => d > o.depth - o.tabs.height + 1e-9).length;
    assert.equal(mv.filter((m) => /; Tab/.test(m.raw)).length, 2 * levels, `${direction} ${style}: two tabs on each pass below their top`);
    assert.ok(Math.min(...mv.map((m) => m.z)) >= -o.depth - 1e-6);
    // The bore is still cleared from the middle.
    assert.ok(lines.some((l) => /Gear A bore/.test(l)));
  }
  // Without Holding Tabs nothing would hold the piece: cleared as before.
  const noTabs = GC.generate({ ...base, tabs: null, holeCut: 'out', gears: { A: { teeth: 48, bore: 8, holes: 5, holeStyle: 'spokes' }, B: base.gears.B } });
  assert.ok(!/Cut out round its edge/.test(noTabs.gcode));
  // And 'clear' (or none given) is the old way, unchanged.
  const a = GC.generate({ ...base, holeCut: 'clear' }), b = GC.generate(base);
  assert.equal(a.gcode, b.gcode);
});

test('pinion and ring nested: the pinion cut first inside the ring on its center, neither cut reaching the other part', () => {
  const o = { ...base, job: 'both', module: 3.5, gears: { A: { teeth: 14, bore: 8, holes: 0 }, B: { teeth: 40, kind: 'ring', rim: 12, bore: 0, holes: 0 } } };
  const r = GC.generate(o);
  assert.deepStrictEqual(r.problems, []);
  assert.deepStrictEqual(r.parts.map((q) => [q.key, Math.round(q.x * 1000) / 1000, Math.round(q.y * 1000) / 1000]).slice(0, 1), [['A', 0, 0]]);
  assert.ok(r.parts.every((q) => Math.abs(q.x) < 1e-9 && Math.abs(q.y) < 1e-9), 'same center');
  const lines = r.gcode.split('\n'), iA = lines.findIndex((l) => /Gear A teeth/.test(l)), iR = lines.findIndex((l) => /Ring teeth/.test(l));
  assert.ok(iA > 0 && iR > iA, 'the pinion first');
  const R = r.info.B.basics, P = r.info.A.basics, rb = base.bitDiameter / 2;
  const mv = run(r.gcode).filter((m) => m.g >= 1 && m.z < 0 && !/bore/.test(m.section));
  for (const m of mv.filter((q) => /Gear A teeth/.test(q.section))) assert.ok(Math.hypot(m.x, m.y) <= P.ra + rb + 0.01, 'the pinion’s cut stays round the pinion');
  for (const m of mv.filter((q) => /Ring teeth/.test(q.section))) assert.ok(Math.hypot(m.x, m.y) >= R.ri - rb - 0.01, 'the ring’s cut stays at its teeth');
  assert.ok(R.ri - P.ra >= GC.gapMinimum(base.bitDiameter) - 1e-9);
  // A Gap Between wider than the opening leaves: beside it, as before.
  const wide = GC.generate({ ...o, gap: R.ri });
  assert.deepStrictEqual(wide.problems, []);
  assert.ok(wide.parts.some((q) => Math.abs(q.x) > 1), 'beside the ring');
});

test("the controller's spindle delay ($394) replaces the G4 wait", () => {
  assert.match(GC.generate(base).gcode, /^G4 P2$/m);
  const gcode = GC.generate({ ...base, firmwareSpindleDelay: 3 }).gcode;
  assert.doesNotMatch(gcode, /^G4 /m);
  assert.match(gcode, /^M3 S18000\n; The controller waits 3 s \(\$394\)$/m);
});

test('Safe Z: $SAFEZ where ncSender knows it, else the G53 move as before', () => {
  const tc = { ...base, toolNumber: 2 };
  const old = GC.generate({ ...tc, safeZHeightMm: -5 }).gcode;
  assert.strictEqual(GC.generate({ ...tc, safeZHeightMm: -5, safeZCommand: false }).gcode, old);
  assert.match(old, /^G53 G0 Z-5\.000 ; Safe Z$/m);
  assert.match(GC.generate(tc).gcode, /^G53 G0 Z0 ; Safe Z$/m);
  const gcode = GC.generate({ ...tc, safeZHeightMm: -5, safeZCommand: true }).gcode;
  assert.doesNotMatch(gcode, /G53/);
  assert.strictEqual(gcode.match(/^\$SAFEZ ; Safe Z$/gm).length, 2);
  assert.match(gcode, /^M6 T2 ; Tool change\nG21 G90\n\$SAFEZ$/m);
  assert.strictEqual(gcode, old.replace(/G53 G0 Z-5\.000/g, '$SAFEZ'));
});

test('safeZVersionOk: ncSender 2.0.228 on, Pro 2.0.326 on, dev builds; else no', () => {
  const ok = GC.safeZVersionOk;
  assert.strictEqual(ok('community', '2.0.227'), false);
  assert.strictEqual(ok('community', '2.0.228'), true);
  assert.strictEqual(ok('community', '2.1.0'), true);
  assert.strictEqual(ok(undefined, '2.0.230'), true);
  assert.strictEqual(ok('pro', '2.0.325'), false);
  assert.strictEqual(ok('pro', '2.0.326'), true);
  assert.strictEqual(ok('pro', 'v2.0.329'), true);
  assert.strictEqual(ok('pro', '2.0.326-beta.1'), false);
  assert.strictEqual(ok('pro', '2.0.327-beta.1'), true);
  assert.strictEqual(ok('community', '2.0.100-dev'), true);
  assert.strictEqual(ok('community', 'dev'), true);
  assert.strictEqual(ok('community', 'garbage'), false);
  assert.strictEqual(ok('community', ''), false);
  assert.strictEqual(ok('community', null), false);
});

test('every line fits Grbl: 79 characters or fewer, printable ASCII, no ! ? ~', () => {
  const long = 'Gear 3, the driven gear of stage 2 (the minute hand’s wheel) – 40 teeth! ~ Why? ×2';
  const many = [36, 12, 40, 10, 48, 8].map((z, i) => ({ label: (i % 2 ? 'Pinion ' : long + ' ') + (i + 1), body: { teeth: z, bore: 6, boreShape: i % 2 ? 'dflat' : 'keyway', flat: 5, keyWidth: 4, keyDepth: 1, holes: i % 2 ? 0 : 4 } }));
  const progs = [base, { ...base, job: 'B', toolNumber: 12, mist: true, flood: true, firmwareSpindleDelay: 4, safeZCommand: true }, { ...base, job: 'both', imperial: true, origin: 'front-left' }, { ...base, job: 'frame' }, { ...base, bitCut: 'compression', machineAccelMm: 700, gears: { A: { teeth: 36, bore: 3.875, holes: 0 }, B: base.gears.B } }, { ...base, job: 'both', module: 25.4 / 3, clearance: null, gears: { A: { teeth: 12, bore: 0, holes: 0 }, B: { teeth: 6, bore: 6, boreShape: 'dflat', flat: 5.461, holes: 0 } } },
    { ...base, job: 'both', gears: { A: { teeth: 36, bore: 14, boreShape: 'hex', holes: 6, holeStyle: 'spokes' }, B: { teeth: 18, bore: 10, boreShape: 'keyway', keyWidth: 3.3, keyDepth: 1.5, holes: 0 } } },
    { ...base, job: 'both', gears: { A: { teeth: 18, bore: 8, holes: 0 }, B: { kind: 'rack', teeth: 12, rackHeight: 12, bore: 4, holes: 3 } } },
    { ...base, job: 'both', gears: { A: { teeth: 14, bore: 8, holes: 0 }, B: { teeth: 40, kind: 'ring', rim: 12, bore: 4, holes: 4 } } },
    { ...base, job: 'frame', axles: [0, 1, 2, 3, 4, 5, 6, 7].map((i) => ({ x: 123.456 * i, y: -98.765 * (i % 2), diameter: 8 })) },
    { ...base, job: 'all', depth: 3, many: many.map((g, i) => ({ ...g, x: 200 * i, y: 0 })), manyTitle: long }];
  for (const o of progs) {
    const r = GC.generate(o);
    assert.deepStrictEqual(r.problems, [], JSON.stringify(o.job));
    const lines = r.gcode.split('\n');
    if (o === progs[progs.length - 1]) assert.ok(lines.some((l) => /^\( /.test(l)), 'the long comments wrapped');
    else if (!o.many) assert.ok(!lines.slice(lines.indexOf('G21 ; mm')).some((l) => /^\( /.test(l)), 'usual section headers fit one line: ' + lines.filter((l) => /^\( /.test(l)));
    for (const l of lines) {
      assert.ok(l.length <= 79, `${l.length} chars: ${l}`);
      assert.match(l, /^[ -~]*$/, 'printable ASCII: ' + l);
      assert.doesNotMatch(l, /[!?~]/, 'a realtime character: ' + l);
      if (/^\(/.test(l)) assert.match(l, /^\([^()]*\)$/, 'one comment a line: ' + l);
    }
  }
  // The base settings' teeth header fits on one line.
  assert.match(GC.generate(base).gcode, /^\(Gear A teeth: 36, 133\.000 mm across the tips, 3 tabs 1\.5 mm high on tips\)\n/m);
});

// A bore just over the bit (QuickCut PR #59): the helix that crawled at 5°.
test('a narrow hole comes down at the Plunge Rate at the speed its circle allows; wider ones keep 5°; compression and down-cut bits keep 5° with a warning', () => {
  // 1/8" bit, 3.875 mm bore: the helix is 0.35 mm round, under half the bit's radius.
  const narrow = { ...base, machineAccelMm: 700, gears: { A: { teeth: 36, bore: 3.875, holes: 0 }, B: base.gears.B } };
  const descent = (o, label) => run(GC.generate(o).gcode).filter((m) => new RegExp(label, 'i').test(m.section) && m.g > 0 && m.z < m.z0 - 1e-6 && m.z0 <= 0);
  // Z speed the machine reaches: the feed, capped on a circle by sqrt(a r).
  const zRate = (m, a) => {
    const r = m.g > 1 ? Math.hypot(+/I(-?[\d.]+)/.exec(m.line)[1], +/J(-?[\d.]+)/.exec(m.line)[1]) : 0;
    const v = r > 0 && a ? Math.min(m.f, Math.sqrt(a * r) * 60) : m.f;
    return v * (m.z0 - m.z) / Math.hypot(m.len, m.z0 - m.z);
  };
  // The whole descent's Z rate: its drop over its time.
  const avgRate = (ms, a) => ms.reduce((s, m) => s + m.z0 - m.z, 0) / ms.reduce((s, m) => s + (m.z0 - m.z) / zRate(m, a), 0);
  const plunge = Math.min(narrow.plungeFeedRate, narrow.feedRate);
  let d = descent(narrow, 'Bore');
  assert.ok(d.length > 0 && d.every((m) => m.g > 1), 'a helix');
  for (const m of d) assert.ok(zRate(m, 700) <= narrow.plungeFeedRate * 1.02, m.line);
  assert.ok(avgRate(d, 700) > 0.7 * plunge, `Z at ${avgRate(d, 700).toFixed(0)}`);
  // Without $120/$121, the feed is the speed.
  d = descent({ ...narrow, machineAccelMm: null }, 'Bore');
  assert.ok(avgRate(d) > 0.7 * plunge && d.every((m) => zRate(m) <= plunge * 1.02), `Z at ${avgRate(d).toFixed(0)}`);
  // Steeper than 45°: straight down at min(Plunge, Feed), then the rings cut the lap.
  const steep = { ...narrow, plungeFeedRate: 1500 }, sd = descent(steep, 'Bore');
  assert.ok(sd.length > 0 && sd.every((m) => m.g === 1 && m.len < 1e-9 && m.f === 1372), sd.map((m) => m.line).join('\n'));
  assert.ok(run(GC.generate(steep).gcode).some((m) => /bore/i.test(m.section) && m.g > 1 && m.z0 === m.z && m.z === -steep.depth), 'a lap at the bottom');
  // A D bore and a hex bore that narrow too.
  for (const g of [{ teeth: 36, bore: 3.875, boreShape: 'dflat', flat: 3.6, holes: 0 }, { teeth: 36, bore: 3.875, boreShape: 'hex', holes: 0 }]) {
    const o = { ...narrow, gears: { A: g, B: base.gears.B } };
    assert.deepEqual(GC.generate(o).problems, []);
    const dd = descent(o, 'Bore');
    assert.ok(dd.length > 0);
    assert.ok(avgRate(dd, 700) > 0.7 * plunge, `${g.boreShape}: Z at ${avgRate(dd, 700).toFixed(0)}`);
  }
  // A wider helix (an 8 mm bore: 0.95 mm round) keeps 5°.
  const wide = { ...narrow, gears: { A: { teeth: 36, bore: 8, holes: 0 }, B: base.gears.B } };
  for (const m of descent(wide, 'Bore')) assert.ok(Math.abs((m.z0 - m.z) / m.len - GC.RAMP_SLOPE) < 0.01, m.line);
  // Compression and down-cut bits: 5° and a warning; others no warning.
  for (const bitCut of ['compression', 'down']) {
    const o = { ...narrow, bitCut }, gc = GC.generate(o).gcode, dd = descent(o, 'Bore');
    assert.ok(dd.length > 10, 'a helix');
    for (const m of dd) assert.ok((m.z0 - m.z) / m.len <= GC.RAMP_SLOPE * 1.01, m.line);
    assert.match(gc, new RegExp('WARNING: ' + (bitCut === 'down' ? 'down-cut' : 'compression') + ' bit in a narrow hole'));
  }
  assert.doesNotMatch(GC.generate(narrow).gcode, /WARNING/);
  assert.doesNotMatch(GC.generate({ ...wide, bitCut: 'compression' }).gcode, /WARNING/);
  // The rule itself.
  const o = { bitDiameter: 12.7, feedRate: 2000, plungeFeedRate: 500, machineAccelMm: 700 };
  assert.ok(Math.abs(GC.helixSlope(o, 0.35) - 500 / (Math.sqrt(700 * 0.35) * 60)) < 1e-9);
  assert.equal(GC.helixSlope(o, 3.2), GC.RAMP_SLOPE);
  assert.equal(GC.helixSlope({ ...o, bitCut: 'down' }, 0.35), GC.RAMP_SLOPE);
});

test('fitting the machine or the stock: as laid out, else turned a quarter, else what would fit', () => {
  const both = { ...base, job: 'both' }, plain = GC.generate(both), e = plain.extent, w = e.x1 - e.x0, h = e.y1 - e.y0;
  assert.ok(w > h + 20, 'a pair is wider than tall');
  // Room as laid out: the same program, a comment aside.
  const roomy = GC.generate({ ...both, area: { w: w + 1, h: h + 1, name: 'the stock' } });
  assert.equal(roomy.turned, false);
  assert.equal(roomy.gcode, plain.gcode);
  // Narrow and deep: the whole layout turned a quarter (+X becomes +Y), every move the same one turned.
  const area = { w: h + 1, h: w + 1, name: 'the stock' };
  for (const extra of [{}, { direction: 'climb' }, { origin: 'front-left' }]) {
    const o = { ...both, ...extra }, a = GC.generate(o), t = GC.generate({ ...o, area });
    assert.deepEqual(t.problems, []);
    assert.equal(t.turned, true);
    assert.ok(t.extent.x1 - t.extent.x0 <= area.w + 1e-6 && t.extent.y1 - t.extent.y0 <= area.h + 1e-6);
    assert.ok(/Turned a quarter to fit the (stock|machine travel)/.test(t.gcode));
    const ma = run(a.gcode), mt = run(t.gcode);
    assert.equal(ma.length, mt.length);
    // x, y -> -y, x about X0 Y0, then (front-left) shifted so the cuts' corner is X0 Y0 again.
    const dx = mt[0].x + ma[0].y, dy = mt[0].y - ma[0].x;
    if (o.origin !== 'front-left') assert.ok(Math.abs(dx) < 2e-4 && Math.abs(dy) < 2e-4);
    else assert.ok(Math.abs(t.extent.x0) < 1e-9 && Math.abs(t.extent.y0) < 1e-9, 'front-left stays X0 Y0');
    for (let i = 0; i < ma.length; i++) {
      const p = ma[i], q = mt[i];
      assert.ok(Math.abs(q.x - (-p.y + dx)) < 2e-4 && Math.abs(q.y - (p.x + dy)) < 2e-4, q.line + ' vs ' + p.line);
      assert.ok(Math.abs(q.z - p.z) < 1e-9 && Math.abs(q.len - p.len) < 2e-3, 'same move, same way round: ' + q.line + ' vs ' + p.line);
      assert.ok(q.x >= t.extent.x0 - 1e-3 && q.x <= t.extent.x1 + 1e-3 && q.y >= t.extent.y0 - 1e-3 && q.y <= t.extent.y1 + 1e-3, 'inside the cuts: ' + q.line);
    }
    for (const line of t.gcode.split('\n')) assert.ok(line.length <= 79 && /^[ -}]*$/.test(line) && !/[!?~]/.test(line), line);
    // The parts turned too (for the preview): Gear B above Gear A.
    const A = t.parts.find((q) => q.key === 'A'), B = t.parts.find((q) => q.key === 'B');
    assert.ok(Math.abs(A.x - B.x) < 1e-6 && B.y > A.y);
  }
  // A rack and a ring turned the same way; the safety checks hold.
  for (const o of [{ ...both, gears: { A: { teeth: 12, bore: 8, holes: 0 }, B: { teeth: 14, kind: 'rack', rackHeight: 12 } } }]) {
    const a = GC.generate(o), ea = a.extent, t = GC.generate({ ...o, area: { w: ea.y1 - ea.y0 + 1, h: ea.x1 - ea.x0 + 1, name: 'the stock' } });
    assert.deepEqual(t.problems, []);
    assert.equal(t.turned, true);
    for (const m of run(t.gcode)) {
      assert.ok(m.z >= -o.depth - 1e-6, m.line);
      if (m.g === 0) assert.ok(m.z >= 0 || (m.x === m.x0 && m.y === m.y0), 'rapid at depth: ' + m.line);
    }
  }
  // Too small either way: said, with what would fit.
  const each = GC.generate({ ...both, area: { w: w * 0.7, h: w * 0.7, name: 'the stock' } });
  assert.equal(each.gcode, null);
  assert.ok(/more than the stock .*even turned a quarter: each part fits on its own, so cut them one at a time/.test(each.problems[0]), each.problems[0]);
  const big = GC.generate({ ...both, area: { w: 100, h: 100, name: 'the machine’s travel ($130, $131)' } });
  assert.ok(/more than the machine’s travel .*: Gear A alone is [\d.]+ mm x [\d.]+ mm with the cut round it/.test(big.problems[0]), big.problems[0]);
  // One gear that fits: no problem.
  assert.deepEqual(GC.generate({ ...base, area: { w: 140, h: 140, name: 'the stock' } }).problems, []);
});

test('fitting many gears: packed inside the stock given, refused when they can’t be', () => {
  const many = [36, 12, 30, 10, 24, 8].map((z, i) => ({ label: 'Gear ' + (i + 1), body: { teeth: z, bore: 8, holes: 0 } }));
  const o = { ...base, job: 'all', many, gears: { A: many[0].body, B: many[1].body } };
  assert.deepEqual(GC.generate(o).problems, []);
  // A long strip of stock: they're laid along it.
  for (const area of [{ w: 600, h: 150 }, { w: 150, h: 600 }]) {
    const r = GC.generate({ ...o, area: { ...area, name: 'the stock' } });
    assert.deepEqual(r.problems, [], area.w + ' x ' + area.h);
    assert.ok(r.extent.x1 - r.extent.x0 <= area.w + 1e-6 && r.extent.y1 - r.extent.y0 <= area.h + 1e-6, `${(r.extent.x1 - r.extent.x0).toFixed(0)} x ${(r.extent.y1 - r.extent.y0).toFixed(0)} in ${area.w} x ${area.h}`);
  }
  const tight = GC.generate({ ...o, area: { w: 140, h: 140, name: 'the stock' } });
  assert.equal(tight.gcode, null);
  assert.ok(/each part fits on its own/.test(tight.problems[0]), tight.problems[0]);
});
