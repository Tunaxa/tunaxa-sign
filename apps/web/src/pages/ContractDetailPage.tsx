import { useState, useRef } from "react";
import { useParams, Link } from "react-router-dom";
import {
  useContract,
  useSendContract,
  useCancelContract,
  useReplaceContractDocument,
} from "@/hooks/use-contracts";
import { PdfPreview } from "@/components/contracts/PdfPreview";
import { cn } from "@/lib/cn";
import { format } from "date-fns";
import {
  ArrowLeft,
  Send,
  XCircle,
  CheckCircle,
  Eye,
  Users,
  FileText,
  FileUp,
  UploadCloud,
  AlertCircle,
} from "lucide-react";

const MAX_FILE_SIZE_BYTES = 50 * 1024 * 1024; // 50 Mo

const STATUS_STYLES: Record<string, string> = {
  DRAFT: "bg-gray-100 text-gray-700",
  SENT: "bg-blue-100 text-blue-700",
  VIEWED: "bg-yellow-100 text-yellow-700",
  IN_PROGRESS: "bg-orange-100 text-orange-700",
  COMPLETED: "bg-green-100 text-green-700",
  DECLINED: "bg-red-100 text-red-700",
};

export function ContractDetailPage() {
  const { id } = useParams<{ id: string }>();
  const { data: contract, isLoading } = useContract(id!);
  const sendContract = useSendContract();
  const cancelContract = useCancelContract();
  const replaceDocument = useReplaceContractDocument();

  const [activeTab, setActiveTab] = useState<"details" | "preview">("details");
  const [isReplaceModalOpen, setIsReplaceModalOpen] = useState(false);
  const [replaceFile, setReplaceFile] = useState<File | null>(null);
  const [replaceProgress, setReplaceProgress] = useState(0);
  const [replaceError, setReplaceError] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  if (isLoading) {
    return <div className="text-center py-12 text-gray-500">Loading...</div>;
  }

  if (!contract) {
    return <div className="text-center py-12 text-gray-500">Contract not found</div>;
  }

  const isDraft = contract.status === "DRAFT";
  const latestVersion = contract.versions?.[0];
  const hasDocument = Boolean(
    (contract.versions && contract.versions.length > 0) ||
      (contract._count?.versions && contract._count.versions > 0)
  );

  const validateAndSelectFile = (file: File) => {
    setReplaceError(null);
    const isPdf =
      file.type === "application/pdf" || file.name.toLowerCase().endsWith(".pdf");
    if (!isPdf) {
      setReplaceError("Seuls les fichiers PDF (.pdf) sont acceptés.");
      return;
    }
    if (file.size > MAX_FILE_SIZE_BYTES) {
      setReplaceError("Le fichier dépasse la taille maximale autorisée de 50 Mo.");
      return;
    }
    setReplaceFile(file);
  };

  const openReplaceModal = () => {
    setReplaceFile(null);
    setReplaceProgress(0);
    setReplaceError(null);
    setIsReplaceModalOpen(true);
  };

  const handleConfirmReplace = async () => {
    if (!replaceFile) return;
    try {
      setReplaceError(null);
      setReplaceProgress(5);
      await replaceDocument.mutateAsync({
        contractId: contract.id,
        file: replaceFile,
        onProgress: (pct) => setReplaceProgress(pct),
      });
      setIsReplaceModalOpen(false);
      setReplaceFile(null);
      setReplaceProgress(0);
    } catch (err: unknown) {
      setReplaceError(
        err instanceof Error ? err.message : "Erreur lors du remplacement du document."
      );
    }
  };

  return (
    <div>
      <Link
        to="/contracts"
        className="inline-flex items-center gap-2 text-sm text-gray-500 hover:text-gray-700 mb-6"
      >
        <ArrowLeft size={16} />
        Back to contracts
      </Link>

      <div className="flex items-start justify-between mb-6">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">{contract.title}</h1>
          <p className="text-sm text-gray-500 mt-1">
            Created by {contract.creator.firstName} {contract.creator.lastName} on{" "}
            {format(new Date(contract.createdAt), "MMM d, yyyy 'at' h:mm a")}
          </p>
        </div>
        <div className="flex items-center gap-3">
          <span
            className={cn(
              "inline-flex items-center rounded-full px-3 py-1 text-sm font-medium",
              STATUS_STYLES[contract.status] || "bg-gray-100 text-gray-700"
            )}
          >
            {contract.status.replace("_", " ")}
          </span>
        </div>
      </div>

      {/* Actions */}
      {isDraft && (
        <div className="flex flex-wrap gap-3 mb-6">
          <button
            onClick={() => sendContract.mutate(contract.id)}
            disabled={sendContract.isPending}
            className="flex items-center gap-2 rounded-lg bg-brand-500 px-4 py-2.5 text-sm font-medium text-white hover:bg-brand-600 disabled:opacity-50 transition-colors"
          >
            <Send size={16} />
            Send for Signature
          </button>
          <button
            type="button"
            onClick={openReplaceModal}
            className="flex items-center gap-2 rounded-lg border border-gray-300 bg-white px-4 py-2.5 text-sm font-medium text-gray-700 hover:bg-gray-50 transition-colors"
          >
            <FileUp size={16} />
            {hasDocument ? "Remplacer le document" : "Ajouter un document PDF"}
          </button>
          <button
            onClick={() => cancelContract.mutate(contract.id)}
            disabled={cancelContract.isPending}
            className="flex items-center gap-2 rounded-lg border border-red-300 px-4 py-2.5 text-sm font-medium text-red-600 hover:bg-red-50 disabled:opacity-50 transition-colors"
          >
            <XCircle size={16} />
            Cancel
          </button>
        </div>
      )}

      {/* Tabs navigation: Details vs PDF Preview (AXS-033) */}
      <div className="flex border-b border-gray-200 mb-6">
        <button
          type="button"
          onClick={() => setActiveTab("details")}
          className={cn(
            "flex items-center gap-2 px-4 py-2.5 text-sm font-semibold border-b-2 transition-colors",
            activeTab === "details"
              ? "border-brand-500 text-brand-500"
              : "border-transparent text-gray-500 hover:text-gray-800 hover:border-gray-300"
          )}
        >
          <Users size={16} />
          Détails &amp; Signataires
        </button>

        <button
          type="button"
          onClick={() => setActiveTab("preview")}
          className={cn(
            "flex items-center gap-2 px-4 py-2.5 text-sm font-semibold border-b-2 transition-colors",
            activeTab === "preview"
              ? "border-brand-500 text-brand-500"
              : "border-transparent text-gray-500 hover:text-gray-800 hover:border-gray-300"
          )}
        >
          <Eye size={16} />
          Aperçu PDF
          {hasDocument && (
            <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[11px] font-semibold text-emerald-800">
              v{latestVersion?.version ?? contract._count?.versions ?? 1}
            </span>
          )}
        </button>
      </div>

      {activeTab === "preview" ? (
        <div className="bg-white rounded-xl border p-6">
          <div className="flex flex-wrap items-center justify-between gap-3 mb-4 pb-3 border-b border-gray-100">
            <div>
              <h2 className="text-lg font-semibold text-gray-900">
                Aperçu du document PDF
              </h2>
              <p className="text-xs text-gray-500 mt-0.5">
                {latestVersion?.document?.name || `${contract.title}.pdf`}
                {latestVersion?.sha256 && ` • SHA-256 : ${latestVersion.sha256.slice(0, 16)}...`}
              </p>
            </div>
            {isDraft && (
              <button
                type="button"
                onClick={openReplaceModal}
                className="inline-flex items-center gap-2 rounded-lg border border-gray-300 bg-white px-3.5 py-2 text-xs font-semibold text-gray-700 hover:bg-gray-50 transition-colors"
              >
                <FileUp size={14} />
                {hasDocument ? "Remplacer le document" : "Ajouter un PDF"}
              </button>
            )}
          </div>

          {hasDocument ? (
            <PdfPreview
              contractId={contract.id}
              versionKey={latestVersion?.id ?? contract._count?.versions}
            />
          ) : (
            <div className="py-16 text-center rounded-xl border border-dashed border-gray-300 bg-gray-50">
              <FileText className="mx-auto h-10 w-10 text-gray-400 mb-3" />
              <p className="text-sm font-semibold text-gray-800">
                Aucun document PDF attaché à ce contrat
              </p>
              <p className="text-xs text-gray-500 mt-1">
                Ajoutez un document PDF (50 Mo max) pour le relire avant l&apos;envoi.
              </p>
              {isDraft && (
                <button
                  type="button"
                  onClick={openReplaceModal}
                  className="mt-4 inline-flex items-center gap-2 rounded-lg bg-brand-500 px-4 py-2 text-xs font-semibold text-white hover:bg-brand-600"
                >
                  <FileUp size={14} />
                  Téléverser un PDF
                </button>
              )}
            </div>
          )}
        </div>
      ) : (
        <>
          {/* Participants */}
          <div className="bg-white rounded-xl border p-6 mb-6">
            <h2 className="text-lg font-semibold mb-4">Participants</h2>
            {contract.participants.length === 0 ? (
              <p className="text-sm text-gray-500">No participants added yet</p>
            ) : (
              <div className="space-y-3">
                {contract.participants.map((p) => (
                  <div
                    key={p.id}
                    className="flex items-center justify-between p-3 rounded-lg bg-gray-50"
                  >
                    <div>
                      <p className="font-medium text-sm">{p.name}</p>
                      <p className="text-xs text-gray-500">{p.email}</p>
                    </div>
                    <span
                      className={cn(
                        "inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium",
                        p.status === "SIGNED"
                          ? "bg-green-100 text-green-700"
                          : "bg-gray-100 text-gray-600"
                      )}
                    >
                      {p.status === "SIGNED" && <CheckCircle size={12} className="mr-1" />}
                      {p.status}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Audit Trail */}
          <div className="bg-white rounded-xl border p-6">
            <h2 className="text-lg font-semibold mb-4">Audit Trail</h2>
            <div className="text-sm text-gray-500">
              Audit events will appear here as the contract progresses.
            </div>
          </div>
        </>
      )}

      {/* Replace Document Modal in DRAFT (AXS-033) */}
      {isReplaceModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-lg rounded-2xl bg-white p-6 shadow-2xl border border-gray-100">
            <div className="flex items-center justify-between pb-3 border-b border-gray-100 mb-4">
              <div className="flex items-center gap-2.5">
                <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-brand-50 text-brand-500">
                  <FileUp size={20} />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-gray-900">
                    {hasDocument ? "Remplacer le document PDF" : "Ajouter un document PDF"}
                  </h3>
                  <p className="text-xs text-gray-500">
                    Crée une nouvelle version courante pour ce brouillon (PDF, 50 Mo max)
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setIsReplaceModalOpen(false)}
                disabled={replaceDocument.isPending}
                className="text-gray-400 hover:text-gray-700 p-1"
              >
                ✕
              </button>
            </div>

            {replaceError && (
              <div className="mb-4 flex items-center gap-2 rounded-xl border border-red-200 bg-red-50 p-3 text-xs text-red-700">
                <AlertCircle size={15} className="shrink-0" />
                <span>{replaceError}</span>
              </div>
            )}

            <div
              onDragOver={(e) => {
                e.preventDefault();
                setIsDragging(true);
              }}
              onDragLeave={() => setIsDragging(false)}
              onDrop={(e) => {
                e.preventDefault();
                setIsDragging(false);
                if (e.dataTransfer.files?.[0]) {
                  validateAndSelectFile(e.dataTransfer.files[0]);
                }
              }}
              onClick={() => fileInputRef.current?.click()}
              className={cn(
                "flex flex-col items-center justify-center rounded-xl border-2 border-dashed p-6 text-center cursor-pointer transition-colors",
                isDragging
                  ? "border-brand-500 bg-brand-50"
                  : "border-gray-300 bg-gray-50 hover:border-brand-400"
              )}
            >
              <input
                ref={fileInputRef}
                type="file"
                accept=".pdf,application/pdf"
                onChange={(e) => {
                  if (e.target.files?.[0]) {
                    validateAndSelectFile(e.target.files[0]);
                  }
                }}
                className="hidden"
              />

              <UploadCloud size={26} className="text-brand-500 mb-2" />
              <p className="text-xs font-semibold text-gray-800">
                {replaceFile ? (
                  <span className="text-brand-600">{replaceFile.name}</span>
                ) : (
                  "Cliquez pour parcourir ou glissez-déposez un fichier PDF"
                )}
              </p>
              <p className="text-[11px] text-gray-400 mt-1">
                Format PDF uniquement • Max 50 Mo
                {replaceFile && ` • ${(replaceFile.size / (1024 * 1024)).toFixed(2)} Mo`}
              </p>
            </div>

            {replaceDocument.isPending && (
              <div className="mt-4 space-y-1.5 rounded-xl border border-blue-100 bg-blue-50 p-3">
                <div className="flex justify-between text-xs font-semibold text-blue-900">
                  <span>Téléversement du document...</span>
                  <span>{replaceProgress}%</span>
                </div>
                <div className="h-1.5 w-full rounded-full bg-blue-200 overflow-hidden">
                  <div
                    className="h-full bg-brand-500 transition-all duration-200"
                    style={{ width: `${replaceProgress}%` }}
                  />
                </div>
              </div>
            )}

            <div className="flex items-center justify-end gap-2.5 pt-4 mt-4 border-t border-gray-100">
              <button
                type="button"
                onClick={() => setIsReplaceModalOpen(false)}
                disabled={replaceDocument.isPending}
                className="rounded-xl border border-gray-200 px-4 py-2 text-xs font-semibold text-gray-700 hover:bg-gray-50"
              >
                Annuler
              </button>
              <button
                type="button"
                onClick={handleConfirmReplace}
                disabled={!replaceFile || replaceDocument.isPending}
                className="inline-flex items-center gap-1.5 rounded-xl bg-brand-500 px-4 py-2 text-xs font-semibold text-white hover:bg-brand-600 disabled:opacity-50"
              >
                <FileUp size={14} />
                {replaceDocument.isPending ? "Envoi..." : "Téléverser et remplacer"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
