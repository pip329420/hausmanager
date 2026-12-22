/*
 * Hausmanager – Frontend.
 * Bewusst ES5 ohne Framework, damit es auch auf alten iPads (iOS 9+) läuft:
 * kein let/const, keine Pfeilfunktionen, kein fetch, keine Template-Strings.
 */
(function () {
  'use strict';

  var VERSION = '0.11.0';
  var REFRESH_MS = 5 * 60 * 1000;
  var LS_CONFIG = 'hm.config';
  var LS_SNAPSHOT = 'hm.snapshot';
  var LS_LIST = 'hm.list'; // zuletzt geöffnete Liste: 'shop' oder 'pack'
  var LS_QUEUE = 'hm.queue'; // Haken, die noch nicht beim Server sind: [{id, done}]
  var LS_THEME = 'hm.theme'; // nur noch zum Aufräumen: die Design-Wahl ist seit 0.8 entfallen (Pflaume Nacht schaltet automatisch)
  var DEV_KEY = 'entwicklung-schluessel-0123456789abcdef'; // nur für den lokalen Mock-Server
  // Nur echte Apps-Script-Web-Apps: So kann der Schlüssel nie an eine fremde Adresse gehen.
  var API_URL_RE = /^https:\/\/script\.google\.com\/(?:a\/[A-Za-z0-9.\-]+\/)?macros\/s\/[A-Za-z0-9_\-]+\/exec$/;
  var MIN_KEY_LENGTH = 32;

  var DAY_NAMES = ['Sonntag', 'Montag', 'Dienstag', 'Mittwoch', 'Donnerstag', 'Freitag', 'Samstag'];
  var DAY_SHORT = ['So', 'Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa'];
  var MONTHS = ['Januar', 'Februar', 'März', 'April', 'Mai', 'Juni', 'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember'];
  // Personenfarben: hell für Flächen (Avatar, Balken), dunkel ("ink") für Punkte und Kanten auf Creme.
  // Gelb gehört keiner Person – es steht nur für "jetzt" und Hinweise.
  // Reihenfolge wie in der Einstellung `personen`: 3. Person Rosa, 4. Person Blau (Wunsch der Familie).
  var AVATAR_COLORS = ['#EE9B5E', '#8FD3B6', '#E58BA0', '#9DB4F0', '#B9C3CC', '#C7A8E8'];
  var MEMBER_INKS = ['#B55F22', '#23845A', '#B4446A', '#3F62C4', '#5F6E7C', '#7A52B3'];

  // ---------------------------------------------------------------- Hilfen (rein, testbar)

  function pad(n) { return n < 10 ? '0' + n : '' + n; }
  function dayKey(d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
  function parseKey(k) { var p = k.split('-'); return new Date(+p[0], +p[1] - 1, +p[2]); }
  function addDaysKey(k, n) { var d = parseKey(k); d.setDate(d.getDate() + n); return dayKey(d); }
  /** Tage von a bis b (b - a), robust gegen Zeitumstellung. */
  function diffDays(a, b) { return Math.round((parseKey(b).getTime() - parseKey(a).getTime()) / 864e5); }
  function hhmm(ms) { var d = new Date(ms); return pad(d.getHours()) + ':' + pad(d.getMinutes()); }

  function isDev() { return location.port === '8787' && /^(localhost|127\.0\.0\.1)$/.test(location.hostname); }
  function validApiUrl(u) { return API_URL_RE.test(String(u || '')) || (u === '/api' && isDev()); }
  /** Nur Links zu Gmail werden als Link angezeigt (kein javascript: o. Ä.). */
  function safeMailLink(u) { return /^https:\/\/mail\.google\.com\/[^\s"'<>]*$/.test(String(u || '')) ? String(u) : ''; }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function longDate(d) { return DAY_NAMES[d.getDay()] + ', ' + d.getDate() + '. ' + MONTHS[d.getMonth()]; }
  function shortDate(key) { var d = parseKey(key); return d.getDate() + '. ' + MONTHS[d.getMonth()].slice(0, 3); }

  /** "Heute", "Morgen", "Freitag", "Mo, 14.12." */
  function relDay(key, today) {
    var n = diffDays(today, key);
    if (n === 0) return 'Heute';
    if (n === 1) return 'Morgen';
    if (n === -1) return 'Gestern';
    var d = parseKey(key);
    if (n > 1 && n < 7) return DAY_NAMES[d.getDay()];
    return DAY_SHORT[d.getDay()] + ', ' + d.getDate() + '.' + (d.getMonth() + 1) + '.';
  }

  function nextWeekday(today, weekday) {
    var d = parseKey(today);
    var add = (weekday - d.getDay() + 7) % 7;
    return addDaysKey(today, add === 0 ? 7 : add);
  }

  /** Termine eines Tages; mehrtägige erscheinen an jedem Tag. Ganztägige zuerst. */
  function eventsOn(events, key) {
    var out = [];
    for (var i = 0; i < events.length; i++) {
      var e = events[i];
      if (e.startDate <= key && e.endDate >= key) out.push(e);
    }
    out.sort(function (a, b) {
      var aa = isAllDayOn(a, key), bb = isAllDayOn(b, key);
      if (aa !== bb) return aa ? -1 : 1;
      return (a.start || 0) - (b.start || 0);
    });
    return out;
  }

  function isAllDayOn(e, key) {
    return e.allDay || (e.startDate < key && e.endDate > key);
  }

  function eventTimeLabel(e, key) {
    if (isAllDayOn(e, key)) return 'ganztags';
    if (e.startDate < key) return 'bis ' + hhmm(e.end);
    return hhmm(e.start);
  }

  /** Nächster Termin mit Uhrzeit, der noch nicht vorbei ist (auch laufende). */
  function nextTimedEvent(events, nowMs) {
    var best = null;
    for (var i = 0; i < events.length; i++) {
      var e = events[i];
      if (e.allDay || e.kind === 'holiday' || e.end <= nowMs) continue;
      if (!best || e.start < best.start) best = e;
    }
    return best;
  }

  function todoBucket(t, today) {
    if (t.done) return 'done';
    if (!t.due) return 'nodate';
    var n = diffDays(today, t.due);
    if (n < 0) return 'overdue';
    if (n === 0) return 'today';
    return 'later';
  }

  /** Gruppiert und sortiert To-dos; who = Personenfilter ('' = alle). */
  function groupTodos(todos, today, who) {
    var g = { overdue: [], today: [], later: [], nodate: [], done: [] };
    for (var i = 0; i < todos.length; i++) {
      var t = todos[i];
      if (t.list) continue; // Packliste gehört nicht zu den To-dos
      if (who && t.who && t.who !== who) continue;
      g[todoBucket(t, today)].push(t);
    }
    // Datum, dann Uhrzeit (ohne Uhrzeit zuerst, wie ganztägig), dann Eingabe-Reihenfolge
    var byDue = function (a, b) {
      if (a.due !== b.due) return a.due < b.due ? -1 : 1;
      var ta = a.time || '', tb = b.time || '';
      if (ta !== tb) return ta < tb ? -1 : 1;
      return a.created - b.created;
    };
    g.overdue.sort(byDue);
    g.today.sort(byDue);
    g.later.sort(byDue);
    g.nodate.sort(function (a, b) { return a.created - b.created; });
    g.done.sort(function (a, b) { return b.doneAt - a.doneAt; });
    return g;
  }

  /** WMO-Wettercode -> Symbol und Text. */
  /**
   * Packliste nach Person: zuerst "Gemeinsam" (ohne Person), dann je Person.
   * In jeder Gruppe erst die offenen, dann die abgehakten Einträge, jeweils in Eingabe-Reihenfolge.
   */
  function groupPack(items, memberList) {
    var order = [''].concat(memberList);
    var groups = [];
    for (var i = 0; i < order.length; i++) groups.push({ who: order[i], label: order[i] || 'Gemeinsam', items: [], open: 0 });
    for (var j = 0; j < items.length; j++) {
      var t = items[j];
      var idx = t.who ? memberList.indexOf(t.who) + 1 : 0;
      var g = groups[idx > 0 ? idx : 0];
      g.items.push(t);
      if (!t.done) g.open++;
    }
    var out = [];
    for (var k = 0; k < groups.length; k++) {
      if (!groups[k].items.length) continue;
      groups[k].items.sort(function (a, b) { return a.done !== b.done ? (a.done ? 1 : -1) : a.created - b.created; });
      out.push(groups[k]);
    }
    return out;
  }

  // ---------------------------------------------------------------- Einkauf (rein, testbar)

  /** Kategorien in Laufreihenfolge im Supermarkt: [Schlüssel, Name, Symbol]. */
  var SHOP_CATS = [
    ['obst', 'Obst & Gemüse', 'apple'], ['brot', 'Brot & Backwaren', 'bread'], ['milch', 'Milch, Käse & Eier', 'milk'],
    ['fleisch', 'Fleisch & Fisch', 'fish'], ['vorrat', 'Vorrat', 'jar'], ['getraenke', 'Getränke', 'bottle'],
    ['tk', 'Tiefkühl', 'snowflake'], ['suess', 'Süßes & Snacks', 'cookie'], ['haushalt', 'Haushalt & Drogerie', 'spray'],
    ['kind', 'Baby & Kind', 'babybottle'], ['sonst', 'Sonstiges', 'bag']
  ];
  /** Startausstattung; wird nur auf Wunsch übernommen und ist danach frei änderbar. */
  var SHOP_STARTER = {
    obst: 'Äpfel, Bananen, Trauben, Zitronen, Tomaten, Gurke, Paprika, Karotten, Zucchini, Brokkoli, Salat, Zwiebeln, Knoblauch, Kartoffeln',
    brot: 'Brot, Brötchen, Toast, Knäckebrot',
    milch: 'Milch, Butter, Joghurt, Quark, Sahne, Käse, Frischkäse, Eier',
    fleisch: 'Hähnchen, Hackfleisch, Aufschnitt, Lachs',
    vorrat: 'Nudeln, Reis, Haferflocken, Müsli, Mehl, Zucker, Salz, Öl, Tomatensoße, Kaffee, Tee, Marmelade',
    getraenke: 'Wasser, Apfelsaft, Orangensaft',
    tk: 'Erbsen, Spinat, Fischstäbchen, Pizza, Eis',
    suess: 'Kekse, Schokolade, Reiswaffeln, Salzstangen',
    haushalt: 'Klopapier, Küchenrolle, Spülmittel, Spülmaschinentabs, Waschmittel, Müllbeutel, Zahnpasta, Duschgel, Shampoo',
    kind: 'Windeln, Feuchttücher, Quetschies'
  };
  function shopNorm(s) { return String(s || '').toLowerCase().replace(/\s+/g, ' ').replace(/^\s+|\s+$/g, ''); }
  function shopCatIndex(key) {
    for (var i = 0; i < SHOP_CATS.length; i++) if (SHOP_CATS[i][0] === key) return i;
    return SHOP_CATS.length - 1; // unbekannt = Sonstiges
  }
  function shopStarterItems() {
    var out = [];
    for (var i = 0; i < SHOP_CATS.length; i++) {
      var list = SHOP_STARTER[SHOP_CATS[i][0]];
      if (!list) continue;
      var names = list.split(', ');
      for (var j = 0; j < names.length; j++) out.push({ title: names[j], cat: SHOP_CATS[i][0] });
    }
    return out;
  }
  /** Artikel mit genau diesem Namen (Groß/klein egal) oder null. */
  function shopFind(items, title) {
    var n = shopNorm(title);
    for (var i = 0; i < items.length; i++) if (shopNorm(items[i].title) === n) return items[i];
    return null;
  }
  /** Kategorie für einen neuen Artikel: aus der Startausstattung ("Bio-Milch" -> milch), sonst ''. */
  function shopGuessCat(title) {
    var n = shopNorm(title);
    if (!n) return '';
    var best = '', bestLen = 0;
    for (var k in SHOP_STARTER) {
      if (!SHOP_STARTER.hasOwnProperty(k)) continue;
      var names = SHOP_STARTER[k].toLowerCase().split(', ');
      for (var i = 0; i < names.length; i++) {
        var w = names[i];
        // "milch" in "hafermilch", "äpfel" in "äpfel rot"; kurze Wörter nur als ganzes Wort
        if (n === w || (w.length >= 4 && n.indexOf(w) >= 0) || (w.length >= 4 && w.indexOf(n) === 0 && n.length >= 4)) {
          if (w.length > bestLen) { best = k; bestLen = w.length; }
        }
      }
    }
    return best;
  }
  /**
   * Einkauf aufbereiten. items: Einträge mit list 'shop' (done = gerade nicht auf der Liste).
   * query filtert nach Namensteil. Rückgabe: { need: [...], cats: [{key, label, icon, items}] }
   * need nach Kategorie (Laufreihenfolge), dann Name; in den Kategorien alphabetisch.
   */
  function groupShop(items, query) {
    var q = shopNorm(query);
    var cats = [];
    for (var i = 0; i < SHOP_CATS.length; i++) cats.push({ key: SHOP_CATS[i][0], label: SHOP_CATS[i][1], icon: SHOP_CATS[i][2], items: [] });
    var need = [];
    for (var j = 0; j < items.length; j++) {
      var t = items[j];
      if (q && shopNorm(t.title).indexOf(q) < 0) continue;
      cats[shopCatIndex(t.cat)].items.push(t);
      if (!t.done) need.push(t);
    }
    var byName = function (a, b) { return a.title.localeCompare ? a.title.localeCompare(b.title, 'de') : (a.title < b.title ? -1 : 1); };
    need.sort(function (a, b) { return shopCatIndex(a.cat) - shopCatIndex(b.cat) || byName(a, b); });
    var out = [];
    for (var k = 0; k < cats.length; k++) {
      if (!cats[k].items.length) continue;
      cats[k].items.sort(byName);
      cats[k].need = cats[k].items.filter(function (t) { return !t.done; });
      out.push(cats[k]);
    }
    return { need: need, cats: out };
  }

  /**
   * Termine mit Uhrzeit eines Tages für die Tagesleiste: Lage in Prozent und Spur.
   * Überlappende Termine landen in getrennten Spuren (untereinander).
   * Rückgabe: { items: [{ e, left, width, lane }], lanes: Anzahl }
   */
  function dayLanes(events, key, startH, endH, minPct, labelPct, maxLanes) {
    var d = parseKey(key);
    var t0 = new Date(d.getFullYear(), d.getMonth(), d.getDate(), startH).getTime();
    var t1 = new Date(d.getFullYear(), d.getMonth(), d.getDate(), endH).getTime();
    var list = eventsOn(events, key);
    var timed = [];
    for (var i = 0; i < list.length; i++) if (!list[i].allDay) timed.push(list[i]);
    timed.sort(function (a, b) { return a.start - b.start; });
    var laneEnd = [];  // Ende des Balkens je Spur
    var labelEnd = []; // Ende der Beschriftung je Spur (mindestens labelPct breit)
    var maxL = maxLanes || 99;
    var items = [];
    for (var j = 0; j < timed.length; j++) {
      var e = timed[j];
      var s = Math.max(e.start, t0);
      var en = Math.min(e.end, t1);
      if (en < s) en = s;
      // Kurze Termine bekommen eine Mindestbreite, damit Uhrzeit und Titel lesbar bleiben
      var minMs = (t1 - t0) * (minPct || 0) / 100;
      var vs = s, ve = Math.max(en, s + minMs);
      if (ve > t1) { vs = Math.max(t0, t1 - (ve - vs)); ve = t1; }
      // Bevorzugt eine Spur, in der die Beschriftung des Vorgängers Platz hat (auch eine neue, solange maxLanes reicht);
      // sonst die erste Spur, in der wenigstens der Balken frei ist.
      var lane = -1, l;
      for (l = 0; l < maxL && lane < 0; l++) if (l >= laneEnd.length || labelEnd[l] <= vs) lane = l;
      if (lane < 0) { lane = 0; while (lane < laneEnd.length && laneEnd[lane] > vs) lane++; }
      laneEnd[lane] = Math.max(ve, vs + 1);
      labelEnd[lane] = Math.max(laneEnd[lane], vs + (t1 - t0) * (labelPct || 0) / 100);
      items.push({ e: e, left: (vs - t0) / (t1 - t0) * 100, width: (ve - vs) / (t1 - t0) * 100, lane: lane });
    }
    return { items: items, lanes: laneEnd.length };
  }

  /** Stundenbereich der Tagesleiste: mindestens 7 bis 21 Uhr, erweitert für frühe oder späte Termine. */
  function dayRange(events, key) {
    var d = parseKey(key);
    var base = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    var lo = 7, hi = 21;
    var list = eventsOn(events, key);
    for (var i = 0; i < list.length; i++) {
      var e = list[i];
      if (e.allDay) continue;
      var sh = Math.floor((Math.max(e.start, base) - base) / 36e5);
      var eh = Math.ceil((Math.min(e.end, base + 864e5) - base) / 36e5);
      if (sh < lo) lo = Math.max(0, sh);
      if (eh > hi) hi = Math.min(24, eh);
    }
    return { start: lo, end: hi };
  }

  function weatherInfo(code, night) {
    if (code === 0) return { icon: night ? 'moon' : 'sun', text: 'Klar' };
    if (code === 1 || code === 2) return { icon: night ? 'moon' : 'partly', text: code === 1 ? 'Überwiegend klar' : 'Leicht bewölkt' };
    if (code === 3) return { icon: 'cloud', text: 'Bedeckt' };
    if (code === 45 || code === 48) return { icon: 'fog', text: 'Nebel' };
    if (code >= 51 && code <= 57) return { icon: 'rain', text: 'Nieselregen' };
    if ((code >= 61 && code <= 67) || (code >= 80 && code <= 82)) return { icon: 'rain', text: 'Regen' };
    if ((code >= 71 && code <= 77) || code === 85 || code === 86) return { icon: 'snow', text: 'Schnee' };
    if (code >= 95) return { icon: 'storm', text: 'Gewitter' };
    return { icon: 'cloud', text: '' };
  }

  function isNight(w, date) {
    if (!w || !w.sunrise || !w.sunset) return false;
    var hm = pad(date.getHours()) + ':' + pad(date.getMinutes());
    return hm < w.sunrise || hm >= w.sunset;
  }

  function plural(n, one, many) { return n + ' ' + (n === 1 ? one : many); }

  // ---------------------------------------------------------------- Wer macht was (rein, testbar)

  var WORD = 'a-zäöüß0-9';

  function reEscape(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

  /** Ein Suchmuster pro Person aus Name und Kürzeln; nur ganze Wörter ("Maxi" ist nicht "Max"). */
  function buildMatchers(memberList, aliases) {
    var out = [];
    aliases = aliases || {};
    for (var i = 0; i < memberList.length; i++) {
      var name = memberList[i];
      var words = [name].concat(aliases[name] || []);
      var parts = [];
      for (var j = 0; j < words.length; j++) if (words[j]) parts.push(reEscape(words[j].toLowerCase()));
      out.push({ name: name, re: new RegExp('(^|[^' + WORD + '])(' + parts.join('|') + ')(?![' + WORD + '])') });
    }
    return out;
  }

  /** Namen der Personen, die im Titel oder in der Notiz eines Termins vorkommen. */
  function eventPeople(e, matchers) {
    if (e.kind === 'holiday') return [];
    var text = ((e.title || '') + '\n' + (e.note || '')).toLowerCase();
    var out = [];
    for (var i = 0; i < matchers.length; i++) if (matchers[i].re.test(text)) out.push(matchers[i].name);
    return out;
  }

  /** Titel ohne die Namen der Personen ("Max Büro" -> "Büro", "Max & Eva: Elternabend" -> "Elternabend"). */
  function stripNames(title, matchers) {
    var t = String(title || '');
    for (var i = 0; i < matchers.length; i++) {
      var re = new RegExp(matchers[i].re.source, 'gi');
      t = t.replace(re, '$1');
    }
    t = t.replace(/^[\s:,\-–·&+]+|[\s:,\-–·&+]+$/g, '').replace(/\s{2,}/g, ' ');
    if (/^(und|and)\s/i.test(t)) t = t.replace(/^(und|and)\s+/i, '');
    return t || String(title || '');
  }

  var STATUS_RULES = [
    [/home\s*-?\s*office|(^|[^a-zäöüß])ho(?![a-zäöüß])|mobil(es)?\s+arbeiten/, 'Homeoffice', 'home'],
    [/büro|office/, 'Büro', 'briefcase'],
    [/urlaub|ferien|elternzeit|(^|[^a-zäöüß])frei(?![a-zäöüß])/, 'Frei', 'sun'],
    [/krank/, 'Krank', 'health'],
    [/dienstreise|geschäftsreise|unterwegs|(^|[^a-zäöüß])reise(?![a-zäöüß])/, 'Unterwegs', 'car']
  ];

  /** Ganztägiger Eintrag -> Status {label, icon}. */
  function statusFor(text) {
    var t = String(text || '').toLowerCase();
    for (var i = 0; i < STATUS_RULES.length; i++) {
      if (STATUS_RULES[i][0].test(t)) return { label: STATUS_RULES[i][1], icon: STATUS_RULES[i][2] };
    }
    return { label: text, icon: 'calendar' };
  }

  /** "bring" (bringt/bringen), "pick" (holt/abholen) oder "". "Abholung Paket" zählt nicht. */
  function dutyFor(title) {
    var t = String(title || '').toLowerCase();
    if (/bringen|(^|[^a-zäöüß])bringt(?![a-zäöüß])/.test(t)) return 'bring';
    if (/abholen|(^|[^a-zäöüß])holt(?![a-zäöüß])/.test(t)) return 'pick';
    return '';
  }

  /**
   * Pro Person: Status (ganztägig), Termine mit Uhrzeit und Bring-/Abholdienste für einen Tag.
   * @return [{name, status:[{label,icon}], items:[{time,title,start,end}], duties:[{kind,time}]}]
   */
  function peopleDay(events, memberList, aliases, key) {
    var matchers = buildMatchers(memberList, aliases);
    var byName = {};
    var out = [];
    for (var i = 0; i < memberList.length; i++) {
      byName[memberList[i]] = { name: memberList[i], status: [], items: [], duties: [] };
      out.push(byName[memberList[i]]);
    }
    var list = eventsOn(events, key);
    for (var j = 0; j < list.length; j++) {
      var e = list[j];
      var names = eventPeople(e, matchers);
      if (!names.length) continue;
      var title = stripNames(e.title, matchers);
      var duty = dutyFor(e.title);
      var allDay = isAllDayOn(e, key);
      for (var k = 0; k < names.length; k++) {
        var p = byName[names[k]];
        if (duty) p.duties.push({ kind: duty, time: allDay ? '' : eventTimeLabel(e, key) });
        if (allDay) {
          var st = statusFor(title);
          var dup = false;
          for (var x = 0; x < p.status.length; x++) if (p.status[x].label === st.label) dup = true;
          if (!dup && !duty) p.status.push(st);
        } else if (!duty) {
          p.items.push({ time: eventTimeLabel(e, key), title: title, start: e.start, end: e.end });
        }
      }
    }
    return out;
  }

  // ---------------------------------------------------------------- Regeln für den Eingang (rein, testbar)

  var MONTH_RE = 'januar|jan|februar|feb|märz|maerz|mär|april|apr|mai|juni|jun|juli|jul|august|aug|september|sept|sep|oktober|okt|november|nov|dezember|dez';
  var MONTH_IDX = { jan: 0, feb: 1, 'mär': 2, mae: 2, apr: 3, mai: 4, jun: 5, jul: 6, aug: 7, sep: 8, okt: 9, nov: 10, dez: 11 };
  var WEEKDAY_RE = /(^|[^a-zäöüß])(sonntag|montag|dienstag|mittwoch|donnerstag|freitag|samstag)(?![a-zäöüß])/;
  var WEEKDAYS = ['sonntag', 'montag', 'dienstag', 'mittwoch', 'donnerstag', 'freitag', 'samstag'];

  function validYmd(y, m, d) {
    var x = new Date(y, m, d);
    return x.getFullYear() === y && x.getMonth() === m && x.getDate() === d;
  }

  /** Ohne Jahresangabe: dieses Jahr, außer der Tag liegt mehr als 14 Tage zurück, dann nächstes Jahr. */
  function withYear(m, d, ref) {
    var y = ref.getFullYear();
    if (!validYmd(y, m, d)) return '';
    if (new Date(y, m, d).getTime() < ref.getTime() - 14 * 864e5) y++;
    return validYmd(y, m, d) ? dayKey(new Date(y, m, d)) : '';
  }

  /** Sucht ein Datum im Text; relativ zum Empfangszeitpunkt. Gibt "yyyy-mm-dd" oder "" zurück. */
  function findDate(text, receivedMs) {
    var t = String(text || '').toLowerCase();
    var ref = new Date(receivedMs);
    var refKey = dayKey(ref);
    var m;

    // 12.12. / 12.12.2026 / 12.12.26 (nicht 16.30 Uhr)
    var num = /(^|[^\d.])(\d{1,2})\.(\d{1,2})\.(\d{4}|\d{2})?(?!\d)/g;
    while ((m = num.exec(t))) {
      var d1 = +m[2], mo1 = +m[3] - 1;
      if (mo1 < 0 || mo1 > 11) continue;
      if (m[4]) {
        var y1 = m[4].length === 2 ? 2000 + +m[4] : +m[4];
        if (validYmd(y1, mo1, d1)) return dayKey(new Date(y1, mo1, d1));
      } else {
        var k1 = withYear(mo1, d1, ref);
        if (k1) return k1;
      }
    }

    // 7. Januar / 7 Jan. 2027
    var named = new RegExp('(^|[^\\d])(\\d{1,2})\\.?\\s*(' + MONTH_RE + ')\\.?(?:\\s+(\\d{4}))?(?![a-zäöüß])', 'g');
    while ((m = named.exec(t))) {
      var key3 = m[3].slice(0, 3);
      var mo2 = MONTH_IDX[key3 === 'mae' ? 'mae' : key3];
      if (mo2 === undefined) continue;
      if (m[4]) { if (validYmd(+m[4], mo2, +m[2])) return dayKey(new Date(+m[4], mo2, +m[2])); }
      else { var k2 = withYear(mo2, +m[2], ref); if (k2) return k2; }
    }

    // heute / morgen / übermorgen ("Guten Morgen" zählt nicht)
    m = t.match(/(^|[^a-zäöüß])(übermorgen|morgen|heute)(?![a-zäöüß])/);
    if (m && !(m[2] === 'morgen' && /guten\s*$/.test(t.slice(0, m.index + m[1].length)))) {
      return addDaysKey(refKey, m[2] === 'heute' ? 0 : m[2] === 'morgen' ? 1 : 2);
    }

    // am/bis Freitag (nicht "freitags")
    m = t.match(WEEKDAY_RE);
    if (m) {
      var target = WEEKDAYS.indexOf(m[2]);
      var add = (target - ref.getDay() + 7) % 7;
      var before = t.slice(Math.max(0, m.index - 14), m.index + m[1].length);
      if (add === 0 && /nächste[nm]?\s*$/.test(before)) add = 7;
      return addDaysKey(refKey, add);
    }
    return '';
  }

  /**
   * Sucht eine Startzeit im Text: "um 9.40 Uhr", "14:30", "ab 14 Uhr". Gibt "HH:MM" oder "" zurück.
   * Fristen ("bis 12 Uhr", "spätestens 10 Uhr") und Datumsangaben ("15.01.") zählen nicht.
   */
  function findTime(text) {
    var t = String(text || '').toLowerCase();
    var re = /(^|[^\d.:])(\d{1,2})(?:([:.])(\d{2}))?(\s*uhr)?(?![\d])/g;
    var m;
    while ((m = re.exec(t))) {
      var h = +m[2], mi = m[4] ? +m[4] : 0, sep = m[3], uhr = !!m[5];
      if (!sep && !uhr) continue;
      var after = t.charAt(m.index + m[0].length);
      var before = t.slice(Math.max(0, m.index - 16), m.index + m[1].length);
      if (sep === '.' && !uhr && (after === '.' || !/(um|ab|gegen|von)\s*$/.test(before))) continue;
      if (/(bis|spätestens|bis spätestens)\s*(zum\s*)?$/.test(before)) continue;
      if (h > 23 || mi > 59) continue;
      return pad(h) + ':' + pad(mi);
    }
    return '';
  }

  // Wörter, die in fast jedem Familientermin vorkommen und darum nichts über Gleichheit sagen
  var SIMILAR_STOP = /^(kita|krippe|kindergarten|kinderarzt|praxis|termin|termine|heute|morgen|übermorgen|bitte|alle|eltern|kinder|kind|nicht|eine|einen|einem|einer|dieser|diese|dieses|wird|werden|sind|haben|findet|statt|wieder|gruppe|gruppenraum|abholen|bringen|bringt|holt|montag|dienstag|mittwoch|donnerstag|freitag|samstag|sonntag|januar|februar|märz|april|juni|juli|august|september|oktober|november|dezember|erinnerung|info|hinweis|liebe|lieben|euch|ihre|ihren|unser|unsere|nächste|nächsten|woche)$/;
  function similarWords(title, ms) {
    var t = (ms && ms.length ? stripNames(title, ms) : String(title || '')).toLowerCase();
    var parts = t.split(/[^a-zäöüß]+/);
    var out = [];
    for (var i = 0; i < parts.length; i++) if (parts[i].length >= 4 && !SIMILAR_STOP.test(parts[i]) && out.indexOf(parts[i]) < 0) out.push(parts[i]);
    return out;
  }
  /**
   * Termine im Kalender, die dem geplanten wohl entsprechen (Dubletten-Warnung bei "Als Termin").
   * Treffer: gemeinsames aussagekräftiges Wort im Titel (auch an anderem Tag, z. B. falsch erkanntes Datum)
   * oder derselbe Tag mit derselben Uhrzeit. Gesucht wird von gestern bis 90 Tage voraus; höchstens 2 Treffer.
   */
  function similarEvents(events, title, due, time, today, ms) {
    var words = similarWords(title, ms);
    var from = addDaysKey(today, -1), to = addDaysKey(today, 90);
    var hits = [];
    for (var i = 0; i < (events || []).length; i++) {
      var e = events[i];
      if (e.kind === 'holiday' || e.endDate < from || e.startDate > to) continue;
      var ew = similarWords(e.title, ms);
      var shared = 0;
      for (var j = 0; j < ew.length; j++) {
        for (var k = 0; k < words.length; k++) {
          // gleicher Wortanfang reicht ("Elternabend" ~ "Elternabends", "Vorsorge" ~ "Vorsorgeuntersuchung")
          var a = ew[j], b = words[k], n = Math.min(a.length, b.length, 8);
          if (n >= 5 ? a.slice(0, n) === b.slice(0, n) : a === b) { shared++; break; }
        }
      }
      var sameDay = !!due && e.startDate <= due && e.endDate >= due;
      var sameTime = sameDay && !!time && !e.allDay && hhmm(e.start) === time;
      if (!shared && !sameTime) continue;
      hits.push({ e: e, score: shared * 2 + (sameDay ? 3 : 0) + (sameTime ? 2 : 0), dist: Math.abs(diffDays(due || today, e.startDate)) });
    }
    hits.sort(function (x, y) { return y.score - x.score || x.dist - y.dist || x.e.start - y.e.start; });
    var out = [];
    for (var h = 0; h < hits.length && h < 2; h++) out.push(hits[h].e);
    return out;
  }

  /** Vorschlag für den Termin-Titel: kurz, ohne "Erinnerung:", vor "am 15.01." abgeschnitten. */
  function eventTitleFor(it) {
    var base = String(it.text || '').replace(/^\s+|\s+$/g, '');
    if (!base || it.source === 'mail') base = String(it.title || '');
    base = base.split('\n')[0]
      .replace(/^(erinnerung|hinweis|info|achtung)\s*:\s*/i, '')
      .replace(/\s+(am|um|ab|vom|bis)\s+(\d|heute|morgen|übermorgen|nächste|montag|dienstag|mittwoch|donnerstag|freitag|samstag|sonntag).*$/i, '')
      .replace(/[\s.:!,;–-]+$/, '');
    if (base.length > 60) base = base.slice(0, 57) + '…';
    var label = { kita: 'Kita', arzt: 'Kinderarzt' }[it.source];
    if (label && base.toLowerCase().indexOf(label.toLowerCase()) < 0) base = label + ': ' + base;
    return base;
  }

  /** Auswertung eines Eingangs-Eintrags für die Anzeige. */
  function analyzeInbox(it) {
    var all = (it.title || '') + '\n' + (it.text || '');
    var lower = all.toLowerCase();
    var due = findDate(all, it.time || Date.now());
    return {
      due: due,
      action: /(mitbring|mitgeb|abgeb|unterschreib|anmeld|rückmeld|zurückmeld|bezahl|überweis|nicht vergessen|bitte|frist|bis zum|bis spätestens)/.test(lower),
      closure: /(geschlossen|schließ|schliess|seminartag|teamtag|konzeptionstag|fortbildungstag|streik|bleibt zu|notbetreuung|verkürzt)/.test(lower),
      needsApp: it.source === 'kita' && !due,
      time: findTime(all)
    };
  }

  /** Vorschlag für den To-do-Titel: Nachrichtentext, sonst Titel; erste Zeile, max. 120 Zeichen. */
  function todoTitleFor(it) {
    var base = String(it.text || '').replace(/^\s+|\s+$/g, '') || String(it.title || '');
    if (it.source === 'mail' && it.title) base = it.title;
    base = base.split('\n')[0];
    return base.length > 120 ? base.slice(0, 117) + '…' : base;
  }

  /** "gerade eben", "vor 5 Min.", "heute 14:05", "gestern 18:30", "Mo, 30.11. 18:30" */
  function relTime(ms, nowMs) {
    var diff = nowMs - ms;
    if (diff < 60000) return 'gerade eben';
    if (diff < 3600000) return 'vor ' + Math.floor(diff / 60000) + ' Min.';
    var d = new Date(ms);
    var n = diffDays(dayKey(d), dayKey(new Date(nowMs)));
    if (n === 0) return 'heute ' + hhmm(ms);
    if (n === 1) return 'gestern ' + hhmm(ms);
    return DAY_SHORT[d.getDay()] + ', ' + d.getDate() + '.' + (d.getMonth() + 1) + '. ' + hhmm(ms);
  }

  var SOURCES = {
    kita: { label: 'Kita', icon: 'kita', cls: 'yellow' },
    arzt: { label: 'Kinderarzt', icon: 'health', cls: 'green' },
    mail: { label: 'E-Mail', icon: 'mail', cls: 'blue' },
    sonstiges: { label: 'Hinweis', icon: 'bell', cls: 'grey' }
  };
  function sourceMeta(s) { return SOURCES[s] || SOURCES.sonstiges; }

  // ---------------------------------------------------------------- Symbole

  var ICON_PATHS = {
    sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M2.5 12h2M19.5 12h2M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4"/>',
    moon: '<path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z"/>',
    partly: '<path d="M8 2.5V4M2.5 8H4M4.1 4.1l1 1M11.9 4.1l-1 1"/><path d="M5.2 10.6a3.2 3.2 0 0 1 5.9-2.4"/><path d="M9 20h8.5a3.5 3.5 0 0 0 .4-7 5 5 0 0 0-9.6 1.2A3 3 0 0 0 9 20z"/>',
    cloud: '<path d="M7 18.5h10a4 4 0 0 0 .5-7.97A6 6 0 0 0 6.1 11.5 3.5 3.5 0 0 0 7 18.5z"/>',
    rain: '<path d="M7 14h10a4 4 0 0 0 .5-7.97A6 6 0 0 0 6.1 7 3.5 3.5 0 0 0 7 14z"/><path d="M8.5 17l-1 3M12.5 17l-1 3M16.5 17l-1 3"/>',
    snow: '<path d="M7 14h10a4 4 0 0 0 .5-7.97A6 6 0 0 0 6.1 7 3.5 3.5 0 0 0 7 14z"/><path d="M8 18h.01M12 18h.01M16 18h.01M10 21h.01M14 21h.01"/>',
    fog: '<path d="M4 9h16M3 13h18M5 17h14"/>',
    storm: '<path d="M7 14h10a4 4 0 0 0 .5-7.97A6 6 0 0 0 6.1 7 3.5 3.5 0 0 0 7 14z"/><path d="M12.5 14l-2 4h3.5l-2 4"/>',
    calendar: '<rect x="3.5" y="5" width="17" height="15" rx="3"/><path d="M3.5 10h17M8 3v4M16 3v4"/>',
    list: '<path d="M9.5 6h10.5M9.5 12h10.5M9.5 18h10.5"/><path d="M4.5 6h.01M4.5 12h.01M4.5 18h.01"/>',
    gear: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
    home: '<path d="M3.5 11L12 4l8.5 7"/><path d="M5.5 9.5V20h13V9.5"/><path d="M10 20v-5h4v5"/>',
    check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    refresh: '<path d="M20 11a8 8 0 0 0-14.3-4.3L4 9"/><path d="M4 4v5h5"/><path d="M4 13a8 8 0 0 0 14.3 4.3L20 15"/><path d="M20 20v-5h-5"/>',
    trash: '<path d="M4 7h16M9.5 7V4.5h5V7M6.5 7l1 13h9l1-13"/>',
    pencil: '<path d="M4 20h4L19 9l-4-4L4 16v4z"/><path d="M13.5 6.5l4 4"/>',
    download: '<path d="M12 3.5v11.5M7 10.5l5 5 5-5M4.5 20h15"/>',
    pin: '<path d="M12 21s-7-6.2-7-11.5a7 7 0 0 1 14 0C19 14.8 12 21 12 21z"/><circle cx="12" cy="9.5" r="2.5"/>',
    clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
    star: '<path d="M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8L12 16.8l-5.2 2.8 1-5.8-4.3-4.1 5.9-.9z"/>',
    close: '<path d="M6 6l12 12M18 6L6 18"/>',
    cloudOff: '<path d="M3 3l18 18"/><path d="M8.5 6.3A6 6 0 0 1 17.5 10.5 4 4 0 0 1 20 17M17 18.5H7a3.5 3.5 0 0 1-.9-6.9 6 6 0 0 1 .4-1.6"/>',
    inbox: '<path d="M3.5 13.5l2.6-7.2A2 2 0 0 1 8 5h8a2 2 0 0 1 1.9 1.3l2.6 7.2V18a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/><path d="M3.5 13.5h5l1.5 2.5h4l1.5-2.5h5"/>',
    mail: '<rect x="3.5" y="5.5" width="17" height="13" rx="2.5"/><path d="M4 7l8 6 8-6"/>',
    kita: '<circle cx="12" cy="12" r="8.5"/><path d="M8.5 14a4 4 0 0 0 7 0"/><path d="M9.5 10h.01M14.5 10h.01"/>',
    health: '<path d="M12 20s-7.5-4.6-7.5-10.2A4.3 4.3 0 0 1 12 7a4.3 4.3 0 0 1 7.5 2.8C19.5 15.4 12 20 12 20z"/><path d="M7 12h2.5l1.5-2.5 2 5 1.5-2.5H17"/>',
    bell: '<path d="M6 16v-5a6 6 0 0 1 12 0v5l1.5 2h-15z"/><path d="M10 20.5a2 2 0 0 0 4 0"/>',
    external: '<path d="M14 4.5h5.5V10M19.5 4.5L11 13"/><path d="M18 14v4.5a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 4 18.5v-11A1.5 1.5 0 0 1 5.5 6H10"/>',
    briefcase: '<rect x="3.5" y="7" width="17" height="12.5" rx="2.5"/><path d="M9 7V5.5A1.5 1.5 0 0 1 10.5 4h3A1.5 1.5 0 0 1 15 5.5V7M3.5 12.5h17"/>',
    car: '<path d="M5 16.5V12l1.8-4.2A1.5 1.5 0 0 1 8.2 7h7.6a1.5 1.5 0 0 1 1.4.8L19 12v4.5"/><path d="M4 12h16v4.5H4z"/><path d="M7 19v-2.5M17 19v-2.5"/>',
    bring: '<path d="M4 12h15M13 6l6 6-6 6"/>',
    pick: '<path d="M20 12H5M11 6l-6 6 6 6"/>',
    arrowNext: '<path d="M9 6l6 6-6 6"/>',
    apple: '<path d="M12 7.5c-1.6-1.2-5.5-1.4-6.6 2.2-1 3.3.9 8.8 3.6 9.8 1.2.4 2-.3 3-.3s1.8.7 3 .3c2.7-1 4.6-6.5 3.6-9.8C17.5 6.1 13.6 6.3 12 7.5z"/><path d="M12 7.5c0-2 .8-3.5 2.5-4.5"/>',
    bread: '<path d="M6 11.5a3.5 3.5 0 0 1 1.5-7h9a3.5 3.5 0 0 1 1.5 7V19a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 6 19z"/><path d="M10 8.5l-1 2M14.5 8.5l-1 2"/>',
    milk: '<path d="M8.5 3.5h7v3l2.5 3.5v10a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V10l2.5-3.5z"/><path d="M6 10h12M8.5 6.5h7"/>',
    fish: '<path d="M3.5 12c3-4.5 9-6 13.5-1.5L20.5 8v8L17 13.5C12.5 18 6.5 16.5 3.5 12z"/><path d="M8 11.2h.01"/>',
    jar: '<rect x="6" y="8" width="12" height="12.5" rx="2.5"/><path d="M7.5 4h9v4h-9z"/><path d="M6 12.5h12"/>',
    bottle: '<path d="M10 3.5h4V7l1.5 2.5v10a1.5 1.5 0 0 1-1.5 1.5h-4a1.5 1.5 0 0 1-1.5-1.5v-10L10 7z"/><path d="M8.5 13h7"/>',
    snowflake: '<path d="M12 3v18M4.2 7.5l15.6 9M4.2 16.5l15.6-9"/><path d="M9.5 4.5L12 6.5l2.5-2M9.5 19.5l2.5-2 2.5 2"/>',
    cookie: '<circle cx="12" cy="12" r="8.5"/><path d="M9 9.5h.01M14.5 8.5h.01M15 14.5h.01M9.5 15h.01M12 12h.01"/>',
    spray: '<path d="M8.5 9h5l1.5 2.5v8a1.5 1.5 0 0 1-1.5 1.5h-5A1.5 1.5 0 0 1 7 19.5v-8z"/><path d="M10 9V5.5h3.5L17 4v4l-3.5-1.5"/>',
    babybottle: '<path d="M9 9.5h6v9.5a2 2 0 0 1-2 2h-2a2 2 0 0 1-2-2z"/><path d="M10 9.5V8a2 2 0 0 1 4 0v1.5M12 6V3.5M9 13.5h2.5M9 16.5h2.5"/>',
    bag: '<path d="M5.5 8h13l-1 12.5h-11z"/><path d="M9 10.5V6.5a3 3 0 0 1 6 0v4"/>',
    suitcase: '<rect x="5.5" y="7" width="13" height="12.5" rx="2.5"/><path d="M9.5 7V4.5h5V7M9.5 10.5v5.5M14.5 10.5v5.5"/><path d="M8.5 21.8h.01M15.5 21.8h.01"/>'
  };

  function icon(name, cls) {
    return '<svg class="ic' + (cls ? ' ' + cls : '') + '" viewBox="0 0 24 24" aria-hidden="true">' + (ICON_PATHS[name] || '') + '</svg>';
  }

  // ---------------------------------------------------------------- Speicher

  function lsGet(k) { try { return JSON.parse(window.localStorage.getItem(k)); } catch (e) { return null; } }
  function lsSet(k, v) { try { window.localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* privater Modus */ } }

  function getConfig() {
    var c = lsGet(LS_CONFIG);
    if (c && c.url && c.key && validApiUrl(c.url)) return c;
    if (isDev()) return { url: '/api', key: DEV_KEY }; // lokaler Mock-Server
    return null;
  }

  // ---------------------------------------------------------------- API

  var ERRORS = {
    network: 'Keine Verbindung',
    timeout: 'Zeitüberschreitung',
    unauthorized: 'Schlüssel ist falsch',
    bad_response: 'Unerwartete Antwort vom Server',
    not_configured: 'Noch nicht eingerichtet',
    not_set_up: 'Im Sheet zuerst setup() ausführen',
    title_missing: 'Bitte einen Titel eingeben',
    not_found: 'Eintrag nicht mehr vorhanden',
    busy: 'Gerade beschäftigt, bitte gleich nochmal',
    bad_date: 'Datum oder Uhrzeit ungültig',
    server_error: 'Fehler im Server-Skript'
  };
  function errorText(code) { return ERRORS[code] || ('Fehler: ' + code); }

  function api(action, payload, cb, cfgOverride) {
    var cfg = cfgOverride || getConfig();
    if (!cfg) { cb('not_configured'); return; }
    var body = { key: cfg.key, action: action };
    for (var k in payload) if (payload.hasOwnProperty(k)) body[k] = payload[k];

    var finished = false;
    var xhr = new XMLHttpRequest();
    var timer = setTimeout(function () { if (!finished) { xhr.abort(); done('timeout'); } }, 30000);
    function done(err, data) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      cb(err, data);
    }
    xhr.onreadystatechange = function () {
      if (xhr.readyState !== 4 || finished) return;
      if (xhr.status === 0) { done('network'); return; }
      var res;
      try { res = JSON.parse(xhr.responseText); } catch (e) { done('bad_response'); return; }
      if (!res || !res.ok) { done((res && res.error) || 'bad_response'); return; }
      done(null, res.data);
    };
    xhr.open('POST', cfg.url, true);
    xhr.setRequestHeader('Content-Type', 'text/plain;charset=utf-8');
    xhr.send(JSON.stringify(body));
  }

  /** Haken vormerken: je Eintrag zählt nur der letzte Stand. Gibt eine neue Liste zurück. */
  function queuePut(queue, id, done) {
    var out = [];
    for (var i = 0; i < queue.length; i++) if (queue[i].id !== id) out.push(queue[i]);
    out.push({ id: id, done: !!done });
    return out;
  }

  function inQueue(queue, id) {
    for (var i = 0; i < queue.length; i++) if (queue[i].id === id) return true;
    return false;
  }

  /** Vorgemerkte Haken auf eine (frisch geladene) Liste anwenden. */
  function applyQueue(todos, queue) {
    for (var i = 0; i < queue.length; i++) {
      for (var j = 0; j < todos.length; j++) {
        if (todos[j].id !== queue[i].id || !!todos[j].done === queue[i].done) continue;
        todos[j].done = queue[i].done;
        todos[j].doneAt = queue[i].done ? Date.now() : 0;
      }
    }
    return todos;
  }

  // ---------------------------------------------------------------- Zustand

  var state = {
    snap: lsGet(LS_SNAPSHOT),
    queue: lsGet(LS_QUEUE) || [],
    queueStuck: false, // letzter Sendeversuch gescheitert (kein Empfang)
    view: 'home',
    who: '',
    inboxFilter: '',
    modal: null,
    loading: false,
    error: null,
    form: { title: '', who: '', due: '', time: '' },
    packForm: { title: '', who: '', due: '', list: 'pack' },
    importList: '', // '' = To-dos, 'pack' = Packliste
    lastList: lsGet(LS_LIST) === 'pack' ? 'pack' : 'shop', // Navigationspunkt "Listen" öffnet die zuletzt genutzte Liste
    shopQuery: '', // Suchfeld im Einkauf
    shopCat: '', // gewählte Kategorie für einen neuen Artikel ('' = geraten)
    shopEdit: false, // Bearbeiten-Modus: Antippen öffnet den Artikel statt ihn abzuhaken
    shopForm: null, // {id, title, cat} im Artikel-Dialog
    shopBusy: false, // Standardartikel werden gerade übernommen
    editForm: null, // {id, title, who, due} während der Bearbeiten-Dialog offen ist
    eventForm: null, // {title, who, due, time, minutes, note, inboxId} für "Als Termin"
    pendingRender: false
  };
  var bootDay = dayKey(new Date());
  var PEOPLE_SWITCH_HOUR = 19; // ab dann zeigt "Wer macht was" den nächsten Tag

  function todayKey() { return dayKey(new Date()); }
  function nowHHMM() { var d = new Date(); return pad(d.getHours()) + ':' + pad(d.getMinutes()); }
  function timeSupported() { return !!(state.snap && state.snap.timeSupport); }
  function eventSupported() { return !!(state.snap && state.snap.eventSupport); }
  function members() { return (state.snap && state.snap.members) || []; }
  function aliases() { return (state.snap && state.snap.aliases) || {}; }
  function matchers() { return buildMatchers(members(), aliases()); }

  /** Farbpunkte der Personen, die zu einem Termin gehören. */
  function personDots(e, ms) {
    var names = eventPeople(e, ms);
    var h = '';
    for (var i = 0; i < names.length; i++) h += '<i class="pdot" style="background:' + memberInk(names[i]) + '" title="' + esc(names[i]) + '"></i>';
    return h;
  }
  function inboxItems() { return (state.snap && state.snap.inbox) || []; }
  /** '#EE9B5E' + 0.2 -> 'rgba(238,155,94,0.2)' */
  function tint(hex, a) {
    var n = parseInt(String(hex).slice(1), 16);
    return 'rgba(' + ((n >> 16) & 255) + ',' + ((n >> 8) & 255) + ',' + (n & 255) + ',' + a + ')';
  }
  /** Kartenkopf: kleines Liniensymbol, Titel, rechts optional ein Link oder eine Angabe. */
  function cardHead(iconName, title, right) {
    return '<div class="card-head">' + icon(iconName) + '<span class="card-title">' + esc(title) + '</span>' + (right || '') + '</div>';
  }
  /** "Pflaume Nacht" ab dem Abendwechsel (19 Uhr) bis 6 Uhr; ab 22 Uhr zusätzlich gedimmt. */
  function isNightTheme(h) { return h >= PEOPLE_SWITCH_HOUR || h < 6; }
  function applyBodyClass() {
    var h = new Date().getHours();
    var cls = [];
    if (isNightTheme(h)) cls.push('theme-night');
    if (h >= 22 || h < 6) cls.push('night');
    var c = cls.join(' ');
    if (document.body.className !== c) document.body.className = c;
  }
  function packItems() {
    var all = (state.snap && state.snap.todos) || [];
    var out = [];
    for (var i = 0; i < all.length; i++) if (all[i].list === 'pack') out.push(all[i]);
    return out;
  }
  function shopItems() {
    var all = (state.snap && state.snap.todos) || [];
    var out = [];
    for (var i = 0; i < all.length; i++) if (all[i].list === 'shop') out.push(all[i]);
    return out;
  }
  function shopOpen() {
    var p = shopItems();
    var n = 0;
    for (var i = 0; i < p.length; i++) if (!p[i].done) n++;
    return n;
  }
  /** Einkauf braucht Store.gs ab 0.6 (Liste "shop", Spalte kategorie). */
  function shopSupported() {
    var s = state.snap && state.snap.server;
    if (!s || !s.store) return false;
    var p = String(s.store).split('.');
    return (+p[0] || 0) > 0 || (+p[1] || 0) >= 6;
  }
  /** Altes Server-Skript (vor 0.4) kennt die Packliste nicht und würde Einträge als To-dos speichern. */
  function serverOutdated() { return !!(state.snap && !state.snap.packSupport); }
  /** Skriptdateien, die in Apps Script noch alt sind. */
  function outdatedFiles() {
    var s = state.snap && state.snap.server;
    if (!state.snap) return [];
    if (!s) return ['Api.gs', 'Store.gs', 'Inbox.gs']; // zu alt, um es genau zu sagen
    var out = [];
    if (!s.store || !state.snap.packSupport || !shopSupported()) out.push('Store.gs');
    if (!s.inbox) out.push('Inbox.gs');
    return out;
  }
  function outdatedText() {
    var f = outdatedFiles();
    return 'In Apps Script noch alt: ' + f.join(', ') + '. ' + (f.length > 1 ? 'Diese Dateien' : 'Diese Datei') +
      ' komplett ersetzen, dann Bereitstellen → Bereitstellungen verwalten → Stift → Version: Neue Version → Bereitstellen.';
  }
  function serverLabel() {
    var s = state.snap && state.snap.server;
    if (!s) return 'Server alt (vor 0.4.1)';
    return 'Server: Api ' + (s.api || 'alt') + ' · Store ' + (s.store || 'alt') + ' · Inbox ' + (s.inbox || 'alt') + ' · Sources ' + (s.sources || 'alt');
  }

  function packOpen() {
    var p = packItems();
    var n = 0;
    for (var i = 0; i < p.length; i++) if (!p[i].done) n++;
    return n;
  }
  function memberColor(name) {
    var m = members();
    for (var i = 0; i < m.length; i++) if (m[i] === name) return AVATAR_COLORS[i % AVATAR_COLORS.length];
    return '#C9B8A8';
  }
  function memberInk(name) {
    var m = members();
    for (var i = 0; i < m.length; i++) if (m[i] === name) return MEMBER_INKS[i % MEMBER_INKS.length];
    return '#8a7768';
  }

  // ---------------------------------------------------------------- Bausteine

  function avatar(name, extra) {
    return '<span class="avatar ' + (extra || '') + '" style="background:' + memberColor(name) + '" title="' + esc(name) + '">' +
      esc(name.charAt(0).toUpperCase()) + '</span>';
  }

  function headerHtml(now) {
    var snap = state.snap || { events: [], todos: [] };
    var today = dayKey(now);
    var nEvents = countFamily(eventsOn(snap.events, today));
    var g = groupTodos(snap.todos, today, '');
    var nDue = g.overdue.length + g.today.length;
    var w = snap.weather;

    var h = '<header class="top">';
    h += '<div class="top-left">';
    h += '<div class="label light" id="hm-date">' + esc(longDate(now)) + '</div>';
    h += '<div class="clock-row"><div class="clock" id="hm-clock">' + pad(now.getHours()) + ':' + pad(now.getMinutes()) + '</div>';
    var nInbox = (snap.inbox || []).length;
    h += '<button class="round-btn glass hide-phone" data-act="view" data-view="calendar" aria-label="Kalender">' + icon('calendar') +
      (nEvents ? '<span class="badge">' + nEvents + '</span>' : '') + '</button>';
    h += '<button class="round-btn glass" data-act="view" data-view="todos" aria-label="To-dos">' + icon('list') +
      (nDue ? '<span class="badge">' + nDue + '</span>' : '') + '</button>';
    h += '<button class="round-btn glass" data-act="view" data-view="inbox" aria-label="Eingang">' + icon('inbox') +
      (nInbox ? '<span class="badge">' + nInbox + '</span>' : '') + '</button>';
    h += '</div></div>';

    h += '<div class="top-right">';
    if (w) {
      var wi = weatherInfo(w.code, isNight(w, now));
      h += '<div class="pill glass weather-pill">' + icon(wi.icon) + '<b>' + w.t + '°</b><span>' + esc(wi.text) + '</span></div>';
    }
    h += '<button class="round-btn glass" data-act="modal" data-modal="settings" aria-label="Einstellungen">' + icon('gear') + '</button>';
    h += '</div></header>';
    return h;
  }

  function countFamily(list) {
    var n = 0;
    for (var i = 0; i < list.length; i++) if (list[i].kind !== 'holiday') n++;
    return n;
  }

  /** Überschrift der Startseite. Abends (evening) zählt sie Termine und fällige To-dos von morgen. */
  function statusHeadline(nEvents, nDue, evening) {
    // Kurz halten: die Überschrift steht neben den Personen und soll aus 2 m in einer Zeile lesbar sein
    var ev = plural(nEvents, 'Termin', 'Termine');
    var td = plural(nDue, 'To-do', 'To-dos');
    if (evening) {
      if (!nEvents && !nDue) return 'Morgen ist nichts eingetragen';
      return 'Morgen: ' + (nEvents && nDue ? ev + ' · ' + td : nEvents ? ev : td + ' fällig');
    }
    if (!nEvents && !nDue) return 'Nichts Dringendes heute';
    if (!nDue) return ev + ' heute';
    if (!nEvents) return td + ' fällig';
    return ev + ' · ' + td;
  }

  function statusHtml(now) {
    var snap = state.snap;
    var today = dayKey(now);
    // Abends gilt alles auf der Startseite für morgen – auch die Überschrift (sonst zählt sie vergangene Termine).
    var evening = now.getHours() >= PEOPLE_SWITCH_HOUR;
    var key = evening ? addDaysKey(today, 1) : today;
    var evDay = eventsOn(snap.events, key);
    var nEvents = countFamily(evDay);
    var g = groupTodos(snap.todos, key, '');
    var nDue = g.overdue.length + g.today.length;
    var headline = statusHeadline(nEvents, nDue, evening).replace(/To-do/g, 'To\u2011do'); // nicht am Bindestrich umbrechen

    var sub = '';
    var holiday = null;
    for (var i = 0; i < evDay.length; i++) if (evDay[i].kind === 'holiday') holiday = evDay[i];
    var next = nextTimedEvent(snap.events, now.getTime());
    if (next) {
      var when = next.start <= now.getTime() ? 'läuft gerade' : (next.startDate === today ? 'um ' + hhmm(next.start) : relDay(next.startDate, today) + ', ' + hhmm(next.start));
      // Kürzel ("Mama") auf den Anzeigenamen auflösen, damit es zu den Personen-Pillen passt
      var ms = matchers();
      var who = eventPeople(next, ms);
      var title = who.length ? who.join(' & ') + ' ' + stripNames(next.title, ms) : next.title;
      sub = 'Als Nächstes: ' + (who.length ? '<i class="pdot" style="background:' + memberColor(who[0]) + '"></i>' : '') + '<b>' + esc(title) + '</b> ' + esc(when);
    }
    if (holiday) sub = esc(holiday.title) + (sub ? ' · ' + sub : '');

    var people = peopleHtml(now);
    // Mit "Wer macht was" stehen die Knöpfe auf dem iPad nicht hier (Eingang oben, Stift unten rechts), am Handy darunter.
    var h = '<section class="status' + (people ? ' has-people' : '') + '">';
    h += '<div class="status-text">';
    h += '<h1 class="headline">' + esc(headline) + '</h1>';
    if (sub) h += '<div class="subline">' + sub + '</div>';
    h += '</div>';
    h += people;
    h += '<div class="status-actions">';
    var nInbox = inboxItems().length;
    if (nInbox) h += '<button class="pill glass" data-act="view" data-view="inbox"><span class="dot-blue"></span>' + plural(nInbox, 'Nachricht', 'Nachrichten') + '</button>';
    else h += '<button class="pill glass" data-act="refresh">' + icon('refresh') + 'Aktualisieren</button>';
    h += '<button class="pill solid" data-act="modal" data-modal="add">' + icon('plus') + 'To-do</button>';
    h += '</div></section>';
    return h;
  }

  /**
   * "Wer macht was": pro Person nur der farbige Kreis und Symbole (Legende unter Einstellungen).
   * Status (Büro, Homeoffice, frei …), Bringen/Abholen mit Uhrzeit, Uhr mit Anzahl der noch kommenden Termine.
   */
  function peopleHtml(now, cls) {
    var m = members();
    if (!m.length) return '';
    var today = dayKey(now);
    var evening = now.getHours() >= PEOPLE_SWITCH_HOUR;
    var key = evening ? addDaysKey(today, 1) : today;
    var people = peopleDay(state.snap.events, m, aliases(), key);
    var nowMs = now.getTime();

    var h = '<div class="people' + (cls ? ' ' + cls : '') + '"><div class="label light">Wer macht was · ' + (evening ? 'morgen' : 'heute') + '</div><div class="people-row">';
    for (var i = 0; i < people.length; i++) {
      var p = people[i];
      var chips = '', said = [];
      for (var s = 0; s < p.status.length; s++) {
        var st = p.status[s];
        chips += '<span class="sym" title="' + esc(st.label) + '">' + icon(st.icon) + '</span>';
        said.push(st.label);
      }
      for (var d = 0; d < p.duties.length; d++) {
        var du = p.duties[d];
        var dl = du.kind === 'bring' ? 'bringt' : 'holt ab';
        chips += '<span class="sym duty" title="' + dl + '">' + icon(du.kind) + (du.time ? '<b>' + esc(du.time) + '</b>' : '') + '</span>';
        said.push(dl + (du.time ? ' ' + du.time : ''));
      }
      // Termine, die noch nicht vorbei sind (abends: alle von morgen)
      var upcoming = 0;
      for (var k = 0; k < p.items.length; k++) if (evening || !p.items[k].end || p.items[k].end > nowMs) upcoming++;
      if (upcoming) {
        chips += '<span class="sym" title="' + plural(upcoming, 'Termin', 'Termine') + '">' + icon('clock') + '<b>' + upcoming + '</b></span>';
        said.push(plural(upcoming, 'Termin', 'Termine'));
      }
      h += '<div class="person-pill" data-act="view" data-view="calendar" title="' + esc(p.name + (said.length ? ': ' + said.join(', ') : '')) + '">' +
        avatar(p.name) + (chips ? '<div class="syms">' + chips + '</div>' : '') + '</div>';
    }
    h += '</div></div>';
    return h;
  }

  function weatherCard(now) {
    var w = state.snap.weather;
    var h = '<div class="card glass-card weather-card">';
    h += cardHead(w ? weatherInfo(w.code, isNight(w, now)).icon : 'sun', 'Wetter', w && w.place ? '<span class="card-meta">' + esc(w.place) + '</span>' : '');
    if (!w) {
      h += '<div class="empty light">Ort im Sheet unter <b>wetter_ort</b> eintragen</div></div>';
      return h;
    }
    var wi = weatherInfo(w.code, isNight(w, now));
    h += '<div class="weather-body"><div class="weather-now"><div class="big-temp">' + esc(w.t) + '°</div>';
    h += '<div class="muted-light">' + esc(wi.text) + ' · H ' + esc(w.high) + '° · T ' + esc(w.low) + '°</div></div>';
    h += '<div class="hours">';
    for (var i = 0; i < w.hours.length; i++) {
      var hr = w.hours[i];
      var hn = parseInt(hr.h, 10);
      var night = (pad(hn) + ':00') < w.sunrise || (pad(hn) + ':00') >= w.sunset;
      h += '<div class="hour"><span>' + esc(hr.h) + '</span>' + icon(weatherInfo(hr.code, night).icon) + '<b>' + esc(hr.t) + '°</b></div>';
    }
    h += '</div></div></div>';
    return h;
  }

  /** Platz (in %) für die Beschriftung von items[j]: bis zum nächsten Balken derselben Spur bzw. bis zum Rand. */
  function labelRoom(items, j, maxLanes) {
    var it = items[j];
    var end = 100;
    for (var i = 0; i < items.length; i++) {
      var o = items[i];
      if (i === j || o.lane !== it.lane || o.lane >= maxLanes) continue;
      if (o.left > it.left && o.left < end) end = o.left;
    }
    return Math.max(it.width, Math.round((end - it.left - 0.8) * 10) / 10);
  }

  /** Die Tagesleiste: Zeitstrahl des Tages (abends von morgen), Termine als Balken in der Farbe der Person. */
  function timelineCard(now) {
    var today = dayKey(now);
    var evening = now.getHours() >= PEOPLE_SWITCH_HOUR;
    var key = evening ? addDaysKey(today, 1) : today;
    var events = state.snap.events;
    var list = eventsOn(events, key);
    var ms = matchers();
    var d = parseKey(key);
    var h = '<div class="card cream timeline-card" data-act="view" data-view="calendar">';
    h += cardHead('calendar', evening ? 'Morgen' : 'Heute', '<span class="card-meta">' + esc(DAY_NAMES[d.getDay()] + ', ' + d.getDate() + '. ' + MONTHS[d.getMonth()]) + '</span>');
    if (!list.length) {
      h += '<div class="tl-empty">Keine Termine</div></div>';
      return h;
    }
    // Ganztägiges als schmale Bänder
    var bands = '';
    for (var i = 0; i < list.length; i++) {
      var a = list[i];
      if (!a.allDay) continue;
      var who = eventPeople(a, ms);
      var col = who.length ? memberColor(who[0]) : '';
      var label = who.length ? who[0] + ' · ' + stripNames(a.title, ms) : a.title;
      bands += '<span class="tl-band' + (a.kind === 'holiday' ? ' holiday' : '') + '"' + (col ? ' style="background:' + tint(col, 0.22) + '"' : '') + '>' +
        (col ? '<i class="pdot" style="background:' + memberInk(who[0]) + '"></i>' : '') + esc(label) + '</span>';
    }
    if (bands) h += '<div class="tl-allday">' + bands + '</div>';

    var range = dayRange(events, key);
    var MAX_LANES = window.innerHeight < 900 ? 2 : 3; // iPad quer: zwei Spuren, sonst passt die Seite nicht
    // Termine so auf die Spuren verteilen, dass Beschriftungen möglichst nicht abgeschnitten werden
    var lay = dayLanes(events, key, range.start, range.end, 12, 22, MAX_LANES);
    var hidden = 0;
    var nowMs = now.getTime();
    if (lay.items.length) {
      var lanes = Math.min(lay.lanes, MAX_LANES);
      var LANE = 48;
      h += '<div class="tl"><div class="tl-track" style="height:' + (lanes * LANE - 4) + 'px">';
      // Stundenlinien
      for (var hr = range.start; hr <= range.end; hr++) {
        if (hr % 2) continue;
        h += '<i class="tl-grid" style="left:' + ((hr - range.start) / (range.end - range.start) * 100) + '%"></i>';
      }
      for (var j = 0; j < lay.items.length; j++) {
        var it = lay.items[j];
        if (it.lane >= MAX_LANES) { hidden++; continue; }
        var ev = it.e;
        var people = eventPeople(ev, ms);
        var c = people.length ? memberColor(people[0]) : '';
        var past = ev.end <= nowMs;
        var room = labelRoom(lay.items, j, MAX_LANES);
        // Balken als Fläche, die Beschriftung darüber darf bis zum nächsten Termin derselben Spur reichen
        h += '<div class="tl-bar' + (past ? ' past' : '') + (c ? '' : ' plain') + '" style="left:' + it.left + '%;width:' + it.width + '%;top:' + (it.lane * LANE) + 'px;' +
          (c ? 'background:' + tint(c, 0.38) + ';border-color:' + tint(c, 0.9) : '') + '"></div>';
        h += '<div class="tl-label' + (past ? ' past' : '') + '" style="left:' + it.left + '%;width:' + room + '%;top:' + (it.lane * LANE) + 'px" title="' + esc(hhmm(ev.start) + ' ' + ev.title) + '">' +
          (people.length ? '<span class="tl-ini" style="background:' + memberInk(people[0]) + '">' + esc(people[0].charAt(0).toUpperCase()) + '</span>' : '') +
          (room >= 20 ? '<b>' + esc(hhmm(ev.start)) + '</b>' : '') + // wenig Platz: nur Titel, die Zeit zeigt die Achse
          esc(people.length ? stripNames(ev.title, ms) : ev.title) + '</div>';
      }
      // Jetzt-Strich (nur heute)
      if (key === today) {
        var t0 = new Date(d.getFullYear(), d.getMonth(), d.getDate(), range.start).getTime();
        var t1 = new Date(d.getFullYear(), d.getMonth(), d.getDate(), range.end).getTime();
        if (nowMs >= t0 && nowMs <= t1) h += '<i class="tl-now" style="left:' + ((nowMs - t0) / (t1 - t0) * 100) + '%"></i>';
      }
      h += '</div><div class="tl-axis">';
      for (var x = range.start; x <= range.end; x++) {
        if (x % 2) continue;
        h += '<span style="left:' + ((x - range.start) / (range.end - range.start) * 100) + '%">' + x + '</span>';
      }
      h += '</div></div>';
      if (hidden) h += '<div class="tl-more">+ ' + plural(hidden, 'weiterer Termin', 'weitere Termine') + ' gleichzeitig</div>';
    }

    // Handy: dieselben Termine als Liste (Zeitstrahl wäre zu schmal)
    h += '<ul class="agenda tl-list">';
    for (var k = 0; k < list.length && k < 5; k++) {
      var e2 = list[k];
      var pst = !e2.allDay && e2.end <= nowMs;
      h += '<li class="' + (pst ? 'past' : '') + (e2.kind === 'holiday' ? ' holiday' : '') + '"><span class="time">' + esc(eventTimeLabel(e2, key)) + '</span><span class="title">' + personDots(e2, ms) + esc(e2.title) + '</span></li>';
    }
    h += '</ul>';
    if (list.length > 5) h += '<div class="muted more tl-list">+ ' + (list.length - 5) + ' weitere</div>';
    h += '</div>';
    return h;
  }

  function dayCards(now) {
    var today = dayKey(now);
    var first = now.getHours() >= PEOPLE_SWITCH_HOUR ? 2 : 1; // abends zeigt die Tagesleiste schon morgen
    var ms = matchers();
    var h = '<div class="day-row">';
    for (var i = first; i < first + 4; i++) {
      var key = addDaysKey(today, i);
      var d = parseKey(key);
      var list = eventsOn(state.snap.events, key);
      h += '<div class="card cream day-card" data-act="view" data-view="calendar">';
      h += '<div class="day-head"><span class="day-name">' + (i === 1 ? 'Morgen' : DAY_NAMES[d.getDay()]) + '</span><span class="day-date">' + d.getDate() + '.<span class="day-month"> ' + esc(shortDate(key).replace(/^\d+\.\s*/, '')) + '</span></span></div>';
      if (!list.length) {
        h += '<div class="day-free">frei</div>';
      } else {
        h += '<ul class="day-list' + (list.length < 4 ? ' roomy' : '') + '">'; // bis drei Termine: Titel dürfen umbrechen
        var show = list.length > 5 ? 4 : list.length; // fünf Zeilen passen in die Karte
        for (var j = 0; j < show; j++) {
          var e = list[j];
          h += '<li' + (e.kind === 'holiday' ? ' class="holiday"' : '') + '>' + (e.allDay ? '' : '<span class="dl-time">' + esc(hhmm(e.start)) + '</span>') + '<span class="dl-title">' + personDots(e, ms) + esc(e.title) + '</span></li>';
        }
        h += '</ul>';
        if (list.length > show) h += '<div class="day-more">+ ' + (list.length - show) + ' weitere</div>';
      }
      h += '</div>';
    }
    h += '</div>';
    return h;
  }

  function todoRow(t, today, opts) {
    var b = todoBucket(t, today);
    var h = '<li class="todo' + (t.done ? ' done' : '') + '">';
    h += '<button class="check' + (t.done ? ' checked' : '') + '" data-act="toggle" data-id="' + esc(t.id) + '" aria-label="Erledigt">' + icon('check') + '</button>';
    h += '<div class="todo-main"' + (opts.editable ? ' data-act="edit" data-id="' + esc(t.id) + '"' : '') + '>';
    h += '<div class="todo-title">' + esc(t.title) + '</div>';
    var meta = '';
    if (t.due && !t.done) {
      // Heute mit verstrichener Uhrzeit: rot wie überfällig
      var late = b === 'today' && t.time && t.time <= nowHHMM();
      meta += '<span class="chip ' + (late ? 'overdue' : b) + '">' + esc(relDay(t.due, today)) + (t.time ? ' · ' + esc(t.time) : '') + '</span>';
    }
    if (t.who && t.who !== opts.groupWho) meta += '<span class="chip who"><i style="background:' + memberInk(t.who) + '"></i>' + esc(t.who) + '</span>';
    if (meta) h += '<div class="todo-meta">' + meta + '</div>';
    h += '</div>';
    if (!t.done && (b === 'overdue' || b === 'today')) {
      h += '<button class="postpone" data-act="postpone" data-id="' + esc(t.id) + '" aria-label="Auf morgen verschieben" title="Auf morgen verschieben"><span>Morgen</span>' + icon('arrowNext') + '</button>';
    }
    if (opts.deletable) h += '<button class="icon-btn" data-act="delete" data-id="' + esc(t.id) + '" aria-label="Löschen">' + icon('trash') + '</button>';
    h += '</li>';
    return h;
  }

  function todoCard(now) {
    var today = dayKey(now);
    var g = groupTodos(state.snap.todos, today, '');
    var open = g.overdue.concat(g.today, g.later, g.nodate);
    var due = g.overdue.length + g.today.length;
    var h = '<div class="card cream todo-card">';
    h += cardHead('check', 'To-dos', '<button class="mini-link" data-act="view" data-view="todos">Alle' + icon('arrowNext') + '</button>');
    var nShop = shopOpen(), nPack = packOpen();
    if (nShop || nPack) {
      h += '<div class="list-links">';
      if (nShop) h += '<button class="pack-link" data-act="view" data-view="shop">' + icon('bag') + 'Einkauf · ' + nShop + '</button>';
      if (nPack) h += '<button class="pack-link" data-act="view" data-view="pack">' + icon('suitcase') + 'Packliste · ' + nPack + '</button>';
      h += '</div>';
    }
    h += '<div class="todo-summary"><span class="big-num">' + open.length + '</span><span class="muted">offen' + (due ? ' · <b class="warn">' + due + ' fällig</b>' : '') + '</span></div>';
    if (!open.length) {
      h += '<div class="empty">Alles erledigt</div>';
    } else {
      h += '<ul class="todo-list compact">';
      var max = window.innerHeight < 900 ? 4 : 8;
      for (var i = 0; i < open.length && i < max; i++) h += todoRow(open[i], today, { editable: true });
      h += '</ul>';
      if (open.length > max) h += '<button class="mini-link block" data-act="view" data-view="todos">+ ' + (open.length - max) + ' weitere anzeigen</button>';
    }
    h += '</div>';
    return h;
  }

  function homeView(now) {
    var h = statusHtml(now);
    h += '<div class="grid">';
    h += peopleHtml(now, 'people-side'); // nur Handy: neben der Karte "Heute"
    h += '<div class="col-main">' + timelineCard(now) + '<div class="row-bottom">' + weatherCard(now) + dayCards(now) + '</div></div>';
    h += '<div class="col-side">' + todoCard(now) + '</div>';
    h += '</div>';
    return h;
  }

  function calendarView(now) {
    var today = dayKey(now);
    var h = '<section class="page-head"><div><div class="label light">Kalender</div><h1 class="headline">Die nächsten 14 Tage</h1></div></section>';
    h += '<div class="cal-grid">';
    var ms = matchers();
    for (var i = 0; i < 14; i++) {
      var key = addDaysKey(today, i);
      var d = parseKey(key);
      var list = eventsOn(state.snap.events, key);
      var weekend = d.getDay() === 0 || d.getDay() === 6;
      h += '<div class="cal-cell"><div class="card cream cal-day' + (i === 0 ? ' is-today' : '') + '">';
      h += '<div class="cal-day-head"><span class="cal-date' + (weekend ? ' weekend' : '') + '">' + d.getDate() + '</span>';
      h += '<span><b>' + esc(relDay(key, today)) + '</b><br><span class="muted">' + DAY_NAMES[d.getDay()] + ', ' + d.getDate() + '. ' + MONTHS[d.getMonth()] + '</span></span></div>';
      if (!list.length) h += '<div class="muted free">frei</div>';
      else {
        h += '<ul class="agenda">';
        for (var j = 0; j < list.length; j++) {
          var e = list[j];
          h += '<li class="' + (e.kind === 'holiday' ? 'holiday' : '') + '"><span class="time">' + esc(eventTimeLabel(e, key)) + '</span><span class="title">' + personDots(e, ms) + esc(e.title);
          if (e.location) h += '<small>' + icon('pin') + esc(e.location) + '</small>';
          if (e.note) h += '<small>' + esc(e.note) + '</small>';
          h += '</span></li>';
        }
        h += '</ul>';
      }
      h += '</div></div>';
    }
    h += '</div>';
    return h;
  }

  /** Formular für neue und bestehende To-dos; f = state.form oder state.editForm. */
  function addFormHtml(today, inModal, f) {
    f = f || state.form;
    var editing = !!f.id;
    var pack = f.list === 'pack';
    var m = members();
    var h = '<form class="add-form" data-form="' + (editing ? 'edit' : pack ? 'pack' : 'add') + '" autocomplete="off">';
    if (inModal && f.inboxId) h += '<div class="from-inbox">' + icon('inbox') + 'Aus dem Eingang – wird dort als erledigt markiert</div>';
    h += '<input class="text-input" data-field="title" maxlength="300" placeholder="' + (pack ? 'Was muss mit?' : 'Was ist zu tun?') + '" value="' + esc(f.title) + '"' + (inModal ? ' autofocus' : '') + '>';
    h += '<div class="form-label">Für wen</div><div class="pill-row">';
    h += '<button type="button" class="pill small' + (f.who === '' ? ' active' : '') + '" data-act="form-who" data-val="">Alle</button>';
    for (var i = 0; i < m.length; i++) {
      h += '<button type="button" class="pill small' + (f.who === m[i] ? ' active' : '') + '" data-act="form-who" data-val="' + esc(m[i]) + '">' + esc(m[i]) + '</button>';
    }
    h += '</div>';
    if (!pack) h += dueFieldsHtml(today, f);
    if (editing) {
      h += '<button type="submit" class="pill solid big">' + icon('check') + 'Speichern</button>';
      h += '<button type="button" class="pill big ghost" data-act="edit-move">' + icon(pack ? 'list' : 'suitcase') + (pack ? 'Zu den To-dos verschieben' : 'Auf die Packliste verschieben') + '</button>';
      h += '<button type="button" class="pill big ghost-danger" data-act="edit-delete">' + icon('trash') + 'Löschen</button>';
    } else {
      h += '<button type="submit" class="pill solid big">' + icon('plus') + (pack ? 'Auf die Liste' : 'Hinzufügen') + '</button>';
    }
    h += '</form>';
    return h;
  }

  /** Formular "Als Termin": Titel, Für wen, Tag, Uhrzeit oder ganztägig, Dauer, Notiz. */
  function eventFormHtml(today, f) {
    var m = members();
    var h = '<form class="add-form" data-form="event" autocomplete="off">';
    if (f.inboxId) h += '<div class="from-inbox">' + icon('calendar') + 'Wird im Google Kalender angelegt; die Nachricht gilt danach als erledigt</div>';
    h += '<input class="text-input" data-field="title" maxlength="200" placeholder="Titel des Termins" value="' + esc(f.title) + '">';
    h += '<div id="similar-box">' + similarHtml(today, f) + '</div>';
    h += '<div class="form-label">Für wen</div><div class="pill-row">';
    h += '<button type="button" class="pill small' + (f.who === '' ? ' active' : '') + '" data-act="form-who" data-val="">Alle</button>';
    for (var i = 0; i < m.length; i++) {
      h += '<button type="button" class="pill small' + (f.who === m[i] ? ' active' : '') + '" data-act="form-who" data-val="' + esc(m[i]) + '">' + esc(m[i]) + '</button>';
    }
    h += '</div><div class="form-label">Tag</div><div class="pill-row">';
    var opts = [[today, 'Heute'], [addDaysKey(today, 1), 'Morgen'], [nextWeekday(today, 6), 'Samstag'], [nextWeekday(today, 1), 'Nächster Montag']];
    var matched = false;
    for (var j = 0; j < opts.length; j++) {
      var on = f.due === opts[j][0];
      if (on) matched = true;
      h += '<button type="button" class="pill small' + (on ? ' active' : '') + '" data-act="form-due" data-val="' + opts[j][0] + '">' + opts[j][1] + '</button>';
    }
    h += '<input type="date" class="date-input' + (!matched && f.due ? ' active' : '') + '" data-field="due" value="' + esc(matched ? '' : f.due) + '" aria-label="Datum wählen">';
    h += '</div><div class="form-label">Uhrzeit</div><div class="pill-row">';
    h += '<button type="button" class="pill small' + (!f.time ? ' active' : '') + '" data-act="form-time" data-val="">Ganztägig</button>';
    h += '<input type="time" class="date-input' + (f.time ? ' active' : '') + '" data-field="time" value="' + esc(f.time) + '" aria-label="Uhrzeit wählen">';
    h += '</div>';
    if (f.time) {
      h += '<div class="form-label">Dauer</div><div class="pill-row">';
      var durs = [[30, '30 Min.'], [60, '1 Std.'], [120, '2 Std.']];
      for (var k = 0; k < durs.length; k++) {
        h += '<button type="button" class="pill small' + (f.minutes === durs[k][0] ? ' active' : '') + '" data-act="form-dur" data-val="' + durs[k][0] + '">' + durs[k][1] + '</button>';
      }
      h += '</div>';
    }
    h += '<div class="form-label">Notiz</div><textarea class="text-input note" data-field="note" maxlength="1000">' + esc(f.note) + '</textarea>';
    h += '<button type="submit" class="pill solid big">' + icon('calendar') + 'Termin anlegen</button>';
    h += '</form>';
    return h;
  }

  /** Hinweis im Dialog "Als Termin", wenn ein passender Termin schon im Kalender steht. */
  function similarHtml(today, f) {
    var list = similarEvents(state.snap ? state.snap.events : [], f.title, f.due, f.time, today, matchers());
    if (!list.length) return '';
    var h = '<div class="similar" role="status">' + icon('calendar') + '<div><b>Steht vielleicht schon im Kalender:</b>';
    for (var i = 0; i < list.length; i++) {
      var e = list[i];
      h += '<div>' + esc(e.title) + ' · ' + esc(relDay(e.startDate, today)) + (e.allDay ? '' : ', ' + esc(hhmm(e.start))) + '</div>';
    }
    return h + (f.inboxId ? '<div class="similar-hint">Dann einfach schließen und die Nachricht als erledigt markieren.</div>' : '') + '</div></div>';
  }
  function refreshSimilar() {
    var box = document.getElementById('similar-box');
    if (box && state.eventForm) box.innerHTML = similarHtml(todayKey(), state.eventForm);
  }

  /** Name der Person vorne in den Titel, damit Farben und "Wer macht was" greifen. */
  function eventTitleWithWho(title, who) {
    if (!who) return title;
    var ms = buildMatchers([who], aliases());
    if (eventPeople({ title: title, note: '', kind: 'family' }, ms).length) return title;
    return who + ' ' + title;
  }

  function dueFieldsHtml(today, f) {
    var h = '<div class="form-label">Wann</div><div class="pill-row">';
    var opts = [['', 'Ohne Datum'], [today, 'Heute'], [addDaysKey(today, 1), 'Morgen'], [nextWeekday(today, 6), 'Samstag'], [nextWeekday(today, 1), 'Nächster Montag']];
    var matched = false;
    for (var j = 0; j < opts.length; j++) {
      var on = f.due === opts[j][0];
      if (on) matched = true;
      h += '<button type="button" class="pill small' + (on ? ' active' : '') + '" data-act="form-due" data-val="' + opts[j][0] + '">' + opts[j][1] + '</button>';
    }
    h += '<input type="date" class="date-input' + (!matched ? ' active' : '') + '" data-field="due" value="' + esc(matched ? '' : f.due) + '" aria-label="Datum wählen">';
    h += '</div>';
    h += '<div class="form-label">Uhrzeit</div>';
    if (!timeSupported()) {
      h += '<div class="muted small">Erst nach dem Update des Server-Skripts (Store.gs, Api.gs) verfügbar.</div>';
      return h;
    }
    h += '<div class="pill-row">';
    var times = [['', 'Ohne'], ['08:00', '8 Uhr'], ['12:00', '12 Uhr'], ['18:00', '18 Uhr']];
    var tMatched = false;
    for (var k = 0; k < times.length; k++) {
      var tOn = (f.time || '') === times[k][0];
      if (tOn) tMatched = true;
      h += '<button type="button" class="pill small' + (tOn ? ' active' : '') + '" data-act="form-time" data-val="' + times[k][0] + '">' + times[k][1] + '</button>';
    }
    h += '<input type="time" class="date-input' + (!tMatched ? ' active' : '') + '" data-field="time" value="' + esc(tMatched ? '' : f.time) + '" aria-label="Uhrzeit wählen">';
    h += '</div>';
    return h;
  }

  function todosView(now) {
    var today = dayKey(now);
    var g = groupTodos(state.snap.todos, today, state.who);
    var m = members();

    var h = '<section class="page-head"><div><div class="label light">To-dos</div><h1 class="headline">' +
      plural(g.overdue.length + g.today.length + g.later.length + g.nodate.length, 'offene Aufgabe', 'offene Aufgaben') + '</h1></div>';
    h += '<div class="pill-row">';
    h += '<button class="pill glass' + (!state.who ? ' active' : '') + '" data-act="who" data-who="">Alle</button>';
    for (var i = 0; i < m.length; i++) {
      h += '<button class="pill glass' + (state.who === m[i] ? ' active' : '') + '" data-act="who" data-who="' + esc(m[i]) + '">' + esc(m[i]) + '</button>';
    }
    h += '</div></section>';

    h += '<div class="todo-layout"><div class="todo-form-col"><div class="card cream">';
    h += cardHead('plus', 'Neues To-do');
    h += addFormHtml(today, false);
    h += '</div>';
    h += '<button class="pill glass import-btn" data-act="modal" data-modal="import" data-list="">' + icon('download') + 'Aus Google Notizen übernehmen</button>';
    h += '</div><div class="todo-list-col">';

    var groups = [['overdue', 'Überfällig'], ['today', 'Heute'], ['later', 'Demnächst'], ['nodate', 'Irgendwann'], ['done', 'Erledigt (7 Tage)']];
    var any = false;
    for (var k = 0; k < groups.length; k++) {
      var list = g[groups[k][0]];
      if (!list.length) continue;
      any = true;
      h += '<div class="card cream todo-group"><div class="group-title ' + groups[k][0] + '">' + groups[k][1] + ' <span>' + list.length + '</span>' +
        (groups[k][0] === 'overdue' ? '<button class="group-btn" data-act="overdue-today">Alle auf heute</button>' : '') + '</div><ul class="todo-list">';
      for (var x = 0; x < list.length; x++) h += todoRow(list[x], today, { editable: true, deletable: true });
      h += '</ul></div>';
    }
    if (!any) h += '<div class="card glass-card"><div class="empty light">Noch keine To-dos. Links eins anlegen oder aus Google Notizen übernehmen.</div></div>';
    h += '</div></div>';
    return h;
  }

  function packView(now) {
    var today = dayKey(now);
    var items = packItems();
    var open = packOpen();
    var done = items.length - open;
    var headline = !items.length ? 'Packliste ist leer' : !open ? 'Alles gepackt' : done + ' von ' + items.length + ' gepackt';
    var h = '<section class="page-head"><div>' + listTabs('pack') + '<h1 class="headline">' + esc(headline) + '</h1>';
    if (items.length) h += '<div class="progress"><i style="width:' + Math.round(done / items.length * 100) + '%"></i></div>';
    h += '</div>';
    if (items.length) {
      h += '<div class="pill-row">';
      if (done) h += '<button class="pill glass" data-act="pack-uncheck">' + icon('refresh') + 'Haken entfernen</button>';
      h += '<button class="pill glass" data-act="pack-clear">' + icon('trash') + 'Liste leeren</button>';
      h += '</div>';
    }
    h += '</section>';

    if (serverOutdated()) h += '<div class="card cream outdated">' + icon('cloudOff') + '<div><b>Packliste noch nicht nutzbar</b><br>' + esc(outdatedText()) + '</div></div>';
    h += '<div class="todo-layout"><div class="todo-form-col"><div class="card cream">';
    h += cardHead('suitcase', 'Auf die Liste');
    h += addFormHtml(today, false, state.packForm);
    h += '</div>';
    h += '<button class="pill glass import-btn" data-act="modal" data-modal="import" data-list="pack">' + icon('download') + 'Aus Google Notizen übernehmen</button>';
    h += '</div><div class="todo-list-col">';

    var groups = groupPack(items, members());
    for (var k = 0; k < groups.length; k++) {
      var g = groups[k];
      h += '<div class="card cream todo-group"><div class="group-title">' + esc(g.label) + ' <span>' + (g.items.length - g.open) + '/' + g.items.length + '</span></div><ul class="todo-list">';
      for (var x = 0; x < g.items.length; x++) h += todoRow(g.items[x], today, { editable: true, deletable: true, groupWho: g.who });
      h += '</ul></div>';
    }
    if (!groups.length) h += '<div class="card glass-card"><div class="empty light">Noch nichts auf der Packliste. Links Dinge eintragen oder eure Liste aus Google Notizen übernehmen. Nach dem Urlaub „Haken entfernen“ tippen – dann ist die Liste für die nächste Reise wieder bereit.</div></div>';
    h += '</div></div>';
    return h;
  }

  function inboxCard(it, now) {
    var src = sourceMeta(it.source);
    var a = analyzeInbox(it);
    var today = dayKey(now);
    var h = '<li class="card cream inbox-item">';
    h += '<div class="inbox-head"><span class="icon-circle">' + icon(src.icon) + '</span>';
    h += '<div class="inbox-meta"><b>' + esc(src.label) + '</b>' + (it.app ? ' · ' + esc(it.app) : '') + '<br><span class="muted">' + esc(relTime(it.time, now.getTime())) + '</span></div></div>';
    var showTitle = it.title && it.title !== it.app;
    if (showTitle) h += '<div class="inbox-title">' + esc(it.title) + '</div>';
    if (it.text) h += '<div class="inbox-text">' + esc(it.text) + '</div>';
    var chips = '';
    if (a.due) {
      var near = Math.abs(diffDays(today, a.due)) < 7;
      chips += '<span class="chip today">' + icon('calendar') + esc(relDay(a.due, today)) + (near ? ' · ' + esc(shortDate(a.due)) : '') + (a.time ? ' · ' + esc(a.time) : '') + '</span>';
    }
    if (a.closure) chips += '<span class="chip overdue">Betreuung: zu oder kürzer</span>';
    if (a.action) chips += '<span class="chip">Aufgabe?</span>';
    if (chips) h += '<div class="inbox-chips">' + chips + '</div>';
    if (a.needsApp) h += '<div class="hint">' + icon('external') + 'Datum und Details stehen nur in LiveKid</div>';
    h += '<div class="inbox-actions">';
    var asEvent = a.closure || !!a.time; // Schließtag oder Uhrzeit: eher ein Termin
    h += '<button class="pill small' + (asEvent ? '' : ' dark') + '" data-act="inbox-todo" data-id="' + esc(it.id) + '">' + icon('plus') + 'Als To-do</button>';
    h += '<button class="pill small' + (asEvent ? ' dark' : '') + '" data-act="inbox-event" data-id="' + esc(it.id) + '">' + icon('calendar') + 'Als Termin</button>';
    h += '<button class="pill small" data-act="inbox-done" data-id="' + esc(it.id) + '">' + icon('check') + 'Erledigt</button>';
    var link = safeMailLink(it.link);
    if (link) h += '<a class="pill small" href="' + esc(link) + '" target="_blank" rel="noopener noreferrer">' + icon('external') + 'In Gmail</a>';
    h += '</div></li>';
    return h;
  }

  function inboxView(now) {
    var all = inboxItems();
    var f = state.inboxFilter;
    var list = [];
    var counts = { kita: 0, arzt: 0, mail: 0, sonstiges: 0 };
    for (var i = 0; i < all.length; i++) {
      counts[SOURCES[all[i].source] ? all[i].source : 'sonstiges']++;
      if (!f || all[i].source === f || (f === 'sonstiges' && !SOURCES[all[i].source])) list.push(all[i]);
    }
    var h = '<section class="page-head"><div><div class="label light">Eingang</div><h1 class="headline">' +
      (all.length ? plural(all.length, 'neue Nachricht', 'neue Nachrichten') : 'Alles gelesen') + '</h1></div>';
    h += '<div class="pill-row">';
    h += '<button class="pill glass' + (!f ? ' active' : '') + '" data-act="inbox-filter" data-val="">Alle</button>';
    var order = ['kita', 'arzt', 'mail', 'sonstiges'];
    for (var k = 0; k < order.length; k++) {
      if (!counts[order[k]]) continue;
      h += '<button class="pill glass' + (f === order[k] ? ' active' : '') + '" data-act="inbox-filter" data-val="' + order[k] + '">' +
        esc(SOURCES[order[k]].label) + ' <span class="pill-count">' + counts[order[k]] + '</span></button>';
    }
    h += '</div></section>';
    if (!list.length) {
      h += '<div class="card glass-card"><div class="empty light">Keine neuen Nachrichten. Kita- und Praxis-Benachrichtigungen kommen über MacroDroid, Mails über das Gmail-Label.</div></div>';
      return h;
    }
    h += '<ul class="inbox-list">';
    for (var j = 0; j < list.length; j++) h += inboxCard(list[j], now);
    h += '</ul>';
    if (list.length > 1) h += '<button class="pill glass" data-act="inbox-all">' + icon('check') + 'Alle ' + list.length + ' als erledigt markieren</button>';
    return h;
  }

  /** Umschalter oben unter "Listen": Einkauf | Packliste, jeweils mit Anzahl offener Einträge. */
  function listTabs(active) {
    var tabs = [['shop', 'bag', 'Einkauf', shopOpen()], ['pack', 'suitcase', 'Packliste', packOpen()]];
    var h = '<div class="seg" role="tablist" aria-label="Listen">';
    for (var i = 0; i < tabs.length; i++) {
      var on = tabs[i][0] === active;
      h += '<button class="seg-btn' + (on ? ' active' : '') + '" role="tab" aria-selected="' + on + '" data-act="view" data-view="' + tabs[i][0] + '">' +
        icon(tabs[i][1]) + tabs[i][2] + (tabs[i][3] ? '<b>' + tabs[i][3] + '</b>' : '') + '</button>';
    }
    return h + '</div>';
  }

  function shopView() {
    var items = shopItems();
    var need = shopOpen();
    var headline = !items.length ? 'Einkaufsliste' : need ? plural(need, 'Artikel', 'Artikel') + ' zu kaufen' : 'Alles eingekauft';
    var h = '<section class="page-head"><div>' + listTabs('shop') + '<h1 class="headline">' + esc(headline) + '</h1></div>';
    if (items.length) {
      h += '<div class="pill-row">';
      if (need && !state.shopEdit) h += '<button class="pill glass" data-act="shop-done-all">' + icon('check') + 'Einkauf erledigt</button>';
      h += '<button class="pill glass' + (state.shopEdit ? ' active' : '') + '" data-act="shop-edit-mode" aria-pressed="' + state.shopEdit + '">' +
        icon(state.shopEdit ? 'check' : 'pencil') + (state.shopEdit ? 'Fertig' : 'Bearbeiten') + '</button>';
      h += '</div>';
    }
    h += '</section>';
    if (state.snap && !shopSupported()) h += '<div class="card cream outdated">' + icon('cloudOff') + '<div><b>Einkaufsliste noch nicht nutzbar</b><br>' + esc(outdatedText()) + '</div></div>';
    h += queueNote();
    h += '<form class="shop-search' + (state.shopQuery ? ' has-q' : '') + '" data-form="shop" autocomplete="off">' + icon('plus') +
      '<input class="text-input" data-field="shopq" maxlength="80" enterkeyhint="done" aria-label="Artikel suchen oder neu eintragen" placeholder="Suchen oder neu eintragen" value="' + esc(state.shopQuery) + '">' +
      '<button type="button" class="shop-clear" data-act="shop-clear" aria-label="Suche leeren">' + icon('close') + '</button></form>';
    if (state.shopEdit) h += '<p class="shop-edit-hint">Artikel antippen, um Namen oder Kategorie zu ändern oder ihn zu löschen.</p>';
    h += '<div id="shop-results">' + shopResultsHtml() + '</div>';
    return h;
  }

  function shopTile(t, withCheck) {
    var on = !t.done;
    var edit = state.shopEdit;
    var ic = edit ? icon('pencil') : withCheck && on ? icon('check') : '';
    return '<button class="tile' + (on ? ' on' : '') + (edit ? ' editing' : '') + '" data-act="' + (edit ? 'shop-edit' : 'shop-toggle') + '" data-id="' + esc(t.id) + '"' +
      (edit ? '' : ' aria-pressed="' + on + '"') + '>' + ic + '<span>' + esc(t.title) + '</span></button>';
  }

  function shopResultsHtml() {
    var items = shopItems();
    var q = state.shopQuery;
    var g = groupShop(items, q);
    var h = '';
    if (shopNorm(q) && !shopFind(items, q)) {
      var cat = state.shopCat || shopGuessCat(q) || 'sonst';
      h += '<div class="card cream shop-new"><div class="shop-new-title">„' + esc(q.replace(/^\s+|\s+$/g, '')) + '“ ist neu. In welche Kategorie?</div><div class="pill-row">';
      for (var c = 0; c < SHOP_CATS.length; c++) {
        h += '<button type="button" class="pill small' + (SHOP_CATS[c][0] === cat ? ' active' : '') + '" data-act="shop-cat" data-val="' + SHOP_CATS[c][0] + '">' + icon(SHOP_CATS[c][2]) + esc(SHOP_CATS[c][1]) + '</button>';
      }
      h += '</div><button type="button" class="pill solid big" data-act="shop-create">' + icon('plus') + 'Anlegen und auf die Liste</button></div>';
    }
    if (!items.length && !shopNorm(q)) {
      var n = shopStarterItems().length;
      h += '<div class="card cream shop-start"><div class="shop-start-text"><b>Noch keine Artikel</b><br>Mit ' + n + ' üblichen Artikeln in ' + (SHOP_CATS.length - 1) +
        ' Kategorien starten (Milch, Brot, Äpfel …). Danach eigene ergänzen und Unpassendes löschen. Oder oben einfach den ersten Artikel eintippen.</div>' +
        '<button class="pill solid big" data-act="shop-starter"' + (state.shopBusy ? ' disabled' : '') + '>' + icon(state.shopBusy ? 'refresh' : 'download', state.shopBusy ? 'spin' : '') +
        (state.shopBusy ? 'Wird übernommen …' : 'Standardartikel übernehmen') + '</button></div>';
      return h;
    }
    if (g.need.length) {
      h += '<section class="shop-need"><h2 class="shop-h">Zu kaufen</h2><div class="need-groups">';
      for (var i = 0; i < g.cats.length; i++) {
        var ng = g.cats[i];
        if (!ng.need.length) continue;
        h += '<div class="need-group"><h3 class="need-h">' + icon(ng.icon) + esc(ng.label) + '</h3><div class="tiles">';
        for (var y = 0; y < ng.need.length; y++) h += shopTile(ng.need[y]);
        h += '</div></div>';
      }
      h += '</div></section>';
    } else if (!shopNorm(q)) {
      h += '<p class="shop-none">Nichts auf der Liste. Unten antippen, was fehlt.</p>';
    }
    if (g.cats.length) {
      h += '<div class="shop-cats">';
      for (var k = 0; k < g.cats.length; k++) {
        var cg = g.cats[k];
        h += '<section class="card cream shop-cat">' + cardHead(cg.icon, cg.label) + '<div class="tiles">';
        for (var x = 0; x < cg.items.length; x++) h += shopTile(cg.items[x], true);
        h += '</div></section>';
      }
      h += '</div>';
    }
    return h;
  }

  /** Suchergebnis neu zeichnen, ohne das Eingabefeld zu ersetzen (Tastatur bleibt offen). */
  function refreshShopResults() {
    var box = document.getElementById('shop-results');
    if (box) box.innerHTML = shopResultsHtml();
    var form = document.querySelector('.shop-search');
    if (form) form.className = 'shop-search' + (state.shopQuery ? ' has-q' : '');
  }

  var lastBought = { id: '', at: 0 };

  function shopToggle(id) {
    if (String(id).indexOf('tmp-') === 0) { toast('Wird noch gespeichert …'); return; }
    var f = findTodo(id);
    if (!f) return;
    var buying = !f.todo.done;
    // Nach dem Abhaken rückt der nächste Artikel nach: ein Doppeltipp soll ihn nicht mit abhaken.
    if (buying && id !== lastBought.id && Date.now() - lastBought.at < 350) return;
    if (buying) lastBought = { id: id, at: Date.now() };
    var title = f.todo.title;
    var hadQuery = !!state.shopQuery;
    state.shopQuery = ''; state.shopCat = '';
    blurActive();
    toggleTodo(id);
    if (buying) toast('„' + title + '“ abgehakt', function () { setDone([id], false); });
    if (hadQuery) window.scrollTo(0, 0);
  }

  /** Neuen Artikel anlegen oder, falls es ihn schon gibt, auf die Liste setzen. */
  function shopCreate() {
    var title = String(state.shopQuery || '').replace(/\s+/g, ' ').replace(/^\s+|\s+$/g, '');
    if (!title) return;
    if (!shopSupported()) { toast('Server-Skript veraltet – siehe Hinweis oben'); return; }
    var have = shopFind(shopItems(), title);
    if (have) {
      if (have.done) shopToggle(have.id);
      else { state.shopQuery = ''; blurActive(); render(); toast('„' + have.title + '“ steht schon auf der Liste'); }
      return;
    }
    var cat = state.shopCat || shopGuessCat(title) || 'sonst';
    state.shopQuery = ''; state.shopCat = '';
    blurActive();
    addTodo({ title: title.charAt(0).toUpperCase() + title.slice(1), who: '', due: '', list: 'shop', cat: cat });
  }

  function shopDoneAll() {
    var n = shopOpen();
    if (!n || !window.confirm(plural(n, 'Artikel', 'Artikel') + ' als eingekauft abhaken? Sie bleiben unten zum erneuten Antippen.')) return;
    var todos = state.snap.todos;
    var ids = [];
    for (var i = 0; i < todos.length; i++) if (todos[i].list === 'shop' && !todos[i].done && todos[i].id.indexOf('tmp-') !== 0) ids.push(todos[i].id);
    var undo = function () { setDone(ids, false); };
    if (queueBusy || state.queue.length) { setDone(ids, true); toast('Einkauf erledigt', undo); return; }
    var ticks = [];
    for (var k = 0; k < ids.length; k++) ticks.push({ id: ids[k], done: true });
    applyQueue(todos, ticks);
    saveSnap();
    toast('Einkauf erledigt', undo);
    queueBusy = true; // Rückgängig und weitere Haken erst nach der Sammelaktion senden
    api('list_bulk', { list: 'shop', op: 'check' }, function (err) {
      queueBusy = false;
      if (!state.snap) return;
      if (err) {
        // Einzeln nachtragen, außer der Artikel wurde inzwischen wieder geändert.
        var open = [];
        for (var j = 0; j < ids.length; j++) if (!inQueue(state.queue, ids[j])) open.push(ids[j]);
        state.queueStuck = true;
        setDone(open, true);
        return;
      }
      for (var m = 0; m < ids.length; m++) sentTicks.push({ id: ids[m], done: true, at: Date.now() });
      flushQueue();
    });
  }

  function shopStarter() {
    if (state.shopBusy) return;
    if (!shopSupported()) { toast('Server-Skript veraltet – siehe Hinweis oben'); return; }
    var have = shopItems();
    var add = [];
    var all = shopStarterItems();
    for (var i = 0; i < all.length; i++) if (!shopFind(have, all[i].title)) add.push(all[i]);
    if (!add.length) return;
    state.shopBusy = true;
    render();
    api('todo_import', { list: 'shop', items: add }, function (err, res) {
      state.shopBusy = false;
      if (err) { render(); toast(errorText(err)); return; }
      toast(plural(res.count, 'Standardartikel', 'Standardartikel') + ' übernommen');
      load(false);
    });
  }

  function openShopEdit(id) {
    var f = findTodo(id);
    if (!f) return;
    if (id.indexOf('tmp-') === 0) { toast('Wird noch gespeichert …'); return; }
    state.shopForm = { id: id, title: f.todo.title, cat: SHOP_CATS[shopCatIndex(f.todo.cat)][0] };
    state.modal = 'shop-edit';
    renderModal();
  }

  function shopEditHtml(f) {
    var h = '<form class="add-form" data-form="shop-edit" autocomplete="off">';
    h += '<label class="form-label" for="shop-title">Name</label><input id="shop-title" class="text-input" data-field="title" maxlength="80" value="' + esc(f.title) + '">';
    h += '<div class="form-label">Kategorie</div><div class="pill-row">';
    for (var c = 0; c < SHOP_CATS.length; c++) {
      h += '<button type="button" class="pill small' + (SHOP_CATS[c][0] === f.cat ? ' active' : '') + '" data-act="form-cat" data-val="' + SHOP_CATS[c][0] + '">' + icon(SHOP_CATS[c][2]) + esc(SHOP_CATS[c][1]) + '</button>';
    }
    h += '</div><div class="pill-row form-actions">';
    h += '<button type="submit" class="pill solid big">' + icon('check') + 'Speichern</button>';
    h += '<button type="button" class="pill big ghost-danger" data-act="edit-delete-shop">' + icon('trash') + 'Löschen</button>';
    return h + '</div></form>';
  }

  function saveShopEdit() {
    var e = state.shopForm;
    if (!e) return;
    var title = (e.title || '').replace(/\s+/g, ' ').replace(/^\s+|\s+$/g, '');
    if (!title) { toast(errorText('title_missing')); return; }
    var f = findTodo(e.id);
    closeModal();
    if (!f) { toast(errorText('not_found')); return; }
    var fields = {};
    if (title !== f.todo.title) fields.title = title;
    if (e.cat !== (f.todo.cat || '')) fields.cat = e.cat;
    for (var k in fields) if (fields.hasOwnProperty(k)) { patchTodo(e.id, fields); return; }
  }

  function navHtml() {
    var n = inboxItems().length;
    var items = [['home', 'home', 'Heute'], ['calendar', 'calendar', 'Kalender'], ['todos', 'list', 'To-dos'], [state.lastList, 'bag', 'Listen'], ['inbox', 'inbox', 'Eingang']];
    var h = '<nav class="bottom-nav">';
    for (var i = 0; i < items.length; i++) {
      var v = items[i][0];
      var on = state.view === v || (i === 3 && (state.view === 'shop' || state.view === 'pack'));
      // aria-label: am Handy ist die Beschriftung der inaktiven Punkte ausgeblendet
      h += '<button class="nav-item' + (on ? ' active' : '') + '" data-act="view" data-view="' + v + '" aria-label="' + items[i][2] + (v === 'inbox' && n ? ', ' + plural(n, 'neue Nachricht', 'neue Nachrichten') : '') + '"' +
        (on ? ' aria-current="page"' : '') + '>' + icon(items[i][1]) + '<span>' + items[i][2] + '</span>' +
        (items[i][0] === 'inbox' && n ? '<i class="nav-count">' + n + '</i>' : '') + '</button>';
    }
    h += '</nav>';
    var pack = state.view === 'pack';
    if (state.view === 'shop') h += '<button class="fab glass" data-act="shop-focus" aria-label="Artikel eintragen">' + icon('plus') + '</button>';
    else if (state.view === 'calendar') h += '<button class="fab glass" data-act="new-event" aria-label="Termin hinzufügen">' + icon('plus') + '</button>';
    else h += '<button class="fab glass" data-act="modal" data-modal="' + (pack ? 'add-pack' : 'add') + '" aria-label="' + (pack ? 'Auf die Packliste' : 'To-do hinzufügen') + '">' + icon('plus') + '</button>';
    return h;
  }

  var STALE_MS = 30 * 60 * 1000;
  /** "06:40" oder, wenn nicht von heute, "gestern 21:15" bzw. "14. Dez 21:15". */
  function standLabel(ms) {
    var k = dayKey(new Date(ms));
    var today = todayKey();
    if (k === today) return hhmm(ms);
    return (k === addDaysKey(today, -1) ? 'gestern' : shortDate(k)) + ' ' + hhmm(ms);
  }

  /** Hinweis, solange Haken ohne Empfang auf dem Gerät warten. */
  function queueNote() {
    if (!state.queueStuck || !state.queue.length) return '';
    return '<p class="queue-note" role="status">' + icon('cloudOff') + '<span>Keine Verbindung. ' + plural(state.queue.length, 'Änderung wird', 'Änderungen werden') + ' automatisch nachgetragen.</span></p>';
  }

  function footerStatus() {
    var s = state.snap;
    // Alter Stand (WLAN weg, Server-Fehler) soll auffallen – sonst sieht die Tafel morgens aus wie frisch.
    var stale = !!(s && !state.loading && (state.error || Date.now() - s.generated > STALE_MS));
    var h = state.view === 'shop' ? '' : queueNote();
    h += '<div class="stand' + (stale ? ' stale' : '') + '" data-act="refresh" role="button" tabindex="0">';
    if (state.loading) h += icon('refresh', 'spin') + 'Lädt …';
    else if (state.error) h += icon('cloudOff') + esc(errorText(state.error)) + (s ? ' · Stand ' + standLabel(s.generated) : '');
    else if (stale) h += icon('cloudOff') + 'Nicht aktuell · Stand ' + standLabel(s.generated) + ' · Tippen zum Aktualisieren';
    else if (s) h += 'Stand ' + hhmm(s.generated);
    if (s && s.warnings && s.warnings.length) h += ' · ' + esc(s.warnings.join(', ')) + ' nicht erreichbar';
    h += '</div>';
    return h;
  }

  function setupScreen() {
    return '<div class="setup"><div class="card cream setup-card">' +
      cardHead('home', 'Hausmanager einrichten') +
      '<p class="muted">Web-App-URL und Geräte-Schlüssel aus dem Apps-Script-Protokoll eintragen. Die Angaben bleiben nur auf diesem Gerät.</p>' +
      settingsFields() + '</div></div>';
  }

  /** Legende für "Wer macht was": Farben der Personen und Bedeutung der Symbole. */
  function legendHtml() {
    var m = members();
    var h = '<div class="legend">';
    if (m.length) {
      h += '<div class="form-label">Personen</div><div class="legend-row">';
      for (var i = 0; i < m.length; i++) h += '<span class="legend-item">' + avatar(m[i], 'small') + esc(m[i]) + '</span>';
      h += '</div>';
    }
    var syms = [['briefcase', 'Büro'], ['home', 'Homeoffice'], ['sun', 'Frei, Urlaub, Ferien'], ['health', 'Krank'], ['car', 'Unterwegs, Dienstreise'],
      ['bring', 'Bringt (mit Uhrzeit)'], ['pick', 'Holt ab (mit Uhrzeit)'], ['clock', 'Termine mit Uhrzeit (Anzahl)'], ['calendar', 'Sonstiger ganztägiger Eintrag']];
    h += '<div class="form-label">Symbole bei „Wer macht was“</div><ul class="legend-list">';
    for (var j = 0; j < syms.length; j++) h += '<li><span class="sym' + (syms[j][0] === 'bring' || syms[j][0] === 'pick' ? ' duty' : '') + '">' + icon(syms[j][0]) + '</span>' + esc(syms[j][1]) + '</li>';
    h += '</ul><p class="muted small">Erkannt werden Wörter im Kalendertitel, z. B. „Philipp Büro“, „Lau HO“, „Mama holt ab“. Antippen einer Person öffnet den Kalender.</p></div>';
    return h;
  }

  function settingsFields() {
    var c = lsGet(LS_CONFIG) || {};
    return '<form data-form="settings" autocomplete="off">' +
      '<label class="form-label" for="set-url">Web-App-URL</label><input class="text-input" id="set-url" name="url" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="https://script.google.com/macros/s/…/exec" value="' + esc(c.url || '') + '">' +
      '<label class="form-label" for="set-key">Geräte-Schlüssel</label><input class="text-input" id="set-key" name="key" type="password" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="' + (c.key ? 'gespeichert – leer lassen zum Behalten' : '') + '">' +
      '<div class="form-msg" id="settings-msg"></div>' +
      '<button type="submit" class="pill solid big">Speichern und testen</button></form>';
  }

  // ---------------------------------------------------------------- Rendern

  function render() {
    var active = document.activeElement;
    if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA') && document.getElementById('app').contains(active)) {
      state.pendingRender = true; // nicht beim Tippen zerstören
      return;
    }
    state.pendingRender = false;
    var now = new Date();
    var app = document.getElementById('app');
    if (!getConfig()) { app.innerHTML = setupScreen(); return; }
    if (!state.snap) {
      app.innerHTML = headerHtmlSafe(now) + '<div class="loading-block">' + (state.error ? icon('cloudOff') + esc(errorText(state.error)) : icon('refresh', 'spin') + 'Daten werden geladen …') + '</div>';
      return;
    }
    var body = state.view === 'calendar' ? calendarView(now) : state.view === 'todos' ? todosView(now) : state.view === 'pack' ? packView(now) : state.view === 'shop' ? shopView() :
      state.view === 'inbox' ? inboxView(now) : homeView(now);
    app.innerHTML = '<div class="page view-' + state.view + '">' + headerHtml(now) + body + footerStatus() + '</div>' + navHtml();
  }

  function headerHtmlSafe(now) {
    var saved = state.snap;
    state.snap = { events: [], todos: [], members: [] };
    var h = headerHtml(now);
    state.snap = saved;
    return h;
  }

  function renderModal() {
    var root = document.getElementById('modal-root');
    if (!state.modal) { root.innerHTML = ''; return; }
    var today = todayKey();
    var title = '', body = '';
    if (state.modal === 'add') { title = 'Neues To-do'; body = addFormHtml(today, true, state.form); }
    if (state.modal === 'add-pack') { title = 'Auf die Packliste'; body = addFormHtml(today, true, state.packForm); }
    if (state.modal === 'add-event' && state.eventForm) { title = state.eventForm.inboxId ? 'Als Termin eintragen' : 'Neuer Termin'; body = eventFormHtml(today, state.eventForm); }
    if (state.modal === 'edit' && state.editForm) { title = state.editForm.list === 'pack' ? 'Packliste bearbeiten' : 'To-do bearbeiten'; body = addFormHtml(today, true, state.editForm); }
    if (state.modal === 'shop-edit' && state.shopForm) { title = 'Artikel bearbeiten'; body = shopEditHtml(state.shopForm); }
    if (state.modal === 'settings') {
      title = 'Einstellungen';
      body = legendHtml() + settingsFields() + '<button type="button" class="pill big ghost-danger" data-act="logout">Dieses Gerät abmelden</button>' +
        '<p class="muted small">Version ' + VERSION + (state.snap ? ' · ' + esc(serverLabel()) + ' · Stand ' + hhmm(state.snap.generated) : '') + '</p>';
    }
    if (state.modal === 'import') {
      title = 'Aus Google Notizen übernehmen';
      var toPack = state.importList === 'pack';
      body = '<p class="muted">In Google Notizen die Liste öffnen, den Text markieren und kopieren, dann hier einfügen. Jede Zeile wird ' + (toPack ? 'ein Eintrag auf der Packliste' : 'ein To-do') + '; Kästchen und Spiegelstriche werden entfernt.</p>' +
        '<form data-form="import"><textarea class="text-input area" name="text" placeholder="' + (toPack ? 'Reisepässe&#10;Ladekabel&#10;Sonnencreme' : 'Milch kaufen&#10;Kita-Formular abgeben') + '"></textarea>' +
        '<button type="submit" class="pill solid big">' + icon('download') + 'Übernehmen</button></form>';
    }
    root.innerHTML = '<div class="modal-backdrop" data-act="close-modal"></div><div class="modal card cream">' +
      '<div class="modal-head"><h2>' + esc(title) + '</h2><button class="icon-btn" data-act="close-modal" aria-label="Schließen">' + icon('close') + '</button></div>' +
      body + '</div>';
    var first = root.querySelector('input,textarea');
    if (first && state.modal !== 'settings' && state.modal !== 'edit' && state.modal !== 'add-event' && state.modal !== 'shop-edit') { try { first.focus(); } catch (e) { /* iOS fokussiert nur nach Tipp */ } }
  }

  function tick() {
    var now = new Date();
    var today = dayKey(now);
    if (today !== bootDay && now.getHours() >= 3) { location.reload(); return; } // neuen Code einmal täglich laden
    var clock = document.getElementById('hm-clock');
    if (clock) clock.innerHTML = pad(now.getHours()) + ':' + pad(now.getMinutes());
    var date = document.getElementById('hm-date');
    if (date && date.innerHTML !== esc(longDate(now))) render();
    applyBodyClass();
  }

  var toastTimer = null;
  /** undo (optional): zeigt "Rückgängig" und bleibt dafür länger stehen. */
  function toast(msg, undo) {
    var el = document.getElementById('toast');
    el.innerHTML = '<span>' + esc(msg) + '</span>' + (undo ? '<button type="button">Rückgängig</button>' : '');
    el.className = 'toast show' + (undo ? ' has-undo' : '');
    clearTimeout(toastTimer);
    var hide = function () { el.className = 'toast' + (undo ? ' has-undo' : ''); };
    toastTimer = setTimeout(hide, undo ? 6000 : 3500);
    if (undo) el.querySelector('button').onclick = function () { clearTimeout(toastTimer); this.onclick = null; hide(); undo(); };
  }

  // ---------------------------------------------------------------- Daten

  function load(manual) {
    if (!getConfig() || state.loading) return;
    state.loading = true;
    if (manual) render();
    var started = Date.now();
    api('dashboard', {}, function (err, data) {
      state.loading = false;
      if (err) {
        state.error = err;
        // Schlüssel ungültig (z. B. nach rotateDeviceKey): gespeicherte Familiendaten vom Gerät entfernen.
        if (err === 'unauthorized') { forgetSnapshot(); }
        if (manual) toast(errorText(err));
      } else {
        state.error = null;
        state.snap = data;
        // Haken, die der Server beim Zusammenstellen noch nicht kannte, nicht zurückspringen lassen.
        var fresh = [];
        for (var i = 0; i < sentTicks.length; i++) if (sentTicks[i].at >= started) fresh.push(sentTicks[i]);
        sentTicks = fresh;
        applyQueue(data.todos, fresh);
        applyQueue(data.todos, state.queue);
        lsSet(LS_SNAPSHOT, data);
        flushQueue();
      }
      render();
    });
  }

  function forgetSnapshot() {
    state.snap = null;
    try { window.localStorage.removeItem(LS_SNAPSHOT); } catch (e) { /* egal */ }
  }

  function logout() {
    if (!window.confirm('Zugangsdaten und gespeicherte Daten auf diesem Gerät löschen?')) return;
    forgetSnapshot();
    state.queue = []; state.queueStuck = false; lsSet(LS_QUEUE, state.queue);
    try { window.localStorage.removeItem(LS_CONFIG); } catch (e) { /* egal */ }
    state.error = null;
    state.modal = null;
    renderModal();
    render();
  }

  function findTodo(id) {
    var list = state.snap.todos;
    for (var i = 0; i < list.length; i++) if (list[i].id === id) return { todo: list[i], index: i };
    return null;
  }

  function saveSnap() { lsSet(LS_SNAPSHOT, state.snap); render(); }

  function toggleTodo(id) {
    var f = findTodo(id);
    if (!f) return;
    if (String(id).indexOf('tmp-') === 0) { toast('Wird noch gespeichert …'); return; }
    setDone([id], !f.todo.done);
  }

  /**
   * Haken setzen oder entfernen. Gilt sofort auf dem Gerät und wartet in state.queue
   * (auch nach einem Neustart), bis der Server ihn bestätigt hat.
   */
  function setDone(ids, done) {
    for (var i = 0; i < ids.length; i++) state.queue = queuePut(state.queue, ids[i], done);
    lsSet(LS_QUEUE, state.queue);
    applyQueue(state.snap.todos, state.queue);
    saveSnap();
    flushQueue();
  }

  var FINAL_ERRORS = { not_found: true, bad_request: true, title_missing: true }; // erneutes Senden hilft nicht
  var RETRY_MS = 20000;
  var sentTicks = []; // kürzlich bestätigte Haken [{id, done, at}]
  var queueBusy = false; // es läuft höchstens eine Übertragung, damit die Reihenfolge stimmt
  var retryTimer = null;

  function flushQueue() {
    if (queueBusy || !state.queue.length || !getConfig()) return;
    clearTimeout(retryTimer);
    var item = state.queue[0];
    queueBusy = true;
    api('todo_update', { id: item.id, done: item.done }, function (err, t) {
      queueBusy = false;
      if (err && !FINAL_ERRORS[err]) {
        retryTimer = setTimeout(flushQueue, RETRY_MS);
        if (!state.queueStuck && state.queue.length) { state.queueStuck = true; render(); }
        return;
      }
      var rest = [];
      // Wurde der Haken inzwischen erneut geändert, steht ein neues Objekt in der Liste und bleibt.
      for (var i = 0; i < state.queue.length; i++) if (state.queue[i] !== item) rest.push(state.queue[i]);
      state.queue = rest;
      state.queueStuck = false;
      lsSet(LS_QUEUE, rest);
      if (!state.snap) return;
      if (err) { load(false); }
      else {
        sentTicks.push({ id: item.id, done: item.done, at: Date.now() });
        var cur = findTodo(item.id);
        if (cur && t) state.snap.todos[cur.index] = t;
        applyQueue(state.snap.todos, rest);
        saveSnap();
      }
      flushQueue();
    });
  }

  function addTodo(f) {
    f = f || state.form;
    var title = (f.title || '').replace(/\s+/g, ' ').replace(/^\s+|\s+$/g, '');
    if (!title) { toast(errorText('title_missing')); return; }
    var list = f.list === 'pack' || f.list === 'shop' ? f.list : '';
    if (list && serverOutdated()) { toast('Server-Skript veraltet – siehe Hinweis oben'); return; }
    var tmp = { id: 'tmp-' + Date.now(), title: title, who: f.who, due: list ? '' : f.due, done: false, created: Date.now(), doneAt: 0, source: 'manuell', list: list, cat: list === 'shop' ? (f.cat || '') : '' };
    var inboxId = f.inboxId || '';
    var removed = inboxId ? removeInboxLocal(inboxId) : null;
    state.snap.todos.push(tmp);
    if (list === 'pack') state.packForm = { title: '', who: f.who, due: '', list: 'pack' };
    else if (list === 'shop') { /* Suchfeld wurde schon geleert */ }
    else state.form = { title: '', who: f.who, due: '', time: '' };
    if (state.modal === 'add' || state.modal === 'add-pack') { state.modal = null; renderModal(); }
    blurActive();
    saveSnap();
    if (tmp.due && f.time && timeSupported()) tmp.time = f.time;
    var payload = { title: title, who: tmp.who, due: tmp.due };
    if (tmp.time) payload.time = tmp.time;
    if (list) payload.list = list;
    if (tmp.cat) payload.cat = tmp.cat;
    if (inboxId) payload.inbox_id = inboxId;
    api('todo_add', payload, function (err, t) {
      var cur = findTodo(tmp.id);
      if (err) {
        if (cur) state.snap.todos.splice(cur.index, 1);
        if (removed) state.snap.inbox.splice(removed.index, 0, removed.item);
        if (list === 'shop') state.shopQuery = title;
        else (list ? state.packForm : state.form).title = title;
        saveSnap();
        toast(errorText(err));
      } else {
        if (cur) state.snap.todos[cur.index] = t;
        saveSnap();
        if (inboxId) toast('To-do angelegt');
      }
    });
  }

  /** Ändert Felder eines To-dos sofort lokal und dann auf dem Server; bei Fehler zurück. */
  function patchTodo(id, fields) {
    var f = findTodo(id);
    if (!f || id.indexOf('tmp-') === 0) return false;
    var before = {};
    var payload = { id: id };
    for (var k in fields) {
      if (!fields.hasOwnProperty(k)) continue;
      before[k] = f.todo[k];
      f.todo[k] = fields[k];
      payload[k] = fields[k];
    }
    saveSnap();
    api('todo_update', payload, function (err, t) {
      var cur = findTodo(id);
      if (err) {
        if (cur) { for (var b in before) if (before.hasOwnProperty(b)) cur.todo[b] = before[b]; saveSnap(); }
        toast(errorText(err));
      } else if (cur && t) {
        state.snap.todos[cur.index] = t;
        saveSnap();
      }
    });
    return true;
  }

  function openEdit(id) {
    var f = findTodo(id);
    if (!f) return;
    if (id.indexOf('tmp-') === 0) { toast('Wird noch gespeichert …'); return; }
    state.editForm = { id: id, title: f.todo.title, who: f.todo.who || '', due: f.todo.due || '', time: f.todo.time || '', list: f.todo.list || '' };
    state.modal = 'edit';
    renderModal();
  }

  function saveEdit() {
    var e = state.editForm;
    if (!e) return;
    var title = (e.title || '').replace(/\s+/g, ' ').replace(/^\s+|\s+$/g, '');
    if (!title) { toast(errorText('title_missing')); return; }
    var f = findTodo(e.id);
    closeModal();
    if (!f) { toast(errorText('not_found')); return; }
    var fields = {};
    if (title !== f.todo.title) fields.title = title;
    if (e.who !== (f.todo.who || '')) fields.who = e.who;
    if (e.due !== (f.todo.due || '')) fields.due = e.due;
    var newTime = e.due ? (e.time || '') : '';
    if (timeSupported() && newTime !== (f.todo.time || '')) fields.time = newTime;
    for (var k in fields) if (fields.hasOwnProperty(k)) { patchTodo(e.id, fields); return; }
  }

  function postponeTodo(id) {
    var tomorrow = addDaysKey(todayKey(), 1);
    if (patchTodo(id, { due: tomorrow })) toast('Auf morgen verschoben');
  }

  function overdueToToday() {
    var today = todayKey();
    var g = groupTodos(state.snap.todos, today, state.who);
    if (!g.overdue.length) return;
    if (!window.confirm(plural(g.overdue.length, 'überfälliges To-do', 'überfällige To-dos') + ' auf heute legen?')) return;
    for (var i = 0; i < g.overdue.length; i++) patchTodo(g.overdue[i].id, { due: today });
  }

  /** Packliste: alle Haken entfernen (op 'uncheck') oder alle Einträge löschen (op 'clear'). */
  function packBulk(op) {
    var items = packItems();
    if (!items.length) return;
    var question = op === 'clear'
      ? 'Ganze Packliste löschen (' + plural(items.length, 'Eintrag', 'Einträge') + ')?'
      : 'Alle Haken entfernen? Die Einträge bleiben für die nächste Reise.';
    if (!window.confirm(question)) return;
    var todos = state.snap.todos;
    for (var i = todos.length - 1; i >= 0; i--) {
      if (todos[i].list !== 'pack') continue;
      if (op === 'clear') todos.splice(i, 1);
      else { todos[i].done = false; todos[i].doneAt = 0; }
    }
    saveSnap();
    api('list_bulk', { list: 'pack', op: op }, function (err) {
      if (err) { toast(errorText(err)); load(false); }
      else toast(op === 'clear' ? 'Packliste geleert' : 'Haken entfernt');
    });
  }

  /** Fragt nach und löscht; true, wenn gelöscht wurde. */
  function deleteTodo(id) {
    var f = findTodo(id);
    if (!f || id.indexOf('tmp-') === 0) return false;
    if (!window.confirm('„' + f.todo.title + '“ löschen?')) return false;
    state.snap.todos.splice(f.index, 1);
    saveSnap();
    api('todo_delete', { id: id }, function (err) {
      if (err) { toast(errorText(err)); load(false); }
    });
    return true;
  }

  function closeModal() {
    state.eventForm = null;
    if (state.form.inboxId) state.form = { title: '', who: '', due: '', time: '' };
    state.editForm = null;
    state.shopForm = null;
    state.modal = null;
    blurActive();
    renderModal();
    if (state.pendingRender) render();
  }

  function removeInboxLocal(id) {
    var list = inboxItems();
    for (var i = 0; i < list.length; i++) {
      if (list[i].id === id) return { index: i, item: list.splice(i, 1)[0] };
    }
    return null;
  }

  function findInbox(id) {
    var list = inboxItems();
    for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i];
    return null;
  }

  function inboxToTodo(id) {
    var it = findInbox(id);
    if (!it) return;
    state.form = { title: todoTitleFor(it), who: '', due: analyzeInbox(it).due, time: '', inboxId: id };
    state.modal = 'add';
    renderModal();
  }

  function inboxToEvent(id) {
    var it = findInbox(id);
    if (!it) return;
    if (!eventSupported()) { toast('Erst nach dem Update des Server-Skripts (Sources.gs, Api.gs, appsscript.json)'); return; }
    var a = analyzeInbox(it);
    state.eventForm = { title: eventTitleFor(it), who: '', due: a.due || todayKey(), time: a.time, minutes: 60,
      note: String(it.text || it.title || '').slice(0, 1000), inboxId: id };
    state.modal = 'add-event';
    renderModal();
  }

  function newEvent() {
    if (!eventSupported()) { toast('Erst nach dem Update des Server-Skripts (Sources.gs, Api.gs, appsscript.json)'); return; }
    state.eventForm = { title: '', who: '', due: todayKey(), time: '', minutes: 60, note: '', inboxId: '' };
    state.modal = 'add-event';
    renderModal();
  }

  function addEvent() {
    var f = state.eventForm;
    if (!f) return;
    var title = eventTitleWithWho((f.title || '').replace(/\s+/g, ' ').replace(/^\s+|\s+$/g, ''), f.who);
    if (!title) { toast(errorText('title_missing')); return; }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(f.due)) { toast(errorText('bad_date')); return; }
    var tmp = { id: 'tmp-' + Date.now(), title: title, kind: 'family', location: '', note: f.note || '', startDate: f.due, endDate: f.due, allDay: !f.time };
    if (f.time) {
      var d = parseKey(f.due);
      var hm = f.time.split(':');
      tmp.start = new Date(d.getFullYear(), d.getMonth(), d.getDate(), +hm[0], +hm[1]).getTime();
      tmp.end = tmp.start + f.minutes * 60000;
      tmp.endDate = dayKey(new Date(tmp.end - 1));
    }
    var payload = { title: title, date: f.due, time: f.time || '', minutes: f.minutes, note: f.note || '', inboxId: f.inboxId || '' };
    var removed = f.inboxId ? removeInboxLocal(f.inboxId) : null;
    state.snap.events.push(tmp);
    sortEvents(state.snap.events);
    state.eventForm = null;
    state.modal = null;
    renderModal();
    blurActive();
    saveSnap();
    api('event_add', payload, function (err, ev) {
      var list = state.snap.events;
      var idx = -1;
      for (var i = 0; i < list.length; i++) if (list[i].id === tmp.id) idx = i;
      if (err) {
        if (idx > -1) list.splice(idx, 1);
        if (removed) inboxItems().splice(removed.index, 0, removed.item);
        saveSnap();
        toast(errorText(err));
        return;
      }
      if (idx > -1) { if (ev) list[idx] = ev; else list.splice(idx, 1); }
      saveSnap();
      toast('Im Kalender eingetragen');
      if (payload.inboxId) api('inbox_update', { ids: [payload.inboxId], status: 'erledigt' }, function (e2) { if (e2) load(false); });
    });
  }

  /** Gleiche Reihenfolge wie der Server: Tag, ganztägig zuerst, dann Startzeit. */
  function sortEvents(list) {
    list.sort(function (a, b) {
      if (a.startDate !== b.startDate) return a.startDate < b.startDate ? -1 : 1;
      if (a.allDay !== b.allDay) return a.allDay ? -1 : 1;
      return (a.start || 0) - (b.start || 0);
    });
  }

  function inboxDone(ids) {
    var removed = [];
    for (var i = 0; i < ids.length; i++) {
      var r = removeInboxLocal(ids[i]);
      if (r) removed.push(r.item);
    }
    if (!removed.length) return;
    saveSnap();
    api('inbox_update', { ids: ids, status: 'erledigt' }, function (err) {
      if (err) { toast(errorText(err)); load(false); }
    });
  }

  function blurActive() {
    var a = document.activeElement;
    if (a && a.blur) a.blur();
  }

  // ---------------------------------------------------------------- Ereignisse

  function closest(el, attr, stopAt) {
    while (el && el !== stopAt && el.nodeType === 1) {
      if (el.getAttribute(attr) !== null) return el;
      el = el.parentNode;
    }
    return null;
  }

  function onClick(ev) {
    var t = closest(ev.target, 'data-act', ev.currentTarget);
    if (!t) return;
    var act = t.getAttribute('data-act');
    var id = t.getAttribute('data-id');
    if (act === 'view') {
      state.view = t.getAttribute('data-view');
      if (state.view === 'shop' || state.view === 'pack') { state.lastList = state.view; lsSet(LS_LIST, state.view); }
      if (state.view !== 'shop') state.shopEdit = false;
      blurActive(); render(); window.scrollTo(0, 0);
    }
    else if (act === 'shop-toggle') shopToggle(id);
    else if (act === 'shop-create') shopCreate();
    else if (act === 'shop-cat') { state.shopCat = t.getAttribute('data-val'); refreshShopResults(); }
    else if (act === 'shop-clear') { state.shopQuery = ''; state.shopCat = ''; blurActive(); render(); }
    else if (act === 'shop-done-all') shopDoneAll();
    else if (act === 'shop-edit-mode') { state.shopEdit = !state.shopEdit; render(); }
    else if (act === 'shop-edit') openShopEdit(id);
    else if (act === 'shop-starter') shopStarter();
    else if (act === 'shop-focus') { window.scrollTo(0, 0); var si = document.querySelector('[data-field="shopq"]'); if (si) si.focus(); }
    else if (act === 'form-cat') {
      if (state.shopForm) { syncFormFromDom(closest(t, 'data-form', ev.currentTarget)); state.shopForm.cat = t.getAttribute('data-val'); renderModal(); }
    }
    else if (act === 'edit-delete-shop') {
      var sid = state.shopForm && state.shopForm.id;
      if (sid && deleteTodo(sid)) closeModal();
    }
    else if (act === 'who') { state.who = t.getAttribute('data-who'); state.view = 'todos'; render(); }
    else if (act === 'refresh') load(true);
    else if (act === 'modal') {
      state.modal = t.getAttribute('data-modal');
      if (state.modal === 'import') state.importList = t.getAttribute('data-list') === 'pack' ? 'pack' : '';
      renderModal();
    }
    else if (act === 'pack-uncheck') packBulk('uncheck');
    else if (act === 'pack-clear') packBulk('clear');
    else if (act === 'close-modal') closeModal();
    else if (act === 'inbox-todo') inboxToTodo(id);
    else if (act === 'inbox-event') inboxToEvent(id);
    else if (act === 'new-event') newEvent();
    else if (act === 'inbox-done') inboxDone([id]);
    else if (act === 'inbox-filter') { state.inboxFilter = t.getAttribute('data-val'); render(); }
    else if (act === 'inbox-all') {
      var ids = [];
      var all = inboxItems();
      for (var i = 0; i < all.length; i++) {
        if (!state.inboxFilter || all[i].source === state.inboxFilter) ids.push(all[i].id);
      }
      if (ids.length && window.confirm(plural(ids.length, 'Nachricht', 'Nachrichten') + ' als erledigt markieren?')) inboxDone(ids);
    }
    else if (act === 'toggle') toggleTodo(id);
    else if (act === 'edit') openEdit(id);
    else if (act === 'postpone') postponeTodo(id);
    else if (act === 'overdue-today') overdueToToday();
    else if (act === 'delete') deleteTodo(id);
    else if (act === 'logout') logout();
    else if (act === 'edit-move') {
      var mv = state.editForm;
      if (mv && mv.list !== 'pack' && serverOutdated()) toast('Server-Skript veraltet – siehe Hinweis auf der Packliste');
      else if (mv) {
        var toPack = mv.list !== 'pack';
        closeModal();
        if (patchTodo(mv.id, toPack ? { list: 'pack', due: '' } : { list: '' })) toast(toPack ? 'Auf die Packliste verschoben' : 'Zu den To-dos verschoben');
      }
    }
    else if (act === 'edit-delete') {
      var editId = state.editForm && state.editForm.id;
      if (editId && deleteTodo(editId)) closeModal();
    }
    else if (act === 'form-dur') {
      if (state.eventForm) { syncFormFromDom(closest(t, 'data-form', ev.currentTarget)); state.eventForm.minutes = +t.getAttribute('data-val') || 60; renderModal(); }
    }
    else if (act === 'form-who' || act === 'form-due' || act === 'form-time') {
      var formEl = closest(t, 'data-form', ev.currentTarget);
      syncFormFromDom(formEl);
      var fs = formFor(formEl);
      var val = t.getAttribute('data-val');
      if (act === 'form-who') fs.who = val;
      if (act === 'form-due') { fs.due = val; if (!val) fs.time = ''; } // ohne Datum keine Uhrzeit
      if (act === 'form-time') { fs.time = val; if (val && !fs.due) fs.due = todayKey(); } // Uhrzeit ohne Datum = heute
      if (state.modal && document.getElementById('modal-root').contains(t)) renderModal(); else render();
    }
  }

  /** Zustand des Formulars, zu dem ein Element gehört (Bearbeiten-Dialog oder Neu-Formular). */
  function formFor(el) {
    var form = el && closest(el, 'data-form', document.body);
    if (form && form.getAttribute('data-form') === 'edit' && state.editForm) return state.editForm;
    if (form && form.getAttribute('data-form') === 'pack') return state.packForm;
    if (form && form.getAttribute('data-form') === 'event' && state.eventForm) return state.eventForm;
    if (form && form.getAttribute('data-form') === 'shop-edit' && state.shopForm) return state.shopForm;
    return state.form;
  }

  function syncFormFromDom(form) {
    if (!form) return;
    var title = form.querySelector('[data-field="title"]');
    if (title) formFor(form).title = title.value;
    var note = form.querySelector('[data-field="note"]');
    if (note) formFor(form).note = note.value;
  }

  function onInput(ev) {
    var field = ev.target.getAttribute && ev.target.getAttribute('data-field');
    if (field === 'shopq') { state.shopQuery = ev.target.value; state.shopCat = ''; refreshShopResults(); return; }
    if (field === 'title') formFor(ev.target).title = ev.target.value;
    if (field === 'note') formFor(ev.target).note = ev.target.value;
    if (field === 'due' && ev.target.value) formFor(ev.target).due = ev.target.value;
    if (field === 'time' && ev.target.value) {
      var ft = formFor(ev.target);
      var hadTime = !!ft.time;
      ft.time = ev.target.value.slice(0, 5);
      if (!ft.due) ft.due = todayKey();
      if (ft === state.eventForm && !hadTime) { syncFormFromDom(closest(ev.target, 'data-form', document.body)); renderModal(); } // Dauer einblenden
    }
    // Dubletten-Hinweis beim Tippen aktualisieren, ohne den Dialog neu zu zeichnen (Fokus bleibt)
    if ((field === 'title' || field === 'due' || field === 'time') && formFor(ev.target) === state.eventForm) refreshSimilar();
  }

  function onSubmit(ev) {
    var form = ev.target;
    var kind = form.getAttribute('data-form');
    if (!kind) return;
    ev.preventDefault();
    if (kind === 'add') { syncFormFromDom(form); addTodo(state.form); }
    if (kind === 'pack') { syncFormFromDom(form); addTodo(state.packForm); }
    if (kind === 'edit') { syncFormFromDom(form); saveEdit(); }
    if (kind === 'settings') saveSettings(form);
    if (kind === 'import') importText(form);
    if (kind === 'event') { syncFormFromDom(form); addEvent(); }
    if (kind === 'shop') shopCreate();
    if (kind === 'shop-edit') { syncFormFromDom(form); saveShopEdit(); }
  }

  function saveSettings(form) {
    var url = form.url.value.replace(/^\s+|\s+$/g, '');
    var key = form.key.value.replace(/^\s+|\s+$/g, '');
    var old = lsGet(LS_CONFIG);
    if (!key && old && old.key) key = old.key; // leer = gespeicherten Schlüssel behalten
    var msg = document.getElementById('settings-msg');
    if (!validApiUrl(url)) { msg.innerHTML = 'Bitte die Web-App-URL aus Apps Script einfügen: https://script.google.com/macros/s/…/exec'; return; }
    if (key.length < MIN_KEY_LENGTH && url !== '/api') { msg.innerHTML = 'Der Geräte-Schlüssel ist zu kurz.'; return; }
    msg.innerHTML = 'Teste Verbindung …';
    api('dashboard', {}, function (err, data) {
      if (err) { msg.innerHTML = esc(errorText(err)); return; }
      lsSet(LS_CONFIG, { url: url, key: key });
      state.snap = data;
      state.error = null;
      lsSet(LS_SNAPSHOT, data);
      state.modal = null;
      blurActive();
      renderModal();
      render();
      toast('Verbunden');
    }, { url: url, key: key });
  }

  function importText(form) {
    var text = form.text.value;
    if (!/\S/.test(text)) { toast('Bitte Text einfügen'); return; }
    var list = state.importList;
    if (list && serverOutdated()) { toast('Server-Skript veraltet – siehe Hinweis auf der Packliste'); return; }
    api('todo_import', { text: text, list: list }, function (err, res) {
      if (err) { toast(errorText(err)); return; }
      state.modal = null;
      blurActive();
      renderModal();
      toast(list === 'pack' ? plural(res.count, 'Eintrag', 'Einträge') + ' auf die Packliste übernommen' : plural(res.count, 'To-do', 'To-dos') + ' übernommen');
      load(false);
    });
  }

  function onFocusOut() {
    setTimeout(function () {
      if (state.pendingRender) render();
    }, 50);
  }

  // ---------------------------------------------------------------- Start

  function boot() {
    // Nicht in fremden Seiten einbetten lassen (Schutz vor untergeschobenen Klicks).
    if (window.top !== window.self) { document.body.innerHTML = ''; return; }
    var app = document.getElementById('app');
    var modal = document.getElementById('modal-root');
    var targets = [app, modal];
    for (var i = 0; i < targets.length; i++) {
      targets[i].addEventListener('click', onClick, false);
      targets[i].addEventListener('submit', onSubmit, false);
      targets[i].addEventListener('input', onInput, false);
      targets[i].addEventListener('change', onInput, false);
    }
    app.addEventListener('focusout', onFocusOut, false);
    try { window.localStorage.removeItem(LS_THEME); } catch (e) { /* alte Design-Wahl (bis 0.7) aufräumen */ }
    app.addEventListener('blur', onFocusOut, true);
    document.addEventListener('visibilitychange', function () { if (!document.hidden) load(false); }, false);

    window.addEventListener('online', function () { flushQueue(); load(false); }, false);

    render();
    load(false);
    flushQueue();
    setInterval(tick, 10000);
    setInterval(function () { load(false); }, REFRESH_MS);
    tick();
  }

  window.HM = {
    pad: pad, dayKey: dayKey, parseKey: parseKey, addDaysKey: addDaysKey, diffDays: diffDays,
    relDay: relDay, nextWeekday: nextWeekday, eventsOn: eventsOn, eventTimeLabel: eventTimeLabel,
    nextTimedEvent: nextTimedEvent, todoBucket: todoBucket, groupTodos: groupTodos,
    weatherInfo: weatherInfo, esc: esc, VERSION: VERSION,
    findDate: findDate, findTime: findTime, eventTitleFor: eventTitleFor, analyzeInbox: analyzeInbox, todoTitleFor: todoTitleFor, relTime: relTime,
    buildMatchers: buildMatchers, eventPeople: eventPeople, stripNames: stripNames, statusFor: statusFor,
    dutyFor: dutyFor, peopleDay: peopleDay, groupPack: groupPack, dayLanes: dayLanes, dayRange: dayRange, groupShop: groupShop, queuePut: queuePut, applyQueue: applyQueue, shopGuessCat: shopGuessCat, shopFind: shopFind, shopStarterItems: shopStarterItems, similarEvents: similarEvents, labelRoom: labelRoom, statusHeadline: statusHeadline, isNightTheme: isNightTheme, validApiUrl: validApiUrl, safeMailLink: safeMailLink
  };

  if (!window.HM_NO_BOOT) {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, false);
    else boot();
  }
})();
