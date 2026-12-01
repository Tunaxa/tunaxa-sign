import { useState } from "react";
import { useParams, Link } from "react-router-dom";
import {
  useContract,
  useSendContract,
  useCancelContract,
  useResendInvitation,
} from "@/hooks/use-contracts";
import { cn } from "@/lib/cn";
import { format } from "date-fns";
import {
  ArrowLeft,
  Send,
  XCircle,
  CheckCircle,
  Clock,
  Mail,
  Eye,
  RefreshCw,
  AlertCircle,
} from "lucide-react";

const STATUS_STYLES: Record<string, string> = {
  DRAFT: "bg-gray-100 text-gray-700",
  PREPARING: "bg-slate-100 text-slate-700",
  SENT: "bg-blue-100 text-blue-700",
  VIEWED: "bg-yellow-100 text-yellow-700",
  IN_PROGRESS: "bg-orange-100 text-orange-700",
  COMPLETED: "bg-green-100 text-green-700",
  DECLINED: "bg-red-100 text-red-700",
  EXPIRED: "bg-gray-100 text-gray-500",
  CANCELLED: "bg-gray-100 text-gray-500",
};

function getParticipantStatusBadge(status: string) {
  switch (status) {
    case "SIGNED":
      return {
        label: "Signé",
        className: "bg-emerald-50 text-emerald-700 ring-1 ring-inset ring-emerald-600/20",
        Icon: CheckCircle,
      };
    case "DECLINED":
      return {
        label: "Refusé",
        className: "bg-red-50 text-red-700 ring-1 ring-inset ring-red-600/20",
        Icon: XCircle,
      };
    case "VIEWED":
      return {
        label: "Consulté",
        className: "bg-purple-50 text-purple-700 ring-1 ring-inset ring-purple-600/20",
        Icon: Eye,
      };
    case "SENT":
    case "NOTIFIED":
      return {
        label: "Invité",
        className: "bg-blue-50 text-blue-700 ring-1 ring-inset ring-blue-600/20",
        Icon: Mail,
      };
    case "EXPIRED":
      return {
        label: "Expiré",
        className: "bg-amber-50 text-amber-700 ring-1 ring-inset ring-amber-600/20",
        Icon: Clock,
      };
    case "PENDING":
    default:
      return {
        label: "En attente",
        className: "bg-slate-100 text-slate-600 ring-1 ring-inset ring-slate-500/20",
        Icon: Clock,
      };
  }
}

