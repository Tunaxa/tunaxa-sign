import { useParams } from "react-router-dom";
import { useQuery, useMutation } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import {
  FileText,
  CheckCircle2,
  Pen,
  ArrowLeft,
  MousePointerClick,
  FileSignature,
  ShieldCheck,
  Lock,
  Download,
  AlertCircle,
  HelpCircle,
  XCircle,
  Scale,
  ExternalLink,
  Calendar,
  User,
  AlertTriangle,
} from "lucide-react";
import { DocumentViewer, type Placement } from "./components/DocumentViewer";
import { SignaturePad } from "./components/SignaturePad";
import { renderTypedSignature } from "./lib/signature";

const API_BASE = "/api/v1";

interface ParticipantInfo {
  id: string;
  name: string;
  email: string;
  status?: string;
  contract?: { id: string; title: string | null };
}

interface SessionResponse {
  session: {
    id: string;
    status: string;
    consentAcceptedAt?: string | null;
  };
  participant: ParticipantInfo;
}

async function fetchSession(token: string): Promise<SessionResponse> {
  const res = await fetch(`${API_BASE}/signing/session/${token}`);
  if (!res.ok) throw new Error("Invitation de signature invalide ou expirée");
  return res.json();
}

async function recordConsent(token: string) {
  const res = await fetch(`${API_BASE}/signing/session/${token}/consent`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || "Échec de l'enregistrement du consentement légal");
  }
  return res.json();
}

