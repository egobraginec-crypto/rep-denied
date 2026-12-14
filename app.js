/*
 * app.js - UI for the Rep Denied browser demo.
 * Depends on reps.js (window.Reps) and game.js (window.Game).
 * Network resources: MediaPipe Tasks Vision 0.10.14 (self-hosted in vendor/) and the
 * pose_landmarker_lite model (Google storage). Loaded only after the user taps "Allow camera".
 */
(function () {
  'use strict';

  // MediaPipe tasks-vision 0.10.14, served from this site (files copied from npm via jsDelivr, SHA-256 checked) so no third-party code runs here.
  var MP_BASE = './vendor/mediapipe-0.10.14';
  var MODEL_URL = 'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task';
  var PREF_KEY = 'repdenied.prefs.v1';
  var CHALLENGE_SECONDS = 60;
  var COUNTDOWN_SECONDS = 3;
  var ARM_TOP_FRAMES = 20;   // camera quest: frames held at the top before reps are judged
  // Test branch "earn your scroll": the same counter, but every valid rep banks 1 minute of
  // social-media time. The demo only counts; it cannot block or unlock other apps.
  var MODE = /[?&]mode=scroll(&|$)/.test(location.search) ? 'scroll' : 'game';
  var SCROLL = MODE === 'scroll';
  // Each test branch keeps its own game save, so trying one branch never changes the other (no surprise penalty quest).
  var STORE_KEY = SCROLL ? 'repdenied.scroll.v1' : 'repdenied.v1';
  var BANK_KEY = 'repdenied.scrollbank.v1';
  var MIN_PER_REP = 1;

  function $(id) { return document.getElementById(id); }
  function today() { return Game.dateKey(new Date()); }
  function exLabel(ex) { return ex === 'pushup' ? 'push-ups' : 'squats'; }
  function otherEx(ex) { return ex === 'pushup' ? 'squat' : 'pushup'; }

  // ---------------- storage ----------------
  function loadJSON(key) {
    try { var raw = localStorage.getItem(key); return raw ? JSON.parse(raw) : null; } catch (e) { return null; }
  }
  function saveJSON(key, val) {
    try { localStorage.setItem(key, JSON.stringify(val)); } catch (e) { /* storage full or blocked: keep going */ }
  }

  var prefs = loadJSON(PREF_KEY) || {};
  if (typeof prefs.sound !== 'boolean') prefs.sound = false; // muted by default

  // A damaged or outdated save must never stop the script: fall back to a fresh state.
  var initialState;
  try { initialState = Game.sanitize(loadJSON(STORE_KEY)); } catch (e) { initialState = Game.newState(); }

  var app = {
    realState: initialState,
    demoState: null,
    demo: false,
    session: null,
    stream: null,
    landmarker: null,
    lmPromise: null,
    raf: 0,
    pending: null,          // { kind, ex } waiting on the setup screen
    pendingLevelUp: false,
    lastCard: null,         // { url, blob }
    wakeLock: null
  };
  function S() { return app.demo ? app.demoState : app.realState; }
  function save() { if (!app.demo) saveJSON(STORE_KEY, app.realState); }

  // ---------------- scroll bank (scroll mode only) ----------------
  function sanitizeBank(b) {
    var n = function (v) { v = Math.floor(Number(v)); return isFinite(v) && v > 0 ? Math.min(v, 1e6) : 0; };
    b = (b && typeof b === 'object') ? b : {};
    return { total: n(b.total), day: typeof b.day === 'string' ? b.day : '', today: n(b.today) };
  }
  app.realBank = sanitizeBank(loadJSON(BANK_KEY));
  app.demoBank = null;
  function B() {
    var b = app.demo ? app.demoBank : app.realBank;
    if (b.day !== today()) { b.day = today(); b.today = 0; }
    return b;
  }
  function saveBank() { if (!app.demo) saveJSON(BANK_KEY, app.realBank); }
  function addMinutes(n) { var b = B(); b.total += n; b.today += n; saveBank(); return b; }
  function minLabel(n) { return n + ' min'; }

  // ---------------- sound (WebAudio beeps, off by default) ----------------
  var audioCtx = null;
  function beep(freq, dur, type, vol) {
    if (!prefs.sound) return;
    try {
      if (!audioCtx) {
        var AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return;
        audioCtx = new AC();
      }
      if (audioCtx.state === 'suspended') audioCtx.resume();
      var t = audioCtx.currentTime;
      var o = audioCtx.createOscillator(), g = audioCtx.createGain();
      o.type = type || 'square';
      o.frequency.setValueAtTime(freq, t);
      g.gain.setValueAtTime(vol || 0.06, t);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      o.connect(g); g.connect(audioCtx.destination);
      o.start(t); o.stop(t + dur + 0.02);
    } catch (e) { /* audio is optional */ }
  }
  function renderSoundBtn() {
    var b = $('soundBtn');
    b.textContent = prefs.sound ? 'Sound on' : 'Sound off';
    b.setAttribute('aria-pressed', prefs.sound ? 'true' : 'false');
  }

  // ---------------- screens ----------------
  var SCREENS = ['home', 'setup', 'live', 'result', 'earned'];
  function showScreen(name) {
    SCREENS.forEach(function (n) { $('scr-' + n).hidden = (n !== name); });
    window.scrollTo(0, 0);
  }

  // ---------------- home ----------------
  function renderStats(container) {
    var s = S();
    container.textContent = '';
    Game.STATS.forEach(function (k) {
      var box = document.createElement('div');
      box.className = 'stat';
      var lab = document.createElement('div'); lab.className = 'label'; lab.textContent = k === 'DIS' ? 'DISCIPLINE' : k;
      var v = document.createElement('div'); v.className = 'v'; v.textContent = s.stats[k];
      box.appendChild(lab); box.appendChild(v);
      if (s.points > 0) {
        var b = document.createElement('button');
        b.type = 'button'; b.textContent = '+1 ' + k; b.setAttribute('data-stat', k);
        b.setAttribute('aria-label', 'Add one point to ' + Game.STAT_NAMES[k]);
        box.appendChild(b);
      }
      container.appendChild(box);
    });
  }

  function onStatClick(e) {
    var b = e.target.closest ? e.target.closest('button[data-stat]') : null;
    if (!b) return;
    if (Game.allocate(S(), b.getAttribute('data-stat'))) {
      save(); beep(660, 0.06);
      renderHome();
      if (!$('modal').hidden && $('modalStats')) {
        renderStats($('modalStats'));
        $('modalPoints').textContent = pointsLine();
      }
    }
  }
  function pointsLine() {
    var p = S().points;
    return p > 0 ? 'You have ' + p + ' point' + (p === 1 ? '' : 's') + ' to assign.' : 'All points assigned.';
  }

  function renderHome() {
    var s = S(), t = today();
    var info = Game.ensureDay(s, t);
    if (info.created) save();
    var d = info.day;

    $('rankName').textContent = Game.rankFor(s.level);
    $('levelNum').textContent = s.level;
    var need = Game.xpToNext(s.level);
    $('xpText').textContent = s.xp + ' / ' + need + ' XP';
    $('xpFill').style.width = Math.min(100, 100 * s.xp / need) + '%';
    var st = Game.streak(s, t);
    $('streakText').textContent = 'Streak: ' + st + ' day' + (st === 1 ? '' : 's');
    var nr = Game.nextRank(s.level);
    $('nextRankText').textContent = nr ? 'Next rank: ' + nr.name + ' at level ' + nr.minLevel : 'Top rank reached.';
    renderStats($('stats'));
    $('pointsText').textContent = (s.points > 0 ? pointsLine() + ' ' : '') + 'Stats are cosmetic in this demo; you get ' + Game.POINTS_PER_LEVEL + ' points per level.';

    $('questTitle').textContent = d.penalty ? 'PENALTY QUEST' : "TODAY'S QUEST";
    setQuestLine('qPush', 'qPushFill', d.reps.pushup, d.target.pushup);
    setQuestLine('qSquat', 'qSquatFill', d.reps.squat, d.target.squat);
    $('questDone').hidden = !d.done;
    $('deniedToday').textContent = 'Denied today: ' + d.denied;
    $('bestText').textContent = 'Your best: push-ups ' + (s.best.pushup || 0) + ', squats ' + (s.best.squat || 0) + '.';

    if (SCROLL) {
      var bk = B();
      $('bankNum').textContent = bk.total;
      $('bankToday').textContent = 'Earned today: ' + minLabel(bk.today) + (app.demo ? ' (demo copy, not saved)' : '');
    }
    var showPenalty = !SCROLL && d.penalty && !d.done;
    $('penaltyBanner').hidden = !showPenalty;
    if (showPenalty) $('penaltyText').textContent = penaltyText(d);

    $('demoBanner').hidden = !app.demo;
    $('demoTools').hidden = !app.demo;
    $('demoEntry').hidden = app.demo;
    $('resetBtn').textContent = app.demo ? 'Reset demo copy' : 'Reset my progress';
  }

  function setQuestLine(textId, fillId, n, target) {
    $(textId).textContent = Math.min(n, 9999) + ' / ' + target;
    var f = $(fillId);
    f.style.width = Math.min(100, 100 * n / target) + '%';
    f.classList.toggle('full', n >= target);
  }

  function penaltyText(d) {
    return "Yesterday's quest wasn't finished. Missed days happen. Today's quest is 50% bigger: " +
      d.target.pushup + ' push-ups and ' + d.target.squat + ' squats. Clear it and the streak starts again.';
  }

  function maybeShowDayNotices() {
    if (SCROLL) { app.pendingLevelUp = false; return false; }
    var s = S(), d = Game.ensureDay(s, today()).day;
    if (d.penalty && !d.penaltySeen && !d.done) {
      d.penaltySeen = true; save();
      showModal({
        tag: 'PENALTY QUEST', title: 'Penalty quest issued', penalty: true,
        build: function (body) {
          addP(body, "Yesterday's quest wasn't finished. That's all this is: no judgement, just more reps.");
          addP(body, 'Today: ' + d.target.pushup + ' push-ups and ' + d.target.squat + ' squats (+50%).');
          addP(body, 'Scale down or stop if anything hurts. The quest can wait; your joints come first.').className = 'small dim';
        },
        ok: 'Accept the quest'
      });
      return true;
    }
    if (app.pendingLevelUp) { app.pendingLevelUp = false; showLevelUp(); return true; }
    return false;
  }

  function showLevelUp(fromRank) {
    var s = S();
    showModal({
      tag: 'LEVEL UP', title: 'Level ' + s.level,
      build: function (body) {
        var r = addP(body, 'Rank: ' + Game.rankFor(s.level));
        r.style.fontWeight = '700';
        var pts = addP(body, pointsLine()); pts.id = 'modalPoints';
        var grid = document.createElement('div'); grid.className = 'stats'; grid.id = 'modalStats';
        grid.addEventListener('click', onStatClick);
        body.appendChild(grid);
        renderStats(grid);
        addP(body, 'You can also assign points later on the status panel.').className = 'small dim';
      },
      ok: 'Done'
    });
  }

  // ---------------- modal ----------------
  function addP(parent, text) { var p = document.createElement('p'); p.textContent = text; parent.appendChild(p); return p; }
  var modalOnOk = null;
  function showModal(o) {
    $('modalTag').textContent = o.tag || 'NOTICE';
    $('modalTitle').textContent = o.title || '';
    var body = $('modalBody'); body.textContent = '';
    if (o.build) o.build(body);
    $('modalOk').textContent = o.ok || 'OK';
    document.querySelector('.modal-card').classList.toggle('penalty', !!o.penalty);
    modalOnOk = o.onOk || null;
    $('modal').hidden = false;
    $('modalOk').focus();
  }
  function closeModal() {
    $('modal').hidden = true;
    var cb = modalOnOk; modalOnOk = null;
    renderHome();
    if (cb) cb();
  }

  // ---------------- setup / camera ----------------
  var PLACEMENT = {
    pushup: '<h3>PHONE PLACEMENT</h3><ul>' +
      '<li><strong>Side view:</strong> the camera looks at you from the side.</li>' +
      '<li>Phone on the floor about <strong>2 m (6-7 ft)</strong> away, propped up so it does not slide.</li>' +
      '<li>Your whole body, head to feet, in frame. Turning the phone sideways often fits better.</li>' +
      '<li>Good light. Nothing between you and the phone.</li></ul>' +
      '<svg viewBox="0 0 320 110" role="img" aria-label="Diagram: person in push-up position, phone on the floor about 2 metres to the side">' +
      '<line x1="10" y1="92" x2="310" y2="92" stroke="#4a3d2c" stroke-width="2"/>' +
      '<circle cx="128" cy="52" r="8" fill="none" stroke="#eee4cf" stroke-width="3"/>' +
      '<polyline points="30,90 118,58 120,90" fill="none" stroke="#eee4cf" stroke-width="4" stroke-linejoin="round"/>' +
      '<rect x="270" y="60" width="16" height="30" fill="none" stroke="#f0a030" stroke-width="3"/>' +
      '<line x1="140" y1="104" x2="268" y2="104" stroke="#f0a030" stroke-width="2"/>' +
      '<text x="204" y="100" fill="#f0a030" font-size="12" text-anchor="middle" font-family="monospace">about 2 m</text></svg>',
    squat: '<h3>PHONE PLACEMENT</h3><ul>' +
      '<li><strong>Side or front view.</strong> Side view judges depth best.</li>' +
      '<li>Phone about <strong>2-3 m (7-10 ft)</strong> away, around hip height if you can (a chair or shelf).</li>' +
      '<li>Your whole body, head to feet, in frame.</li>' +
      '<li>Good light. Clear floor space around you.</li></ul>' +
      '<svg viewBox="0 0 320 120" role="img" aria-label="Diagram: standing person, phone on a box about 2 to 3 metres away">' +
      '<line x1="10" y1="104" x2="310" y2="104" stroke="#4a3d2c" stroke-width="2"/>' +
      '<circle cx="70" cy="18" r="8" fill="none" stroke="#eee4cf" stroke-width="3"/>' +
      '<polyline points="70,28 70,64 74,84 70,104" fill="none" stroke="#eee4cf" stroke-width="4" stroke-linejoin="round"/>' +
      '<polyline points="70,36 96,40" fill="none" stroke="#eee4cf" stroke-width="4"/>' +
      '<rect x="262" y="74" width="34" height="30" fill="none" stroke="#4a3d2c" stroke-width="2"/>' +
      '<rect x="272" y="48" width="14" height="26" fill="none" stroke="#f0a030" stroke-width="3"/>' +
      '<line x1="86" y1="114" x2="258" y2="114" stroke="#f0a030" stroke-width="2"/>' +
      '<text x="172" y="110" fill="#f0a030" font-size="12" text-anchor="middle" font-family="monospace">2-3 m</text></svg>'
  };

  function startSession(kind, ex) {
    if (app.demo) { beginLive(kind, ex, true); return; }
    app.pending = { kind: kind, ex: ex };
    $('setupTitle').textContent = (kind === 'challenge' ? '60 s: ' : '') + (ex === 'pushup' ? 'Push-ups' : 'Squats');
    $('setupJoint').textContent = ex === 'pushup' ? 'elbows' : 'knees';
    $('setupPlacement').innerHTML = PLACEMENT[ex];
    $('setupError').hidden = true;
    resetAllowBtn();
    showScreen('setup');
  }
  function resetAllowBtn() {
    var b = $('allowCamBtn'); b.disabled = false; b.textContent = 'Allow camera and start';
  }

  function showSetupError(title, text) {
    var box = $('setupError');
    box.textContent = '';
    var st = document.createElement('strong'); st.textContent = title; box.appendChild(st);
    addP(box, text);
    box.hidden = false;
    resetAllowBtn();
    box.scrollIntoView({ block: 'center' });
  }

  function cameraErrorInfo(err) {
    var name = (err && err.name) || '';
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
      return ['CAMERA BLOCKED', 'Camera access was denied. To count reps, allow the camera for this site in your browser settings (often the icon next to the address bar), then tap the button again. Or use demo mode below.'];
    }
    if (name === 'NotFoundError' || name === 'DevicesNotFoundError' || name === 'OverconstrainedError') {
      return ['NO CAMERA FOUND', 'This device does not seem to have a usable camera. Demo mode works without one.'];
    }
    if (name === 'NotReadableError' || name === 'TrackStartError' || name === 'AbortError') {
      return ['CAMERA BUSY', 'Another app or tab may be using the camera. Close it and try again.'];
    }
    return ['CAMERA ERROR', 'The camera could not start' + (name ? ' (' + name + ')' : '') + '. Try again, or use demo mode.'];
  }

  function requestCamera() {
    if (!window.isSecureContext) {
      showSetupError('SECURE PAGE NEEDED', 'Browsers only allow the camera on https pages or localhost. Open the hosted (https) version, or use demo mode.');
      return;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      showSetupError('NO CAMERA ACCESS', 'This browser does not offer camera access here. Demo mode works without a camera.');
      return;
    }
    var b = $('allowCamBtn'); b.disabled = true; b.textContent = 'Starting camera...';
    $('setupError').hidden = true;
    navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } }
    }).then(function (stream) {
      // The user may have left the setup screen (Back, or demo mode) while the permission
      // prompt was open: do not start a camera session they no longer asked for.
      if ($('scr-setup').hidden || app.demo || app.session) {
        stream.getTracks().forEach(function (t) { try { t.stop(); } catch (e) { /* ignore */ } });
        resetAllowBtn();
        return;
      }
      app.stream = stream;
      var p = app.pending || { kind: 'quest', ex: 'pushup' };
      beginLive(p.kind, p.ex, false);
    }).catch(function (err) {
      if ($('scr-setup').hidden) { resetAllowBtn(); return; }
      var info = cameraErrorInfo(err);
      showSetupError(info[0], info[1]);
    });
  }

  function stopCamera() {
    if (app.stream) {
      app.stream.getTracks().forEach(function (t) { try { t.stop(); } catch (e) { /* ignore */ } });
      app.stream = null;
    }
    var v = $('video');
    try { v.pause(); } catch (e) { /* ignore */ }
    v.srcObject = null;
  }

  function getLandmarker() {
    if (app.lmPromise) return app.lmPromise;
    app.lmPromise = import(MP_BASE + '/vision_bundle.mjs').then(function (vision) {
      return vision.FilesetResolver.forVisionTasks(MP_BASE + '/wasm').then(function (fileset) {
        function make(delegate) {
          return vision.PoseLandmarker.createFromOptions(fileset, {
            baseOptions: { modelAssetPath: MODEL_URL, delegate: delegate },
            runningMode: 'VIDEO',
            numPoses: 1,
            minPoseDetectionConfidence: 0.5,
            minPosePresenceConfidence: 0.5,
            minTrackingConfidence: 0.5
          });
        }
        return make('GPU').catch(function () { return make('CPU'); });
      });
    }).then(function (lm) {
      app.landmarker = lm;
      return lm;
    }).catch(function (e) {
      app.lmPromise = null;
      throw e;
    });
    return app.lmPromise;
  }

  // ---------------- live session ----------------
  var SIM = {
    pushup: { rest: 172, bottom: 72, half: 122, partial: 130 },
    squat: { rest: 176, bottom: 82, half: 132, partial: 135 }
  };

  function beginLive(kind, ex, sim) {
    endLoop();
    var sess = {
      kind: kind, ex: ex, sim: sim,
      counter: Reps.createCounter(ex),
      valid: 0, denied: 0, earned: 0,
      ready: !!sim,
      // Camera quests only count after the user has held the top position for a moment, so
      // getting into position (or standing up after placing the phone) is not judged.
      armed: !!sim || kind === 'challenge',
      topFrames: 0, side: null,
      phase: kind === 'challenge' ? 'wait' : 'run',
      cdStart: 0, runStart: 0,
      ended: false,
      landmarks: null, angleInfo: null, lastSnap: null,
      lastVideoTime: -1, lastTs: 0, visibleFrames: 0,
      simAngle: SIM[ex].rest, simQueue: [], simSeg: null,
      redUntil: 0, lastFormText: '', lastFormClass: ''
    };
    app.session = sess;

    $('hudMode').textContent = (sim ? 'DEMO / ' : '') + (kind === 'challenge' ? '60 S CHALLENGE' : SCROLL ? 'EARN MINUTES' : (Game.ensureDay(S(), today()).day.penalty ? 'PENALTY QUEST' : 'QUEST'));
    $('counterLabel').textContent = SCROLL && kind !== 'challenge' ? 'MIN EARNED' : 'VALID';
    $('hudEx').textContent = ex === 'pushup' ? 'PUSH-UPS' : 'SQUATS';
    $('hudTimer').hidden = kind !== 'challenge';
    $('hudTimer').textContent = CHALLENGE_SECONDS;
    $('hudTimer').classList.remove('low');
    $('simBtns').hidden = !sim;
    $('switchExBtn').hidden = kind === 'challenge';
    $('switchExBtn').textContent = 'Switch to ' + exLabel(otherEx(ex));
    $('liveNote').textContent = sim
      ? 'Demo mode: the figure and reps are simulated. Stop if you feel pain. Not medical advice.'
      : 'Video never leaves your phone. Stop if you feel pain. Not medical advice.';
    $('counter').textContent = '0';
    $('deniedCount').textContent = '0';
    $('toast').hidden = true;
    var th = sess.counter.thresholds;
    $('markUp').style.top = meterPos(th.up) + '%';
    $('markDown').style.top = meterPos(th.down) + '%';
    setSimBusy(false);
    showScreen('live');
    updateQuestProg(sess);

    if (sim) {
      $('video').hidden = true;
      hudCenter(null);
      if (kind === 'challenge') startCountdown(sess);
    } else {
      var v = $('video');
      v.hidden = false;
      v.srcObject = app.stream;
      requestWakeLock();
      var pp = v.play(); if (pp && pp.catch) pp.catch(function () { /* autoplay is muted+inline; ignore */ });
      hudCenter('Loading pose model...', true);
      getLandmarker().then(function () {
        if (app.session !== sess) return;
        sess.ready = true;
        hudCenter(kind === 'challenge' ? waitText(ex) : null, true);
      }).catch(function () {
        if (app.session !== sess) return;
        endSession();
        startSession(kind, ex);
        showSetupError('COULD NOT LOAD THE POSE MODEL', 'The pose library or model did not download. Check your connection and try again, or use demo mode.');
      });
    }
    app.raf = requestAnimationFrame(loop);
  }

  function waitText(ex) {
    return 'Get into position. The 60 s timer starts when your ' + (ex === 'pushup' ? 'arm' : 'leg') + ' is clearly in frame and ' + (ex === 'pushup' ? 'locked out.' : 'you stand tall.');
  }

  function meterPos(angle) { return Math.max(0, Math.min(100, (180 - angle) / 120 * 100)); }

  function hudCenter(text, isMsg) {
    var el = $('hudCenter');
    if (!text) { el.hidden = true; return; }
    el.textContent = text;
    el.classList.toggle('msg', !!isMsg);
    el.hidden = false;
  }

  function endLoop() {
    if (app.raf) cancelAnimationFrame(app.raf);
    app.raf = 0;
  }
  // Keep the screen on while the phone sits on the floor during a camera session.
  // Screen Wake Lock is a local browser API (no network); where it is missing, nothing happens.
  var wakeLockPending = false;
  function requestWakeLock() {
    if (!navigator.wakeLock || !navigator.wakeLock.request || app.wakeLock || wakeLockPending) return;
    wakeLockPending = true;
    navigator.wakeLock.request('screen').then(function (lock) {
      wakeLockPending = false;
      if (!app.session || app.session.sim) { lock.release().catch(function () {}); return; }
      app.wakeLock = lock;
      lock.addEventListener('release', function () { if (app.wakeLock === lock) app.wakeLock = null; });
    }).catch(function () { wakeLockPending = false; /* not allowed (e.g. low battery): the set still works */ });
  }
  function releaseWakeLock() {
    var lock = app.wakeLock;
    app.wakeLock = null;
    if (lock) lock.release().catch(function () {});
  }

  function endSession() {
    if (app.session) app.session.ended = true;
    app.session = null;
    endLoop();
    stopCamera();
    releaseWakeLock();
    $('flash').hidden = true;
  }

  function loop(ts) {
    var sess = app.session;
    if (!sess || sess.ended) return;
    app.raf = requestAnimationFrame(loop);
    if (sess.sim) stepSim(sess, ts); else stepCamera(sess);
    if (sess.ended) return;
    stepClock(sess, ts);
    if (sess.ended) return;
    draw(sess, ts);
  }

  function stepCamera(sess) {
    var v = $('video');
    if (!sess.ready || !app.landmarker || v.readyState < 2 || !v.videoWidth) return;
    if (v.currentTime === sess.lastVideoTime) return;
    sess.lastVideoTime = v.currentTime;
    var now = performance.now();
    if (now <= sess.lastTs) now = sess.lastTs + 1;
    sess.lastTs = now;
    var res;
    try { res = app.landmarker.detectForVideo(v, now); } catch (e) { return; }
    var lm = res && res.landmarks && res.landmarks[0];
    sess.landmarks = lm || null;
    var info = lm ? Reps.signalFromLandmarks(sess.ex, lm, v.videoWidth / v.videoHeight, undefined, sess.side, sess.sigCtx || (sess.sigCtx = {})) : null;
    if (info) sess.side = info.side;
    sess.angleInfo = info;
    handleSnap(sess, sess.counter.update(info ? info.angle : null));
    if (DEBUG) { showDebug(sess, info); recFrame(sess, lm, v, now); }
  }

  // ?debug=1 shows the raw signal on screen, for tuning on a real phone.
  var DEBUG = /[?&]debug=1(&|$)/.test(location.search);
  function showDebug(sess, info) {
    var el = document.getElementById('dbgLine');
    if (!el) {
      el = document.createElement('div'); el.id = 'dbgLine';
      el.style.cssText = 'position:fixed;left:6px;top:6px;z-index:99;background:rgba(0,0,0,.75);color:#fff;font:12px ui-monospace,monospace;padding:4px 6px;pointer-events:none';
      document.body.appendChild(el);
    }
    var sn = sess.lastSnap || {}, ck = sess.lastChk;
    el.textContent = (app.rec ? 'REC ' + app.rec.frames.length + ' | ' : '') + 'sig ' + (info ? Math.round(info.angle) : '-') + ' | elbow ' + (info && info.elbow != null ? Math.round(info.elbow) : '-') +
      ' | h ' + (info && info.height != null ? info.height.toFixed(2) : '-') + ' | ' + (sn.state || '-') + ' | ' + (info ? info.side : 'no body') +
      (ck ? ' | last: ' + (ck.ok ? 'ok' : ck.reason) + ' sh ' + (ck.shoulderTravel != null ? ck.shoulderTravel.toFixed(2) : '-') + ' hand ' + (ck.handTravel != null ? ck.handTravel.toFixed(2) : '-') : '');
    debugPanel();
  }

  // ---- motion recorder (debug only): saves body landmarks, never the video ----
  var REC_POINTS = [0, 11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28];
  function debugPanel() {
    if (document.getElementById('dbgPanel')) return;
    var p = document.createElement('div'); p.id = 'dbgPanel';
    p.style.cssText = 'position:fixed;left:6px;top:30px;z-index:99;display:flex;gap:4px;flex-wrap:wrap;max-width:96vw';
    [['REC honest', 'honest'], ['REC cheat', 'cheat'], ['REC half', 'half'], ['STOP + SAVE', null]].forEach(function (b) {
      var btn = document.createElement('button');
      btn.textContent = b[0];
      btn.style.cssText = 'font:13px ui-monospace,monospace;padding:6px 8px;background:' + (b[1] ? '#c8202f' : '#e9a23b') + ';color:#fff;border:0';
      btn.onclick = function () { if (b[1]) recStart(b[1]); else recSave(); };
      p.appendChild(btn);
    });
    document.body.appendChild(p);
  }
  function recStart(label) {
    var v = $('video');
    app.rec = { label: label, ex: app.session ? app.session.ex : null, w: v.videoWidth, h: v.videoHeight, t0: performance.now(), frames: [] };
    toast('Recording: ' + label + '. Press STOP + SAVE when done.', 1500);
  }
  function recFrame(sess, lm, v, now) {
    var r = app.rec;
    if (!r) return;
    var row = [Math.round(now - r.t0)];
    REC_POINTS.forEach(function (i) {
      var p = lm && lm[i];
      if (p) row.push(+p.x.toFixed(4), +p.y.toFixed(4), +(typeof p.visibility === 'number' ? p.visibility : 1).toFixed(2));
      else row.push(null, null, null);
    });
    row.push(sess.lastEv || 0);
    r.frames.push(row);
    if (r.frames.length > 1800) recSave();
  }
  function recSave() {
    var r = app.rec;
    if (!r) { toast('Nothing recorded yet', 1200); return; }
    app.rec = null;
    var data = JSON.stringify({ app: 'rep-denied', version: 1, label: r.label, exercise: r.ex, video: [r.w, r.h], points: REC_POINTS,
      columns: 't, then x,y,visibility per point, then the event the app showed', frames: r.frames });
    var name = 'rep-denied-' + r.label + '-' + new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-') + '.json';
    var file = null;
    try { file = new File([data], name, { type: 'application/json' }); } catch (e) {}
    if (file && navigator.canShare && navigator.canShare({ files: [file] })) {
      navigator.share({ files: [file], title: name }).catch(function () { download(data, name); });
    } else download(data, name);
  }
  function download(data, name) {
    var url = URL.createObjectURL(new Blob([data], { type: 'application/json' }));
    var aEl = document.createElement('a'); aEl.href = url; aEl.download = name;
    document.body.appendChild(aEl); aEl.click(); aEl.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 5000);
    toast('Saved ' + name, 2000);
  }

  function stepSim(sess, ts) {
    if (!sess.simSeg && sess.simQueue.length) {
      sess.simSeg = sess.simQueue.shift();
      sess.simSeg.from = sess.simAngle;
      sess.simSeg.t0 = ts;
    }
    if (sess.simSeg) {
      var seg = sess.simSeg;
      var p = seg.dur > 0 ? Math.min(1, (ts - seg.t0) / seg.dur) : 1;
      var e = p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2;
      sess.simAngle = seg.from + (seg.to - seg.from) * e;
      if (p >= 1) sess.simSeg = null;
    }
    setSimBusy(!!sess.simSeg || sess.simQueue.length > 0);
    handleSnap(sess, sess.counter.update(sess.simAngle));
  }

  var simBusyShown = null;
  function setSimBusy(busy) {
    if (simBusyShown === busy) return;
    simBusyShown = busy;
    var btns = document.querySelectorAll('#simBtns button');
    for (var i = 0; i < btns.length; i++) btns[i].disabled = busy;
  }

  function queueSim(kind) {
    var sess = app.session;
    if (!sess || !sess.sim || sess.simSeg || sess.simQueue.length) return;
    var c = SIM[sess.ex];
    var q;
    if (kind === 'full') q = [[c.bottom, 650], [c.bottom, 150], [c.rest, 650], [c.rest, 150]];
    else if (kind === 'half') q = [[c.half, 450], [c.half, 120], [c.rest, 450], [c.rest, 150]];
    else q = [[c.bottom, 650], [c.bottom, 150], [c.partial, 450], [c.partial, 100], [c.bottom, 450], [c.bottom, 120], [c.rest, 650], [c.rest, 150]];
    sess.simQueue = q.map(function (x) { return { to: x[0], dur: x[1] }; });
    setSimBusy(true);
  }

  function startCountdown(sess) {
    sess.phase = 'countdown';
    sess.cdStart = performance.now(); // the "3" beep is played by stepClock
  }

  function stepClock(sess, ts) {
    if (sess.kind !== 'challenge') return;
    if (sess.phase === 'countdown') {
      // cdStart can be a little later than this frame's ts (set inside the same rAF callback):
      // clamp so the countdown never shows "4".
      var left = COUNTDOWN_SECONDS - Math.floor(Math.max(0, ts - sess.cdStart) / 1000);
      if (left <= 0) {
        sess.phase = 'run'; sess.runStart = ts;
        hudCenter('GO');
        beep(880, 0.15);
        setTimeout(function () { if (app.session === sess && sess.phase === 'run') hudCenter(null); }, 600);
      } else if ($('hudCenter').textContent !== String(left)) {
        hudCenter(String(left));
        beep(440, 0.08);
      }
    } else if (sess.phase === 'run') {
      var rem = CHALLENGE_SECONDS - (ts - sess.runStart) / 1000;
      var shown = String(Math.max(0, Math.ceil(rem)));
      var tEl = $('hudTimer');
      if (tEl.textContent !== shown) { tEl.textContent = shown; tEl.classList.toggle('low', rem <= 10); }
      if (rem <= 0) finishChallenge(sess);
    }
  }

  function handleSnap(sess, snap) {
    sess.lastSnap = snap;
    sess.visibleFrames = snap.visible ? sess.visibleFrames + 1 : 0;
    if (sess.kind === 'challenge' && sess.phase === 'wait' && sess.ready && sess.visibleFrames > 20 && snap.state === 'top') {
      hudCenter(null);
      startCountdown(sess);
    }
    sess.topFrames = (snap.visible && snap.state === 'top') ? sess.topFrames + 1 : 0;
    if (!sess.armed && sess.ready && sess.topFrames >= ARM_TOP_FRAMES) {
      sess.armed = true;
      if (sess.sigCtx) sess.sigCtx.rep = []; // getting into position is not part of the first rep
    }
    if (snap.event && sess.ex === 'pushup' && sess.sigCtx && !sess.sim) {
      // the angle says "rep"; now check the body really moved (not just the elbows)
      var chk = Reps.checkPushupRep(sess.sigCtx);
      sess.lastChk = chk;
      if (snap.event === 'rep' && !chk.ok) snap = Object.assign({}, snap, { event: 'denied', reason: chk.reason, reasonText: chk.reasonText, reached: null });
    }
    sess.lastEv = snap.event ? (snap.event === 'rep' ? 'rep' : 'denied:' + (snap.reason || '')) : null;
    if (snap.event && sess.phase === 'run' && sess.armed) {
      if (snap.event === 'rep') onValidRep(sess);
      else onDenied(sess, snap.reasonText ? snap.reasonText + (snap.reached !== null ? ' \u00b7 ' + snap.reached + '\u00b0' : '') : null);
    }
    updateHud(sess, snap);
  }

  function onValidRep(sess) {
    sess.valid++;
    var res = Game.recordRep(S(), sess.ex, true, today());
    save();
    var c = $('counter');
    if (SCROLL && sess.kind !== 'challenge') {
      sess.earned += MIN_PER_REP;
      addMinutes(MIN_PER_REP);
      app.pendingLevelUp = false;
      c.textContent = sess.earned;
      c.classList.remove('bump'); void c.offsetWidth; c.classList.add('bump');
      beep(988, 0.07);
      toast('+' + MIN_PER_REP + ' MIN', 600);
      updateQuestProg(sess);
      return;
    }
    c.textContent = sess.valid;
    c.classList.remove('bump'); void c.offsetWidth; c.classList.add('bump');
    beep(988, 0.07);
    if (res.levelsGained) { app.pendingLevelUp = true; toast('LEVEL UP: ' + res.level + (res.rankUp ? ' / RANK ' + Game.rankFor(res.level).toUpperCase() : '')); beep(1318, 0.2); }
    else if (res.questCompleted) toast('QUEST CLEARED +' + (Game.ensureDay(S(), today()).day.penalty ? Game.PENALTY_BONUS_XP : Game.QUEST_BONUS_XP) + ' XP');
    else if (res.exerciseCompleted && sess.kind === 'quest') toast(sess.ex === 'pushup' ? 'Push-ups done for today' : 'Squats done for today');
    else toast('+' + res.xp + ' XP', 600);
    updateQuestProg(sess);
  }

  function onDenied(sess, reasonText) {
    sess.denied++;
    Game.recordRep(S(), sess.ex, false, today());
    save();
    $('deniedCount').textContent = sess.denied;
    sess.redUntil = performance.now() + 900;
    flash(reasonText || 'not a full rep');
    beep(110, 0.35, 'sawtooth', 0.08);
  }

  var flashTimer = 0;
  function flash(reason) {
    var f = $('flash');
    $('flashReason').textContent = reason;
    f.hidden = false;
    f.classList.remove('on'); void f.offsetWidth; f.classList.add('on');
    clearTimeout(flashTimer);
    flashTimer = setTimeout(function () { f.hidden = true; f.classList.remove('on'); }, 900);
  }

  var toastTimer = 0;
  function toast(text, ms) {
    var t = $('toast');
    t.textContent = text; t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.hidden = true; }, ms || 1800);
  }

  function updateQuestProg(sess) {
    if (SCROLL && sess.kind !== 'challenge') { $('questProg').textContent = 'Bank: ' + minLabel(B().total); return; }
    var d = Game.ensureDay(S(), today()).day;
    $('questProg').textContent = 'Today: ' + d.reps[sess.ex] + ' / ' + d.target[sess.ex] + ' ' + exLabel(sess.ex);
  }

  var FORM = {
    pushup: { unknown: 'Straighten your arms to start', top: 'Locked out. Go down.', descending: 'Lower. Elbows past 90.', bottom: 'Depth reached. Push up.', ascending: 'Lock it out.' },
    squat: { unknown: 'Stand tall to start', top: 'Standing tall. Go down.', descending: 'Lower. Knees past 110.', bottom: 'Depth reached. Stand up.', ascending: 'Stand all the way up.' }
  };
  function updateHud(sess, snap) {
    var text, cls;
    if (!sess.ready) { text = 'Loading pose model...'; cls = ''; }
    else if (!snap.visible) {
      text = 'Move into frame: ' + (sess.ex === 'pushup' ? 'shoulder, elbow and wrist' : 'hip, knee and ankle') + ' must be visible';
      cls = 'warn';
    } else if (!sess.armed && snap.state !== 'unknown') {
      text = sess.ex === 'pushup' ? 'Arms straight. Hold the top position to start.' : 'Stand tall. Hold the top position to start.';
      cls = '';
    } else {
      text = FORM[sess.ex][snap.state] || '';
      cls = (snap.state === 'bottom' || snap.state === 'top') ? 'good' : '';
    }
    if (text !== sess.lastFormText || cls !== sess.lastFormClass) {
      var el = $('formState');
      el.textContent = text;
      el.className = 'form-state' + (cls ? ' ' + cls : '');
      sess.lastFormText = text; sess.lastFormClass = cls;
    }
    var fill = $('meterFill');
    if (snap.angle !== null && snap.visible) {
      fill.style.height = meterPos(snap.angle) + '%';
      fill.classList.toggle('deep', snap.angle <= sess.counter.thresholds.down);
    } else {
      fill.style.height = '0%';
    }
  }

  function switchExercise() {
    var sess = app.session;
    if (!sess || sess.kind !== 'quest') return;
    var ex = otherEx(sess.ex);
    if (sess.sim) {
      var carried = sess.earned;
      beginLive('quest', ex, true);
      if (SCROLL && app.session) { app.session.earned = carried; $('counter').textContent = String(carried); }
      return;
    }
    sess.ex = ex;
    sess.counter = Reps.createCounter(ex);
    sess.valid = 0; sess.denied = 0; sess.landmarks = null; sess.angleInfo = null;
    sess.side = null; sess.sigCtx = null; sess.topFrames = 0; sess.armed = false; // re-arm: changing position is not a rep
    $('hudEx').textContent = ex === 'pushup' ? 'PUSH-UPS' : 'SQUATS';
    $('switchExBtn').textContent = 'Switch to ' + exLabel(otherEx(ex));
    $('counter').textContent = SCROLL ? String(sess.earned) : '0'; $('deniedCount').textContent = '0';
    var th = sess.counter.thresholds;
    $('markUp').style.top = meterPos(th.up) + '%';
    $('markDown').style.top = meterPos(th.down) + '%';
    updateQuestProg(sess);
  }

  function onEnd() {
    var sess = app.session;
    if (SCROLL && sess && sess.kind !== 'challenge' && sess.earned > 0) { showEarned(sess); return; }
    goHome();
  }
  function showEarned(sess) {
    var earned = sess.earned, sim = sess.sim, ex = sess.ex;
    endSession();
    var bk = B();
    $('earnedNum').textContent = earned;
    $('earnedDetail').textContent = earned + ' full rep' + (earned === 1 ? '' : 's') + ' = ' + minLabel(earned) + ' of TikTok, Instagram or YouTube.' + (sim ? ' (Demo mode: simulated reps.)' : '');
    $('earnedBank').textContent = 'Scroll bank: ' + minLabel(bk.total) + ' total, ' + minLabel(bk.today) + ' today.' + (app.demo ? ' Demo copy, not saved.' : '');
    app.lastEarnEx = ex;
    showScreen('earned');
    window.scrollTo(0, 0);
  }

  function goHome() {
    endSession();
    renderHome();
    showScreen('home');
    maybeShowDayNotices();
  }

  // ---------------- drawing ----------------
  var CONNECTIONS = [[11, 12], [11, 13], [13, 15], [12, 14], [14, 16], [11, 23], [12, 24], [23, 24],
    [23, 25], [25, 27], [24, 26], [26, 28], [27, 31], [28, 32], [27, 29], [28, 30]];
  var COL = { bone: '#eee4cf', amber: '#f0a030', crimson: '#d62839', line: '#4a3d2c', bg: '#0d0b08' };

  function sizeCanvas(c) {
    var dpr = Math.min(2, window.devicePixelRatio || 1);
    var w = Math.max(1, Math.round(c.clientWidth * dpr)), h = Math.max(1, Math.round(c.clientHeight * dpr));
    if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
    return dpr;
  }

  function draw(sess, ts) {
    var c = $('canvas');
    var dpr = sizeCanvas(c);
    var ctx = c.getContext('2d');
    var w = c.width, h = c.height;
    var red = performance.now() < sess.redUntil;
    if (sess.sim) {
      ctx.fillStyle = COL.bg; ctx.fillRect(0, 0, w, h);
      drawFigure(ctx, sess.ex, sess.simAngle, w, h, dpr, red);
      return;
    }
    var v = $('video');
    ctx.clearRect(0, 0, w, h);
    if (v.readyState < 2 || !v.videoWidth) return;
    var s = Math.min(w / v.videoWidth, h / v.videoHeight);
    var dw = v.videoWidth * s, dh = v.videoHeight * s, dx = (w - dw) / 2, dy = (h - dh) / 2;
    ctx.fillStyle = COL.bg; ctx.fillRect(0, 0, w, h);
    ctx.save();
    ctx.translate(w, 0); ctx.scale(-1, 1); // mirror like a selfie camera
    ctx.drawImage(v, dx, dy, dw, dh);
    if (sess.landmarks) drawSkeleton(ctx, sess.landmarks, dx, dy, dw, dh, dpr, sess.angleInfo, red);
    ctx.restore();
  }

  function drawSkeleton(ctx, lm, dx, dy, dw, dh, dpr, info, red) {
    var active = {};
    if (info) for (var i = 0; i + 2 < info.points.length; i += 3) {
      active[info.points[i] + '-' + info.points[i + 1]] = 1;
      active[info.points[i + 1] + '-' + info.points[i + 2]] = 1;
    }
    function P(k) { return { x: dx + lm[k].x * dw, y: dy + lm[k].y * dh }; }
    function vis(k) { return lm[k] && (typeof lm[k].visibility !== 'number' || lm[k].visibility >= Reps.VISIBILITY_MIN); }
    ctx.lineCap = 'round';
    CONNECTIONS.forEach(function (pair) {
      var a = pair[0], b = pair[1];
      if (!vis(a) || !vis(b)) return;
      var on = active[a + '-' + b] || active[b + '-' + a];
      var p = P(a), q = P(b);
      ctx.strokeStyle = on ? (red ? COL.crimson : COL.amber) : 'rgba(238,228,207,0.75)';
      ctx.lineWidth = (on ? 7 : 4) * dpr;
      ctx.beginPath(); ctx.moveTo(p.x, p.y); ctx.lineTo(q.x, q.y); ctx.stroke();
    });
    for (var k = 11; k <= 28; k++) {
      if (!vis(k)) continue;
      var p = P(k), r = 4 * dpr;
      ctx.fillStyle = COL.bone;
      ctx.fillRect(p.x - r, p.y - r, 2 * r, 2 * r);
    }
  }

  // Simple side-view stick figure driven by the simulated joint angle (demo mode).
  function drawFigure(ctx, ex, angle, w, h, dpr, red) {
    var rad = Math.PI / 180, pts, scale, ox, groundY = h * 0.8, activeChain;
    if (ex === 'pushup') {
      var U = 0.16, B = 0.62, half = angle * rad / 2;
      var hs = 2 * U * Math.sin(half);
      var Wr = { x: 0.75, y: 0 }, Sh = { x: 0.75, y: hs };
      var El = { x: 0.75 - U * Math.cos(half), y: hs / 2 };
      var bx = Math.sqrt(Math.max(0.0001, B * B - hs * hs));
      var To = { x: 0.75 - bx, y: 0.02 };
      var dir = { x: (Sh.x - To.x) / B, y: (Sh.y - To.y) / B };
      var Hip = { x: To.x + (Sh.x - To.x) * 0.55, y: To.y + (Sh.y - To.y) * 0.55 };
      var Kn = { x: To.x + (Sh.x - To.x) * 0.27, y: To.y + (Sh.y - To.y) * 0.27 };
      var Hd = { x: Sh.x + dir.x * 0.09, y: Sh.y + dir.y * 0.09 + 0.02 };
      pts = { To: To, Kn: Kn, Hip: Hip, Sh: Sh, El: El, Wr: Wr, Hd: Hd };
      scale = Math.min(w * 0.85 / 0.75, h * 0.45 / 0.4);
      ox = w / 2 - 0.47 * scale;
      activeChain = [['Sh', 'El'], ['El', 'Wr']];
      var lines = [['To', 'Kn'], ['Kn', 'Hip'], ['Hip', 'Sh'], ['Sh', 'El'], ['El', 'Wr']];
    } else {
      var L = 0.22, T = 0.27, a = (180 - angle) / 2 * rad, bt = a * 0.75;
      var An = { x: 0.4, y: 0.02 };
      var K = { x: An.x + L * Math.sin(a), y: An.y + L * Math.cos(a) };
      var Hp = { x: K.x - L * Math.sin(a), y: K.y + L * Math.cos(a) };
      var S2 = { x: Hp.x + T * Math.sin(bt), y: Hp.y + T * Math.cos(bt) };
      var E2 = { x: S2.x + 0.11, y: S2.y - 0.01 }, W2 = { x: S2.x + 0.22, y: S2.y - 0.01 };
      var Toe = { x: An.x + 0.07, y: 0 };
      var Hd2 = { x: S2.x + 0.02, y: S2.y + 0.08 };
      pts = { Toe: Toe, An: An, K: K, Hp: Hp, S2: S2, E2: E2, W2: W2, Hd: Hd2 };
      scale = Math.min(h * 0.68 / 0.88, w * 0.8 / 0.55);
      ox = w / 2 - 0.45 * scale;
      activeChain = [['Hp', 'K'], ['K', 'An']];
      lines = [['Toe', 'An'], ['An', 'K'], ['K', 'Hp'], ['Hp', 'S2'], ['S2', 'E2'], ['E2', 'W2']];
    }
    function X(p) { return ox + p.x * scale; }
    function Y(p) { return groundY - p.y * scale; }
    // floor
    ctx.strokeStyle = COL.line; ctx.lineWidth = 3 * dpr; ctx.setLineDash([12 * dpr, 8 * dpr]);
    ctx.beginPath(); ctx.moveTo(0, groundY + 2 * dpr); ctx.lineTo(w, groundY + 2 * dpr); ctx.stroke();
    ctx.setLineDash([]);
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    lines.forEach(function (ln) {
      var on = activeChain.some(function (ac) { return ac[0] === ln[0] && ac[1] === ln[1]; });
      ctx.strokeStyle = on ? (red ? COL.crimson : COL.amber) : COL.bone;
      ctx.lineWidth = (on ? 12 : 9) * dpr;
      ctx.beginPath(); ctx.moveTo(X(pts[ln[0]]), Y(pts[ln[0]])); ctx.lineTo(X(pts[ln[1]]), Y(pts[ln[1]])); ctx.stroke();
    });
    ctx.strokeStyle = COL.bone; ctx.lineWidth = 6 * dpr;
    ctx.beginPath(); ctx.arc(X(pts.Hd), Y(pts.Hd), 0.045 * scale, 0, Math.PI * 2); ctx.stroke();
    Object.keys(pts).forEach(function (k) {
      if (k === 'Hd') return;
      var r = 5 * dpr; ctx.fillStyle = COL.bone;
      ctx.fillRect(X(pts[k]) - r, Y(pts[k]) - r, 2 * r, 2 * r);
    });
    // angle label at the working joint
    var j = ex === 'pushup' ? pts.El : pts.K;
    ctx.fillStyle = red ? COL.crimson : COL.amber;
    ctx.font = 'bold ' + Math.round(15 * dpr) + 'px ui-monospace, Menlo, Consolas, monospace';
    ctx.fillText((ex === 'pushup' ? 'ELBOW ' : 'KNEE ') + Math.round(angle) + '\u00B0', X(j) - 40 * dpr, Y(j) + 34 * dpr);
    ctx.fillStyle = 'rgba(238,228,207,0.55)';
    ctx.font = Math.round(12 * dpr) + 'px ui-monospace, Menlo, Consolas, monospace';
    ctx.fillText('SIMULATED - DEMO MODE', 12 * dpr, h - 12 * dpr);
  }

  // ---------------- challenge result card ----------------
  function finishChallenge(sess) {
    var valid = sess.valid, denied = sess.denied, ex = sess.ex, sim = sess.sim;
    endSession();
    var isBest = Game.recordChallenge(S(), ex, valid);
    save();
    $('resValid').textContent = valid;
    $('resDenied').textContent = denied;
    $('resBest').textContent = (isBest && valid > 0 ? 'New personal best for ' + exLabel(ex) + '.' : 'Your best: ' + (S().best[ex] || 0) + ' ' + exLabel(ex) + '.') +
      (sim ? ' (Demo copy, simulated.)' : '');
    app.lastChallenge = { kind: 'challenge', ex: ex };
    showScreen('result');
    renderCard({ ex: ex, valid: valid, denied: denied, sim: sim });
  }

  // document.fonts.check() reports true for fonts that are simply not installed, so detect
  // Impact by comparing text widths against two different generic fallbacks.
  var impactCache = null;
  function hasImpact(ctx) {
    if (impactCache !== null) return impactCache;
    function w(f) { ctx.font = '100px ' + f; return ctx.measureText('REP DENIED 0123456789').width; }
    impactCache = w('Impact, monospace') !== w('monospace') && w('Impact, serif') !== w('serif');
    return impactCache;
  }

  function drawCard(o) {
    var c = document.createElement('canvas');
    c.width = 1080; c.height = 1920;
    var ctx = c.getContext('2d');
    // Same stack as --display in the CSS. Impact (desktop) has only a regular face, so it is
    // drawn at normal weight (canvas would fake-bold it); the phone fallbacks (DIN Condensed on
    // iOS, Roboto Condensed on Android) are drawn bold.
    var DISPLAY = 'Impact, Haettenschweiler, "DIN Condensed", "Avenir Next Condensed", "Roboto Condensed", sans-serif-condensed, "Arial Narrow", sans-serif';
    var DW = hasImpact(ctx) ? '' : 'bold ';
    var MONO = 'ui-monospace, Menlo, Consolas, "Liberation Mono", monospace';
    ctx.fillStyle = '#16130f'; ctx.fillRect(0, 0, 1080, 1920);
    function stripes(y, hgt) {
      ctx.save(); ctx.beginPath(); ctx.rect(0, y, 1080, hgt); ctx.clip();
      ctx.fillStyle = '#f0a030'; ctx.fillRect(0, y, 1080, hgt);
      ctx.fillStyle = '#16130f';
      for (var x = -hgt; x < 1080 + hgt; x += 60) {
        ctx.beginPath(); ctx.moveTo(x, y + hgt); ctx.lineTo(x + 30, y + hgt); ctx.lineTo(x + 30 + hgt, y); ctx.lineTo(x + hgt, y); ctx.closePath(); ctx.fill();
      }
      ctx.restore();
    }
    function fitFont(text, size, family, maxW, weight) {
      var s = size;
      do { ctx.font = (weight || '') + ' ' + s + 'px ' + family; s -= 8; } while (ctx.measureText(text).width > maxW && s > 20);
    }
    stripes(0, 56); stripes(1864, 56);
    ctx.textAlign = 'center'; ctx.textBaseline = 'alphabetic';

    // wordmark
    ctx.font = DW + '86px ' + DISPLAY;
    var wm = 'REP DENIED', wmW = ctx.measureText(wm).width;
    ctx.strokeStyle = '#d62839'; ctx.lineWidth = 8;
    ctx.strokeRect(540 - wmW / 2 - 28, 130, wmW + 56, 120);
    ctx.fillStyle = '#eee4cf'; ctx.fillText(wm, 540, 222);

    ctx.fillStyle = '#f0a030'; ctx.font = 'bold 44px ' + MONO;
    ctx.fillText('60-SECOND CHALLENGE', 540, 360);
    ctx.fillStyle = '#eee4cf'; ctx.font = DW + '120px ' + DISPLAY;
    ctx.fillText(o.ex === 'pushup' ? 'PUSH-UPS' : 'SQUATS', 540, 500);

    // big number
    ctx.fillStyle = '#f0a030';
    fitFont(String(o.valid), 520, DISPLAY, 960, DW);
    ctx.fillText(String(o.valid), 540, 1060);
    ctx.fillStyle = '#eee4cf'; ctx.font = 'bold 50px ' + MONO;
    ctx.fillText('VALID REPS', 540, 1150);

    // denied stamp
    ctx.save();
    ctx.translate(540, 1370); ctx.rotate(-5 * Math.PI / 180);
    var st = 'REP DENIED x ' + o.denied;
    fitFont(st, 104, DISPLAY, 820, DW);
    var sw = ctx.measureText(st).width;
    ctx.strokeStyle = '#d62839'; ctx.lineWidth = 10;
    ctx.strokeRect(-sw / 2 - 34, -100, sw + 68, 140);
    ctx.lineWidth = 3; ctx.strokeRect(-sw / 2 - 48, -114, sw + 96, 168);
    ctx.fillStyle = '#d62839'; ctx.fillText(st, 0, 4);
    ctx.restore();

    ctx.fillStyle = '#eee4cf'; ctx.font = 'bold 58px "Helvetica Neue", Helvetica, Arial, sans-serif';
    ctx.fillText("Every rep gets judged.", 540, 1620);
    ctx.fillStyle = '#a99c84'; ctx.font = '34px ' + MONO;
    ctx.fillText('Counted on-device by a browser demo', 540, 1690);

    if (o.sim) {
      ctx.fillStyle = '#d62839'; ctx.fillRect(0, 1740, 1080, 90);
      ctx.fillStyle = '#eee4cf'; ctx.font = 'bold 40px ' + MONO;
      ctx.fillText('SIMULATED IN DEMO MODE', 540, 1800);
    }
    return c;
  }

  function renderCard(o) {
    var c = drawCard(o);
    var img = $('cardImg'), dl = $('downloadBtn'), share = $('shareBtn');
    share.hidden = true; dl.removeAttribute('href');
    if (app.lastCard && app.lastCard.url) { try { URL.revokeObjectURL(app.lastCard.url); } catch (e) { /* ignore */ } }
    app.lastCard = null;
    if (c.toBlob) {
      c.toBlob(function (blob) {
        if (!blob) { fallback(); return; }
        var url = URL.createObjectURL(blob);
        app.lastCard = { url: url, blob: blob };
        img.src = url; dl.href = url;
        try {
          var file = new File([blob], 'rep-denied-60s.png', { type: 'image/png' });
          if (navigator.canShare && navigator.share && navigator.canShare({ files: [file] })) {
            app.lastCard.file = file; share.hidden = false;
          }
        } catch (e) { /* File/share not supported: download still works */ }
      }, 'image/png');
    } else fallback();
    function fallback() { var u = c.toDataURL('image/png'); img.src = u; dl.href = u; }
  }

  function shareCard() {
    if (!app.lastCard || !app.lastCard.file) return;
    navigator.share({ files: [app.lastCard.file], title: 'Rep Denied 60 s challenge' }).catch(function () { /* user cancelled */ });
  }

  // ---------------- demo mode ----------------
  function enterDemo() {
    app.demo = true; app.pendingLevelUp = false;
    app.demoState = Game.sanitize(JSON.parse(JSON.stringify(app.realState)));
    app.demoBank = sanitizeBank(JSON.parse(JSON.stringify(app.realBank)));
    renderHome();
  }
  function exitDemo() {
    endSession();
    app.demo = false; app.demoState = null; app.demoBank = null; app.pendingLevelUp = false;
    renderHome(); showScreen('home');
  }

  // ---------------- reset (two taps, no native dialogs) ----------------
  var resetTimer = 0;
  function onReset() {
    var b = $('resetBtn');
    if (!b.classList.contains('armed')) {
      b.classList.add('armed');
      b.textContent = 'Tap again to erase ' + (app.demo ? 'the demo copy' : 'all progress on this device');
      clearTimeout(resetTimer);
      resetTimer = setTimeout(function () { b.classList.remove('armed'); renderHome(); }, 4000);
      return;
    }
    clearTimeout(resetTimer);
    b.classList.remove('armed');
    if (app.demo) { app.demoState = Game.newState(); app.demoBank = sanitizeBank(null); }
    else {
      app.realState = Game.newState(); if (SCROLL) app.realBank = sanitizeBank(null);
      try { localStorage.removeItem(STORE_KEY); if (SCROLL) localStorage.removeItem(BANK_KEY); } catch (e) { /* ignore */ }
    }
    renderHome();
  }

  // ---------------- wiring ----------------
  function init() {
    renderSoundBtn();
    $('soundBtn').addEventListener('click', function () {
      prefs.sound = !prefs.sound; saveJSON(PREF_KEY, prefs); renderSoundBtn();
      if (prefs.sound) beep(660, 0.08);
    });
    document.querySelectorAll('[data-start]').forEach(function (b) {
      b.addEventListener('click', function () { startSession(b.getAttribute('data-start'), b.getAttribute('data-ex')); });
    });
    $('stats').addEventListener('click', onStatClick);
    $('demoBtn').addEventListener('click', function () { enterDemo(); window.scrollTo(0, 0); });
    $('exitDemoBtn').addEventListener('click', exitDemo);
    $('setupDemoBtn').addEventListener('click', function () {
      var p = app.pending || { kind: 'quest', ex: 'pushup' };
      enterDemo();
      beginLive(p.kind, p.ex, true);
    });
    $('setupBackBtn').addEventListener('click', function () { renderHome(); showScreen('home'); });
    $('allowCamBtn').addEventListener('click', requestCamera);
    $('endBtn').addEventListener('click', onEnd);
    $('earnMoreBtn').addEventListener('click', function () { startSession('quest', app.lastEarnEx || 'pushup'); });
    $('earnedHomeBtn').addEventListener('click', goHome);
    $('switchExBtn').addEventListener('click', switchExercise);
    document.querySelectorAll('[data-sim]').forEach(function (b) {
      b.addEventListener('click', function () { queueSim(b.getAttribute('data-sim')); });
    });
    $('againBtn').addEventListener('click', function () {
      var p = app.lastChallenge || { kind: 'challenge', ex: 'pushup' };
      startSession('challenge', p.ex);
    });
    $('resHomeBtn').addEventListener('click', goHome);
    $('shareBtn').addEventListener('click', shareCard);
    $('modalOk').addEventListener('click', closeModal);
    $('simMissBtn').addEventListener('click', function () {
      if (!app.demo) return;
      Game.simulateMissedDay(app.demoState, today());
      renderHome(); maybeShowDayNotices();
    });
    $('simLevelBtn').addEventListener('click', function () {
      if (!app.demo) return;
      var gained = Game.addXp(app.demoState, 300);
      renderHome();
      if (gained) showLevelUp(); else toastHome('+300 XP (demo)');
    });
    $('resetBtn').addEventListener('click', onReset);
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && !$('modal').hidden) closeModal();
    });
    window.addEventListener('pagehide', function () { stopCamera(); releaseWakeLock(); });
    // Back/forward cache restore after pagehide stopped the camera: the live screen would be a
    // dead black stage, so return to home instead.
    window.addEventListener('pageshow', function (e) {
      if (e.persisted && app.session && !app.session.sim) goHome();
    });
    // The browser drops the wake lock when the tab is hidden; take it again on return.
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible' && app.session && !app.session.sim) requestWakeLock();
    });

    var params = new URLSearchParams(window.location.search);
    if (SCROLL) {
      document.body.classList.add('mode-scroll');
      document.title = 'Earn your scroll - Rep Denied demo';
      $('brandLink').href = 'scroll.html';
      $('ctaLink').href = 'scroll.html#waitlist';
      $('ctaLink').textContent = 'Get the blocker (2027)';
      if ($('privacyLink')) $('privacyLink').href = 'privacy.html?from=scroll';
    }
    if (params.get('demo') === '1') enterDemo();
    renderHome();
    showScreen('home');
    maybeShowDayNotices();
  }

  function toastHome(text) {
    var b = $('simLevelBtn'), old = b.textContent;
    b.textContent = text; b.disabled = true;
    setTimeout(function () { b.textContent = old; b.disabled = false; }, 1200);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
