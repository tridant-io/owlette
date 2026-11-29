'use client';

import { useState, useEffect, useCallback } from 'react';
import { useAuth } from '@/contexts/AuthContext';
import { useSites } from '@/hooks/useFirestore';
import { doc, getDoc } from 'firebase/firestore';
import { db } from '@/lib/firebase';
import { Button } from '@/components/ui/button';
import { IconButton } from '@/components/ui/icon-button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Checkbox } from '@/components/ui/checkbox';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { SitePicker } from '@/components/SitePicker';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Bell, Plus, Trash2, Loader2, Zap, Pencil, Sparkles, X } from 'lucide-react';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { AdminPageHeader } from '@/components/admin/AdminPageHeader';
import { AlertEmailToggles } from '@/components/AlertEmailToggles';
import { ActivityEmailSettings } from '@/components/admin/activity/ActivityEmailSettings';
import { CompactButton } from '@/components/admin/CompactButton';
import { SECTION_TITLE_CLASS } from '@/components/admin/Panel';
import { MemberLockSection } from '@/components/MemberLock';
import { useMemberLock } from '@/hooks/useMemberLock';
import { UpgradeGate, usePlanGated } from '@/components/plan/UpgradeGate';

/**
 * [B4.3] Display-alerts launch banner cutoff — 30 days after launch. Auto-hides
 * even if never dismissed, so users signing up months later never see it.
 */
const DISPLAY_ALERTS_BANNER_END = new Date('2026-05-25T00:00:00Z');

interface AlertRule {
  id: string;
  name: string;
  metric: string;
  operator: '>' | '<' | '>=' | '<=';
  value: number;
  severity: 'info' | 'warning' | 'critical';
  channels: string[];
  enabled: boolean;
  cooldownMinutes: number;
}

const METRICS = [
  { value: 'cpu_percent', label: 'CPU usage (%)' },
  { value: 'memory_percent', label: 'memory usage (%)' },
  { value: 'disk_percent', label: 'disk usage (%)' },
  { value: 'gpu_percent', label: 'GPU usage (%)' },
  { value: 'cpu_temp', label: 'CPU temperature (°C)' },
  { value: 'gpu_temp', label: 'GPU temperature (°C)' },
  { value: 'network_latency', label: 'network latency (ms)' },
  { value: 'network_packet_loss', label: 'packet loss (%)' },
] as const;

const OPERATORS = [
  { value: '>', label: '>' },
  { value: '<', label: '<' },
  { value: '>=', label: '>=' },
  { value: '<=', label: '<=' },
] as const;

const SEVERITIES = ['info', 'warning', 'critical'] as const;

const NO_RULES: AlertRule[] = [];

// light takes the family surface; dark keeps the solid tint these badges always had
const SEVERITY_COLORS: Record<string, string> = {
  info: 'border-info-border bg-info-surface text-info dark:border-transparent dark:bg-info-solid/20',
  warning: 'border-warning-border bg-warning-surface text-warning dark:border-transparent dark:bg-warning-solid/20',
  critical: 'border-danger-border bg-danger-surface text-danger dark:border-transparent dark:bg-danger-solid/20',
};

const PRESET_TEMPLATES: Omit<AlertRule, 'id'>[] = [
  {
    name: 'GPU Overheating',
    metric: 'gpu_temp',
    operator: '>',
    value: 85,
    severity: 'warning',
    channels: ['email', 'webhook'],
    enabled: true,
    cooldownMinutes: 30,
  },
  {
    name: 'Low Disk',
    metric: 'disk_percent',
    operator: '>',
    value: 90,
    severity: 'warning',
    channels: ['email', 'webhook'],
    enabled: true,
    cooldownMinutes: 60,
  },
  {
    name: 'High Memory',
    metric: 'memory_percent',
    operator: '>',
    value: 90,
    severity: 'warning',
    channels: ['email', 'webhook'],
    enabled: true,
    cooldownMinutes: 30,
  },
  {
    name: 'High CPU',
    metric: 'cpu_percent',
    operator: '>',
    value: 95,
    severity: 'critical',
    channels: ['email', 'webhook'],
    enabled: true,
    cooldownMinutes: 30,
  },
];

