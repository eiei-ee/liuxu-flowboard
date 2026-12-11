import { readdirSync } from 'node:fs';

// Both the local server and the Worker build use this list.
const cmapDir = 'vendor/pdfjs/cmaps/';
const cmapFiles = readdirSync(new URL('../public/' + cmapDir, import.meta.url))
  .filter(name => name.endsWith('.bcmap')).sort();
export const publicAssets = [
  ['index.html', 'text/html'],
  ['board.css', 'text/css'],
  ['board.js', 'text/javascript'],
  ['workbench.js', 'text/javascript'],
  ['project-hub.js', 'text/javascript'],
  ['project-hub.css', 'text/css'],
  ['daily-work.js', 'text/javascript'],
  ['daily-work.css', 'text/css'],
  ['projects.js', 'text/javascript'],
  ['customer-records.js', 'text/javascript'],
  ['requirement-import.js', 'text/javascript'],
  ['document-reader.js', 'text/javascript'],
  ['vendor/fflate/browser.js', 'text/javascript'],
  ['vendor/fflate/LICENSE', 'text/plain'],
  ['vendor/pdfjs/pdf.min.mjs', 'text/javascript'],
  ['vendor/pdfjs/pdf.worker.min.mjs', 'text/javascript'],
  ['vendor/pdfjs/LICENSE', 'text/plain'],
  ['vendor/pdfjs/cmaps/LICENSE', 'text/plain'],
  ...cmapFiles.map(name => [cmapDir + name, 'application/octet-stream']),
];
