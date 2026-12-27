import { toPng, toJpeg, toBlob, toCanvas } from 'html-to-image';
import { jsPDF } from 'jspdf';

export interface ExportOptions {
  fileName?: string;
  pixelRatio?: number;
  quality?: number;
}

interface PdfBlock {
  top: number;
  bottom: number;
  keepWithNext: boolean;
}

function sanitizeFileName(name?: string): string {
  return (name || 'scheda-cinese').replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]/g, '_');
}

function triggerDownload(dataUrl: string, fullFileName: string): void {
  const link = document.createElement('a');
  link.download = fullFileName;
  link.href = dataUrl;
  link.rel = 'noopener';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
}

function createFilter() {
  return (node: HTMLElement | Node) => {
    if (node instanceof HTMLElement && node.classList.contains('no-export')) {
      return false;
    }
    return true;
  };
}

async function waitForFontsAndImages(element: HTMLElement): Promise<void> {
  if (typeof document !== 'undefined' && document.fonts?.ready) {
    try {
      await document.fonts.ready;
    } catch {
      // Ignore font readiness errors
    }
  }

  const images = Array.from(element.querySelectorAll('img'));
  await Promise.all(
    images.map(
      (img) =>
        new Promise<void>((resolve) => {
          if (img.complete) {
            resolve();
            return;
          }
          const done = () => resolve();
          img.addEventListener('load', done, { once: true });
          img.addEventListener('error', done, { once: true });
          setTimeout(done, 4000);
        })
    )
  );
}

function getCardBackgroundColor(element: HTMLElement): string {
  const computedBg = getComputedStyle(element).backgroundColor;
  return computedBg && computedBg !== 'rgba(0, 0, 0, 0)' && computedBg !== 'transparent'
    ? computedBg
    : '#FFFFFF';
}

function parseRgbColor(cssColor: string): [number, number, number] {
  const match = cssColor.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
  if (!match) return [210, 200, 185];
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function measureBlocks(
  element: HTMLElement,
  scaleY: number,
  maxSliceHeightPx: number
): PdfBlock[] {
  const containerRect = element.getBoundingClientRect();
  const primaryEls = Array.from(element.querySelectorAll<HTMLElement>('[data-pdf-block]'));
  const blocks: PdfBlock[] = [];

  for (const el of primaryEls) {
    const rect = el.getBoundingClientRect();
    const top = Math.max(0, (rect.top - containerRect.top) * scaleY);
    const bottom = (rect.bottom - containerRect.top) * scaleY;
    const height = bottom - top;
    const keepWithNext = el.hasAttribute('data-pdf-keep-with-next');

    // If a block is taller than an entire A4 printable page, decompose into its sub-blocks
    if (height > maxSliceHeightPx) {
      const subEls = Array.from(el.querySelectorAll<HTMLElement>('[data-pdf-subblock]')).filter(
        (sub) => {
          // Only take direct top-level subblocks inside this block unless they themselves are too tall
          const parentSub = sub.parentElement?.closest('[data-pdf-subblock]');
          if (!parentSub || !el.contains(parentSub)) return true;
          const parentRect = parentSub.getBoundingClientRect();
          return parentRect.height * scaleY > maxSliceHeightPx;
        }
      );

      if (subEls.length > 0) {
        for (const sub of subEls) {
          const sRect = sub.getBoundingClientRect();
          blocks.push({
            top: Math.max(0, (sRect.top - containerRect.top) * scaleY),
            bottom: (sRect.bottom - containerRect.top) * scaleY,
            keepWithNext: false,
          });
        }
        continue;
      }
    }

    if (height > 0) {
      blocks.push({ top, bottom, keepWithNext });
    }
  }

  return blocks.sort((a, b) => a.top - b.top || a.bottom - b.bottom);
}

function computePageBreaks(
  totalHeightPx: number,
  maxSliceHeightPx: number,
  blocks: PdfBlock[]
): Array<{ start: number; end: number }> {
  if (totalHeightPx <= maxSliceHeightPx) {
    return [{ start: 0, end: totalHeightPx }];
  }

  const slices: Array<{ start: number; end: number }> = [];
  let pageStart = 0;

  // Guard against infinite loops if any single element cannot be broken further
  let guard = 0;
  while (pageStart < totalHeightPx - 1 && guard < 100) {
    guard++;
    const idealEnd = pageStart + maxSliceHeightPx;

    if (idealEnd >= totalHeightPx) {
      slices.push({ start: pageStart, end: totalHeightPx });
      break;
    }

    let cutY = idealEnd;

    // 1. Find any blocks that straddle the ideal page cut line
    const straddling = blocks.filter(
      (b) => b.top > pageStart + 20 && b.top < idealEnd && b.bottom > idealEnd
    );

    if (straddling.length > 0) {
      const earliestTop = Math.min(...straddling.map((b) => b.top));
      cutY = earliestTop;

      // 2. Avoid leaving a "keepWithNext" section heading orphaned at the bottom of the page
      let changed = true;
      while (changed) {
        changed = false;
        const orphanedHeader = blocks.find(
          (b) =>
            b.keepWithNext &&
            b.top > pageStart + 20 &&
            b.bottom <= cutY + 2 &&
            cutY - b.top < maxSliceHeightPx * 0.35
        );
        if (orphanedHeader) {
          // Ensure this heading really precedes the cut (no other normal blocks after it before cutY)
          const hasContentBetween = blocks.some(
            (b) => !b.keepWithNext && b.top >= orphanedHeader.bottom - 2 && b.bottom <= cutY + 2
          );
          if (!hasContentBetween) {
            cutY = orphanedHeader.top;
            changed = true;
          }
        }
      }

      // 3. Snap cut cleanly into the whitespace gap between the previous block and the pushed block
      const prevBottomCandidates = blocks
        .filter((b) => b.bottom <= cutY + 1 && b.bottom > pageStart)
        .map((b) => b.bottom);
      if (prevBottomCandidates.length > 0) {
        const prevBottom = Math.max(...prevBottomCandidates);
        if (cutY > prevBottom) {
          cutY = (prevBottom + cutY) / 2;
        }
      }
    } else {
      // Even without a straddling block, check if we cut right after a keepWithNext heading
      const orphanedHeader = blocks.find(
        (b) =>
          b.keepWithNext &&
          b.top > pageStart + 20 &&
          b.bottom <= cutY + 2 &&
          !blocks.some((other) => !other.keepWithNext && other.top >= b.bottom - 2 && other.bottom <= cutY + 2)
      );
      if (orphanedHeader) {
        cutY = orphanedHeader.top;
      }
    }

    // Ensure strictly forward progress
    const safeEnd = cutY > pageStart + 20 ? Math.floor(cutY) : Math.min(totalHeightPx, Math.floor(idealEnd));
    slices.push({ start: pageStart, end: safeEnd });
    pageStart = safeEnd;
  }

  return slices;
}

async function renderCardCanvas(
  element: HTMLElement,
  pixelRatio: number
): Promise<HTMLCanvasElement> {
  await waitForFontsAndImages(element);

  const rect = element.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) {
    throw new Error("La scheda non è visibile nell'anteprima. Apri l'anteprima prima di esportare.");
  }

  const backgroundColor = getCardBackgroundColor(element);

  const baseOptions = {
    pixelRatio,
    cacheBust: false,
    backgroundColor,
    filter: createFilter(),
    style: {
      transform: 'none',
      margin: '0',
    },
  };

  try {
    const canvas = await toCanvas(element, { ...baseOptions, skipFonts: false });
    if (canvas.width > 0 && canvas.height > 0) {
      return canvas;
    }
  } catch (err) {
    console.warn('Export con font incorporati non riuscito, riprovo con skipFonts:', err);
  }

  const fallbackCanvas = await toCanvas(element, { ...baseOptions, skipFonts: true });
  if (fallbackCanvas.width === 0 || fallbackCanvas.height === 0) {
    throw new Error('Impossibile renderizzare la scheda.');
  }
  return fallbackCanvas;
}

