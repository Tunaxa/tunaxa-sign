import { useState } from "react";
import { useParams, Link } from "react-router-dom";
import {
  useContract,
  useSendContract,
  useCancelContract,
  useDeleteParticipant,
  useUpdateParticipant,
  useDownloadContractPdf,
  useDownloadCertificate,
  useContractAudit,
  type Participant,
  type AuditTimelineItem,
} from "@/hooks/use-contracts";
import { ParticipantModal } from "@/components/contracts/ParticipantModal";
import { SendConfirmModal } from "@/components/contracts/SendConfirmModal";
import { Button, StatusBadge, Card } from "@axa-sign/ui";
import { format } from "date-fns";
import {
  ArrowLeft,
  Send,
  XCircle,
  CheckCircle2,
  Clock,
  ShieldCheck,
  Calendar,
  Layers,
  FileCheck,
  FileText,
  UserPlus,
  Pencil,
  Trash2,
  ArrowUp,
  ArrowDown,
  PenTool,
  CheckCircle,
  Copy,
  Eye,
  AlertTriangle,
  Users,
  Download,
  RotateCw,
  Globe,
  Mail,
  FilePlus,
} from "lucide-react";

export function ContractDetailPage() {
  const { id } = useParams<{ id: string }>();
  const { data: contract, isLoading } = useContract(id!);
  const sendContract = useSendContract();
  const cancelContract = useCancelContract();
  const deleteParticipant = useDeleteParticipant();
  const updateParticipant = useUpdateParticipant();

  // Downloads (AXS-018)
  const downloadPdf = useDownloadContractPdf();
  const downloadCert = useDownloadCertificate();

  // Real Audit Trail (AXS-019)
  const {
    data: auditData,
    isLoading: isAuditLoading,
    error: auditError,
    refetch: refetchAudit,
    isFetching: isAuditFetching,
  } = useContractAudit(id!);

  // Participant Modal States
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editingParticipant, setEditingParticipant] = useState<Participant | null>(null);
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  // Send Confirmation Modal & Guard States (AXS-017)
  const [isSendConfirmOpen, setIsSendConfirmOpen] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);

  if (isLoading) {
    return (
      <div className="space-y-4 animate-pulse">
        <div className="h-6 w-32 bg-slate-200 rounded" />
        <div className="h-28 bg-white rounded-2xl border border-slate-200" />
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          <div className="lg:col-span-2 h-72 bg-white rounded-2xl border border-slate-200" />
          <div className="h-72 bg-white rounded-2xl border border-slate-200" />
        </div>
      </div>
    );
  }

  if (!contract) {
    return (
      <div className="text-center py-20">
        <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl bg-red-50 text-red-500 mb-4">
          <XCircle size={32} />
        </div>
        <h2 className="text-lg font-bold text-slate-900">Contrat introuvable</h2>
        <p className="text-xs text-slate-500 mt-1 max-w-sm mx-auto">
          L'accord demandé n'existe pas ou vous n'avez pas l'autorisation d'y accéder.
        </p>
        <Link
          to="/contracts"
          className="mt-5 inline-flex items-center gap-1.5 rounded-xl bg-brand-600 px-4 py-2 text-xs font-semibold text-white shadow-sm hover:bg-brand-700"
        >
          <ArrowLeft size={15} /> Retourner à la liste des contrats
        </Link>
      </div>
    );
  }

  const isDraft = contract.status === "DRAFT";
  const isCompleted = contract.status === "COMPLETED";
  const sortedParticipants = [...contract.participants].sort(
    (a, b) => (a.signingOrder ?? 0) - (b.signingOrder ?? 0)
  );

  // Guards for "Envoyer pour signature" (AXS-017)
  const latestVersion = contract.versions?.[0];
  const documentInfo = latestVersion?.document;
  const hasDocument = Boolean(
    (contract.versions && contract.versions.length > 0) ||
    (contract._count?.versions && contract._count.versions > 0)
  );

  const signers = sortedParticipants.filter(
    (p) => (p.type || "SIGNER") === "SIGNER"
  );
  const hasSigner = signers.length > 0;
  const canSend = hasDocument && hasSigner;

  const handleDownloadPdf = async () => {
    try {
      setActionError(null);
      await downloadPdf.mutateAsync({
        contractId: contract.id,
        filename: `${contract.title.replace(/[^a-zA-Z0-9_-]/g, "_")}_signe.pdf`,
      });
    } catch (err: unknown) {
      setActionError(err instanceof Error ? err.message : "Erreur lors du téléchargement du PDF signé.");
    }
  };

  const handleDownloadCertificate = async () => {
    try {
      setActionError(null);
      await downloadCert.mutateAsync({
        contractId: contract.id,
        filename: `certificat_${contract.title.replace(/[^a-zA-Z0-9_-]/g, "_")}.pdf`,
      });
    } catch (err: unknown) {
      setActionError(err instanceof Error ? err.message : "Erreur lors du téléchargement du certificat.");
    }
  };

  const getSendTooltip = () => {
    if (!hasDocument && !hasSigner) {
      return "Document PDF manquant et aucun signataire (rôle Signataire) désigné.";
    }
    if (!hasDocument) {
      return "Veuillez associer un document PDF avant de pouvoir envoyer ce contrat.";
    }
    if (!hasSigner) {
      return "Veuillez désigner au moins un participant ayant le rôle « Signataire » pour envoyer le contrat.";
    }
    return "Déclencher l'envoi officiel du contrat aux signataires";
  };

  const handleOpenSendModal = () => {
    if (!canSend) return;
    setSendError(null);
    setIsSendConfirmOpen(true);
  };

  const handleConfirmSend = async () => {
    if (!contract || !canSend) return;
    try {
      setSendError(null);
      await sendContract.mutateAsync(contract.id);
      setIsSendConfirmOpen(false);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Erreur lors de l'envoi du contrat.";
      setSendError(msg);
    }
  };

  const handleOpenAdd = () => {
    setEditingParticipant(null);
    setIsModalOpen(true);
  };

  const handleOpenEdit = (p: Participant) => {
    setEditingParticipant(p);
    setIsModalOpen(true);
  };

  const handleDelete = async (participantId: string) => {
    try {
      setActionError(null);
      await deleteParticipant.mutateAsync({ id: participantId, contractId: contract.id });
      setDeleteConfirmId(null);
    } catch (err: unknown) {
      setActionError(err instanceof Error ? err.message : "Erreur lors de la suppression.");
    }
  };

  const handleMoveOrder = async (index: number, direction: "up" | "down") => {
    if (!isDraft) return;
    const targetIndex = direction === "up" ? index - 1 : index + 1;
    if (targetIndex < 0 || targetIndex >= sortedParticipants.length) return;

    const currentP = sortedParticipants[index];
    const targetP = sortedParticipants[targetIndex];

    try {
      setActionError(null);
      const currentOrder = currentP.signingOrder ?? index + 1;
      const targetOrder = targetP.signingOrder ?? targetIndex + 1;

      // Swap orders
      await Promise.all([
        updateParticipant.mutateAsync({
          id: currentP.id,
          contractId: contract.id,
          data: { signingOrder: targetOrder },
        }),
        updateParticipant.mutateAsync({
          id: targetP.id,
          contractId: contract.id,
          data: { signingOrder: currentOrder },
        }),
      ]);
    } catch (err: unknown) {
      setActionError(err instanceof Error ? err.message : "Erreur lors du réordonnancement.");
    }
  };

  const getTypeBadge = (type?: string) => {
    switch (type) {
      case "APPROVER":
        return {
          label: "Approbateur",
          icon: CheckCircle,
          className: "bg-emerald-50 text-emerald-700 border-emerald-200/60",
        };
      case "CC":
        return {
          label: "En copie",
          icon: Copy,
          className: "bg-slate-100 text-slate-700 border-slate-200",
        };
      case "VIEWER":
        return {
          label: "Observateur",
          icon: Eye,
          className: "bg-purple-50 text-purple-700 border-purple-200/60",
        };
      case "SIGNER":
      default:
        return {
          label: "Signataire",
          icon: PenTool,
          className: "bg-blue-50 text-blue-700 border-blue-200/60",
        };
    }
  };

  // Audit events formatting & configuration helper (AXS-019)
  const getAuditEventMeta = (type: string) => {
    switch (type) {
      case "contract.created":
        return {
          title: "Contrat créé",
          description: "Brouillon initialisé et document scellé",
          badge: "Création",
          badgeClass: "bg-blue-50 text-blue-700 border-blue-200/60",
          icon: FilePlus,
          iconBg: "bg-blue-100 text-blue-600",
        };
      case "contract.sent":
        return {
          title: "Contrat envoyé pour signature",
          description: "Circuit de signature déclenché et invitations transmises",
          badge: "Envoi",
          badgeClass: "bg-indigo-50 text-indigo-700 border-indigo-200/60",
          icon: Send,
          iconBg: "bg-indigo-100 text-indigo-600",
        };
      case "participant.invited":
        return {
          title: "Invitation transmise au signataire",
          description: "Jeton de session sécurisé délivré au signataire par email",
          badge: "Invitation",
          badgeClass: "bg-sky-50 text-sky-700 border-sky-200/60",
          icon: Mail,
          iconBg: "bg-sky-100 text-sky-600",
        };
      case "contract.viewed":
      case "signing_session.viewed":
      case "document.viewed":
        return {
          title: "Document consulté",
          description: "Ouverture du document par un participant",
          badge: "Consultation",
          badgeClass: "bg-purple-50 text-purple-700 border-purple-200/60",
          icon: Eye,
          iconBg: "bg-purple-100 text-purple-600",
        };
      case "contract.signed":
      case "signature.created":
      case "participant.signed":
        return {
          title: "Signature apposée",
          description: "Signature électronique qualifiée apposée sur le document",
          badge: "Signé",
          badgeClass: "bg-emerald-50 text-emerald-700 border-emerald-200/60",
          icon: PenTool,
          iconBg: "bg-emerald-100 text-emerald-600",
        };
      case "contract.completed":
        return {
          title: "Contrat scellé et finalisé",
          description: "Toutes les signatures requises ont été collectées avec succès",
          badge: "Terminé",
          badgeClass: "bg-emerald-100 text-emerald-800 border-emerald-300",
          icon: CheckCircle2,
          iconBg: "bg-emerald-600 text-white",
        };
      case "certificate.generated":
        return {
          title: "Certificat de conformité émis",
          description: "Certificat d'achèvement eIDAS généré avec horodatage qualifié",
          badge: "Certificat",
          badgeClass: "bg-teal-50 text-teal-700 border-teal-200/60",
          icon: FileCheck,
          iconBg: "bg-teal-100 text-teal-700",
        };
      case "contract.cancelled":
        return {
          title: "Contrat annulé",
          description: "Le contrat a été annulé par l'initiateur",
          badge: "Annulé",
          badgeClass: "bg-red-50 text-red-700 border-red-200/60",
          icon: XCircle,
          iconBg: "bg-red-100 text-red-600",
        };
      case "contract.rejected":
        return {
          title: "Refus de signer",
          description: "Un signataire a refusé d'apposer sa signature",
          badge: "Refusé",
          badgeClass: "bg-amber-50 text-amber-700 border-amber-200/60",
          icon: AlertTriangle,
          iconBg: "bg-amber-100 text-amber-600",
        };
      default:
        return {
          title: type.replace(".", " "),
          description: "Événement de conformité enregistré",
          badge: "Audit",
          badgeClass: "bg-slate-100 text-slate-700 border-slate-200",
          icon: ShieldCheck,
          iconBg: "bg-slate-100 text-slate-600",
        };
    }
  };

  // Compile full ordered timeline from backend audit events or synthesis (AXS-019)
  const timelineEvents: AuditTimelineItem[] = [];
  if (auditData?.data && auditData.data.length > 0) {
    timelineEvents.push(...auditData.data);
  }

  // Ensure initial contract creation event is visible in the timeline
  const hasCreation = timelineEvents.some((e) => e.type === "contract.created");
  if (!hasCreation && contract) {
    timelineEvents.unshift({
      id: `init-creation-${contract.id}`,
      type: "contract.created",
      timestamp: contract.createdAt,
      actor: {
        id: contract.creator.id,
        name: `${contract.creator.firstName} ${contract.creator.lastName}`,
        email: contract.creator.email,
      },
      ipAddress: null,
    });
  }

  // Ensure sent event is in timeline if contract.sentAt exists but wasn't in audit_events
  const hasSent = timelineEvents.some((e) => e.type === "contract.sent");
  if (!hasSent && contract.sentAt) {
    timelineEvents.push({
      id: `contract-sent-${contract.id}`,
      type: "contract.sent",
      timestamp: contract.sentAt,
      actor: {
        id: contract.creator.id,
        name: `${contract.creator.firstName} ${contract.creator.lastName}`,
        email: contract.creator.email,
      },
      ipAddress: null,
    });
  }

  // Ensure completed event is in timeline if contract.completedAt exists but wasn't in audit_events
  const hasCompleted = timelineEvents.some((e) => e.type === "contract.completed");
  if (!hasCompleted && contract.completedAt) {
    timelineEvents.push({
      id: `contract-completed-${contract.id}`,
      type: "contract.completed",
      timestamp: contract.completedAt,
      actor: null,
      ipAddress: null,
    });
  }

  // Sort chronologically ascending
  timelineEvents.sort(
    (a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime()
  );

  return (
    <div className="space-y-6">
      {/* Back button */}
      <div>
        <Link
          to="/contracts"
          className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-500 hover:text-slate-800 transition-colors"
        >
          <ArrowLeft size={15} /> Retourner aux contrats
        </Link>
      </div>

      {/* Main Contract Header Card */}
      <Card padding="lg">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-3">
              <h1 className="text-xl md:text-2xl font-bold tracking-tight text-slate-900">
                {contract.title}
              </h1>
              <StatusBadge status={contract.status} />
            </div>
            <p className="text-xs text-slate-500 flex flex-wrap items-center gap-2">
              <span>Initié par {contract.creator.firstName} {contract.creator.lastName}</span>
              <span>•</span>
              <span>{format(new Date(contract.createdAt), "dd MMM yyyy 'à' HH:mm")}</span>
            </p>
          </div>

          {/* Action buttons (only in DRAFT state) */}
          {isDraft && (
            <div className="flex flex-wrap items-center gap-2.5">
              {/* Send Button with Tooltip and Guards (AXS-017) */}
              <div
                className="relative group inline-flex"
                title={!canSend ? getSendTooltip() : undefined}
              >
                <Button
                  variant="primary"
                  onClick={handleOpenSendModal}
                  loading={sendContract.isPending}
                  disabled={!canSend || sendContract.isPending}
                  aria-disabled={!canSend}
                  leftIcon={<Send size={15} />}
                >
                  Envoyer pour signature
                </Button>

                {/* Explicit floating tooltip on hover/focus when disabled (AXS-017) */}
                {!canSend && (
                  <div
                    role="tooltip"
                    className="pointer-events-none absolute bottom-full left-1/2 -translate-x-1/2 mb-2.5 w-64 rounded-xl bg-slate-900 px-3.5 py-2.5 text-center text-xs text-white shadow-xl opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity z-30"
                  >
                    <div className="flex items-center justify-center gap-1.5 text-amber-300 font-bold mb-1">
                      <AlertTriangle size={13} className="shrink-0" />
                      <span>Envoi verrouillé</span>
                    </div>
                    <p className="text-[11px] text-slate-200 leading-snug">
                      {getSendTooltip()}
                    </p>
                    <div className="absolute top-full left-1/2 -translate-x-1/2 border-4 border-transparent border-t-slate-900" />
                  </div>
                )}
              </div>

              <Button
                variant="danger"
                onClick={() => cancelContract.mutate(contract.id)}
                loading={cancelContract.isPending}
                leftIcon={<XCircle size={15} />}
              >
                Annuler
              </Button>
            </div>
          )}

          {/* Action buttons (only in COMPLETED state - AXS-018) */}
          {isCompleted && (
            <div className="flex flex-wrap items-center gap-2.5">
              <Button
                variant="primary"
                onClick={handleDownloadPdf}
                loading={downloadPdf.isPending}
                leftIcon={<Download size={15} />}
              >
                Télécharger le PDF signé
              </Button>
              <Button
                variant="secondary"
                onClick={handleDownloadCertificate}
                loading={downloadCert.isPending}
                leftIcon={<FileCheck size={15} />}
              >
                Télécharger le certificat
              </Button>
            </div>
          )}
        </div>

        {/* Pre-Flight Checklist Banner for DRAFT status (AXS-017) */}
        {isDraft && (
          <div
            className={`mt-4 rounded-xl border p-3.5 transition-all ${
              canSend
                ? "border-emerald-200/80 bg-emerald-50/60 text-emerald-950"
                : "border-amber-200 bg-amber-50/70 text-amber-950"
            }`}
          >
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="flex items-start sm:items-center gap-2.5 min-w-0">
                {canSend ? (
                  <CheckCircle2 size={18} className="text-emerald-600 shrink-0 mt-0.5 sm:mt-0" />
                ) : (
                  <AlertTriangle size={18} className="text-amber-600 shrink-0 mt-0.5 sm:mt-0" />
                )}
                <div>
                  <h4 className="text-xs font-bold">
                    {canSend
                      ? "Garde-fous validés — Prêt pour l'envoi"
                      : "Garde-fous d'envoi non satisfaits"}
                  </h4>
                  <p className="text-[11px] text-slate-600 mt-0.5">
                    {canSend
                      ? "Le document et les signataires sont configurés. Vous pouvez déclencher le circuit de signature."
                      : "Les conditions ci-dessous doivent être réunies pour pouvoir envoyer ce contrat."}
                  </p>
                </div>
              </div>

              {/* Checklist Badges */}
              <div className="flex flex-wrap items-center gap-2 text-xs shrink-0">
                {/* 1. Document Guard */}
                <div
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-semibold ${
                    hasDocument
                      ? "bg-emerald-100/80 text-emerald-800 border border-emerald-200/50"
                      : "bg-amber-100 text-amber-800 border border-amber-300/60"
                  }`}
                  title={hasDocument ? "Document PDF présent" : "Aucun fichier PDF n'est associé"}
                >
                  {hasDocument ? (
                    <CheckCircle size={13} className="text-emerald-700" />
                  ) : (
                    <XCircle size={13} className="text-amber-700" />
                  )}
                  <span>Document PDF {hasDocument ? "attaché" : "manquant"}</span>
                </div>

                {/* 2. Signer Guard */}
                <div
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-semibold ${
                    hasSigner
                      ? "bg-emerald-100/80 text-emerald-800 border border-emerald-200/50"
                      : "bg-amber-100 text-amber-800 border border-amber-300/60"
                  }`}
                  title={
                    hasSigner
                      ? `${signers.length} participant(s) avec le rôle Signataire`
                      : "Au moins 1 participant doit avoir le rôle Signataire"
                  }
                >
                  {hasSigner ? (
                    <CheckCircle size={13} className="text-emerald-700" />
                  ) : (
                    <XCircle size={13} className="text-amber-700" />
                  )}
                  <span>
                    {hasSigner
                      ? `${signers.length} signataire${signers.length > 1 ? "s" : ""} (SIGNER)`
                      : "Aucun SIGNER"}
                  </span>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Global Action / API Error Banner */}
        {(actionError || sendError) && (
          <div className="mt-4 flex items-center justify-between gap-2.5 rounded-xl border border-red-200 bg-red-50 p-3 text-xs text-red-700">
            <div className="flex items-center gap-2">
              <XCircle size={16} className="text-red-500 shrink-0" />
              <span>{sendError || actionError}</span>
            </div>
            <button
              type="button"
              onClick={() => {
                setActionError(null);
                setSendError(null);
              }}
              className="text-red-400 hover:text-red-700 text-[11px] underline"
            >
              Fermer
            </button>
          </div>
        )}
      </Card>

      {/* Detail Layout */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Left Column: Participants & Audit Trail */}
        <div className="lg:col-span-2 space-y-6">
          {/* Participants Card (AXS-016) */}
          <Card padding="md">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-4 pb-3 border-b border-slate-100">
              <div className="flex items-center gap-2.5">
                <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-brand-50 text-brand-600">
                  <Users size={18} />
                </div>
                <div>
                  <h2 className="text-base font-bold text-slate-900">
                    Signataires & Participants
                  </h2>
                  <p className="text-[11px] text-slate-500">
                    Circuit de signature séquentiel et gestion des rôles
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-2.5">
                <span className="text-xs font-semibold text-slate-500 bg-slate-100 px-2.5 py-1 rounded-full">
                  {contract.participants.length} participant{contract.participants.length !== 1 ? "s" : ""}
                </span>
                {isDraft && (
                  <Button
                    variant="primary"
                    size="sm"
                    onClick={handleOpenAdd}
                    leftIcon={<UserPlus size={14} />}
                  >
                    Ajouter un signataire
                  </Button>
                )}
              </div>
            </div>

            {/* Sequential order notice */}
            {sortedParticipants.length > 1 && (
              <div className="mb-4 rounded-xl bg-slate-50/80 border border-slate-100 px-3.5 py-2 text-[11px] text-slate-600 flex items-center justify-between">
                <span>
                  L'ordre de signature est respecté : chaque participant reçoit le document lorsque le précédent a signé.
                </span>
                <span className="font-bold text-brand-700 bg-brand-50 px-2 py-0.5 rounded">
                  Ordre 1 → {sortedParticipants.length}
                </span>
              </div>
            )}

            {sortedParticipants.length === 0 ? (
              <div className="py-12 px-4 text-center rounded-xl border border-dashed border-slate-200 bg-slate-50/40">
                <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-xl bg-slate-100 text-slate-400 mb-3">
                  <Users size={24} />
                </div>
                <h3 className="text-sm font-semibold text-slate-800">
                  Aucun participant configuré
                </h3>
                <p className="text-xs text-slate-500 mt-1 max-w-sm mx-auto">
                  Définissez les signataires, approbateurs ou personnes en copie pour ce document.
                </p>
                {isDraft && (
                  <Button
                    variant="primary"
                    size="sm"
                    className="mt-4"
                    onClick={handleOpenAdd}
                    leftIcon={<UserPlus size={15} />}
                  >
                    Ajouter le premier signataire
                  </Button>
                )}
              </div>
            ) : (
              <div className="space-y-3">
                {sortedParticipants.map((p, index) => {
                  const isSigned = p.status === "SIGNED";
                  const badge = getTypeBadge(p.type);
                  const BadgeIcon = badge.icon;
                  const initials = p.name
                    .split(" ")
                    .map((n) => n[0])
                    .join("")
                    .toUpperCase()
                    .slice(0, 2);

                  return (
                    <div
                      key={p.id}
                      className="flex flex-col sm:flex-row sm:items-center justify-between p-4 rounded-xl border border-slate-200/70 bg-white hover:border-slate-300 hover:shadow-xs transition-all gap-4"
                    >
                      {/* Left: Order and User Details */}
                      <div className="flex items-center gap-3.5 min-w-0">
                        {/* Order & Reordering controls in DRAFT */}
                        <div className="flex flex-col items-center shrink-0">
                          <span
                            className="flex h-7 w-7 items-center justify-center rounded-lg bg-slate-100 text-xs font-bold text-slate-700"
                            title={`Étape ${p.signingOrder ?? index + 1}`}
                          >
                            {p.signingOrder ?? index + 1}
                          </span>
                          {isDraft && sortedParticipants.length > 1 && (
                            <div className="flex gap-0.5 mt-1">
                              <button
                                type="button"
                                disabled={index === 0}
                                onClick={() => handleMoveOrder(index, "up")}
                                className="p-0.5 text-slate-400 hover:text-brand-600 disabled:opacity-20 transition-colors"
                                title="Monter dans l'ordre"
                                aria-label="Monter"
                              >
                                <ArrowUp size={12} />
                              </button>
                              <button
                                type="button"
                                disabled={index === sortedParticipants.length - 1}
                                onClick={() => handleMoveOrder(index, "down")}
                                className="p-0.5 text-slate-400 hover:text-brand-600 disabled:opacity-20 transition-colors"
                                title="Descendre dans l'ordre"
                                aria-label="Descendre"
                              >
                                <ArrowDown size={12} />
                              </button>
                            </div>
                          )}
                        </div>

                        {/* Avatar */}
                        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-brand-50 border border-brand-200/60 font-bold text-xs text-brand-700 shadow-2xs">
                          {initials || "U"}
                        </div>

                        {/* Details */}
                        <div className="min-w-0 space-y-0.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <p className="font-bold text-sm text-slate-900 truncate">{p.name}</p>
                            {p.role && (
                              <span className="text-[10px] font-medium text-slate-600 bg-slate-100 px-2 py-0.5 rounded-md">
                                {p.role}
                              </span>
                            )}
                            <span
                              className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[10px] font-semibold border ${badge.className}`}
                            >
                              <BadgeIcon size={11} />
                              {badge.label}
                            </span>
                          </div>
                          <p className="text-xs text-slate-500 truncate">{p.email}</p>
                        </div>
                      </div>

                      {/* Right: Status and Edit/Delete Actions */}
                      <div className="flex items-center justify-between sm:justify-end gap-3 shrink-0 pt-2 sm:pt-0 border-t sm:border-t-0 border-slate-100">
                        {/* Status Badge */}
                        <span
                          className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-semibold ring-1 ring-inset ${
                            isSigned
                              ? "bg-emerald-50 text-emerald-700 ring-emerald-600/20"
                              : "bg-slate-100 text-slate-600 ring-slate-500/20"
                          }`}
                        >
                          {isSigned ? <CheckCircle2 size={12} /> : <Clock size={12} />}
                          {p.status}
                        </span>

                        {/* Edit & Delete Buttons in DRAFT */}
                        {isDraft && (
                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => handleOpenEdit(p)}
                              className="p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 rounded-lg transition-colors"
                              title="Modifier ce signataire"
                              aria-label="Modifier"
                            >
                              <Pencil size={15} />
                            </button>
                            <button
                              type="button"
                              onClick={() => setDeleteConfirmId(p.id)}
                              className="p-1.5 text-slate-400 hover:bg-red-50 hover:text-red-600 rounded-lg transition-colors"
                              title="Supprimer ce signataire"
                              aria-label="Supprimer"
                            >
                              <Trash2 size={15} />
                            </button>
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </Card>

          {/* Cryptographic Audit Trail (AXS-019) */}
          <Card padding="md">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-5 pb-3.5 border-b border-slate-100">
              <div className="flex items-center gap-2.5">
                <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-emerald-50 text-emerald-600">
                  <ShieldCheck size={18} />
                </div>
                <div>
                  <h2 className="text-base font-bold text-slate-900 flex items-center gap-2">
                    Journal des Événements & Piste d'Audit
                  </h2>
                  <p className="text-[11px] text-slate-500">
                    Preuves cryptographiques et horodatage eIDAS qualifié
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-2">
                <span className="text-[11px] font-semibold text-emerald-700 bg-emerald-50 px-2.5 py-1 rounded-full border border-emerald-200/60">
                  {timelineEvents.length} événement{timelineEvents.length > 1 ? "s" : ""}
                </span>
                <button
                  type="button"
                  onClick={() => refetchAudit()}
                  className="p-1.5 text-slate-400 hover:text-slate-700 hover:bg-slate-100 rounded-lg transition-colors"
                  title="Actualiser la piste d'audit"
                  aria-label="Actualiser"
                >
                  <RotateCw size={14} className={isAuditFetching ? "animate-spin text-brand-600" : ""} />
                </button>
              </div>
            </div>

            {/* Audit Content */}
            {isAuditLoading ? (
              <div className="space-y-4 py-2">
                {[1, 2, 3].map((i) => (
                  <div key={i} className="flex items-start gap-3 animate-pulse">
                    <div className="h-6 w-6 rounded-full bg-slate-200 shrink-0" />
                    <div className="flex-1 space-y-2">
                      <div className="h-3 w-40 bg-slate-200 rounded" />
                      <div className="h-2.5 w-60 bg-slate-100 rounded" />
                    </div>
                  </div>
                ))}
              </div>
            ) : auditError ? (
              <div className="p-4 rounded-xl bg-red-50 border border-red-200 text-xs text-red-700 flex items-center justify-between">
                <span>Erreur lors du chargement de la piste d'audit.</span>
                <button
                  type="button"
                  onClick={() => refetchAudit()}
                  className="font-semibold underline text-red-800 hover:text-red-950"
                >
                  Réessayer
                </button>
              </div>
            ) : timelineEvents.length === 0 ? (
              <div className="text-center py-8 text-xs text-slate-500">
                Aucun événement d'audit enregistré.
              </div>
            ) : (
              <div className="relative pl-6 space-y-6 before:absolute before:left-3 before:top-2 before:bottom-2 before:w-0.5 before:bg-slate-200/80">
                {timelineEvents.map((event, idx) => {
                  const meta = getAuditEventMeta(event.type);
                  const Icon = meta.icon;
                  const eventDate = new Date(event.timestamp);
                  const utcFormatted = format(eventDate, "dd MMM yyyy 'à' HH:mm:ss") + " UTC";

                  return (
                    <div key={event.id || idx} className="relative group">
                      {/* Timeline Dot with sequence number / icon */}
                      <div
                        className={`absolute -left-[30px] flex h-6 w-6 items-center justify-center rounded-full border-2 border-white shadow-2xs font-bold text-[10px] ${meta.iconBg}`}
                        title={`Événement #${idx + 1}`}
                      >
                        <Icon size={12} />
                      </div>

                      {/* Event Details Card */}
                      <div className="rounded-xl border border-slate-200/80 bg-white p-3.5 hover:border-slate-300 hover:shadow-xs transition-all space-y-1.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <span className="font-bold text-xs text-slate-900">
                              {meta.title}
                            </span>
                            <span
                              className={`text-[10px] font-semibold px-2 py-0.5 rounded-md border ${meta.badgeClass}`}
                            >
                              {meta.badge}
                            </span>
                          </div>
                          {/* Date UTC (AXS-019) */}
                          <span
                            className="text-[11px] font-medium text-slate-500 flex items-center gap-1 shrink-0"
                            title={`Timestamp ISO: ${event.timestamp}`}
                          >
                            <Clock size={12} className="text-slate-400" />
                            {utcFormatted}
                          </span>
                        </div>

                        <p className="text-xs text-slate-600">
                          {meta.description}
                        </p>

                        {/* Actor & IP Metadata footer (AXS-019) */}
                        <div className="flex flex-wrap items-center justify-between pt-2 border-t border-slate-100 text-[11px] text-slate-500 gap-2">
                          <div className="flex items-center gap-1.5 min-w-0">
                            <span className="text-slate-400">Acteur :</span>
                            <span className="font-semibold text-slate-800 truncate">
                              {event.actor?.name || event.actor?.email
                                ? `${event.actor.name || ""} (${event.actor.email || ""})`.trim()
                                : "Système AXA Sign (Automatique)"}
                            </span>
                          </div>

                          <div className="flex items-center gap-1 shrink-0">
                            <span className="inline-flex items-center gap-1 font-mono text-[10px] text-slate-600 bg-slate-50 px-2 py-0.5 rounded border border-slate-200">
                              <Globe size={11} className="text-slate-400" />
                              {event.ipAddress ? `IP: ${event.ipAddress}` : "IP: Sécurisée"}
                            </span>
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </Card>
        </div>

        {/* Right Column: Document Card & Metadata Overview */}
        <div className="space-y-6">
          {/* Document Card (AXS-017 & AXS-018) */}
          <Card padding="md">
            <div className="flex items-center justify-between mb-3 pb-2 border-b border-slate-100">
              <h3 className="text-sm font-semibold text-slate-900 flex items-center gap-2">
                <FileText size={16} className="text-brand-600" />
                Document Associé
              </h3>
              <span
                className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${
                  hasDocument
                    ? "bg-emerald-50 text-emerald-700 border border-emerald-200/50"
                    : "bg-amber-50 text-amber-700 border border-amber-200/50"
                }`}
              >
                {hasDocument ? "Attaché" : "Manquant"}
              </span>
            </div>

            {hasDocument ? (
              <div className="space-y-3">
                <div className="flex items-start gap-3 p-2.5 rounded-xl bg-slate-50 border border-slate-100">
                  <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-red-50 text-red-600 font-bold text-xs shrink-0">
                    PDF
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="text-xs font-bold text-slate-900 truncate" title={documentInfo?.name || `${contract.title}.pdf`}>
                      {documentInfo?.name || `${contract.title}.pdf`}
                    </p>
                    <p className="text-[11px] text-slate-500 mt-0.5">
                      {documentInfo?.size
                        ? `${(documentInfo.size / (1024 * 1024)).toFixed(2)} Mo`
                        : "Fichier PDF sécurisé"}
                      {latestVersion && ` • Version ${latestVersion.version}`}
                    </p>
                  </div>
                </div>

                {latestVersion?.sha256 && (
                  <div>
                    <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider block mb-1">
                      Empreinte SHA-256
                    </span>
                    <p className="text-[10px] font-mono text-slate-600 bg-slate-100/70 px-2 py-1 rounded truncate border border-slate-200/50 select-all" title={latestVersion.sha256}>
                      {latestVersion.sha256}
                    </p>
                  </div>
                )}

                {/* Direct downloads when completed (AXS-018) */}
                {isCompleted && (
                  <div className="pt-2 border-t border-slate-100 flex flex-col gap-2">
                    <Button
                      variant="primary"
                      size="sm"
                      onClick={handleDownloadPdf}
                      loading={downloadPdf.isPending}
                      leftIcon={<Download size={14} />}
                      className="w-full justify-center"
                    >
                      Télécharger le PDF signé
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={handleDownloadCertificate}
                      loading={downloadCert.isPending}
                      leftIcon={<FileCheck size={14} />}
                      className="w-full justify-center text-xs"
                    >
                      Télécharger le certificat
                    </Button>
                  </div>
                )}
              </div>
            ) : (
              <div className="py-4 text-center">
                <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-xl bg-amber-50 text-amber-600 mb-2">
                  <FileText size={20} />
                </div>
                <p className="text-xs font-semibold text-slate-700">Aucun document attaché</p>
                <p className="text-[11px] text-slate-400 mt-0.5 max-w-[200px] mx-auto">
                  Un document PDF doit être rattaché pour pouvoir envoyer ce contrat.
                </p>
              </div>
            )}
          </Card>

          {/* Metadata Card */}
          <Card padding="md">
            <h3 className="text-sm font-semibold text-slate-900 mb-3 pb-2 border-b border-slate-100">
              Métadonnées du Contrat
            </h3>
            <div className="space-y-3 text-xs">
              <div className="flex justify-between items-center py-1">
                <span className="text-slate-500 flex items-center gap-1.5">
                  <Layers size={14} className="text-slate-400" /> Source
                </span>
                <span className="font-medium text-slate-800">{contract.source}</span>
              </div>
              <div className="flex justify-between items-center py-1">
                <span className="text-slate-500 flex items-center gap-1.5">
                  <FileCheck size={14} className="text-slate-400" /> Versions
                </span>
                <span className="font-medium text-slate-800">{contract._count?.versions ?? (contract.versions?.length || 0)}</span>
              </div>
              <div className="flex justify-between items-center py-1">
                <span className="text-slate-500 flex items-center gap-1.5">
                  <ShieldCheck size={14} className="text-slate-400" /> Signatures
                </span>
                <span className="font-medium text-slate-800">{contract._count?.signatures ?? 0}</span>
              </div>
              <div className="flex justify-between items-center py-1">
                <span className="text-slate-500 flex items-center gap-1.5">
                  <Calendar size={14} className="text-slate-400" /> Création
                </span>
                <span className="font-medium text-slate-800">
                  {format(new Date(contract.createdAt), "dd MMM yyyy")}
                </span>
              </div>
            </div>
          </Card>
        </div>
      </div>

      {/* Send Confirmation Modal (AXS-017) */}
      <SendConfirmModal
        isOpen={isSendConfirmOpen}
        onClose={() => {
          setIsSendConfirmOpen(false);
          setSendError(null);
        }}
        onConfirm={handleConfirmSend}
        contractTitle={contract.title}
        documentName={documentInfo?.name}
        documentSize={documentInfo?.size}
        participants={sortedParticipants}
        isLoading={sendContract.isPending}
        errorMessage={sendError}
      />

      {/* Participant Modal (Add & Edit) */}
      <ParticipantModal
        isOpen={isModalOpen}
        onClose={() => {
          setIsModalOpen(false);
          setEditingParticipant(null);
        }}
        contractId={contract.id}
        participantToEdit={editingParticipant}
        defaultOrder={sortedParticipants.length + 1}
      />

      {/* Delete Confirmation Dialog */}
      {deleteConfirmId && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 backdrop-blur-sm p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-sm rounded-2xl bg-white p-6 shadow-modal border border-slate-100 animate-slide-in">
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-xl bg-red-50 text-red-600 mb-4">
              <Trash2 size={24} />
            </div>
            <h3 className="text-base font-bold text-center text-slate-900">
              Supprimer le signataire ?
            </h3>
            <p className="text-xs text-center text-slate-500 mt-1.5">
              Ce participant sera retiré du circuit de signature de ce contrat.
            </p>
            <div className="flex items-center justify-end gap-2.5 mt-6">
              <Button
                variant="secondary"
                size="sm"
                onClick={() => setDeleteConfirmId(null)}
              >
                Annuler
              </Button>
              <Button
                variant="danger"
                size="sm"
                loading={deleteParticipant.isPending}
                onClick={() => handleDelete(deleteConfirmId)}
              >
                Confirmer la suppression
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
