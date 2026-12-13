'use client';

import { useState, type ReactNode } from 'react';
import Link from 'next/link';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '@/components/ui/dialog';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { Plus, Loader2, CheckCircle2, Terminal, RefreshCw } from 'lucide-react';
import { CopyButton } from '@/components/CopyButton';
import DownloadButton from '@/components/DownloadButton';
import { PairingReview } from '@/components/PairingReview';
import { toast } from '@/lib/toast';
import { useInstallerVersion } from '@/hooks/useInstallerVersion';
import { useDeviceCodeAuthorize } from '@/hooks/useDeviceCodeAuthorize';
import { useDemoContext } from '@/contexts/DemoContext';
import { pairingPreseedFor, serverFlagFor } from '@/lib/environment';

type AddMachineTab = 'enter' | 'generate';

/** Text to paste on the target machine; the text shown is the text copied. */
function CopyField({ label, value, children }: { label: string; value: string; children?: ReactNode }) {
  return (
    <div className="space-y-2">
      <Label className="text-muted-foreground text-xs">{label}</Label>
      <div className="flex items-center gap-2">
        <div className="flex-1 bg-muted/50 border border-border rounded-md px-3 py-2 font-mono text-xs text-muted-foreground break-all">
          {value}
        </div>
        <CopyButton
          value={value}
          tooltipLabel={`copy ${label}`}
          successMessage={`${label} copied`}
          className="border-border text-foreground shrink-0"
        />
      </div>
      {children}
    </div>
  );
}

interface AddMachineButtonProps {
  currentSiteId: string;
  currentSiteName?: string;
  /**
   * Hand the parent the modal's open/tab state. The zero-machine
   * "getting started" card uses it so its header "+" and its step-3 link open
   * the same modal on different tabs. Omit for a self-contained button.
   */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  tab?: AddMachineTab;
  onTabChange?: (tab: AddMachineTab) => void;
}

