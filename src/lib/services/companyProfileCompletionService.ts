import { prisma } from '@/lib/prisma';
import { AutomationType, ConnectionStatus, Prisma } from '@prisma/client';
import { isAutomationEnabled } from './automationAccessService';
import { getEmailQuota } from './emailQuotaService';
import { formatBusinessHoursSummary, WeeklyBusinessHours } from './companyService';

export type CompanySectionKey =
  | 'companyDetails'
  | 'productsAndServices'
  | 'pricing'
  | 'policies'
  | 'faqs'
  | 'supportInformation';

export const OPTIONAL_APPLICABLE_SECTIONS: ReadonlySet<CompanySectionKey> = new Set([
  'pricing',
  'policies',
  'faqs',
]);

export interface CompanySectionStatus {
  key: CompanySectionKey;
  label: string;
  description: string;
  required: boolean;
  applicable: boolean;
  status: 'completed' | 'missing' | 'not_applicable';
  summary: string;
  itemCount: number;
  missingFields: string[];
  canMarkNotApplicable: boolean;
  recommendedCategory: string;
}

export interface CompanyDatasetCategoryCounts {
  companyDetails: number;
  productsAndServices: number;
  pricing: number;
  policies: number;
  customerCommunication: number;
  totalKnowledgeItems: number;
}

export interface CompanyAutomationReadiness {
  companyId: string;
  companyName: string;
  onboardingCompleted: boolean;
  coreDataProvided: boolean;
  hasExplicitActivationFlag: boolean;
  hasCompanyName: boolean;
  hasCompanyDescriptionOrContact: boolean;
  hasProductsOrServices: boolean;
  hasPricingOrPoliciesOrFaq: boolean;
  companyInfoComplete: boolean;
  missingRequirements: string[];
  categoryCounts: CompanyDatasetCategoryCounts;
  gmailConnected: boolean;
  channelConnected: boolean;
  connectedEmail: string | null;
  connectedAt: string | null;
  supportEmail: string | null;
  notApplicableSections: CompanySectionKey[];
  sections: CompanySectionStatus[];
  totalSections: number;
  applicableRequiredCount: number;
  completedRequiredCount: number;
  completionPercentage: number;
  completedSections: string[];
  accessEnabled: boolean;
  outboundPaused: boolean;
  /**
   * Explicit workspace activation switch set by the company after completing mandatory info.
   * New signups explicitly initialize this to false.
   */
  automationEnabledByCompany: boolean;
  canEnableAutomation: boolean;
  effectiveAutomationActive: boolean;
  connectionCutoffWarning: string | null;
  aiApprovalEnabled: boolean;
  statusReason: string;
  dynamicHeadline: string;
  dynamicMessage: string;
}

const PRODUCT_SERVICE_CATEGORIES = new Set([
  'services',
  'service',
  'products',
  'product',
  'packages',
  'capabilities',
  'company_capabilities',
  'technologies',
  'technology',
  'portfolio',
]);

const PRICING_CATEGORIES = new Set([
  'pricing',
  'pricing_rules',
  'commercial',
  'packages',
  'plans',
]);

const POLICY_CATEGORIES = new Set([
  'policies',
  'policy',
  'commercial_policies',
  'delivery_policies',
  'refunds',
  'returns',
  'shipping',
  'terms',
  'legal',
]);

const FAQ_COMMUNICATION_CATEGORIES = new Set([
  'communication',
  'communication_preferences',
  'custom_instructions',
  'faq',
  'faqs',
  'support',
  'customer_support',
  'partnerships',
]);

const COMPANY_DETAIL_CATEGORIES = new Set(['company', 'about', 'general', 'overview']);

const PLACEHOLDER_TEXT_REGEX =
  /^(?:n\/?a|none|null|nil|tbd|todo|test(?:ing)?|placeholder|sample|example|nothing|unknown|asdf+|qwer+|xxx+|[-_.?*]+)$/i;

