# T1259-VANT-EV2Q7 - home site burger menu at every width

Branch: `vant/t1259-vant-ev2q7-burger-menu` (against `axolotl` at `1ba6aebf7`).
Version: `0.8.6` (unchanged; no tag, publish or release workflow run).

## What changed

- `web/home/src/components/Nav.jsx`: the top bar no longer renders the horizontal route links. It keeps the brand, the GitHub icon, the theme switch and the burger button at every width. The burger still opens the drawer with the same route links and sections. The drawer id is `siteMenu` and `aria-controls` points at it. The closed drawer is `inert` plus `aria-hidden`, so its links stay out of the tab order. The drawer brand link now closes the drawer. Escape, focus to the close button on open, focus return to the opener on close, scrim click and link click close handlers stay wired.
- `web/home/src/styles.css`: `.menu-btn` is `inline-flex` at all widths. Removed the `min-width: 781px` rule that hid the drawer and scrim on desktop, and the `max-width: 780px` rules that hid the top links and showed the burger only on small screens. The top bar padding (`20px 0`) and the burger corner (right end of the utility buttons) are unchanged.
- `web/home/test/nav-burger.test.mjs`: new header pins N1-N6 (burger ARIA state, no route links in top bar, drawer carries the same links and close button, closed drawer inert and aria-hidden, CSS shows the burger at all widths and never hides the drawer by min-width, keyboard/focus/close handlers stay wired).

## Checks run

- `npm --prefix web/home run test:run`: PASS, 20 files / 199 tests (includes the new `nav-burger.test.mjs` 6/6 and `walk.test.mjs` 17/17).
- `npm run lint:home`: PASS (home page links/fiction/stats, web-home style on 69 files, stats up to date at v0.8.6).
- `npm run lint:docs`: PASS (style, links, frontmatter, nav, language, truthfulness on 232 docs files).
- `npm run build:home`: PASS (12/12 pages rendered).
- `npx poststruct audit web/home/dist --json`: exit 0, 0 failures and 12 warnings (existing language dash-class/code-residue warnings on content pages).
- `npm run struct:check`: PASS (no struct feed restamp needed).
- Built `web/home/dist/index.html` checked: `top-links` holds the GitHub anchor first (no route links), burger `aria-controls="siteMenu"`, drawer `id="siteMenu" aria-label="Site menu" aria-hidden="true" inert=""`.

## Notes

- The site was not viewed in a browser preview in this session; the pins grade rendered markup and CSS source, and the build + poststruct audit grade the baked artifact.
- No tag, publish or version bump was run.