function generateId(): string {
  return crypto.randomUUID();
}

function getMetricLabel(metric: string): string {
  return METRICS.find((m) => m.value === metric)?.label ?? metric;
}

export default function AlertsPage() {
  const { user, isSuperadmin, userSites, lastSiteId, updateLastSite, userPreferences, updateUserPreferences } = useAuth();

  // [B4.3] Show until dismissed or past the cutoff — derived at render, no state.
  const showDisplayAlertsBanner =
    !userPreferences.displayAlertsBannerDismissed &&
    Date.now() < DISPLAY_ALERTS_BANNER_END.getTime();
  const dismissDisplayAlertsBanner = useCallback(async () => {
    try {
      await updateUserPreferences({ displayAlertsBannerDismissed: true }, { silent: true });
    } catch (e) {
      console.error('Failed to dismiss display alerts banner:', e);
    }
  }, [updateUserPreferences]);
  const { sites } = useSites(user?.uid, userSites, isSuperadmin);

  const [selectedSiteId, setSelectedSiteId] = useState<string>('');
  // alert rules ride on control, the core flag: alerts are a core feature, not owlette free's
  const rulesGated = usePlanGated('control', selectedSiteId);
  // a superadmin without a member row reads the site's rules and changes none (adr 0021)
  const memberLocked = useMemberLock(selectedSiteId);
  // rules carry the site they were read or saved for: a save that lands after the
  // admin moved to another site must not show, or be saved again, under that one
  const [loaded, setLoaded] = useState<{ siteId: string; rules: AlertRule[] }>({ siteId: '', rules: [] });
  const rules = loaded.siteId === selectedSiteId ? loaded.rules : NO_RULES;
  // the selected site's rules have not come back yet
  const loading = Boolean(db) && selectedSiteId !== '' && loaded.siteId !== selectedSiteId;
  const [saving, setSaving] = useState(false);

  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingRule, setEditingRule] = useState<AlertRule | null>(null);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [ruleToDelete, setRuleToDelete] = useState<AlertRule | null>(null);

  const [formName, setFormName] = useState('');
  const [formMetric, setFormMetric] = useState('cpu_percent');
  const [formOperator, setFormOperator] = useState<string>('>');
  const [formValue, setFormValue] = useState('');
  const [formSeverity, setFormSeverity] = useState<string>('warning');
  const [formEmail, setFormEmail] = useState(true);
  const [formWebhook, setFormWebhook] = useState(true);
  const [formCooldown, setFormCooldown] = useState('30');

  useEffect(() => {
    if (sites.length > 0 && !selectedSiteId) {
      const savedSite = lastSiteId;
      if (savedSite && sites.find((s) => s.id === savedSite)) {
        setSelectedSiteId(savedSite);
      } else {
        setSelectedSiteId(sites[0].id);
      }
    }
  }, [sites, selectedSiteId, lastSiteId]);

  // a read for a site the admin has since left is dropped, whichever order the reads
  // come back in, so it can neither end the wait for the one now selected nor stand in
  // for its rules
  useEffect(() => {
    if (!db || !selectedSiteId) return;
    const firestore = db;
    const siteId = selectedSiteId;
    let cancelled = false;
    (async () => {
      try {
        const snap = await getDoc(doc(firestore, 'sites', siteId, 'settings', 'alerts'));
        const stored = snap.exists() ? snap.data()?.rules : undefined;
        if (!cancelled) setLoaded({ siteId, rules: Array.isArray(stored) ? (stored as AlertRule[]) : [] });
      } catch (err: unknown) {
        if (cancelled) return;
        console.error('Failed to fetch alert rules:', err);
        toast.error('Failed to load alert rules');
        // as before, a failed read shows the site with no rules
        setLoaded({ siteId, rules: [] });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [selectedSiteId]);

  // Persist rules through the site-scoped API.
  // resolves false when the save failed, so callers don't confirm a change that didn't land.
  const saveRules = async (updatedRules: AlertRule[]): Promise<boolean> => {
    if (!db || !selectedSiteId) return false;
    const siteId = selectedSiteId;
    setSaving(true);
    try {
      const response = await fetch(`/api/sites/${encodeURIComponent(siteId)}/alerts`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rules: updatedRules }),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error(typeof body.detail === 'string' ? body.detail : 'Failed to save alert rules');
      }
      setLoaded((prev) => (prev.siteId === siteId ? { siteId, rules: updatedRules } : prev));
      return true;
    } catch (err: unknown) {
      console.error('Failed to save alert rules:', err);
      toast.error(err instanceof Error ? err.message : 'Failed to save alert rules');
      return false;
    } finally {
      setSaving(false);
    }
  };

  const handleSiteChange = (siteId: string) => {
    setSelectedSiteId(siteId);
    updateLastSite(siteId);
  };

  const openCreateDialog = () => {
    setEditingRule(null);
    setFormName('');
    setFormMetric('cpu_percent');
    setFormOperator('>');
    setFormValue('');
    setFormSeverity('warning');
    setFormEmail(true);
    setFormWebhook(true);
    setFormCooldown('30');
    setDialogOpen(true);
  };

  const openEditDialog = (rule: AlertRule) => {
    setEditingRule(rule);
    setFormName(rule.name);
    setFormMetric(rule.metric);
    setFormOperator(rule.operator);
    setFormValue(String(rule.value));
    setFormSeverity(rule.severity);
    setFormEmail(rule.channels.includes('email'));
    setFormWebhook(rule.channels.includes('webhook'));
    setFormCooldown(String(rule.cooldownMinutes));
    setDialogOpen(true);
  };

  const handleSaveRule = async () => {
    if (!formName.trim()) {
      toast.error('Rule name is required');
      return;
    }
    const numValue = parseFloat(formValue);
    if (isNaN(numValue)) {
      toast.error('Threshold value must be a number');
      return;
    }
    const cooldown = parseInt(formCooldown, 10);
    if (isNaN(cooldown) || cooldown < 1) {
      toast.error('Cooldown must be at least 1 minute');
      return;
    }

    const channels: string[] = [];
    if (formEmail) channels.push('email');
    if (formWebhook) channels.push('webhook');
    if (channels.length === 0) {
      toast.error('Select at least one notification channel');
      return;
    }

    const rule: AlertRule = {
      id: editingRule?.id ?? generateId(),
      name: formName.trim(),
      metric: formMetric,
      operator: formOperator as AlertRule['operator'],
      value: numValue,
      severity: formSeverity as AlertRule['severity'],
      channels,
      enabled: editingRule?.enabled ?? true,
      cooldownMinutes: cooldown,
    };

    let updatedRules: AlertRule[];
    if (editingRule) {
      updatedRules = rules.map((r) => (r.id === editingRule.id ? rule : r));
    } else {
      updatedRules = [...rules, rule];
    }

    if (!(await saveRules(updatedRules))) return;
    setDialogOpen(false);
    toast.success(editingRule ? 'Rule updated' : 'Rule created');
  };

  const handleToggleEnabled = async (ruleId: string) => {
    const updatedRules = rules.map((r) =>
      r.id === ruleId ? { ...r, enabled: !r.enabled } : r
    );
    await saveRules(updatedRules);
  };

  const handleDeleteConfirm = async () => {
    if (!ruleToDelete) return;
    const updatedRules = rules.filter((r) => r.id !== ruleToDelete.id);
    const saved = await saveRules(updatedRules);
    setDeleteDialogOpen(false);
    setRuleToDelete(null);
    if (saved) toast.success('Rule deleted');
  };

  const handleAddPreset = async (preset: Omit<AlertRule, 'id'>) => {
    if (rules.some((r) => r.name === preset.name)) {
      toast.error(`A rule named "${preset.name}" already exists`);
      return;
    }
    const rule: AlertRule = { ...preset, id: generateId() };
    const updatedRules = [...rules, rule];
    if (await saveRules(updatedRules)) toast.success(`Preset "${preset.name}" added`);
  };

  return (
    <div className="p-4 sm:p-6 md:p-8">
      <div className="max-w-screen-2xl mx-auto">
        {/* [B4.3] Migration banner for the new display-alerts feature.
            Surfaces the new alert category to existing operators who already
            have other alert categories enabled but might not realize display
            events are now part of the same opt-out system. Dismissable per
            user; auto-hides at DISPLAY_ALERTS_BANNER_END. */}
        {showDisplayAlertsBanner && (
          <div
            className="mb-4 sm:mb-6 flex items-start gap-3 rounded-lg border border-accent-cyan/30 bg-accent-cyan/5 p-3 sm:p-4"
            role="status"
          >
            <Sparkles className="h-5 w-5 text-accent-cyan shrink-0 mt-0.5" aria-hidden="true" />
            <div className="flex-1 min-w-0">
              <p className="text-sm font-medium text-foreground">
                new: display alerts — manage here
              </p>
              <p className="text-xs text-muted-foreground mt-1">
                owlette can now email you when monitors disappear, layouts drift, or apply
                fails. opt out anytime in account settings → display events.
              </p>
            </div>
            <Button
              variant="ghost"
              size="icon"
              onClick={dismissDisplayAlertsBanner}
              aria-label="dismiss display alerts banner"
              className="h-7 w-7 shrink-0 text-muted-foreground hover:text-foreground hover:bg-accent-cyan/10 cursor-pointer"
            >
              <X className="h-4 w-4" />
            </Button>
          </div>
        )}

        <AdminPageHeader
          className="mb-6 md:mb-8"
          title="alerts"
          description="the alerts you get, and this site's rules for machine metrics"
          toolbar={
            <>
              {sites.length > 1 && (
                <SitePicker
                  sites={sites}
                  value={selectedSiteId}
                  onChange={handleSiteChange}
                  className="min-w-32 flex-1 sm:w-[180px] sm:flex-none"
                />
              )}

              {/* in the toolbar, not the actions: on a phone the actions share the title's row */}
              {!memberLocked && (
              <UpgradeGate flag="control" siteId={selectedSiteId} feature="alert rules" variant="inline">
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button variant="outline" className="hover:bg-accent! hover:text-foreground! cursor-pointer" disabled={saving || loading}>
                      <Zap className="h-4 w-4 mr-2" />
                      presets
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="bg-card border-border text-foreground">
                    {PRESET_TEMPLATES.map((preset) => (
                      <DropdownMenuItem
                        key={preset.name}
                        onClick={() => handleAddPreset(preset)}
                        className="cursor-pointer"
                      >
                        {preset.name} ({preset.metric.replace('_', ' ')} {preset.operator} {preset.value})
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              </UpgradeGate>
              )}
            </>
          }
          actions={!rulesGated && !memberLocked && <CompactButton icon={Plus} label="create rule" onClick={openCreateDialog} disabled={saving || loading} />}
        />

        {/* the built-in alerts are each person's own emails, the same on every site (owner, 2026-11-11) */}
        <section aria-labelledby="alerts-built-in" className="mb-6 md:mb-8">
          <h2 id="alerts-built-in" className={cn(SECTION_TITLE_CLASS, 'mb-3 text-foreground')}>
            built-in <span className="font-normal text-muted-foreground">· your emails, from every site</span>
          </h2>
          <AlertEmailToggles />
        </section>

        {/* activity mail is platform mail, not a person's preference (owner, 2026-11-15) */}
        {isSuperadmin && (
          <section aria-labelledby="alerts-platform" className="mb-6 md:mb-8">
            <h2 id="alerts-platform" className={cn(SECTION_TITLE_CLASS, 'mb-3 text-foreground')}>
              platform <span className="font-normal text-muted-foreground">· superadmins only</span>
            </h2>
            <ActivityEmailSettings />
          </section>
        )}

        <h2 className={cn(SECTION_TITLE_CLASS, 'mb-3 text-foreground')}>custom rules</h2>
        <MemberLockSection siteId={selectedSiteId}>

        {/* only the rules wait for their site: the sections above stay as they are,
            with whatever is being typed into them */}
        {loading && (
          <div className="flex items-center justify-center gap-3 py-10 sm:py-16 text-muted-foreground">
            <Loader2 className="h-5 w-5 animate-spin" />
            <span className="text-sm">loading alert rules...</span>
          </div>
        )}

        {/* Empty state */}
        {rules.length === 0 && !loading && (
          <div className="flex flex-col items-center justify-center py-10 sm:py-16 text-center">
            <Bell className="h-12 w-12 text-muted-foreground/30 mb-4" />
            {/* under custom rules, so a step below its title */}
            <h3 className="text-base font-medium text-foreground mb-2">no alert rules configured</h3>
            <p className="text-muted-foreground text-sm mb-6 max-w-md">
              create alert rules to get notified when machine metrics like CPU, memory, disk, or
              GPU exceed your defined thresholds.
            </p>
            {/* the header already carries the upgrade note */}
            {!rulesGated && !memberLocked && (
              <div className="flex flex-wrap justify-center gap-3">
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button variant="outline" className="hover:bg-accent! hover:text-foreground! cursor-pointer">
                      <Zap className="h-4 w-4 mr-2" />
                      add from presets
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="center" className="bg-card border-border text-foreground">
                    {PRESET_TEMPLATES.map((preset) => (
                      <DropdownMenuItem
                        key={preset.name}
                        onClick={() => handleAddPreset(preset)}
                        className="cursor-pointer"
                      >
                        {preset.name} ({preset.metric.replace('_', ' ')} {preset.operator} {preset.value})
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
                <Button
                  onClick={openCreateDialog}
                  className="cursor-pointer"
                >
                  <Plus className="h-4 w-4 mr-2" />
                  create rule
                </Button>
              </div>
            )}
          </div>
        )}

        {/* Rules list */}
        {rules.length > 0 && (
          <div className="space-y-3">
            {rules.map((rule) => (
              <div
                key={rule.id}
                className="flex items-center gap-2 p-3 sm:gap-4 sm:p-4 rounded-lg border border-border bg-card"
              >
                {/* on the name's line, as SwitchRow puts a switch on its label's; the
                    buttons stay centred at the far end */}
                <Switch
                  checked={rule.enabled}
                  onCheckedChange={() => handleToggleEnabled(rule.id)}
                  disabled={saving}
                  aria-label={`enable ${rule.name}`}
                  className="self-start mt-0.5"
                />
                <div
                  className={`flex-1 min-w-0 ${memberLocked ? '' : 'cursor-pointer'}`}
                  onClick={memberLocked ? undefined : () => openEditDialog(rule)}
                >
                  <div className="flex flex-wrap sm:flex-nowrap items-center gap-x-2 gap-y-1 mb-1">
                    <span className="min-w-0 text-foreground font-medium">{rule.name}</span>
                    <Badge className={`${SEVERITY_COLORS[rule.severity]} text-[10px]`}>
                      {rule.severity}
                    </Badge>
                    {!rule.enabled && (
                      <Badge className="bg-muted text-muted-foreground text-[10px]">disabled</Badge>
                    )}
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {getMetricLabel(rule.metric)} {rule.operator} {rule.value}
                    {' · '}
                    {rule.channels.join(', ')}
                    {' · '}
                    cooldown {rule.cooldownMinutes}m
                  </p>
                </div>
                {!memberLocked && (
                <>
                <IconButton
                  label={`edit ${rule.name}`}
                  variant="ghost"
                  onClick={() => openEditDialog(rule)}
                  disabled={saving}
                  className="h-8 w-8 text-muted-foreground hover:text-foreground hover:bg-accent cursor-pointer"
                >
                  <Pencil className="h-3.5 w-3.5" />
                </IconButton>
                <IconButton
                  label={`delete ${rule.name}`}
                  variant="ghost-destructive"
                  onClick={(e) => {
                    e.stopPropagation();
                    setRuleToDelete(rule);
                    setDeleteDialogOpen(true);
                  }}
                  disabled={saving}
                  className="h-8 w-8 cursor-pointer"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </IconButton>
                </>
                )}
              </div>
            ))}
          </div>
        )}
        </MemberLockSection>
      </div>

      {/* Create / Edit Dialog */}
      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent className="border-border text-foreground sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{editingRule ? 'edit rule' : 'create alert rule'}</DialogTitle>
            <DialogDescription className="text-muted-foreground">
              {editingRule
                ? 'update the alert rule configuration.'
                : 'set up a new threshold alert rule.'}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4 py-2">
            {/* Name */}
            <div className="space-y-2">
              <Label htmlFor="rule-name">name</Label>
              <Input
                id="rule-name"
                placeholder="e.g. GPU Overheating"
                value={formName}
                onChange={(e) => setFormName(e.target.value)}
                className="bg-background border-border"
              />
            </div>

            {/* Metric */}
            <div className="space-y-2">
              <Label htmlFor="rule-metric">metric</Label>
              <Select value={formMetric} onValueChange={setFormMetric}>
                <SelectTrigger id="rule-metric" className="bg-background border-border">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent className="bg-card border-border text-foreground">
                  {METRICS.map((m) => (
                    <SelectItem key={m.value} value={m.value}>
                      {m.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {/* Operator + Value */}
            <div className="flex gap-3">
              <div className="space-y-2 w-24">
                <Label htmlFor="rule-operator">operator</Label>
                <Select value={formOperator} onValueChange={setFormOperator}>
                  <SelectTrigger id="rule-operator" className="bg-background border-border">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent className="bg-card border-border text-foreground">
                    {OPERATORS.map((op) => (
                      <SelectItem key={op.value} value={op.value}>
                        {op.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-2 flex-1">
                <Label htmlFor="rule-value">threshold</Label>
                <Input
                  id="rule-value"
                  type="number"
                  placeholder="85"
                  value={formValue}
                  onChange={(e) => setFormValue(e.target.value)}
                  className="bg-background border-border"
                />
              </div>
            </div>

            {/* Severity */}
            <div className="space-y-2">
              <Label htmlFor="rule-severity">severity</Label>
              <Select value={formSeverity} onValueChange={setFormSeverity}>
                <SelectTrigger id="rule-severity" className="bg-background border-border">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent className="bg-card border-border text-foreground">
                  {SEVERITIES.map((s) => (
                    <SelectItem key={s} value={s}>
                      {s}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {/* Channels */}
            <div className="space-y-2">
              <p id="rule-channels-label" className="text-sm leading-none font-medium">notification channels</p>
              <div role="group" aria-labelledby="rule-channels-label" className="flex gap-4">
                <div className="flex items-center gap-2">
                  <Checkbox
                    id="channel-email"
                    checked={formEmail}
                    onCheckedChange={(checked) => setFormEmail(checked === true)}
                  />
                  <Label htmlFor="channel-email" className="font-normal cursor-pointer">
                    email
                  </Label>
                </div>
                <div className="flex items-center gap-2">
                  <Checkbox
                    id="channel-webhook"
                    checked={formWebhook}
                    onCheckedChange={(checked) => setFormWebhook(checked === true)}
                  />
                  <Label htmlFor="channel-webhook" className="font-normal cursor-pointer">
                    webhook
                  </Label>
                </div>
              </div>
            </div>

            {/* Cooldown */}
            <div className="space-y-2">
              <Label htmlFor="rule-cooldown">cooldown (minutes)</Label>
              <Input
                id="rule-cooldown"
                type="number"
                min={1}
                placeholder="30"
                value={formCooldown}
                onChange={(e) => setFormCooldown(e.target.value)}
                className="bg-background border-border"
              />
            </div>
          </div>

          <DialogFooter>
            <Button
              variant="ghost"
              onClick={() => setDialogOpen(false)}
              className="bg-secondary border border-border cursor-pointer"
            >
              cancel
            </Button>
            <Button
              onClick={handleSaveRule}
              disabled={saving}
              className="cursor-pointer"
            >
              {saving && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
              {editingRule ? 'save' : 'create'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Delete Confirmation */}
      <Dialog open={deleteDialogOpen} onOpenChange={setDeleteDialogOpen}>
        <DialogContent className="border-border text-foreground">
          <DialogHeader>
            <DialogTitle>delete alert rule</DialogTitle>
            <DialogDescription className="text-muted-foreground">
              are you sure you want to delete &quot;{ruleToDelete?.name}&quot;? this action cannot
              be undone.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="ghost"
              onClick={() => setDeleteDialogOpen(false)}
              className="bg-secondary border border-border cursor-pointer"
            >
              cancel
            </Button>
            <Button
              variant="destructive"
              onClick={handleDeleteConfirm}
              disabled={saving}
              className="cursor-pointer"
            >
              {saving && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
              delete
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
