// Builds small, valid PDFs from lines of text. Used by the test suite and by
// `pubkb doctor` to check text extraction, so no third-party paper is needed.

export interface SyntheticPdfOptions {
  /** One array of lines per page. */
  pages: string[][];
  fontSize?: number;
  /** Document information dictionary entries, e.g. { Title: '…', doi: '10.…' }. */
  info?: Record<string, string>;
}

/** Makes a PDF with Helvetica text. Lines must be printable ASCII. */
export function makePdf({ pages, fontSize = 12, info }: SyntheticPdfOptions): Buffer {
  if (pages.length === 0) throw new Error('A PDF needs at least one page.');
  const leading = Math.round(fontSize * 1.25);

  // Object numbers: 1 catalog, 2 page tree, 3 font, then a page and its content stream per page.
  const pageObj = (i: number) => 4 + i * 2;
  const objects: string[] = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${pages.map((_, i) => `${pageObj(i)} 0 R`).join(' ')}] /Count ${pages.length} >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
  ];
  pages.forEach((lines, i) => {
    const text = lines.map((line) => `(${escapeText(line)}) Tj T*`).join('\n');
    const stream = `BT\n/F1 ${fontSize} Tf\n${leading} TL\n72 720 Td\n${text}\nET`;
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${pageObj(i) + 1} 0 R >>`,
      `<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`,
    );
  });

  let infoRef = '';
  if (info && Object.keys(info).length > 0) {
    objects.push(`<< ${Object.entries(info).map(([k, v]) => `/${k.replace(/[^A-Za-z0-9]/g, '')} (${escapeText(v)})`).join(' ')} >>`);
    infoRef = ` /Info ${objects.length} 0 R`;
  }

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(pdf, 'latin1'));
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefAt = Buffer.byteLength(pdf, 'latin1');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  pdf += offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R${infoRef} >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

function escapeText(line: string): string {
  if (!/^[\x20-\x7e]*$/.test(line)) throw new Error(`Synthetic PDF text must be printable ASCII: ${JSON.stringify(line)}`);
  return line.replace(/[\\()]/g, (c) => `\\${c}`);
}
