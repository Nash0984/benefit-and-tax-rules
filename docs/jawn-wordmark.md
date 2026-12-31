# The JAWN logo as a reusable element

Every product in the JAWN ecosystem can carry the same logo: the product word in capitals, then a smaller JAWN with a dotted underline that explains the name in a note. Only the product word changes. `rule-browser/` uses it for RULES JAWN.

## Files

| File | What it does |
|---|---|
| `rule-browser/jawn-wordmark.js` | Defines the `<jawn-wordmark>` element. No dependencies, no inline styles. |
| `rule-browser/jawn-wordmark.css` | Its look. Colors can be set from the page (below). |

## Use it in a product

1. Copy both files into the product, next to its other scripts and styles. A product whose content security policy allows only its own files cannot link to the copy served here.
2. Load them, the script as a module:

```html
<link rel="stylesheet" href="./jawn-wordmark.css">
<script type="module" src="./jawn-wordmark.js"></script>
```

3. Place the logo. The text inside the tag shows until the script runs, so write the plain version there:

```html
<jawn-wordmark name="QC" href="/">
  <a href="/">QC</a> JAWN
</jawn-wordmark>
```

| Attribute | Meaning |
|---|---|
| `name` | The product word. Shown in capitals. The note uses it as written, so `Rules` reads "Rules Jawn is ...". |
| `href` | Where the product word links. Without it the product word is plain text. |

The note is the same for every product, so the logo reads the same across the ecosystem. For `QC` it says: "Jawn is Philadelphia slang for 'thing.' QC Jawn is one of the JAWN (Joint Access Welfare Network) family of benefit and tax products." There is no per-product description.

Changing `name` or `href` on the element updates the logo.

## Behavior

- The note opens on hover and on keyboard focus.
- A tap or click opens it too (a phone has no hover, and Safari does not focus a button on click). A click elsewhere or Escape closes it.
- Each logo has its own note and its own id, so several can share a page.

## Colors

Set these on the logo or any parent. Each falls back to the page's own `--primary`, `--navy`, `--ink` and `--bg` if it has them, and to the USWDS blue and navy otherwise.

| Property | What it colors |
|---|---|
| `--jawn-accent` | The JAWN word, and the product word on hover |
| `--jawn-name` | The product word |
| `--jawn-note-ink`, `--jawn-note-bg`, `--jawn-note-border` | The note |

## Tests

`http-api/jawn-wordmark.browser.test.js` covers hover, Escape, tap and click, several logos on one page, and a changed `name`. A product that copies the files can reuse those checks.
