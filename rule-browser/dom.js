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