export async function exportCardAsPng(
  element: HTMLElement,
  options: ExportOptions = {}
): Promise<void> {
  const pixelRatio = options.pixelRatio ?? 2;
  const fileName = sanitizeFileName(options.fileName);

  await waitForFontsAndImages(element);

  let dataUrl: string;
  try {
    dataUrl = await toPng(element, {
      pixelRatio,
      cacheBust: false,
      skipFonts: false,
      filter: createFilter(),
    });
  } catch (err) {
    console.warn('Export PNG con font non riuscito, riprovo con skipFonts:', err);
    dataUrl = await toPng(element, {
      pixelRatio,
      cacheBust: false,
      skipFonts: true,
      filter: createFilter(),
    });
  }

  triggerDownload(dataUrl, `${fileName}.png`);
}

export async function exportCardAsJpeg(
  element: HTMLElement,
  options: ExportOptions = {}
): Promise<void> {
  const pixelRatio = options.pixelRatio ?? 2;
  const quality = options.quality ?? 0.95;
  const fileName = sanitizeFileName(options.fileName);

  await waitForFontsAndImages(element);

  let dataUrl: string;
  try {
    dataUrl = await toJpeg(element, {
      pixelRatio,
      quality,
      cacheBust: false,
      skipFonts: false,
      filter: createFilter(),
    });
  } catch (err) {
    console.warn('Export JPEG con font non riuscito, riprovo con skipFonts:', err);
    dataUrl = await toJpeg(element, {
      pixelRatio,
      quality,
      cacheBust: false,
      skipFonts: true,
      filter: createFilter(),
    });
  }

  triggerDownload(dataUrl, `${fileName}.jpg`);
}

