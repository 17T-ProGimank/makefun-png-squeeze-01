# Squeeze screenshots into the smallest PNG

[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/c/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/17T-ProGimank/makefun-png-squeeze-01/rank.svg)](https://make.fun/c/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/17T-ProGimank/makefun-png-squeeze-01/reward.svg)](https://make.fun/c/png-squeeze-01-run-20261127)

A deterministic Node 22 program that losslessly re-encodes each 1280x720
RGBA screenshot in `/input/<id>/image.png` as the smallest PNG it can,
writing `/output/<id>/image.png`.

How it works:

- Decodes the stored input PNG to raw RGBA (its own decoder, all five
  filters, all accepted colour types).
- Analyses each image — opaque? grey? at most 256 distinct colours? — and
  picks the smallest colour type that holds it exactly: palette (type 3,
  entries ordered by frequency or by luminance, transparent entries first
  so tRNS stays short), grey (0), grey+alpha (4), RGB (2) with a tRNS key
  when there is a single fully-transparent colour, else RGBA (6).
  Fully-transparent pixels keep their colours exactly.
- For each candidate form it tries several per-row filter schemes — fixed
  filters 0–4, minimum-sum, fewest-distinct-pairs, and brute force (each
  row's five filters weighed by a real level-4 deflate against the
  preceding 32 KiB) — screens them with zlib level 6, then re-compresses
  the best candidates with zlib level 9 (memLevel 9, default strategy on
  the best two, filtered strategy on the winner) and keeps the smallest
  file. It also tries its own DEFLATE encoder on the winner — lazy-match
  LZ77 with 4096-entry hash chains (no early stop on long matches) plus
  dynamic/fixed Huffman, block-split — and keeps its stream only when it
  is smaller and inflates back byte-exact.
- Emits only IHDR / PLTE / tRNS / IDAT / IEND, bit depth 8, no interlace.
  Deterministic: fixed iteration order, no clock, no randomness, no I/O
  outside `/input`, `/output` and `/bot`. Node 22 standard library only.

Practice set (kit scorer): **711,421** — per instance 723,193 / 725,250 /
678,629 / 695,486 / 747,965 / 689,890 / 703,447 / 727,512; the house
baseline fixed-paeth 1.0.0 scores 420,399 on the same set. Runtime ~34 s
of CPU work for all 8 images locally (two runs byte-identical), inside
the 60 s budget.

Run it with:

```sh
node main.ts
```

It reads `/input` and writes `/output` by default; set the
`MAKEFUN_INPUT_DIR` and `MAKEFUN_OUTPUT_DIR` environment variables to
point it elsewhere.

Built for the [make.fun bounty](https://make.fun/c/png-squeeze-01-run-20261127).
Try make.fun yourself: https://make.fun/r/m4psg5rh
