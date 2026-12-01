"""Remove entries for slides that no longer exist from Quarto's search.json.

Register it in the _quarto.yml of a website project:

    project:
      post-render: _extensions/rkskmt/cleanslidekit/prune-search-index.py

This is a workaround. When only some of the pages are rendered, Quarto
(updateSearchIndex, seen in 1.10.19) reads the existing search.json and adds
or replaces entries by href, but never removes the entries of a slide that was
renamed or deleted. They stay until the whole site is rendered, and a search
hit on one opens the deck without reaching a slide. The proper fix is for
Quarto to drop all entries of a page before adding the new ones.

An entry is kept when its page exists in the output directory and its anchor
is the id of an element on that page.
"""

import html
import json
import os
import re
from pathlib import Path

ID = re.compile(r'\sid="([^"]*)"')


def page_ids(path):
    """The ids of all elements on a page, or None when there is no such page."""
    if not path.exists():
        return None
    return {html.unescape(i) for i in ID.findall(path.read_text(encoding="utf-8"))}


def main():
    site = Path(os.environ["QUARTO_PROJECT_OUTPUT_DIR"])
    index = site / "search.json"
    entries = json.loads(index.read_text(encoding="utf-8"))

    ids = {}
    kept = []
    for entry in entries:
        page, _, anchor = entry["href"].partition("#")
        if page not in ids:
            ids[page] = page_ids(site / page)
        if ids[page] is not None and (not anchor or anchor in ids[page]):
            kept.append(entry)

    removed = len(entries) - len(kept)
    if removed:
        text = json.dumps(kept, indent=2, ensure_ascii=False)
        index.write_text(text, encoding="utf-8", newline="\n")
        print(f"search.json: removed {removed} entries for slides that no longer exist")


if __name__ == "__main__":
    main()
