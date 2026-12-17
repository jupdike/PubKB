// Marking a work's text layer garbled, on the human's word only (DATA-MODEL.md, "A garbled text layer").
// pdftotext judges only whether a PDF has a text layer at all: a scan with a poor OCR layer passes, and its
// text reads "L&y's" for Lévy's. The human can say so. Then pubkb_read_text and pubkb_get tell an agent to
// read the page images, the clipper leaves the text alone, and an abstract transcribed from the pages (or
// given by the human) can be filed without being in the text word for word (src/core/abstract.ts).
//
// The mark lives in the meta file only (text.garbled): it changes nothing in the brain. It belongs to the
// PDF on disk, so a PDF that replaces this one starts unmarked.

import { libraryKey } from './abstract.ts';
import { type GarbledMark, readMeta, writeMeta } from './meta.ts';

export type MarkGarbledResult = {
  /** `marked`, `cleared`, or `unchanged` (already as asked: an existing mark keeps its who and when). */
  result: 'marked' | 'cleared' | 'unchanged';
  key: string;
  title?: string;
  /** The mark after the call; absent when the text layer isn't marked. */
  garbled?: GarbledMark;
};

export interface MarkGarbledOptions {
  /** Who records it: the human at the shell, or an agent through MCP (on the human's word). */
  by: GarbledMark['by'];
  /** The human's reason ("a scan with a poor OCR layer"). */
  note?: string;
  /** Take the mark off instead. */
  clear?: boolean;
  now?: () => Date;
}

/** Marks (or with `clear`, unmarks) the text layer of a work in the library as garbled. Throws, changing nothing, when it refuses. */
export async function markGarbled(libraryDir: string, workRef: string, opts: MarkGarbledOptions): Promise<MarkGarbledResult> {
  const key = await libraryKey(libraryDir, workRef);
  const meta = await readMeta(libraryDir, key);
  const head = { key, ...(meta.title ? { title: meta.title } : {}) };
  const mark = meta.text?.garbled;
  const note = opts.note?.replace(/\s+/g, ' ').trim();

  if (opts.clear) {
    if (note) throw new Error('A note goes with marking, not clearing. Nothing was changed.');
    if (!mark || !meta.text) return { result: 'unchanged', ...head };
    const { garbled: _, ...text } = meta.text;
    await writeMeta(libraryDir, { ...meta, text });
    return { result: 'cleared', ...head };
  }

  if (mark) return { result: 'unchanged', ...head, garbled: mark };
  if (meta.text?.status !== 'ok' || !meta.text.file) {
    throw new Error(
      `${key} has no text layer pubkb uses (its text is unavailable), so there is nothing to mark garbled. An abstract transcribed ` +
        `from its pages needs no mark: pass it with transcribed (pages or human). Nothing was changed.`,
    );
  }
  const garbled: GarbledMark = { at: (opts.now ?? (() => new Date()))().toISOString(), by: opts.by, ...(note ? { note } : {}) };
  await writeMeta(libraryDir, { ...meta, text: { ...meta.text, garbled } });
  return { result: 'marked', ...head, garbled };
}
