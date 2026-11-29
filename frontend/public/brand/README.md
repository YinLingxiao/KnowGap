# Aporia · 知隙 — 02B

Approved identity: two softly curved book pages separated by negative space,
paired with the Aporia serif wordmark. Neutral monochrome only.
The product was renamed from KnowGap to Aporia; file names keep the `knowgap-`
prefix so existing references and installs keep working.

- `knowgap-logo.svg`: book symbol; two paths, inherits `currentColor` when inline.
- `knowgap-wordmark.svg`: fixed Aporia serif outlines with a split A sized for
  compact interface use.
- `knowgap-lockup.svg`: horizontal symbol + wordmark with the book aligned to
  the capital A. The p descender extends below the book.
- `knowgap-lockup-preview.png`: light-background export of the current lockup.
- `knowgap-app-icon.svg` / `.png`: charcoal tile and white mark for favicons and Apple touch icons.
- `Brand.tsx` / `Brand.module.css`: theme-aware UI mark and masked vector wordmark.
- Desktop PNG/ICO and backend ICO use the same book mark on a neutral tile.

Use the symbol alone at small sizes. Keep the center gap clear. Do not substitute
a system font for the outlined wordmark. The old `knowgap-logo-v1.png` is retained
only as a historical asset and is no longer referenced by the application.
