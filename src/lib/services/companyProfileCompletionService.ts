import { prisma } from '@/lib/prisma';
import { AutomationType, ConnectionStatus, Prisma } from '@prisma/client';
import { isAutomationEnabled } from './automationAccessService';
import { formatBusinessHoursSummary, WeeklyBusinessHours } from './companyService';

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
  connectedEmail: string | null;
  connectedAt: string | null;
  accessEnabled: boolean;
  outboundPaused: boolean;
  /**
   * Explicit workspace activation switch set by the company after completing mandatory info.
   * Undefined on legacy/test connections defaults to true ONLY when companyInfoComplete && onboardingCompleted,
   * while new signups explicitly initialize this to false.
   */
  automationEnabledByCompany: boolean;
  canEnableAutomation: boolean;
  effectiveAutomationActive: boolean;
  statusReason: string;
}

const PRODUCT_SERVICE_CATEGORIES = new Set([
  'services',
  'service',
  'products',
  'product',
  'packages',
  'capabilities',
  'company_capabilities',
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

const COMMUNICATION_CATEGORIES = new Set([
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

/**
 * Evaluates whether a company has completed its mandatory tenant-isolated business dataset
 * and explicitly enabled email automation.
 */
export async function evaluateCompanyAutomationReadiness(
  companyId: string
): Promise<CompanyAutomationReadiness> {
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
      connectedEmail: null,
      connectedAt: null,
      accessEnabled: false,
      outboundPaused: false,
      automationEnabledByCompany: false,
      canEnableAutomation: false,
      effectiveAutomationActive: false,
      statusReason: 'Company workspace not found.',
    };
  }

  const categoryCounts: CompanyDatasetCategoryCounts = {
    companyDetails: 0,
    productsAndServices: 0,
    pricing: 0,
    policies: 0,
    customerCommunication: 0,
    totalKnowledgeItems: company.knowledge.length,
  };

  for (const item of company.knowledge) {
    const cat = (item.category || '').toLowerCase().trim();
    if (COMPANY_DETAIL_CATEGORIES.has(cat)) categoryCounts.companyDetails++;
    else if (PRODUCT_SERVICE_CATEGORIES.has(cat)) categoryCounts.productsAndServices++;
    else if (PRICING_CATEGORIES.has(cat)) categoryCounts.pricing++;
    else if (POLICY_CATEGORIES.has(cat)) categoryCounts.policies++;
    else if (COMMUNICATION_CATEGORIES.has(cat)) categoryCounts.customerCommunication++;
    else categoryCounts.customerCommunication++;
  }

  const hasCompanyName = Boolean(company.name && company.name.trim().length > 0);
  const workingHoursSummary = formatBusinessHoursSummary(
    (company.businessHours?.schedule as unknown as WeeklyBusinessHours) || null,
    company.businessHours?.timezone || company.timezone
  );

  const hasDescriptionOrGuidelines = Boolean(
    company.communicationSettings?.customGuidelines?.trim() ||
      categoryCounts.companyDetails > 0
  );
  const hasContactDetails = Boolean(
    company.phone?.trim() ||
      company.website?.trim() ||
      company.address?.trim() ||
      workingHoursSummary
  );
  const hasCompanyDescriptionOrContact =
    hasDescriptionOrGuidelines || (Boolean(company.industry?.trim()) && hasContactDetails);

  // Products & services can be supplied in Services/Products knowledge or company description
  const hasProductsOrServices =
    categoryCounts.productsAndServices > 0 || categoryCounts.companyDetails > 0;

  // Pricing, policies, or FAQ/communication info (any saved business rules/FAQs/support info)
  const hasPricingOrPoliciesOrFaq =
    categoryCounts.pricing > 0 ||
    categoryCounts.policies > 0 ||
    categoryCounts.customerCommunication > 0 ||
    Boolean(company.communicationSettings?.customGuidelines?.trim());

  const missingRequirements: string[] = [];
  if (!hasCompanyName) missingRequirements.push('Company name');
  if (!hasCompanyDescriptionOrContact) {
    missingRequirements.push('Company description, industry, or support contact details');
  }
  if (!hasProductsOrServices) {
    missingRequirements.push('At least one Products & Services (or Company Info) entry');
  }
  if (!hasPricingOrPoliciesOrFaq) {
    missingRequirements.push('At least one Pricing, Policy, or FAQ/Communication entry');
  }

  const coreDataProvided =
    hasCompanyName &&
    hasCompanyDescriptionOrContact &&
    hasProductsOrServices &&
    hasPricingOrPoliciesOrFaq;

  const companyInfoComplete = coreDataProvided && Boolean(company.onboardingCompleted);
  if (!company.onboardingCompleted && !missingRequirements.includes('Complete company setup confirmation')) {
    missingRequirements.push('Complete company onboarding confirmation');
  }

  const emailConn = company.automationConnections[0];
  const connMeta = (emailConn?.metadata as Record<string, unknown>) || {};
  const gmailConnected =
    Boolean(emailConn) &&
    emailConn.status === ConnectionStatus.connected &&
    (emailConn.provider === 'google' || Boolean(connMeta.googleEmail) || Boolean(connMeta.encryptedAccessToken));

  const connectedEmail =
    (emailConn?.displayName || (connMeta.googleEmail as string) || null);
  const connectedAt =
    emailConn?.connectedAt?.toISOString() ||
    (typeof connMeta.gmailConnectedAt === 'string' ? connMeta.gmailConnectedAt : null) ||
    (typeof connMeta.connectedAt === 'string' ? connMeta.connectedAt : null);

  const outboundPaused = Boolean(company.aiPermission?.outboundPaused);
  const explicitFlag = connMeta.automationEnabledByCompany;

  // Never auto-activate if onboarding/company info is incomplete or explicitly disabled.
  // Preserve backward compatibility for pre-existing connected workspaces with complete knowledge
  // only when the explicit flag has not been explicitly initialized to false.
  const automationEnabledByCompany =
    typeof explicitFlag === 'boolean'
      ? explicitFlag && companyInfoComplete
      : coreDataProvided && (company.onboardingCompleted || company.knowledge.length > 0);

  const canEnableAutomation = companyInfoComplete && gmailConnected && accessEnabled;
  const effectiveAutomationActive =
    accessEnabled &&
    gmailConnected &&
    companyInfoComplete &&
    automationEnabledByCompany &&
    !outboundPaused;

  let statusReason = 'Email automation is active and ready.';
  if (!accessEnabled) {
    statusReason = 'Email automation access has not been enabled by the platform administrator.';
  } else if (!companyInfoComplete) {
    statusReason = `Company information is incomplete (${missingRequirements.join(', ')}). Automation remains OFF until completed.`;
  } else if (!gmailConnected) {
    statusReason = 'Connect your business Gmail account to activate automated email handling.';
  } else if (!automationEnabledByCompany) {
    statusReason = 'Company information is complete. Enable email automation when ready to send replies.';
  } else if (outboundPaused) {
    statusReason = 'Outbound email sending is paused.';
  }

  return {
    companyId,
    companyName: company.name,
    onboardingCompleted: Boolean(company.onboardingCompleted),
    coreDataProvided,
    hasExplicitActivationFlag: typeof explicitFlag === 'boolean',
    hasCompanyName,
    hasCompanyDescriptionOrContact,
    hasProductsOrServices,
    hasPricingOrPoliciesOrFaq,
    companyInfoComplete,
    missingRequirements,
    categoryCounts,
    gmailConnected,
    connectedEmail,
    connectedAt,
    accessEnabled,
    outboundPaused,
    automationEnabledByCompany,
    canEnableAutomation,
    effectiveAutomationActive,
    statusReason,
  };
}

/**
 * Checks whether inbound email automation is authorized to process & auto-reply for a company.
 * Enforces mandatory company dataset completion and explicit activation (never auto-activating new signups).
 */
export function isCompanyInboundAutomationAllowed(readiness: CompanyAutomationReadiness): boolean {
  if (readiness.hasExplicitActivationFlag) {
    return readiness.companyInfoComplete && readiness.automationEnabledByCompany;
  }
  // Legacy / programmatic test workspaces without explicit flag must still have company data
  return readiness.coreDataProvided || readiness.categoryCounts.totalKnowledgeItems > 0;
}

/**
 * Sets explicit workspace-level email automation activation (`automationEnabledByCompany`)
 * after enforcing mandatory company information and Gmail connection rules.
 */
export async function setCompanyEmailAutomationActivation(
  companyId: string,
  enabled: boolean
): Promise<CompanyAutomationReadiness> {
  const readiness = await evaluateCompanyAutomationReadiness(companyId);

  if (enabled) {
    if (!readiness.companyInfoComplete) {
      throw new Error(
        `Cannot enable email automation: Company information is incomplete (${readiness.missingRequirements.join(', ')}).`
      );
    }
    if (!readiness.gmailConnected) {
      throw new Error('Cannot enable email automation: Please connect your Gmail account first.');
    }
    if (!readiness.accessEnabled) {
      throw new Error('Cannot enable email automation: Platform administrator access or email quota is locked.');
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
    ...(enabled ? { automationActivatedAt: new Date().toISOString() } : { automationPausedAt: new Date().toISOString() }),
  };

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
        metadata: nextMeta as unknown as Prisma.InputJsonValue,
      },
    });
  }

  return evaluateCompanyAutomationReadiness(companyId);
}