export async function exportCardAsPdf(
  element: HTMLElement,
  options: ExportOptions = {}
): Promise<void> {
  const pixelRatio = options.pixelRatio ?? 2;
  const fileName = sanitizeFileName(options.fileName);

  const canvas = await renderCardCanvas(element, pixelRatio);
  const elementRect = element.getBoundingClientRect();
  const scaleY = canvas.height / elementRect.height;

  // Standard A4 portrait dimensions (mm)
  const pageWidthMm = 210;
  const pageHeightMm = 297;
  const marginXMm = 10;
  const marginTopMm = 10;
  const marginBottomMm = 12;
  const contentWidthMm = pageWidthMm - marginXMm * 2;
  const contentMaxHeightMm = pageHeightMm - marginTopMm - marginBottomMm;

  // Vertical padding inside continuation pages so sliced edges never feel cramped
  const mmPerPx = contentWidthMm / canvas.width;
  const innerPadMm = 4;
  const effectiveMaxContentMm = contentMaxHeightMm - innerPadMm * 2;
  const maxSliceHeightPx = effectiveMaxContentMm / mmPerPx;

  const blocks = measureBlocks(element, scaleY, maxSliceHeightPx);
  const slices = computePageBreaks(canvas.height, maxSliceHeightPx, blocks);

  const bgCss = getCardBackgroundColor(element);
  const [bgR, bgG, bgB] = parseRgbColor(bgCss);
  const borderCss = getComputedStyle(element).borderTopColor;
  const [bdR, bdG, bdB] = parseRgbColor(borderCss);

  const pdf = new jsPDF({
    orientation: 'portrait',
    unit: 'mm',
    format: 'a4',
    compress: true,
  });

  const isMultiPage = slices.length > 1;
  const sliceCanvas = document.createElement('canvas');
  sliceCanvas.width = canvas.width;
  const sliceCtx = sliceCanvas.getContext('2d');
  if (!sliceCtx) {
    throw new Error('Impossibile creare il canvas temporaneo per il PDF.');
  }

  slices.forEach((slice, index) => {
    if (index > 0) {
      pdf.addPage('a4', 'portrait');
    }

    const sliceHeightPx = Math.max(1, slice.end - slice.start);
    const sliceHeightMm = sliceHeightPx * mmPerPx;

    sliceCanvas.height = sliceHeightPx;
    sliceCtx.clearRect(0, 0, sliceCanvas.width, sliceHeightPx);
    sliceCtx.drawImage(
      canvas,
      0,
      slice.start,
      canvas.width,
      sliceHeightPx,
      0,
      0,
      canvas.width,
      sliceHeightPx
    );

    const imgData = sliceCanvas.toDataURL('image/png');

    // Clean white PDF sheet
    pdf.setFillColor(255, 255, 255);
    pdf.rect(0, 0, pageWidthMm, pageHeightMm, 'F');

    if (isMultiPage) {
      // Subtle paper frame around each continuation slice for polished A4 pages
      const frameTopPad = index === 0 ? 0 : innerPadMm;
      const frameBottomPad = index === slices.length - 1 ? 0 : innerPadMm;
      const frameHeightMm = sliceHeightMm + frameTopPad + frameBottomPad;

      pdf.setFillColor(bgR, bgG, bgB);
      pdf.setDrawColor(bdR, bdG, bdB);
      pdf.setLineWidth(0.35);
      pdf.roundedRect(marginXMm, marginTopMm, contentWidthMm, frameHeightMm, 2.5, 2.5, 'FD');

      pdf.addImage(
        imgData,
        'PNG',
        marginXMm,
        marginTopMm + frameTopPad,
        contentWidthMm,
        sliceHeightMm,
        undefined,
        'FAST'
      );

      // Minimal page number in the bottom margin
      pdf.setFont('helvetica', 'normal');
      pdf.setFontSize(8);
      pdf.setTextColor(120, 113, 108);
      pdf.text(`Pag. ${index + 1} / ${slices.length}`, pageWidthMm / 2, pageHeightMm - 5.5, {
        align: 'center',
      });
    } else {
      pdf.addImage(
        imgData,
        'PNG',
        marginXMm,
        marginTopMm,
        contentWidthMm,
        sliceHeightMm,
        undefined,
        'FAST'
      );
    }
  });

  pdf.save(`${fileName}.pdf`);
}

export async function copyCardToClipboard(
  element: HTMLElement,
  options: ExportOptions = {}
): Promise<boolean> {
  try {
    const pixelRatio = options.pixelRatio ?? 2;
    await waitForFontsAndImages(element);

    let blob: Blob | null = null;
    try {
      blob = await toBlob(element, {
        pixelRatio,
        cacheBust: false,
        skipFonts: false,
        filter: createFilter(),
      });
    } catch {
      blob = await toBlob(element, {
        pixelRatio,
        cacheBust: false,
        skipFonts: true,
        filter: createFilter(),
      });
    }

    if (!blob) {
      throw new Error('Impossibile generare immagine per gli appunti');
    }

    if (navigator.clipboard && window.ClipboardItem) {
      await navigator.clipboard.write([
        new ClipboardItem({ 'image/png': blob }),
      ]);
      return true;
    }
    return false;
  } catch (err) {
    console.warn('Errore copia appunti:', err);
    return false;
  }
}
