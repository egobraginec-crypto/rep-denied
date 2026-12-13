/*
 * game.js - pure game layer for Rep Denied (quests, XP, levels, ranks, stats, streak).
 * No DOM and no storage: app.js loads/saves the state object in localStorage.
 * Works in the browser (window.Game) and in node (require('./game.js')).
 * All dates are LOCAL calendar days, keyed 'YYYY-MM-DD'.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Game = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var VERSION = 1;
  var XP_PER_REP = { pushup: 10, squat: 7 };
  var QUEST_BONUS_XP = 100;
  var PENALTY_BONUS_XP = 150;
  var PENALTY_MULTIPLIER = 1.5;       // penalty quest = +50% reps
  var POINTS_PER_LEVEL = 3;
  var MAX_DAYS_KEPT = 90;
  var STATS = ['STR', 'END', 'DIS'];
  var STAT_NAMES = { STR: 'Strength', END: 'Endurance', DIS: 'Discipline' };

  // Original rank ladder (forge theme). Rank = highest entry whose minLevel <= level.
  var RANKS = [
    { minLevel: 1, name: 'Raw Ore' },
    { minLevel: 3, name: 'Rust' },
    { minLevel: 6, name: 'Cast Iron' },
    { minLevel: 10, name: 'Wrought' },
    { minLevel: 15, name: 'Tempered' },
    { minLevel: 21, name: 'Damascus' },
    { minLevel: 30, name: 'Unbroken' }
  ];

  // ---- dates (local time) ----
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function dateKey(d) {
    d = d || new Date();
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }
  function parseKey(key) {
    var p = key.split('-');
    return new Date(+p[0], +p[1] - 1, +p[2], 12, 0, 0); // noon avoids DST edge cases
  }
  function addDays(key, n) {
    var d = parseKey(key);
    return dateKey(new Date(d.getFullYear(), d.getMonth(), d.getDate() + n, 12, 0, 0));
  }

  // ---- levels ----
  function xpToNext(level) { return 150 + 75 * (level - 1); }
  function rankFor(level) {
    var r = RANKS[0];
    for (var i = 0; i < RANKS.length; i++) if (level >= RANKS[i].minLevel) r = RANKS[i];
    return r.name;
  }
  function nextRank(level) {
    for (var i = 0; i < RANKS.length; i++) if (RANKS[i].minLevel > level) return RANKS[i];
    return null;
  }
  function baseQuest(level) {
    return {
      pushup: Math.min(60, 20 + 2 * (level - 1)),
      squat: Math.min(90, 30 + 3 * (level - 1))
    };
  }

  function newState() {
    return {
      v: VERSION,
      level: 1,
      xp: 0,               // xp inside the current level
      totalXp: 0,
      points: 0,           // unspent stat points
      stats: { STR: 1, END: 1, DIS: 1 },
      days: {},            // 'YYYY-MM-DD' -> day record
      totals: { pushup: 0, squat: 0, denied: 0 },
      best: { pushup: 0, squat: 0 } // 60-second challenge bests
    };
  }

  function sanitize(s) {
    // Accept a parsed object from storage; fall back to a fresh state if it is unusable.
    if (!s || typeof s !== 'object' || s.v !== VERSION || typeof s.level !== 'number' || !isFinite(s.level) || s.level < 1 ||
        !s.days || typeof s.days !== 'object') return newState();
    var base = newState();
    Object.keys(base).forEach(function (k) { if (s[k] === undefined) s[k] = base[k]; });
    ['xp', 'totalXp', 'points'].forEach(function (k) { if (typeof s[k] !== 'number' || !isFinite(s[k]) || s[k] < 0) s[k] = base[k]; });
    ['stats', 'totals', 'best'].forEach(function (k) { if (!s[k] || typeof s[k] !== 'object') s[k] = base[k]; });
    STATS.forEach(function (k) { if (typeof s.stats[k] !== 'number') s.stats[k] = 1; });
    Object.keys(base.totals).forEach(function (k) { if (typeof s.totals[k] !== 'number') s.totals[k] = 0; });
    Object.keys(base.best).forEach(function (k) { if (typeof s.best[k] !== 'number') s.best[k] = 0; });
    Object.keys(s.days).forEach(function (k) {
      var d = s.days[k];
      if (!d || typeof d !== 'object' || !d.target || typeof d.target !== 'object' || !d.reps || typeof d.reps !== 'object') delete s.days[k];
    });
    return s;
  }

  // Make sure a record for `today` exists. Returns { day, created, penalty }.
  function ensureDay(state, today) {
    var existing = state.days[today];
    if (existing) return { day: existing, created: false, penalty: existing.penalty };
    var keys = Object.keys(state.days).filter(function (k) { return k < today; });
    // Still a new user until some earlier day has real activity: just opening the app
    // (which creates an empty day record) must not trigger a penalty quest later.
    var isNewUser = keys.every(function (k) {
      var d = state.days[k];
      return !(d && d.reps && (d.reps.pushup || d.reps.squat)) && !(d && d.denied);
    });
    var y = state.days[addDays(today, -1)];
    // Penalty if the user has history and yesterday's quest is not done
    // (missing record = the app was not opened yesterday = not done).
    var penalty = !isNewUser && !(y && y.done);
    var target = baseQuest(state.level);
    if (penalty) {
      target.pushup = Math.ceil(target.pushup * PENALTY_MULTIPLIER);
      target.squat = Math.ceil(target.squat * PENALTY_MULTIPLIER);
    }
    var day = { target: target, reps: { pushup: 0, squat: 0 }, denied: 0, done: false, penalty: penalty, penaltySeen: false };
    state.days[today] = day;
    prune(state);
    return { day: day, created: true, penalty: penalty };
  }

  function prune(state) {
    var keys = Object.keys(state.days).sort();
    while (keys.length > MAX_DAYS_KEPT) delete state.days[keys.shift()];
  }

  function streak(state, today) {
    var k = (state.days[today] && state.days[today].done) ? today : addDays(today, -1);
    var n = 0;
    while (state.days[k] && state.days[k].done) { n++; k = addDays(k, -1); }
    return n;
  }

  function addXp(state, amount) {
    var gained = 0;
    state.xp += amount; state.totalXp += amount;
    while (state.xp >= xpToNext(state.level)) {
      state.xp -= xpToNext(state.level);
      state.level++; gained++;
      state.points += POINTS_PER_LEVEL;
    }
    return gained;
  }

  // Record one rep attempt. Returns what happened, for the UI.
  function recordRep(state, exercise, valid, today) {
    var info = ensureDay(state, today);
    var day = info.day;
    var res = { valid: !!valid, xp: 0, levelsGained: 0, questCompleted: false, exerciseCompleted: false, level: state.level, rankUp: false };
    if (!valid) { day.denied++; state.totals.denied++; return res; }
    var rankBefore = rankFor(state.level);
    var before = day.reps[exercise];
    day.reps[exercise]++;
    state.totals[exercise]++;
    var xp = XP_PER_REP[exercise] || 0;
    if (before < day.target[exercise] && day.reps[exercise] >= day.target[exercise]) res.exerciseCompleted = true;
    if (!day.done && day.reps.pushup >= day.target.pushup && day.reps.squat >= day.target.squat) {
      day.done = true; res.questCompleted = true;
      xp += day.penalty ? PENALTY_BONUS_XP : QUEST_BONUS_XP;
    }
    res.xp = xp;
    res.levelsGained = addXp(state, xp);
    res.level = state.level;
    res.rankUp = rankFor(state.level) !== rankBefore;
    return res;
  }

  function allocate(state, stat) {
    if (STATS.indexOf(stat) < 0 || state.points <= 0) return false;
    state.stats[stat]++; state.points--;
    return true;
  }

  function recordChallenge(state, exercise, valid) {
    var isBest = valid > (state.best[exercise] || 0);
    if (isBest) state.best[exercise] = valid;
    return isBest;
  }

  // Demo-mode helper: pretend the user was active two days ago and skipped yesterday.
  function simulateMissedDay(state, today) {
    delete state.days[today];
    var d2 = addDays(today, -2);
    var t = baseQuest(state.level);
    state.days[d2] = { target: t, reps: { pushup: t.pushup, squat: t.squat }, denied: 0, done: true, penalty: false, penaltySeen: true };
    delete state.days[addDays(today, -1)];
    return ensureDay(state, today);
  }

  return {
    VERSION: VERSION, XP_PER_REP: XP_PER_REP, QUEST_BONUS_XP: QUEST_BONUS_XP, PENALTY_BONUS_XP: PENALTY_BONUS_XP,
    PENALTY_MULTIPLIER: PENALTY_MULTIPLIER, POINTS_PER_LEVEL: POINTS_PER_LEVEL, RANKS: RANKS, STATS: STATS, STAT_NAMES: STAT_NAMES,
    dateKey: dateKey, addDays: addDays, xpToNext: xpToNext, rankFor: rankFor, nextRank: nextRank, baseQuest: baseQuest,
    newState: newState, sanitize: sanitize, ensureDay: ensureDay, streak: streak, recordRep: recordRep,
    allocate: allocate, addXp: addXp, recordChallenge: recordChallenge, simulateMissedDay: simulateMissedDay
  };
});
