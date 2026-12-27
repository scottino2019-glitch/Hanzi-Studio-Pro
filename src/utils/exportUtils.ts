import { toPng, toJpeg, toBlob, toCanvas } from 'html-to-image';
import { jsPDF } from 'jspdf';

export interface ExportOptions {
  fileName?: string;
  pixelRatio?: number;
  quality?: number;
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

async function renderCardCanvas(
  element: HTMLElement,
  pixelRatio: number
): Promise<HTMLCanvasElement> {
  await waitForFontsAndImages(element);

  const rect = element.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) {
    throw new Error('La scheda non è visibile nell\'anteprima. Apri l\'anteprima prima di esportare.');
  }

  const computedBg = getComputedStyle(element).backgroundColor;
  const backgroundColor =
    computedBg && computedBg !== 'rgba(0, 0, 0, 0)' && computedBg !== 'transparent'
      ? computedBg
      : '#FFFFFF';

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
  const imgData = canvas.toDataURL('image/png');

  const pageWidthMm = 210; // A4 width
  const marginMm = 10;
  const contentWidthMm = pageWidthMm - marginMm * 2;
  const contentHeightMm = (canvas.height * contentWidthMm) / canvas.width;
  const pageHeightMm = Math.max(297, contentHeightMm + marginMm * 2);

  const pdf = new jsPDF({
    orientation: 'portrait',
    unit: 'mm',
    format: [pageWidthMm, pageHeightMm],
    compress: true,
  });

  pdf.setFillColor(255, 255, 255);
  pdf.rect(0, 0, pageWidthMm, pageHeightMm, 'F');
  pdf.addImage(imgData, 'PNG', marginMm, marginMm, contentWidthMm, contentHeightMm, undefined, 'FAST');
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
