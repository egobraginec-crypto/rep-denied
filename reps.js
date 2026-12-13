/*
 * reps.js - pure rep-counting logic for Rep Denied.
 * No DOM, no camera. Works in the browser (window.Reps) and in node (require('./reps.js')).
 *
 * Input: one joint angle per video frame (degrees), or null when the key landmarks
 * are not visible. Output: a snapshot with an optional event ('rep' or 'denied').
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Reps = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // ---- Tunable constants -------------------------------------------------
  var EXERCISES = {
    pushup: {
      id: 'pushup',
      label: 'Push-ups',
      joint: 'elbow',
      DOWN_ANGLE: 105,  // elbow below this = bottom reached (2D camera reads real ~90 deg as 95-110)
      UP_ANGLE: 150,    // elbow above this = locked out
      turnMargin: 20,   // the pose model jitters more on a horizontal body
      // BlazePose indices: shoulder, elbow, wrist
      sides: { left: [11, 13, 15], right: [12, 14, 16] }
    },
    squat: {
      id: 'squat',
      label: 'Squats',
      joint: 'knee',
      DOWN_ANGLE: 110,  // knee below this = deep enough
      UP_ANGLE: 155,    // knee above this = standing tall
      turnMargin: 12,
      // hip, knee, ankle
      sides: { left: [23, 25, 27], right: [24, 26, 28] }
    }
  };

  var VISIBILITY_MIN = 0.5;      // landmarks below this visibility are ignored
  var FRAME_MARGIN = 0.03;       // landmarks further than this outside the image are ignored
  var SMOOTHING_ALPHA = 0.5;     // EMA weight of the newest (median-of-3) sample
  var ATTEMPT_MARGIN = 20;       // deg below UP_ANGLE that starts a rep attempt
  var TURN_MARGIN = 12;          // deg of reversal that counts as "turned back"
  var MAX_MISSING_FRAMES = 15;   // after this many unusable frames in a row: reset, wait for lockout
  var SIDE_SWITCH_MARGIN = 0.15;
  var RAW_TRUST = 35;            // a raw frame within this many deg of the median may set depth/lockout
                                 // (at 10-15 fps the true bottom is often one frame, which median-of-3 drops) // other side must be this much more visible to switch sides

  var REASONS = {
    too_shallow: 'too shallow',
    no_lockout: 'no lockout',
    body_still: 'body did not move',
    hands_moved: 'hands moved',
    hips_down: 'hips stayed down'
  };

  // ---- Geometry ----------------------------------------------------------
  // Angle at b (degrees) between segments b->a and b->c. aspect = image width / height,
  // because normalized x and y are scaled differently on non-square video.
  function angleAt(a, b, c, aspect) {
    var k = aspect || 1;
    var abx = (a.x - b.x) * k, aby = a.y - b.y;
    var cbx = (c.x - b.x) * k, cby = c.y - b.y;
    var dot = abx * cbx + aby * cby;
    var n = Math.sqrt(abx * abx + aby * aby) * Math.sqrt(cbx * cbx + cby * cby);
    if (!(n > 1e-9)) return null;
    var cos = Math.max(-1, Math.min(1, dot / n));
    return Math.acos(cos) * 180 / Math.PI;
  }

  function landmarkOk(p, visMin) {
    if (!p || typeof p.x !== 'number' || typeof p.y !== 'number') return false;
    if (!isFinite(p.x) || !isFinite(p.y)) return false;
    var vis = (typeof p.visibility === 'number') ? p.visibility : 1;
    if (vis < visMin) return false;
    if (p.x < -FRAME_MARGIN || p.x > 1 + FRAME_MARGIN) return false;
    if (p.y < -FRAME_MARGIN || p.y > 1 + FRAME_MARGIN) return false;
    return true;
  }

  function minVis(pts) {
    var m = 1;
    for (var i = 0; i < pts.length; i++) {
      var v = (typeof pts[i].visibility === 'number') ? pts[i].visibility : 1;
      if (v < m) m = v;
    }
    return m;
  }

  // Returns { angle, side, points: [i,j,k] } or null when the joint is not reliably visible.
  // Side view: uses the clearer side. Front view (both sides clear and agreeing): averages.
  // preferSide ('left'/'right', optional): the side used on the previous frame. It is kept
  // unless the other side is clearly more visible (by SIDE_SWITCH_MARGIN), so a hidden limb
  // whose visibility hovers near the visible one cannot make the angle jump between frames.
  function angleFromLandmarks(exerciseId, landmarks, aspect, visMin, preferSide) {
    var ex = EXERCISES[exerciseId];
    if (!ex || !landmarks || !landmarks.length) return null;
    var vmin = (typeof visMin === 'number') ? visMin : VISIBILITY_MIN;
    var cands = [];
    ['left', 'right'].forEach(function (side) {
      var idx = ex.sides[side];
      var pts = idx.map(function (i) { return landmarks[i]; });
      if (!pts.every(function (p) { return landmarkOk(p, vmin); })) return;
      var ang = angleAt(pts[0], pts[1], pts[2], aspect);
      if (ang === null) return;
      cands.push({ side: side, angle: ang, vis: minVis(pts), points: idx });
    });
    if (!cands.length) return null;
    cands.sort(function (p, q) { return q.vis - p.vis; });
    var best = cands[0];
    if (cands.length === 2 && cands[1].vis >= 0.8 && Math.abs(cands[0].angle - cands[1].angle) < 25) {
      return { angle: (cands[0].angle + cands[1].angle) / 2, side: 'both', points: best.points.concat(cands[1].points) };
    }
    if (cands.length === 2 && cands[1].side === preferSide && best.vis - cands[1].vis < SIDE_SWITCH_MARGIN) {
      best = cands[1];
    }
    return { angle: best.angle, side: best.side, points: best.points };
  }

  // ---- Push-up signal --------------------------------------------------
  // The elbow angle alone is unreliable on a horizontal body (arms overlap, left/right swap,
  // forearms foreshortened). Shoulder height above the wrists is much steadier: shoulders and
  // wrists are big, easy landmarks. h = (wrist.y - shoulder.y) / arm length, normalised by the
  // highest recent value (the locked-out top), then mapped to an "equivalent elbow angle"
  // with acos(1 - 2r): r = 1 -> 180 deg, r = 0.5 -> 90 deg, so the elbow thresholds still apply.
  var REP_WINDOW = 300, ARM_WINDOW = 45, TOP_WINDOW = 150, TOP_FLOOR = 0.55, FUSE_AGREE = 35, FUSE_W = 0.65;

  function dist(p, q, k) { var dx = (p.x - q.x) * k, dy = p.y - q.y; return Math.sqrt(dx * dx + dy * dy); }
  function median(arr) { var s2 = arr.slice().sort(function (a, b) { return a - b; }); return s2[Math.floor(s2.length / 2)]; }

  // ctx: a plain object kept per session (running arm length and top height).
  function signalFromLandmarks(exerciseId, landmarks, aspect, visMin, preferSide, ctx) {
    var elbow = angleFromLandmarks(exerciseId, landmarks, aspect, visMin, preferSide);
    if (exerciseId !== 'pushup' || !landmarks || !landmarks.length) return elbow;
    ctx = ctx || {};
    var k = aspect || 1, vmin = (typeof visMin === 'number') ? visMin : VISIBILITY_MIN;
    var hs = [], ls = [];
    [[11, 13, 15], [12, 14, 16]].forEach(function (idx) {
      var sh = landmarks[idx[0]], el = landmarks[idx[1]], wr = landmarks[idx[2]];
      if (!landmarkOk(sh, vmin) || !landmarkOk(wr, vmin)) return;
      hs.push(wr.y - sh.y);
      if (landmarkOk(el, vmin)) ls.push(dist(sh, el, k) + dist(el, wr, k));
    });
    if (!hs.length) return elbow;
    var h = hs.reduce(function (a, b) { return a + b; }, 0) / hs.length;
    // absolute positions for the body-motion check (checkPushupRep)
    var shY = [], wrY = [], wrX = [], hipY = [];
    [[11, 15], [12, 16]].forEach(function (p) {
      var sh = landmarks[p[0]], wr = landmarks[p[1]];
      if (landmarkOk(sh, vmin) && landmarkOk(wr, vmin)) { shY.push(sh.y); wrY.push(wr.y); wrX.push(wr.x * k); }
    });
    [23, 24].forEach(function (i) { if (landmarkOk(landmarks[i], vmin)) hipY.push(landmarks[i].y); });
    function avg(v) { return v.reduce(function (a, b) { return a + b; }, 0) / v.length; }
    ctx.rep = ctx.rep || [];
    ctx.rep.push({ sh: avg(shY), wr: avg(wrY), wx: avg(wrX), hip: hipY.length ? avg(hipY) : null });
    if (ctx.rep.length > REP_WINDOW) ctx.rep.shift();
    ctx.arms = ctx.arms || [];
    if (ls.length) {
      ctx.arms.push(ls.reduce(function (a, b) { return a + b; }, 0) / ls.length);
      if (ctx.arms.length > ARM_WINDOW) ctx.arms.shift();
    }
    if (!ctx.arms.length) return elbow;
    var L = median(ctx.arms);
    if (!(L > 1e-6)) return elbow;
    var r = Math.max(0, Math.min(1, h / L));
    // top = highest of the last TOP_WINDOW frames after a median-of-3, so one glitch cannot set it
    ctx.r3 = ctx.r3 || []; ctx.r3.push(r); if (ctx.r3.length > 3) ctx.r3.shift();
    ctx.tops = ctx.tops || []; ctx.tops.push(median3(ctx.r3)); if (ctx.tops.length > TOP_WINDOW) ctx.tops.shift();
    var top = Math.max(TOP_FLOOR, Math.max.apply(null, ctx.tops));
    var rn = Math.min(1, r / top);
    var pseudo = Math.acos(1 - 2 * rn) * 180 / Math.PI;
    var angle = pseudo;
    if (elbow && Math.abs(elbow.angle - pseudo) < FUSE_AGREE) angle = FUSE_W * pseudo + (1 - FUSE_W) * elbow.angle;
    return {
      angle: angle,
      side: elbow ? elbow.side : 'both',
      points: elbow ? elbow.points : [11, 13, 15],
      elbow: elbow ? elbow.angle : null,
      height: rn
    };
  }

  // Was the last push-up a real one? Call on every counter event; it judges the frames since
  // the previous call and then starts a new window. A real push-up moves the shoulders a lot
  // (relative to arm length), keeps the hands planted, and lifts the hips with the chest.
  // Catches: lying on the floor bending the elbows (shoulders still, hands move) and the
  // "cobra" (hips stay on the floor). Travel = 90th minus 10th percentile, so one glitch is ignored.
  var MIN_SHOULDER_TRAVEL = 0.3, MAX_HAND_TRAVEL = 0.35, HAND_VS_SHOULDER = 0.6;
  // Hips must follow the shoulders: robust slope of hip.y against shoulder.y over the rep.
  // Real recordings (front camera on the floor): honest push-ups 0.18-0.43, lying-on-the-belly
  // cheat -0.15..0.02. Threshold in between.
  var MIN_HIP_SLOPE = 0.10, MIN_HIP_FRAMES = 6;
  // Drop hip samples that jump faster than the shoulders: in a push-up the hips never outrun
  // the shoulders, so such a jump is the pose model guessing hidden hips (seen at the bottom
  // of front-camera push-ups, where the chest covers the hips).
  function cleanHips(frames) {
    var good = null;
    return frames.filter(function (f) {
      if (f.hip === null) return false;
      if (!good) { good = f; return true; }
      if (Math.abs(f.hip - good.hip) > Math.abs(f.sh - good.sh) + 0.04) return false;
      good = f; return true;
    });
  }
  // Theil-Sen: median of pairwise slopes, ignoring pairs whose shoulder heights are too close.
  function hipSlope(h, minD) {
    var step = Math.max(1, Math.ceil(h.length / 60)), pts = [];
    for (var i = 0; i < h.length; i += step) pts.push(h[i]);
    var sl = [];
    for (var a = 0; a < pts.length; a++) for (var b = a + 1; b < pts.length; b++) {
      var d = pts[b].sh - pts[a].sh;
      if (Math.abs(d) >= minD) sl.push((pts[b].hip - pts[a].hip) / d);
    }
    if (!sl.length) return null;
    sl.sort(function (x, y) { return x - y; });
    return sl[Math.floor(sl.length / 2)];
  }
  function travel(v) {
    if (v.length < 2) return 0;
    var s2 = v.slice().sort(function (a, b) { return a - b; });
    var lo = s2[Math.floor(0.1 * (s2.length - 1))], hi = s2[Math.ceil(0.9 * (s2.length - 1))];
    return hi - lo;
  }
  function checkPushupRep(ctx) {
    var frames = (ctx && ctx.rep) || [];
    if (ctx) ctx.rep = [];
    var L = (ctx && ctx.arms && ctx.arms.length) ? median(ctx.arms) : 0;
    if (frames.length < 3 || !(L > 1e-6)) return { ok: true, reason: null, reasonText: null };
    var sh = travel(frames.map(function (f) { return f.sh; })) / L;
    var wy = travel(frames.map(function (f) { return f.wr; })) / L;
    var wx = travel(frames.map(function (f) { return f.wx; })) / L;
    var hand = Math.max(wy, wx);
    var withHip = frames.filter(function (f) { return f.hip !== null; }).length;
    var hips = cleanHips(frames);
    var shRaw = travel(frames.map(function (f) { return f.sh; }));
    var slope = (withHip >= 0.6 * frames.length && hips.length >= MIN_HIP_FRAMES) ? hipSlope(hips, Math.max(0.02, 0.25 * shRaw)) : null;
    var reason = null;
    if (sh < MIN_SHOULDER_TRAVEL) reason = 'body_still';
    else if (hand > MAX_HAND_TRAVEL || hand > HAND_VS_SHOULDER * sh) reason = 'hands_moved';
    else if (slope !== null && slope < MIN_HIP_SLOPE) reason = 'hips_down';
    return { ok: !reason, reason: reason, reasonText: reason ? REASONS[reason] : null,
      shoulderTravel: sh, handTravel: hand, hipSlope: slope };
  }

  function median3(arr) {
    if (arr.length < 3) return arr[arr.length - 1];
    var s = arr.slice().sort(function (a, b) { return a - b; });
    return s[1];
  }

  // ---- Counter -----------------------------------------------------------
  // States:
  //   unknown    - waiting to see a locked-out position before counting anything
  //   top        - at or near lockout; an attempt starts when the angle drops enough
  //   descending - going down, depth not reached yet
  //   bottom     - depth reached (angle <= DOWN_ANGLE)
  //   ascending  - coming up from the bottom, lockout not reached yet
  function createCounter(exerciseId, opts) {
    var ex = EXERCISES[exerciseId];
    if (!ex) throw new Error('Unknown exercise: ' + exerciseId);
    opts = opts || {};
    var down = (typeof opts.downAngle === 'number') ? opts.downAngle : ex.DOWN_ANGLE;
    var up = (typeof opts.upAngle === 'number') ? opts.upAngle : ex.UP_ANGLE;
    var alpha = (typeof opts.alpha === 'number') ? opts.alpha : SMOOTHING_ALPHA;
    var maxMissing = (typeof opts.maxMissingFrames === 'number') ? opts.maxMissingFrames : MAX_MISSING_FRAMES;
    var turn = (typeof opts.turnMargin === 'number') ? opts.turnMargin : (ex.turnMargin || TURN_MARGIN);

    var state = 'unknown';
    var reps = 0, denied = 0;
    var ema = null, buf = [], missing = 0;
    var peak = 0, minA = 180, peakUp = 0, lowSeen = 180, highSeen = 0;

    function snapshot(event, reason, visible, reached) {
      var depth = null;
      if (ema !== null) depth = Math.max(0, Math.min(1, (up - ema) / (up - down)));
      return {
        exercise: ex.id,
        event: event || null,
        reason: reason || null,
        reasonText: reason ? REASONS[reason] : null,
        state: state,
        angle: ema,
        depth: depth,
        visible: !!visible,
        reps: reps,
        denied: denied,
        reached: (typeof reached === 'number') ? Math.round(reached) : null
      };
    }

    function reset() {
      state = 'unknown';
      ema = null; buf = []; missing = 0;
      peak = 0; minA = 180; peakUp = 0; lowSeen = 180; highSeen = 0;
    }

    function update(rawAngle) {
      if (rawAngle === null || rawAngle === undefined || typeof rawAngle !== 'number' || !isFinite(rawAngle)) {
        missing++;
        if (missing > maxMissing && (state !== 'unknown' || ema !== null)) {
          // Lost the person for too long: forget smoothing and any half-finished rep.
          state = 'unknown'; ema = null; buf = [];
        }
        return snapshot(null, null, false);
      }
      missing = 0;
      buf.push(rawAngle);
      if (buf.length > 3) buf.shift();
      var m = median3(buf);
      ema = (ema === null) ? m : ema + alpha * (m - ema);
      var a = ema;
      // Threshold crossings use the less-lagged of (EMA, median-of-3), so fast touch-and-go
      // reps are not denied because the EMA never quite reached depth or lockout.
      // Turn detection (reversals) keeps using the smoother EMA.
      var r = (Math.abs(rawAngle - m) <= RAW_TRUST) ? rawAngle : m;
      var lo = Math.min(a, m, r), hi = Math.max(a, m, r);
      var event = null, reason = null, reached = null;

      switch (state) {
        case 'unknown':
          if (hi >= up) { state = 'top'; peak = a; }
          break;

        case 'top':
          if (a > peak) peak = a;
          // lo (not only the lagging EMA) starts the attempt, so at low fps the bottom frame
          // is not already past by the time the rep is noticed.
          if (lo < Math.min(up - ATTEMPT_MARGIN, peak - turn)) {
            minA = a; lowSeen = lo;
            state = (lo <= down) ? 'bottom' : 'descending';
          }
          break;

        case 'descending':
          if (a < minA) minA = a;
          if (lo < lowSeen) lowSeen = lo;
          if (lo <= down) {
            state = 'bottom'; minA = a;
          } else if (a > minA + turn) {
            // Turned back up before reaching depth.
            denied++; event = 'denied'; reason = 'too_shallow'; reached = lowSeen;
            state = 'top'; peak = a;
          }
          break;

        case 'bottom':
          if (a < minA) minA = a;
          if (hi >= up) {
            reps++; event = 'rep';
            state = 'top'; peak = a;
          } else if (a > minA + turn) {
            state = 'ascending'; peakUp = a; highSeen = hi;
          }
          break;

        case 'ascending':
          if (a > peakUp) peakUp = a;
          if (hi > highSeen) highSeen = hi;
          if (hi >= up) {
            reps++; event = 'rep';
            state = 'top'; peak = a;
          } else if (a < peakUp - turn) {
            // Went back down without locking out.
            denied++; event = 'denied'; reason = 'no_lockout'; reached = highSeen;
            state = (lo <= down) ? 'bottom' : 'descending';
            minA = a; lowSeen = lo;
          }
          break;
      }
      return snapshot(event, reason, true, reached);
    }

    return {
      update: update,
      reset: reset,
      get reps() { return reps; },
      get denied() { return denied; },
      get state() { return state; },
      thresholds: { down: down, up: up }
    };
  }

  return {
    EXERCISES: EXERCISES,
    REASONS: REASONS,
    VISIBILITY_MIN: VISIBILITY_MIN,
    SMOOTHING_ALPHA: SMOOTHING_ALPHA,
    ATTEMPT_MARGIN: ATTEMPT_MARGIN,
    TURN_MARGIN: TURN_MARGIN,
    MAX_MISSING_FRAMES: MAX_MISSING_FRAMES,
    RAW_TRUST: RAW_TRUST,
    SIDE_SWITCH_MARGIN: SIDE_SWITCH_MARGIN,
    angleAt: angleAt,
    angleFromLandmarks: angleFromLandmarks,
    signalFromLandmarks: signalFromLandmarks,
    checkPushupRep: checkPushupRep,
    createCounter: createCounter
  };
});
