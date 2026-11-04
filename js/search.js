// Search for /writing, /notes and /resources.
//
// The form is a plain GET, so ?q= is a shareable URL — the 404 page submits to it
// too. This script only does anything when that parameter is present: it fetches
// /search.json once and replaces the tab's list with ranked results across every
// section, because nobody remembers which tier they filed something under.
//
// Ranking is the one the server used to apply: every term must match somewhere, and
// a hit in the title outweighs a tag, which outweighs the description, which
// outweighs the body. People half-remember titles far more often than sentences.

(() => {
  "use strict";

  const query = new URLSearchParams(location.search).get("q")?.trim() ?? "";
  if (!query) return;

  const input = document.getElementById("q");
  if (input) input.value = query;

  const summary = document.querySelector("[data-summary]");
  const results = document.querySelector("[data-results]");

  document.title = `Search: ${query} — Yaolin Ge`;
  document.querySelectorAll(".tabs a").forEach((a) => a.removeAttribute("aria-current"));

  const terms = [...new Set(query.toLowerCase().split(/\s+/).filter(Boolean))];

  function score(item) {
    const title = item.title.toLowerCase();
    const tags = item.tags.join(" ").toLowerCase();
    const description = item.description.toLowerCase();
    const body = item.body.toLowerCase();
    let total = 0;

    for (const term of terms) {
      let s = 0;
      if (title.includes(term)) s += title.startsWith(term) ? 100 : 60;
      if (tags.includes(term)) s += 40;
      if (description.includes(term)) s += 20;
      if (s === 0 && body.includes(term)) s += 5;
      if (s === 0) return 0;
      total += s;
    }
    return total;
  }

  const escape = (s) => s.replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

  function row(item) {
    const description = item.description
      ? `\n    <span class="entry-desc">${escape(item.description)}</span>` : "";
    const tags = item.tags.length
      ? `<span class="tags">${item.tags.map((t) => `<span>#${escape(t)}</span>`).join("")}</span>` : "";
    return `<li class="entry">
    <a class="entry-title" href="${item.url}">${escape(item.title)}</a>${description}
    <span class="meta"><time datetime="${item.date}">${item.display}</time>${tags}</span>
</li>`;
  }

  function show(message, list) {
    summary.textContent = message;
    summary.hidden = false;
    const replacement = document.createElement(list ? "ul" : "p");
    replacement.setAttribute("data-results", "");
    if (list) {
      replacement.className = "entry-list";
      replacement.innerHTML = list;
    } else {
      replacement.className = "meta";
      replacement.hidden = true;
    }
    results.replaceWith(replacement);
  }

  // A clear link next to the form, matching what the server-rendered page offered.
  const form = document.querySelector("form.search");
  if (form) {
    const clear = document.createElement("a");
    clear.href = location.pathname;
    clear.textContent = "Clear";
    form.appendChild(clear);
  }

  fetch("/search.json")
    .then((r) => {
      if (!r.ok) throw new Error(r.status);
      return r.json();
    })
    .then((items) => {
      const hits = items
        .map((item) => ({ item, s: score(item) }))
        .filter((x) => x.s > 0)
        .sort((a, b) => b.s - a.s || b.item.date.localeCompare(a.item.date))
        .map((x) => x.item);

      if (hits.length === 0) {
        show(`No matches for “${query}”.`, null);
      } else {
        show(`${hits.length} match${hits.length === 1 ? "" : "es"} across all sections`, hits.map(row).join("\n"));
      }
    })
    .catch(() => show("Search is unavailable right now.", null));
})();
