// Apps Script の最小限のモック。Node で .gs を読み込んで動作確認するためのもの。
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');
const { DOMParser } = require('@xmldom/xmldom');

function wrapEl(node) {
  const kids = (name, ns) => Array.from(node.childNodes).filter((c) =>
    c.nodeType === 1 && c.localName === name && (ns ? c.namespaceURI === ns.uri : !c.namespaceURI));
  return {
    getNamespace: () => ({ getPrefix: () => node.prefix || '', getURI: () => node.namespaceURI || '' }),
    getAttributes: () => Array.from(node.attributes || []).filter((a) => !/^xmlns/.test(a.name))
      .map((a) => ({ getName: () => a.localName, getValue: () => a.value })),
    getName: () => node.localName,
    getChild: (name, ns) => { const k = kids(name, ns)[0]; return k ? wrapEl(k) : null; },
    getChildren: (name, ns) => (name === undefined
      ? Array.from(node.childNodes).filter((c) => c.nodeType === 1)
      : kids(name, ns)).map(wrapEl),
    getText: () => node.textContent || '',
    getAttribute: (name) => node.hasAttribute(name) ? { getValue: () => node.getAttribute(name) } : null
  };
}

const XmlService = {
  parse(text) {
    const errors = [];
    const doc = new DOMParser({ errorHandler: { error: (e) => errors.push(e), fatalError: (e) => errors.push(e) } })
      .parseFromString(text, 'text/xml');
    if (errors.length || !doc.documentElement) throw new Error('XML parse error: ' + errors[0]);
    return { getRootElement: () => wrapEl(doc.documentElement) };
  },
  getNamespace: (uri) => ({ uri })
};

const Utilities = {
  DigestAlgorithm: { MD5: 'md5' },
  Charset: { UTF_8: 'utf8' },
  computeDigest: (alg, s) => Array.from(crypto.createHash(alg).update(s, 'utf8').digest()).map((b) => (b > 127 ? b - 256 : b)),
  sleep: () => {},
  // 日本時間で、使っている書式の文字（yyyy MM dd HH mm）だけ置き換える
  formatDate: (d, tz, f) => {
    const [y, mo, da, h, mi] = new Date(d.getTime() + 9 * 3600 * 1000).toISOString().split(/[-T:]/);
    return f.replace('yyyy', y).replace('MM', mo).replace('dd', da).replace('HH', h).replace('mm', mi);
  },
  parseCsv: (text) => parseCsv(text)
};

function parseCsv(text) {
  const rows = [];
  let row = [], field = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') q = false;
      else field += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n') { row.push(field.replace(/\r$/, '')); rows.push(row); row = []; field = ''; }
    else field += ch;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows;
}

function makeSheet(name, parent) {
  let data = [];
  const sheet = {
    name,
    getName: () => name,
    getParent: () => parent,
    getMaxRows: () => 1000,
    getMaxColumns: () => 26,
    data: () => data,
    getLastRow: () => {
      let n = data.length;
      while (n > 0 && (data[n - 1] || []).every((v) => v === '' || v === undefined)) n--;
      return n;
    },
    getLastColumn: () => data.reduce((m, r) => Math.max(m, r.length), 0),
    setFrozenRows: () => {},
    appendRow: (row) => { data[sheet.getLastRow()] = row.slice(); },
    getRange: (r, c, nr = 1, nc = 1) => {
      const range = {
        getValues: () => Array.from({ length: nr }, (_, i) =>
          Array.from({ length: nc }, (_, j) => { const v = (data[r - 1 + i] || [])[c - 1 + j]; return v === undefined ? '' : v; })),
        setValues: (vals) => {
          vals.forEach((row, i) => { data[r - 1 + i] = data[r - 1 + i] || []; row.forEach((v, j) => { data[r - 1 + i][c - 1 + j] = v; }); });
          return range;
        },
        setValue: (v) => range.setValues([[v]]),
        getValue: () => range.getValues()[0][0],
        setFontWeight: () => range,
        insertCheckboxes: () => range,
        clearDataValidations: () => range,
        clearContent: () => {
          for (let i = 0; i < nr; i++) for (let j = 0; j < nc; j++) if (data[r - 1 + i]) data[r - 1 + i][c - 1 + j] = '';
          return range;
        }
      };
      return range;
    }
  };
  return sheet;
}