async function authenticateSession(token: string) {
  const res = await fetch(`${API_BASE}/signing/session/authenticate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token }),
  });
  if (!res.ok) throw new Error("Échec de l'authentification de session");
  return res.json();
}

async function declineSession(token: string, reason: string) {
  const res = await fetch(`${API_BASE}/signing/session/${token}/decline`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ reason }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || "Échec de l'enregistrement du refus");
  }
  return res.json();
}

async function signDocument(
  token: string,
  data: { type: string; imageData?: string; page?: number; fieldX?: number; fieldY?: number }
) {
  const res = await fetch(`${API_BASE}/signing/sign`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token, ...data }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || "Échec du scellement cryptographique");
  }
  return res.json();
}

type Step = "loading" | "consent" | "view" | "sign" | "complete" | "declined" | "error";

export function SigningPage() {
  const { token } = useParams<{ token: string }>();
  const [step, setStep] = useState<Step>("loading");
  const [signatureType, setSignatureType] = useState<"DRAWN" | "TYPED">("TYPED");
  const [typedName, setTypedName] = useState("");
  const [drawnData, setDrawnData] = useState<string | null>(null);
  const [placement, setPlacement] = useState<Placement | null>(null);
  const [error, setError] = useState("");
  const [hasReviewed, setHasReviewed] = useState(false);
  const dimsRef = useRef<{ width: number; height: number } | null>(null);
  const placementSetRef = useRef(false);

  // Legal Consent State (AXS-028)
  const [hasConsentedCheckbox, setHasConsentedCheckbox] = useState(false);
  const [isDisclosureModalOpen, setIsDisclosureModalOpen] = useState(false);

  // Decline State (AXS-029)
  const [isDeclineModalOpen, setIsDeclineModalOpen] = useState(false);
  const [declineReasonCategory, setDeclineReasonCategory] = useState("Désaccord avec les termes du document");
  const [declineReasonDetail, setDeclineReasonDetail] = useState("");
  const [declineError, setDeclineError] = useState("");
  const [declineConfirmationMessage, setDeclineConfirmationMessage] = useState("");

  // Download State (AXS-030)
  const [isDownloadingCopy, setIsDownloadingCopy] = useState(false);

  const { data: session, isLoading, isError } = useQuery<SessionResponse>({
    queryKey: ["signing-session", token],
    queryFn: () => fetchSession(token!),
    enabled: !!token,
    retry: false,
  });

  useEffect(() => {
    if (session) {
      if (session.participant?.status === "DECLINED" || session.session?.status === "DECLINED") {
        setStep("declined");
      } else if (session.participant?.status === "SIGNED") {
        setStep("complete");
      } else if (!session.session.consentAcceptedAt) {
        setStep("consent");
      } else {
        setStep("view");
      }

      if (session.participant?.name) {
        setTypedName(session.participant.name);
      }
    }
  }, [session]);

  const consentMutation = useMutation({
    mutationFn: () => recordConsent(token!),
    onSuccess: () => {
      setError("");
      setStep("view");
    },
    onError: (err: unknown) => {
      setError(err instanceof Error ? err.message : "Erreur lors de l'enregistrement du consentement.");
    },
  });

  const authenticateMutation = useMutation({
    mutationFn: () => authenticateSession(token!),
    onSuccess: () => {
      setStep("sign");
      setError("");
      if (!placementSetRef.current && dimsRef.current) {
        setPlacement({
          page: 1,
          x: dimsRef.current.width / 2 - 80,
          y: dimsRef.current.height * 0.88,
        });
        placementSetRef.current = true;
      }
    },
    onError: () => setError("Échec de l'authentification de la session. Veuillez réessayer."),
  });

  const declineMutation = useMutation({
    mutationFn: () => {
      const fullReason = `${declineReasonCategory} : ${declineReasonDetail.trim()}`;
      return declineSession(token!, fullReason);
    },
    onSuccess: () => {
      setIsDeclineModalOpen(false);
      setDeclineConfirmationMessage(
        `${declineReasonCategory} : ${declineReasonDetail.trim()}`
      );
      setStep("declined");
    },
    onError: (err: unknown) => {
      setDeclineError(err instanceof Error ? err.message : "Erreur lors du refus.");
    },
  });

  const signMutation = useMutation({
    mutationFn: () => {
      const imageData =
        signatureType === "TYPED"
          ? renderTypedSignature(typedName.trim()) ?? typedName.trim()
          : drawnData;
      return signDocument(token!, {
        type: signatureType,
        imageData: imageData ?? undefined,
        page: placement?.page,
        fieldX: placement?.x,
        fieldY: placement?.y,
      });
    },
    onSuccess: () => setStep("complete"),
    onError: (err: unknown) =>
      setError(err instanceof Error ? err.message : "Échec du scellement de la signature."),
  });

  const handleDownloadCopy = async () => {
    if (!token) return;
    try {
      setIsDownloadingCopy(true);
      setError("");
      const res = await fetch(`${API_BASE}/signing/session/${token}/download`);
      if (!res.ok) throw new Error("Le document signé n'est pas encore disponible au téléchargement.");
      const blob = await res.blob();
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${(contractTitle || "document").replace(/[^a-zA-Z0-9_-]/g, "_")}_copie_signee.pdf`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      window.URL.revokeObjectURL(url);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Erreur de téléchargement.");
    } finally {
      setIsDownloadingCopy(false);
    }
  };

  const canSign =
    (signatureType === "TYPED" && typedName.trim().length > 0) ||
    (signatureType === "DRAWN" && !!drawnData);

  const participant = session?.participant;
  const contractTitle = participant?.contract?.title || "Accord Contractuel";
  const documentUrl = token ? `${API_BASE}/signing/session/${token}/document` : "";

  if (isLoading) {
    return (
      <div className="flex h-screen items-center justify-center bg-slate-50">
        <div className="text-center">
          <div className="inline-flex h-12 w-12 items-center justify-center rounded-2xl bg-brand-600 text-white shadow-md animate-pulse mb-3">
            <FileSignature size={24} />
          </div>
          <p className="text-sm font-semibold text-slate-800">Vérification du lien de signature sécurisé...</p>
          <p className="text-xs text-slate-400 mt-1">Plateforme de confiance AXA Sign</p>
        </div>
      </div>
    );
  }

  if (isError || (!session && !isLoading)) {
    return (
      <div className="flex h-screen items-center justify-center bg-slate-50 px-4">
        <div className="w-full max-w-md rounded-2xl border border-red-200 bg-white p-8 text-center shadow-card">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-xl bg-red-50 text-red-500 mb-4">
            <AlertCircle size={28} />
          </div>
          <h2 className="text-lg font-bold text-slate-900">Lien de signature invalide ou expiré</h2>
          <p className="text-xs text-slate-500 mt-2 leading-relaxed">
            Cette invitation a expiré, a déjà été complétée ou a été révoquée par l'initiateur du contrat.
          </p>
          <p className="mt-4 text-xs font-semibold text-slate-700">
            Veuillez contacter l'expéditeur du document pour obtenir un nouveau lien de signature.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen flex flex-col bg-slate-100">
      {/* Top Header */}
      <header className="sticky top-0 z-20 flex h-16 shrink-0 items-center justify-between border-b border-slate-200 bg-white px-6 shadow-xs">
        <div className="flex items-center gap-3">
          <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-brand-600 text-white shadow-sm">
            <FileSignature size={20} />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <span className="font-bold text-sm tracking-tight text-slate-900">AXA SIGN</span>
              <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-[10px] font-semibold text-emerald-700 ring-1 ring-inset ring-emerald-600/20">
                <ShieldCheck size={11} /> eIDAS Conforme
              </span>
            </div>
            <p className="text-[11px] text-slate-400 truncate max-w-xs">{contractTitle}</p>
          </div>
        </div>

        {/* Stepper Progress */}
        <div className="hidden md:flex items-center gap-2 text-xs font-medium text-slate-500">
          <span className={`flex items-center gap-1.5 ${step === "consent" ? "text-brand-600 font-bold" : "text-slate-400"}`}>
            <span className={`h-5 w-5 rounded-full flex items-center justify-center text-[10px] ${step === "consent" ? "bg-brand-600 text-white" : "bg-slate-200"}`}>1</span>
            Consentement
          </span>
          <span>→</span>
          <span className={`flex items-center gap-1.5 ${step === "view" ? "text-brand-600 font-bold" : "text-slate-400"}`}>
            <span className={`h-5 w-5 rounded-full flex items-center justify-center text-[10px] ${step === "view" ? "bg-brand-600 text-white" : "bg-slate-200"}`}>2</span>
            Lecture
          </span>
          <span>→</span>
          <span className={`flex items-center gap-1.5 ${step === "sign" ? "text-brand-600 font-bold" : "text-slate-400"}`}>
            <span className={`h-5 w-5 rounded-full flex items-center justify-center text-[10px] ${step === "sign" ? "bg-brand-600 text-white" : "bg-slate-200"}`}>3</span>
            Signature
          </span>
          <span>→</span>
          <span className={`flex items-center gap-1.5 ${step === "complete" ? "text-emerald-600 font-bold" : "text-slate-400"}`}>
            <span className={`h-5 w-5 rounded-full flex items-center justify-center text-[10px] ${step === "complete" ? "bg-emerald-600 text-white" : "bg-slate-200"}`}>✓</span>
            Finalisé
          </span>
        </div>

        {/* Right Header Actions */}
        <div className="flex items-center gap-4">
          {/* Decline button (available during view or sign - AXS-029) */}
          {(step === "view" || step === "sign") && (
            <button
              type="button"
              onClick={() => {
                setDeclineError("");
                setIsDeclineModalOpen(true);
              }}
              className="inline-flex items-center gap-1.5 rounded-lg border border-red-200 bg-red-50/70 px-3 py-1.5 text-xs font-semibold text-red-700 hover:bg-red-100 hover:border-red-300 transition-colors"
            >
              <XCircle size={14} className="text-red-600" />
              <span>Refuser de signer</span>
            </button>
          )}

          {/* Signer Info */}
          {participant && (
            <div className="text-right hidden sm:block">
              <p className="text-xs font-semibold text-slate-800">{participant.name}</p>
              <p className="text-[11px] text-slate-400">{participant.email}</p>
            </div>
          )}
        </div>
      </header>

      {/* Main Content Area */}
      <div className="flex-1 flex flex-col justify-center">
        {/* Step 0: Legal Consent Screen (AXS-028) */}
        {step === "consent" && (
          <div className="mx-auto max-w-xl px-4 py-12 w-full animate-fade-in">
            <div className="rounded-2xl border border-slate-200/90 bg-white p-6 sm:p-8 shadow-card space-y-6">
              <div className="flex items-center gap-3.5 pb-4 border-b border-slate-100">
                <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-brand-50 text-brand-600">
                  <Scale size={24} />
                </div>
                <div>
                  <h1 className="text-lg sm:text-xl font-bold text-slate-900">
                    Consentement à la Signature Électronique
                  </h1>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Conformité légale eIDAS (UE n° 910/2014) et lois ESIGN / UETA
                  </p>
                </div>
              </div>

              <div className="space-y-3 text-xs text-slate-600 leading-relaxed bg-slate-50/70 p-4 rounded-xl border border-slate-100">
                <p>
                  Bonjour <strong className="text-slate-900">{participant?.name}</strong>, vous êtes invité(e) à examiner et signer électroniquement le document intitulé :
                </p>
                <div className="flex items-center gap-2 p-2.5 rounded-lg bg-white border border-slate-200/80 font-bold text-slate-800 text-xs">
                  <FileText size={16} className="text-brand-600 shrink-0" />
                  <span className="truncate">{contractTitle}</span>
                </div>
                <p className="pt-1 text-[11px] text-slate-500">
                  En acceptant, vous convenez que votre signature électronique aura la même valeur probante et juridique qu'une signature manuscrite. Vos actions feront l'objet d'un horodatage qualifié et d'un journal de preuves infalsifiable consigné dans la piste d'audit.
                </p>
              </div>

              {/* Disclosure Link */}
              <div className="flex items-center justify-between text-xs pt-1">
                <button
                  type="button"
                  onClick={() => setIsDisclosureModalOpen(true)}
                  className="inline-flex items-center gap-1.5 text-brand-600 hover:text-brand-800 font-semibold underline underline-offset-2"
                >
                  <ExternalLink size={13} />
                  Consulter la divulgation légale complète
                </button>
                <span className="text-[11px] text-slate-400">Lecture obligatoire</span>
              </div>

              {error && (
                <div className="rounded-xl border border-red-200 bg-red-50 p-3 text-xs text-red-700 flex items-center gap-2">
                  <AlertCircle size={15} className="shrink-0 text-red-500" />
                  <span>{error}</span>
                </div>
              )}

              {/* Mandatory Checkbox */}
              <div className="pt-2">
                <label className="flex items-start gap-3 rounded-xl border border-slate-200 bg-slate-50/50 p-4 cursor-pointer hover:bg-slate-50 transition-colors select-none">
                  <input
                    type="checkbox"
                    checked={hasConsentedCheckbox}
                    onChange={(e) => setHasConsentedCheckbox(e.target.checked)}
                    className="mt-0.5 h-4 w-4 rounded border-slate-300 text-brand-600 focus:ring-brand-500"
                  />
                  <span className="text-xs text-slate-800 font-medium leading-relaxed">
                    Je consens expressément à l'utilisation de la signature électronique et reconnais la validité juridique de mes engagements pris sur ce document.
                  </span>
                </label>
              </div>

              {/* Submit Consent Button */}
              <div className="pt-2 flex flex-col sm:flex-row items-center justify-between gap-3">
                <button
                  type="button"
                  onClick={() => {
                    setDeclineError("");
                    setIsDeclineModalOpen(true);
                  }}
                  className="w-full sm:w-auto text-xs font-semibold text-slate-500 hover:text-red-600 py-2 transition-colors"
                >
                  Je refuse de signer ce document
                </button>

                <button
                  type="button"
                  onClick={() => consentMutation.mutate()}
                  disabled={consentMutation.isPending || !hasConsentedCheckbox}
                  className="w-full sm:w-auto inline-flex items-center justify-center gap-2 rounded-xl bg-brand-600 px-6 py-2.5 text-xs font-bold text-white shadow-sm hover:bg-brand-700 disabled:opacity-40 disabled:cursor-not-allowed transition-all"
                >
                  {consentMutation.isPending ? "Enregistrement du consentement..." : "Continuer vers le document"}
                  <CheckCircle2 size={15} />
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Step 1: Document View & Review */}
        {step === "view" && (
          <div className="lg:flex flex-1">
            {/* PDF Viewer */}
            <div className="lg:flex-1 lg:max-w-[calc(100%-380px)] overflow-auto p-4 md:p-6">
              <DocumentViewer
                url={documentUrl}
                mode="view"
                signerName={participant?.name}
                onLoaded={(_, dims) => {
                  dimsRef.current = dims;
                }}
              />
            </div>

            {/* Sidebar Review Action Panel */}
            <aside className="lg:w-[380px] shrink-0 bg-white border-t lg:border-t-0 lg:border-l border-slate-200 p-6 lg:min-h-[calc(100vh-64px)] shadow-card">
              <div className="lg:sticky lg:top-24 space-y-6">
                <div>
                  <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-brand-50 text-brand-600 mb-3">
                    <FileText size={20} />
                  </div>
                  <h2 className="text-lg font-bold text-slate-900">{contractTitle}</h2>
                  <p className="text-xs text-slate-500 mt-1.5 leading-relaxed">
                    Bonjour <span className="font-semibold text-slate-700">{participant?.name}</span>. Veuillez relire attentivement l'intégralité du document avant d'apposer votre signature.
                  </p>
                </div>

                <div className="rounded-xl bg-slate-50 p-4 border border-slate-100 text-xs text-slate-600 space-y-2">
                  <div className="flex items-center gap-2 font-semibold text-slate-800">
                    <Lock size={14} className="text-brand-600" />
                    Validité Juridique Certifiée
                  </div>
                  <p className="text-[11px] leading-relaxed text-slate-500">
                    Conformément au Règlement eIDAS n° 910/2014, votre signature bénéficie d'un certificat d'horodatage qualifié et d'une valeur probante équivalente au manuscrit.
                  </p>
                </div>

                {error && (
                  <div className="rounded-lg bg-red-50 p-3 text-xs text-red-700 border border-red-200">
                    {error}
                  </div>
                )}

                <div className="pt-2 space-y-3">
                  <label className="flex items-start gap-2.5 text-xs text-slate-700 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={hasReviewed}
                      onChange={(e) => setHasReviewed(e.target.checked)}
                      className="mt-0.5 rounded border-slate-300 text-brand-600 focus:ring-brand-500"
                    />
                    <span>J'ai relu ce document et souhaite procéder à la signature.</span>
                  </label>

                  <button
                    onClick={() => authenticateMutation.mutate()}
                    disabled={authenticateMutation.isPending || !hasReviewed}
                    className="w-full inline-flex items-center justify-center gap-2 rounded-xl bg-brand-600 px-6 py-3 text-sm font-semibold text-white shadow-sm hover:bg-brand-700 disabled:opacity-50 disabled:pointer-events-none transition-colors"
                  >
                    {authenticateMutation.isPending ? "Authentification de la session..." : "Passer à la signature"}
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setDeclineError("");
                      setIsDeclineModalOpen(true);
                    }}
                    className="w-full text-center text-xs text-slate-400 hover:text-red-600 py-1 transition-colors"
                  >
                    Refuser de signer ce document
                  </button>
                </div>
              </div>
            </aside>
          </div>
        )}

        {/* Step 2: Signature Mode & Placement (AXS-031) */}
        {step === "sign" && (
          <div className="lg:flex flex-1">
            {/* PDF Viewer with interactive placement */}
            <div className="lg:flex-1 lg:max-w-[calc(100%-380px)] overflow-auto p-4 md:p-6">
              <div className="mb-3 flex items-center justify-between rounded-xl bg-blue-50 px-4 py-2.5 text-xs text-blue-800 border border-blue-200/60">
                <div className="flex items-center gap-2">
                  <MousePointerClick size={16} className="text-blue-600 shrink-0" />
                  <span>
                    La zone de signature a été positionnée automatiquement. Vous pouvez cliquer sur la page pour l'ajuster.
                  </span>
                </div>
                {placement && (
                  <span className="font-semibold text-blue-900 bg-white px-2 py-0.5 rounded shadow-2xs">
                    Page {placement.page}
                  </span>
                )}
              </div>

              <DocumentViewer
                url={documentUrl}
                mode="place"
                placement={placement}
                signerName={participant?.name}
                onPlace={setPlacement}
                onLoaded={(_, dims) => {
                  dimsRef.current = dims;
                }}
              />
            </div>

            {/* Signature Creation Panel */}
            <aside className="lg:w-[380px] shrink-0 bg-white border-t lg:border-t-0 lg:border-l border-slate-200 p-6 lg:min-h-[calc(100vh-64px)] shadow-card">
              <div className="lg:sticky lg:top-24 space-y-5">
                <div>
                  <h2 className="text-base font-bold text-slate-900">Votre Signature Électronique</h2>
                  <p className="text-xs text-slate-500 mt-0.5">Choisissez comment vous souhaitez apposer votre signature</p>
                </div>

                {/* Type vs Draw Tab Selector */}
                <div className="flex rounded-xl bg-slate-100 p-1 text-xs font-semibold">
                  <button
                    type="button"
                    onClick={() => setSignatureType("TYPED")}
                    className={`flex-1 py-2 rounded-lg transition-all ${
                      signatureType === "TYPED"
                        ? "bg-white text-slate-900 shadow-sm"
                        : "text-slate-500 hover:text-slate-900"
                    }`}
                  >
                    Signature Saisie
                  </button>
                  <button
                    type="button"
                    onClick={() => setSignatureType("DRAWN")}
                    className={`flex-1 py-2 rounded-lg transition-all flex items-center justify-center gap-1.5 ${
                      signatureType === "DRAWN"
                        ? "bg-white text-slate-900 shadow-sm"
                        : "text-slate-500 hover:text-slate-900"
                    }`}
                  >
                    <Pen size={13} />
                    Dessiner
                  </button>
                </div>

                {/* Typed Option */}
                {signatureType === "TYPED" && (
                  <div className="space-y-3">
                    <div className="rounded-xl border border-slate-200 bg-slate-50/50 p-4">
                      <label className="block text-[11px] font-semibold text-slate-500 uppercase tracking-wider mb-2">
                        Nom complet du signataire
                      </label>
                      <input
                        type="text"
                        value={typedName}
                        onChange={(e) => setTypedName(e.target.value)}
                        placeholder="Votre nom complet"
                        className="w-full text-center text-3xl text-blue-900 py-3 outline-none border-b-2 border-slate-300 focus:border-brand-600 bg-transparent font-serif italic"
                      />
                    </div>
                    <div className="flex items-center justify-between text-[11px] text-slate-400">
                      <span>Rendu officiel à l'encre bleue eIDAS</span>
                      <span>Date : {new Intl.DateTimeFormat("fr-FR").format(new Date())}</span>
                    </div>
                  </div>
                )}

                {/* Drawn Option */}
                {signatureType === "DRAWN" && (
                  <div>
                    <SignaturePad onChange={setDrawnData} />
                  </div>
                )}

                {error && (
                  <div className="rounded-lg bg-red-50 p-3 text-xs text-red-700 border border-red-200">
                    {error}
                  </div>
                )}

                {/* Action buttons */}
                <div className="pt-2 flex items-center gap-3">
                  <button
                    type="button"
                    onClick={() => setStep("view")}
                    disabled={signMutation.isPending}
                    className="flex items-center gap-1.5 rounded-xl border border-slate-200 px-4 py-3 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                  >
                    <ArrowLeft size={14} /> Retour
                  </button>
                  <button
                    type="button"
                    onClick={() => signMutation.mutate()}
                    disabled={signMutation.isPending || !canSign || !placement}
                    className="flex-1 inline-flex items-center justify-center gap-2 rounded-xl bg-brand-600 px-5 py-3 text-sm font-semibold text-white shadow-sm hover:bg-brand-700 disabled:opacity-50 disabled:pointer-events-none transition-colors"
                  >
                    {signMutation.isPending ? "Scellement en cours..." : "Adopter & Signer"}
                    <CheckCircle2 size={16} />
                  </button>
                </div>
              </div>
            </aside>
          </div>
        )}

        {/* Step 3: Success Screen (AXS-030) */}
        {step === "complete" && (
          <div className="mx-auto max-w-lg px-4 py-16 text-center animate-fade-in">
            <div className="mx-auto flex h-20 w-20 items-center justify-center rounded-3xl bg-emerald-100 text-emerald-600 mb-6 shadow-md shadow-emerald-500/10">
              <CheckCircle2 size={44} />
            </div>
            <h2 className="text-2xl font-bold tracking-tight text-slate-900">
              Document signé avec succès !
            </h2>
            <p className="text-sm text-slate-600 mt-2 leading-relaxed">
              Merci, <strong className="text-slate-800">{participant?.name}</strong>. Votre signature électronique a été apposée et scellée avec une empreinte cryptographique conforme eIDAS.
            </p>

            <div className="mt-8 rounded-2xl border border-slate-200 bg-white p-6 shadow-card text-left space-y-3.5">
              <div className="flex items-center justify-between text-xs pb-3 border-b border-slate-100">
                <span className="text-slate-500">Document</span>
                <span className="font-semibold text-slate-900">{contractTitle}</span>
              </div>
              <div className="flex items-center justify-between text-xs pb-3 border-b border-slate-100">
                <span className="text-slate-500">Identité du signataire</span>
                <span className="font-medium text-slate-800">{participant?.email}</span>
              </div>
              <div className="flex items-center justify-between text-xs pb-3 border-b border-slate-100">
                <span className="text-slate-500">Copie certifiée par email</span>
                <span className="font-medium text-slate-800 text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded">
                  Email transmis à {participant?.email}
                </span>
              </div>
              <div className="flex items-center justify-between text-xs">
                <span className="text-slate-500">Conformité légale</span>
                <span className="font-bold text-emerald-600 flex items-center gap-1">
                  <ShieldCheck size={14} /> eIDAS & Horodatage Qualifié
                </span>
              </div>
            </div>

            {/* Direct Download Button without account requirement (AXS-030) */}
            <div className="mt-8 flex flex-col sm:flex-row items-center justify-center gap-3">
              <button
                type="button"
                onClick={handleDownloadCopy}
                disabled={isDownloadingCopy}
                className="w-full sm:w-auto inline-flex items-center justify-center gap-2 rounded-xl bg-brand-600 px-6 py-3 text-xs font-bold text-white shadow-sm hover:bg-brand-700 disabled:opacity-50 transition-colors"
              >
                <Download size={15} />
                {isDownloadingCopy ? "Téléchargement en cours..." : "Télécharger ma copie signée (PDF)"}
              </button>

              <button
                type="button"
                onClick={() => window.print()}
                className="w-full sm:w-auto inline-flex items-center justify-center gap-2 rounded-xl border border-slate-200 bg-white px-5 py-3 text-xs font-semibold text-slate-700 shadow-sm hover:bg-slate-50"
              >
                Imprimer l'accusé de réception
              </button>
            </div>

            <p className="text-xs text-slate-400 mt-6">
              Vous pouvez désormais fermer cet onglet en toute sécurité.
            </p>
          </div>
        )}

        {/* Step 4: Declined Screen (AXS-029) */}
        {step === "declined" && (
          <div className="mx-auto max-w-lg px-4 py-16 text-center animate-fade-in">
            <div className="mx-auto flex h-20 w-20 items-center justify-center rounded-3xl bg-amber-100 text-amber-600 mb-6 shadow-md">
              <AlertTriangle size={44} />
            </div>
            <h2 className="text-2xl font-bold tracking-tight text-slate-900">
              Vous avez refusé de signer ce document
            </h2>
            <p className="text-sm text-slate-600 mt-2 leading-relaxed">
              Votre refus a été formellement enregistré dans la piste d'audit du contrat. L'initiateur du document a été prévenu par notification.
            </p>

            <div className="mt-8 rounded-2xl border border-amber-200 bg-amber-50/60 p-6 shadow-card text-left space-y-3">
              <div className="flex items-center justify-between text-xs pb-3 border-b border-amber-200/60">
                <span className="text-slate-600">Document concerné</span>
                <span className="font-semibold text-slate-900">{contractTitle}</span>
              </div>
              <div className="flex items-center justify-between text-xs pb-3 border-b border-amber-200/60">
                <span className="text-slate-600">Statut du contrat</span>
                <span className="font-bold text-amber-800 bg-amber-100 px-2 py-0.5 rounded">
                  DECLINED (Refusé)
                </span>
              </div>
              {declineConfirmationMessage && (
                <div className="text-xs pt-1">
                  <span className="text-slate-500 block mb-1">Motif transmis :</span>
                  <p className="p-2.5 rounded-lg bg-white border border-amber-200 text-slate-800 text-[11px] italic">
                    "{declineConfirmationMessage}"
                  </p>
                </div>
              )}
            </div>

            <p className="text-xs text-slate-400 mt-6">
              Si ce refus est une erreur, veuillez contacter directement l'émetteur du document afin qu'il réinitialise l'accord.
            </p>
          </div>
        )}
      </div>

      {/* Decline to Sign Modal (AXS-029) */}
      {isDeclineModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 backdrop-blur-sm p-4 overflow-y-auto"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-md rounded-2xl bg-white p-6 shadow-modal border border-slate-100 animate-slide-in my-8">
            <div className="flex items-center justify-between pb-3.5 border-b border-slate-100">
              <div className="flex items-center gap-2.5">
                <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-red-50 text-red-600">
                  <XCircle size={20} />
                </div>
                <h3 className="text-base font-bold text-slate-900">
                  Refuser de signer
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setIsDeclineModalOpen(false)}
                className="text-slate-400 hover:text-slate-700 p-1 rounded-lg"
              >
                ✕
              </button>
            </div>

            <p className="text-xs text-slate-500 mt-3 leading-relaxed">
              En confirmant votre refus, le processus de signature sera immédiatement clôturé et le contrat passera au statut <strong>REFUSÉ</strong>.
            </p>

            {declineError && (
              <div className="mt-3 p-3 rounded-xl bg-red-50 border border-red-200 text-xs text-red-700">
                {declineError}
              </div>
            )}

            <div className="mt-4 space-y-3 text-xs">
              <div>
                <label className="block font-semibold text-slate-700 mb-1">
                  Catégorie du motif (obligatoire) :
                </label>
                <select
                  value={declineReasonCategory}
                  onChange={(e) => setDeclineReasonCategory(e.target.value)}
                  className="w-full rounded-xl border border-slate-200 px-3 py-2 text-xs text-slate-800 bg-white focus:outline-none focus:ring-2 focus:ring-brand-500"
                >
                  <option value="Désaccord avec les termes du document">Désaccord avec les termes du document</option>
                  <option value="Erreur sur mes données personnelles">Erreur sur mes données personnelles</option>
                  <option value="Document incomplet ou erroné">Document incomplet ou erroné</option>
                  <option value="Demande non sollicitée">Demande non sollicitée</option>
                  <option value="Autre motif">Autre motif</option>
                </select>
              </div>

              <div>
                <label className="block font-semibold text-slate-700 mb-1">
                  Précisions détaillées (obligatoire) :
                </label>
                <textarea
                  value={declineReasonDetail}
                  onChange={(e) => setDeclineReasonDetail(e.target.value)}
                  placeholder="Expliquez brièvement les raisons de votre refus à l'attention de l'initiateur du document..."
                  rows={3}
                  className="w-full rounded-xl border border-slate-200 p-3 text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-brand-500"
                />
                <span className="text-[10px] text-slate-400">
                  {declineReasonDetail.trim().length} / 500 caractères (min. 5)
                </span>
              </div>
            </div>

            <div className="mt-6 flex items-center justify-end gap-2.5">
              <button
                type="button"
                onClick={() => setIsDeclineModalOpen(false)}
                disabled={declineMutation.isPending}
                className="rounded-xl border border-slate-200 px-4 py-2 text-xs font-semibold text-slate-600 hover:bg-slate-50"
              >
                Annuler
              </button>
              <button
                type="button"
                disabled={declineMutation.isPending || declineReasonDetail.trim().length < 5}
                onClick={() => declineMutation.mutate()}
                className="rounded-xl bg-red-600 px-4 py-2 text-xs font-bold text-white shadow-sm hover:bg-red-700 disabled:opacity-40"
              >
                {declineMutation.isPending ? "Enregistrement..." : "Confirmer le refus définitif"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Full Legal Disclosure Modal (AXS-028) */}
      {isDisclosureModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 backdrop-blur-sm p-4 overflow-y-auto"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-lg rounded-2xl bg-white p-6 shadow-modal border border-slate-100 animate-slide-in my-8 max-h-[85vh] flex flex-col">
            <div className="flex items-center justify-between pb-3.5 border-b border-slate-100">
              <div className="flex items-center gap-2">
                <ShieldCheck size={20} className="text-brand-600" />
                <h3 className="text-sm font-bold text-slate-900">
                  Divulgation Légale & Conformité de la Signature
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setIsDisclosureModalOpen(false)}
                className="text-slate-400 hover:text-slate-700 p-1"
              >
                ✕
              </button>
            </div>

            <div className="overflow-y-auto py-4 space-y-3.5 text-xs text-slate-600 leading-relaxed pr-1">
              <div>
                <h4 className="font-bold text-slate-900 mb-1">1. Règlement européen eIDAS (n° 910/2014)</h4>
                <p>
                  Les signatures électroniques fournies par le service AXA Sign respectent les exigences applicables aux signatures électroniques avancées et qualifiées. L'article 25 du règlement eIDAS stipule qu'une signature électronique ne peut être refusée comme preuve en justice au seul motif qu'elle se présente sous forme électronique.
                </p>
              </div>

              <div>
                <h4 className="font-bold text-slate-900 mb-1">2. Lois ESIGN Act et UETA</h4>
                <p>
                  Pour toute transaction soumise au droit des États-Unis, la validité contractuelle est garantie par l'Electronic Signatures in Global and National Commerce Act (ESIGN) et l'Uniform Electronic Transactions Act (UETA).
                </p>
              </div>

              <div>
                <h4 className="font-bold text-slate-900 mb-1">3. Dossier de preuves et intégrité cryptographique</h4>
                <p>
                  Chaque signature enregistre l'adresse IP de connexion, l'empreinte SHA-256 du document avant et après signature, ainsi qu'un horodatage qualifié infalsifiable. Ce dossier est conservé pendant la durée légale de conservation des contrats.
                </p>
              </div>
            </div>

            <div className="pt-3 border-t border-slate-100 text-right">
              <button
                type="button"
                onClick={() => setIsDisclosureModalOpen(false)}
                className="rounded-xl bg-brand-600 px-4 py-2 text-xs font-bold text-white hover:bg-brand-700"
              >
                J'ai compris et j'accepte
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Footer */}
      <footer className="mt-auto border-t border-slate-200 bg-white py-4 text-center text-xs text-slate-400 flex items-center justify-center gap-4">
        <span>© 2026 AXA Sign • Plateforme d'entreprise Tunaxa</span>
        <span>•</span>
        <span className="flex items-center gap-1">
          <HelpCircle size={13} /> Sécurité & Vérification eIDAS
        </span>
      </footer>
    </div>
  );
}
