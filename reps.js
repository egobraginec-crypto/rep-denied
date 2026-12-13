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
      // BlazePose indices: shoulder, elbow, wrist
      sides: { left: [11, 13, 15], right: [12, 14, 16] }
    },
    squat: {
      id: 'squat',
      label: 'Squats',
      joint: 'knee',
      DOWN_ANGLE: 110,  // knee below this = deep enough
      UP_ANGLE: 155,    // knee above this = standing tall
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
    no_lockout: 'no lockout'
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
          if (lo < Math.min(up - ATTEMPT_MARGIN, peak - TURN_MARGIN)) {
            minA = a; lowSeen = lo;
            state = (lo <= down) ? 'bottom' : 'descending';
          }
          break;

        case 'descending':
          if (a < minA) minA = a;
          if (lo < lowSeen) lowSeen = lo;
          if (lo <= down) {
            state = 'bottom'; minA = a;
          } else if (a > minA + TURN_MARGIN) {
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
          } else if (a > minA + TURN_MARGIN) {
            state = 'ascending'; peakUp = a; highSeen = hi;
          }
          break;

        case 'ascending':
          if (a > peakUp) peakUp = a;
          if (hi > highSeen) highSeen = hi;
          if (hi >= up) {
            reps++; event = 'rep';
            state = 'top'; peak = a;
          } else if (a < peakUp - TURN_MARGIN) {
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
    createCounter: createCounter
  };
});
