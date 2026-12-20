// pdf.js (Mozilla's PDF engine, the one inside Firefox), set up once for the
// app's own PDF viewer (components/PdfPages). Everything ships with the app:
// the worker is bundled by Vite, and the resources pdf.js loads by name —
// the 14 standard fonts, the image decoders (JBIG2/JPEG 2000, common in
// scanned drawing sets) and the colour profile — are copied to /pdfjs/ by
// vite.config.ts. No network, no CDN.

import { GlobalWorkerOptions, PixelsPerInch, getDocument } from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'

GlobalWorkerOptions.workerSrc = workerUrl

/** CSS pixels per PDF point: a page at zoom 1 is its printed size. */
export const CSS_UNITS = PixelsPerInch.PDF_TO_CSS_UNITS

/** The worker fetches these itself, so they are absolute. */
const asset = (dir: string) => new URL(`/pdfjs/${dir}/`, window.location.origin).href

export function loadPdf(url: string) {
  return getDocument({
    url: new URL(url, window.location.origin).href,
    standardFontDataUrl: asset('standard_fonts'),
    wasmUrl: asset('wasm'),
    iccUrl: asset('iccs'),
  })
}