export function ContractDetailPage() {
  const { id } = useParams<{ id: string }>();
  const { data: contract, isLoading } = useContract(id!);
  const sendContract = useSendContract();
  const cancelContract = useCancelContract();
  const resendInvitation = useResendInvitation();

  const [resendingParticipantId, setResendingParticipantId] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const [isCancelModalOpen, setIsCancelModalOpen] = useState(false);
  const [cancelReason, setCancelReason] = useState("");
  const [cancelError, setCancelError] = useState<string | null>(null);

  if (isLoading) {
    return <div className="text-center py-12 text-gray-500">Loading...</div>;
  }

  if (!contract) {
    return <div className="text-center py-12 text-gray-500">Contract not found</div>;
  }

  const canCancel = ["DRAFT", "PREPARING", "SENT", "VIEWED", "IN_PROGRESS"].includes(
    contract.status
  );
  const isActiveSigning = ["SENT", "VIEWED", "IN_PROGRESS"].includes(contract.status);

  const handleResend = async (participantId: string, participantName: string) => {
    try {
      setActionError(null);
      setActionSuccess(null);
      setResendingParticipantId(participantId);
      await resendInvitation.mutateAsync({ contractId: contract.id, participantId });
      setActionSuccess(`Nouvelle invitation envoyée à ${participantName}.`);
    } catch (err: unknown) {
      setActionError(
        err instanceof Error ? err.message : "Erreur lors du renvoi de l'invitation."
      );
    } finally {
      setResendingParticipantId(null);
    }
  };

  const handleConfirmCancel = async (e: React.FormEvent) => {
    e.preventDefault();
    if (cancelReason.trim().length < 3) {
      setCancelError("Veuillez saisir un motif d'annulation (minimum 3 caractères).");
      return;
    }
    try {
      setCancelError(null);
      setActionError(null);
      await cancelContract.mutateAsync({
        contractId: contract.id,
        reason: cancelReason.trim(),
      });
      setIsCancelModalOpen(false);
      setCancelReason("");
      setActionSuccess("Le contrat a été annulé.");
    } catch (err: unknown) {
      setCancelError(
        err instanceof Error ? err.message : "Erreur lors de l'annulation du contrat."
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

      {/* Feedback banners */}
      {actionError && (
        <div className="mb-5 flex items-center justify-between gap-2 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          <div className="flex items-center gap-2">
            <AlertCircle size={16} className="shrink-0" />
            <span>{actionError}</span>
          </div>
          <button
            type="button"
            onClick={() => setActionError(null)}
            className="text-xs underline hover:text-red-900"
          >
            Fermer
          </button>
        </div>
      )}

      {actionSuccess && (
        <div className="mb-5 flex items-center justify-between gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">
          <div className="flex items-center gap-2">
            <CheckCircle size={16} className="shrink-0" />
            <span>{actionSuccess}</span>
          </div>
          <button
            type="button"
            onClick={() => setActionSuccess(null)}
            className="text-xs underline hover:text-emerald-950"
          >
            Fermer
          </button>
        </div>
      )}

      {/* Actions */}
      {(contract.status === "DRAFT" || canCancel) && (
        <div className="flex flex-wrap gap-3 mb-6">
          {contract.status === "DRAFT" && (
            <button
              onClick={() => sendContract.mutate(contract.id)}
              disabled={sendContract.isPending}
              className="flex items-center gap-2 rounded-lg bg-brand-500 px-4 py-2.5 text-sm font-medium text-white hover:bg-brand-600 disabled:opacity-50 transition-colors"
            >
              <Send size={16} />
              Send for Signature
            </button>
          )}
          {canCancel && (
            <button
              type="button"
              onClick={() => {
                setCancelReason("");
                setCancelError(null);
                setIsCancelModalOpen(true);
              }}
              disabled={cancelContract.isPending}
              className="flex items-center gap-2 rounded-lg border border-red-300 px-4 py-2.5 text-sm font-medium text-red-600 hover:bg-red-50 disabled:opacity-50 transition-colors"
            >
              <XCircle size={16} />
              Annuler le contrat
            </button>
          )}
        </div>
      )}

      {/* Participants */}
      <div className="bg-white rounded-xl border p-6 mb-6">
        <h2 className="text-lg font-semibold mb-4">Participants</h2>
        {contract.participants.length === 0 ? (
          <p className="text-sm text-gray-500">No participants added yet</p>
        ) : (
          <div className="space-y-3">
            {contract.participants.map((p) => {
              const badge = getParticipantStatusBadge(p.status);
              const StatusIcon = badge.Icon;
              const canResend =
                isActiveSigning &&
                p.status !== "SIGNED" &&
                p.status !== "DECLINED" &&
                (p.type === undefined || p.type === "SIGNER" || p.type === "APPROVER");

              return (
                <div
                  key={p.id}
                  className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-3.5 rounded-lg bg-gray-50 border border-gray-100"
                >
                  <div>
                    <p className="font-medium text-sm text-gray-900">{p.name}</p>
                    <p className="text-xs text-gray-500">{p.email}</p>
                  </div>
                  <div className="flex items-center gap-2.5">
                    <span
                      className={cn(
                        "inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-medium",
                        badge.className
                      )}
                    >
                      <StatusIcon size={12} />
                      {badge.label}
                    </span>
                    {canResend && (
                      <button
                        type="button"
                        onClick={() => handleResend(p.id, p.name)}
                        disabled={resendingParticipantId === p.id}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-gray-200 bg-white px-3 py-1.5 text-xs font-semibold text-gray-700 hover:bg-gray-100 disabled:opacity-50 transition-colors"
                        title="Renvoyer l'email d'invitation avec un nouveau jeton"
                      >
                        <RefreshCw
                          size={12}
                          className={resendingParticipantId === p.id ? "animate-spin" : ""}
                        />
                        {resendingParticipantId === p.id ? "Envoi..." : "Renvoyer"}
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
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

      {/* Cancel Contract Modal with Mandatory Reason (AXS-032) */}
      {isCancelModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-md rounded-2xl bg-white p-6 shadow-2xl border border-gray-100">
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-xl bg-red-50 text-red-600 mb-3">
              <XCircle size={24} />
            </div>
            <h3 className="text-base font-bold text-center text-gray-900">
              Annuler le contrat
            </h3>
            <p className="text-xs text-center text-gray-500 mt-1 mb-4">
              Cette action est irréversible. Toutes les sessions de signature en cours seront révoquées.
            </p>

            {cancelError && (
              <div className="mb-4 flex items-center gap-2 rounded-xl border border-red-200 bg-red-50 p-3 text-xs text-red-700">
                <AlertCircle size={15} className="shrink-0" />
                <span>{cancelError}</span>
              </div>
            )}

            <form onSubmit={handleConfirmCancel} className="space-y-4">
              <div>
                <label
                  htmlFor="cancel-reason"
                  className="block text-xs font-semibold text-gray-700 mb-1"
                >
                  Raison de l&apos;annulation <span className="text-red-500">*</span>
                </label>
                <textarea
                  id="cancel-reason"
                  rows={3}
                  value={cancelReason}
                  onChange={(e) => setCancelReason(e.target.value)}
                  placeholder="Ex : Document obsolète, modification des termes demandée..."
                  className="w-full rounded-xl border border-gray-300 p-3 text-xs text-gray-900 focus:border-red-500 focus:outline-none focus:ring-1 focus:ring-red-500"
                  required
                />
              </div>

              <div className="flex items-center justify-end gap-2.5">
                <button
                  type="button"
                  onClick={() => setIsCancelModalOpen(false)}
                  disabled={cancelContract.isPending}
                  className="rounded-xl border border-gray-200 px-4 py-2 text-xs font-semibold text-gray-700 hover:bg-gray-50"
                >
                  Retour
                </button>
                <button
                  type="submit"
                  disabled={cancelContract.isPending || cancelReason.trim().length < 3}
                  className="rounded-xl bg-red-600 px-4 py-2 text-xs font-semibold text-white hover:bg-red-700 disabled:opacity-50"
                >
                  {cancelContract.isPending ? "Annulation..." : "Confirmer l'annulation"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
