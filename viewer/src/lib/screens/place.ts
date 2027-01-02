/**
 * Keeps a reader's place when a button changes the page without loading a new one.
 *
 * The browser drops the keyboard to the top of the page when the control being used is taken
 * away. The layout starts `keepPlace` once, so no screen has to handle that itself. A screen that
 * knows a better place can still focus it, and is then left alone.
 */

/** How many times the page has turned to something new since it loaded. */
let turns = 0;

/** Opens another address on the same page. Its heading is read out if the button pressed goes away. */
export function visit(address: string | URL): void {
  history.pushState(null, '', address);
  turns += 1;
}

type Held = {
  element: HTMLElement;
  /** What it sits in, closest first. A removed element no longer knows this. */
  within: HTMLElement[];
  turns: number;
  /** Put here by this code, so the reader may have scrolled elsewhere since. */
  ours: boolean;
  /** Seen disabled while the reader was on it. */
  paused: boolean;
};

const nowhere = () => !document.activeElement || document.activeElement === document.body;
const isPart = (element: Element) => element.matches('li, tr');

/** Where to go, best first. Some may be hidden, so the first that takes the keyboard wins. */
function placesAfter(held: Held, added: Set<HTMLElement>): HTMLElement[] {
  const heading = [...document.querySelectorAll<HTMLElement>('main h1')];
  if (held.turns !== turns || held.element.tagName === 'H1') return heading;
  const around = held.within.filter((element) => element.isConnected);
  const near = around[0];
  if (!near) return heading;
  const arrived = [...added]
    .filter((element) => element.isConnected)
    .sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
  const inside = arrived.filter((element) => near.contains(element));
  const before = arrived.filter(
    (element) => element.compareDocumentPosition(near) === Node.DOCUMENT_POSITION_FOLLOWING,
  );
  return [
    /* "Show more" puts its lines above itself, so reading goes on at the first new one. */
    ...[...inside, ...before].filter(isPart),
    ...(near.querySelector('h1') ? heading : []),
    ...inside,
    ...near.querySelectorAll<HTMLElement>('h2, h3'),
    ...around,
    ...heading,
  ];
}

/** True once the keyboard is there. */
function moveTo(place: HTMLElement, preventScroll: boolean): boolean {
  const target = (isPart(place) && place.querySelector<HTMLElement>('a[href], button')) || place;
  const borrowed = target.tabIndex < 0 && !target.hasAttribute('tabindex');
  if (borrowed) target.tabIndex = -1;
  const suppressRing = target.tagName === 'H1' && borrowed;
  if (suppressRing) target.classList.add('programmatic-focus');
  target.focus({ preventScroll });
  const there = document.activeElement === target;
  if (borrowed || suppressRing) {
    const giveBack = () => {
      if (borrowed) target.removeAttribute('tabindex');
      if (suppressRing) target.classList.remove('programmatic-focus');
    };
    if (there) target.addEventListener('blur', giveBack, { once: true });
    else giveBack();
  }
  return there;
}

export function keepPlace(): void {
  let held: Held | undefined;
  let placing = false;
  let due = false;
  const added = new Set<HTMLElement>();

  document.addEventListener('focusin', ({ target }) => {
    if (!(target instanceof HTMLElement)) return;
    const within: HTMLElement[] = [];
    for (let up = target.parentElement; up && up !== document.body; up = up.parentElement)
      within.push(up);
    held = { element: target, within, turns, ours: placing, paused: false };
  });
  /* Leaving on purpose is not losing the place. */
  document.addEventListener('focusout', ({ target }) => {
    queueMicrotask(() => {
      if (held?.element === target && held.element.isConnected && nowhere())
        if (!held.element.matches(':disabled')) held = undefined;
    });
  });
  document.addEventListener('pointerdown', ({ target }) => {
    if (held && !(target instanceof Node && held.element.contains(target))) held = undefined;
  });
  addEventListener('popstate', () => {
    turns += 1;
  });

  const settle = () => {
    due = false;
    if (held && nowhere()) {
      const from = held;
      placing = true;
      if (!from.element.isConnected)
        placesAfter(from, added).some((place) => moveTo(place, from.ours));
      else if (from.paused && !from.element.matches(':disabled')) moveTo(from.element, true);
      placing = false;
    }
    added.clear();
  };
  new MutationObserver((changes) => {
    if (!held) return;
    if (held.element.matches(':disabled')) held.paused = true;
    if (held.element.isConnected && !held.paused) return;
    for (const { addedNodes } of changes)
      for (const node of addedNodes) if (node instanceof HTMLElement) added.add(node);
    if (due) return;
    due = true;
    /* The screen's own code goes first. */
    requestAnimationFrame(settle);
  }).observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['disabled'],
  });
}
