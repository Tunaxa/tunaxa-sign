import { useEffect, useRef, useState } from "react";
import * as pdfjsLib from "pdfjs-dist";
import { api } from "@/lib/api";
import { Loader2, AlertCircle, ZoomIn, ZoomOut, RotateCw, FileText } from "lucide-react";

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
  "pdfjs-dist/build/pdf.worker.min.mjs",
  import.meta.url
).toString();

interface PdfPreviewProps {
  contractId: string;
  versionKey?: string | number;
}

const BASE_RENDER_WIDTH = 820;

export function PdfPreview({ contractId, versionKey }: PdfPreviewProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const pdfRef = useRef<pdfjsLib.PDFDocumentProxy | null>(null);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [numPages, setNumPages] = useState(0);
  const [zoom, setZoom] = useState(1);
  const [reloadNonce, setReloadNonce] = useState(0);

  useEffect(() => {
    const abortController = new AbortController();
    let loadingTask: pdfjsLib.PDFDocumentLoadingTask | null = null;

    setLoading(true);
    setError(null);

    (async () => {
      try {
        const buffer = await api.fetchArrayBuffer(
          `/contracts/${contractId}/download`,
          abortController.signal
        );
        if (abortController.signal.aborted) return;

        loadingTask = pdfjsLib.getDocument({ data: buffer });
        const pdf = await loadingTask.promise;
        if (abortController.signal.aborted) {
          pdf.destroy();
          return;
        }

        pdfRef.current?.destroy();
        pdfRef.current = pdf;
        setNumPages(pdf.numPages);

        const container = containerRef.current;
        if (!container) return;
        container.innerHTML = "";

        for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
          if (abortController.signal.aborted) break;
          const page = await pdf.getPage(pageNum);
          const baseViewport = page.getViewport({ scale: 1 });
          const scale = Math.min(2.2, (BASE_RENDER_WIDTH / baseViewport.width) * zoom);
          const viewport = page.getViewport({ scale });

          const pageWrapper = document.createElement("div");
          pageWrapper.className =
            "relative mb-6 mx-auto rounded-xl bg-white shadow-sm border border-slate-200 overflow-hidden";
          pageWrapper.style.width = `${viewport.width}px`;

          const canvas = document.createElement("canvas");
          canvas.width = viewport.width;
          canvas.height = viewport.height;
          canvas.className = "block";
          pageWrapper.appendChild(canvas);

          const badge = document.createElement("span");
          badge.className =
            "absolute top-2.5 right-3 rounded bg-slate-900/70 px-2 py-0.5 text-[11px] font-medium text-white";
          badge.textContent = `Page ${pageNum} / ${pdf.numPages}`;
          pageWrapper.appendChild(badge);

          container.appendChild(pageWrapper);

          const ctx = canvas.getContext("2d");
          if (ctx) {
            await page.render({ canvasContext: ctx, viewport }).promise;
          }
        }

        if (!abortController.signal.aborted) {
          setLoading(false);
        }
      } catch (err: unknown) {
        if (abortController.signal.aborted) return;
        setError(
          err instanceof Error
            ? err.message
            : "Impossible de charger l'aperçu PDF du document."
        );
        setLoading(false);
      }
    })();

    return () => {
      abortController.abort();
      loadingTask?.destroy();
    };
  }, [contractId, versionKey, zoom, reloadNonce]);

  useEffect(() => {
    return () => {
      pdfRef.current?.destroy();
      pdfRef.current = null;
    };
  }, []);

  return (
    <div className="space-y-3">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2 text-xs text-slate-600">
        <div className="flex items-center gap-2 font-medium text-slate-700">
          <FileText size={15} className="text-brand-500" />
          <span>
            {numPages > 0
              ? `${numPages} page${numPages > 1 ? "s" : ""}`
              : "Chargement du PDF..."}
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setZoom((z) => Math.max(0.6, Number((z - 0.15).toFixed(2))))}
            disabled={loading}
            className="rounded-lg border border-slate-200 bg-white p-1.5 text-slate-600 hover:bg-slate-100 disabled:opacity-40"
            title="Zoom arrière"
            aria-label="Zoom arrière"
          >
            <ZoomOut size={14} />
          </button>
          <span className="min-w-[46px] text-center font-semibold text-slate-700">
            {Math.round(zoom * 100)}%
          </span>
          <button
            type="button"
            onClick={() => setZoom((z) => Math.min(1.8, Number((z + 0.15).toFixed(2))))}
            disabled={loading}
            className="rounded-lg border border-slate-200 bg-white p-1.5 text-slate-600 hover:bg-slate-100 disabled:opacity-40"
            title="Zoom avant"
            aria-label="Zoom avant"
          >
            <ZoomIn size={14} />
          </button>
        </div>
      </div>

      {/* Canvas Container */}
      <div className="max-h-[760px] overflow-auto rounded-xl border border-slate-200 bg-slate-100 p-4 md:p-6">
        {loading && (
          <div className="flex flex-col items-center justify-center py-20 text-slate-500">
            <Loader2 size={28} className="animate-spin text-brand-500 mb-3" />
            <p className="text-xs font-medium">Rendu PDF.js en cours...</p>
          </div>
        )}

        {error && (
          <div className="mx-auto max-w-md rounded-xl border border-red-200 bg-red-50 p-6 text-center text-red-700 my-6">
            <AlertCircle size={28} className="mx-auto mb-2 text-red-500" />
            <p className="text-sm font-semibold">Impossible d&apos;afficher le document</p>
            <p className="text-xs mt-1 text-red-600">{error}</p>
            <button
              type="button"
              onClick={() => setReloadNonce((n) => n + 1)}
              className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-white border border-red-200 px-3 py-1.5 text-xs font-semibold text-red-700 hover:bg-red-100"
            >
              <RotateCw size={13} /> Réessayer
            </button>
          </div>
        )}

        <div ref={containerRef} className={loading || error ? "hidden" : "block"} />
      </div>
    </div>
  );
}
