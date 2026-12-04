'use strict';

const vscode = require('vscode');
const docs = require('./data/docs');

const ASSIGN_OPS = ['??=', '?=', ':=', '+=', '=+', '.=', '=.', '='];
// <export> NOM[flag]:override:override <op>
const ASSIGN_RE = /^(\s*)(export\s+)?([A-Za-z0-9_\-${}\/.+~]+)((?:\[[^\]]+\])?)((?::[A-Za-z0-9_\-${}.+~\/]+)*)\s*(\?\?=|\?=|:=|\+=|=\+|\.=|=\.|=)/;
const INHERIT_RE = /^\s*(inherit|inherit_defer)\s/;
// Variables suffixed with a name: PREFERRED_PROVIDER_virtual/kernel, BBFILE_PRIORITY_meta-foo…
const PREFIX_VARS = [
  'PREFERRED_PROVIDER', 'PREFERRED_VERSION', 'BBFILE_PATTERN', 'BBFILE_PRIORITY',
  'LAYERDEPENDS', 'LAYERSERIES_COMPAT', 'LAYERVERSION', 'LAYERRECOMMENDS',
];

function anchor(s) {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-');
}

function md(header, body, link) {
  const m = new vscode.MarkdownString();
  m.appendCodeblock(header, 'bitbake');
  if (body) {
    m.appendMarkdown('\n' + body + '\n');
  }
  if (link) {
    m.appendMarkdown(`\n\n[Yocto Project documentation](${link})`);
  }
  return m;
}

/** Collects assignments of `name` in the document (follows `\` continuations). */
function findAssignments(document, name, max = 8) {
  const out = [];
  for (let i = 0; i < document.lineCount && out.length < max; i++) {
    const text = document.lineAt(i).text;
    const m = ASSIGN_RE.exec(text);
    if (!m || m[3] !== name) continue;
    let full = text.trim();
    let j = i;
    while (/\\\s*$/.test(document.lineAt(j).text) && j + 1 < document.lineCount && j - i < 6) {
      j++;
      full += '\n' + document.lineAt(j).text;
    }
    if (j - i >= 6 && /\\\s*$/.test(document.lineAt(j).text)) full += '\n    ...';
    out.push({ line: i, text: full });
  }
  return out;
}

/** Finds a function/task definition (shell, python or def) in the document. */
function findFunction(document, name) {
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`^\\s*(?:fakeroot\\s+)?(?:(python)\\s+)?(?:(def)\\s+)?${esc}(?::[\\w\${}-]+)*\\s*\\(([^)]*)\\)`);
  for (let i = 0; i < document.lineCount; i++) {
    const text = document.lineAt(i).text;
    const m = re.exec(text);
    if (m) {
      const kind = m[2] ? 'python def' : m[1] ? 'python' : 'shell';
      return { line: i, text: text.trim(), kind };
    }
  }
  return null;
}

/** True if `lineNo` is inside the body of a shell function/task (not python/def). */
function inShellFunction(document, lineNo) {
  for (let i = lineNo; i >= 0; i--) {
    const t = document.lineAt(i).text;
    if (i < lineNo && /^\}/.test(t)) return false;
    if (/^\s*(fakeroot\s+)?(python|def)\b/.test(t)) return false;
    if (/^\s*(fakeroot\s+)?(export\s+)?[\w\-${}.:]+\s*\(\s*\)\s*\{/.test(t)) return i < lineNo;
  }
  return false;
}

function localSection(document, name) {
  const assigns = findAssignments(document, name);
  if (!assigns.length) return '';
  let s = '\n\n---\n**In this file:**\n';
  s += '\n```bitbake\n' + assigns.map((a) => a.text).join('\n') + '\n```\n';
  s += assigns.map((a) => `line ${a.line + 1}`).join(', ');
  return s;
}

