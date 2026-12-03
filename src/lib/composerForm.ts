// src/lib/composerForm.ts — the form of the message box. One line of text: one row with the buttons
// beside it. A text that does not fit there: the text has the full width, and the buttons are in one
// row under it (Composer.module.css, `data-tall`). Only order and width change: the text area stays
// the same element at the same place in the page, so the focus, the caret and the phone's keyboard stay.

// Sets the form and the height of the text. The measure is always at the width of the compact row, so
// one text has one form: the box does not jump between the two. React does not know `data-tall`.
export function fitBox(field: HTMLElement, ta: HTMLTextAreaElement): void {
  if (field.offsetWidth === 0) return; // it does not show: it keeps its form, and its next width fits it
  const top = ta.scrollTop;
  // The chat above takes the room that the box gives free: the field keeps its height during the measure.
  field.style.minHeight = `${field.offsetHeight}px`;
  field.removeAttribute("data-tall");
  ta.style.height = "auto";
  // A scroll bar would take width from the text.
  ta.style.overflowY = "hidden";
  // The text area has one row (rows=1), so its height is one line here. With no text the box is
  // compact: a long hint does not count.
  if (ta.value && ta.scrollHeight > ta.clientHeight) field.setAttribute("data-tall", "");
  ta.style.height = `${ta.scrollHeight}px`;
  ta.style.overflowY = "";
  field.style.minHeight = "";
  ta.scrollTop = top;
}

// Calls `fit` after a change of a width of one of the elements: the phone turns, a side list opens, the
// model has a longer name. Not after a change of a height: the fit itself makes that one. In the next
// frame, because a size that changes inside the observer's own call is an error of the page.
export function watchWidths(els: readonly HTMLElement[], fit: () => void): () => void {
  if (typeof ResizeObserver === "undefined") return () => {};
  const now = () => els.map((e) => e.offsetWidth).join();
  let last = now(), frame = 0;
  const ro = new ResizeObserver(() => {
    const widths = now();
    if (widths === last) return;
    last = widths;
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(fit);
  });
  for (const e of els) ro.observe(e);
  return () => { ro.disconnect(); cancelAnimationFrame(frame); };
}
