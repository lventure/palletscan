/*
 * Palletscan – scanlogica
 * Zuivere functies zonder scherm of netwerk: een scan ontleden en valideren,
 * nagaan of een pallet vernietigd is, en beslissen wat er met de scan moet
 * gebeuren. Dit bestand wordt gebruikt
 * door index.html én door de tests (tests/run.js en tests/index.html).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ScanLogic = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var DEFAULTS = {
    locationPattern: '^[A-Z][0-9]{2}$',          // één letter + twee cijfers, bv. A03
    // Vaste bestemmingen. "text" komt in kolom C; "barcode" is de
    // commando-barcode als reserve voor de sneltoets (leeg = geen).
    statuses: [
      { text: 'Klaar', barcode: 'CMDKLAAR' },
      { text: 'Uitgenomen', barcode: 'CMDUIT' },
      { text: 'Buffer', barcode: 'CMDBUFFER' }
    ],
    barcodeAnnuleren: 'CMDESC',
    barcodeCombineren: 'CMDCOMB',                // commando-barcode voor Combineer (reserve voor de toets)
    combineText: 'Samengevoegd met',             // kolom C bij combineren: deze tekst + korte code van de doelpallet
    barcodeSplitsen: 'CMDSPLIT',                 // commando-barcode voor Splitsen (reserve voor de toets)
    stockPalFrom: 14,                            // palletnummer in de stock: cijfers 14 tot 17 van de SSCC,
    stockPalLen: 4,                              // zelfde regel als Bewerking!C en Code.gs
    shortCodeFrom: 14,                           // korte palletcode: cijfers 14 tot 17 van de SSCC
    shortCodeLen: 4,                             // (de vier laatste vóór het controlecijfer)
    // Vernietigde pallets (Folielijst): een nummer in de lijst slaat op een
    // eigen SSCC (dit prefix) met dat palletnummer op de cijfers 13 tot 17.
    // 404 = ...02|00404|2, 10404 (na 9999) = ...02|10404|x: geen verwarring.
    ownSsccPrefix: '154199802502',
    palletNumberFrom: 13,
    palletNumberLen: 5
  };

  function withDefaults(cfg) {
    var out = {}, k;
    for (k in DEFAULTS) out[k] = DEFAULTS[k];
    if (cfg) for (k in cfg) if (cfg[k] !== undefined && cfg[k] !== null) out[k] = cfg[k];
    return out;
  }

  /* Ruwe invoer opschonen: stuurtekens (o.a. GS/FNC1), witruimte en een
     eventuele AIM symbology identifier vooraan (bv. "]C1", "]d2", "]Q3"). */
  function clean(raw) {
    var s = String(raw === null || raw === undefined ? '' : raw);
    s = s.replace(/[\u0000-\u001F\u007F]/g, '');
    s = s.replace(/\s+/g, '');
    s = s.replace(/^\][A-Za-z][0-9A-Za-z]/, '');
    return s;
  }

  /* GS1-controlecijfer (modulo 10) over alle cijfers behalve het laatste.
     Vanaf rechts wisselen de gewichten 3, 1, 3, 1, ... */
  function gs1CheckDigit(digitsWithoutCheck) {
    var sum = 0, weight = 3, i;
    for (i = digitsWithoutCheck.length - 1; i >= 0; i--) {
      sum += (digitsWithoutCheck.charCodeAt(i) - 48) * weight;
      weight = weight === 3 ? 1 : 3;
    }
    return (10 - (sum % 10)) % 10;
  }

  function isValidSscc(s) {
    if (!/^[0-9]{18}$/.test(s)) return false;
    return gs1CheckDigit(s.slice(0, 17)) === s.charCodeAt(17) - 48;
  }

  function err(code, message, detail) {
    return { type: 'error', code: code, message: message, detail: detail || '' };
  }

  /*
   * Eén scan (of getypte regel) ontleden.
   * Resultaat is één van:
   *   { type: 'sscc',     sscc: '18 cijfers' }
   *   { type: 'location', location: 'A03' }
   *   { type: 'status',   target: 'Buffer' }           een vaste bestemming uit de lijst
   *   { type: 'command',  command: 'ANNULEREN' | 'COMBINEREN' | 'SPLITSEN' }
   *   { type: 'error',    code, message, detail }
   */
  function parseScan(raw, cfg) {
    var c = withDefaults(cfg);
    var s = clean(raw);
    if (!s) return err('empty', 'Lege invoer');
    var upper = s.toUpperCase();
    var shown = s.length > 30 ? s.slice(0, 30) + '…' : s;

    // 1. Vaste bestemmingen: de commando-barcode (reserve voor de sneltoets),
    //    of exact de naam zelf, gescand of getypt (bv. "Buffer").
    var list = Array.isArray(c.statuses) ? c.statuses : [], i, st;
    for (i = 0; i < list.length; i++) {
      st = list[i];
      if (!st || !st.text) continue;
      if ((st.barcode && upper === String(st.barcode).toUpperCase()) ||
          upper === String(st.text).replace(/\s+/g, '').toUpperCase()) {
        return { type: 'status', target: String(st.text) };
      }
    }
    if (c.barcodeAnnuleren && upper === String(c.barcodeAnnuleren).toUpperCase()) return { type: 'command', command: 'ANNULEREN' };
    if (c.barcodeCombineren && upper === String(c.barcodeCombineren).toUpperCase()) return { type: 'command', command: 'COMBINEREN' };
    if (c.barcodeSplitsen && upper === String(c.barcodeSplitsen).toUpperCase()) return { type: 'command', command: 'SPLITSEN' };

    var pattern = new RegExp(c.locationPattern);

    // 2. SSCC: "(00)" + 18 cijfers, "00" + 18 cijfers, of 18 cijfers.
    //    Ook een GS1-barcode die met de SSCC begint en daarna nog andere
    //    gegevens bevat, bv. (00)SSCC(15)jjmmdd met de THT: alleen de SSCC
    //    telt, de rest wordt genegeerd. De scanner stuurt zo'n barcode meestal
    //    zonder haakjes door ("00" + 18 cijfers + "15" + 6 cijfers).
    var gs1 = /^00([0-9]{18})[0-9]{2}./.exec(s) || /^\(00\)([0-9]{18})\([0-9]{2,4}\)./.exec(s);
    var paren = /^\(00\)([0-9]*)$/.exec(s);
    var digits = null;
    if (gs1) {
      digits = gs1[1];
    } else if (paren) {
      digits = paren[1];
      if (digits.length !== 18) return err('sscc_length', 'SSCC moet 18 cijfers zijn', 'Gelezen: ' + digits.length + ' cijfers');
    } else if (/^[0-9]+$/.test(s)) {
      if (s.length === 20 && s.slice(0, 2) === '00') digits = s.slice(2);
      else if (s.length === 18) digits = s;
      else if (!pattern.test(upper)) {
        return err('not_sscc', 'Geen SSCC', 'Gelezen: ' + s.length + ' cijfers. Scan de barcode met (00).');
      }
    }
    if (digits !== null) {
      if (!isValidSscc(digits)) return err('sscc_check', 'SSCC ongeldig: controlecijfer fout', 'Gelezen: ' + digits);
      return { type: 'sscc', sscc: digits };
    }

    // 3. Locatie: de barcode op het rek (of de getypte invoer) is de palletplaats
    //    zelf. Ze moet exact op het locatiepatroon passen.
    if (pattern.test(upper)) return { type: 'location', location: upper };

    return err('unknown', 'Onbekende barcode', 'Gelezen: ' + shown);
  }

  /* Korte palletcode waarmee de magazijnier een pallet herkent: standaard de
     vier laatste cijfers vóór het controlecijfer (positie 14 tot 17). */
  function shortCode(sscc, cfg) {
    var c = withDefaults(cfg), s = String(sscc || '');
    var from = Math.max(1, c.shortCodeFrom | 0), len = Math.max(1, c.shortCodeLen | 0);
    return s.slice(from - 1, from - 1 + len);
  }

  function tail(sscc) { return '…' + shortCode(sscc); }

  /* Wat in kolom C komt bij combineren: "Samengevoegd met 0862". */
  function combineTarget(toSscc, cfg) {
    var c = withDefaults(cfg);
    return String(c.combineText) + ' ' + shortCode(toSscc, c);
  }

  /*
   * Lijst van vernietigde pallets (kolom A van de Folielijst) omzetten naar
   * iets om snel in op te zoeken. Aanvaard per regel:
   *   - een palletnummer van 1 tot 5 cijfers (12, 0404, 10404)
   *   - een volledige SSCC, in elke vorm die de scanner ook aanvaardt
   * Al de rest (kopje, tekst, lege cellen, #N/A) wordt overgeslagen en geteld.
   */
  function destroyedSet(values) {
    var set = { nums: Object.create(null), ssccs: Object.create(null), count: 0, ignored: 0 };
    (Array.isArray(values) ? values : []).forEach(function (v) {
      var s = clean(v);
      if (!s) return;
      if (/^[0-9]{1,5}$/.test(s)) {
        var n = parseInt(s, 10);
        if (n > 0) { if (!set.nums[n]) { set.nums[n] = true; set.count++; } }
        else set.ignored++;
        return;
      }
      var p = parseScan(s);
      if (p.type === 'sscc') { if (!set.ssccs[p.sscc]) { set.ssccs[p.sscc] = true; set.count++; } return; }
      set.ignored++;
    });
    return set;
  }

  /* Palletnummer van een eigen SSCC (cijfers 13 tot 17), of null voor een SSCC met een ander prefix. */
  function palletNumber(sscc, cfg) {
    var c = withDefaults(cfg), s = String(sscc || '');
    var prefix = String(c.ownSsccPrefix || '');
    if (!/^[0-9]{18}$/.test(s) || !prefix || s.slice(0, prefix.length) !== prefix) return null;
    var from = Math.max(1, c.palletNumberFrom | 0), len = Math.max(1, c.palletNumberLen | 0);
    var n = parseInt(s.slice(from - 1, from - 1 + len), 10);
    return n > 0 ? n : null;
  }

  function isDestroyed(sscc, set, cfg) {
    if (!set || !sscc) return false;
    if (set.ssccs && set.ssccs[sscc]) return true;
    var n = palletNumber(sscc, cfg);
    return n !== null && !!(set.nums && set.nums[n]);
  }

  function destroyedError(sscc) {
    return {
      do: 'error', code: 'destroyed', sscc: sscc,
      message: 'Pallet vernietigd',
      detail: 'Pallet ' + tail(sscc) + ' staat in de Folielijst als gebruikt. Niet wegzetten: verwittig kantoor.'
    };
  }
  function checker(check) { return typeof check === 'function' ? check : function () { return false; }; }

  /*
   * Beslissen wat er gebeurt, gegeven de open pallet (SSCC of null) en een
   * ontlede scan. "check" (optioneel) is een functie die voor een SSCC zegt
   * of de pallet vernietigd is; zo'n pallet opent niet en krijgt niets meer.
   * Resultaat is één van:
   *   { do: 'open',          sscc }
   *   { do: 'write',         sscc, target }   target = locatie of een vaste bestemming (bv. "Buffer")
   *   { do: 'combine_start', sscc }           Combineer gedrukt: deze pallet wordt leeg, scan nu de doelpallet
   *   { do: 'split_start',   sscc }           Splitsen gedrukt: haal de lijnen van deze pallet op
   *   { do: 'cancel',        sscc }
   *   { do: 'ignore' }                        niets doen (bv. dezelfde pallet opnieuw gescand)
   *   { do: 'error',         message, detail }       bij een vernietigde pallet ook code: 'destroyed' en sscc
   */
  function decide(openSscc, parsed, check, cfg) {
    var dead = checker(check);
    if (!parsed || parsed.type === 'error') {
      return { do: 'error', message: parsed ? parsed.message : 'Onbekende invoer', detail: parsed ? parsed.detail : '' };
    }
    if (parsed.type === 'sscc') {
      if (openSscc === parsed.sscc) return { do: 'ignore' };
      if (dead(parsed.sscc)) return destroyedError(parsed.sscc);
      if (!openSscc) return { do: 'open', sscc: parsed.sscc };
      return { do: 'error', message: 'Er staat nog een pallet open', detail: 'Geef pallet ' + tail(openSscc) + ' eerst een plaats of status, of annuleer.' };
    }
    if (parsed.type === 'location') {
      if (!openSscc) return { do: 'error', message: 'Eerst pallet scannen', detail: 'Locatie ' + parsed.location + ' is niet weggeschreven.' };
      if (dead(openSscc)) return destroyedError(openSscc); // lijst intussen ververst
      return { do: 'write', sscc: openSscc, target: parsed.location };
    }
    if (parsed.type === 'status') {
      if (!openSscc) return { do: 'error', message: 'Eerst pallet scannen', detail: 'Er staat geen pallet open.' };
      if (dead(openSscc)) return destroyedError(openSscc);
      return { do: 'write', sscc: openSscc, target: parsed.target };
    }
    if (parsed.type === 'command' && parsed.command === 'ANNULEREN') {
      return openSscc ? { do: 'cancel', sscc: openSscc } : { do: 'ignore' };
    }
    if (parsed.type === 'command' && parsed.command === 'COMBINEREN') {
      if (!openSscc) return { do: 'error', message: 'Eerst pallet scannen', detail: 'Scan eerst de pallet die leeg is, druk dan Combineer.' };
      if (dead(openSscc)) return destroyedError(openSscc);
      return { do: 'combine_start', sscc: openSscc };
    }
    if (parsed.type === 'command' && parsed.command === 'SPLITSEN') {
      if (!openSscc) return { do: 'error', message: 'Eerst pallet scannen', detail: 'Scan eerst de pallet, druk dan Splitsen.' };
      if (dead(openSscc)) return destroyedError(openSscc);
      if (!isOwnSscc(openSscc, cfg)) return notOwnError(openSscc);
      return { do: 'split_start', sscc: openSscc };
    }
    return { do: 'error', message: 'Onbekende invoer', detail: '' };
  }

  /*
   * Beslissen tijdens het combineren. "combine" is { from, to }: from is de
   * pallet die leeg wordt, to de doelpallet (null zolang die niet gescand is).
   * Resultaat is één van:
   *   { do: 'combine_target', from, to }           doelpallet gescand (of vervangen): wacht op bevestiging
   *   { do: 'combine_write',  from, to, target }   bevestigd: schrijf de rij weg; target = tekst voor kolom C
   *   { do: 'cancel',         sscc }
   *   { do: 'ignore' }
   *   { do: 'error',          message, detail }       bij een vernietigde pallet ook code: 'destroyed' en sscc
   * "check": zie decide. Een vernietigde pallet kan geen doelpallet zijn.
   */
  function decideCombine(combine, parsed, cfg, check) {
    var dead = checker(check);
    var from = combine && combine.from ? String(combine.from) : '';
    var to = combine && combine.to ? String(combine.to) : '';
    if (!from) return decide(null, parsed, check);
    if (!parsed || parsed.type === 'error') {
      return { do: 'error', message: parsed ? parsed.message : 'Onbekende invoer', detail: parsed ? parsed.detail : '' };
    }
    if (parsed.type === 'sscc') {
      if (parsed.sscc === from) return { do: 'error', message: 'Dat is dezelfde pallet', detail: 'Scan de pallet waarop de goederen van ' + tail(from) + ' nu liggen.' };
      if (parsed.sscc === to) return { do: 'ignore' };
      if (dead(parsed.sscc)) return destroyedError(parsed.sscc);
      return { do: 'combine_target', from: from, to: parsed.sscc };
    }
    if (parsed.type === 'command' && parsed.command === 'ANNULEREN') return { do: 'cancel', sscc: from };
    if (parsed.type === 'command' && parsed.command === 'SPLITSEN') return { do: 'error', message: 'Combineren bezig', detail: 'Scan de pallet waarop alles nu ligt, of annuleer.' };
    if (parsed.type === 'command' && parsed.command === 'COMBINEREN') {
      if (!to) return { do: 'error', message: 'Scan eerst de doelpallet', detail: 'De pallet waarop de goederen van ' + tail(from) + ' nu liggen.' };
      if (dead(from)) return destroyedError(from);  // lijst intussen ververst
      if (dead(to)) return destroyedError(to);
      return { do: 'combine_write', from: from, to: to, target: combineTarget(to, cfg) };
    }
    return { do: 'error', message: 'Scan een pallet', detail: 'Combineren bezig: scan de pallet waarop alles nu ligt, of annuleer.' };
  }

  /* ---------------------------------------------------------------------
   * Splitsen: één productlijn van een pallet verplaatsen, uitnemen of
   * vernietigen. De lijnen komen uit de kopie van de stock op het toestel
   * (opgehaald via Code.gs); elke actie gaat via de wachtrij naar het tabblad
   * Lijnscans.
   * --------------------------------------------------------------------- */
  // Wat in kolom E van Lijnscans komt. De formules in Stock invoer zoeken op deze teksten.
  var SPLIT_ACTS = { MOVE: 'Verplaatst', OUT: 'Uitgenomen', DESTROY: 'Vernietigd' };

  /* Eigen SSCC? Alleen die hebben een palletnummer in de stock (tabblad Bewerking filtert op dit prefix). */
  function isOwnSscc(sscc, cfg) {
    var c = withDefaults(cfg), s = String(sscc || ''), prefix = String(c.ownSsccPrefix || '');
    return /^[0-9]{18}$/.test(s) && !!prefix && s.slice(0, prefix.length) === prefix;
  }
  function notOwnError(sscc) {
    return { do: 'error', message: 'Geen eigen pallet', detail: 'Pallet ' + tail(sscc) + ' heeft geen eigen SSCC. Splitsen kan alleen met eigen pallets.' };
  }

  /* Palletnummer zoals de stock het kent ("404"), of '' voor een vreemde SSCC. */
  function stockPalNr(sscc, cfg) {
    if (!isOwnSscc(sscc, cfg)) return '';
    var c = withDefaults(cfg), from = Math.max(1, c.stockPalFrom | 0), len = Math.max(1, c.stockPalLen | 0);
    return String(parseInt(String(sscc).slice(from - 1, from - 1 + len), 10));
  }

  /*
   * De lijnen van één pallet uit de kopie van de stock op het toestel.
   *   cache   = { rows: [[effectief Pal NR, Pal NR, product, klant, stuks, meters]], merged: { nr: effectief nr } }
   *   journal = eigen lijnacties die nog niet in de kopie zitten, oudste eerst:
   *             [{ palnr, product, act, toNr }]. De laatste per lijn wint.
   * Zelfde regels als Code.gs: Uitgenomen of Vernietigd = weg; Verplaatst =
   * bij de doelpallet; samengevoegde pallets tellen bij hun doelpallet.
   */
  function stockLines(cache, journal, sscc, cfg) {
    var nr = stockPalNr(sscc, cfg);
    if (!nr || !cache || !Array.isArray(cache.rows)) return [];
    var merged = cache.merged || {};
    var eff = function (n) { n = String(n); return merged[n] !== undefined && merged[n] !== null ? String(merged[n]) : n; };
    var target = eff(nr), over = Object.create(null), out = [];
    (Array.isArray(journal) ? journal : []).forEach(function (j) { if (j) over[String(j.palnr) + String(j.product)] = j; });
    cache.rows.forEach(function (r) {
      if (!r || r.length < 3) return;
      var o = over[String(r[1]) + String(r[2])];
      if (o && (o.act === SPLIT_ACTS.OUT || o.act === SPLIT_ACTS.DESTROY)) return;
      var e = o && o.act === SPLIT_ACTS.MOVE ? eff(o.toNr) : String(r[0]);
      if (e === target) out.push({ palnr: String(r[1]), product: String(r[2]), klant: r[3] === null || r[3] === undefined ? '' : String(r[3]), stuks: typeof r[4] === 'number' ? r[4] : null, meters: typeof r[5] === 'number' ? r[5] : null });
    });
    return out;
  }

  /* Een getypt lijnnummer ("3" + Enter) in de lijst: geeft de index (vanaf 0), of -1. */
  function lineIndex(raw, count) {
    var s = clean(raw);
    if (!/^[0-9]{1,3}$/.test(s)) return -1;
    var n = parseInt(s, 10);
    return n >= 1 && n <= count ? n - 1 : -1;
  }

  /*
   * Beslissen tijdens het splitsen. "split" is
   *   { sscc, lines, sel, act, to }
   *   sscc  = de gescande pallet;
   *   lines = array van lijnen (null = nog niet beschikbaar);
   *   sel   = index van de gekozen lijn of null; act = gekozen actie (SPLIT_ACTS) of null;
   *   to    = doelpallet bij Verplaatst, of null.
   * "ev" is een ontlede scan (parseScan) of één van:
   *   { type: 'line', index }        lijn gekozen (tik, of nummer + Enter)
   *   { type: 'splitact', act }      actie gekozen
   *   { type: 'command', command: 'SPLITSEN' }   = bevestig
   * Resultaat is één van:
   *   { do: 'split_select', index }
   *   { do: 'split_act',    act }
   *   { do: 'split_target', to }
   *   { do: 'split_write',  sscc, line, act, to }   bevestigd: stuur de actie naar de server
   *   { do: 'split_back' }                          Annuleer met een gekozen lijn: terug naar de lijst
   *   { do: 'cancel', sscc }                        Annuleer in de lijst: splitsen sluiten
   *   { do: 'ignore' } | { do: 'error', message, detail }
   */
  function decideSplit(split, ev, cfg, check) {
    var dead = checker(check);
    var sscc = split && split.sscc ? String(split.sscc) : '';
    if (!sscc) return decide(null, ev, check, cfg);
    var lines = split && Array.isArray(split.lines) ? split.lines : null;
    var sel = split && typeof split.sel === 'number' && lines && split.sel >= 0 && split.sel < lines.length ? split.sel : null;
    var act = sel !== null && split.act ? String(split.act) : '';
    var to = act === SPLIT_ACTS.MOVE && split.to ? String(split.to) : '';
    var isCmd = function (name) { return ev && ev.type === 'command' && ev.command === name; };

    if (isCmd('ANNULEREN')) return sel !== null ? { do: 'split_back' } : { do: 'cancel', sscc: sscc };
    if (!lines) return { do: 'error', message: 'Even wachten', detail: 'De lijnen van pallet ' + tail(sscc) + ' worden opgehaald.' };
    if (!ev || ev.type === 'error') {
      return { do: 'error', message: ev ? ev.message : 'Onbekende invoer', detail: ev ? ev.detail : '' };
    }
    if (ev.type === 'line') {
      if (sel !== null) return { do: 'error', message: 'Lijn al gekozen', detail: 'Annuleer eerst om een andere lijn te kiezen.' };
      if (typeof ev.index !== 'number' || ev.index < 0 || ev.index >= lines.length) return { do: 'error', message: 'Lijn bestaat niet', detail: 'Kies een nummer van 1 tot ' + lines.length + '.' };
      return { do: 'split_select', index: ev.index };
    }
    if (ev.type === 'splitact') {
      if (sel === null) return { do: 'error', message: 'Kies eerst een lijn', detail: 'Tik op een lijn, of typ het nummer en Enter.' };
      if (ev.act !== SPLIT_ACTS.MOVE && ev.act !== SPLIT_ACTS.OUT && ev.act !== SPLIT_ACTS.DESTROY) return { do: 'error', message: 'Onbekende actie', detail: '' };
      if (ev.act === act) return { do: 'ignore' };
      return { do: 'split_act', act: ev.act };
    }
    if (ev.type === 'sscc') {
      if (act !== SPLIT_ACTS.MOVE) {
        return { do: 'error', message: 'Splitsen bezig', detail: sel === null ? 'Kies een lijn, of annuleer.' : 'Kies eerst Verplaats om een doelpallet te scannen, of annuleer.' };
      }
      if (ev.sscc === sscc) return { do: 'error', message: 'Dat is dezelfde pallet', detail: 'Scan de pallet waarop de lijn nu ligt.' };
      if (ev.sscc === to) return { do: 'ignore' };
      if (dead(ev.sscc)) return destroyedError(ev.sscc);
      if (!isOwnSscc(ev.sscc, cfg)) return notOwnError(ev.sscc);
      return { do: 'split_target', to: ev.sscc };
    }
    if (isCmd('SPLITSEN')) {
      if (sel === null) return { do: 'error', message: 'Kies eerst een lijn', detail: 'Tik op een lijn, of typ het nummer en Enter.' };
      if (!act) return { do: 'error', message: 'Kies een actie', detail: 'Verplaats, Uitgenomen of Vernietig.' };
      if (act === SPLIT_ACTS.MOVE && !to) return { do: 'error', message: 'Scan eerst de doelpallet', detail: 'De pallet waarop de lijn nu ligt.' };
      if (dead(sscc)) return destroyedError(sscc);          // lijst intussen ververst
      if (to && dead(to)) return destroyedError(to);
      return { do: 'split_write', sscc: sscc, line: lines[sel], act: act, to: to || null };
    }
    return { do: 'error', message: 'Splitsen bezig', detail: 'Kies een lijn of een actie, of annuleer.' };
  }

  return {
    DEFAULTS: DEFAULTS,
    clean: clean,
    gs1CheckDigit: gs1CheckDigit,
    isValidSscc: isValidSscc,
    parseScan: parseScan,
    shortCode: shortCode,
    combineTarget: combineTarget,
    decide: decide,
    decideCombine: decideCombine,
    decideSplit: decideSplit,
    SPLIT_ACTS: SPLIT_ACTS,
    isOwnSscc: isOwnSscc,
    lineIndex: lineIndex,
    stockPalNr: stockPalNr,
    stockLines: stockLines,
    destroyedSet: destroyedSet,
    palletNumber: palletNumber,
    isDestroyed: isDestroyed
  };
});
