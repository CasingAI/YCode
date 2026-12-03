import type { IntlInstance } from "@/i18n/IntlProvider.js";

export interface ChatProviderQuotaIdentity {
  providerId: string;
  providerName: string;
}

export function formatContextQuotaTitle(intl: IntlInstance, provider: string): string {
  return intl.formatMessage({ id: "chat.contextQuota.providerTitle" }, { provider });
}
