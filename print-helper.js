// Wires up the "Print / Save as PDF" button on the quotation/receipt
// document rendered by services/receipt.js.
//
// That document is opened as a blob: URL (public/admin.js and public/app.js
// do `window.open(URL.createObjectURL(new Blob([html])))`), and a blob
// document inherits the Content-Security-Policy of the page that created
// it. Since helmet's default CSP here is `script-src 'self'` (no
// 'unsafe-inline'), a plain `onclick="window.print()"` attribute is
// blocked by the browser and the button does nothing. Loading this file
// as an external, same-origin <script src="/print-helper.js"> satisfies
// 'self' and works around that restriction without loosening the CSP.
document.getElementById('printBtn')?.addEventListener('click', () => window.print());
