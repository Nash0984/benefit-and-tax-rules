// Shared DOM helpers and constants for the Rules Jawn browser views.
// All text is inserted as text nodes (never raw HTML), and only http/https URLs become clickable links.

export const RULE_KINDS = ['parameter', 'test', 'computation', 'deadline', 'gate', 'transition', 'permission', 'validation'];

export function el(tag, attributes = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) {
    if (value === false || value === null || value === undefined) continue;
    if (name === 'class') node.className = value;
    else if (name.startsWith('on')) node.addEventListener(name.slice(2), value);
    else node.setAttribute(name, value === true ? '' : String(value));
  }
  for (const child of children.flat(Infinity)) {
    if (child !== null && child !== undefined && child !== false) {
      node.append(child instanceof Node ? child : String(child));
    }
  }
  return node;
}

export const safeLink = (url, label) => (/^https?:\/\//i.test(url ?? '')
  ? el('a', { href: url, class: 'usa-link', rel: 'noopener noreferrer', target: '_blank' }, label ?? url)
  : String(label ?? url ?? ''));

const FACT_ACRONYMS = new Set(['SNAP', 'TANF', 'SSI', 'SSDI', 'FPL', 'AGI', 'MAGI', 'EITC', 'CTC', 'CHIP', 'WIC', 'LIHEAP', 'SSN', 'HUD', 'US', 'IRS', 'ACA', 'PTC', 'OASDI', 'UI', 'FMR', 'AMI']);
const UNIT_LABELS = {
  cents: 'in cents',
  bool: 'true or false',
  count: 'count',
  days: 'days',
  months: 'months',
  percent: 'percent',
  date: 'YYYY-MM-DD',
};

export function formatFactLabel(factId, unit) {
  let raw = String(factId ?? '');
  raw = raw
    .replace(/^hh\./u, 'household ')
    .replace(/^member\./u, 'person ')
    .replace(/^tu\./u, 'tax unit ')
    .replace(/^x_/u, '')
    .replace(/([a-z0-9])([A-Z])/gu, '$1 $2')
    .replace(/[._-]+/gu, ' ')
    .trim();
  const words = raw.split(/\s+/u).filter(Boolean).map((word, index) => {
    const upper = word.toUpperCase();
    if (FACT_ACRONYMS.has(upper)) return upper;
    const lower = word.toLowerCase();
    return index === 0 ? lower.charAt(0).toUpperCase() + lower.slice(1) : lower;
  });
  const baseLabel = words.join(' ') || String(factId ?? '');
  const cleanUnit = typeof unit === 'string' ? unit.trim().toLowerCase() : '';
  if (!cleanUnit || cleanUnit === 'unspecified' || cleanUnit === 'see facts.json') return baseLabel;
  return `${baseLabel} (${UNIT_LABELS[cleanUnit] ?? unit})`;
}