/**
 * Validates that a company-supplied string is meaningful rather than empty or placeholder text.
 */
export function isMeaningfulText(value?: string | null, minAlphaNum: number = 6): boolean {
  if (!value || typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (PLACEHOLDER_TEXT_REGEX.test(trimmed)) return false;

  const alphaNum = trimmed.replace(/[^a-zA-Z0-9]/g, '');
  if (alphaNum.length < minAlphaNum) return false;

  // Reject single-character repetition like "aaaaaaa" or "1111111"
  if (/^(.)\1+$/i.test(alphaNum)) return false;

  return true;
}

function isMeaningfulKnowledgeContent(value?: string | null): boolean {
  if (!isMeaningfulText(value, 6)) return false;
  const trimmed = value!.trim();
  // Require either at least two words or a concrete currency/metric specification
  const wordCount = trimmed.split(/\s+/).filter(Boolean).length;
  const hasNumericMetric = /[$₹€£%]|\d+/.test(trimmed);
  return wordCount >= 2 || (hasNumericMetric && trimmed.length >= 6);
}

function isMeaningfulEmail(value?: string | null): boolean {
  if (!value || typeof value !== 'string') return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
}

function parseNotApplicableSections(raw: unknown): CompanySectionKey[] {
  if (!Array.isArray(raw)) return [];
  const allowed = raw.filter(
    (s): s is CompanySectionKey =>
      typeof s === 'string' && OPTIONAL_APPLICABLE_SECTIONS.has(s as CompanySectionKey)
  );
  return Array.from(new Set(allowed));
}

function emptyReadiness(companyId: string): CompanyAutomationReadiness {
  return {
    companyId,
    companyName: 'Unknown Company',
    onboardingCompleted: false,
    coreDataProvided: false,
    hasExplicitActivationFlag: false,
    hasCompanyName: false,
    hasCompanyDescriptionOrContact: false,
    hasProductsOrServices: false,
    hasPricingOrPoliciesOrFaq: false,
    companyInfoComplete: false,
    missingRequirements: ['Company record not found'],
    categoryCounts: {
      companyDetails: 0,
      productsAndServices: 0,
      pricing: 0,
      policies: 0,
      customerCommunication: 0,
      totalKnowledgeItems: 0,
    },
    gmailConnected: false,
    channelConnected: false,
    connectedEmail: null,
    connectedAt: null,
    supportEmail: null,
    notApplicableSections: [],
    sections: [],
    totalSections: 6,
    applicableRequiredCount: 6,
    completedRequiredCount: 0,
    completionPercentage: 0,
    completedSections: [],
    accessEnabled: false,
    outboundPaused: false,
    automationEnabledByCompany: false,
    canEnableAutomation: false,
    effectiveAutomationActive: false,
    connectionCutoffWarning: null,
    aiApprovalEnabled: process.env.AI_APPROVAL_ENABLED === 'true',
    statusReason: 'Company workspace not found.',
    dynamicHeadline: 'Company workspace not found.',
    dynamicMessage: 'Company workspace not found.',
  };
}

/**
 * Evaluates whether a company has completed its mandatory tenant-isolated business dataset
 * using ONLY actual saved database records, and computes per-section completion dynamically.
 */
export async function evaluateCompanyAutomationReadiness(
  companyId: string
): Promise<CompanyAutomationReadiness> {
  if (!companyId || !companyId.trim()) {
    return emptyReadiness(companyId || '');
  }

  const [company, accessEnabled] = await Promise.all([
    prisma.company.findUnique({
      where: { id: companyId },
      include: {
        businessHours: true,
        communicationSettings: true,
        aiPermission: {
          select: { outboundPaused: true },
        },
        knowledge: {
          where: { enabled: true },
          select: {
            id: true,
            category: true,
            title: true,
            content: true,
            verified: true,
            status: true,
          },
        },
        automationConnections: {
          where: { automationType: AutomationType.email },
          take: 1,
        },
      },
    }),
    isAutomationEnabled(companyId, AutomationType.email),
  ]);

  if (!company) {
    return emptyReadiness(companyId);
  }

  const emailConn = company.automationConnections[0];
  const connMeta = (emailConn?.metadata as Record<string, unknown>) || {};
  const notApplicableSections = parseNotApplicableSections(connMeta.notApplicableSections);
  const notApplicableSet = new Set<CompanySectionKey>(notApplicableSections);

  // Filter strictly to enabled knowledge rows containing real meaningful content
  const meaningfulKnowledge = company.knowledge.filter((item) =>
    isMeaningfulKnowledgeContent(item.content)
  );

  const categoryCounts: CompanyDatasetCategoryCounts = {
    companyDetails: 0,
    productsAndServices: 0,
    pricing: 0,
    policies: 0,
    customerCommunication: 0,
    totalKnowledgeItems: meaningfulKnowledge.length,
  };

  for (const item of meaningfulKnowledge) {
    const cat = (item.category || '').toLowerCase().trim();
    if (COMPANY_DETAIL_CATEGORIES.has(cat)) categoryCounts.companyDetails++;
    else if (PRODUCT_SERVICE_CATEGORIES.has(cat)) categoryCounts.productsAndServices++;
    else if (PRICING_CATEGORIES.has(cat)) categoryCounts.pricing++;
    else if (POLICY_CATEGORIES.has(cat)) categoryCounts.policies++;
    else if (FAQ_COMMUNICATION_CATEGORIES.has(cat)) categoryCounts.customerCommunication++;
    else categoryCounts.customerCommunication++;
  }

  const workingHoursSummary = formatBusinessHoursSummary(
    (company.businessHours?.schedule as unknown as WeeklyBusinessHours) || null,
    company.businessHours?.timezone || company.timezone
  );

  // 1. Company Details (Required: meaningful name, industry, description/main activities)
  const hasCompanyName = isMeaningfulText(company.name, 2);
  const hasIndustry = isMeaningfulText(company.industry, 3);
  const descriptionText =
    (isMeaningfulText(company.communicationSettings?.customGuidelines, 12)
      ? company.communicationSettings?.customGuidelines?.trim()
      : null) ||
    (typeof connMeta.description === 'string' && isMeaningfulText(connMeta.description, 12)
      ? connMeta.description.trim()
      : null);
  const hasCompanyKnowledge = categoryCounts.companyDetails > 0;
  const hasDescriptionOrAboutKnowledge = Boolean(descriptionText || hasCompanyKnowledge);

  const companyDetailsMissing: string[] = [];
  if (!hasCompanyName) companyDetailsMissing.push('Company name');
  if (!hasIndustry) companyDetailsMissing.push('Industry / business type');
  if (!hasDescriptionOrAboutKnowledge) {
    companyDetailsMissing.push('Company description & main business activities');
  }
  const companyDetailsComplete = companyDetailsMissing.length === 0;

  // 2. Products & Services (Required)
  const metaServicesCount = Array.isArray(connMeta.services)
    ? connMeta.services.filter((s) => typeof s === 'string' && isMeaningfulText(s, 3)).length
    : 0;
  const productsCount = categoryCounts.productsAndServices + metaServicesCount;
  const productsComplete = productsCount > 0;

  // 3. Pricing (Required when applicable)
  const metaPricingValid =
    typeof connMeta.pricingPolicy === 'string' && isMeaningfulKnowledgeContent(connMeta.pricingPolicy);
  const pricingCount = categoryCounts.pricing + (metaPricingValid ? 1 : 0);
  const pricingApplicable = !notApplicableSet.has('pricing');
  const pricingComplete = !pricingApplicable || pricingCount > 0;

  // 4. Policies (Required when applicable)
  const policiesCount = categoryCounts.policies;
  const policiesApplicable = !notApplicableSet.has('policies');
  const policiesComplete = !policiesApplicable || policiesCount > 0;

  // 5. FAQs & Customer Communication (Required when applicable)
  const faqsCount = categoryCounts.customerCommunication;
  const faqsApplicable = !notApplicableSet.has('faqs');
  const faqsComplete = !faqsApplicable || faqsCount > 0;

  // 6. Support & Contact Information (Required)
  const connectedEmailRaw =
    emailConn?.displayName ||
    (connMeta.googleEmail as string) ||
    (connMeta.inboundEmail as string) ||
    null;
  const configuredSupportEmail =
    (typeof connMeta.supportEmail === 'string' && isMeaningfulEmail(connMeta.supportEmail)
      ? connMeta.supportEmail.trim()
      : null) ||
    (isMeaningfulEmail(connectedEmailRaw) ? connectedEmailRaw!.trim() : null);

  const hasValidPhone = isMeaningfulText(company.phone, 7);
  const hasValidWebsite =
    typeof company.website === 'string' &&
    isMeaningfulText(company.website, 4) &&
    /[.]/.test(company.website);
  const hasValidAddress = isMeaningfulText(company.address, 6);
  const signatureHasContact =
    typeof company.communicationSettings?.signature === 'string' &&
    (/[^\s@]+@[^\s@]+\.[^\s@]+/.test(company.communicationSettings.signature) ||
      /\d{7,}/.test(company.communicationSettings.signature.replace(/[^0-9]/g, '')));
  const supportKnowledgeHasContact = meaningfulKnowledge.some(
    (k) =>
      (FAQ_COMMUNICATION_CATEGORIES.has((k.category || '').toLowerCase().trim()) ||
        COMPANY_DETAIL_CATEGORIES.has((k.category || '').toLowerCase().trim())) &&
      (/[^\s@]+@[^\s@]+\.[^\s@]+/.test(k.content) ||
        /\d{7,}/.test(k.content.replace(/[^0-9]/g, '')) ||
        /https?:\/\//i.test(k.content))
  );

  const supportSourcesCount =
    (configuredSupportEmail ? 1 : 0) +
    (hasValidPhone ? 1 : 0) +
    (hasValidWebsite ? 1 : 0) +
    (hasValidAddress ? 1 : 0) +
    (signatureHasContact ? 1 : 0) +
    (supportKnowledgeHasContact ? 1 : 0);

  const supportComplete = supportSourcesCount > 0;
  const supportMissing: string[] = supportComplete
    ? []
    : ['Support email, phone number, website, or office address'];

  // Build ordered 6-section dynamic breakdown
  const sections: CompanySectionStatus[] = [
    {
      key: 'companyDetails',
      label: 'Company Details',
      description: 'Company name, industry, business description, and main activities.',
      required: true,
      applicable: true,
      status: companyDetailsComplete ? 'completed' : 'missing',
      summary: companyDetailsComplete
        ? `${company.name}${company.industry ? ` • ${company.industry}` : ''}`
        : `Missing: ${companyDetailsMissing.join(', ')}`,
      itemCount: (hasCompanyName ? 1 : 0) + (hasDescriptionOrAboutKnowledge ? 1 : 0) + categoryCounts.companyDetails,
      missingFields: companyDetailsMissing,
      canMarkNotApplicable: false,
      recommendedCategory: 'company',
    },
    {
      key: 'productsAndServices',
      label: 'Products & Services',
      description: 'Saved products, services, offerings, and details customers ask about.',
      required: true,
      applicable: true,
      status: productsComplete ? 'completed' : 'missing',
      summary: productsComplete
        ? `${productsCount} saved offering record(s)`
        : 'Add at least one product or service description.',
      itemCount: productsCount,
      missingFields: productsComplete ? [] : ['At least one product or service entry'],
      canMarkNotApplicable: false,
      recommendedCategory: 'services',
    },
    {
      key: 'pricing',
      label: 'Pricing',
      description: 'Rates, packages, or pricing structure (or mark Not Applicable if strictly custom quotes).',
      required: pricingApplicable,
      applicable: pricingApplicable,
      status: !pricingApplicable ? 'not_applicable' : pricingComplete ? 'completed' : 'missing',
      summary: !pricingApplicable
        ? 'Marked not applicable for this business'
        : pricingComplete
          ? `${pricingCount} saved pricing record(s)`
          : 'Add pricing details or mark Not Applicable.',
      itemCount: pricingCount,
      missingFields: !pricingApplicable || pricingComplete ? [] : ['Pricing details or packages'],
      canMarkNotApplicable: true,
      recommendedCategory: 'pricing',
    },
    {
      key: 'policies',
      label: 'Policies',
      description: 'Refund, cancellation, delivery, warranty, or service policies (if applicable).',
      required: policiesApplicable,
      applicable: policiesApplicable,
      status: !policiesApplicable ? 'not_applicable' : policiesComplete ? 'completed' : 'missing',
      summary: !policiesApplicable
        ? 'Marked not applicable for this business'
        : policiesComplete
          ? `${policiesCount} saved policy record(s)`
          : 'Add business policies or mark Not Applicable.',
      itemCount: policiesCount,
      missingFields: !policiesApplicable || policiesComplete ? [] : ['Business policy entry'],
      canMarkNotApplicable: true,
      recommendedCategory: 'policies',
    },
    {
      key: 'faqs',
      label: 'FAQs',
      description: 'Common customer questions, answers, and support guidance.',
      required: faqsApplicable,
      applicable: faqsApplicable,
      status: !faqsApplicable ? 'not_applicable' : faqsComplete ? 'completed' : 'missing',
      summary: !faqsApplicable
        ? 'Marked not applicable for this business'
        : faqsComplete
          ? `${faqsCount} saved FAQ / communication record(s)`
          : 'Add common customer FAQs or mark Not Applicable.',
      itemCount: faqsCount,
      missingFields: !faqsApplicable || faqsComplete ? [] : ['At least one FAQ or communication entry'],
      canMarkNotApplicable: true,
      recommendedCategory: 'faq',
    },
    {
      key: 'supportInformation',
      label: 'Support Information',
      description: 'Customer support email, phone, website, or contact details for inquiries.',
      required: true,
      applicable: true,
      status: supportComplete ? 'completed' : 'missing',
      summary: supportComplete
        ? [
            configuredSupportEmail ? `Email: ${configuredSupportEmail}` : null,
            hasValidPhone ? `Phone: ${company.phone}` : null,
            hasValidWebsite ? `Web: ${company.website}` : null,
            workingHoursSummary ? 'Hours configured' : null,
          ]
            .filter(Boolean)
            .join(' • ')
        : 'Add a support email, phone number, website, or address.',
      itemCount: supportSourcesCount,
      missingFields: supportMissing,
      canMarkNotApplicable: false,
      recommendedCategory: 'communication',
    },
  ];

  const applicableSections = sections.filter((s) => s.applicable);
  const completedRequiredSections = applicableSections.filter((s) => s.status === 'completed');
  const missingApplicableSections = applicableSections.filter((s) => s.status === 'missing');

  const applicableRequiredCount = applicableSections.length;
  const completedRequiredCount = completedRequiredSections.length;
  const completionPercentage = Math.round(
    (completedRequiredCount / Math.max(1, applicableRequiredCount)) * 100
  );

  const missingRequirements = missingApplicableSections.map((s) => s.label);
  const completedSections = completedRequiredSections.map((s) => s.label);

  const coreDataProvided = missingApplicableSections.length === 0;
  const companyInfoComplete = coreDataProvided;

  // Channel connection flags
  const gmailConnected =
    Boolean(emailConn) &&
    emailConn.status === ConnectionStatus.connected &&
    (emailConn.provider === 'google' || Boolean(connMeta.googleEmail) || Boolean(connMeta.encryptedAccessToken));
  const mailgunConnected =
    Boolean(emailConn) &&
    emailConn.status === ConnectionStatus.connected &&
    emailConn.provider === 'mailgun';
  const channelConnected = gmailConnected || mailgunConnected;

  const connectedEmail =
    emailConn?.displayName || (connMeta.googleEmail as string) || (connMeta.inboundEmail as string) || null;
  const connectedAt =
    emailConn?.connectedAt?.toISOString() ||
    (typeof connMeta.gmailConnectedAt === 'string' ? connMeta.gmailConnectedAt : null) ||
    (typeof connMeta.connectedAt === 'string' ? connMeta.connectedAt : null);

  const outboundPaused = Boolean(company.aiPermission?.outboundPaused);
  const aiApprovalEnabled = process.env.AI_APPROVAL_ENABLED === 'true';
  const explicitFlag = connMeta.automationEnabledByCompany;

  // Strict fail-closed gate: automation defaults to FALSE for all companies (new & legacy).
  // Completing onboarding or OAuth must NEVER auto-enable it.
  const hasExplicitDbEnabled = typeof emailConn?.automationEnabled === 'boolean';
  const rawAutomationEnabled = hasExplicitDbEnabled
    ? emailConn.automationEnabled === true && explicitFlag !== false
    : explicitFlag === true;
  const automationEnabledByCompany = rawAutomationEnabled && companyInfoComplete;

  // Fail closed when Gmail is connected without a recorded connectedAt cutoff timestamp.
  const connectionCutoffWarning =
    gmailConnected && !connectedAt
      ? 'Gmail connection timestamp (connectedAt) is missing. Inbound automation fails closed and ignores all emails until Gmail is reconnected or connectedAt is set.'
      : null;
  const hasValidCutoff = !gmailConnected || Boolean(connectedAt);

  const canEnableAutomation =
    companyInfoComplete && channelConnected && hasValidCutoff && accessEnabled && !outboundPaused;
  const effectiveAutomationActive =
    accessEnabled &&
    channelConnected &&
    hasValidCutoff &&
    companyInfoComplete &&
    automationEnabledByCompany &&
    !outboundPaused;

  let statusReason = 'Email automation is active and powered by your verified company dataset.';
  let dynamicHeadline = 'Email automation is active.';
  let dynamicMessage = statusReason;

  if (!companyInfoComplete) {
    statusReason = `Complete your company information to enable email automation (${completedRequiredCount} of ${applicableRequiredCount} required sections completed; missing: ${missingRequirements.join(', ')}).`;
    dynamicHeadline = 'Complete your company information to enable email automation.';
    dynamicMessage = `${completedRequiredCount} of ${applicableRequiredCount} required sections completed. Missing: ${missingRequirements.join(', ')}.`;
  } else if (!accessEnabled) {
    statusReason = 'Your company information is complete, but email automation access is not yet authorized by your platform administrator.';
    dynamicHeadline = `${completedRequiredCount} of ${applicableRequiredCount} required sections completed.`;
    dynamicMessage = statusReason;
  } else if (!channelConnected) {
    statusReason = 'Your company information is complete. Connect Gmail to continue.';
    dynamicHeadline = 'Your company information is complete.';
    dynamicMessage = 'Your company information is complete. Connect Gmail to continue.';
  } else if (connectionCutoffWarning) {
    statusReason = connectionCutoffWarning;
    dynamicHeadline = 'Gmail connection baseline timestamp missing — automation paused.';
    dynamicMessage = connectionCutoffWarning;
  } else if (outboundPaused) {
    statusReason = 'Outbound email sending is paused in AI Outbound Controls.';
    dynamicHeadline = 'Outbound sending is paused.';
    dynamicMessage = statusReason;
  } else if (!automationEnabledByCompany) {
    statusReason = 'Your company information and Gmail connection are ready. You can enable automation.';
    dynamicHeadline = 'Ready to enable email automation.';
    dynamicMessage = 'Your company information and Gmail connection are ready. You can enable automation.';
  }

  return {
    companyId,
    companyName: company.name,
    onboardingCompleted: Boolean(company.onboardingCompleted),
    coreDataProvided,
    hasExplicitActivationFlag: hasExplicitDbEnabled || typeof explicitFlag === 'boolean',
    hasCompanyName,
    hasCompanyDescriptionOrContact: companyDetailsComplete && supportComplete,
    hasProductsOrServices: productsComplete,
    hasPricingOrPoliciesOrFaq: pricingComplete && policiesComplete && faqsComplete,
    companyInfoComplete,
    missingRequirements,
    categoryCounts,
    gmailConnected,
    channelConnected,
    connectedEmail,
    connectedAt,
    supportEmail: configuredSupportEmail,
    notApplicableSections,
    sections,
    totalSections: sections.length,
    applicableRequiredCount,
    completedRequiredCount,
    completionPercentage,
    completedSections,
    accessEnabled,
    outboundPaused,
    automationEnabledByCompany,
    canEnableAutomation,
    effectiveAutomationActive,
    connectionCutoffWarning,
    aiApprovalEnabled,
    statusReason,
    dynamicHeadline,
    dynamicMessage,
  };
}

/**
 * Checks whether inbound email automation is authorized to process & auto-reply for a company.
 * Enforces all 6 readiness criteria strictly server-side.
 */
export function isCompanyInboundAutomationAllowed(readiness: CompanyAutomationReadiness): boolean {
  return (
    readiness.companyInfoComplete &&
    readiness.channelConnected &&
    readiness.accessEnabled &&
    !readiness.outboundPaused &&
    readiness.automationEnabledByCompany
  );
}

/**
 * Automatically reconciles email automation activation if a company edits or removes
 * required data and becomes incomplete, preserving all existing conversations and records.
 */
export async function syncEmailAutomationReadinessState(
  companyId: string
): Promise<CompanyAutomationReadiness> {
  const readiness = await evaluateCompanyAutomationReadiness(companyId);

  // Sync Company.profileComplete column cleanly
  await prisma.company
    .update({
      where: { id: companyId },
      data: { profileComplete: readiness.companyInfoComplete },
    })
    .catch(() => {});

  const conn = await prisma.automationConnection.findUnique({
    where: {
      companyId_automationType: {
        companyId,
        automationType: AutomationType.email,
      },
    },
  });

  if (conn) {
    const meta = (conn.metadata as Record<string, unknown>) || {};
    if ((conn.automationEnabled === true || meta.automationEnabledByCompany === true) && !readiness.companyInfoComplete) {
      await prisma.automationConnection.update({
        where: { id: conn.id },
        data: {
          automationEnabled: false,
          metadata: {
            ...meta,
            automationEnabledByCompany: false,
            automationAutoDisabledAt: new Date().toISOString(),
            automationAutoDisabledReason: `Required company information became incomplete: ${readiness.missingRequirements.join(', ')}`,
          } as unknown as Prisma.InputJsonValue,
        },
      });
      return evaluateCompanyAutomationReadiness(companyId);
    }
  }

  return readiness;
}

/**
 * Updates optional applicability flags (pricing, policies, faqs) and/or configured supportEmail
 * without overwriting saved business profile fields or deleting existing knowledge records.
 */
export async function setCompanyProfileMetadataOptions(
  companyId: string,
  options: {
    notApplicableSections?: CompanySectionKey[];
    supportEmail?: string | null;
  }
): Promise<CompanyAutomationReadiness> {
  const conn = await prisma.automationConnection.findUnique({
    where: {
      companyId_automationType: {
        companyId,
        automationType: AutomationType.email,
      },
    },
  });

  const existingMeta = (conn?.metadata as Record<string, unknown>) || {};
  const nextMeta: Record<string, unknown> = { ...existingMeta };

  if (options.notApplicableSections !== undefined) {
    const validNotApplicable = options.notApplicableSections.filter((s) =>
      OPTIONAL_APPLICABLE_SECTIONS.has(s)
    );
    nextMeta.notApplicableSections = Array.from(new Set(validNotApplicable));
  }

  if (options.supportEmail !== undefined) {
    const trimmed = options.supportEmail ? options.supportEmail.trim() : null;
    if (trimmed && !isMeaningfulEmail(trimmed)) {
      throw new Error('Please enter a valid customer support email address.');
    }
    nextMeta.supportEmail = trimmed || null;
  }

  if (conn) {
    await prisma.automationConnection.update({
      where: { id: conn.id },
      data: { metadata: nextMeta as unknown as Prisma.InputJsonValue },
    });
  } else {
    await prisma.automationConnection.create({
      data: {
        companyId,
        automationType: AutomationType.email,
        status: ConnectionStatus.not_connected,
        metadata: {
          ...nextMeta,
          automationEnabledByCompany: false,
        } as unknown as Prisma.InputJsonValue,
      },
    });
  }

  return syncEmailAutomationReadinessState(companyId);
}

/**
 * Sets explicit workspace-level email automation activation (`automationEnabledByCompany`)
 * only when ALL 6 server-side conditions are satisfied.
 */
export async function setCompanyEmailAutomationActivation(
  companyId: string,
  enabled: boolean
): Promise<CompanyAutomationReadiness> {
  const readiness = await evaluateCompanyAutomationReadiness(companyId);

  if (enabled) {
    if (!readiness.companyInfoComplete) {
      throw new Error(
        `Cannot enable email automation: Company information is incomplete (${readiness.completedRequiredCount}/${readiness.applicableRequiredCount} required sections completed; missing: ${readiness.missingRequirements.join(', ')}).`
      );
    }
    if (!readiness.channelConnected) {
      throw new Error('Cannot enable email automation: Please connect your Gmail account first.');
    }
    if (!readiness.accessEnabled) {
      throw new Error('Cannot enable email automation: Email automation access is locked by the platform administrator.');
    }
    if (readiness.connectionCutoffWarning) {
      throw new Error(readiness.connectionCutoffWarning);
    }
    if (readiness.outboundPaused) {
      throw new Error('Cannot enable email automation: Outbound automation is currently paused. Resume outbound sending first.');
    }
    const quota = await getEmailQuota(companyId).catch(() => null);
    if (quota && (quota.adminDisabled || quota.quotaLocked || quota.remainingCredits <= 0)) {
      throw new Error(
        quota.adminDisabled
          ? 'Cannot enable email automation: Disabled by platform administrator.'
          : 'Cannot enable email automation: Email quota limit has been reached.'
      );
    }
  }

  const conn = await prisma.automationConnection.findUnique({
    where: {
      companyId_automationType: {
        companyId,
        automationType: AutomationType.email,
      },
    },
  });

  const existingMeta = (conn?.metadata as Record<string, unknown>) || {};
  const nextMeta = {
    ...existingMeta,
    automationEnabledByCompany: enabled,
    ...(enabled
      ? { automationActivatedAt: new Date().toISOString(), automationAutoDisabledReason: null }
      : { automationPausedAt: new Date().toISOString() }),
  };

  if (conn) {
    await prisma.automationConnection.update({
      where: { id: conn.id },
      data: {
        automationEnabled: enabled,
        metadata: nextMeta as unknown as Prisma.InputJsonValue,
      },
    });
  } else {
    await prisma.automationConnection.create({
      data: {
        companyId,
        automationType: AutomationType.email,
        status: ConnectionStatus.not_connected,
        automationEnabled: enabled,
        metadata: nextMeta as unknown as Prisma.InputJsonValue,
      },
    });
  }

  await prisma.company
    .update({
      where: { id: companyId },
      data: { profileComplete: readiness.companyInfoComplete },
    })
    .catch(() => {});

  return evaluateCompanyAutomationReadiness(companyId);
}
