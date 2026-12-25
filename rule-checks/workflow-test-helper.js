// Reads the GitHub workflows and the Cloudflare scripts as what they do, without their comments, so that a check that
// was commented out, or that may fail without stopping the run, does not look like a check that runs.
// It reads the part of YAML the workflows here use: maps, lists, one-line lists and maps, plain and quoted text, | and >-.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { REPO_ROOT } from './run-all-checks.js';

const indentOf = (line) => line.length - line.trimStart().length;
const isBlank = (line) => /^\s*(?:#.*)?$/u.test(line);
const withoutComment = (text) => (/^(?:"[^"]*"|'(?:[^']|'')*')/u.exec(text)?.[0] ?? text.replace(/(?:^|\s)#.*$/u, '')).trim();

function scalar(source) {
  const text = withoutComment(source);
  if (text === '' || text === '~' || text === 'null') return null;
  if (text === 'true' || text === 'false') return text === 'true';
  if (/^-?\d+$/u.test(text)) return Number(text);
  if (text.startsWith("'")) return text.slice(1, -1).replaceAll("''", "'");
  if (text.startsWith('"')) return JSON.parse(text);
  if (text === '{}') return {};
  if (/^\[.*\]$/u.test(text)) return text.slice(1, -1).split(',').map((part) => part.trim()).filter(Boolean).map(scalar);
  if (/^[{[&*!|>%@`]/u.test(text)) throw new Error(`The workflow reader does not know this YAML: ${text}`);
  return text;
}

export function parseWorkflow(text) {
  const lines = text.split('\n');
  let at = 0;
  const skipBlank = () => { while (at < lines.length && isBlank(lines[at])) at += 1; };

  function block(style, parent) {
    const taken = [];
    while (at < lines.length && (lines[at].trim() === '' || indentOf(lines[at]) > parent)) { taken.push(lines[at]); at += 1; }
    const indent = Math.min(...taken.filter((line) => line.trim()).map(indentOf));
    const body = taken.map((line) => line.slice(indent)).join(style.startsWith('>') ? ' ' : '\n').trimEnd();
    return style.endsWith('-') ? body : `${body}\n`;
  }
  function valueAfter(rest, indent) {
    const text = withoutComment(rest);
    if (/^[|>][-+]?$/u.test(text)) return block(text, indent);
    if (text !== '') return scalar(rest);
    skipBlank();
    if (at >= lines.length) return null;
    const next = indentOf(lines[at]);
    if (next > indent || (next === indent && lines[at].trimStart().startsWith('- '))) return node(next);
    return null;
  }
  function node(indent) {
    if (lines[at].trimStart().startsWith('- ')) {
      const list = [];
      for (skipBlank(); at < lines.length && indentOf(lines[at]) === indent && lines[at].trimStart().startsWith('- '); skipBlank()) {
        const rest = lines[at].trimStart().slice(2);
        if (/^[\w-]+:(?:\s|$)/u.test(rest)) {
          lines[at] = `${' '.repeat(indent + 2)}${rest}`;
          list.push(node(indent + 2));
        } else { at += 1; list.push(scalar(rest)); }
      }
      return list;
    }
    const map = {};
    for (skipBlank(); at < lines.length && indentOf(lines[at]) === indent; skipBlank()) {
      const found = /^([\w.-]+):(?:\s+(.*))?$/u.exec(lines[at].trim());
      if (!found) throw new Error(`The workflow reader cannot read line ${at + 1}: ${lines[at]}`);
      if (Object.hasOwn(map, found[1])) throw new Error(`Line ${at + 1} repeats ${found[1]}.`);
      at += 1;
      map[found[1]] = valueAfter(found[2] ?? '', indent);
    }
    if (at < lines.length && indentOf(lines[at]) > indent) throw new Error(`The workflow reader cannot read line ${at + 1}: ${lines[at]}`);
    return map;
  }
  skipBlank();
  return node(0);
}

export const WORKFLOWS = ['checks.yml', 'migrate-rules-database.yml', 'publish-rules-to-neon.yml', 'release-the-approved-rules.yml'];
export const readWorkflow = (name) => parseWorkflow(readFileSync(join(REPO_ROOT, '.github/workflows', name), 'utf8'));

/** The commands of a shell script in order, one per line, without comments and with continued lines joined. */
export const commandsIn = (text) => text.replace(/\s*\\\n\s*/gu, ' ').split('\n').map((line) => line.replace(/(?:^|\s)#.*$/u, '').trim()).filter(Boolean);
export const readScript = (name) => commandsIn(readFileSync(join(REPO_ROOT, 'scripts/ci', name), 'utf8'));
