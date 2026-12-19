// The JAWN ecosystem logo: a product word in capitals, then a smaller JAWN that explains the name in a note.
//
//   <jawn-wordmark name="Rules" href="#/" about="a shared catalog of benefit and tax rules."></jawn-wordmark>
//
// name   The product word, as it is written in the note. It is always shown in capitals.
// about  The end of the sentence "<name> Jawn is ...", for the note. Without it the note says the product belongs to JAWN.
// href   Where the product word links. Without it the product word is plain text.
//
// The note opens on hover and on keyboard focus, and a tap or click opens it where there is no hover. Escape or a click
// elsewhere closes it. The file has no dependencies and sets no inline styles, so a page whose content security policy
// allows only its own files can load a copy. Content inside the tag is shown until the script runs.
const SLANG = 'Jawn is Philadelphia slang for \u201Cthing.\u201D';
let lastId = 0;

class JawnWordmark extends HTMLElement {
  static observedAttributes = ['name', 'about', 'href'];

  #built = false;
  #stop = null;

  connectedCallback() {
    this.#render();
    this.#built = true;
    this.#stop = new AbortController();
    this.#listen(this.#stop.signal);
  }

  disconnectedCallback() {
    this.#stop?.abort();
    this.#stop = null;
    this.#built = false;
  }

  attributeChangedCallback() {
    if (this.#built) this.#render();
  }

  #render() {
    const name = (this.getAttribute('name') ?? '').trim();
    const about = (this.getAttribute('about') ?? '').trim() || 'one of the JAWN products.';
    const href = this.getAttribute('href');
    const noteId = this.noteId ?? (this.noteId = `jawn-note-${++lastId}`);
    const root = document.createElement('span');
    root.className = 'jawn-wordmark';
    const product = document.createElement(href ? 'a' : 'span');
    product.className = 'jawn-wordmark__name';
    if (href) product.setAttribute('href', href);
    product.textContent = name.toUpperCase();
    const jawn = document.createElement('span');
    jawn.className = 'jawn-wordmark__jawn';
    const word = document.createElement('button');
    word.type = 'button';
    word.className = 'jawn-wordmark__word';
    word.setAttribute('aria-describedby', noteId);
    word.setAttribute('aria-expanded', 'false');
    word.textContent = 'JAWN';
    const note = document.createElement('span');
    note.id = noteId;
    note.className = 'jawn-wordmark__note';
    note.setAttribute('role', 'tooltip');
    note.textContent = `${SLANG} ${name ? `${name} ` : ''}Jawn is ${about}`;
    jawn.append(word, note);
    root.append(product, ' ', jawn);
    this.replaceChildren(root);
  }

  #listen(signal) {
    const jawn = () => this.querySelector('.jawn-wordmark__jawn');
    const word = () => this.querySelector('.jawn-wordmark__word');
    const setOpen = (open) => {
      jawn()?.classList.toggle('jawn-wordmark__jawn--open', open);
      word()?.setAttribute('aria-expanded', String(open));
    };
    const isOpen = () => jawn()?.classList.contains('jawn-wordmark__jawn--open') ?? false;
    // Events from the shown parts are caught on the element, so a new render keeps working.
    this.addEventListener('click', (event) => {
      if (!event.target.closest?.('.jawn-wordmark__word')) return;
      // A click after Escape must open the note again, even where the click gives the button no focus (focus is what clears the Escape state).
      jawn()?.classList.remove('jawn-wordmark__jawn--dismissed');
      setOpen(!isOpen());
    }, { signal });
    this.addEventListener('mouseleave', () => { setOpen(false); jawn()?.classList.remove('jawn-wordmark__jawn--dismissed'); }, { signal });
    this.addEventListener('focusin', () => jawn()?.classList.remove('jawn-wordmark__jawn--dismissed'), { signal });
    document.addEventListener('click', (event) => { if (!this.contains(event.target)) setOpen(false); }, { signal });
    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      jawn()?.classList.add('jawn-wordmark__jawn--dismissed');
      setOpen(false);
      word()?.blur();
    }, { signal });
  }
}

if (typeof customElements !== 'undefined' && !customElements.get('jawn-wordmark')) {
  customElements.define('jawn-wordmark', JawnWordmark);
}

export { JawnWordmark };