function makeSpreadsheet(id) {
  const sheets = {};
  const book = {
    sheets,
    setSpreadsheetTimeZone: () => {},
    getSpreadsheetTimeZone: () => 'Asia/Tokyo',
    getId: () => id,
    getUrl: () => 'https://docs.google.com/spreadsheets/d/' + id + '/edit',
    getSheetByName: (n) => sheets[n] || null,
    insertSheet: (n) => (sheets[n] = makeSheet(n, book)),
    deleteSheet: (sh) => { delete sheets[sh.name]; }
  };
  return book;
}

function cloneSpreadsheet(src, id) {
  const copy = makeSpreadsheet(id);
  Object.keys(src.sheets).forEach((n) => {
    const sh = copy.insertSheet(n);
    src.sheets[n].data().forEach((row) => sh.appendRow(row));
  });
  return copy;
}

function loadGas(dir, { fetchMap = {}, properties = {} } = {}) {
  const books = { active: makeSpreadsheet('active') };
  const sheets = books.active.sheets;
  const fetched = [];
  const response = (url) => {
    fetched.push(url);
    if (fetchMap[url] instanceof Function) return fetchMap[url]();
    if (fetchMap[url] === undefined) return { getResponseCode: () => 404, getContentText: () => '' };
    return { getResponseCode: () => 200, getContentText: () => fetchMap[url] };
  };
  const mails = [];
  const triggers = [];
  const trigger = (fn) => {
    const chain = new Proxy({}, {
      get: (_, k) => (k === 'create' ? () => { triggers.push({ getHandlerFunction: () => fn }); } : () => chain)
    });
    return chain;
  };
  const ctx = {
    console,
    // 送り込む版（dist/）だけが使うサービス。外には出ない
    LanguageApp: { translate: (s) => '訳:' + s },
    MailApp: { sendEmail: (m) => { mails.push(m); } },
    Session: { getEffectiveUser: () => ({ getEmail: () => 'me@example.com' }) },
    LockService: { getScriptLock: () => ({ waitLock: () => {}, tryLock: () => true, releaseLock: () => {} }) },
    ScriptApp: {
      WeekDay: { MONDAY: 'MONDAY' },
      getProjectTriggers: () => triggers.slice(),
      deleteTrigger: (t) => { triggers.splice(triggers.indexOf(t), 1); },
      newTrigger: trigger,
      getService: () => ({ getUrl: () => 'https://script.example/exec' })
    },
    XmlService,
    Utilities,
    UrlFetchApp: {
      fetch: (url, opts) => response(url, opts),
      fetchAll: (reqs) => reqs.map((r) => response(r.url, r))
    },
    PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => properties[k] || null }) },
    SpreadsheetApp: {
      flush: () => {},
      getActiveSpreadsheet: () => books.active,
      openById: (id) => { if (!books[id]) throw new Error('開けません: ' + id); return books[id]; }
    },
    DriveApp: {
      getFileById: (id) => ({
        makeCopy: (name) => {
          const newId = 'copy' + Object.keys(books).length;
          books[newId] = cloneSpreadsheet(books[id], newId);
          books[newId].name = name;
          return { getId: () => newId };
        }
      })
    }
  };
  vm.createContext(ctx);
  fs.readdirSync(dir).filter((f) => f.endsWith('.gs')).sort().forEach((f) => {
    vm.runInContext(fs.readFileSync(path.join(dir, f), 'utf8'), ctx, { filename: f });
  });
  ctx.__sheets = sheets;
  ctx.__books = books;
  ctx.__fetched = fetched;
  ctx.__mails = mails;
  ctx.__triggers = triggers;
  return ctx;
}

module.exports = { loadGas };