function provideHover(document, position) {
  const line = document.lineAt(position.line).text;
  const col = position.character;

  // No hover inside comments
  if (/^\s*#/.test(line)) return null;

  // 1. Assignment operator
  const am = ASSIGN_RE.exec(line);
  if (am) {
    const op = am[6];
    const end = am[0].length;
    const start = end - op.length;
    if (col >= start && col < end && docs.operators[op]) {
      return new vscode.Hover(
        md(`(operator) ${op}`, docs.operators[op],
          `${docs.BB}/bitbake-user-manual-metadata.html#basic-syntax`),
        new vscode.Range(position.line, start, position.line, end));
    }
  }

  // 2. Class names on an inherit line
  if (INHERIT_RE.test(line)) {
    const kwEnd = line.search(/inherit(_defer)?/) + line.match(/inherit(_defer)?/)[0].length;
    if (col > kwEnd) {
      const r = document.getWordRangeAtPosition(position, /[A-Za-z0-9_\-.+]+/);
      if (r) {
        const cls = document.getText(r);
        const doc = docs.classes[cls];
        return new vscode.Hover(
          md(`(class) ${cls}.bbclass`, doc || '_No documentation for this class yet._',
            doc ? `${docs.REF}/classes.html#ref-classes-${anchor(cls)}` : null), r);
      }
    }
  }

  const range = document.getWordRangeAtPosition(position, /[A-Za-z_][A-Za-z0-9_\-]*/);
  if (!range) return null;
  const word = document.getText(range);
  const before = line.slice(0, range.start.character);
  const after = line.slice(range.end.character);

  // 3. :append / :prepend / :remove
  if (before.endsWith(':') && docs.overrideOps[word]) {
    return new vscode.Hover(
      md(`(override) :${word}`, docs.overrideOps[word],
        `${docs.BB}/bitbake-user-manual-metadata.html#appending-and-prepending-override-style-syntax`),
      range);
  }

  // 4. Tasks
  if (word.startsWith('do_')) {
    const fn = findFunction(document, word);
    let body = docs.tasks[word] || (fn ? '' : '_No documentation for this task yet._');
    if (fn) body += `\n\n---\n**Defined at line ${fn.line + 1}** (${fn.kind}):\n\n\`\`\`bitbake\n${fn.text}\n\`\`\``;
    return new vscode.Hover(
      md(`(task) ${word}`, body,
        docs.tasks[word] ? `${docs.REF}/tasks.html#ref-tasks-${anchor(word.slice(3))}` : null),
      range);
  }

  // 5. Keywords (with a little context to avoid false positives)
  const kw = docs.keywords[word];
  if (kw) {
    let ok = true;
    if (word === 'after' || word === 'before') ok = /^\s*addtask\b/.test(line);
    else if (word === 'python' || word === 'def' || word === 'fakeroot') ok = /^\s*(fakeroot\s+)?(python|def)\b/.test(line) || /^\s*fakeroot\b/.test(line);
    else if (word === 'd' || word === 'bb' || word === 'oe') ok = /^\s*[.)]/.test(after) || /^\s*,/.test(after);
    else if (['inherit', 'inherit_defer', 'include', 'include_all', 'require', 'export', 'unset', 'addtask', 'deltask', 'addhandler', 'EXPORT_FUNCTIONS'].includes(word)) ok = before.trim() === '';
    if (ok) return new vscode.Hover(md(`(keyword) ${word}`, kw, `${docs.BB}/bitbake-user-manual-metadata.html`), range);
  }

  // 6. Shell commands inside shell tasks (install, cp, sed…)
  if (docs.commands[word] && /^\s*$|[;&|(`]\s*$|\b(then|do|else)\s*$/.test(before) && inShellFunction(document, position.line)) {
    return new vscode.Hover(md(`(command) ${word}`, docs.commands[word]), range);
  }

  // 7. Documented variables
  let varName = word;
  let varDoc = docs.variables[word];
  if (!varDoc) {
    const p = PREFIX_VARS.find((v) => word.startsWith(v + '_'));
    if (p) { varName = p; varDoc = docs.variables[p]; }
  }
  const local = localSection(document, word);
  if (varDoc) {
    return new vscode.Hover(
      md(`(variable) ${word}`, varDoc + local, `${docs.REF}/variables.html#term-${varName}`),
      range);
  }

  // 8. Function defined in this file
  const fn = findFunction(document, word);
  if (fn) {
    return new vscode.Hover(
      md(`(${fn.kind} function) ${word}`, `**Defined at line ${fn.line + 1}**:\n\n\`\`\`bitbake\n${fn.text}\n\`\`\``),
      range);
  }

  // 9. Undocumented variable assigned in this file
  if (local) {
    return new vscode.Hover(md(`(variable) ${word}`, local.replace(/^\n\n---\n/, '')), range);
  }
  return null;
}

function activate(context) {
  context.subscriptions.push(
    vscode.languages.registerHoverProvider({ language: 'bitbake' }, { provideHover }),
  );
}

function deactivate() {}

module.exports = { activate, deactivate, _test: { provideHover, ASSIGN_RE } };
