import { useParams } from "react-router-dom";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import {
  FileText,
  CheckCircle,
  Pen,
  ArrowLeft,
  MousePointerClick,
  Scale,
  ShieldCheck,
  ExternalLink,
  AlertCircle,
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
  contract?: { id: string; title: string | null; status?: string };
}

interface SessionResponse {
  id?: string;
  status?: string;
  consentAcceptedAt?: string | null;
  consent?: {
    given: boolean;
    consentAcceptedAt?: string | null;
  };
  session?: {
    id: string;
    status: string;
    consentAcceptedAt?: string | null;
  };
  participant: ParticipantInfo;
}

function hasAcceptedConsent(data: SessionResponse): boolean {
  if (data.consent?.given) return true;
  if (data.consentAcceptedAt) return true;
  if (data.session?.consentAcceptedAt) return true;
  return false;
}

async function fetchSession(token: string): Promise<SessionResponse> {
  const res = await fetch(`${API_BASE}/signing/session/${token}`);
  if (!res.ok) throw new Error("Invalid or expired session");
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
  if (!res.ok) throw new Error("Authentication failed");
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
    throw new Error(err.error || "Signing failed");
  }
  return res.json();
}

type Step = "loading" | "consent" | "view" | "sign" | "complete" | "error";

export function SigningPage() {
  const { token } = useParams<{ token: string }>();
  const queryClient = useQueryClient();
  const [step, setStep] = useState<Step>("loading");
  const [signatureType, setSignatureType] = useState<"DRAWN" | "TYPED">("TYPED");
  const [typedName, setTypedName] = useState("");
  const [drawnData, setDrawnData] = useState<string | null>(null);
  const [placement, setPlacement] = useState<Placement | null>(null);
  const [error, setError] = useState("");
  const [hasConsentedCheckbox, setHasConsentedCheckbox] = useState(false);
  const [isDisclosureModalOpen, setIsDisclosureModalOpen] = useState(false);
  const dimsRef = useRef<{ width: number; height: number } | null>(null);
  const placementSetRef = useRef(false);

  const { data: session, isLoading, isError } = useQuery<SessionResponse>({
    queryKey: ["signing-session", token],
    queryFn: () => fetchSession(token!),
    enabled: !!token,
    retry: false,
  });

  useEffect(() => {
    if (session) {
      if (!hasAcceptedConsent(session)) {
        setStep("consent");
      } else {
        setStep((prev) => (prev === "loading" || prev === "consent" ? "view" : prev));
      }
    }
  }, [session]);

  const consentMutation = useMutation({
    mutationFn: () => recordConsent(token!),
    onSuccess: (res) => {
      setError("");
      queryClient.setQueryData<SessionResponse | undefined>(
        ["signing-session", token],
        (prev) =>
          prev
            ? {
                ...prev,
                consentAcceptedAt: res?.consentAcceptedAt || new Date().toISOString(),
                consent: {
                  given: true,
                  consentAcceptedAt: res?.consentAcceptedAt || new Date().toISOString(),
                },
              }
            : prev
      );
      setStep("view");
    },
    onError: (err: unknown) => {
      setError(
        err instanceof Error
          ? err.message
          : "Impossible d'enregistrer votre consentement. Veuillez réessayer."
      );
    },
  });

  const authenticateMutation = useMutation({
    mutationFn: () => authenticateSession(token!),
    onSuccess: () => {
      setStep("sign");
      setError("");
      // Default placement one page 1 (bottom-centre) so signing works immediately.
      if (!placementSetRef.current && dimsRef.current) {
        setPlacement({
          page: 1,
          x: dimsRef.current.width / 2 - 80,
          y: dimsRef.current.height * 0.9,
        });
        placementSetRef.current = true;
      }
    },
    onError: () => setError("Authentication failed"),
  });

  const signMutation = useMutation({
    mutationFn: () => {
      const imageData =
        signatureType === "TYPED" ? renderTypedSignature(typedName.trim()) ?? typedName.trim() : drawnData;
      return signDocument(token!, {
        type: signatureType,
        imageData: imageData ?? undefined,
        page: placement?.page,
        fieldX: placement?.x,
        fieldY: placement?.y,
      });
    },
    onSuccess: () => setStep("complete"),
    onError: () => setError("Failed to sign document. Please try again."),
  });

  const canSign =
    (signatureType === "TYPED" && typedName.trim().length > 0) ||
    (signatureType === "DRAWN" && !!drawnData);

  const participant = session?.participant;
  const contractTitle = participant?.contract?.title || "Document to sign";
  const documentUrl = token
    ? `${API_BASE}/signing/session/${token}/document`
    : "";

  if (isLoading) {
    return (
      <div className="flex items-center justify-center h-screen">
        <div className="text-center">
          <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-brand-500 mx-auto mb-4"></div>
          <p className="text-gray-500">Loading document...</p>
        </div>
      </div>
    );
  }

  if (isError || (!session && !isLoading)) {
    return (
      <div className="flex items-center justify-center h-screen">
        <div className="text-center">
          <p className="text-red-600 text-lg font-medium">Invalid or expired signing link</p>
          <p className="text-gray-500 mt-2">Please contact the sender for a new link.</p>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen flex flex-col">
      {/* Header */}
      <header className="bg-brand-500 text-white px-6 py-4 flex items-center justify-between sticky top-0 z-10 shadow">
        <div>
          <h1 className="text-lg font-bold tracking-wide">AXA SIGN</h1>
          <p className="text-xs text-gray-300">by Tunaxa</p>
        </div>
        {participant && (
          <div className="text-right">
            <p className="text-sm font-medium">{participant.name}</p>
            <p className="text-xs text-gray-300">{participant.email}</p>
          </div>
        )}
      </header>

      {/* Content */}
      <div className="flex-1 bg-slate-50">
        {step === "consent" && (
          <div className="max-w-2xl mx-auto px-4 py-10 md:py-16">
            <div className="rounded-2xl border border-slate-200 bg-white p-6 md:p-8 shadow-sm">
              <div className="flex items-start gap-4 pb-6 border-b border-slate-100">
                <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-blue-50 text-blue-700 border border-blue-100">
                  <Scale size={24} />
                </div>
                <div>
                  <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-700 ring-1 ring-inset ring-emerald-600/20 mb-2">
                    <ShieldCheck size={12} /> Conformité eIDAS / ESIGN / UETA
                  </span>
                  <h2 className="text-xl font-bold text-slate-900">
                    Consentement à la signature électronique
                  </h2>
                  <p className="text-sm text-slate-500 mt-1">
                    Document : <span className="font-semibold text-slate-700">{contractTitle}</span>
                  </p>
                </div>
              </div>

              <div className="py-6 space-y-4 text-sm text-slate-600 leading-relaxed">
                <p>
                  Bonjour <span className="font-semibold text-slate-800">{participant?.name}</span>, avant de pouvoir consulter et signer ce document, vous devez accepter l&apos;utilisation des enregistrements et signatures électroniques.
                </p>
                <div className="rounded-xl bg-slate-50 border border-slate-200/80 p-4 text-xs text-slate-600 space-y-2">
                  <p className="font-semibold text-slate-800">Ce que cela implique :</p>
                  <ul className="list-disc pl-5 space-y-1">
                    <li>Votre signature électronique a la même valeur juridique qu&apos;une signature manuscrite.</li>
                    <li>Votre adresse IP, navigateur et horodatage UTC seront enregistrés dans le dossier de preuves.</li>
                    <li>Vous recevrez une copie PDF scellée et vérifiable à l&apos;issue du processus.</li>
                  </ul>
                </div>

                <div>
                  <button
                    type="button"
                    onClick={() => setIsDisclosureModalOpen(true)}
                    className="inline-flex items-center gap-1.5 text-xs font-semibold text-blue-700 hover:text-blue-900 hover:underline"
                  >
                    <ExternalLink size={13} />
                    Lire la divulgation complète (eIDAS, ESIGN &amp; UETA)
                  </button>
                </div>
              </div>

              {error && (
                <div className="mb-4 flex items-center gap-2 rounded-xl border border-red-200 bg-red-50 p-3 text-xs text-red-700">
                  <AlertCircle size={15} className="shrink-0" />
                  <span>{error}</span>
                </div>
              )}

              <div className="pt-4 border-t border-slate-100 space-y-4">
                <label className="flex items-start gap-3 text-xs text-slate-700 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={hasConsentedCheckbox}
                    onChange={(e) => setHasConsentedCheckbox(e.target.checked)}
                    className="mt-0.5 h-4 w-4 rounded border-slate-300 text-brand-500 focus:ring-brand-500"
                  />
                  <span>
                    J&apos;ai lu et j&apos;accepte les conditions d&apos;utilisation des signatures et enregistrements électroniques pour ce document.
                  </span>
                </label>

                <button
                  type="button"
                  onClick={() => consentMutation.mutate()}
                  disabled={!hasConsentedCheckbox || consentMutation.isPending}
                  className="w-full inline-flex items-center justify-center gap-2 rounded-xl bg-brand-500 px-6 py-3 text-sm font-semibold text-white shadow-sm hover:bg-brand-600 disabled:opacity-50 disabled:pointer-events-none transition-colors"
                >
                  {consentMutation.isPending ? "Enregistrement du consentement..." : "Continuer"}
                </button>
              </div>
            </div>
          </div>
        )}

        {step === "view" && (
          <div className="lg:flex">
            <div className="lg:flex-1 lg:max-w-[calc(100%-360px)] overflow-auto">
              <DocumentViewer
                url={documentUrl}
                mode="view"
                onLoaded={(_, dims) => {
                  dimsRef.current = dims;
                }}
              />
            </div>
            <aside className="lg:w-[360px] shrink-0 bg-white lg:border-l border-gray-200 p-6 lg:min-h-[calc(100vh-65px)]">
              <div className="lg:sticky lg:top-20 space-y-6">
                <div>
                  <FileText className="h-10 w-10 text-gray-300" />
                  <h2 className="text-xl font-semibold mt-3">{contractTitle}</h2>
                  <p className="text-gray-500 mt-2 text-sm leading-relaxed">
                    {participant?.name}, you've been asked to review and sign this
                    document. Review every page before proceeding.
                  </p>
                </div>

                {error && (
                  <div className="p-3 rounded-lg bg-red-50 text-red-700 text-sm">{error}</div>
                )}

                <button
                  onClick={() => authenticateMutation.mutate()}
                  disabled={authenticateMutation.isPending}
                  className="w-full inline-flex items-center justify-center gap-2 rounded-lg bg-brand-500 px-6 py-3 text-white font-medium hover:bg-brand-600 disabled:opacity-50 transition-colors"
                >
                  {authenticateMutation.isPending ? "Authenticating..." : "Review & Sign"}
                </button>
                <p className="text-xs text-gray-400 text-center">
                  By continuing you agree your signature applies to the document shown.
                </p>
              </div>
            </aside>
          </div>
        )}

        {step === "sign" && (
          <div className="lg:flex">
            <div className="lg:flex-1 lg:max-w-[calc(100%-360px)] overflow-auto">
              <div className="flex items-center gap-2 px-6 pt-4 text-sm text-gray-500">
                <MousePointerClick size={16} className="text-brand-500" />
                {placement
                  ? "Click anywhere on the document to reposition your signature."
                  : "Click on the document to place your signature."}
              </div>
              <DocumentViewer
                url={documentUrl}
                mode="place"
                placement={placement}
                onPlace={setPlacement}
                onLoaded={(_, dims) => {
                  const firstLoad = dimsRef.current === null;
                  dimsRef.current = dims;
                  if (firstLoad && !placementSetRef.current) {
                    setPlacement({
                      page: 1,
                      x: dims.width / 2 - 80,
                      y: dims.height * 0.9,
                    });
                    placementSetRef.current = true;
                  }
                }}
              />
            </div>
            <aside className="lg:w-[360px] shrink-0 bg-white lg:border-l border-gray-200 p-6 lg:min-h-[calc(100vh-65px)]">
              <div className="lg:sticky lg:top-20 space-y-5">
                <h2 className="text-xl font-semibold">{contractTitle}</h2>

                {/* Signature type selector */}
                <div className="flex gap-3">
                  <button
                    onClick={() => setSignatureType("TYPED")}
                    className={`flex-1 px-4 py-2 rounded-lg border text-sm font-medium transition-colors ${
                      signatureType === "TYPED"
                        ? "border-brand-500 bg-brand-500 text-white"
                        : "border-gray-300 hover:bg-gray-50"
                    }`}
                  >
                    Type
                  </button>
                  <button
                    onClick={() => setSignatureType("DRAWN")}
                    className={`flex-1 px-4 py-2 rounded-lg border text-sm font-medium transition-colors ${
                      signatureType === "DRAWN"
                        ? "border-brand-500 bg-brand-500 text-white"
                        : "border-gray-300 hover:bg-gray-50"
                    }`}
                  >
                    <span className="inline-flex items-center gap-1.5 justify-center">
                      <Pen size={14} />
                      Draw
                    </span>
                  </button>
                </div>

                {signatureType === "TYPED" && (
                  <div>
                    <input
                      type="text"
                      value={typedName}
                      onChange={(e) => setTypedName(e.target.value)}
                      placeholder="Type your full legal name"
                      className="w-full text-center text-2xl font-serif border-b-2 border-gray-300 py-3 focus:outline-none focus:border-brand-500 bg-transparent"
                      style={{ fontStyle: "italic" }}
                    />
                    <p className="text-xs text-gray-400 mt-1 text-center">
                      This is how your signature will appear on the document.
                    </p>
                  </div>
                )}

                {signatureType === "DRAWN" && (
                  <SignaturePad onChange={setDrawnData} />
                )}

                {error && (
                  <div className="p-3 rounded-lg bg-red-50 text-red-700 text-sm">{error}</div>
                )}

                <div className="flex gap-3">
                  <button
                    onClick={() => setStep("view")}
                    disabled={signMutation.isPending}
                    className="flex items-center gap-2 px-4 py-2.5 rounded-lg border text-sm font-medium text-gray-700 hover:bg-gray-50"
                  >
                    <ArrowLeft size={16} />
                    Back
                  </button>
                  <button
                    onClick={() => signMutation.mutate()}
                    disabled={signMutation.isPending || !canSign || !placement}
                    className="flex-1 flex items-center justify-center gap-2 rounded-lg bg-brand-500 text-white font-medium text-sm py-2.5 hover:bg-brand-600 disabled:opacity-50 transition-colors"
                  >
                    {signMutation.isPending ? "Signing..." : "Sign Document"}
                    <CheckCircle size={16} />
                  </button>
                </div>
              </div>
            </aside>
          </div>
        )}

        {step === "complete" && (
          <div className="max-w-lg mx-auto text-center py-24">
            <CheckCircle className="mx-auto h-16 w-16 text-green-500 mb-6" />
            <h2 className="text-2xl font-semibold mb-2">Document signed!</h2>
            <p className="text-gray-500">
              Thank you, {participant?.name}. Your signature has been recorded securely.
            </p>
            <p className="text-sm text-gray-400 mt-4">You can close this window.</p>
          </div>
        )}
      </div>

      {/* Full Legal Disclosure Modal (AXS-028) */}
      {isDisclosureModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 backdrop-blur-sm p-4 overflow-y-auto"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-lg rounded-2xl bg-white p-6 shadow-2xl border border-slate-100 my-8 max-h-[85vh] flex flex-col">
            <div className="flex items-center justify-between pb-3.5 border-b border-slate-100">
              <div className="flex items-center gap-2">
                <ShieldCheck size={20} className="text-brand-500" />
                <h3 className="text-sm font-bold text-slate-900">
                  Divulgation Légale &amp; Conformité de la Signature
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setIsDisclosureModalOpen(false)}
                className="text-slate-400 hover:text-slate-700 p-1"
                aria-label="Fermer"
              >
                ✕
              </button>
            </div>

            <div className="overflow-y-auto py-4 space-y-3.5 text-xs text-slate-600 leading-relaxed pr-1">
              <div>
                <h4 className="font-bold text-slate-900 mb-1">1. Règlement européen eIDAS (n° 910/2014)</h4>
                <p>
                  Les signatures électroniques fournies par le service AXA Sign respectent les exigences applicables aux signatures électroniques avancées et qualifiées. L&apos;article 25 du règlement eIDAS stipule qu&apos;une signature électronique ne peut être refusée comme preuve en justice au seul motif qu&apos;elle se présente sous forme électronique.
                </p>
              </div>

              <div>
                <h4 className="font-bold text-slate-900 mb-1">2. Lois ESIGN Act et UETA</h4>
                <p>
                  Pour toute transaction soumise au droit des États-Unis, la validité contractuelle est garantie par l&apos;Electronic Signatures in Global and National Commerce Act (ESIGN) et l&apos;Uniform Electronic Transactions Act (UETA).
                </p>
              </div>

              <div>
                <h4 className="font-bold text-slate-900 mb-1">3. Dossier de preuves et intégrité cryptographique</h4>
                <p>
                  Chaque signature enregistre l&apos;adresse IP de connexion, l&apos;empreinte SHA-256 du document avant et après signature, ainsi qu&apos;un horodatage qualifié infalsifiable. Ce dossier est conservé pendant la durée légale de conservation des contrats.
                </p>
              </div>
            </div>

            <div className="pt-3 border-t border-slate-100 text-right">
              <button
                type="button"
                onClick={() => setIsDisclosureModalOpen(false)}
                className="rounded-xl bg-brand-500 px-4 py-2 text-xs font-bold text-white hover:bg-brand-600"
              >
                Fermer
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Footer */}
      <footer className="text-center py-4 text-xs text-gray-400 border-t bg-white">
        Secure document signing powered by AXA Sign (Tunaxa)
      </footer>
    </div>
  );
}