export function AddMachineButton({
  currentSiteId,
  currentSiteName,
  open: controlledOpen,
  onOpenChange,
  tab: controlledTab,
  onTabChange,
}: AddMachineButtonProps) {
  const [internalOpen, setInternalOpen] = useState(false);
  const [internalTab, setInternalTab] = useState<AddMachineTab>('enter');
  const { version } = useInstallerVersion();
  const demo = useDemoContext();

  // Uncontrolled by default; controlled when the parent passes the props above.
  const open = controlledOpen ?? internalOpen;
  const tab = controlledTab ?? internalTab;
  const setOpen = (next: boolean) => (onOpenChange ?? setInternalOpen)(next);
  const setTab = (next: AddMachineTab) => (onTabChange ?? setInternalTab)(next);

  // Shared with the getting-started card's inline field via the hook, so the
  // authorize call has one implementation.
  const {
    phrase: enterPhrase,
    setPhrase: setEnterPhrase,
    review,
    lookUp,
    authorize,
    cancel,
    isAuthorizing,
    success: enterSuccess,
    reset: resetEnter,
  } = useDeviceCodeAuthorize(currentSiteId);

  /**
   * The host whose environment both commands name (`/SERVER=dev`,
   * `"server": "dev"`). Without it a phrase minted on dev.owlette.app produces
   * commands that install against production (the installer and a fresh
   * preseed default to prod), the phrase is never found, and the mistake
   * travels to every machine the command is pasted into.
   */
  const host = typeof window === 'undefined' ? '' : window.location.host;

  // Generate Code tab state
  const [generatedPhrase, setGeneratedPhrase] = useState('');
  const [isGenerating, setIsGenerating] = useState(false);
  const [generateSuccess, setGenerateSuccess] = useState(false);
  // a generated code pairs a machine already on the site only when it names it,
  // or when the admin allows any.
  const [replaceMachineId, setReplaceMachineId] = useState('');
  const [replaceAnyMachine, setReplaceAnyMachine] = useState(false);

  const resetState = () => {
    resetEnter();
    setGeneratedPhrase('');
    setIsGenerating(false);
    setGenerateSuccess(false);
    setReplaceMachineId('');
    setReplaceAnyMachine(false);
    setTab('enter');
  };

  const handleOpenChange = (newOpen: boolean) => {
    setOpen(newOpen);
    if (!newOpen) resetState();
  };

  // Generate Code: create a pre-authorized phrase for /ADD= bulk deploy
  const handleGenerate = async () => {
    // /demo shows what a code looks like and creates none
    if (demo) {
      setGeneratedPhrase(demo.pairPhrase);
      setGenerateSuccess(true);
      return;
    }
    if (!currentSiteId) return;

    setIsGenerating(true);
    try {
      // 1. mint a device code
      const codeResponse = await fetch('/api/agent/auth/device-code', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });

      if (!codeResponse.ok) {
        throw new Error('failed to generate pairing phrase');
      }

      const codeData = await codeResponse.json();
      const phrase = codeData.pairPhrase;

      // 2. authorize it for the current site
      const authResponse = await fetch('/api/agent/auth/device-code/authorize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pairPhrase: phrase,
          siteId: currentSiteId,
          replaceMachineId: replaceAnyMachine ? undefined : replaceMachineId.trim() || undefined,
          replaceAnyMachine: replaceAnyMachine || undefined,
        }),
      });

      if (!authResponse.ok) {
        const data = await authResponse.json();
        throw new Error(data.error || 'failed to authorize phrase');
      }

      setGeneratedPhrase(phrase);
      setGenerateSuccess(true);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      toast.error(message || 'failed to generate code');
    } finally {
      setIsGenerating(false);
    }
  };

  return (
    <>
      <TooltipProvider>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => { setTab('enter'); setOpen(true); }}
              className="text-muted-foreground cursor-pointer group"
            >
              <Plus className="h-4 w-4" />
              <span className="max-w-0 overflow-hidden group-hover:max-w-32 transition-all duration-200 ease-in-out whitespace-nowrap">
                &nbsp;add machine
              </span>
            </Button>
          </TooltipTrigger>
          <TooltipContent>
            <p>add a new machine to this site</p>
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>

      <Dialog open={open} onOpenChange={handleOpenChange}>
        <DialogContent className="sm:max-w-md border-border">
          <DialogHeader>
            <DialogTitle className="text-foreground">add machine</DialogTitle>
            <DialogDescription className="text-muted-foreground">
              {currentSiteName ? `adding to "${currentSiteName}"` : 'add a machine to the current site'}
            </DialogDescription>
            {demo && (
              <p className="text-xs text-muted-foreground">
                this demo pairs nothing.{' '}
                <Link href="/register" className="hl-link text-accent-cyan">sign up</Link>
                {' '}to add your own machines.
              </p>
            )}
          </DialogHeader>

          {/* Tab switcher */}
          <div className="relative grid grid-cols-2 rounded-lg bg-card-sunken p-1">
            {/* Sliding indicator. by day it lifts to the panel tone: the page tone
                sits a hair off the light track and the thumb disappears */}
            <div
              className="absolute rounded-md bg-card shadow-xs dark:bg-background dark:shadow-none transition-transform duration-200 ease-in-out pointer-events-none"
              style={{
                top: '4px', bottom: '4px', left: '4px',
                width: 'calc(50% - 4px)',
                transform: tab === 'generate' ? 'translateX(100%)' : 'translateX(0)',
              }}
            />
            <button
              type="button"
              aria-pressed={tab === 'enter'}
              onClick={() => setTab('enter')}
              className={`relative z-10 rounded-md px-3 py-1.5 text-sm font-medium transition-colors cursor-pointer ${
                tab === 'enter' ? 'text-foreground' : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              enter code
            </button>
            <button
              type="button"
              aria-pressed={tab === 'generate'}
              onClick={() => setTab('generate')}
              className={`relative z-10 rounded-md px-3 py-1.5 text-sm font-medium transition-colors cursor-pointer ${
                tab === 'generate' ? 'text-foreground' : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              generate code
            </button>
          </div>

          {/* Tab 1: Enter Code (for machines already showing a phrase) */}
          {tab === 'enter' && (
            <div className="space-y-5 mt-5">
              {enterSuccess ? (
                <div className="text-center space-y-4 py-4">
                  <div className="mx-auto w-16 h-16 rounded-full bg-success/15 flex items-center justify-center">
                    <CheckCircle2 className="h-8 w-8 text-success/80" />
                  </div>
                  <p className="text-foreground font-medium">machine authorized</p>
                  <p className="text-sm text-muted-foreground">
                    it will appear on your dashboard shortly.
                  </p>
                </div>
              ) : (
                <>
                  {/* Install instructions */}
                  <div className="flex items-center justify-between gap-3">
                    <p className="text-sm text-muted-foreground leading-snug">
                      1) install owlette on the target machine
                    </p>
                    <DownloadButton variant="inline" />
                  </div>
                  <div className="space-y-2">
                    <p className="text-sm text-muted-foreground">
                      2) enter the 3-word phrase shown on the machine
                    </p>
                    <Input
                      placeholder="e.g., silver-compass-drift"
                      value={enterPhrase}
                      onChange={(e) => setEnterPhrase(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !review) lookUp();
                      }}
                      className="bg-muted/50 border-border text-foreground font-mono"
                      autoFocus
                      autoComplete="off"
                    />
                  </div>
                  {review ? (
                    <PairingReview
                      review={review}
                      busy={isAuthorizing}
                      onAuthorize={authorize}
                      onCancel={cancel}
                    />
                  ) : (
                    <Button
                      onClick={lookUp}
                      disabled={!!demo || !enterPhrase.trim() || isAuthorizing}
                      className="w-full cursor-pointer disabled:cursor-not-allowed"
                    >
                      {isAuthorizing ? (
                        <>
                          <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                          looking up machine...
                        </>
                      ) : (
                        'continue'
                      )}
                    </Button>
                  )}
                </>
              )}
            </div>
          )}

          {/* Tab 2: Generate Code (for /ADD= bulk deploy) */}
          {tab === 'generate' && (
            <div className="space-y-4 mt-4">
              {generateSuccess && generatedPhrase ? (
                <div className="space-y-4">
                  <div className="text-center space-y-2">
                    <div className="mx-auto w-16 h-16 rounded-full bg-success/15 flex items-center justify-center">
                      <CheckCircle2 className="h-8 w-8 text-success/80" />
                    </div>
                    <p className="text-foreground font-medium">code ready</p>
                    {replaceAnyMachine && (
                      <p className="text-xs text-muted-foreground">
                        this code can reinstall any machine already on this site
                      </p>
                    )}
                  </div>

                  {/* Phrase with copy */}
                  <div className="space-y-2">
                    <Label className="text-muted-foreground text-xs">pairing phrase</Label>
                    <div className="flex items-center gap-2">
                      <div className="flex-1 bg-muted/50 border border-border rounded-md px-3 py-2 font-mono text-foreground">
                        {generatedPhrase}
                      </div>
                      <CopyButton
                        value={generatedPhrase}
                        tooltipLabel="copy pairing phrase"
                        successMessage="pairing phrase copied"
                        className="border-border text-foreground shrink-0"
                      />
                    </div>
                  </div>

                  <CopyField
                    label="windows silent install command"
                    value={`.\\Owlette-Installer-v${version ?? '...'}.exe /ADD=${generatedPhrase}${serverFlagFor(host)} /SILENT`}
                  />

                  <CopyField
                    label="macos / linux pairing preseed"
                    value={pairingPreseedFor(generatedPhrase, host)}
                  >
                    <p className="text-xs text-muted-foreground">
                      save it as config/pairing.json in the data root before installing the package.{' '}
                      <a
                        href="/docs/agent/installation#the-pairing-preseed-macos-and-linux"
                        target="_blank"
                        rel="noopener"
                        className="hl-link text-accent-cyan"
                      >
                        paths and commands
                      </a>
                    </p>
                  </CopyField>

                  <div className="flex items-center justify-between">
                    <p className="text-xs text-muted-foreground">
                      expires in 10 minutes
                    </p>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => { setGenerateSuccess(false); setGeneratedPhrase(''); handleGenerate(); }}
                      className="text-muted-foreground cursor-pointer h-7 px-2 text-xs"
                    >
                      <RefreshCw className="h-3 w-3 mr-1" />
                      regenerate
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="space-y-4">
                  <div className="bg-muted/30 border border-border rounded-lg p-4 space-y-2">
                    <div className="flex items-center gap-2 text-foreground font-medium text-sm">
                      <Terminal className="h-4 w-4 text-accent-cyan" />
                      bulk deployment
                    </div>
                    <p className="text-xs text-muted-foreground">
                      generate a pre-authorized pairing phrase. use it with the windows installer&apos;s
                      <code className="mx-1 px-1 py-0.5 bg-card-sunken rounded text-foreground">/ADD=</code>
                      flag, or in a pairing preseed on macos and linux, to add a machine to this site unattended.
                      each phrase pairs one machine and expires after 10 minutes, so generate one per machine.
                    </p>
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="replace-machine-id" className="text-muted-foreground text-xs">
                      reinstalling a machine already on this site? its name (optional)
                    </Label>
                    <Input
                      id="replace-machine-id"
                      placeholder="e.g., KIOSK-01"
                      value={replaceMachineId}
                      onChange={(e) => setReplaceMachineId(e.target.value)}
                      disabled={replaceAnyMachine}
                      className="bg-muted/50 border-border text-foreground font-mono"
                      autoComplete="off"
                    />
                    <div className="flex items-start gap-2">
                      <Checkbox
                        id="replace-any-machine"
                        checked={replaceAnyMachine}
                        onCheckedChange={(checked) => setReplaceAnyMachine(checked === true)}
                        className="mt-0.5"
                      />
                      <Label
                        htmlFor="replace-any-machine"
                        className="text-xs font-normal leading-snug text-muted-foreground cursor-pointer"
                      >
                        let this code reinstall any machine already on this site
                      </Label>
                    </div>
                    <p className="text-xs text-muted-foreground">
                      by default a code adds only new machines. naming one machine is the narrower choice.
                    </p>
                  </div>
                  <Button
                    onClick={handleGenerate}
                    disabled={isGenerating}
                    className="w-full cursor-pointer disabled:cursor-not-allowed"
                  >
                    {isGenerating ? (
                      <>
                        <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                        generating...
                      </>
                    ) : (
                      'generate code'
                    )}
                  </Button>
                </div>
              )}
            </div>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
